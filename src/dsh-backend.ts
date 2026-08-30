import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { redactSecrets } from './context.js'
import type { ExecutionBackend, ExecutionRequest, ExecutionResult, TokenUsage } from './backend.js'

export const DEFAULT_DSH_MODEL_PROVIDER = 'openai-codex'
export const DEFAULT_DSH_SUBAGENT_PROVIDER = 'spawn'

const SOLUNA_TOOL_NAMES = [
  'soluna_run', 'soluna_plan', 'soluna_submit_plan', 'soluna_dispatch', 'soluna_verify',
  'soluna_review', 'soluna_resume', 'soluna_status', 'soluna_cancel', 'soluna_doctor',
] as const
const READ_ONLY_TOOL_NAMES = new Set([
  'read', 'read_image', 'glob', 'grep', 'web_search', 'skill', 'list_agents', 'get_goal',
])
const routePattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export interface DshParentAgent {
  readonly id?: unknown
}

export interface DshSubagentResult {
  readonly output: readonly ({ type: string; text?: string } & Record<string, unknown>)[]
  readonly structured?: unknown
  readonly diagnostic?: string
  readonly stopReason: string
}

export interface DshSubagentRun {
  readonly id: unknown
  readonly result: Promise<DshSubagentResult>
  dispose(): Promise<void>
}

export interface DshSubagentRuntime {
  list(): string[]
  start(provider: string, request: {
    label?: string
    prompt: { type: 'text'; text: string }[]
    parent: DshParentAgent
    signal: AbortSignal
    agentOptions: { provider: string; model: string }
    outputSchema: Record<string, unknown>
    toolFilter: { allow?: readonly string[]; deny?: readonly string[] }
    persona: string
  }): Promise<DshSubagentRun>
}

type JsonSchema = Record<string, unknown>

/** Convert Zod's JSON Schema into the strict subset accepted by DSH subagents. */
export function dshOutputSchema(schema: z.ZodType): JsonSchema {
  const source = z.toJSONSchema(schema) as JsonSchema
  const convert = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(convert)
    if (!value || typeof value !== 'object') return value
    const input = value as JsonSchema
    const output: JsonSchema = {}
    for (const key of ['description', 'title', 'default', 'examples', 'additionalProperties', 'const'] as const) {
      if (input[key] !== undefined) output[key] = convert(input[key])
    }
    if (typeof input.type === 'string') output.type = input.type
    else if (Array.isArray(input.type)) output.oneOf = input.type.map((type) => ({ type }))
    if (Array.isArray(input.enum)) output.enum = input.enum.map(convert)
    if (input.properties && typeof input.properties === 'object' && !Array.isArray(input.properties)) {
      output.properties = Object.fromEntries(Object.entries(input.properties as JsonSchema).map(([key, child]) => [key, convert(child)]))
    }
    if (Array.isArray(input.required)) output.required = input.required.filter((item): item is string => typeof item === 'string')
    if (input.items !== undefined) output.items = convert(input.items)
    const branches = Array.isArray(input.oneOf) ? input.oneOf : Array.isArray(input.anyOf) ? input.anyOf : undefined
    if (branches) output.oneOf = branches.map(convert)
    return output
  }
  const converted = convert(source) as JsonSchema
  if (converted.type !== 'object') throw new Error('DSH subagent structured output requires an object-rooted schema')
  return converted
}

function outputText(result: DshSubagentResult): string {
  return result.output.filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

function usage(): TokenUsage {
  return { estimated: true }
}

function validate(request: ExecutionRequest): void {
  if (!isAbsolute(request.cwd)) throw new Error('cwd must be absolute')
  if (!routePattern.test(request.model)) throw new Error('invalid model')
  if (request.maxOutputBytes !== undefined && (!Number.isInteger(request.maxOutputBytes) || request.maxOutputBytes <= 0)) throw new Error('invalid output limit')
  if (request.sandbox === 'danger-full-access') throw new Error('DSH native backend cannot safely elevate a child to danger-full-access')
}

/**
 * Executes Soluna roles as real in-process DSH child agents. Their model calls
 * therefore use the active DSH provider route (Codex Connect by default), and
 * their tools remain governed by the host sandbox and approval services.
 */
export class DshSubagentBackend implements ExecutionBackend {
  readonly provider: string
  readonly subagentProvider: string
  readonly #runtime: DshSubagentRuntime
  readonly #parents = new AsyncLocalStorage<DshParentAgent>()
  readonly #clock: () => number
  readonly #toolNames: (parent: DshParentAgent) => readonly string[]

  constructor(options: { runtime: DshSubagentRuntime; provider?: string; subagentProvider?: string; clock?: () => number; toolNames: (parent: DshParentAgent) => readonly string[] }) {
    this.#runtime = options.runtime
    this.provider = options.provider ?? DEFAULT_DSH_MODEL_PROVIDER
    this.subagentProvider = options.subagentProvider ?? DEFAULT_DSH_SUBAGENT_PROVIDER
    if (!routePattern.test(this.provider)) throw new Error('invalid DSH model provider route')
    if (!routePattern.test(this.subagentProvider)) throw new Error('invalid DSH subagent provider route')
    this.#clock = options.clock ?? Date.now
    this.#toolNames = options.toolNames
  }

  withParent<T>(parent: DshParentAgent | undefined, operation: () => Promise<T>): Promise<T> {
    if (!parent) throw new Error('DSH native execution requires a calling agent')
    return this.#parents.run(parent, operation)
  }

  probe(): { available: boolean; provider: string; subagentProvider: string; error?: string } {
    const available = this.#runtime.list().includes(this.subagentProvider)
    return available
      ? { available, provider: this.provider, subagentProvider: this.subagentProvider }
      : { available, provider: this.provider, subagentProvider: this.subagentProvider, error: `DSH subagent provider "${this.subagentProvider}" is not registered` }
  }

  async execute<T>(request: ExecutionRequest, schema: z.ZodType<T>): Promise<ExecutionResult<T>> {
    validate(request)
    const parent = this.#parents.getStore()
    if (!parent) throw new Error('DSH native backend was called outside a bound tool execution')
    if (request.signal?.aborted) throw new Error('DSH native execution was cancelled before dispatch')
    const started = this.#clock()
    const controller = new AbortController()
    let timedOut = false
    const relayAbort = () => controller.abort(request.signal?.reason)
    request.signal?.addEventListener('abort', relayAbort, { once: true })
    if (request.signal?.aborted) relayAbort()
    const timeout = request.timeoutMs ?? 120_000
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`DSH subagent execution timed out after ${timeout}ms`))
    }, timeout)
    const label = `Soluna ${request.model}`
    const visibleTools = [...new Set(this.#toolNames(parent))]
    const toolFilter = request.sandbox === 'read-only'
      ? { allow: visibleTools.filter((name) => READ_ONLY_TOOL_NAMES.has(name)) }
      : { deny: visibleTools.filter((name) => (SOLUNA_TOOL_NAMES as readonly string[]).includes(name)) }
    let run: DshSubagentRun | undefined
    let stdout = ''
    try {
      controller.signal.throwIfAborted()
      run = await this.#runtime.start(this.subagentProvider, {
        label,
        prompt: [{ type: 'text', text: request.prompt }],
        parent,
        signal: controller.signal,
        agentOptions: { provider: this.provider, model: request.model },
        outputSchema: dshOutputSchema(schema),
        toolFilter,
        persona: `You are a bounded Soluna engineering worker running inside DeepSeek Harness. Use the requested ${request.model} model route. The host enforces the ${request.sandbox} tool posture; never attempt to bypass it. Respect the task's file ownership. Do not call any soluna_* tool. Complete the supplied task, use available Harness tools when needed, and finish with the requested structured result. The role policy requests ${request.effort} reasoning effort, but the current DSH child API applies the provider's configured default.`,
      })
      const result = await run.result
      stdout = outputText(result)
      const maxOutputBytes = request.maxOutputBytes ?? 4 * 1024 * 1024
      const outputJson = JSON.stringify(result.output)
      const structuredJson = result.structured === undefined ? '' : JSON.stringify(result.structured)
      const outputBytes = Buffer.byteLength(outputJson ?? '') + Buffer.byteLength(structuredJson ?? '') + Buffer.byteLength(result.diagnostic ?? '')
      if (outputBytes > maxOutputBytes) throw new Error('DSH subagent output exceeded limit')
      if (result.stopReason !== 'completed') {
        throw new Error(`DSH subagent stopped with ${result.stopReason}${result.diagnostic ? `: ${result.diagnostic}` : ''}`)
      }
      if (result.structured === undefined) throw new Error(`DSH subagent produced no structured result; output=${redactSecrets(stdout).value.slice(0, 16_384)}`)
      const value = schema.parse(result.structured)
      return {
        value,
        diagnostics: {
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: redactSecrets(stdout).value.slice(0, 16_384),
          command: ['dsh-subagent', this.subagentProvider, `${this.provider}/${request.model}`],
          timedOut,
          cancelled: controller.signal.aborted && !timedOut,
          durationMs: Math.max(0, this.#clock() - started),
        },
        usage: usage(),
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${detail}; backend=dsh-subagent provider=${this.provider} model=${request.model}`)
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', relayAbort)
      if (run) await run.dispose()
    }
  }
}

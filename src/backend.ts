import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { z } from 'zod'
import { redactSecrets } from './context.js'

export type Sandbox = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export interface ExecutionRequest {
  prompt: string; cwd: string; model: string; effort: ReasoningEffort; sandbox: Sandbox
  timeoutMs?: number; maxOutputBytes?: number; json?: boolean; signal?: AbortSignal
}
export interface TokenUsage { input?: number; output?: number; cachedInput?: number; total?: number; estimated: boolean }
export interface ExecutionDiagnostics { exitCode?: number | null; signal?: string | null; stderr: string; stdout: string; command: string[]; timedOut: boolean; cancelled: boolean; durationMs: number }
export interface ExecutionResult<T> { value: T; diagnostics: ExecutionDiagnostics; usage: TokenUsage }
export interface ExecutionBackend {
  execute<T>(request: ExecutionRequest, schema: z.ZodType<T>): Promise<ExecutionResult<T>>
}
export interface ProcessOptions { cwd: string; env: Record<string, string>; signal?: AbortSignal }
export interface ProcessHandle {
  stdin: { write(data: string): void; end(): void }
  stdout: AsyncIterable<Uint8Array | string>
  stderr: AsyncIterable<Uint8Array | string>
  kill(signal?: NodeJS.Signals): void
  result: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}
export type ProcessRunner = (file: string, args: string[], options: ProcessOptions) => ProcessHandle
export interface BackendFs {
  access(path: string, mode?: number): Promise<void>
  mkdtemp(prefix: string): Promise<string>
  writeFile(path: string, data: string): Promise<void>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>
}
const nativeFs: BackendFs = { access, mkdtemp, writeFile, readFile: async (path, encoding) => readFile(path, encoding), rm }
const defaultRunner: ProcessRunner = (file, args, options) => {
  const detached = process.platform !== 'win32'
  const child = spawn(file, args, { ...options, detached, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams
  const lines = (stream: NodeJS.ReadableStream): AsyncIterable<Uint8Array> => stream as AsyncIterable<Uint8Array>
  const killTree = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (process.platform === 'win32' && child.pid) { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref(); return }
    if (detached && child.pid) {
      try { process.kill(-child.pid, signal); return } catch { /* process may already be gone */ }
    }
    child.kill(signal)
  }
  return { stdin: child.stdin, stdout: lines(child.stdout), stderr: lines(child.stderr), kill: killTree, result: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) }
}

const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const allowedEnv = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'])
function environment(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && (allowedEnv.has(key) || key.startsWith('LC_'))) out[key] = value
  return out
}
function text(value: Uint8Array | string): string { return typeof value === 'string' ? value : new TextDecoder().decode(value) }
async function terminateAndWait(child: ProcessHandle): Promise<void> {
  child.kill('SIGTERM')
  const settled = await Promise.race([child.result.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000))])
  if (!settled) {
    child.kill('SIGKILL')
    await Promise.race([child.result, new Promise((resolve) => setTimeout(resolve, 1_000))])
  }
}
function redact(value: string): string {
  return redactSecrets(value).value.slice(0, 16_384)
}
type JsonSchemaNode = Record<string, unknown>

function strictResponseSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictResponseSchema)
  if (!node || typeof node !== 'object') return node
  const source = node as JsonSchemaNode
  const output: JsonSchemaNode = {}
  for (const [key, value] of Object.entries(source)) output[key] = strictResponseSchema(value)
  if (source.properties && typeof source.properties === 'object' && !Array.isArray(source.properties)) {
    const originalRequired = new Set(Array.isArray(source.required) ? source.required.filter((item): item is string => typeof item === 'string') : [])
    const properties: JsonSchemaNode = {}
    for (const [key, value] of Object.entries(source.properties as JsonSchemaNode)) {
      const converted = strictResponseSchema(value)
      properties[key] = originalRequired.has(key) ? converted : { anyOf: [converted, { type: 'null' }] }
    }
    output.properties = properties
    output.required = Object.keys(properties)
    output.additionalProperties = false
  }
  return output
}

function stripSyntheticNulls(value: unknown, schema: unknown): unknown {
  if (Array.isArray(value)) {
    const itemSchema = schema && typeof schema === 'object' ? (schema as JsonSchemaNode).items : undefined
    return value.map((item) => stripSyntheticNulls(item, itemSchema))
  }
  if (!value || typeof value !== 'object' || !schema || typeof schema !== 'object') return value
  const schemaNode = schema as JsonSchemaNode
  const properties = schemaNode.properties && typeof schemaNode.properties === 'object' && !Array.isArray(schemaNode.properties) ? schemaNode.properties as JsonSchemaNode : undefined
  if (!properties) return value
  const required = new Set(Array.isArray(schemaNode.required) ? schemaNode.required.filter((item): item is string => typeof item === 'string') : [])
  const output: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === null && !required.has(key)) continue
    output[key] = stripSyntheticNulls(child, properties[key])
  }
  return output
}

function usageFromJsonl(stdout: string): TokenUsage {
  let input: number | undefined, output: number | undefined, cachedInput: number | undefined, total: number | undefined
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const item: unknown = JSON.parse(line); if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>; const u = (obj.usage ?? obj.token_usage) as Record<string, unknown> | undefined
      if (!u || typeof u !== 'object') continue
      const n = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined
      input = n(u.input_tokens ?? u.prompt_tokens) ?? input; output = n(u.output_tokens ?? u.completion_tokens) ?? output; cachedInput = n(u.cached_input_tokens ?? u.cached_tokens) ?? cachedInput; total = n(u.total_tokens) ?? total
    } catch { /* telemetry is best effort */ }
  }
  if (input !== undefined || output !== undefined || cachedInput !== undefined || total !== undefined) {
    const result: TokenUsage = { estimated: false }
    if (input !== undefined) result.input = input
    if (output !== undefined) result.output = output
    if (cachedInput !== undefined) result.cachedInput = cachedInput
    if (total !== undefined) result.total = total
    else if (input !== undefined && output !== undefined) result.total = input + output
    return result
  }
  return { estimated: false }
}

export class CodexExecBackend implements ExecutionBackend {
  readonly executable: string
  private readonly runner: ProcessRunner
  private readonly fs: BackendFs
  private readonly tempBase: string
  private readonly clock: () => number
  constructor(options: { executable?: string; runner?: ProcessRunner; fs?: BackendFs; tempBase?: string; clock?: () => number } = {}) {
    this.executable = options.executable ?? 'codex'; this.runner = options.runner ?? defaultRunner; this.fs = options.fs ?? nativeFs; this.tempBase = options.tempBase ?? tmpdir(); this.clock = options.clock ?? Date.now
  }
  async execute<T>(request: ExecutionRequest, schema: z.ZodType<T>): Promise<ExecutionResult<T>> {
    validateRequest(request)
    await this.fs.access(request.cwd, constants.F_OK)
    const dir = await this.fs.mkdtemp(join(this.tempBase, 'soluna-codex-'))
    const schemaPath = join(dir, 'output-schema.json'), lastPath = join(dir, 'last-message.json')
    const rawSchema = z.toJSONSchema(schema) as JsonSchemaNode
    const schemaJson = JSON.stringify(strictResponseSchema(rawSchema))
    await this.fs.writeFile(schemaPath, schemaJson)
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-C', request.cwd, '-m', request.model, '-c', `model_reasoning_effort=${request.effort}`, '--sandbox', request.sandbox, '--output-schema', schemaPath, '--output-last-message', lastPath]
    if (request.json) args.push('--json')
    args.push('-')
    const started = this.clock(); let stdout = '', stderr = '', timedOut = false, cancelled = false
    const child = this.runner(this.executable, args, { cwd: request.cwd, env: environment(), ...(request.signal ? { signal: request.signal } : {}) })
    const cancel = () => { cancelled = true; child.kill('SIGTERM') }
    if (request.signal) request.signal.addEventListener('abort', cancel, { once: true })
    child.stdin.write(request.prompt); child.stdin.end()
    const max = request.maxOutputBytes ?? 4 * 1024 * 1024
    const consume = async (stream: AsyncIterable<Uint8Array | string>, target: 'out' | 'err') => { for await (const chunk of stream) { const value = text(chunk); if (target === 'out') stdout += value; else stderr += value; if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > max) { child.kill('SIGTERM'); throw new Error('process output exceeded limit') } } }
    const timeout = request.timeoutMs ?? 120_000
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); reject(new Error(`codex execution timed out after ${timeout}ms`)) }, timeout) })
    let finalText: string | undefined
    let result: { code: number | null; signal: NodeJS.Signals | null } | undefined
    try {
      await Promise.race([Promise.all([consume(child.stdout, 'out'), consume(child.stderr, 'err'), child.result]), timeoutPromise])
      result = await child.result
      if (result.code !== 0) throw new Error(`codex exited with ${result.code ?? result.signal}`)
      try { finalText = await this.fs.readFile(lastPath, 'utf8') } catch { finalText = stdout.trim().split(/\r?\n/).pop() ?? '' }
    } catch (error) { if (request.signal?.aborted) cancelled = true; await terminateAndWait(child); throw new Error(`${error instanceof Error ? error.message : String(error)}; stderr=${redact(stderr)}; stdout=${redact(stdout)}`) } finally { if (timer) clearTimeout(timer); request.signal?.removeEventListener('abort', cancel); await this.fs.rm(dir, { recursive: true, force: true }) }
    if (!result || finalText === undefined) throw new Error('codex produced no result')
    let value: T
    try { value = schema.parse(stripSyntheticNulls(JSON.parse(finalText), rawSchema)) } catch (error) { throw new Error(`invalid codex final JSON: ${error instanceof Error ? error.message : String(error)}; output=${redact(finalText)}`) }
    return { value, diagnostics: { exitCode: result.code, signal: result.signal, stderr: redact(stderr), stdout: redact(stdout), command: [this.executable, ...args], timedOut, cancelled, durationMs: Math.max(0, this.clock() - started) }, usage: usageFromJsonl(stdout) }
  }
  async probe(): Promise<CapabilityProbe> { return probeCodex(this.executable, this.runner) }
}
function validateRequest(request: ExecutionRequest): void {
  if (!isAbsolute(request.cwd)) throw new Error('cwd must be absolute')
  if (!modelPattern.test(request.model)) throw new Error('invalid model')
  if (!['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(request.effort)) throw new Error('invalid reasoning effort')
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(request.sandbox)) throw new Error('invalid sandbox')
  if (request.timeoutMs !== undefined && (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0)) throw new Error('invalid timeout')
  if (request.maxOutputBytes !== undefined && (!Number.isInteger(request.maxOutputBytes) || request.maxOutputBytes <= 0)) throw new Error('invalid output limit')
}

export interface CapabilityProbe { executable: string; available: boolean; version?: string; error?: string }
export async function probeCodex(executable = 'codex', runner: ProcessRunner = defaultRunner): Promise<CapabilityProbe> {
  try {
    const processHandle = runner(executable, ['--version'], { cwd: process.cwd(), env: environment() })
    processHandle.stdin.end()
    let output = ''
    for await (const chunk of processHandle.stdout) output += text(chunk)
    const result = await processHandle.result
    if (result.code !== 0) return { executable, available: false, error: `exit ${result.code ?? result.signal}` }
    const version = output.trim().split(/\r?\n/)[0]
    return version ? { executable, available: true, version } : { executable, available: true }
  } catch (error) {
    return { executable, available: false, error: error instanceof Error ? error.message : String(error) }
  }
}
export interface NativeDispatchPacket { backend: 'native-cooperative'; capability: 'native-subagent-dispatch'; prompt: string; cwd: string; model: string; effort: ReasoningEffort; sandbox: Sandbox; note: string }
export class NativeCooperativeBackend {
  dispatch(request: ExecutionRequest): NativeDispatchPacket { validateRequest(request); return { backend: 'native-cooperative', capability: 'native-subagent-dispatch', prompt: request.prompt, cwd: request.cwd, model: request.model, effort: request.effort, sandbox: request.sandbox, note: 'Front Codex skill must dispatch this packet through the native subagent interface; this adapter does not spawn agents.' } }
}
export type BackendKind = 'native' | 'codex' | 'unavailable'
export interface BackendSelection { kind: BackendKind; reason: string; probe?: CapabilityProbe }
export function selectBackend(preferNative = false, probe?: CapabilityProbe): BackendKind {
  if (preferNative) return 'native'; return probe?.available ? 'codex' : 'unavailable'
}
export function selectExecutionBackend(probe: CapabilityProbe, preferNative = false): BackendSelection {
  const kind = selectBackend(preferNative, probe)
  return { kind, reason: kind === 'native' ? 'Native subagent dispatch requested.' : kind === 'codex' ? 'Codex executable is available.' : 'Codex executable is unavailable and native dispatch was not requested.', probe }
}

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { DshSubagentBackend, dshOutputSchema, type DshSubagentRuntime } from '../src/dsh-backend.js'

function runtime(result: { structured?: unknown; stopReason?: string } = { structured: { ok: true } }) {
  const calls: Array<{ provider: string; request: Record<string, unknown> }> = []
  let disposed = false
  const value: DshSubagentRuntime = {
    list: () => ['spawn'],
    async start(provider, request) {
      calls.push({ provider, request })
      return {
        id: 'child-1',
        result: Promise.resolve({
          output: [{ type: 'text', text: '{"ok":true}' }],
          ...(result.structured !== undefined ? { structured: result.structured } : {}),
          stopReason: result.stopReason ?? 'completed',
        }),
        async dispose() { disposed = true },
      }
    },
  }
  return { value, calls, disposed: () => disposed }
}

const request = { prompt: 'do work', cwd: '/repo', model: 'gpt-5.6-luna', effort: 'max' as const, sandbox: 'workspace-write' as const, json: true }

describe('DshSubagentBackend', () => {
  it('routes execution through the configured DSH provider and validates structured output', async () => {
    const fake = runtime()
    const backend = new DshSubagentBackend({ runtime: fake.value, clock: () => 10, toolNames: () => ['soluna_future', 'read', 'write', 'bash'] })
    const value = await backend.withParent({ id: 'parent' }, () => backend.execute(request, z.object({ ok: z.boolean() })))
    expect(value.value).toEqual({ ok: true })
    expect(value.diagnostics.command).toEqual(['dsh-subagent', 'spawn', 'openai-codex/gpt-5.6-luna'])
    expect(value.usage.estimated).toBe(true)
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.request).toMatchObject({
      parent: { id: 'parent' },
      agentOptions: { provider: 'openai-codex', model: 'gpt-5.6-luna' },
    })
    expect(fake.calls[0]?.request.toolFilter).toEqual({ allow: ['read', 'write'] })
    expect(fake.calls[0]?.request.persona).toContain('never attempt to bypass that boundary')
    expect(fake.disposed()).toBe(true)
  })

  it('requires a bound calling agent', async () => {
    const backend = new DshSubagentBackend({ runtime: runtime().value, toolNames: () => [] })
    await expect(backend.execute(request, z.object({ ok: z.boolean() }))).rejects.toThrow('outside a bound tool execution')
  })

  it('fails closed when the child does not return structured data', async () => {
    const backend = new DshSubagentBackend({ runtime: runtime({}).value, toolNames: () => [] })
    await expect(backend.withParent({ id: 'parent' }, () => backend.execute(request, z.object({ ok: z.boolean() })))).rejects.toThrow('no structured result')
  })

  it('enforces read-only mode with an allowlist and rejects elevation', async () => {
    const fake = runtime()
    const backend = new DshSubagentBackend({ runtime: fake.value, toolNames: () => ['read', 'grep', 'write', 'bash', 'soluna_run'] })
    await backend.withParent({ id: 'parent' }, () => backend.execute({ ...request, sandbox: 'read-only' }, z.object({ ok: z.boolean() })))
    expect(fake.calls[0]?.request.toolFilter).toEqual({ allow: ['read', 'grep'] })
    await expect(backend.withParent({ id: 'parent' }, () => backend.execute({ ...request, sandbox: 'danger-full-access' }, z.object({ ok: z.boolean() })))).rejects.toThrow('cannot safely elevate')
  })

  it('does not start a child for an already-cancelled request', async () => {
    const fake = runtime()
    const controller = new AbortController()
    controller.abort()
    const backend = new DshSubagentBackend({ runtime: fake.value, toolNames: () => [] })
    await expect(backend.withParent({ id: 'parent' }, () => backend.execute({ ...request, signal: controller.signal }, z.object({ ok: z.boolean() })))).rejects.toThrow('cancelled before dispatch')
    expect(fake.calls).toHaveLength(0)
  })

  it('forwards caller cancellation to the child signal and disposes the child', async () => {
    let childSignal: AbortSignal | undefined
    let disposed = false
    const backend = new DshSubagentBackend({
      runtime: {
        list: () => ['spawn'],
        async start(_provider, childRequest) {
          childSignal = childRequest.signal
          return {
            id: 'child-1',
            result: new Promise((_, reject) => childRequest.signal.addEventListener('abort', () => reject(childRequest.signal.reason), { once: true })),
            async dispose() { disposed = true },
          }
        },
      },
      toolNames: () => [],
    })
    const controller = new AbortController()
    const execution = backend.withParent({ id: 'parent' }, () => backend.execute({ ...request, signal: controller.signal }, z.object({ ok: z.boolean() })))
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort(new Error('caller cancelled'))
    await expect(execution).rejects.toThrow('caller cancelled')
    expect(childSignal?.aborted).toBe(true)
    expect(disposed).toBe(true)
  })

  it('enforces the result output byte limit', async () => {
    const fake = runtime({ structured: { ok: true, text: 'x'.repeat(100) } })
    const backend = new DshSubagentBackend({ runtime: fake.value, toolNames: () => [] })
    await expect(backend.withParent({ id: 'parent' }, () => backend.execute({ ...request, maxOutputBytes: 16 }, z.object({ ok: z.boolean(), text: z.string() })))).rejects.toThrow('output exceeded limit')
  })

  it('reports a missing subagent provider', () => {
    const backend = new DshSubagentBackend({ runtime: { list: () => [], start: async () => { throw new Error('unused') } }, toolNames: () => [] })
    expect(backend.probe()).toMatchObject({ available: false, provider: 'openai-codex', subagentProvider: 'spawn' })
  })
})

describe('dshOutputSchema', () => {
  it('projects Zod schemas into the DSH enforced subset', () => {
    const schema = dshOutputSchema(z.object({ ok: z.boolean(), note: z.string().min(1).optional(), choice: z.union([z.string(), z.null()]) }))
    expect(schema.type).toBe('object')
    expect(JSON.stringify(schema)).not.toContain('minLength')
    expect(JSON.stringify(schema)).not.toContain('anyOf')
    expect(JSON.stringify(schema)).toContain('oneOf')
  })
})

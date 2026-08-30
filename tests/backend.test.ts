import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CodexExecBackend, NativeCooperativeBackend, probeCodex, type BackendFs, type ProcessHandle } from '../src/backend.js'

const schema = z.object({ ok: z.boolean() })
function stream(...parts: string[]): AsyncIterable<string> { return { async *[Symbol.asyncIterator]() { yield* parts } } }
function fakeProcess(stdout: string, result = { code: 0, signal: null }): ProcessHandle {
  return { stdin: { write: () => undefined, end: () => undefined }, stdout: stream(stdout), stderr: stream(''), kill: () => undefined, result: Promise.resolve(result) }
}
function fakeFs(last = '{"ok":true}'): BackendFs {
  return { access: async () => undefined, mkdtemp: async () => '/tmp/soluna-test', writeFile: async () => undefined, readFile: async () => last, rm: async () => undefined }
}

describe('CodexExecBackend', () => {
  it('builds a safe argv invocation and parses the last message', async () => {
    let invocation: { file: string; args: string[] } | undefined
    const backend = new CodexExecBackend({ fs: fakeFs(), runner: (file, args) => { invocation = { file, args }; return fakeProcess('{"type":"usage","usage":{"input_tokens":2,"output_tokens":3}}') } })
    const result = await backend.execute({ prompt: 'do work', cwd: '/repo', model: 'gpt-5', effort: 'medium', sandbox: 'workspace-write', json: true }, schema)
    expect(result.value).toEqual({ ok: true })
    expect(result.usage).toEqual({ input: 2, output: 3, total: 5, estimated: false })
    expect(invocation?.args).toContain('--ephemeral')
    expect(invocation?.args).toContain('--skip-git-repo-check')
    expect(invocation?.args).toContain('--json')
    expect(invocation?.args).toContain('-C')
    expect(invocation?.args).toContain('/repo')
  })
  it('converts optional Zod fields to strict response-schema fields and strips synthetic nulls', async () => {
    let writtenSchema = ''
    const fs: BackendFs = { ...fakeFs('{"ok":true,"note":null}'), writeFile: async (path, data) => { if (path.endsWith('output-schema.json')) writtenSchema = data } }
    const backend = new CodexExecBackend({ fs, runner: () => fakeProcess('') })
    const result = await backend.execute({ prompt: 'x', cwd: '/repo', model: 'gpt-5', effort: 'medium', sandbox: 'read-only' }, z.object({ ok: z.boolean(), note: z.string().optional() }))
    expect(result.value).toEqual({ ok: true })
    expect(JSON.parse(writtenSchema).required).toEqual(['ok', 'note'])
  })

  it('rejects relative cwd and invalid options', async () => {
    const backend = new CodexExecBackend({ fs: fakeFs(), runner: () => fakeProcess('') })
    await expect(backend.execute({ prompt: '', cwd: 'repo', model: 'gpt-5', effort: 'medium', sandbox: 'read-only' }, schema)).rejects.toThrow('absolute')
    await expect(backend.execute({ prompt: '', cwd: '/repo', model: 'bad model', effort: 'medium', sandbox: 'read-only' }, schema)).rejects.toThrow('model')
  })
})

describe('capabilities', () => {
  it('probes codex without a shell', async () => {
    const result = await probeCodex('codex', () => fakeProcess('codex 1.2.3\n'))
    expect(result).toMatchObject({ available: true, version: 'codex 1.2.3' })
  })
  it('returns an honest native dispatch packet', () => {
    const packet = new NativeCooperativeBackend().dispatch({ prompt: 'x', cwd: '/repo', model: 'gpt-5', effort: 'low', sandbox: 'read-only' })
    expect(packet.backend).toBe('native-cooperative')
    expect(packet.note).toMatch(/does not spawn agents/)
  })
})

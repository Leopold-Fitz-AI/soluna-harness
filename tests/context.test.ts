import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compileContext } from '../src/context.js'

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'soluna-context-'))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'b.ts'), 'export const b = 2\n')
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1\n')
  await writeFile(join(root, '.env'), 'TOKEN=do-not-read\n')
  return root
}

const packet = (refs: unknown[]) => ({ objective: 'test compiler', interfaces: ['API'], invariants: ['safe'], nonGoals: ['everything'], allowedFiles: refs, context: { refs } })

describe('bounded context compiler', () => {
  it('rejects traversal and absolute references', async () => {
    const root = await repo()
    await expect(compileContext({ repoRoot: root, packet: packet(['../secret']) })).rejects.toThrow(/traversal/)
    await expect(compileContext({ repoRoot: root, packet: packet([join(root, 'src/a.ts')]) })).rejects.toThrow(/relative/)
  })

  it('rejects symlink references and skips secrets', async () => {
    const root = await repo()
    await symlink(join(root, 'src/a.ts'), join(root, 'src/link.ts'))
    await expect(compileContext({ repoRoot: root, packet: packet(['src/link.ts']) })).rejects.toThrow(/symlink/)
    const result = await compileContext({ repoRoot: root, packet: packet(['.env']) })
    expect(result.prompt).not.toContain('do-not-read')
    expect(result.skipped).toContainEqual({ path: '.env', reason: 'secret-like path' })
  })

  it('redacts credentials embedded in packet metadata', async () => {
    const root = await repo()
    const result = await compileContext({ repoRoot: root, packet: { objective: 'use api_key=super-secret-value', metadata: { AWS_SESSION_TOKEN: 'session-token-secret' }, context: { refs: [{ path: 'src/a.ts', reason: 'PRIVATE_TOKEN=label-secret-value' }] }, allowedFiles: [] } })
    expect(result.prompt).not.toContain('super-secret-value')
    expect(result.prompt).not.toContain('session-token-secret')
    expect(result.prompt).not.toContain('label-secret-value')
    expect(result.prompt).toContain('[REDACTED_SECRET]')
  })

  it('orders files deterministically and reports soft truncation', async () => {
    const root = await repo()
    const one = await compileContext({ repoRoot: root, packet: packet(['src/b.ts', 'src/a.ts']), softTokenLimit: 80, hardTokenLimit: 300 })
    const two = await compileContext({ repoRoot: root, packet: packet(['src/b.ts', 'src/a.ts']), softTokenLimit: 80, hardTokenLimit: 300 })
    expect(one.prompt).toBe(two.prompt)
    expect(one.prompt.indexOf('FILE src/a.ts')).toBeLessThan(one.prompt.indexOf('FILE src/b.ts'))
    expect(one.estimatedTokens).toBeLessThanOrEqual(300)
    expect(one.prompt).toContain('TRUNCATION MANIFEST')
  })

  it('never exceeds the hard estimated token limit', async () => {
    const root = await repo()
    await writeFile(join(root, 'src', 'large.ts'), 'x'.repeat(10000))
    const result = await compileContext({ repoRoot: root, packet: packet(['src/large.ts']), softTokenLimit: 10, hardTokenLimit: 25 })
    expect(result.estimatedTokens).toBeLessThanOrEqual(25)
    expect(result.prompt.length).toBeLessThanOrEqual(100)
    expect(result.prompt).toContain('truncated')
  })
})

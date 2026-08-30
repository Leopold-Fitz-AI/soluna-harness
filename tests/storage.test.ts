import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunSchema } from '../src/domain.js';
import { RevisionConflictError, RunStore } from '../src/storage.js';

function fixture(id = 'r1') {
  const at = new Date().toISOString();
  return RunSchema.parse({ id, task: { id: 't', title: 'x', repoPath: '/tmp', description: '' }, state: 'received', createdAt: at, updatedAt: at });
}

describe('RunStore', () => {
  it('atomically persists runs and append-only artifacts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-store-'));
    const store = new RunStore(root);
    await store.save(fixture());
    await store.appendArtifact('r1', 'workers', { success: true });
    expect((await store.get('r1'))?.id).toBe('r1');
    expect(await store.list()).toHaveLength(1);
    expect(await readFile(join(root, 'runs', 'r1', 'workers.jsonl'), 'utf8')).toBe('{"success":true}\n');
  });

  it('rejects a symlinked run snapshot leaf', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-store-'));
    const outside = join(await mkdtemp(join(tmpdir(), 'soluna-outside-')), 'outside.json');
    await writeFile(outside, JSON.stringify(fixture('linked')));
    await mkdir(join(root, 'runs', 'linked'), { recursive: true });
    await symlink(outside, join(root, 'runs', 'linked', 'run.json'));
    await expect(new RunStore(root).get('linked')).rejects.toThrow(/symlink/);
  });

  it('serializes concurrent writers and rejects stale revisions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-store-'));
    const storeA = new RunStore(root);
    const storeB = new RunStore(root);
    const saved = await storeA.save(fixture('race'));
    const first = { ...saved, rationale: 'first' };
    const second = { ...saved, rationale: 'second' };
    const results = await Promise.allSettled([
      storeA.save(first, { expectedRevision: saved.revision }),
      storeB.save(second, { expectedRevision: saved.revision }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejection = results.find((result) => result.status === 'rejected');
    expect(rejection?.status === 'rejected' ? rejection.reason : undefined).toBeInstanceOf(RevisionConflictError);
    expect((await storeA.get('race'))?.revision).toBe(saved.revision + 1);
  });
});

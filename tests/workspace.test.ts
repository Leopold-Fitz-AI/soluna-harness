import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { changedSince, snapshotWorkspace } from '../src/workspace.js';

const exec = promisify(execFile);

describe('workspace snapshots', () => {
  it('detects new and additional edits while preserving a dirty baseline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-workspace-'));
    await exec('git', ['init', '-q', root]);
    await writeFile(join(root, 'tracked.txt'), 'base\n');
    await exec('git', ['-C', root, 'add', 'tracked.txt']);
    await exec('git', ['-C', root, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '-qm', 'base']);
    await writeFile(join(root, 'tracked.txt'), 'dirty before\n');
    const before = await snapshotWorkspace(root);
    await writeFile(join(root, 'tracked.txt'), 'changed by worker\n');
    await writeFile(join(root, 'new.txt'), 'new\n');
    const after = await snapshotWorkspace(root);
    expect(before.clean).toBe(false);
    expect(changedSince(before, after)).toEqual(['new.txt', 'tracked.txt']);
  });

  it('detects tracked changes even when a worker commits them cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-workspace-'));
    await exec('git', ['init', '-q', root]);
    await writeFile(join(root, 'tracked.txt'), 'before\n');
    await exec('git', ['-C', root, 'add', '.']);
    await exec('git', ['-C', root, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '-qm', 'before']);
    const before = await snapshotWorkspace(root);
    await writeFile(join(root, 'tracked.txt'), 'after\n');
    await exec('git', ['-C', root, 'add', '.']);
    await exec('git', ['-C', root, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '-qm', 'after']);
    const after = await snapshotWorkspace(root);
    expect(after.clean).toBe(true);
    expect(after.head).not.toBe(before.head);
    expect(changedSince(before, after)).toEqual(['tracked.txt']);
  });

  it('reports clean tracked symlinks that can escape write scope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-workspace-'));
    const outside = await mkdtemp(join(tmpdir(), 'soluna-outside-'));
    await exec('git', ['init', '-q', root]);
    await symlink(outside, join(root, 'linked'));
    await exec('git', ['-C', root, 'add', 'linked']);
    await exec('git', ['-C', root, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '-qm', 'symlink']);
    const snapshot = await snapshotWorkspace(root);
    expect(snapshot.clean).toBe(true);
    expect(snapshot.symlinks).toEqual(['linked']);
  });

  it('rejects a nested cwd to keep Git path coordinates unambiguous', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-workspace-'));
    await exec('git', ['init', '-q', root]);
    await writeFile(join(root, 'tracked.txt'), 'base\n');
    await exec('git', ['-C', root, 'add', '.']);
    await exec('git', ['-C', root, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '-qm', 'base']);
    const nested = join(root, 'nested');
    await mkdir(nested);
    const snapshot = await snapshotWorkspace(nested);
    expect(snapshot.available).toBe(false);
    expect(snapshot.error).toContain('repository root');
  });

  it('degrades truthfully outside a Git repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-workspace-'));
    const snapshot = await snapshotWorkspace(root);
    expect(snapshot.available).toBe(false);
    expect(changedSince(snapshot, snapshot)).toEqual([]);
  });
});

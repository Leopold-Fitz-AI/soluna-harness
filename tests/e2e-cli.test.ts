import { execFile } from 'node:child_process';
import { mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);

describe('installed CLI entry', () => {
  it('runs through an npm-style bin symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-cli-'));
    const command = join(root, 'soluna');
    await symlink(resolve('dist/cli-entry.js'), command);
    const result = await exec(command, ['version']);
    expect(result.stdout.trim()).toBe('0.1.0');
    expect(result.stderr).toBe('');
  });
});

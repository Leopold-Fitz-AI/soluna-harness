import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('config', () => {
  it('layers project and task overrides', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'soluna-'));
    const project = join(directory, '.soluna.toml');
    await writeFile(project, '[roleModels]\nLuna = "project-luna"\n[commands]\ntest = "pnpm test"\n');
    const config = await loadConfig({ machinePath: join(directory, 'none'), userPath: join(directory, 'none'), projectPath: project, taskOverrides: { roleModels: { Luna: 'task-luna' } } });
    expect(config.roleModels.Luna).toBe('task-luna');
    expect(config.commands.test).toBe('pnpm test');
  });
});

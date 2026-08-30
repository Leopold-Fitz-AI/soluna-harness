import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it, vi } from 'vitest';
import { install, uninstall, type CommandRunner } from '../src/install.js';

const successfulRunner: CommandRunner = vi.fn(async () => ({ stdout: '{}', stderr: '', code: 0 }));

describe('installer', () => {
  it('installs a stable payload, merges config, and is idempotent', async () => {
    const home = await mkdtemp(join(tmpdir(), 'soluna-install-'));
    const codexHome = join(home, 'codex');
    const statePath = join(home, 'state');
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, 'config.toml'), 'custom = "keep"\n[features]\nmulti_agent = false\n');
    const options = { home, codexHome, statePath, sourceRoot: process.cwd(), commandRunner: successfulRunner };
    const first = await install(options);
    expect(first.changed).toBe(true);
    const config = parse(await readFile(join(codexHome, 'config.toml'), 'utf8')) as Record<string, any>;
    expect(config.custom).toBe('keep');
    expect(config.features).toMatchObject({ multi_agent: true, hooks: true });
    expect(config.agents.default_subagent_model).toBe('gpt-5.6-luna');
    expect(config.agents.soluna_builder.config_file).toContain('soluna-builder.toml');
    expect(config.mcp_servers.soluna.args[0]).toContain('soluna-mcp.mjs');
    expect(config.hooks.SessionStart[0].hooks[0].type).toBe('command');
    await expect(stat(join(statePath, 'runtime', 'soluna-mcp.mjs'))).resolves.toBeDefined();
    await expect(stat(join(statePath, 'marketplace', '.agents', 'plugins', 'marketplace.json'))).resolves.toBeDefined();
    const second = await install(options);
    expect(second.changed).toBe(false);
  });

  it('restores prior settings and preserves settings changed after install', async () => {
    const home = await mkdtemp(join(tmpdir(), 'soluna-uninstall-'));
    const codexHome = join(home, 'codex');
    const statePath = join(home, 'state');
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, 'config.toml'), '[features]\nmulti_agent = false\nhooks = false\n');
    const options = { home, codexHome, statePath, sourceRoot: process.cwd(), commandRunner: successfulRunner, skipPluginRegistration: true };
    await install(options);
    const installed = parse(await readFile(join(codexHome, 'config.toml'), 'utf8')) as Record<string, any>;
    installed.agents.default_subagent_model = 'user-model-after-install';
    const { stringify } = await import('smol-toml');
    await writeFile(join(codexHome, 'config.toml'), stringify(installed));
    await writeFile(join(statePath, 'runtime', 'soluna-mcp.mjs'), '// user modified payload\n');
    const result = await uninstall(options);
    expect(result.changed).toBe(true);
    expect(result.warnings).toContain('Preserved user-modified Codex setting: agents.default_subagent_model');
    expect(result.warnings).toContain('Preserved user-modified payload file: runtime/soluna-mcp.mjs');
    await expect(stat(join(statePath, 'ownership.json'))).resolves.toBeDefined();
    const restored = parse(await readFile(join(codexHome, 'config.toml'), 'utf8')) as Record<string, any>;
    expect(restored.features).toMatchObject({ multi_agent: false, hooks: false });
    expect(restored.agents.default_subagent_model).toBe('user-model-after-install');
    expect(restored.mcp_servers?.soluna).toBeUndefined();
  });

  it('supports a side-effect-free dry run', async () => {
    const home = await mkdtemp(join(tmpdir(), 'soluna-dry-'));
    const codexHome = join(home, 'codex');
    const statePath = join(home, 'state');
    const result = await install({ home, codexHome, statePath, sourceRoot: process.cwd(), dryRun: true, commandRunner: successfulRunner });
    expect(result.dryRun).toBe(true);
    await expect(stat(join(codexHome, 'config.toml'))).rejects.toThrow();
    await expect(stat(statePath)).rejects.toThrow();
  });
});

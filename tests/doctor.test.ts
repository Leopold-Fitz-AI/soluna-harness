import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { doctor, doctorDsh, doctorDshNative, formatDoctor, type DoctorCommand } from '../src/doctor.js';
import { install, type CommandRunner } from '../src/install.js';

const modelCatalog = JSON.stringify({ models: [
  { slug: 'gpt-5.6-sol', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }] },
  { slug: 'gpt-5.6-luna', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }] },
  { slug: 'gpt-5.6-terra', supported_reasoning_levels: [{ effort: 'high' }] },
] });

function runner(): DoctorCommand & CommandRunner {
  return async (_command, args) => {
    const joined = args.join(' ');
    if (joined === '--version') return { stdout: 'codex-cli 0.150.1\n', stderr: '', code: 0 };
    if (joined.includes('login status')) return { stdout: '', stderr: 'Logged in using ChatGPT', code: 0 };
    if (joined.includes('features list')) return { stdout: 'hooks stable true\nmulti_agent stable true\nplugins stable true\n', stderr: '', code: 0 };
    if (joined.includes('debug models')) return { stdout: modelCatalog, stderr: '', code: 0 };
    if (joined.includes('plugin list')) return { stdout: '[{"pluginId":"soluna-harness@soluna","marketplaceName":"soluna","status":"installed"}]', stderr: '', code: 0 };
    return { stdout: '{}', stderr: '', code: 0 };
  };
}

describe('doctor', () => {
  it('reports missing isolated config without live probes', async () => {
    const home = await mkdtemp(join(tmpdir(), 'soluna-doctor-'));
    const report = await doctor({ home, codexHome: join(home, 'codex'), statePath: join(home, 'state'), commandRunner: runner() });
    expect(report.config.exists).toBe(false);
    expect(report.models.sol?.smokeTested).toBe(false);
    expect(report.healthy).toBe(false);
    expect(formatDoctor(report)).toContain('NEEDS ATTENTION');
  });

  it('reports the native DSH plugin backend independently of Codex plugin installation', async () => {
    const report = await doctorDsh({ commandRunner: runner() });
    expect(report.healthy).toBe(true);
    expect(report.platform).toMatchObject({ name: 'deepseek-harness', installed: true, pluginActive: true });
    expect(report.backend).toEqual({ kind: 'codex-exec', ready: true });
    expect(report.models.luna).toMatchObject({ model: 'gpt-5.6-luna', requestedEffort: 'max', available: true });
  });

  it('reports the native Codex Connect subagent backend without requiring Codex CLI', async () => {
    const smokes: string[] = [];
    const report = await doctorDshNative({
      commandRunner: async (command) => command === 'codex'
        ? ({ stdout: '', stderr: 'not found', code: 127 })
        : ({ stdout: '0.1.0-rc.7\n', stderr: '', code: 0 }),
      live: true,
      host: {
        provider: 'openai-codex',
        subagentProvider: 'spawn',
        listProviders: () => ['openai-codex'],
        listSubagentProviders: () => ['spawn'],
        listModels: async () => [{ id: 'gpt-5.6-sol' }, { id: 'gpt-5.6-luna' }, { id: 'gpt-5.6-terra' }],
        resolveModel: async (_provider, model) => ({ reasoning: { efforts: model.includes('luna') ? [{ id: 'max' }] : [{ id: 'high' }, { id: 'xhigh' }] } }),
        smoke: async (model) => { smokes.push(model); },
      },
    });
    expect(report.healthy).toBe(true);
    expect(report.backend).toEqual({ kind: 'dsh-subagent', ready: true, provider: 'openai-codex', subagentProvider: 'spawn', cliFallback: false });
    expect(report.codex.installed).toBe(false);
    expect(report.auth.status).toBe('authenticated');
    expect(smokes).toEqual(['gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.6-terra']);
  });

  it('reports an installed catalog-verified harness as healthy', async () => {
    const home = await mkdtemp(join(tmpdir(), 'soluna-doctor-'));
    const codexHome = join(home, 'codex');
    const statePath = join(home, 'state');
    const commandRunner = runner();
    await install({ home, codexHome, statePath, sourceRoot: process.cwd(), commandRunner });
    const report = await doctor({ home, codexHome, statePath, commandRunner });
    expect(report.healthy).toBe(true);
    expect(report.mcp.runtimeExists).toBe(true);
    expect(report.agents).toMatchObject({ configured: 6, existing: 6, expected: 6 });
    expect(report.models.luna).toMatchObject({ model: 'gpt-5.6-luna', requestedEffort: 'max', catalog: true, effortSupported: true, smokeTested: false });
    expect(report.hooks.missing).toEqual([]);
  });
});

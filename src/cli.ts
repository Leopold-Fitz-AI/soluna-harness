#!/usr/bin/env node
import { doctor, doctorDsh, formatDoctor } from './doctor.js';
import { dshPluginStatus, installDsh, uninstallDsh } from './dsh-install.js';
import { install, status as installStatus, uninstall } from './install.js';
import { SolunaOrchestrator } from './orchestrator.js';
import { startStdioServer } from './server.js';
import { RunStore } from './storage.js';

function optionValue(args: string[], key: string): string | undefined {
  const index = args.indexOf(key);
  return index >= 0 ? args[index + 1] : undefined;
}

function optionValues(args: string[], key: string): string[] {
  return args.flatMap((value, index) => value === key && args[index + 1] ? [args[index + 1]!] : []);
}

function paths(args: string[]) {
  const sourceRoot = optionValue(args, '--source-root');
  const codexHome = optionValue(args, '--codex-home');
  const statePath = optionValue(args, '--install-dir') ?? optionValue(args, '--state-dir');
  const runStatePath = optionValue(args, '--run-state-dir');
  const cwd = optionValue(args, '--cwd');
  return {
    ...(sourceRoot ? { sourceRoot } : {}),
    ...(codexHome ? { codexHome } : {}),
    ...(statePath ? { statePath } : {}),
    ...(runStatePath ? { runStatePath } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function positional(args: string[]): string[] {
  const optionsWithValues = new Set(['--source-root', '--codex-home', '--install-dir', '--state-dir', '--run-state-dir', '--cwd', '--task', '--platform', '--dsh-profile', '--dsh-home', '--package-spec']);
  const result: string[] = [];
  for (let index = 1; index < args.length; index += 1) {
    const value = args[index]!;
    if (optionsWithValues.has(value)) { index += 1; continue; }
    if (!value.startsWith('--')) result.push(value);
  }
  return result;
}

function createOrchestrator(runStatePath?: string): SolunaOrchestrator {
  return new SolunaOrchestrator({ store: new RunStore(runStatePath) });
}

function print(value: unknown, json = true): void {
  process.stdout.write(`${json ? JSON.stringify(value, null, 2) : String(value)}\n`);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const command = !argv[0] || argv[0].startsWith('--') ? 'install' : argv[0];
  const resolved = paths(argv);
  const platform = optionValue(argv, '--platform') ?? 'codex';
  if (!['codex', 'dsh', 'all'].includes(platform)) throw new Error('--platform must be codex, dsh, or all');
  const dshOptions = {
    profiles: optionValues(argv, '--dsh-profile'),
    ...(optionValue(argv, '--dsh-home') ? { dshHome: optionValue(argv, '--dsh-home')! } : {}),
    ...(optionValue(argv, '--package-spec') ? { packageSpec: optionValue(argv, '--package-spec')! } : {}),
    dryRun: argv.includes('--dry-run'),
  };
  const json = argv.includes('--json');
  const installOptions = {
    ...(resolved.sourceRoot ? { sourceRoot: resolved.sourceRoot } : {}),
    ...(resolved.codexHome ? { codexHome: resolved.codexHome } : {}),
    ...(resolved.statePath ? { statePath: resolved.statePath } : {}),
  };
  try {
    if (command === 'serve') {
      await startStdioServer({ orchestrator: createOrchestrator(resolved.runStatePath) });
      return 0;
    }
    if (command === 'install') {
      const codex = platform === 'dsh' ? undefined : await install({ ...installOptions, dryRun: argv.includes('--dry-run') });
      const dsh = platform === 'codex' ? undefined : await installDsh(dshOptions);
      print(platform === 'codex' ? codex : platform === 'dsh' ? dsh : { codex, dsh });
      return 0;
    }
    if (command === 'uninstall') {
      const codex = platform === 'dsh' ? undefined : await uninstall({ ...installOptions, dryRun: argv.includes('--dry-run') });
      const dsh = platform === 'codex' ? undefined : await uninstallDsh(dshOptions);
      print(platform === 'codex' ? codex : platform === 'dsh' ? dsh : { codex, dsh });
      return 0;
    }
    if (command === 'doctor') {
      if (platform === 'dsh') {
        const profiles = dshOptions.profiles.length ? dshOptions.profiles : ['web'];
        const pluginActive = (await Promise.all(profiles.map((profile) => dshPluginStatus(profile, dshOptions)))).every((status) => status.installed && status.bundleActive);
        const report = await doctorDsh({ live: argv.includes('--live'), pluginActive });
        print(report);
        return report.healthy ? 0 : 1;
      }
      const report = await doctor({ ...installOptions, live: argv.includes('--live') });
      if (platform === 'all') {
        const profiles = dshOptions.profiles.length ? dshOptions.profiles : ['web'];
        const pluginActive = (await Promise.all(profiles.map((profile) => dshPluginStatus(profile, dshOptions)))).every((status) => status.installed && status.bundleActive);
        const dshReport = await doctorDsh({ live: argv.includes('--live'), pluginActive });
        print({ codex: report, dsh: dshReport });
        return report.healthy && dshReport.healthy ? 0 : 1;
      }
      print(formatDoctor(report, json), false);
      return report.healthy ? 0 : 1;
    }
    if (command === 'version') {
      print('0.1.0', false);
      return 0;
    }

    const orchestrator = createOrchestrator(resolved.runStatePath);
    const args = positional(argv);
    if (command === 'status') {
      if (args[0]) print(await orchestrator.status(args[0]));
      else if (platform === 'dsh') print({ installation: await Promise.all((dshOptions.profiles.length ? dshOptions.profiles : ['web']).map(async (profile) => ({ profile, ...await dshPluginStatus(profile, dshOptions) }))), runs: await orchestrator.status() });
      else print({ installation: await installStatus(installOptions), runs: await orchestrator.status() });
      return 0;
    }
    if (command === 'run') {
      const task = optionValue(argv, '--task') ?? args.join(' ');
      if (!task) throw new Error('Usage: soluna run "task" [--cwd PATH]');
      const result = await orchestrator.run({ task, cwd: resolved.cwd ?? process.cwd(), mode: argv.includes('--cooperative') ? 'cooperative' : 'exec' });
      print(result);
      return result.action === 'failed' ? 1 : 0;
    }
    if (command === 'resume') {
      const runId = args[0];
      if (!runId) throw new Error('Usage: soluna resume RUN_ID');
      print(await orchestrator.resume(runId));
      return 0;
    }
    if (command === 'cancel') {
      const runId = args[0];
      if (!runId) throw new Error('Usage: soluna cancel RUN_ID');
      print(await orchestrator.cancel(runId));
      return 0;
    }
    if (command === '--help' || command === 'help') {
      print('soluna install|uninstall|doctor|status [RUN_ID]|run "TASK"|resume RUN_ID|cancel RUN_ID|serve|version [--platform codex|dsh|all] [--dsh-profile web] [--package-spec SPEC] [--json] [--dry-run] [--cwd PATH]', false);
      return 0;
    }
    process.stderr.write(`Unknown command: ${command}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => { process.exitCode = code; });
}

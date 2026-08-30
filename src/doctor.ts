import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'smol-toml';

const execFileAsync = promisify(execFile);
const ROLES = {
  sol: { agent: 'soluna_reviewer', fallbackModel: 'gpt-5.6-sol', effort: 'high' },
  luna: { agent: 'soluna_builder', fallbackModel: 'gpt-5.6-luna', effort: 'max' },
  terra: { agent: 'soluna_escalation', fallbackModel: 'gpt-5.6-terra', effort: 'high' },
} as const;
const EVENTS = ['SessionStart', 'SubagentStart', 'SubagentStop', 'Stop'] as const;
const AGENT_KEYS = ['soluna_planner', 'soluna_explorer', 'soluna_builder', 'soluna_tester', 'soluna_reviewer', 'soluna_escalation'] as const;

export interface DoctorCommand {
  (command: string, args: string[], options: { env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string; code: number }>;
}

export interface DoctorOptions {
  home?: string;
  codexHome?: string;
  statePath?: string;
  sourceRoot?: string;
  json?: boolean;
  live?: boolean;
  commandRunner?: DoctorCommand;
}

export interface ModelDiagnosis {
  model: string;
  requestedEffort: string;
  configured: boolean;
  catalog: boolean;
  supportedEfforts: string[];
  effortSupported: boolean;
  /** Whether the backend can apply the requested effort, not merely catalog-check it. */
  effortApplied?: boolean;
  criticalEffortSupported?: boolean;
  smokeTested: boolean;
  available: boolean;
  error?: string;
}

export interface DoctorReport {
  healthy: boolean;
  codex: { installed: boolean; version?: string; strictConfig: boolean; error?: string };
  auth: { configured: boolean; status: 'authenticated' | 'unknown' | 'unauthenticated' };
  config: { exists: boolean; valid: boolean; path: string };
  plugin: { manifest: boolean; marketplace: boolean; registered: boolean };
  mcp: { configured: boolean; executable?: string; runtime?: string; runtimeExists: boolean };
  agents: { configured: number; existing: number; expected: number };
  hooks: { configured: string[]; missing: string[] };
  features: { multiAgent: boolean; hooks: boolean; available: { multiAgent: boolean; hooks: boolean; plugins: boolean } };
  models: Record<string, ModelDiagnosis>;
  backend: { nativeCooperative: boolean; execFallback: boolean };
}

type Table = Record<string, unknown>;

function table(value: unknown): Table {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Table : {};
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function defaultRunner(command: string, args: string[], options: { env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execFileAsync(command, args, { env: options.env, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...(options.signal ? { signal: options.signal } : {}) });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: typeof failure.code === 'number' ? failure.code : 1 };
  }
}

async function readToml(path: string): Promise<Table | undefined> {
  try { return table(parse(await readFile(path, 'utf8'))); } catch { return undefined; }
}

function parseCatalog(text: string): Map<string, string[]> {
  try {
    const value = JSON.parse(text) as { models?: Array<{ slug?: unknown; supported_reasoning_levels?: Array<{ effort?: unknown }> }> };
    return new Map((value.models ?? []).flatMap((model) => typeof model.slug === 'string' ? [[model.slug, (model.supported_reasoning_levels ?? []).flatMap((entry) => typeof entry.effort === 'string' ? [entry.effort] : [])] as const] : []));
  } catch { return new Map(); }
}

function featureAvailable(output: string, name: string): boolean {
  return output.split(/\r?\n/).some((line) => line.trim().startsWith(`${name} `) && !line.includes('removed'));
}

export async function doctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const home = options.home ?? homedir();
  const codexHome = options.codexHome ?? join(home, '.codex');
  const statePath = options.statePath ?? join(home, '.local', 'share', 'soluna-harness');
  const configPath = join(codexHome, 'config.toml');
  const run = options.commandRunner ?? defaultRunner;
  const env = { ...process.env, CODEX_HOME: codexHome };

  const versionResult = await run('codex', ['--version'], { env });
  const featuresResult = await run('codex', ['features', 'list'], { env });
  const codex = versionResult.code === 0
    ? { installed: true, version: versionResult.stdout.trim().split(/\r?\n/)[0] || 'unknown', strictConfig: featuresResult.code === 0 }
    : { installed: false, strictConfig: false, error: 'codex executable unavailable' };
  const authResult = await run('codex', ['login', 'status'], { env });
  const authStatus: DoctorReport['auth']['status'] = authResult.code === 0 ? 'authenticated' : /not logged|unauth/i.test(`${authResult.stdout}\n${authResult.stderr}`) ? 'unauthenticated' : 'unknown';

  const configExists = await exists(configPath);
  const config = configExists ? await readToml(configPath) : undefined;
  const valid = config !== undefined;
  const cfg = config ?? {};
  const machinePolicy = await readToml('/etc/soluna/config.toml') ?? {};
  const solunaPolicy = await readToml(join(home, '.config', 'soluna', 'config.toml')) ?? {};
  const projectPolicy = await readToml(join(process.cwd(), '.soluna.toml')) ?? {};
  const policyModels = { ...table(machinePolicy.roleModels), ...table(solunaPolicy.roleModels), ...table(projectPolicy.roleModels) };
  const policyEfforts = { ...table(machinePolicy.roleEfforts), ...table(solunaPolicy.roleEfforts), ...table(projectPolicy.roleEfforts) };
  const featuresTable = table(cfg.features);
  const featureOutput = `${featuresResult.stdout}\n${featuresResult.stderr}`;

  const catalogResult = await run('codex', ['debug', 'models'], { env });
  const catalog = parseCatalog(catalogResult.stdout);
  const agentsTable = table(cfg.agents);
  const models: DoctorReport['models'] = {};
  let configuredAgents = 0;
  let existingAgents = 0;
  for (const key of AGENT_KEYS) {
    const configFile = table(agentsTable[key]).config_file;
    if (typeof configFile === 'string') {
      configuredAgents += 1;
      if (await readToml(configFile)) existingAgents += 1;
    }
  }
  for (const [role, definition] of Object.entries(ROLES)) {
    const entry = table(agentsTable[definition.agent]);
    const configFile = typeof entry.config_file === 'string' ? entry.config_file : undefined;
    const agentConfig = configFile ? await readToml(configFile) : undefined;
    const roleKey = role === 'sol' ? 'Sol' : role === 'luna' ? 'Luna' : 'Terra';
    const model = typeof policyModels[roleKey] === 'string' ? policyModels[roleKey] : typeof agentConfig?.model === 'string' ? agentConfig.model : definition.fallbackModel;
    const requestedEffort = typeof policyEfforts[roleKey] === 'string' ? policyEfforts[roleKey] : typeof agentConfig?.model_reasoning_effort === 'string' ? agentConfig.model_reasoning_effort : definition.effort;
    const supportedEfforts = catalog.get(model) ?? [];
    const criticalEffortSupported = role !== 'sol' || supportedEfforts.includes('xhigh');
    const diagnosis: ModelDiagnosis = {
      model,
      requestedEffort,
      configured: Boolean(agentConfig),
      catalog: catalog.has(model),
      supportedEfforts,
      effortSupported: supportedEfforts.includes(requestedEffort),
      criticalEffortSupported,
      smokeTested: false,
      available: catalog.has(model) && supportedEfforts.includes(requestedEffort) && criticalEffortSupported,
    };
    if (options.live && diagnosis.available) {
      const smoke = await run('codex', [
        'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
        '-C', process.cwd(), '-m', model, '-c', `model_reasoning_effort="${requestedEffort}"`,
        'Reply exactly SOLUNA_OK. Do not use tools.',
      ], { env });
      diagnosis.smokeTested = true;
      diagnosis.available = smoke.code === 0 && /SOLUNA_OK/.test(`${smoke.stdout}\n${smoke.stderr}`);
      if (!diagnosis.available) diagnosis.error = `Smoke test failed with exit ${smoke.code}.`;
    }
    models[role] = diagnosis;
  }

  const hooksTable = table(cfg.hooks);
  const configuredHooks = EVENTS.filter((event) => Array.isArray(hooksTable[event]));
  const mcp = table(table(cfg.mcp_servers).soluna);
  const runtime = Array.isArray(mcp.args) && typeof mcp.args[0] === 'string' ? mcp.args[0] : undefined;
  const marketplacePath = join(statePath, 'marketplace', '.agents', 'plugins', 'marketplace.json');
  const manifestPath = join(statePath, 'marketplace', 'plugins', 'soluna-harness', '.codex-plugin', 'plugin.json');
  const pluginList = await run('codex', ['plugin', 'list', '--json'], { env });
  let pluginRegistered = false;
  if (pluginList.code === 0) {
    try {
      const parsed = JSON.parse(pluginList.stdout) as { installed?: Array<{ pluginId?: unknown; marketplaceName?: unknown }> } | Array<{ pluginId?: unknown; marketplaceName?: unknown }>;
      const entries = Array.isArray(parsed) ? parsed : parsed.installed ?? [];
      pluginRegistered = entries.some((entry) => entry.pluginId === 'soluna-harness@soluna' || (entry.pluginId === 'soluna-harness' && entry.marketplaceName === 'soluna'));
    } catch { pluginRegistered = pluginList.stdout.split(/\r?\n/).some((line) => /^soluna-harness@soluna(?:\s|$)/.test(line.trim())); }
  }
  const manifestExists = await exists(manifestPath);
  const marketplaceExists = await exists(marketplacePath);
  const mcpConfigured = typeof mcp.command === 'string' && mcp.command.length > 0 && typeof runtime === 'string' && runtime.endsWith('soluna-mcp.mjs') && typeof mcp.cwd === 'string' && mcp.cwd === dirname(runtime);
  const availableFeatures = { multiAgent: featureAvailable(featureOutput, 'multi_agent'), hooks: featureAvailable(featureOutput, 'hooks'), plugins: featureAvailable(featureOutput, 'plugins') };
  const nativeAvailable = availableFeatures.multiAgent && featuresTable.multi_agent === true;
  const runtimeExists = runtime ? await exists(runtime) : false;
  const healthy = codex.installed && codex.strictConfig && authStatus === 'authenticated' && valid && runtimeExists && mcpConfigured
    && manifestExists && marketplaceExists && pluginRegistered
    && featuresTable.multi_agent === true && featuresTable.hooks === true && availableFeatures.multiAgent && availableFeatures.hooks && availableFeatures.plugins
    && configuredAgents === AGENT_KEYS.length && existingAgents === AGENT_KEYS.length
    && configuredHooks.length === EVENTS.length && Object.values(models).every((model) => model.available);

  return {
    healthy,
    codex,
    auth: { configured: authStatus === 'authenticated', status: authStatus },
    config: { exists: configExists, valid, path: configPath },
    plugin: { manifest: manifestExists, marketplace: marketplaceExists, registered: pluginRegistered },
    mcp: { configured: mcpConfigured, ...(typeof mcp.command === 'string' ? { executable: mcp.command } : {}), ...(runtime ? { runtime } : {}), runtimeExists },
    agents: { configured: configuredAgents, existing: existingAgents, expected: AGENT_KEYS.length },
    hooks: { configured: [...configuredHooks], missing: EVENTS.filter((event) => !configuredHooks.includes(event)) },
    features: {
      multiAgent: featuresTable.multi_agent === true,
      hooks: featuresTable.hooks === true,
      available: availableFeatures,
    },
    models,
    backend: { nativeCooperative: nativeAvailable, execFallback: codex.installed },
  };
}

export interface DshDoctorOptions {
  home?: string;
  cwd?: string;
  live?: boolean;
  signal?: AbortSignal;
  commandRunner?: DoctorCommand;
  pluginActive?: boolean;
}

export interface DshDoctorReport {
  healthy: boolean;
  platform: { name: 'deepseek-harness'; installed: boolean; version?: string; pluginActive: boolean };
  codex: { installed: boolean; version?: string };
  auth: { status: 'authenticated' | 'unknown' | 'unauthenticated'; source?: 'codex-cli' | 'live-model-smoke' | 'not-observed' };
  models: Record<string, ModelDiagnosis>;
  backend: { kind: 'codex-exec'; ready: boolean } | { kind: 'dsh-subagent'; ready: boolean; provider: string; subagentProvider: string; cliFallback: boolean };
  state: { directory: string };
}

export interface DshNativeDoctorHost {
  provider: string;
  subagentProvider: string;
  listProviders(): string[];
  listSubagentProviders(): string[];
  listModels(provider: string): Promise<readonly { id: string }[]>;
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: readonly { id: string }[] } }>;
  smoke?(model: string, effort: string): Promise<void>;
}

export interface DshNativeDoctorOptions {
  host: DshNativeDoctorHost;
  home?: string;
  cwd?: string;
  live?: boolean;
  signal?: AbortSignal;
  commandRunner?: DoctorCommand;
  pluginActive?: boolean;
}

export async function doctorDshNative(options: DshNativeDoctorOptions): Promise<DshDoctorReport> {
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const run = options.commandRunner ?? defaultRunner;
  const callOptions = { env: { ...process.env }, ...(options.signal ? { signal: options.signal } : {}) };
  const [dshVersion, codexVersion] = await Promise.all([
    run('dsh', ['--version'], callOptions),
    run('codex', ['--version'], callOptions),
  ]);
  const machinePolicy = await readToml('/etc/soluna/config.toml') ?? {};
  const userPolicy = await readToml(join(home, '.config', 'soluna', 'config.toml')) ?? {};
  const projectPolicy = await readToml(join(cwd, '.soluna.toml')) ?? {};
  const policyModels = { ...table(machinePolicy.roleModels), ...table(userPolicy.roleModels), ...table(projectPolicy.roleModels) };
  const policyEfforts = { ...table(machinePolicy.roleEfforts), ...table(userPolicy.roleEfforts), ...table(projectPolicy.roleEfforts) };
  const providerAvailable = options.host.listProviders().includes(options.host.provider);
  const subagentAvailable = options.host.listSubagentProviders().includes(options.host.subagentProvider);
  let catalog: readonly { id: string }[] = [];
  if (providerAvailable) {
    try { catalog = await options.host.listModels(options.host.provider); } catch { /* exact model resolution below remains authoritative */ }
  }
  const models: Record<string, ModelDiagnosis> = {};
  for (const [role, definition] of Object.entries(ROLES)) {
    const roleKey = role === 'sol' ? 'Sol' : role === 'luna' ? 'Luna' : 'Terra';
    const model = typeof policyModels[roleKey] === 'string' ? policyModels[roleKey] : definition.fallbackModel;
    const requestedEffort = typeof policyEfforts[roleKey] === 'string' ? policyEfforts[roleKey] : definition.effort;
    let resolved = false;
    let supportedEfforts: string[] = [];
    let error: string | undefined;
    if (providerAvailable) {
      try {
        const info = await options.host.resolveModel(options.host.provider, model, options.signal);
        resolved = true;
        supportedEfforts = info.reasoning?.efforts.map((item) => item.id) ?? [];
      } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    } else error = `DSH model provider "${options.host.provider}" is not registered`;
    const effortSupported = supportedEfforts.length === 0 || supportedEfforts.includes(requestedEffort);
    const criticalEffortSupported = role !== 'sol' || supportedEfforts.length === 0 || supportedEfforts.includes('xhigh');
    const diagnosis: ModelDiagnosis = {
      model, requestedEffort, configured: true,
      catalog: catalog.some((item) => item.id === model) || resolved,
      supportedEfforts, effortSupported, effortApplied: false, criticalEffortSupported,
      smokeTested: false,
      available: providerAvailable && subagentAvailable && resolved && effortSupported && criticalEffortSupported,
      ...(error ? { error } : {}),
    };
    if (options.live && diagnosis.available) {
      diagnosis.smokeTested = true;
      try {
        if (!options.host.smoke) throw new Error('native live smoke callback is unavailable');
        await options.host.smoke(model, requestedEffort);
      } catch (cause) {
        diagnosis.available = false;
        diagnosis.error = cause instanceof Error ? cause.message : String(cause);
      }
    }
    models[role] = diagnosis;
  }
  const pluginActive = options.pluginActive ?? true;
  const backendReady = providerAvailable && subagentAvailable && Object.values(models).every((model) => model.available);
  const installed = dshVersion.code === 0 || pluginActive;
  return {
    healthy: installed && pluginActive && backendReady,
    platform: { name: 'deepseek-harness', installed, ...(dshVersion.code === 0 ? { version: dshVersion.stdout.trim().split(/\r?\n/)[0] || 'unknown' } : {}), pluginActive },
    codex: { installed: codexVersion.code === 0, ...(codexVersion.code === 0 ? { version: codexVersion.stdout.trim().split(/\r?\n/)[0] || 'unknown' } : {}) },
    auth: options.live
      ? { status: backendReady ? 'authenticated' : 'unknown', source: 'live-model-smoke' }
      : { status: 'unknown', source: 'not-observed' },
    models,
    backend: { kind: 'dsh-subagent', ready: backendReady, provider: options.host.provider, subagentProvider: options.host.subagentProvider, cliFallback: codexVersion.code === 0 },
    state: { directory: process.env['XDG_STATE_HOME'] ? join(process.env['XDG_STATE_HOME'], 'soluna') : join(home, '.local', 'state', 'soluna') },
  };
}

export async function doctorDsh(options: DshDoctorOptions = {}): Promise<DshDoctorReport> {
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const run = options.commandRunner ?? defaultRunner;
  const env = { ...process.env };
  const callOptions = { env, ...(options.signal ? { signal: options.signal } : {}) };
  const [dshVersion, codexVersion, authResult, catalogResult] = await Promise.all([
    run('dsh', ['--version'], callOptions),
    run('codex', ['--version'], callOptions),
    run('codex', ['login', 'status'], callOptions),
    run('codex', ['debug', 'models'], callOptions),
  ]);
  const authStatus: DshDoctorReport['auth']['status'] = authResult.code === 0 ? 'authenticated' : /not logged|unauth/i.test(`${authResult.stdout}\n${authResult.stderr}`) ? 'unauthenticated' : 'unknown';
  const machinePolicy = await readToml('/etc/soluna/config.toml') ?? {};
  const userPolicy = await readToml(join(home, '.config', 'soluna', 'config.toml')) ?? {};
  const projectPolicy = await readToml(join(cwd, '.soluna.toml')) ?? {};
  const policyModels = { ...table(machinePolicy.roleModels), ...table(userPolicy.roleModels), ...table(projectPolicy.roleModels) };
  const policyEfforts = { ...table(machinePolicy.roleEfforts), ...table(userPolicy.roleEfforts), ...table(projectPolicy.roleEfforts) };
  const catalog = parseCatalog(catalogResult.stdout);
  const models: Record<string, ModelDiagnosis> = {};
  for (const [role, definition] of Object.entries(ROLES)) {
    const roleKey = role === 'sol' ? 'Sol' : role === 'luna' ? 'Luna' : 'Terra';
    const model = typeof policyModels[roleKey] === 'string' ? policyModels[roleKey] : definition.fallbackModel;
    const requestedEffort = typeof policyEfforts[roleKey] === 'string' ? policyEfforts[roleKey] : definition.effort;
    const supportedEfforts = catalog.get(model) ?? [];
    const criticalEffortSupported = role !== 'sol' || supportedEfforts.includes('xhigh');
    const diagnosis: ModelDiagnosis = {
      model, requestedEffort, configured: true, catalog: catalog.has(model), supportedEfforts,
      effortSupported: supportedEfforts.includes(requestedEffort), criticalEffortSupported,
      smokeTested: false, available: catalog.has(model) && supportedEfforts.includes(requestedEffort) && criticalEffortSupported,
    };
    if (options.live && diagnosis.available) {
      const smoke = await run('codex', [
        'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-C', cwd,
        '-m', model, '-c', `model_reasoning_effort="${requestedEffort}"`, 'Reply exactly SOLUNA_OK. Do not use tools.',
      ], callOptions);
      diagnosis.smokeTested = true;
      diagnosis.available = smoke.code === 0 && /SOLUNA_OK/.test(`${smoke.stdout}\n${smoke.stderr}`);
      if (!diagnosis.available) diagnosis.error = `Smoke test failed with exit ${smoke.code}.`;
    }
    models[role] = diagnosis;
  }
  const dshInstalled = dshVersion.code === 0;
  const pluginActive = options.pluginActive ?? true;
  const codexInstalled = codexVersion.code === 0;
  const backendReady = codexInstalled && authStatus === 'authenticated' && Object.values(models).every((model) => model.available);
  return {
    healthy: dshInstalled && pluginActive && backendReady,
    platform: { name: 'deepseek-harness', installed: dshInstalled, ...(dshInstalled ? { version: dshVersion.stdout.trim().split(/\r?\n/)[0] || 'unknown' } : {}), pluginActive },
    codex: { installed: codexInstalled, ...(codexInstalled ? { version: codexVersion.stdout.trim().split(/\r?\n/)[0] || 'unknown' } : {}) },
    auth: { status: authStatus }, models, backend: { kind: 'codex-exec', ready: backendReady },
    state: { directory: process.env['XDG_STATE_HOME'] ? join(process.env['XDG_STATE_HOME'], 'soluna') : join(home, '.local', 'state', 'soluna') },
  };
}

export const runDoctor = doctor;

export function formatDoctor(report: DoctorReport, json = false): string {
  if (json) return JSON.stringify(report, null, 2);
  const modelLines = Object.entries(report.models).map(([role, value]) => `${role.padEnd(6)} ${value.model} / ${value.requestedEffort}: ${value.available ? value.smokeTested ? 'SMOKE-OK' : 'CATALOG-OK' : 'UNAVAILABLE'}`);
  return [
    `Soluna: ${report.healthy ? 'HEALTHY' : 'NEEDS ATTENTION'}`,
    `Codex: ${report.codex.installed ? `${report.codex.version} (${report.codex.strictConfig ? 'strict config OK' : 'config invalid'})` : 'not found'}`,
    `Auth: ${report.auth.status}`,
    `Plugin: ${report.plugin.registered ? 'registered' : report.plugin.manifest ? 'payload installed' : 'missing'}`,
    `MCP: ${report.mcp.configured && report.mcp.runtimeExists ? 'ready' : 'missing or incomplete'}`,
    `Agents: ${report.agents.existing}/${report.agents.expected}`,
    `Hooks: ${report.hooks.missing.length === 0 ? 'ready' : `missing ${report.hooks.missing.join(', ')}`}`,
    ...modelLines,
  ].join('\n');
}

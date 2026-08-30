import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'smol-toml';

const execFileAsync = promisify(execFile);
const OWNER = 'soluna-harness';
const MARKETPLACE = 'soluna';
const AGENT_NAMES = ['planner', 'explorer', 'builder', 'tester', 'reviewer', 'escalation'] as const;
const HOOK_EVENTS = ['SessionStart', 'SubagentStart', 'SubagentStop', 'Stop'] as const;

export interface CommandRunner {
  (command: string, args: string[], options: { env: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string; code: number }>;
}

export interface InstallOptions {
  home?: string;
  codexHome?: string;
  statePath?: string;
  dryRun?: boolean;
  sourceRoot?: string;
  commandRunner?: CommandRunner;
  skipPluginRegistration?: boolean;
}

export interface InstallResult {
  changed: boolean;
  dryRun: boolean;
  configPath: string;
  statePath: string;
  backupPath?: string;
  files: string[];
  warnings: string[];
}

interface Snapshot { present: boolean; value?: unknown }
interface OwnershipState {
  version: 1 | 2;
  owner: typeof OWNER;
  prior: Record<string, Snapshot>;
  installed: Record<string, Snapshot>;
  payload?: Record<string, string>;
}

type Table = Record<string, unknown>;

function packageRoot(): string {
  return resolve(fileURLToPath(new URL('..', import.meta.url)));
}

function table(value: unknown): Table {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Table : {};
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

async function hashFile(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function rejectExactSymlink(path: string): Promise<void> {
  try { if ((await lstat(path)).isSymbolicLink()) throw new Error(`Installer path must not be a symlink: ${path}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function canonicalizeRoot(path: string): Promise<string> {
  const missing: string[] = [];
  let cursor = resolve(path);
  while (!(await exists(cursor))) { missing.unshift(basename(cursor)); cursor = dirname(cursor); }
  let canonical = await realpath(cursor);
  for (const segment of missing) {
    canonical = join(canonical, segment);
    try { await mkdir(canonical); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await rejectExactSymlink(canonical);
    canonical = await realpath(canonical);
  }
  return canonical;
}

async function rejectSymlinks(root: string): Promise<void> {
  let info;
  try { info = await lstat(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (info.isSymbolicLink()) throw new Error(`Installer-owned path must not be a symlink: ${root}`);
  if (!info.isDirectory()) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Installer-owned path must not be a symlink: ${path}`);
    if (entry.isDirectory()) await rejectSymlinks(path);
  }
}

async function atomicWrite(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, value, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, path);
}

async function backup(path: string, dryRun: boolean): Promise<string | undefined> {
  if (!(await exists(path))) return undefined;
  const destination = `${path}.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (!dryRun) await copyFile(path, destination);
  return destination;
}

function snapshot(root: Table, dottedPath: string): Snapshot {
  const keys = dottedPath.split('.');
  let current: unknown = root;
  for (const key of keys) {
    if (!current || typeof current !== 'object' || Array.isArray(current) || !(key in current)) return { present: false };
    current = (current as Table)[key];
  }
  return { present: true, value: structuredClone(current) };
}

function assign(root: Table, dottedPath: string, value: unknown): void {
  const keys = dottedPath.split('.');
  let current = root;
  for (const key of keys.slice(0, -1)) {
    const child = table(current[key]);
    current[key] = child;
    current = child;
  }
  current[keys.at(-1)!] = value;
}

function remove(root: Table, dottedPath: string): void {
  const keys = dottedPath.split('.');
  let current = root;
  for (const key of keys.slice(0, -1)) {
    const child = current[key];
    if (!child || typeof child !== 'object' || Array.isArray(child)) return;
    current = child as Table;
  }
  delete current[keys.at(-1)!];
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function shellQuote(value: string): string {
  if (process.platform === 'win32') return `"${value.replaceAll('"', '\\"')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function defaultRunner(command: string, args: string[], options: { env: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execFileAsync(command, args, { env: options.env });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? failure.message, code: typeof failure.code === 'number' ? failure.code : 1 };
  }
}

async function syncFile(source: string, destination: string, dryRun: boolean, required = true): Promise<boolean> {
  if (!(await exists(source))) {
    if (required) throw new Error(`Required Soluna distribution file is missing: ${source}`);
    return false;
  }
  const sourceText = await readFile(source);
  let unchanged = false;
  try { unchanged = Buffer.compare(sourceText, await readFile(destination)) === 0; } catch { /* missing destination */ }
  if (unchanged) return false;
  if (!dryRun) {
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, sourceText, { mode: 0o600 });
    await rename(temporary, destination);
  }
  return true;
}

async function syncTree(source: string, destination: string, dryRun: boolean, files: string[]): Promise<boolean> {
  if (!(await exists(source))) throw new Error(`Required Soluna distribution directory is missing: ${source}`);
  let changed = false;
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) changed = await syncTree(from, to, dryRun, files) || changed;
    else if (entry.isFile()) { changed = await syncFile(from, to, dryRun) || changed; files.push(to); }
  }
  return changed;
}

async function loadOwnership(path: string): Promise<OwnershipState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as OwnershipState;
    return (parsed.version === 1 || parsed.version === 2) && parsed.owner === OWNER ? parsed : undefined;
  } catch { return undefined; }
}

function marketplaceManifest(): string {
  return JSON.stringify({
    name: MARKETPLACE,
    interface: { displayName: 'Soluna Harness' },
    plugins: [{
      name: OWNER,
      source: { source: 'local', path: `./plugins/${OWNER}` },
      policy: { installation: 'AVAILABLE' },
      category: 'Developer Tools',
    }],
  }, null, 2);
}

async function syncPayload(sourceRoot: string, statePath: string, dryRun: boolean): Promise<{ changed: boolean; files: string[] }> {
  const runtimeDir = join(statePath, 'runtime');
  const pluginDir = join(statePath, 'marketplace', 'plugins', OWNER);
  const files: string[] = [];
  let changed = false;
  const bundleSource = join(sourceRoot, 'dist', 'soluna-mcp.mjs');
  const bundleTarget = join(runtimeDir, 'soluna-mcp.mjs');
  changed = await syncFile(bundleSource, bundleTarget, dryRun) || changed;
  files.push(bundleTarget);
  const guardTarget = join(runtimeDir, 'hooks', 'guard.mjs');
  changed = await syncFile(join(sourceRoot, 'hooks', 'guard.mjs'), guardTarget, dryRun) || changed;
  files.push(guardTarget);

  for (const name of AGENT_NAMES) {
    const target = join(statePath, 'agents', `soluna-${name}.toml`);
    changed = await syncFile(join(sourceRoot, 'agents', `soluna-${name}.toml`), target, dryRun) || changed;
    files.push(target);
  }

  changed = await syncFile(join(sourceRoot, '.codex-plugin', 'plugin.json'), join(pluginDir, '.codex-plugin', 'plugin.json'), dryRun) || changed;
  changed = await syncFile(join(sourceRoot, '.mcp.json'), join(pluginDir, '.mcp.json'), dryRun) || changed;
  changed = await syncFile(bundleSource, join(pluginDir, 'dist', 'soluna-mcp.mjs'), dryRun) || changed;
  for (const directory of ['skills', 'schemas']) changed = await syncTree(join(sourceRoot, directory), join(pluginDir, directory), dryRun, files) || changed;
  const marketplacePath = join(statePath, 'marketplace', '.agents', 'plugins', 'marketplace.json');
  const marketplaceText = marketplaceManifest();
  let current = '';
  try { current = await readFile(marketplacePath, 'utf8'); } catch { /* first install */ }
  if (current !== marketplaceText) {
    changed = true;
    if (!dryRun) await atomicWrite(marketplacePath, marketplaceText);
  }
  files.push(join(pluginDir, '.codex-plugin', 'plugin.json'), join(pluginDir, '.mcp.json'), join(pluginDir, 'dist', 'soluna-mcp.mjs'), marketplacePath);
  return { changed, files };
}

export async function install(options: InstallOptions = {}): Promise<InstallResult> {
  const home = options.home ?? homedir();
  let codexHome = resolve(options.codexHome ?? join(home, '.codex'));
  let statePath = resolve(options.statePath ?? join(home, '.local', 'share', 'soluna-harness'));
  const sourceRoot = options.sourceRoot ?? packageRoot();
  const dryRun = options.dryRun ?? false;
  await rejectExactSymlink(codexHome);
  await rejectExactSymlink(statePath);
  if (!dryRun) {
    codexHome = await canonicalizeRoot(codexHome);
    statePath = await canonicalizeRoot(statePath);
  }
  const configPath = join(codexHome, 'config.toml');
  const ownershipPath = join(statePath, 'ownership.json');
  await rejectSymlinks(statePath);
  await rejectSymlinks(configPath);
  const payload = await syncPayload(sourceRoot, statePath, dryRun);
  if (!dryRun) await rejectSymlinks(statePath);
  const oldText = await exists(configPath) ? await readFile(configPath, 'utf8') : '';
  const config = table(oldText.trim() ? parse(oldText) : {});
  const previousOwnership = await loadOwnership(ownershipPath);
  const ownership: OwnershipState = previousOwnership ?? { version: 1, owner: OWNER, prior: {}, installed: {} };

  const ownValue = (path: string, value: unknown): void => {
    if (!(path in ownership.prior)) ownership.prior[path] = snapshot(config, path);
    assign(config, path, value);
    ownership.installed[path] = { present: true, value: structuredClone(value) };
  };

  ownValue('features.multi_agent', true);
  ownValue('features.hooks', true);
  ownValue('agents.enabled', true);
  ownValue('agents.default_subagent_model', 'gpt-5.6-luna');
  ownValue('agents.default_subagent_reasoning_effort', 'max');
  ownValue('agents.max_concurrent_threads_per_session', 4);
  const descriptions: Record<typeof AGENT_NAMES[number], string> = {
    planner: 'Sol architecture planner for validated Soluna implementation packets.',
    explorer: 'Bounded read-only repository reconnaissance for Soluna.',
    builder: 'Luna Max implementation worker controlled by Soluna packets.',
    tester: 'Focused Luna verification and test worker.',
    reviewer: 'Independent Sol architecture and correctness reviewer.',
    escalation: 'Terra repair worker after the Luna retry budget is exhausted.',
  };
  for (const name of AGENT_NAMES) ownValue(`agents.soluna_${name}`, { description: descriptions[name], config_file: join(statePath, 'agents', `soluna-${name}.toml`) });
  ownValue('mcp_servers.soluna', { command: process.execPath, args: [join(statePath, 'runtime', 'soluna-mcp.mjs')], cwd: join(statePath, 'runtime'), startup_timeout_sec: 20, tool_timeout_sec: 3600 });

  const guardCommand = `${shellQuote(process.execPath)} ${shellQuote(join(statePath, 'runtime', 'hooks', 'guard.mjs'))}`;
  for (const event of HOOK_EVENTS) {
    const path = `hooks.${event}`;
    const current = snapshot(config, path);
    const existing = current.present && Array.isArray(current.value) ? current.value : [];
    const handler = { hooks: [{ type: 'command', command: guardCommand, async: true, timeout: 5 }] };
    const value = existing.some((item) => JSON.stringify(item).includes('soluna-harness') || JSON.stringify(item).includes('guard.mjs')) ? existing : [...existing, handler];
    ownValue(path, value);
  }

  ownership.version = 2;
  if (!dryRun) {
    const hashes: Record<string, string> = {};
    for (const file of [...new Set(payload.files)]) {
      const absolute = resolve(file);
      if (!inside(resolve(statePath), absolute)) throw new Error(`Installer payload escaped state root: ${file}`);
      hashes[relative(resolve(statePath), absolute).replaceAll('\\', '/')] = await hashFile(absolute);
    }
    ownership.payload = hashes;
  }
  const nextText = stringify(config);
  const ownershipText = JSON.stringify(ownership, null, 2);
  const priorOwnershipText = await exists(ownershipPath) ? await readFile(ownershipPath, 'utf8') : '';
  const configChanged = nextText !== oldText;
  const ownershipChanged = ownershipText !== priorOwnershipText;
  let backupPath: string | undefined;
  if (configChanged) backupPath = await backup(configPath, dryRun);
  if (!dryRun) {
    if (configChanged) await atomicWrite(configPath, nextText);
    if (ownershipChanged) await atomicWrite(ownershipPath, ownershipText);
  }

  const warnings: string[] = [];
  if (!options.skipPluginRegistration && !dryRun) {
    const run = options.commandRunner ?? defaultRunner;
    const env = { ...process.env, CODEX_HOME: codexHome };
    const marketplaceRoot = join(statePath, 'marketplace');
    const marketplace = await run('codex', ['plugin', 'marketplace', 'add', marketplaceRoot, '--json'], { env });
    if (marketplace.code !== 0 && !/already|exists/i.test(marketplace.stderr)) throw new Error(`Codex marketplace registration failed: ${marketplace.stderr.trim()}`);
    const plugin = await run('codex', ['plugin', 'add', `${OWNER}@${MARKETPLACE}`, '--json'], { env });
    if (plugin.code !== 0 && !/already|installed/i.test(plugin.stderr)) throw new Error(`Codex plugin registration failed: ${plugin.stderr.trim()}`);
  }

  const files = [configPath, ownershipPath, ...payload.files];
  const result = { changed: payload.changed || configChanged || ownershipChanged, dryRun, configPath, statePath, files, warnings };
  return backupPath ? { ...result, backupPath } : result;
}

export async function uninstall(options: InstallOptions = {}): Promise<{ changed: boolean; configPath: string; backupPath?: string; warnings: string[] }> {
  const home = options.home ?? homedir();
  let codexHome = resolve(options.codexHome ?? join(home, '.codex'));
  let statePath = resolve(options.statePath ?? join(home, '.local', 'share', 'soluna-harness'));
  const dryRun = options.dryRun ?? false;
  await rejectExactSymlink(codexHome);
  await rejectExactSymlink(statePath);
  if (await exists(codexHome)) codexHome = await realpath(codexHome);
  if (await exists(statePath)) statePath = await realpath(statePath);
  const configPath = join(codexHome, 'config.toml');
  const ownershipPath = join(statePath, 'ownership.json');
  await rejectSymlinks(statePath);
  await rejectSymlinks(configPath);
  const ownership = await loadOwnership(ownershipPath);
  const warnings: string[] = [];
  if (!ownership) return { changed: false, configPath, warnings: ['No valid Soluna ownership record was found; no files or settings were removed.'] };

  let configChanged = false;
  let backupPath: string | undefined;
  if (await exists(configPath)) {
    const oldText = await readFile(configPath, 'utf8');
    const config = table(parse(oldText));
    for (const [path, installed] of Object.entries(ownership.installed)) {
      const current = snapshot(config, path);
      if (!same(current, installed)) { warnings.push(`Preserved user-modified Codex setting: ${path}`); continue; }
      const prior = ownership.prior[path] ?? { present: false };
      if (prior.present) assign(config, path, prior.value); else remove(config, path);
    }
    const nextText = stringify(config);
    configChanged = nextText !== oldText;
    backupPath = configChanged ? await backup(configPath, dryRun) : undefined;
    if (!dryRun && configChanged) await atomicWrite(configPath, nextText);
  } else warnings.push('Codex config was missing; owned payload cleanup continued.');

  if (!dryRun && !options.skipPluginRegistration) {
    const run = options.commandRunner ?? defaultRunner;
    const env = { ...process.env, CODEX_HOME: codexHome };
    const removePlugin = await run('codex', ['plugin', 'remove', `${OWNER}@${MARKETPLACE}`, '--json'], { env });
    if (removePlugin.code !== 0 && !/not installed|not found/i.test(removePlugin.stderr)) warnings.push(`Codex plugin removal failed: ${removePlugin.stderr.trim()}`);
    const removeMarketplace = await run('codex', ['plugin', 'marketplace', 'remove', MARKETPLACE, '--json'], { env });
    if (removeMarketplace.code !== 0 && !/not found/i.test(removeMarketplace.stderr)) warnings.push(`Codex marketplace removal failed: ${removeMarketplace.stderr.trim()}`);
  }

  let payloadChanged = false;
  let preservedPayload = false;
  if (!ownership.payload) { preservedPayload = true; warnings.push('Legacy ownership record has no payload hashes; stale files were preserved for safety.'); }
  for (const [relativePath, expectedHash] of Object.entries(ownership.payload ?? {})) {
    const path = resolve(statePath, relativePath);
    if (!inside(statePath, path)) { preservedPayload = true; warnings.push(`Ignored unsafe owned payload path: ${relativePath}`); continue; }
    try {
      if ((await lstat(path)).isSymbolicLink()) { preservedPayload = true; warnings.push(`Preserved symlink at owned payload path: ${relativePath}`); continue; }
      if (await hashFile(path) !== expectedHash) { preservedPayload = true; warnings.push(`Preserved user-modified payload file: ${relativePath}`); continue; }
      payloadChanged = true;
      if (!dryRun) await unlink(path);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { preservedPayload = true; warnings.push(`Could not inspect payload ${relativePath}: ${error instanceof Error ? error.message : String(error)}`); } }
  }
  if (!dryRun) {
    const directories = [...new Set(Object.keys(ownership.payload ?? {}).map((path) => dirname(resolve(statePath, path))))].sort((left, right) => right.length - left.length);
    for (const directory of directories) if (inside(statePath, directory) && directory !== statePath) { try { await rmdir(directory); } catch { /* preserve non-empty directories */ } }
    if (!preservedPayload) { try { await unlink(ownershipPath); payloadChanged = true; } catch { /* already removed */ } }
    else warnings.push('Ownership record retained so preserved payload files can be reviewed or removed safely later.');
  } else payloadChanged ||= Boolean(ownership.payload && Object.keys(ownership.payload).length > 0);

  const result = { changed: configChanged || payloadChanged, configPath, warnings };
  return backupPath ? { ...result, backupPath } : result;
}

export const installCodex = install;
export const uninstallCodex = uninstall;

export async function status(options: InstallOptions = {}): Promise<{ installed: boolean; configPath: string; multiAgent?: boolean; hooks?: boolean; agents?: number; runtime?: boolean }> {
  const home = options.home ?? homedir();
  const codexHome = options.codexHome ?? join(home, '.codex');
  const statePath = options.statePath ?? join(home, '.local', 'share', 'soluna-harness');
  const configPath = join(codexHome, 'config.toml');
  if (!(await exists(configPath))) return { installed: false, configPath };
  const config = table(parse(await readFile(configPath, 'utf8')));
  const agents = table(config.agents);
  const runtime = await exists(join(statePath, 'runtime', 'soluna-mcp.mjs'));
  const owned = Boolean(await loadOwnership(join(statePath, 'ownership.json')));
  return {
    installed: Boolean(table(config.mcp_servers).soluna) && runtime && owned,
    configPath,
    multiAgent: table(config.features).multi_agent === true,
    hooks: table(config.features).hooks === true,
    agents: AGENT_NAMES.filter((name) => Boolean(agents[`soluna_${name}`])).length,
    runtime,
  };
}

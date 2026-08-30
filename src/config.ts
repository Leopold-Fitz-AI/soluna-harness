import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { ConfigSchema, type Config } from './domain.js'

export const builtInConfig: Config = {
  maxProfilerFiles: 2000, rates: {}, commands: {},
  roleModels: { Sol: 'gpt-5.6-sol', Luna: 'gpt-5.6-luna', Terra: 'gpt-5.6-terra' }, roleEfforts: { Sol: 'high', Luna: 'max', Terra: 'high' },
  routing: { maxWorkers: 4, plannerFromLevel: 'L3', reviewFromLevel: 'L3' },
  quality: { requireTests: true, requireReview: true, forbidNewUnsafe: true, allowDirtyWorktree: false },
  context: { softTokens: 64000, hardTokens: 128000 },
  backend: { kind: 'auto', executable: 'codex' }, retry: { maxAttempts: 2, backoffMs: 1000 },
}

function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a }
  for (const [key, value] of Object.entries(b)) {
    const prior = out[key]
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && prior && typeof prior === 'object' && !Array.isArray(prior)
      ? merge(prior as Record<string, unknown>, value as Record<string, unknown>) : value
  }
  return out
}

async function loadFile(path: string | undefined): Promise<Record<string, unknown>> {
  if (!path) return {}
  try { return parse(await readFile(path, 'utf8')) as Record<string, unknown> }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error }
}

export interface ConfigOptions { machinePath?: string; userPath?: string; projectPath?: string; taskOverrides?: Record<string, unknown> }
export async function loadConfig(options: ConfigOptions = {}): Promise<Config> {
  const userPath = options.userPath ?? join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'soluna', 'config.toml')
  const machinePath = options.machinePath ?? '/etc/soluna/config.toml'
  const projectPath = options.projectPath ?? join(process.cwd(), '.soluna.toml')
  let raw = { ...builtInConfig } as unknown as Record<string, unknown>
  for (const layer of [await loadFile(machinePath), await loadFile(userPath), await loadFile(projectPath), options.taskOverrides ?? {}]) raw = merge(raw, layer)
  return ConfigSchema.parse(raw)
}

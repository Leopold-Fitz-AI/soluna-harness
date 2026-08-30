import { z } from 'zod'

export const LevelSchema = z.enum(['L0', 'L1', 'L2', 'L3', 'L4', 'L5'])
export type Level = z.infer<typeof LevelSchema>

const short = z.string().min(1).max(2_048)
const text = z.string().max(64_000)
const stringList = z.array(z.string().max(4_096)).max(256)

export const TaskSchema = z.object({
  id: short, title: z.string().min(1).max(4_096), description: text.default(''),
  repoPath: z.string().min(1).max(8_192), overrides: z.record(z.string().max(256), z.unknown()).optional(),
  createdAt: z.string().datetime().optional(),
}).strict()
export type Task = z.infer<typeof TaskSchema>

export const VerificationCommandSchema = z.object({
  name: z.string().min(1).max(128),
  argv: z.array(z.string().max(4_096)).min(1).max(128),
  cwd: z.string().max(4_096).optional(),
  timeoutMs: z.number().int().min(100).max(3_600_000).default(600_000),
  required: z.boolean().default(true),
}).strict()
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>

export const ImplementationPacketSchema = z.object({
  taskId: short, objective: z.string().min(1).max(16_000), summary: text.optional(),
  scope: z.object({ allowedFiles: z.array(z.string().max(4_096)).max(2_000).default([]) }).strict().default({ allowedFiles: [] }),
  interfaces: stringList.default([]), invariants: stringList.default([]),
  nonGoals: stringList.default([]), dependencies: z.array(short).max(256).default([]),
  verification: z.array(VerificationCommandSchema).max(128).default([]), acceptance: stringList.default([]),
  approach: text.optional(), files: stringList.default([]), risks: stringList.default([]), tests: stringList.default([]),
}).strict()
export type ImplementationPacket = z.infer<typeof ImplementationPacketSchema>

export const WorkerResultSchema = z.object({ taskId: short, success: z.boolean(), summary: text, changedFiles: z.array(z.string().max(4_096)).max(5_000).default([]), testOutput: text.optional(), error: text.optional(), tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }).strict()
export type WorkerResult = z.infer<typeof WorkerResultSchema>
export const ReviewResultSchema = z.object({ taskId: short, approved: z.boolean(), findings: stringList.default([]), summary: text.default('') }).strict()
export type ReviewResult = z.infer<typeof ReviewResultSchema>

export const RunStateSchema = z.enum(['received', 'classified', 'recon', 'planned', 'ready', 'implementing', 'verifying', 'reviewing', 'repairing', 'escalating', 'done', 'cancelled', 'failed'])
export type RunState = z.infer<typeof RunStateSchema>
export const StateHistoryEntrySchema = z.object({ state: RunStateSchema, at: z.string().datetime(), reason: z.string().optional() })
export const RunSchema = z.object({
  id: z.string().min(1), task: TaskSchema, state: RunStateSchema, updatedAt: z.string().datetime(), createdAt: z.string().datetime(),
  revision: z.number().int().nonnegative().default(0), level: LevelSchema.optional(), rationale: z.string().optional(),
  profile: z.record(z.string(), z.unknown()).optional(), plan: z.record(z.string(), z.unknown()).optional(), workspaceBaseline: z.unknown().optional(),
  packets: z.array(ImplementationPacketSchema).default([]), attempts: z.array(WorkerResultSchema).default([]),
  verification: z.array(VerificationCommandSchema).default([]), verificationReports: z.array(z.unknown()).default([]), reviews: z.array(ReviewResultSchema).default([]),
  metrics: z.record(z.string(), z.number()).default({}), history: z.array(StateHistoryEntrySchema).default([]),
  packet: ImplementationPacketSchema.optional(), worker: WorkerResultSchema.optional(), review: ReviewResultSchema.optional(),
})
export type Run = z.infer<typeof RunSchema>

const RoleEffortSchema = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export const ConfigSchema = z.object({
  stateDir: z.string().optional(), machineConfig: z.string().optional(), userConfig: z.string().optional(),
  maxProfilerFiles: z.number().int().positive().default(2000),
  rates: z.record(z.string(), z.number().nonnegative()).default({}), commands: z.object({ test: z.string().optional(), lint: z.string().optional() }).default({}),
  roleModels: z.object({ Sol: z.string().min(1), Luna: z.string().min(1), Terra: z.string().min(1) }).default({ Sol: 'gpt-5.6-sol', Luna: 'gpt-5.6-luna', Terra: 'gpt-5.6-terra' }),
  roleEfforts: z.object({ Sol: RoleEffortSchema, Luna: RoleEffortSchema, Terra: RoleEffortSchema }).default({ Sol: 'high', Luna: 'max', Terra: 'high' }),
  routing: z.object({
    maxWorkers: z.number().int().min(1).max(16).default(4),
    plannerFromLevel: LevelSchema.default('L3'),
    reviewFromLevel: LevelSchema.default('L3'),
  }).default({ maxWorkers: 4, plannerFromLevel: 'L3', reviewFromLevel: 'L3' }),
  quality: z.object({
    requireTests: z.boolean().default(true),
    requireReview: z.boolean().default(true),
    forbidNewUnsafe: z.boolean().default(true),
    allowDirtyWorktree: z.boolean().default(false),
  }).default({ requireTests: true, requireReview: true, forbidNewUnsafe: true, allowDirtyWorktree: false }),
  context: z.object({
    softTokens: z.number().int().positive().default(64000),
    hardTokens: z.number().int().positive().default(128000),
  }).refine((value) => value.softTokens <= value.hardTokens, 'softTokens must not exceed hardTokens').default({ softTokens: 64000, hardTokens: 128000 }),
  backend: z.object({ kind: z.enum(['auto', 'codex', 'native']).default('auto'), executable: z.string().default('codex') }).default({ kind: 'auto', executable: 'codex' }),
  retry: z.object({ maxAttempts: z.number().int().nonnegative().default(2), backoffMs: z.number().int().nonnegative().default(1000) }).default({ maxAttempts: 2, backoffMs: 1000 }),
})
export type Config = z.infer<typeof ConfigSchema>

export function classifyTask(task: Pick<Task, 'title' | 'description'>): { level: Level; rationale: string } {
  const text = `${task.title} ${task.description}`.toLowerCase()
  if (/security|credential|secret|production|database migration|delete data/.test(text)) return { level: 'L5', rationale: 'High-impact or irreversible operation detected.' }
  if (/architecture|breaking api|public api|distributed|concurren|infrastructure/.test(text)) return { level: 'L4', rationale: 'Cross-cutting architecture or infrastructure change detected.' }
  if (/refactor|dependency|schema|config|authentication|authorization/.test(text)) return { level: 'L3', rationale: 'Cross-cutting or dependency-sensitive change detected.' }
  if (/feature|implement|add |new /.test(text)) return { level: 'L2', rationale: 'Feature implementation requested.' }
  if (/fix|bug|error|repair|correct/.test(text)) return { level: 'L1', rationale: 'Localized defect correction requested.' }
  return { level: 'L0', rationale: 'Informational or no-code change inferred.' }
}

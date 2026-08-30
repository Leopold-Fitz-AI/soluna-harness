import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { CodexExecBackend, type ExecutionBackend, type ExecutionResult, type ReasoningEffort } from './backend.js';
import { loadConfig, type ConfigOptions } from './config.js';
import { compileContext, redactSecrets } from './context.js';
import {
  ImplementationPacketSchema,
  ReviewResultSchema,
  RunSchema,
  TaskSchema,
  WorkerResultSchema,
  classifyTask,
  type Config,
  type ImplementationPacket,
  type Level,
  type ReviewResult,
  type Run,
  type RunState,
  type Task,
  type WorkerResult,
} from './domain.js';
import { type RepoProfile, profileRepository } from './profiler.js';
import { transition } from './router.js';
import { type TaskNode, topologicalWaves } from './scheduler.js';
import { RevisionConflictError, RunStore } from './storage.js';
import { VerificationRunner, type VerificationReport } from './verification.js';
import { changedSince, snapshotWorkspace, type WorkspaceSnapshot } from './workspace.js';

const PlanOutputSchema = z.object({
  summary: z.string().min(1).max(64_000),
  packets: z.array(ImplementationPacketSchema).min(1).max(16),
}).strict();
const levelRank: Record<Level, number> = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4, L5: 5 };

export interface RunRequest {
  task: string;
  cwd: string;
  mode?: 'auto' | 'exec' | 'cooperative';
  overrides?: Record<string, unknown>;
}

export interface OrchestrationResult {
  run: Run;
  action: 'execute-local' | 'native-dispatch' | 'completed' | 'failed';
  dispatch?: CooperativeDispatch;
}

export interface CooperativeDispatch {
  runId: string;
  phase: 'plan' | 'implement' | 'review';
  role: 'Sol' | 'Luna';
  model: string;
  effort: ReasoningEffort;
  prompt: string;
  packet?: ImplementationPacket;
}

export interface OrchestratorOptions {
  store?: RunStore;
  backend?: ExecutionBackend;
  verifier?: VerificationRunner;
  config?: Config;
  configOptions?: ConfigOptions;
  profiler?: typeof profileRepository;
  id?: () => string;
  now?: () => Date;
}

async function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Run cancelled during retry backoff.')); }, { once: true });
  });
}

function effort(value: string): ReasoningEffort {
  if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)) return value as ReasoningEffort;
  throw new Error(`Unsupported reasoning effort: ${value}`);
}

function isAtLeast(level: Level, threshold: Level): boolean {
  return levelRank[level] >= levelRank[threshold];
}

function configuredArgv(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  if (/[;&|`$><\n\r]/.test(value)) throw new Error('Configured verification commands must be simple argv, not shell syntax.');
  const argv = value.trim().split(/\s+/).filter(Boolean);
  return argv.length > 0 ? argv : undefined;
}

function verificationFor(profile: RepoProfile, config: Config): ImplementationPacket['verification'] {
  const commands: ImplementationPacket['verification'] = [];
  const configuredTest = configuredArgv(config.commands.test);
  const configuredLint = configuredArgv(config.commands.lint);
  if (configuredTest) commands.push({ name: 'test', argv: configuredTest, timeoutMs: 600_000, required: true });
  else if (profile.testCommand) commands.push({ name: 'test', argv: configuredArgv(profile.testCommand)!, timeoutMs: 600_000, required: true });
  else if (profile.languages.includes('Rust')) commands.push({ name: 'test', argv: ['cargo', 'test'], timeoutMs: 600_000, required: true });
  else if (profile.languages.includes('Go')) commands.push({ name: 'test', argv: ['go', 'test', './...'], timeoutMs: 600_000, required: true });
  if (configuredLint) commands.push({ name: 'lint', argv: configuredLint, timeoutMs: 600_000, required: true });
  else if (profile.lintCommand) commands.push({ name: 'lint', argv: configuredArgv(profile.lintCommand)!, timeoutMs: 600_000, required: true });
  return commands;
}

function enforceVerification(plan: z.infer<typeof PlanOutputSchema>, profile: RepoProfile, config: Config): z.infer<typeof PlanOutputSchema> {
  const inferred = verificationFor(profile, config);
  const packets = plan.packets.map((packet) => ({ ...packet, verification: [...packet.verification] }));
  const existing = packets.flatMap((packet) => packet.verification);
  for (const command of inferred) if (!existing.some((item) => JSON.stringify(item.argv) === JSON.stringify(command.argv))) packets[0]!.verification.push(command);
  if (config.quality.requireTests && !packets.some((packet) => packet.verification.some((command) => command.required && command.name.toLowerCase().includes('test')))) throw new Error('Tests are required, but no safe test command was configured or discovered.');
  return { ...plan, packets };
}

function deterministicPlan(run: Run, profile: RepoProfile, config: Config): z.infer<typeof PlanOutputSchema> {
  return {
    summary: `Bounded ${run.level ?? 'L2'} implementation without a separate architecture pass.`,
    packets: [{
      taskId: `${run.id}-work-1`,
      objective: run.task.description || run.task.title,
      summary: run.task.title,
      scope: { allowedFiles: ['**'] },
      interfaces: [],
      invariants: ['Preserve existing behavior outside the requested change.', 'Keep the change minimal and testable.'],
      nonGoals: ['Do not perform unrelated refactors.'],
      dependencies: [],
      verification: verificationFor(profile, config),
      acceptance: ['The requested behavior is implemented.', 'Required verification passes.'],
      files: [], risks: [], tests: [],
    }],
  };
}

function plannerPrompt(run: Run, profile: RepoProfile, config: Config, cooperative = false): string {
  return [
    'You are Sol, the architecture planner for Soluna Harness.',
    'Return only the JSON object required by the supplied output schema.',
    'Create the smallest acyclic set of implementation packets. Packets running concurrently must not own the same file.',
    'Use repository-relative allowedFiles. Use argv arrays for verification; never shell command strings.',
    `Maximum packets: ${cooperative ? 1 : config.routing.maxWorkers * 2}.`,
    `Task: ${run.task.description || run.task.title}`,
    `Complexity: ${run.level} (${run.rationale})`,
    `Repository profile: ${JSON.stringify(profile)}`,
    'Every packet must include objective, scope.allowedFiles, interfaces, invariants, nonGoals, dependencies, verification, and acceptance.',
  ].join('\n\n');
}

function reviewerPrompt(run: Run, verification: VerificationReport): string {
  return [
    'You are Sol, the independent final reviewer for Soluna Harness.',
    'Review the actual repository diff against the specification packets and verification evidence.',
    'Check correctness, architecture, safety, performance, regressions, and out-of-scope changes.',
    'Return only JSON matching the output schema. Set approved=false for any blocking finding.',
    `Run ID (must be returned as taskId): ${run.id}`,
    `Task: ${run.task.description || run.task.title}`,
    `Packets: ${JSON.stringify(run.packets)}`,
    `Worker results: ${JSON.stringify(run.attempts)}`,
    `Verification: ${JSON.stringify(verification)}`,
  ].join('\n\n');
}

function taskNodes(packets: ImplementationPacket[]): TaskNode[] {
  if (packets.some((packet) => packet.scope.allowedFiles.length === 0)) throw new Error('Every implementation packet requires explicit file ownership; use ** only for a deliberate whole-repository packet.');
  for (const packet of packets) for (const path of packet.scope.allowedFiles) {
    const normalized = safeRelativePath(path);
    if (!normalized || (normalized.includes('*') && normalized !== '**' && !normalized.endsWith('/**'))) throw new Error(`Unsafe or unsupported packet ownership path: ${path}`);
  }
  return packets.map((packet, index) => ({
    version: 1,
    id: packet.taskId,
    dependencies: packet.dependencies,
    allowedFiles: packet.scope.allowedFiles.length === 0 ? ['**'] : packet.scope.allowedFiles,
    priority: packets.length - index,
    risk: packet.risks.length > 0 ? 'high' : 'medium',
  }));
}

function safeRelativePath(value: string): string | undefined {
  if (!value || isAbsolute(value)) return undefined;
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized.split('/').includes('..') || normalized.startsWith('/')) return undefined;
  return normalized;
}

function redactOwned<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value).value as T;
  if (Array.isArray(value)) return value.map((entry) => redactOwned(entry)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactOwned(entry)])) as T;
  return value;
}

function pathAllowed(file: string, allowed: string[]): boolean {
  if (allowed.length === 0) return false;
  const normalized = safeRelativePath(file);
  if (!normalized) return false;
  return allowed.some((entry) => {
    const target = safeRelativePath(entry);
    if (!target) return false;
    if (target === '**' || target === '*') return true;
    if (target.endsWith('/**')) return normalized === target.slice(0, -3) || normalized.startsWith(target.slice(0, -2));
    return normalized === target;
  });
}

function scopeViolations(packet: ImplementationPacket, result: WorkerResult): string[] {
  return result.changedFiles.filter((file) => !pathAllowed(file, packet.scope.allowedFiles));
}

function workspaceSafetyReason(snapshot: WorkspaceSnapshot, config: Config): string | undefined {
  if (snapshot.available && snapshot.symlinks.length > 0) return `Git workspace contains symlinks (${snapshot.symlinks.slice(0, 5).join(', ')}); Soluna refuses autonomous writes because symlink targets can escape repository scope.`;
  if (!snapshot.available) return `Workspace scope enforcement is unavailable (${snapshot.error ?? 'not a Git repository'}); Soluna requires a canonical Git workspace for write operations.`;
  if (snapshot.available && !snapshot.clean && !config.quality.allowDirtyWorktree) return 'Git worktree is dirty; commit/stash changes or set quality.allowDirtyWorktree=true explicitly.';
  return undefined;
}

function actualScopeViolations(packets: ImplementationPacket[], changedFiles: string[]): string[] {
  return changedFiles.filter((file) => !packets.some((packet) => pathAllowed(file, packet.scope.allowedFiles)));
}

export class SolunaOrchestrator {
  readonly #store: RunStore;
  readonly #providedBackend: ExecutionBackend | undefined;
  readonly #verifier: VerificationRunner;
  readonly #providedConfig: Config | undefined;
  readonly #configOptions: ConfigOptions | undefined;
  readonly #profiler: typeof profileRepository;
  readonly #id: () => string;
  readonly #now: () => Date;
  readonly #controllers = new Map<string, AbortController>();

  constructor(options: OrchestratorOptions = {}) {
    this.#store = options.store ?? new RunStore();
    this.#providedBackend = options.backend;
    this.#verifier = options.verifier ?? new VerificationRunner();
    this.#providedConfig = options.config;
    this.#configOptions = options.configOptions;
    this.#profiler = options.profiler ?? profileRepository;
    this.#id = options.id ?? randomUUID;
    this.#now = options.now ?? (() => new Date());
  }

  async #config(cwd: string, overrides?: Record<string, unknown>): Promise<Config> {
    if (this.#providedConfig) return this.#providedConfig;
    return loadConfig({ ...this.#configOptions, projectPath: `${cwd}/.soluna.toml`, ...(overrides ? { taskOverrides: overrides } : {}) });
  }

  #backend(config: Config): ExecutionBackend {
    if (this.#providedBackend) return this.#providedBackend;
    if (config.backend.kind === 'native') throw new Error('Policy requires the native cooperative backend; autonomous codex exec is disabled.');
    return new CodexExecBackend({ executable: config.backend.executable });
  }

  async #compiledWorkerPrompt(packet: ImplementationPacket, cwd: string, config: Config, repairContext?: string, role: 'Luna' | 'Terra' = 'Luna'): Promise<string> {
    const contextRefs = packet.scope.allowedFiles.filter((path) => !path.includes('*')).map((path) => ({ path, reason: 'Implementation packet ownership' }));
    const compiled = await compileContext({
      repoRoot: cwd,
      packet: {
        instructions: [
          `Act as ${role}, the Soluna ${role === 'Terra' ? 'escalation repair' : 'implementation, test, and repair'} worker.`,
          'Implement only this packet; do not redesign architecture or expand scope.',
          'If allowedFiles is non-empty, modify no other file. Return only the requested structured worker result.',
        ],
        ...packet,
        allowedFiles: packet.scope.allowedFiles,
        context: contextRefs,
        ...(repairContext ? { repairContext } : {}),
      },
      softTokenLimit: config.context.softTokens,
      hardTokenLimit: config.context.hardTokens,
    });
    return compiled.prompt;
  }

  async #move(run: Run, state: RunState, reason: string, patch: Partial<Run> = {}): Promise<Run> {
    transition(run.state, state);
    const at = this.#now().toISOString();
    return this.#store.save(RunSchema.parse({ ...run, ...patch, state, updatedAt: at, history: [...run.history, { state, at, reason }] }), { expectedRevision: run.revision });
  }

  async #recordUsage(run: Run, role: 'planner' | 'worker' | 'reviewer' | 'escalation', result: ExecutionResult<unknown>): Promise<Run> {
    const input = result.usage.input;
    const output = result.usage.output;
    const cachedInput = result.usage.cachedInput;
    const total = result.usage.total ?? (input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined);
    await this.#store.appendArtifact(run.id, 'ledger', { role, usage: result.usage, known: total !== undefined, at: this.#now().toISOString() });
    if (total === undefined) return run;
    const metrics = { ...run.metrics, [`${role}Tokens`]: (run.metrics[`${role}Tokens`] ?? 0) + total, totalTokens: (run.metrics.totalTokens ?? 0) + total };
    if (input !== undefined) metrics.inputTokens = (metrics.inputTokens ?? 0) + input;
    if (output !== undefined) metrics.outputTokens = (metrics.outputTokens ?? 0) + output;
    if (cachedInput !== undefined) metrics.cachedInputTokens = (metrics.cachedInputTokens ?? 0) + cachedInput;
    return this.#store.save(RunSchema.parse({ ...run, metrics, updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
  }

  async #recordVerification(run: Run, report: VerificationReport): Promise<Run> {
    await this.#store.appendArtifact(run.id, 'verification', report);
    return this.#store.save(RunSchema.parse({ ...run, verificationReports: [...run.verificationReports, report], updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
  }

  async prepare(request: RunRequest, controller?: AbortController): Promise<OrchestrationResult> {
    const config = await this.#config(request.cwd, request.overrides);
    const now = this.#now().toISOString();
    const redactedTask = redactSecrets(request.task).value;
    const task: Task = TaskSchema.parse({ id: this.#id(), title: redactedTask.slice(0, 120), description: redactedTask, repoPath: request.cwd, ...(request.overrides ? { overrides: redactOwned(request.overrides) } : {}), createdAt: now });
    let run = await this.#store.save(RunSchema.parse({ id: task.id, task, state: 'received', createdAt: now, updatedAt: now, revision: 0, packets: [], attempts: [], verification: [], reviews: [], metrics: {}, history: [{ state: 'received', at: now, reason: 'Task received.' }] }), { expectedRevision: 0 });
    if (controller) this.#controllers.set(run.id, controller);
    const classification = classifyTask(task);
    run = await this.#move(run, 'classified', classification.rationale, { level: classification.level, rationale: classification.rationale });
    run = await this.#move(run, 'recon', 'Repository profiling started.');
    const profile = await this.#profiler(request.cwd, { maxFiles: config.maxProfilerFiles });
    run = await this.#store.save(RunSchema.parse({ ...run, profile: profile as unknown as Record<string, unknown>, updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });

    if (classification.level === 'L0') {
      run = await this.#move(run, 'planned', 'Trivial task stays in the front session.', { plan: { summary: 'Execute locally without orchestration.' }, packets: [] });
      run = await this.#move(run, 'ready', 'Local execution recommended.');
      return { run, action: 'execute-local' };
    }

    if (request.mode === 'cooperative' && isAtLeast(classification.level, config.routing.plannerFromLevel)) {
      const prompt = plannerPrompt(run, profile, config, true);
      return { run, action: 'native-dispatch', dispatch: { runId: run.id, phase: 'plan', role: 'Sol', model: config.roleModels.Sol, effort: effort(classification.level === 'L5' ? 'xhigh' : config.roleEfforts.Sol), prompt } };
    }

    let plan: z.infer<typeof PlanOutputSchema>;
    if (isAtLeast(classification.level, config.routing.plannerFromLevel)) {
      const result = await this.#backend(config).execute({ prompt: plannerPrompt(run, profile, config), cwd: request.cwd, model: config.roleModels.Sol, effort: effort(classification.level === 'L5' ? 'xhigh' : config.roleEfforts.Sol), sandbox: 'read-only', json: true, timeoutMs: 300_000, ...(controller ? { signal: controller.signal } : {}) }, PlanOutputSchema);
      plan = PlanOutputSchema.parse(redactOwned(result.value));
      run = await this.#recordUsage(run, 'planner', result);
    } else {
      plan = deterministicPlan(run, profile, config);
    }
    plan = enforceVerification(plan, profile, config);
    topologicalWaves(taskNodes(plan.packets), config.routing.maxWorkers);
    run = await this.#move(run, 'planned', 'Implementation plan validated.', { plan: { summary: plan.summary }, packets: plan.packets });
    run = await this.#move(run, 'ready', 'Validated packets are ready.');
    if (request.mode === 'cooperative') {
      const workspace = await snapshotWorkspace(request.cwd);
      const workspaceSafety = workspaceSafetyReason(workspace, config);
      if (workspaceSafety) {
        run = await this.#move(run, 'failed', `Native dispatch refused the workspace: ${workspaceSafety}`);
        return { run, action: 'failed' };
      }
      run = await this.#store.save(RunSchema.parse({ ...run, workspaceBaseline: workspace, updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
      await this.#store.appendArtifact(run.id, 'workspace', { source: 'native-baseline', baseline: workspace });
      const packet = plan.packets[0]!;
      return { run, action: 'native-dispatch', dispatch: { runId: run.id, phase: 'implement', role: 'Luna', model: config.roleModels.Luna, effort: effort(config.roleEfforts.Luna), prompt: await this.#compiledWorkerPrompt(packet, request.cwd, config), packet } };
    }
    return { run, action: 'completed' };
  }

  async run(request: RunRequest, signal?: AbortSignal): Promise<OrchestrationResult> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    let prepared: OrchestrationResult;
    try { prepared = await this.prepare(request, controller); }
    catch (error) {
      signal?.removeEventListener('abort', abort);
      const entry = [...this.#controllers].find(([, active]) => active === controller);
      if (!entry) throw error;
      this.#controllers.delete(entry[0]);
      const latest = await this.#store.get(entry[0]);
      if (!latest) throw error;
      const run = ['done', 'cancelled', 'failed'].includes(latest.state) ? latest : await this.#move(latest, controller.signal.aborted ? 'cancelled' : 'failed', controller.signal.aborted ? 'Run cancelled during preparation.' : `Preparation error: ${error instanceof Error ? error.message : String(error)}`);
      return { run, action: 'failed' };
    }
    if (prepared.action !== 'completed' || request.mode === 'cooperative') { signal?.removeEventListener('abort', abort); this.#controllers.delete(prepared.run.id); return prepared; }
    const config = await this.#config(request.cwd, request.overrides);
    let run = prepared.run;
    const workspaceBaseline = await snapshotWorkspace(request.cwd);
    const workspaceSafety = workspaceSafetyReason(workspaceBaseline, config);
    if (workspaceSafety) {
      run = await this.#move(run, 'failed', `Autonomous execution refused the workspace: ${workspaceSafety}`);
      signal?.removeEventListener('abort', abort);
      this.#controllers.delete(run.id);
      return { run, action: 'failed' };
    }
    try {
      let repairContext: string | undefined;
      const totalAttempts = config.retry.maxAttempts + 1;
      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        run = await this.#move(run, 'implementing', attempt === 0 ? 'Luna implementation started.' : 'Luna repair started.');
        const workspaceBefore = await snapshotWorkspace(request.cwd);
        const results: WorkerResult[] = [];
        const waves = topologicalWaves(taskNodes(run.packets), config.routing.maxWorkers);
        for (const wave of waves) {
          for (const node of wave) {
            const packet = run.packets.find((candidate) => candidate.taskId === node.id)!;
            const packetBefore = await snapshotWorkspace(request.cwd);
            const prompt = await this.#compiledWorkerPrompt(packet, request.cwd, config, repairContext);
            const output = await this.#backend(config).execute({ prompt, cwd: request.cwd, model: config.roleModels.Luna, effort: effort(config.roleEfforts.Luna), sandbox: 'workspace-write', json: true, timeoutMs: 900_000, signal: controller.signal }, WorkerResultSchema);
            output.value = WorkerResultSchema.parse(redactOwned(output.value));
            const packetAfter = await snapshotWorkspace(request.cwd);
            const actualChangedFiles = changedSince(packetBefore, packetAfter);
            const packetScopeViolations = actualScopeViolations([packet], actualChangedFiles).filter((path) => JSON.stringify(workspaceBaseline.files[path]) !== JSON.stringify(packetAfter.files[path]));
            const violations = [...scopeViolations(packet, output.value), ...packetScopeViolations];
            if (!packetBefore.available || !packetAfter.available) violations.push('Git workspace evidence became unavailable during worker execution');
            if (packetBefore.head && packetAfter.head && packetBefore.head !== packetAfter.head) violations.push('worker changed Git HEAD');
            if (packetAfter.symlinks.length > 0) violations.push(`worker introduced or retained symlinks: ${packetAfter.symlinks.join(', ')}`);
            if (output.value.taskId !== packet.taskId) violations.push(`worker result taskId ${output.value.taskId} does not match ${packet.taskId}`);
            const changedFiles = [...new Set([...output.value.changedFiles, ...actualChangedFiles])].sort();
            const result = violations.length === 0 ? { ...output.value, changedFiles } : { ...output.value, changedFiles, success: false, error: `Worker contract violation: ${[...new Set(violations)].join(', ')}` };
            results.push(result);
            await this.#store.appendArtifact(run.id, 'workspace', { attempt, taskId: packet.taskId, before: packetBefore, after: packetAfter, actualChangedFiles, actualViolations: violations });
            run = await this.#recordUsage(run, 'worker', output);
          }
        }
        const workspaceAfter = await snapshotWorkspace(request.cwd);
        const actualChangedFiles = changedSince(workspaceBaseline, workspaceAfter);
        const actualViolations = actualScopeViolations(run.packets, actualChangedFiles);
        await this.#store.appendArtifact(run.id, 'workspace', { attempt, source: 'attempt-summary', before: workspaceBefore, after: workspaceAfter, actualChangedFiles, actualViolations });
        for (const result of results) await this.#store.appendArtifact(run.id, 'workers', { attempt, result });
        run = await this.#store.save(RunSchema.parse({ ...run, attempts: [...run.attempts, ...results], updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
        run = await this.#move(run, 'verifying', 'Verification gate started.');
        const commands = run.packets.flatMap((packet) => packet.verification);
        const verification = await this.#verifier.run(request.cwd, commands, controller.signal);
        run = await this.#recordVerification(run, verification);
        if (!verification.passed || results.some((result) => !result.success)) {
          repairContext = JSON.stringify({ workers: results, verification });
          if (attempt + 1 < totalAttempts) {
            run = await this.#move(run, 'repairing', 'Worker or verification gate failed; repair required.');
            await waitForRetry(config.retry.backoffMs, controller.signal);
            continue;
          }
          run = await this.#move(run, 'escalating', 'Luna retry budget exhausted.');
          run = await this.#move(run, 'ready', 'Terra escalation packet prepared.');
          const escalationPacket = ImplementationPacketSchema.parse({
            taskId: 'terra-escalation',
            objective: `Repair the failed Soluna plan: ${run.packets.map((packet) => packet.objective).join(' | ')}`,
            scope: { allowedFiles: [...new Set(run.packets.flatMap((packet) => packet.scope.allowedFiles))] },
            interfaces: [...new Set(run.packets.flatMap((packet) => packet.interfaces))],
            invariants: [...new Set(run.packets.flatMap((packet) => packet.invariants))],
            nonGoals: [...new Set(run.packets.flatMap((packet) => packet.nonGoals))],
            dependencies: [], verification: commands,
            acceptance: [...new Set(run.packets.flatMap((packet) => packet.acceptance))],
            risks: [...new Set(run.packets.flatMap((packet) => packet.risks))],
          });
          const escalationPrompt = await this.#compiledWorkerPrompt(escalationPacket, request.cwd, config, repairContext, 'Terra');
          const terra = await this.#backend(config).execute({ prompt: escalationPrompt, cwd: request.cwd, model: config.roleModels.Terra, effort: effort(config.roleEfforts.Terra), sandbox: 'workspace-write', json: true, timeoutMs: 900_000, signal: controller.signal }, WorkerResultSchema);
          terra.value = WorkerResultSchema.parse(redactOwned(terra.value));
          const escalationWorkspace = await snapshotWorkspace(request.cwd);
          const escalationChangedFiles = changedSince(workspaceBaseline, escalationWorkspace);
          const escalationViolations = actualScopeViolations(run.packets, escalationChangedFiles);
          if (!workspaceBaseline.available || !escalationWorkspace.available) escalationViolations.push('Git workspace evidence is unavailable for Terra escalation');
          if (escalationWorkspace.symlinks.length > 0) escalationViolations.push(`Terra introduced or retained symlinks: ${escalationWorkspace.symlinks.join(', ')}`);
          if (workspaceBaseline.head && escalationWorkspace.head && workspaceBaseline.head !== escalationWorkspace.head) escalationViolations.push('worker changed Git HEAD');
          if (terra.value.taskId !== escalationPacket.taskId) escalationViolations.push(`worker result taskId ${terra.value.taskId} does not match ${escalationPacket.taskId}`);
          const terraResult = escalationViolations.length === 0 ? { ...terra.value, changedFiles: [...new Set([...terra.value.changedFiles, ...escalationChangedFiles])].sort() } : { ...terra.value, changedFiles: [...new Set([...terra.value.changedFiles, ...escalationChangedFiles])].sort(), success: false, error: `Actual Git workspace changes escaped packet ownership: ${escalationViolations.join(', ')}` };
          await this.#store.appendArtifact(run.id, 'workspace', { source: 'escalation', baseline: workspaceBaseline, after: escalationWorkspace, actualChangedFiles: escalationChangedFiles, actualViolations: escalationViolations });
          run = await this.#recordUsage(run, 'escalation', terra);
          run = await this.#move(run, 'implementing', 'Terra escalation implementation completed.', { attempts: [...run.attempts, terraResult] });
          run = await this.#move(run, 'verifying', 'Escalation verification gate started.');
          const finalVerification = await this.#verifier.run(request.cwd, commands, controller.signal);
          run = await this.#recordVerification(run, finalVerification);
          if (!terraResult.success || !finalVerification.passed) {
            run = await this.#move(run, 'failed', 'Escalation failed verification.');
            return { run, action: 'failed' };
          }
          return await this.#reviewAndFinish(run, request.cwd, config, finalVerification, controller.signal);
        }
        return await this.#reviewAndFinish(run, request.cwd, config, verification, controller.signal, attempt, totalAttempts, request);
      }
      run = await this.#move(run, 'failed', 'Unexpected scheduler termination.');
      return { run, action: 'failed' };
    } catch (error) {
      const latest = await this.#store.get(run.id) ?? run;
      if (!['done', 'cancelled', 'failed'].includes(latest.state)) {
        run = await this.#move(latest, controller.signal.aborted ? 'cancelled' : 'failed', controller.signal.aborted ? 'Run cancelled.' : `Execution error: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { run, action: 'failed' };
    } finally {
      signal?.removeEventListener('abort', abort);
      this.#controllers.delete(run.id);
    }
  }

  async #reviewAndFinish(run: Run, cwd: string, config: Config, verification: VerificationReport, signal: AbortSignal, attempt = 0, totalAttempts = 1, request?: RunRequest): Promise<OrchestrationResult> {
    run = await this.#move(run, 'reviewing', 'Review gate started.');
    let review: ReviewResult;
    if (config.quality.requireReview && run.level && isAtLeast(run.level, config.routing.reviewFromLevel)) {
      const output = await this.#backend(config).execute({ prompt: reviewerPrompt(run, verification), cwd, model: config.roleModels.Sol, effort: effort(run.level === 'L5' ? 'xhigh' : config.roleEfforts.Sol), sandbox: 'read-only', json: true, timeoutMs: 300_000, signal }, ReviewResultSchema);
      output.value = ReviewResultSchema.parse(redactOwned(output.value));
      review = output.value.taskId === run.id ? output.value : { ...output.value, approved: false, findings: [...output.value.findings, `review taskId ${output.value.taskId} does not match run ${run.id}`] };
      run = await this.#recordUsage(run, 'reviewer', output);
    } else review = { taskId: run.id, approved: true, findings: [], summary: 'Review not required at this complexity level.' };
    await this.#store.appendArtifact(run.id, 'reviews', review);
    run = await this.#store.save(RunSchema.parse({ ...run, reviews: [...run.reviews, review], review, updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
    if (!review.approved && attempt + 1 < totalAttempts && request) {
      run = await this.#move(run, 'repairing', 'Review rejected implementation; repair required.');
      run = await this.#move(run, 'implementing', 'Luna review repair started.');
      const repairWorkspaceBefore = await snapshotWorkspace(cwd);
      const packet = run.packets.length === 1 ? run.packets[0]! : ImplementationPacketSchema.parse({
        taskId: 'review-repair', objective: `Repair review findings across the validated plan: ${review.findings.join(' | ')}`,
        scope: { allowedFiles: [...new Set(run.packets.flatMap((candidate) => candidate.scope.allowedFiles))] },
        interfaces: [...new Set(run.packets.flatMap((candidate) => candidate.interfaces))], invariants: [...new Set(run.packets.flatMap((candidate) => candidate.invariants))],
        nonGoals: [...new Set(run.packets.flatMap((candidate) => candidate.nonGoals))], dependencies: [],
        verification: run.packets.flatMap((candidate) => candidate.verification), acceptance: [...new Set(run.packets.flatMap((candidate) => candidate.acceptance))],
        risks: [...new Set(run.packets.flatMap((candidate) => candidate.risks))],
      });
      const repairPrompt = await this.#compiledWorkerPrompt(packet, cwd, config, JSON.stringify({ review }));
      const output = await this.#backend(config).execute({ prompt: repairPrompt, cwd, model: config.roleModels.Luna, effort: effort(config.roleEfforts.Luna), sandbox: 'workspace-write', json: true, timeoutMs: 900_000, signal }, WorkerResultSchema);
      output.value = WorkerResultSchema.parse(redactOwned(output.value));
      const repairWorkspaceAfter = await snapshotWorkspace(cwd);
      const actualChangedFiles = changedSince(repairWorkspaceBefore, repairWorkspaceAfter);
      const violations = [...new Set([...scopeViolations(packet, output.value), ...actualScopeViolations([packet], actualChangedFiles)])];
      if (!repairWorkspaceBefore.available || !repairWorkspaceAfter.available) violations.push('Git workspace evidence is unavailable for review repair');
      if (repairWorkspaceAfter.symlinks.length > 0) violations.push(`worker introduced or retained symlinks: ${repairWorkspaceAfter.symlinks.join(', ')}`);
      if (output.value.taskId !== packet.taskId) violations.push(`worker result taskId ${output.value.taskId} does not match ${packet.taskId}`);
      if (repairWorkspaceBefore.head && repairWorkspaceAfter.head && repairWorkspaceBefore.head !== repairWorkspaceAfter.head) violations.push('worker changed Git HEAD');
      const changedFiles = [...new Set([...output.value.changedFiles, ...actualChangedFiles])].sort();
      const repaired = violations.length === 0 ? { ...output.value, changedFiles } : { ...output.value, changedFiles, success: false, error: `Out-of-scope changes reported: ${violations.join(', ')}` };
      await this.#store.appendArtifact(run.id, 'workspace', { source: 'review-repair', before: repairWorkspaceBefore, after: repairWorkspaceAfter, actualChangedFiles, actualViolations: violations });
      run = await this.#recordUsage(run, 'worker', output);
      await this.#store.appendArtifact(run.id, 'workers', { attempt: attempt + 1, source: 'review-repair', result: repaired });
      run = await this.#store.save(RunSchema.parse({ ...run, attempts: [...run.attempts, repaired], updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
      run = await this.#move(run, 'verifying', 'Review repair verification started.');
      const repairedVerification = await this.#verifier.run(cwd, run.packets.flatMap((candidate) => candidate.verification), signal);
      run = await this.#recordVerification(run, repairedVerification);
      if (!repaired.success || !repairedVerification.passed) {
        run = await this.#move(run, 'failed', 'Review repair failed verification.');
        return { run, action: 'failed' };
      }
      return this.#reviewAndFinish(run, cwd, config, repairedVerification, signal, attempt + 1, totalAttempts, request);
    }
    if (!review.approved) {
      run = await this.#move(run, 'failed', 'Final review rejected implementation.');
      return { run, action: 'failed' };
    }
    run = await this.#move(run, 'done', 'Verification and review gates passed.');
    return { run, action: 'completed' };
  }

  async submitPlan(runId: string, value: unknown): Promise<OrchestrationResult> {
    let run = await this.requireRun(runId);
    if (run.state !== 'recon') throw new Error(`Run ${runId} is not awaiting a plan.`);
    let plan = PlanOutputSchema.parse(redactOwned(value));
    if (plan.packets.length !== 1) throw new Error('Native cooperative v0.1 requires exactly one implementation packet; use exec mode for a multi-packet DAG.');
    const config = await this.#config(run.task.repoPath, run.task.overrides);
    const profile = run.profile as unknown as RepoProfile | undefined;
    if (!profile) throw new Error(`Run ${runId} has no persisted repository profile.`);
    plan = enforceVerification(plan, profile, config);
    topologicalWaves(taskNodes(plan.packets), config.routing.maxWorkers);
    run = await this.#move(run, 'planned', 'Native planner result validated.', { plan: { summary: plan.summary }, packets: plan.packets });
    run = await this.#move(run, 'ready', 'Native implementation dispatch ready.');
    const workspace = await snapshotWorkspace(run.task.repoPath);
    const workspaceSafety = workspaceSafetyReason(workspace, config);
    if (workspaceSafety) {
      run = await this.#move(run, 'failed', `Native dispatch refused the workspace: ${workspaceSafety}`);
      return { run, action: 'failed' };
    }
    run = await this.#store.save(RunSchema.parse({ ...run, workspaceBaseline: workspace, updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
    await this.#store.appendArtifact(run.id, 'workspace', { source: 'native-baseline', baseline: workspace });
    const packet = plan.packets[0]!;
    return { run, action: 'native-dispatch', dispatch: { runId, phase: 'implement', role: 'Luna', model: config.roleModels.Luna, effort: effort(config.roleEfforts.Luna), prompt: await this.#compiledWorkerPrompt(packet, run.task.repoPath, config), packet } };
  }

  async submitWorker(runId: string, value: unknown): Promise<Run> {
    let run = await this.requireRun(runId);
    if (run.state === 'ready') run = await this.#move(run, 'implementing', 'Native worker dispatched.');
    if (run.state !== 'implementing') throw new Error(`Run ${runId} is not awaiting a worker result.`);
    if (run.packets.length !== 1) throw new Error('Native cooperative runs require exactly one implementation packet.');
    const submitted = WorkerResultSchema.parse(redactOwned(value));
    const packet = run.packets.find((candidate) => candidate.taskId === submitted.taskId);
    if (!packet) throw new Error(`Worker result taskId ${submitted.taskId} does not belong to run ${runId}.`);
    const after = await snapshotWorkspace(run.task.repoPath);
    const baseline = run.workspaceBaseline as WorkspaceSnapshot | undefined;
    const actualChangedFiles = baseline ? changedSince(baseline, after) : [];
    const violations = [...new Set([...scopeViolations(packet, submitted), ...actualScopeViolations([packet], actualChangedFiles)])];
    if (!baseline?.available || !after.available) violations.push('Git workspace evidence is unavailable for native worker result');
    if (baseline?.head && after.head && baseline.head !== after.head) violations.push('worker changed Git HEAD');
    if (after.symlinks.length > 0) violations.push(`worker introduced or retained symlinks: ${after.symlinks.join(', ')}`);
    const changedFiles = [...new Set([...submitted.changedFiles, ...actualChangedFiles])].sort();
    const result = violations.length === 0 ? { ...submitted, changedFiles } : { ...submitted, changedFiles, success: false, error: `Native worker contract violation: ${violations.join(', ')}` };
    await this.#store.appendArtifact(run.id, 'workspace', { source: 'native-worker', baseline, after, actualChangedFiles, actualViolations: violations });
    await this.#store.appendArtifact(run.id, 'workers', { backend: 'native', result });
    return this.#move(run, 'verifying', 'Native worker result received.', { attempts: [...run.attempts, result], worker: result });
  }

  async verify(runId: string, signal?: AbortSignal): Promise<{ run: Run; report: VerificationReport; dispatch?: CooperativeDispatch }> {
    const controller = this.#controllers.get(runId) ?? new AbortController();
    const ownsController = !this.#controllers.has(runId);
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    if (ownsController) this.#controllers.set(runId, controller);
    try {
      let run = await this.requireRun(runId);
      if (run.state !== 'verifying') throw new Error(`Run ${runId} is not awaiting verification.`);
      if (run.packets.length !== 1) throw new Error('Native cooperative runs require exactly one implementation packet.');
      let report: VerificationReport;
      try { report = await this.#verifier.run(run.task.repoPath, run.packets.flatMap((packet) => packet.verification), controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) throw error;
        const latest = await this.requireRun(runId);
        if (!['done', 'cancelled', 'failed'].includes(latest.state)) await this.#move(latest, 'cancelled', 'Native verification cancelled by caller.');
        throw error;
      }
      run = await this.#recordVerification(run, report);
      if (!report.passed || run.attempts.some((attempt) => !attempt.success)) {
        run = await this.#move(run, 'repairing', 'Native worker failed verification.');
        return { run, report };
      }
      run = await this.#move(run, 'reviewing', 'Native verification passed; review ready.');
      const config = await this.#config(run.task.repoPath, run.task.overrides);
      return { run, report, dispatch: { runId, phase: 'review', role: 'Sol', model: config.roleModels.Sol, effort: effort(run.level === 'L5' ? 'xhigh' : config.roleEfforts.Sol), prompt: reviewerPrompt(run, report) } };
    } finally { signal?.removeEventListener('abort', abort); if (ownsController) this.#controllers.delete(runId); }
  }

  async submitReview(runId: string, value: unknown): Promise<Run> {
    let run = await this.requireRun(runId);
    if (run.state !== 'reviewing') throw new Error(`Run ${runId} is not awaiting review.`);
    const review = ReviewResultSchema.parse(redactOwned(value));
    if (review.taskId !== run.id) throw new Error(`Review taskId ${review.taskId} does not match run ${run.id}.`);
    await this.#store.appendArtifact(run.id, 'reviews', review);
    run = await this.#store.save(RunSchema.parse({ ...run, reviews: [...run.reviews, review], review, updatedAt: this.#now().toISOString() }), { expectedRevision: run.revision });
    return review.approved ? this.#move(run, 'done', 'Native review passed.') : this.#move(run, 'repairing', 'Native review rejected implementation.');
  }

  async requireRun(runId: string): Promise<Run> {
    const run = await this.#store.get(runId);
    if (!run) throw new Error(`Unknown Soluna run: ${runId}`);
    return run;
  }

  async resume(runId: string, signal?: AbortSignal): Promise<OrchestrationResult> {
    let run = await this.requireRun(runId);
    if (run.state === 'done') return { run, action: 'completed' };
    if (run.state === 'failed' || run.state === 'cancelled') return { run, action: 'failed' };
    const config = await this.#config(run.task.repoPath, run.task.overrides);
    const profile = run.profile as unknown as RepoProfile | undefined;

    if (run.state === 'recon') {
      if (!profile || !run.level) throw new Error(`Run ${runId} has no persisted repository profile.`);
      if (isAtLeast(run.level, config.routing.plannerFromLevel)) {
        return { run, action: 'native-dispatch', dispatch: { runId, phase: 'plan', role: 'Sol', model: config.roleModels.Sol, effort: effort(run.level === 'L5' ? 'xhigh' : config.roleEfforts.Sol), prompt: plannerPrompt(run, profile, config, true) } };
      }
      const plan = deterministicPlan(run, profile, config);
      run = await this.#move(run, 'planned', 'Deterministic plan restored during resume.', { plan: { summary: plan.summary }, packets: plan.packets });
      run = await this.#move(run, 'ready', 'Resumed packet is ready.');
    }
    if (run.state === 'planned') run = await this.#move(run, 'ready', 'Persisted plan resumed.');
    if (run.state === 'repairing') run = await this.#move(run, 'implementing', 'Persisted repair resumed with a fresh Luna worker.');
    if (run.state === 'ready' || run.state === 'implementing') {
      if (run.packets.length === 0) return { run, action: 'execute-local' };
      if (run.packets.length !== 1) throw new Error('Native cooperative resume requires exactly one implementation packet; use exec mode for multi-packet plans.');
      const workspace = await snapshotWorkspace(run.task.repoPath);
      if (run.attempts.length === 0) {
        const safety = workspaceSafetyReason(workspace, config);
        if (safety) throw new Error(`Resume refused the workspace: ${safety}`);
      } else if (!workspace.available || workspace.symlinks.length > 0) throw new Error('Resume lost safe Git workspace evidence or detected symlinks after worker execution.');
      const packet = run.packets[0]!;
      const repairContext = run.state === 'implementing' && (run.attempts.length > 0 || run.reviews.length > 0) ? JSON.stringify({ attempts: run.attempts.slice(-2), reviews: run.reviews.slice(-2) }) : undefined;
      return { run, action: 'native-dispatch', dispatch: { runId, phase: 'implement', role: 'Luna', model: config.roleModels.Luna, effort: effort(config.roleEfforts.Luna), prompt: await this.#compiledWorkerPrompt(packet, run.task.repoPath, config, repairContext), packet } };
    }
    if (run.state === 'verifying') {
      const verified = await this.verify(runId, signal);
      return verified.dispatch ? { run: verified.run, action: 'native-dispatch', dispatch: verified.dispatch } : { run: verified.run, action: 'failed' };
    }
    if (run.state === 'reviewing') {
      const candidate = run.verificationReports.at(-1);
      if (!candidate || typeof candidate !== 'object' || (candidate as Partial<VerificationReport>).passed !== true || !Array.isArray((candidate as Partial<VerificationReport>).evidence)) throw new Error(`Run ${runId} has no persisted passing verification evidence to review.`);
      const report = candidate as VerificationReport;
      return { run, action: 'native-dispatch', dispatch: { runId, phase: 'review', role: 'Sol', model: config.roleModels.Sol, effort: effort(run.level === 'L5' ? 'xhigh' : config.roleEfforts.Sol), prompt: reviewerPrompt(run, report) } };
    }
    throw new Error(`Run ${runId} cannot be resumed from state ${run.state}.`);
  }

  async status(runId?: string): Promise<Run | Run[]> {
    return runId ? this.requireRun(runId) : this.#store.list();
  }

  async cancel(runId: string): Promise<Run> {
    this.#controllers.get(runId)?.abort();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const run = await this.requireRun(runId);
      if (['done', 'cancelled', 'failed'].includes(run.state)) return run;
      try { return await this.#move(run, 'cancelled', 'Cancellation requested.'); }
      catch (error) { if (!(error instanceof RevisionConflictError) || attempt === 4) throw error; }
    }
    throw new Error(`Could not cancel run ${runId} after concurrent updates.`);
  }
}

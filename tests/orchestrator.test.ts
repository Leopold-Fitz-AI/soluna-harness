import { mkdtemp, mkdir, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { ExecutionBackend, ExecutionRequest, ExecutionResult } from '../src/backend.js';
import { builtInConfig } from '../src/config.js';
import type { Config } from '../src/domain.js';
import { SolunaOrchestrator } from '../src/orchestrator.js';
import type { RepoProfile } from '../src/profiler.js';
import { RunStore } from '../src/storage.js';
import { VerificationRunner, type CommandExecutor } from '../src/verification.js';

function config(overrides: Partial<Config> = {}): Config {
  return { ...structuredClone(builtInConfig), quality: { ...builtInConfig.quality, requireTests: false }, ...overrides };
}

const profile = async (repoPath: string): Promise<RepoProfile> => ({ repoPath, languages: ['TypeScript'], files: 4, cacheKey: 'fixture' });
const exec = promisify(execFile);
async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'soluna-orchestrator-'));
  await exec('git', ['init', '-q', root]);
  await exec('git', ['-C', root, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  return root;
}

class FakeBackend implements ExecutionBackend {
  readonly requests: ExecutionRequest[] = [];
  workerCalls = 0;
  reviewCalls = 0;
  constructor(readonly failFirstWorker = false, readonly rejectFirstReview = false, readonly workerEffect?: (request: ExecutionRequest, call: number) => Promise<void>) {}
  async execute<T>(request: ExecutionRequest, schema: z.ZodType<T>): Promise<ExecutionResult<T>> {
    this.requests.push(request);
    let value: unknown;
    if (request.prompt.includes('architecture planner')) {
      value = {
        summary: 'plan',
        packets: [{ taskId: 'P1', objective: 'refactor auth', scope: { allowedFiles: ['src/auth.ts'] }, interfaces: [], invariants: [], nonGoals: [], dependencies: [], verification: [], acceptance: ['works'], files: [], risks: [], tests: [] }],
      };
    } else if (request.prompt.includes('independent final reviewer')) {
      this.reviewCalls += 1;
      const approved = !(this.rejectFirstReview && this.reviewCalls === 1);
      value = { taskId: request.prompt.match(/Run ID \(must be returned as taskId\): ([^\n]+)/)?.[1] ?? 'unknown', approved, findings: approved ? [] : ['repair required'], summary: approved ? 'approved' : 'rejected' };
    } else {
      this.workerCalls += 1;
      await this.workerEffect?.(request, this.workerCalls);
      value = { taskId: request.prompt.includes('"taskId": "P1"') ? 'P1' : request.prompt.match(/"taskId": "([^"]+)/)?.[1] ?? 'work', success: !(this.failFirstWorker && this.workerCalls === 1), summary: 'implemented', changedFiles: request.prompt.includes('src/auth.ts') ? ['src/auth.ts'] : [], ...(this.failFirstWorker && this.workerCalls === 1 ? { error: 'first pass failed' } : {}) };
    }
    return { value: schema.parse(value), diagnostics: { stderr: '', stdout: '', command: ['fake'], timedOut: false, cancelled: false, durationMs: 1 }, usage: { total: 10, estimated: false } };
  }
}

describe('SolunaOrchestrator', () => {
  it('routes an L2 task directly to Luna max and completes gates', async () => {
    const cwd = await repository();
    const backend = new FakeBackend();
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))), config: config(), profiler: profile, id: () => 'run-l2' });
    const result = await orchestrator.run({ task: 'Implement a small feature', cwd, mode: 'exec' });
    expect(result.run.state).toBe('done');
    expect(result.run.level).toBe('L2');
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]).toMatchObject({ model: 'gpt-5.6-luna', effort: 'max', sandbox: 'workspace-write' });
  });

  it('uses Sol planning and review for an L3 task', async () => {
    const cwd = await repository();
    const backend = new FakeBackend();
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))), config: config(), profiler: profile, id: () => 'run-l3' });
    const result = await orchestrator.run({ task: 'Refactor authentication schema', cwd, mode: 'exec' });
    expect(result.run.state).toBe('done');
    expect(backend.requests.map((request) => request.model)).toEqual(['gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.6-sol']);
    expect(result.run.reviews[0]?.approved).toBe(true);
  });

  it('repairs a failed Luna first pass within the retry budget', async () => {
    const cwd = await repository();
    const backend = new FakeBackend(true);
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))), config: config({ retry: { maxAttempts: 1, backoffMs: 0 } }), profiler: profile, id: () => 'run-repair' });
    const result = await orchestrator.run({ task: 'Implement a small feature', cwd, mode: 'exec' });
    expect(result.run.state).toBe('done');
    expect(backend.workerCalls).toBe(2);
    expect(result.run.history.map((entry) => entry.state)).toContain('repairing');
  });

  it('repairs a Sol review rejection and reviews again', async () => {
    const cwd = await repository();
    const backend = new FakeBackend(false, true);
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))), config: config({ retry: { maxAttempts: 1, backoffMs: 0 } }), profiler: profile, id: () => 'run-review-repair' });
    const result = await orchestrator.run({ task: 'Refactor authentication schema', cwd, mode: 'exec' });
    expect(result.run.state).toBe('done');
    expect(backend.reviewCalls).toBe(2);
    expect(backend.workerCalls).toBe(2);
  });

  it('detects an unreported out-of-scope Git change and requires its repair', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'soluna-orchestrator-git-'));
    await mkdir(join(cwd, 'src'));
    await writeFile(join(cwd, 'src', 'auth.ts'), 'export const auth = true;\n');
    await exec('git', ['init', '-q', cwd]);
    await exec('git', ['-C', cwd, 'add', '.']);
    await exec('git', ['-C', cwd, '-c', 'user.name=Soluna', '-c', 'user.email=soluna@example.invalid', 'commit', '-qm', 'fixture']);
    const backend = new FakeBackend(false, false, async (_request, call) => {
      if (call === 1) await writeFile(join(cwd, 'outside.txt'), 'escaped\n');
      else { await unlink(join(cwd, 'outside.txt')); await writeFile(join(cwd, 'src', 'auth.ts'), 'export const auth = false;\n'); }
    });
    const state = await mkdtemp(join(tmpdir(), 'soluna-orchestrator-state-'));
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(state), config: config({ retry: { maxAttempts: 1, backoffMs: 0 } }), profiler: profile, id: () => 'run-scope-repair' });
    const result = await orchestrator.run({ task: 'Refactor authentication schema', cwd, mode: 'exec' });
    expect(result.run.state).toBe('done');
    expect(backend.workerCalls).toBe(2);
    expect(result.run.history.map((entry) => entry.state)).toContain('repairing');
    expect(result.run.attempts[0]?.error).toContain('outside.txt');
  });

  it('redacts task and native cooperative result secrets before persistence', async () => {
    const cwd = await repository();
    const store = new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-')));
    let id = 0;
    const orchestrator = new SolunaOrchestrator({ backend: new FakeBackend(), store, config: config(), profiler: profile, id: () => `run-redacted-${++id}` });
    const secretTask = await orchestrator.run({ task: 'Implement feature AWS_SESSION_TOKEN=session-secret-value', cwd, mode: 'cooperative' });
    expect(JSON.stringify(await orchestrator.status(secretTask.run.id))).not.toContain('session-secret-value');
    const prepared = await orchestrator.run({ task: 'Implement a small feature', cwd, mode: 'cooperative' });
    expect(prepared.action).toBe('native-dispatch');
    await orchestrator.submitWorker(prepared.run.id, { taskId: prepared.run.packets[0]?.taskId, success: true, summary: 'PRIVATE_TOKEN=worker-secret-value', changedFiles: [], testOutput: '{"password":"test-secret-value"}' });
    const persisted = await orchestrator.status(prepared.run.id);
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain('worker-secret-value');
    expect(serialized).not.toContain('test-secret-value');
    expect(serialized).toContain('[REDACTED_SECRET]');
  });

  it('cancels native verification instead of returning a repair dispatch', async () => {
    const cwd = await repository();
    const executor: CommandExecutor = vi.fn(async (_file, _args, options) => await new Promise((resolve) => {
      options.signal?.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: false }), { once: true });
    }));
    const orchestrator = new SolunaOrchestrator({
      backend: new FakeBackend(), verifier: new VerificationRunner({ executor }),
      store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))),
      config: config({ quality: { ...builtInConfig.quality, requireTests: true, requireReview: false }, commands: { test: 'npm test' } }),
      profiler: profile, id: () => 'run-native-cancel',
    });
    const prepared = await orchestrator.run({ task: 'Implement feature', cwd, mode: 'cooperative' });
    await orchestrator.submitWorker(prepared.run.id, { taskId: prepared.run.packets[0]?.taskId, success: true, summary: 'done', changedFiles: [] });
    const controller = new AbortController();
    const verifying = orchestrator.verify(prepared.run.id, controller.signal);
    await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
    controller.abort();
    await expect(verifying).rejects.toThrow(/cancelled/i);
    expect((await orchestrator.status(prepared.run.id) as { state: string }).state).toBe('cancelled');
  });

  it('links an external DSH tool signal into planner cancellation', async () => {
    const cwd = await repository();
    const requests: ExecutionRequest[] = [];
    const backend: ExecutionBackend = {
      async execute(request) {
        requests.push(request);
        return await new Promise((_resolve, reject) => {
          const abort = () => reject(new Error('planner aborted'));
          if (request.signal?.aborted) abort(); else request.signal?.addEventListener('abort', abort, { once: true });
        });
      },
    };
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))), config: config(), profiler: profile, id: () => 'run-dsh-cancel' });
    const controller = new AbortController();
    const running = orchestrator.run({ task: 'Refactor authentication schema', cwd, mode: 'exec' }, controller.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    controller.abort();
    const result = await running;
    expect(result.action).toBe('failed');
    expect(result.run.state).toBe('cancelled');
  });

  it('returns native cooperative dispatch instead of claiming to spawn it', async () => {
    const cwd = await repository();
    const backend = new FakeBackend();
    const orchestrator = new SolunaOrchestrator({ backend, store: new RunStore(await mkdtemp(join(tmpdir(), 'soluna-state-'))), config: config(), profiler: profile, id: () => 'run-native' });
    const result = await orchestrator.prepare({ task: 'Implement a small feature', cwd, mode: 'cooperative' });
    expect(result.action).toBe('native-dispatch');
    expect(result.dispatch).toMatchObject({ role: 'Luna', model: 'gpt-5.6-luna', effort: 'max' });
    expect(backend.requests).toHaveLength(0);
  });
});

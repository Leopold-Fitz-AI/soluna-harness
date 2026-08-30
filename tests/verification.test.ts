import { mkdtemp, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { VerificationRunner, type CommandExecutor } from '../src/verification.js';

describe('VerificationRunner', () => {
  it('executes structured argv without a shell', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-verify-'));
    const executor: CommandExecutor = vi.fn(async () => ({ exitCode: 0, signal: null, stdout: '{"AWS_SESSION_TOKEN":"secret-value-123"}', stderr: '', timedOut: false }));
    const runner = new VerificationRunner({ executor, now: () => new Date('2026-01-01T00:00:00Z') });
    const report = await runner.run(root, [{ name: 'tests', argv: ['npm', 'test'], timeoutMs: 1_000, required: true }]);
    expect(report.passed).toBe(true);
    expect(report.evidence[0]?.stdout).not.toContain('secret-value-123');
    expect(report.evidence[0]?.stdout).toContain('[REDACTED_SECRET]');
    expect(executor).toHaveBeenCalledWith('npm', ['test'], expect.objectContaining({ cwd: await realpath(root), timeoutMs: 1_000 }));
  });

  it('propagates cancellation to the command executor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-verify-'));
    const executor: CommandExecutor = vi.fn(async (_file, _args, options) => await new Promise((resolve) => {
      options.signal?.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: 'cancelled', timedOut: false }), { once: true });
    }));
    const runner = new VerificationRunner({ executor });
    const controller = new AbortController();
    const running = runner.run(root, [{ name: 'tests', argv: ['npm', 'test'], timeoutMs: 1_000, required: true }], controller.signal);
    await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
    controller.abort();
    await expect(running).rejects.toThrow(/cancelled/i);
  });

  it('rejects shell and path escape attempts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-verify-'));
    const executor: CommandExecutor = vi.fn();
    const runner = new VerificationRunner({ executor });
    const report = await runner.run(root, [
      { name: 'shell', argv: ['sh', '-lc', 'rm -rf /'], required: true, timeoutMs: 1_000 },
      { name: 'escape', argv: ['npm', 'test'], cwd: '..', required: true, timeoutMs: 1_000 },
    ]);
    expect(report.passed).toBe(false);
    expect(report.evidence.map((item) => item.status)).toEqual(['rejected', 'rejected']);
    expect(executor).not.toHaveBeenCalled();
  });

  it('rejects dangerous arguments and symlinked working directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-verify-'));
    const outside = await mkdtemp(join(tmpdir(), 'soluna-outside-'));
    await symlink(outside, join(root, 'linked'));
    const executor: CommandExecutor = vi.fn();
    const runner = new VerificationRunner({ executor });
    const report = await runner.run(root, [
      { name: 'eval', argv: ['node', '-e', 'process.exit(0)'], required: true, timeoutMs: 1_000 },
      { name: 'prefix', argv: ['npm', '--prefix', outside, 'test'], required: true, timeoutMs: 1_000 },
      { name: 'linked-cwd', argv: ['npm', 'test'], cwd: 'linked', required: true, timeoutMs: 1_000 },
    ]);
    expect(report.evidence.map((item) => item.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(executor).not.toHaveBeenCalled();
  });

  it('allows an explicitly enabled project executable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'soluna-verify-'));
    await mkdir(join(root, 'scripts'));
    await writeFile(join(root, 'scripts', 'check'), '#!/bin/sh\n');
    const executor: CommandExecutor = vi.fn(async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'failed', timedOut: false }));
    const runner = new VerificationRunner({ allowProjectExecutables: true, executor });
    const report = await runner.run(root, [{ name: 'custom', argv: ['./scripts/check'], required: false, timeoutMs: 1_000 }]);
    expect(report.passed).toBe(true);
    expect(report.evidence[0]?.status).toBe('failed');
  });
});

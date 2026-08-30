import { spawn } from 'node:child_process';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { redactSecrets } from './context.js';

export const VerificationCommandSchema = z.object({
  name: z.string().min(1).max(100),
  argv: z.array(z.string().max(8_192)).min(1).max(128),
  cwd: z.string().max(4_096).optional(),
  timeoutMs: z.number().int().min(100).max(60 * 60 * 1_000).default(10 * 60 * 1_000),
  required: z.boolean().default(true),
});
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;

export interface VerificationEvidence {
  name: string;
  argv: string[];
  cwd: string;
  status: 'passed' | 'failed' | 'timed-out' | 'rejected';
  exitCode?: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  required: boolean;
  message?: string;
}

export interface VerificationReport {
  passed: boolean;
  startedAt: string;
  finishedAt: string;
  evidence: VerificationEvidence[];
}

export interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandExecutor = (
  executable: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; maxOutputBytes: number; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<CommandResult>;

const DEFAULT_EXECUTABLES = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'node',
  'cargo', 'go', 'pytest', 'make',
  'dotnet', 'mvn', 'gradle', 'swift',
]);

const SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  npm: new Set(['test', 'run']),
  pnpm: new Set(['test', 'run', 'check', 'lint']),
  yarn: new Set(['test', 'run', 'check', 'lint']),
  bun: new Set(['test', 'run']),
  node: new Set(['--test', '--check']),
  cargo: new Set(['test', 'check', 'clippy', 'fmt', 'build', 'bench']),
  go: new Set(['test', 'vet', 'build', 'fmt']),
  dotnet: new Set(['test', 'build', 'format']),
  mvn: new Set(['test', 'verify', 'package']),
  gradle: new Set(['test', 'check', 'build']),
  swift: new Set(['test', 'build']),
};

function unsafeArgument(argument: string): boolean {
  if (argument.includes('\0') || argument.includes('\n') || argument.includes('\r') || isAbsolute(argument)) return true;
  const value = argument.includes('=') ? argument.slice(argument.indexOf('=') + 1) : argument;
  return value.replaceAll('\\', '/').split('/').includes('..');
}

function validateArguments(executable: string, args: string[]): string | undefined {
  if (args.some(unsafeArgument)) return 'Verification arguments may not contain absolute paths, traversal, NUL, or newlines.';
  if (executable.startsWith('./')) return args.length === 0 ? undefined : 'Project verification executables do not accept model-supplied arguments.';
  const safeName = (value: string | undefined) => Boolean(value && /^[A-Za-z0-9:_.-]+$/.test(value));
  const safeRelative = (value: string) => !value.startsWith('-') && !value.includes('$') && !value.includes('=') && !value.includes('(') && !value.includes(')');
  if (executable === 'pytest') return args.every(safeRelative) ? undefined : 'pytest accepts only repository-relative test paths.';
  if (executable === 'make') return args.every((argument) => safeName(argument)) ? undefined : 'make accepts only literal repository target names.';
  const permitted = SUBCOMMANDS[executable];
  if (!permitted || !args[0] || !permitted.has(args[0])) return `Unsupported ${executable} verification subcommand: ${args[0] ?? '<missing>'}`;
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(executable)) {
    if (args[0] === 'run') return args.length === 2 && safeName(args[1]) ? undefined : `${executable} run requires exactly one safe script name.`;
    return args.length === 1 ? undefined : `${executable} ${args[0]} does not accept extra verification arguments.`;
  }
  if (executable === 'node') {
    if (args[0] === '--test' && args.length === 1) return undefined;
    if (args.length < 2 || !args.slice(1).every((argument) => safeRelative(argument) && /\.(?:[cm]?js|json)$/i.test(argument))) return 'node verification accepts only --test/--check followed by repository-relative JS/JSON files.';
    return undefined;
  }
  if (executable === 'go') return args.slice(1).every(safeRelative) ? undefined : 'go verification accepts only relative package patterns.';
  return args.length === 1 ? undefined : `${executable} verification subcommands do not accept extra arguments.`;
}

function redactOutput(value: string): string {
  return redactSecrets(value).value;
}

function appendBounded(current: string, chunk: Buffer, max: number): string {
  if (Buffer.byteLength(current) >= max) return current;
  const remaining = max - Buffer.byteLength(current);
  return current + chunk.subarray(0, remaining).toString('utf8');
}

export const spawnCommand: CommandExecutor = async (executable, args, options) =>
  await new Promise<CommandResult>((resolveResult, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const killTree = () => {
      if (process.platform === 'win32' && child.pid) { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref(); return; }
      if (detached && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* already exited */ } }
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, options.timeoutMs);
    timer.unref();
    const abort = () => killTree();
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, chunk, options.maxOutputBytes); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, chunk, options.maxOutputBytes); });
    child.once('error', (error) => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); reject(error); });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolveResult({ exitCode, signal, stdout, stderr, timedOut });
    });
  });

export interface VerificationRunnerOptions {
  allowedExecutables?: Iterable<string>;
  allowProjectExecutables?: boolean;
  maxOutputBytes?: number;
  executor?: CommandExecutor;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function safeEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'CI', 'TERM'];
  return Object.fromEntries(allowed.flatMap((key) => source[key] === undefined ? [] : [[key, source[key]]]));
}

export class VerificationRunner {
  readonly #allowed: Set<string>;
  readonly #allowProjectExecutables: boolean;
  readonly #maxOutputBytes: number;
  readonly #executor: CommandExecutor;
  readonly #now: () => Date;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: VerificationRunnerOptions = {}) {
    this.#allowed = new Set(options.allowedExecutables ?? DEFAULT_EXECUTABLES);
    this.#allowProjectExecutables = options.allowProjectExecutables ?? false;
    this.#maxOutputBytes = options.maxOutputBytes ?? 1_000_000;
    this.#executor = options.executor ?? spawnCommand;
    this.#now = options.now ?? (() => new Date());
    this.#env = safeEnvironment(options.env ?? process.env);
  }

  async run(repoPath: string, commands: VerificationCommand[], signal?: AbortSignal): Promise<VerificationReport> {
    const startedAt = this.#now().toISOString();
    const requestedRoot = resolve(repoPath);
    if ((await lstat(requestedRoot)).isSymbolicLink()) throw new Error('Repository root must not be a symlink');
    const root = await realpath(requestedRoot);
    if (!(await stat(root)).isDirectory()) throw new Error('Repository path is not a directory');
    const evidence: VerificationEvidence[] = [];

    for (const raw of commands) {
      if (signal?.aborted) throw new Error('Verification cancelled.');
      const command = VerificationCommandSchema.parse(raw);
      const requestedCwd = resolve(root, command.cwd ?? '.');
      const base = { name: command.name, argv: [...command.argv], cwd: requestedCwd, stdout: '', stderr: '', durationMs: 0, required: command.required };
      if (!isInside(root, requestedCwd)) {
        evidence.push({ ...base, status: 'rejected', message: 'Verification cwd escapes repository root.' });
        continue;
      }
      let cwd: string;
      try {
        if ((await lstat(requestedCwd)).isSymbolicLink()) throw new Error('Verification cwd must not be a symlink.');
        cwd = await realpath(requestedCwd);
        if (!isInside(root, cwd)) throw new Error('Verification cwd resolves outside repository root.');
      } catch (error) {
        evidence.push({ ...base, status: 'rejected', message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const executable = command.argv[0]!;
      const projectExecutable = executable.startsWith('./') && !executable.includes('..') && !isAbsolute(executable);
      if (!this.#allowed.has(executable) && !(this.#allowProjectExecutables && projectExecutable)) {
        evidence.push({ ...base, cwd, status: 'rejected', message: `Executable is not allowed: ${executable}` });
        continue;
      }
      if (projectExecutable) {
        try {
          const executablePath = resolve(cwd, executable);
          if (!isInside(root, executablePath) || (await lstat(executablePath)).isSymbolicLink() || !isInside(root, await realpath(executablePath))) throw new Error('Project executable is a symlink or resolves outside the repository.');
        } catch (error) {
          evidence.push({ ...base, cwd, status: 'rejected', message: error instanceof Error ? error.message : String(error) });
          continue;
        }
      }
      const argumentError = validateArguments(executable, command.argv.slice(1));
      if (argumentError) {
        evidence.push({ ...base, cwd, status: 'rejected', message: argumentError });
        continue;
      }
      const started = this.#now().getTime();
      try {
        const result = await this.#executor(executable, command.argv.slice(1), {
          cwd,
          timeoutMs: command.timeoutMs,
          maxOutputBytes: this.#maxOutputBytes,
          env: this.#env,
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) throw new Error('Verification cancelled.');
        evidence.push({
          ...base,
          status: result.timedOut ? 'timed-out' : result.exitCode === 0 ? 'passed' : 'failed',
          ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
          stdout: redactOutput(result.stdout),
          stderr: redactOutput(result.stderr),
          durationMs: Math.max(0, this.#now().getTime() - started),
          ...(result.signal ? { message: `Process ended with signal ${result.signal}.` } : {}),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        evidence.push({
          ...base,
          status: 'failed',
          stderr: redactOutput(error instanceof Error ? error.message : String(error)),
          durationMs: Math.max(0, this.#now().getTime() - started),
        });
      }
    }

    const passed = evidence.every((item) => !item.required || item.status === 'passed');
    return { passed, startedAt, finishedAt: this.#now().toISOString(), evidence };
  }
}

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { RunSchema, type Run } from './domain.js';

export function defaultStateDir(): string {
  return process.env['XDG_STATE_HOME'] ? join(process.env['XDG_STATE_HOME'], 'soluna') : join(homedir(), '.local', 'state', 'soluna');
}

export interface SaveOptions { expectedRevision?: number }

export class RevisionConflictError extends Error {
  constructor(public readonly expected: number, public readonly actual: number) {
    super(`Run revision conflict: expected ${expected}, actual ${actual}`);
    this.name = 'RevisionConflictError';
  }
}

export interface RunStoreOptions {
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

async function canonicalizeRoot(path: string): Promise<string> {
  const missing: string[] = [];
  let cursor = resolve(path);
  while (!(await pathExists(cursor))) { missing.unshift(basename(cursor)); cursor = dirname(cursor); }
  let canonical = await realpath(cursor);
  for (const segment of missing) {
    canonical = join(canonical, segment);
    try { await mkdir(canonical); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if ((await lstat(canonical)).isSymbolicLink()) throw new Error(`Soluna state path must not be a symlink: ${canonical}`);
    canonical = await realpath(canonical);
  }
  return canonical;
}

export class RunStore {
  dir: string;
  #initialized: Promise<void> | undefined;
  readonly #lockTimeoutMs: number;
  readonly #staleLockMs: number;

  constructor(dir = defaultStateDir(), options: RunStoreOptions = {}) {
    this.dir = dir;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.#staleLockMs = options.staleLockMs ?? 30_000;
  }

  async #initialize(): Promise<void> {
    this.#initialized ??= (async () => {
      await this.#rejectSymlink(this.dir);
      this.dir = await canonicalizeRoot(this.dir);
      await this.#rejectSymlink(this.dir);
    })();
    await this.#initialized;
  }

  #runDir(id: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('Invalid run id');
    return join(this.dir, 'runs', id);
  }

  #runPath(id: string): string {
    return join(this.#runDir(id), 'run.json');
  }

  async #rejectSymlink(path: string): Promise<void> {
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error(`Soluna state path must not be a symlink: ${path}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  async #assertSafeStatePath(id: string): Promise<void> {
    await this.#rejectSymlink(this.dir);
    await this.#rejectSymlink(join(this.dir, 'runs'));
    await this.#rejectSymlink(this.#runDir(id));
  }

  async #read(id: string): Promise<Run | undefined> {
    await this.#initialize();
    await this.#assertSafeStatePath(id);
    const path = this.#runPath(id);
    await this.#rejectSymlink(path);
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | noFollow);
      return RunSchema.parse(JSON.parse(await handle.readFile('utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    } finally { await handle?.close(); }
  }

  async #withLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    await this.#initialize();
    const directory = this.#runDir(id);
    await this.#assertSafeStatePath(id);
    await mkdir(directory, { recursive: true });
    await this.#assertSafeStatePath(id);
    const lockPath = join(directory, '.lock');
    const deadline = Date.now() + this.#lockTimeoutMs;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    while (!handle) {
      try {
        handle = await open(lockPath, 'wx', 0o600);
        await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try {
          const lockStat = await stat(lockPath);
          if (Date.now() - lockStat.mtimeMs > this.#staleLockMs) throw new Error(`Stale run lock detected for ${id}; automatic takeover is refused to avoid deleting a newer owner's lock.`);
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw statError;
        }
        if (Date.now() >= deadline) throw new Error(`Timed out acquiring run lock for ${id}`);
        await delay(10 + Math.floor(Math.random() * 20));
      }
    }
    try { return await operation(); }
    finally {
      await handle.close();
      try { await unlink(lockPath); } catch { /* stale-lock recovery handles cleanup failures */ }
    }
  }

  async get(id: string): Promise<Run | undefined> {
    return this.#read(id);
  }

  async save(run: Run, options: SaveOptions = {}): Promise<Run> {
    return this.#withLock(run.id, async () => {
      const current = await this.#read(run.id);
      const actualRevision = current?.revision ?? 0;
      if (options.expectedRevision !== undefined && actualRevision !== options.expectedRevision) throw new RevisionConflictError(options.expectedRevision, actualRevision);
      const valid = RunSchema.parse({ ...run, revision: current ? current.revision + 1 : run.revision });
      const target = this.#runPath(valid.id);
      const temporary = `${target}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(valid, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, target);
      return valid;
    });
  }

  async appendArtifact(id: string, artifact: string, value: unknown): Promise<void> {
    if (!/^[A-Za-z0-9._-]+$/.test(artifact)) throw new Error('Invalid artifact name');
    await this.#withLock(id, async () => {
      const path = join(this.#runDir(id), `${artifact}.jsonl`);
      await this.#rejectSymlink(path);
      const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
      const handle = await open(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | noFollow, 0o600);
      try { await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8'); }
      finally { await handle.close(); }
    });
  }

  async delete(id: string): Promise<void> {
    const directory = this.#runDir(id);
    await this.#withLock(id, async () => {
      await this.#assertSafeStatePath(id);
      for (const entry of await readdir(directory)) if (entry !== '.lock') await rm(join(directory, entry), { recursive: true, force: true });
    });
    try { await rmdir(directory); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }

  async list(): Promise<Run[]> {
    await this.#initialize();
    await this.#rejectSymlink(this.dir);
    await this.#rejectSymlink(join(this.dir, 'runs'));
    let ids: string[];
    try { ids = await readdir(join(this.dir, 'runs')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const runs: Run[] = [];
    for (const id of ids.sort()) {
      const run = await this.#read(id);
      if (run) runs.push(run);
    }
    return runs;
  }
}

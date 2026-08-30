import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorkspaceFileState {
  status: string;
  hash: string;
}

export interface WorkspaceSnapshot {
  available: boolean;
  clean: boolean;
  files: Record<string, WorkspaceFileState>;
  symlinks: string[];
  head?: string;
  error?: string;
}

export type GitRunner = (cwd: string) => Promise<string>;

const defaultGitRunner: GitRunner = async (cwd) => {
  const result = await execFileAsync('git', ['-C', cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
  return result.stdout.toString('utf8');
};

async function repositoryMetadata(cwd: string): Promise<{ tracked: Map<string, string>; ignored: string[]; symlinks: string[]; head: string; topLevel: string }> {
  const [listed, ignoredResult, head, topLevel] = await Promise.all([
    execFileAsync('git', ['-C', cwd, 'ls-files', '-s', '-z'], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 }),
    execFileAsync('git', ['-C', cwd, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 }),
    execFileAsync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'buffer', maxBuffer: 1_000_000 }),
    execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'buffer', maxBuffer: 1_000_000 }),
  ]);
  const tracked = new Map<string, string>();
  const symlinks: string[] = [];
  for (const entry of listed.stdout.toString('utf8').split('\0')) {
    if (!entry || !entry.includes('\t')) continue;
    const header = entry.slice(0, entry.indexOf('\t'));
    const path = entry.slice(entry.indexOf('\t') + 1);
    const mode = header.split(' ')[0] ?? '';
    tracked.set(path, mode);
    if (mode === '120000') symlinks.push(path);
  }
  const volatile = /^(?:node_modules|\.venv|venv|target|vendor|\.cache)(?:\/|$)/;
  const ignored = ignoredResult.stdout.toString('utf8').split('\0').filter((path) => path && !volatile.test(path));
  return { tracked, ignored, symlinks, head: head.stdout.toString('utf8').trim(), topLevel: topLevel.stdout.toString('utf8').trim() };
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function parseStatus(output: string, maxFiles: number): Map<string, string> {
  const tokens = output.split('\0');
  const files = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.length < 4) throw new Error('Malformed git status output.');
    const status = token.slice(0, 2);
    const path = token.slice(3);
    files.set(path, status);
    if (status.includes('R') || status.includes('C')) {
      const secondPath = tokens[index + 1];
      if (secondPath) { files.set(secondPath, status); index += 1; }
    }
    if (files.size > maxFiles) throw new Error(`Workspace change set exceeds ${maxFiles} files.`);
  }
  return files;
}

async function hashPath(root: string, relativePath: string): Promise<string> {
  const absolute = resolve(root, relativePath);
  if (!inside(root, absolute)) throw new Error(`Git reported a path outside the repository: ${relativePath}`);
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) return createHash('sha256').update(`symlink:${await readlink(absolute)}`).digest('hex');
    if (!info.isFile()) return createHash('sha256').update(`non-file:${info.mode}:${info.size}`).digest('hex');
    return await new Promise<string>((resolveHash, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(absolute);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.once('error', reject);
      stream.once('end', () => resolveHash(hash.digest('hex')));
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

export async function snapshotWorkspace(cwd: string, options: { runner?: GitRunner; maxFiles?: number } = {}): Promise<WorkspaceSnapshot> {
  const requestedRoot = resolve(cwd);
  try {
    if ((await lstat(requestedRoot)).isSymbolicLink()) throw new Error('Workspace root must not be a symlink.');
    const root = await realpath(requestedRoot);
    const maxFiles = options.maxFiles ?? 20_000;
    const status = parseStatus(await (options.runner ?? defaultGitRunner)(root), maxFiles);
    const metadata = options.runner ? { tracked: new Map<string, string>(), ignored: [] as string[], symlinks: [] as string[], head: undefined, topLevel: undefined } : await repositoryMetadata(root);
    if (metadata.topLevel && await realpath(metadata.topLevel) !== root) throw new Error('Workspace cwd must be the canonical Git repository root.');
    const paths = new Set([...metadata.tracked.keys(), ...metadata.ignored, ...status.keys()]);
    if (paths.size > maxFiles) throw new Error(`Workspace tracked/change set exceeds ${maxFiles} files.`);
    const files: Record<string, WorkspaceFileState> = {};
    const symlinks = new Set(metadata.symlinks);
    for (const path of [...paths].sort()) {
      files[path] = { status: status.get(path) ?? (metadata.tracked.has(path) ? `tracked:${metadata.tracked.get(path)}` : 'ignored'), hash: await hashPath(root, path) };
      try { if ((await lstat(resolve(root, path))).isSymbolicLink()) symlinks.add(path); } catch { /* deleted path */ }
    }
    return { available: true, clean: status.size === 0, files, symlinks: [...symlinks].sort(), ...(metadata.head ? { head: metadata.head } : {}) };
  } catch (error) {
    return { available: false, clean: false, files: {}, symlinks: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export function changedSince(before: WorkspaceSnapshot, after: WorkspaceSnapshot): string[] {
  if (!before.available || !after.available) return [];
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  return [...paths].filter((path) => JSON.stringify(before.files[path]) !== JSON.stringify(after.files[path])).sort();
}

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, extname, join, relative, resolve } from 'node:path';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const PROFILE_VERSION = 2;
const ignored = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'vendor']);
const allowedHidden = new Set(['.github', '.gitlab', '.circleci', '.gitignore']);
const extLang: Record<string, string> = { '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.jsx': 'JavaScript', '.py': 'Python', '.go': 'Go', '.rs': 'Rust', '.java': 'Java', '.rb': 'Ruby', '.php': 'PHP', '.cs': 'C#', '.cpp': 'C++', '.c': 'C' };
const manifestNames = new Set(['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'requirements.txt', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Package.swift']);
const architectureNames = /^(README(?:\.[^.]+)?|ARCHITECTURE(?:\.[^.]+)?|CONTRIBUTING(?:\.[^.]+)?|adr-.*\.md)$/i;

export interface RepoProfile {
  repoPath: string;
  languages: string[];
  files: number;
  workspace?: string;
  packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'cargo' | 'go' | 'python' | 'maven' | 'gradle' | 'swift';
  testCommand?: string;
  lintCommand?: string;
  manifests: string[];
  ciFiles: string[];
  architectureFiles: string[];
  dirty: boolean;
  cacheKey: string;
}

export interface ProfilerOptions { maxFiles?: number; cacheDir?: string }

async function walk(root: string, max: number): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string): Promise<void> {
    if (result.length >= max) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (result.length >= max) break;
      if (ignored.has(entry.name) || (entry.name.startsWith('.') && !allowedHidden.has(entry.name))) continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) result.push(path);
    }
  }
  await visit(root);
  return result;
}

async function gitState(root: string): Promise<{ head: string; status: string }> {
  try {
    const [head, status] = await Promise.all([
      exec('git', ['-C', root, 'rev-parse', 'HEAD'], { maxBuffer: 1_000_000 }),
      exec('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBuffer: 8_000_000 }),
    ]);
    return { head: head.stdout.trim(), status: status.stdout };
  } catch { return { head: 'nogit', status: 'unavailable' }; }
}

function validCached(value: unknown, root: string, key: string): value is RepoProfile {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Partial<RepoProfile>;
  return profile.repoPath === root && profile.cacheKey === key && Array.isArray(profile.languages) && Array.isArray(profile.manifests) && Array.isArray(profile.ciFiles) && Array.isArray(profile.architectureFiles) && typeof profile.files === 'number' && typeof profile.dirty === 'boolean';
}

async function fingerprint(root: string, files: string[], state: { head: string; status: string }, maxFiles: number): Promise<string> {
  const hash = createHash('sha256').update(`profile-v${PROFILE_VERSION}\0${root}\0${state.head}\0${state.status}\0${maxFiles}`);
  for (const path of files) {
    try { const info = await stat(path); hash.update(`\0${relative(root, path)}\0${info.size}\0${info.mtimeMs}`); } catch { /* changed during profile; next profile gets a new fingerprint */ }
  }
  return hash.digest('hex');
}

export async function profileRepository(repoPath: string, options: ProfilerOptions = {}): Promise<RepoProfile> {
  const root = resolve(repoPath);
  const maxFiles = options.maxFiles ?? 2_000;
  const files = await walk(root, maxFiles);
  const state = await gitState(root);
  const cacheKey = await fingerprint(root, files, state, maxFiles);
  const cacheDir = options.cacheDir ?? join(process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'soluna', 'profiles');
  const cacheFile = join(cacheDir, `${cacheKey}.json`);
  try {
    const value: unknown = JSON.parse(await readFile(cacheFile, 'utf8'));
    if (validCached(value, root, cacheKey)) return value;
  } catch { /* cache miss */ }

  const relativeFiles = files.map((path) => relative(root, path).replaceAll('\\', '/'));
  const languages = new Set<string>();
  for (const file of files) { const language = extLang[extname(file).toLowerCase()]; if (language) languages.add(language); }
  const manifests = relativeFiles.filter((path) => manifestNames.has(basename(path))).sort();
  const ciFiles = relativeFiles.filter((path) => path.startsWith('.github/workflows/') || path.startsWith('.gitlab/') || path.startsWith('.circleci/') || /(^|\/)(Jenkinsfile|azure-pipelines\.ya?ml)$/i.test(path)).sort();
  const architectureFiles = relativeFiles.filter((path) => architectureNames.test(basename(path)) || path.toLowerCase().startsWith('docs/adr/')).sort();

  let workspace: string | undefined;
  let packageManager: RepoProfile['packageManager'];
  let testCommand: string | undefined;
  let lintCommand: string | undefined;
  if (relativeFiles.includes('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { workspaces?: unknown; scripts?: Record<string, string>; packageManager?: string };
      if (pkg.workspaces) workspace = Array.isArray(pkg.workspaces) ? pkg.workspaces.join(',') : typeof pkg.workspaces === 'string' ? pkg.workspaces : JSON.stringify(pkg.workspaces);
      packageManager = relativeFiles.includes('pnpm-lock.yaml') || pkg.packageManager?.startsWith('pnpm') ? 'pnpm' : relativeFiles.includes('yarn.lock') || pkg.packageManager?.startsWith('yarn') ? 'yarn' : relativeFiles.includes('bun.lockb') || relativeFiles.includes('bun.lock') || pkg.packageManager?.startsWith('bun') ? 'bun' : 'npm';
      if (pkg.scripts?.test) testCommand = `${packageManager} test`;
      if (pkg.scripts?.lint) lintCommand = `${packageManager} run lint`;
    } catch { /* malformed manifests are reported indirectly through absent commands */ }
  } else if (relativeFiles.includes('Cargo.toml')) { packageManager = 'cargo'; testCommand = 'cargo test'; lintCommand = 'cargo clippy'; }
  else if (relativeFiles.includes('go.mod')) { packageManager = 'go'; testCommand = 'go test ./...'; lintCommand = 'go vet ./...'; }
  else if (relativeFiles.includes('pyproject.toml') || relativeFiles.includes('requirements.txt')) { packageManager = 'python'; testCommand = 'pytest'; }
  else if (relativeFiles.includes('pom.xml')) { packageManager = 'maven'; testCommand = 'mvn test'; }
  else if (relativeFiles.some((path) => path === 'build.gradle' || path === 'build.gradle.kts')) { packageManager = 'gradle'; testCommand = 'gradle test'; }
  else if (relativeFiles.includes('Package.swift')) { packageManager = 'swift'; testCommand = 'swift test'; }

  const profile: RepoProfile = {
    repoPath: root,
    languages: [...languages].sort(),
    files: files.length,
    ...(workspace ? { workspace } : {}),
    ...(packageManager ? { packageManager } : {}),
    ...(testCommand ? { testCommand } : {}),
    ...(lintCommand ? { lintCommand } : {}),
    manifests,
    ciFiles,
    architectureFiles,
    dirty: state.status !== '' && state.status !== 'unavailable',
    cacheKey,
  };
  try { await mkdir(cacheDir, { recursive: true }); await writeFile(cacheFile, JSON.stringify(profile), { encoding: 'utf8', mode: 0o600 }); } catch { /* cache is optional */ }
  return profile;
}

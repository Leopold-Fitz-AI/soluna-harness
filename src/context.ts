import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile as nodeReadFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export interface ImplementationPacket {
  objective?: unknown
  interfaces?: unknown
  invariants?: unknown
  nonGoals?: unknown
  allowedFiles?: unknown
  context?: unknown
  [key: string]: unknown
}

export interface ContextCompilerOptions {
  repoRoot: string
  packet: ImplementationPacket
  softTokenLimit?: number
  hardTokenLimit?: number
  fs?: ContextFileSystem
}

interface PathIdentity { path: string; dev?: number; ino?: number }

export interface ContextFileSystem {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isFile(): boolean; size?: number; dev?: number; ino?: number }>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  readFileNoFollow?(path: string, ancestry?: PathIdentity[]): Promise<string>
}

export interface ContextEvidence {
  path: string
  sha256: string
  bytesRead: number
  sourceBytes: number
  estimatedTokens: number
  truncated: boolean
  redactions?: number
}

export interface CompiledContext {
  prompt: string
  estimatedTokens: number
  softTokenLimit: number
  hardTokenLimit: number
  evidence: ContextEvidence[]
  skipped: Array<{ path: string; reason: string }>
}

const DEFAULT_SOFT = 64_000
const DEFAULT_HARD = 128_000
const MAX_FILE_BYTES = 512 * 1024
const SECRET = /(^|\/)(\.env(?:\.|$)|\.npmrc|\.pypirc|\.netrc|auth\.json|credentials\.json|\.docker\/config\.json|\.kube\/config|.*\.(?:pem|key|p12|pfx|jks|keystore|secret|secrets))$/i
const SECRET_NAME = /(^|\/)(?:\.aws|\.ssh|\.config\/gcloud)(?:\/|$)|(^|\/)(id_rsa|id_dsa|id_ed25519|credentials?|secrets?)$/i
const SECRET_CONTENT = /(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|["']?(?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|database[_-]?url|connection[_-]?string))["']?\s*[:=]\s*["']?[^\s"']{8,}|(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@]+:[^\s@]+@[^\s]+)/gi
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|bz2|7z|rar|wasm|class|o|a|so|dylib|exe|dll|mp3|mp4|mov|woff2?|ttf|otf|sqlite3?|db)$/i

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]))
  }
  return value
}

function estimatedTokens(text: string): number { return Math.ceil(text.length / 4) }
function hash(text: string): string { return createHash('sha256').update(text).digest('hex') }
function clip(text: string, chars: number): string {
  if (chars >= text.length) return text
  const marker = '\n[… truncated …]'
  return chars <= marker.length ? marker.slice(0, Math.max(0, chars)) : text.slice(0, chars - marker.length) + marker
}

function references(packet: ImplementationPacket): Array<{ path: string; label?: string }> {
  const context = packet.context
  const refs: unknown[] = Array.isArray(context) ? context : context && typeof context === 'object' && Array.isArray((context as Record<string, unknown>).refs) ? (context as Record<string, unknown>).refs as unknown[] : []
  return refs.flatMap((ref: unknown) => {
    if (typeof ref === 'string') return [{ path: ref }]
    if (ref && typeof ref === 'object' && typeof (ref as Record<string, unknown>).path === 'string') return [{ path: (ref as Record<string, unknown>).path as string, label: typeof (ref as Record<string, unknown>).reason === 'string' ? (ref as Record<string, unknown>).reason as string : undefined }]
    return []
  })
}

async function safePath(root: string, input: string, fs: ContextFileSystem): Promise<{ target: string; ancestry: PathIdentity[] }> {
  if (!input || isAbsolute(input)) throw new Error(`context reference must be relative: ${input}`)
  const normalized = input.replaceAll('\\', '/')
  if (normalized.split('/').includes('..')) throw new Error(`context path traversal rejected: ${input}`)
  const rootReal = resolve(root)
  const target = resolve(rootReal, normalized)
  const rel = relative(rootReal, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`context path outside repository: ${input}`)
  let current = target
  const ancestry: PathIdentity[] = []
  const parts = rel ? rel.split(sep) : []
  for (let i = parts.length; i >= 0; i--) {
    const info = await fs.lstat(current).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (info?.isSymbolicLink()) throw new Error(`symlink context path rejected: ${input}`)
    if (info) ancestry.push({ path: current, ...(info.dev !== undefined ? { dev: info.dev } : {}), ...(info.ino !== undefined ? { ino: info.ino } : {}) })
    current = dirname(current)
  }
  return { target, ancestry }
}

async function readNoFollow(path: string, ancestry: PathIdentity[] = []): Promise<string> {
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const handle = await open(path, constants.O_RDONLY | noFollow)
  try {
    for (const identity of ancestry) {
      const current = await lstat(identity.path)
      if (current.isSymbolicLink() || (identity.dev !== undefined && identity.ino !== undefined && (current.dev !== identity.dev || current.ino !== identity.ino))) throw new Error('context path ancestry changed during secure open')
    }
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('context file changed type or exceeded byte bound during read')
    return await handle.readFile('utf8')
  } finally { await handle.close() }
}

export function redactSecrets(source: string): { value: string; count: number } {
  let count = 0
  const value = source.replace(SECRET_CONTENT, () => { count += 1; return '[REDACTED_SECRET]' })
  return { value, count }
}

function optionNumber(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('token limits must be positive safe integers')
  return value
}

export async function compileContext(options: ContextCompilerOptions): Promise<CompiledContext> {
  const softTokenLimit = optionNumber(options.softTokenLimit, DEFAULT_SOFT)
  const hardTokenLimit = optionNumber(options.hardTokenLimit, DEFAULT_HARD)
  if (softTokenLimit > hardTokenLimit) throw new Error('softTokenLimit cannot exceed hardTokenLimit')
  const fs = options.fs ?? { lstat, readFile: nodeReadFile, readFileNoFollow: readNoFollow }
  const packetJson = redactSecrets(JSON.stringify(stable(options.packet), null, 2)).value
  const evidence: ContextEvidence[] = []
  const skipped: Array<{ path: string; reason: string }> = []
  const allowed = Array.isArray(options.packet.allowedFiles) ? new Set(options.packet.allowedFiles.filter((value): value is string => typeof value === 'string').map(value => value.replaceAll('\\', '/'))) : undefined
  const candidates = [...new Map(references(options.packet).map(ref => [ref.path, ref])).values()].sort((a, b) => a.path.localeCompare(b.path))
  const sections: string[] = []
  let usedChars = packetJson.length
  const softChars = softTokenLimit * 4
  for (const ref of candidates) {
    const safe = await safePath(options.repoRoot, ref.path, fs)
    const path = safe.target
    const rel = ref.path.replaceAll('\\', '/')
    if (allowed && !allowed.has(rel)) { skipped.push({ path: rel, reason: 'not in allowedFiles' }); continue }
    if (SECRET.test(rel) || SECRET_NAME.test(rel)) { skipped.push({ path: rel, reason: 'secret-like path' }); continue }
    if (BINARY.test(rel)) { skipped.push({ path: rel, reason: 'binary-like extension' }); continue }
    const stat = await fs.lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (!stat) { skipped.push({ path: rel, reason: 'not found' }); continue }
    if (!stat.isFile()) { skipped.push({ path: rel, reason: 'not a regular file' }); continue }
    if ((stat.size ?? 0) > MAX_FILE_BYTES) { skipped.push({ path: rel, reason: 'file exceeds byte bound' }); continue }
    const source = fs.readFileNoFollow ? await fs.readFileNoFollow(path, safe.ancestry) : await fs.readFile(path, 'utf8')
    if (Buffer.byteLength(source) > MAX_FILE_BYTES) { skipped.push({ path: rel, reason: 'file exceeded byte bound during read' }); continue }
    const redacted = redactSecrets(source)
    const remaining = Math.max(0, Math.min(softChars - usedChars, hardTokenLimit * 4 - usedChars))
    const content = clip(redacted.value, remaining)
    const item: ContextEvidence = { path: rel, sha256: hash(source), bytesRead: Buffer.byteLength(content), sourceBytes: Buffer.byteLength(source), estimatedTokens: estimatedTokens(content), truncated: content.length < redacted.value.length, ...(redacted.count > 0 ? { redactions: redacted.count } : {}) }
    evidence.push(item)
    if (content) sections.push(`\n### FILE ${rel}${ref.label ? ` (${redactSecrets(ref.label).value})` : ''}\n${content}`)
    usedChars += content.length
  }
  const manifest = `\n\n## TRUNCATION MANIFEST (tokens are estimated as ceil(characters/4); not tokenizer-precise)\n${JSON.stringify({ evidence, skipped }, null, 2)}`
  const header = `# SOLUNA IMPLEMENTATION CONTEXT\n\n## PACKET\n${packetJson}`
  const full = header + sections.join('') + manifest
  const prompt = clip(full, hardTokenLimit * 4)
  return { prompt, estimatedTokens: estimatedTokens(prompt), softTokenLimit, hardTokenLimit, evidence, skipped }
}

export function compileBoundedContext(options: ContextCompilerOptions): Promise<CompiledContext> { return compileContext(options) }

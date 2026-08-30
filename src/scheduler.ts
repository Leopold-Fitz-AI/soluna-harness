export type Risk = 'low' | 'medium' | 'high'

/** A versioned, side-effect-free unit in an execution DAG. */
export interface TaskNode {
  version: number
  id: string
  dependencies: string[]
  allowedFiles: string[]
  priority: number
  risk: Risk
}

export interface DagValidation {
  valid: boolean
  errors: DagError[]
}

export type DagErrorCode =
  | 'duplicate-id'
  | 'invalid-version'
  | 'empty-id'
  | 'missing-dependency'
  | 'self-dependency'
  | 'duplicate-dependency'
  | 'cycle'
  | 'ownership-overlap'

export interface DagError {
  code: DagErrorCode
  nodeId?: string
  dependencyId?: string
  conflictingNodeId?: string
  path?: string[]
  message: string
}

export interface SchedulerState {
  completed?: ReadonlySet<string>
  running?: ReadonlySet<string>
  failed?: ReadonlySet<string>
}

const riskWeight: Record<Risk, number> = { low: 0, medium: 1, high: 2 }

function normalizeFiles(files: readonly string[]): string[] {
  return [...new Set(files.map((file) => {
    const normalized = file.replaceAll('\\', '/')
    return normalized.startsWith('./') ? normalized.slice(2) : normalized
  }))]
}

function ownershipPatternsOverlap(left: string, right: string): boolean {
  if (left === right || left === '**' || right === '**' || left === '*' || right === '*') return true
  const leftPrefix = left.endsWith('/**') ? left.slice(0, -3) : undefined
  const rightPrefix = right.endsWith('/**') ? right.slice(0, -3) : undefined
  if (leftPrefix !== undefined && rightPrefix !== undefined) return leftPrefix === rightPrefix || leftPrefix.startsWith(`${rightPrefix}/`) || rightPrefix.startsWith(`${leftPrefix}/`)
  if (leftPrefix !== undefined) return right === leftPrefix || right.startsWith(`${leftPrefix}/`)
  if (rightPrefix !== undefined) return left === rightPrefix || left.startsWith(`${rightPrefix}/`)
  return false
}

function filesOverlap(left: TaskNode, right: TaskNode): boolean {
  const a = normalizeFiles(left.allowedFiles)
  const b = normalizeFiles(right.allowedFiles)
  return a.some((leftFile) => b.some((rightFile) => ownershipPatternsOverlap(leftFile, rightFile)))
}

function hasPath(graph: Map<string, TaskNode>, from: string, target: string): boolean {
  const seen = new Set<string>()
  const visit = (id: string): boolean => {
    if (id === target) return true
    if (seen.has(id)) return false
    seen.add(id)
    const node = graph.get(id)
    return node?.dependencies.some(visit) ?? false
  }
  return visit(from)
}

export function validateDag(nodes: readonly TaskNode[]): DagValidation {
  const errors: DagError[] = []
  const graph = new Map<string, TaskNode>()

  for (const node of nodes) {
    if (!node.id.trim()) errors.push({ code: 'empty-id', nodeId: node.id, message: 'Task id must not be empty.' })
    if (!Number.isInteger(node.version) || node.version < 1) {
      errors.push({ code: 'invalid-version', nodeId: node.id, message: 'Task version must be a positive integer.' })
    }
    if (graph.has(node.id)) {
      errors.push({ code: 'duplicate-id', nodeId: node.id, message: `Duplicate task id: ${node.id}.` })
    } else graph.set(node.id, node)
  }

  for (const node of nodes) {
    const seen = new Set<string>()
    for (const dependencyId of node.dependencies) {
      if (seen.has(dependencyId)) errors.push({ code: 'duplicate-dependency', nodeId: node.id, dependencyId, message: `Task ${node.id} lists dependency ${dependencyId} more than once.` })
      seen.add(dependencyId)
      if (!graph.has(dependencyId)) errors.push({ code: 'missing-dependency', nodeId: node.id, dependencyId, message: `Task ${node.id} depends on missing task ${dependencyId}.` })
      if (dependencyId === node.id) errors.push({ code: 'self-dependency', nodeId: node.id, dependencyId, message: `Task ${node.id} depends on itself.` })
    }
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const walk = (id: string, path: string[]): void => {
    if (visiting.has(id)) {
      const start = path.indexOf(id)
      errors.push({ code: 'cycle', nodeId: id, path: [...path.slice(start), id], message: `Dependency cycle: ${[...path.slice(start), id].join(' -> ')}.` })
      return
    }
    if (visited.has(id)) return
    visiting.add(id)
    const node = graph.get(id)
    node?.dependencies.forEach((dependency) => walk(dependency, [...path, id]))
    visiting.delete(id)
    visited.add(id)
  }
  for (const node of nodes) walk(node.id, [])

  // Incomparable owners can become ready together; ancestor overlap is intentional.
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const left = nodes[i] as TaskNode
      const right = nodes[j] as TaskNode
      if (left.id === right.id || !filesOverlap(left, right)) continue
      const related = hasPath(graph, left.id, right.id) || hasPath(graph, right.id, left.id)
      if (!related) errors.push({ code: 'ownership-overlap', nodeId: left.id, conflictingNodeId: right.id, message: `Tasks ${left.id} and ${right.id} overlap allowed files without an ancestor dependency.` })
    }
  }
  return { valid: errors.length === 0, errors }
}

function assertValid(nodes: readonly TaskNode[]): Map<string, TaskNode> {
  const result = validateDag(nodes)
  if (!result.valid) throw new Error(result.errors.map((error) => error.message).join(' '))
  return new Map(nodes.map((node) => [node.id, node]))
}

function criticalPaths(graph: Map<string, TaskNode>): Map<string, number> {
  const memo = new Map<string, number>()
  const score = (id: string): number => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    const node = graph.get(id)
    const value = node ? 1 + Math.max(0, ...[...graph.values()].filter((candidate) => candidate.dependencies.includes(id)).map((child) => score(child.id))) : 0
    memo.set(id, value)
    return value
  }
  for (const id of graph.keys()) score(id)
  return memo
}

function compare(a: TaskNode, b: TaskNode, paths: Map<string, number>): number {
  return (paths.get(b.id) ?? 0) - (paths.get(a.id) ?? 0)
    || b.priority - a.priority
    || riskWeight[b.risk] - riskWeight[a.risk]
    || a.id.localeCompare(b.id)
}

function canRun(node: TaskNode, selected: readonly TaskNode[], running: ReadonlySet<string>, graph: Map<string, TaskNode>): boolean {
  if (running.has(node.id)) return false
  return selected.every((other) => !filesOverlap(node, other)) && [...running].every((id) => {
    const other = graph.get(id)
    return !other || !filesOverlap(node, other)
  })
}

export function topologicalWaves(nodes: readonly TaskNode[], maxConcurrency: number): TaskNode[][] {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('maxConcurrency must be a positive integer.')
  const graph = assertValid(nodes)
  const paths = criticalPaths(graph)
  const remaining = new Set(graph.keys())
  const waves: TaskNode[][] = []
  while (remaining.size > 0) {
    const wave: TaskNode[] = []
    const candidates = [...remaining].map((id) => graph.get(id) as TaskNode).filter((node) => node.dependencies.every((dependency) => !remaining.has(dependency))).sort((a, b) => compare(a, b, paths))
    for (const candidate of candidates) {
      if (wave.length >= maxConcurrency) break
      if (canRun(candidate, wave, new Set(), graph)) wave.push(candidate)
    }
    if (wave.length === 0) throw new Error('Unable to produce a topological wave.')
    wave.forEach((node) => remaining.delete(node.id))
    waves.push(wave)
  }
  return waves
}

export function nextReady(nodes: readonly TaskNode[], state: SchedulerState = {}, maxConcurrency = Number.MAX_SAFE_INTEGER): TaskNode[] {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('maxConcurrency must be a positive integer.')
  const graph = assertValid(nodes)
  const paths = criticalPaths(graph)
  const completed = state.completed ?? new Set<string>()
  const running = state.running ?? new Set<string>()
  const failed = state.failed ?? new Set<string>()
  const selected: TaskNode[] = []
  const candidates = nodes.filter((node) => !completed.has(node.id) && !running.has(node.id) && !failed.has(node.id) && node.dependencies.every((id) => completed.has(id)) && !node.dependencies.some((id) => failed.has(id))).sort((a, b) => compare(a, b, paths))
  for (const node of candidates) {
    if (selected.length >= maxConcurrency) break
    if (canRun(node, selected, running, graph)) selected.push(node)
  }
  return selected
}

import { describe, expect, it } from 'vitest'
import { nextReady, topologicalWaves, validateDag, type TaskNode } from '../src/scheduler.js'

const node = (id: string, dependencies: string[] = [], files: string[] = [], priority = 0, risk: TaskNode['risk'] = 'low'): TaskNode => ({ version: 1, id, dependencies, allowedFiles: files, priority, risk })

describe('scheduler DAG validation', () => {
  it('rejects duplicate, missing, self dependencies and cycles', () => {
    const errors = validateDag([node('a', ['a', 'missing', 'missing'])]).errors.map((e) => e.code)
    expect(errors).toEqual(expect.arrayContaining(['duplicate-dependency', 'missing-dependency', 'self-dependency']))
    expect(errors.filter((code) => code === 'missing-dependency')).toHaveLength(2)
    expect(validateDag([node('a', ['b']), node('b', ['a'])]).errors.some((e) => e.code === 'cycle')).toBe(true)
    expect(validateDag([node('a'), node('a')]).errors.some((e) => e.code === 'duplicate-id')).toBe(true)
  })

  it('allows overlapping files for ancestor-dependent tasks', () => {
    expect(validateDag([node('a', [], ['src/a.ts']), node('b', ['a'], ['src/a.ts'])]).valid).toBe(true)
  })

  it('rejects overlapping ownership for independent tasks', () => {
    const result = validateDag([node('a', [], ['src/a.ts']), node('b', [], ['src/a.ts'])])
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.code === 'ownership-overlap')).toBe(true)
    expect(validateDag([node('glob', [], ['src/**']), node('file', [], ['src/a.ts'])]).errors.some((e) => e.code === 'ownership-overlap')).toBe(true)
  })
})

describe('topologicalWaves', () => {
  it('sorts by critical path, priority, risk, then id', () => {
    const tasks = [
      node('z', [], ['z.ts'], 100),
      node('b', ['a'], ['b.ts'], 0),
      node('a', [], ['a.ts']),
      node('c', [], ['c.ts'], 0, 'high'),
    ]
    expect(topologicalWaves(tasks, 2).map((wave) => wave.map((task) => task.id))).toEqual([['a', 'z'], ['c', 'b']])
  })

  it('honors max concurrency and never places dependent tasks in one wave', () => {
    const tasks = [node('a'), node('b'), node('c', ['a']), node('d', ['b'])]
    expect(topologicalWaves(tasks, 2).map((wave) => wave.map((task) => task.id))).toEqual([['a', 'b'], ['c', 'd']])
  })
})

describe('nextReady', () => {
  const tasks = [node('a', [], ['a.ts']), node('b', [], ['b.ts'], 10), node('c', ['a'], ['c.ts']), node('d', ['b'], ['d.ts'])]

  it('uses completed dependencies and excludes running or failed tasks', () => {
    expect(nextReady(tasks, { completed: new Set(['a']), running: new Set(['b']), failed: new Set() }, 3).map((task) => task.id)).toEqual(['c'])
    expect(nextReady(tasks, { completed: new Set(), failed: new Set(['b']) }).map((task) => task.id)).toEqual(['a'])
  })

  it('blocks ownership overlap with a running task', () => {
    const overlap = [node('a', [], ['shared.ts']), node('b', [], ['shared.ts'])]
    // The static validator rejects this graph before scheduling can be attempted.
    expect(() => nextReady(overlap, { running: new Set(['a']) })).toThrow(/overlap/)
  })
})

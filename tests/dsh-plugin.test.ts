import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// The shipped DSH entry is intentionally plain ESM so the Cordis loader can import it directly.
// @ts-expect-error JavaScript distribution entry has no declaration file.
import { apply, inject, name } from '../dsh/plugin.js';

describe('DeepSeek Harness Cordis plugin', () => {
  it('registers ten native tools and scoped prompt guidance', async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), 'soluna-dsh-state-'));
    const previousState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateRoot;
    const tools: Array<{ name: string; execute(args: unknown, exec: { signal: AbortSignal }): Promise<unknown>; output: unknown }> = [];
    const sections: Array<{ name: string; order: number; text: string }> = [];
    try {
      apply({
        tools: { register(definition: typeof tools[number]) { tools.push(definition); return () => undefined; } },
        systemPrompt: { section(section: typeof sections[number]) { sections.push(section); return () => undefined; } },
        subagents: { list: () => ['spawn'], start: async () => { throw new Error('unused'); } },
        llm: {},
      });
      expect(name).toBe('soluna-harness-dsh');
      expect(inject).toEqual(['tools', 'systemPrompt', 'subagents', 'llm']);
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'soluna_cancel', 'soluna_dispatch', 'soluna_doctor', 'soluna_plan', 'soluna_resume',
        'soluna_review', 'soluna_run', 'soluna_status', 'soluna_submit_plan', 'soluna_verify',
      ]);
      expect(tools.every((tool) => tool.output !== undefined)).toBe(true);
      expect(sections).toHaveLength(1);
      expect(sections[0]).toMatchObject({ name: 'soluna-harness:orchestration', order: 145 });
      const status = tools.find((tool) => tool.name === 'soluna_status');
      expect(await status?.execute({}, { signal: new AbortController().signal })).toEqual([]);
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousState;
    }
  });
});

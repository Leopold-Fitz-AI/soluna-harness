import { describe, expect, it } from 'vitest';
// The shipped DSH entry is intentionally plain ESM so the Cordis loader can import it directly.
// @ts-expect-error JavaScript distribution entry has no declaration file.
import { apply, inject, name } from '../dsh/plugin.js';

describe('DeepSeek Harness Cordis plugin', () => {
  it('registers exactly the two native role tools and front-agent guidance', () => {
    const tools: any[] = [];
    const sections: any[] = [];
    const starts: any[] = [];
    apply({
      tools: {
        register(definition: any) { tools.push(definition); return () => undefined; },
        schemas: () => tools.map(({ name }) => ({ name })),
      },
      systemPrompt: { section(section) { sections.push(section); return () => undefined; } },
      subagents: {
        list: () => ['spawn'],
        async start(provider: string, request: any) {
          starts.push({ provider, request });
          return { id: 'child', result: Promise.resolve({ output: [], structured: { result: 'ok' }, stopReason: 'completed' }), dispose: async () => undefined };
        },
      },
    });
    expect(name).toBe('soluna-harness-dsh');
    expect(inject).toEqual(['tools', 'systemPrompt', 'subagents']);
    expect(tools.map((tool) => tool.name).sort()).toEqual(['soluna_luna', 'soluna_sol']);
    expect(tools.find((tool) => tool.name === 'soluna_sol').parameters).toEqual({
      type: 'object',
      properties: { task: { type: 'string' }, context: { type: 'string' } },
      required: ['task'],
    });
    expect(tools.find((tool) => tool.name === 'soluna_luna').parameters).toEqual({
      type: 'object',
      properties: { task: { type: 'string' }, plan: { type: 'string' }, context: { type: 'string' } },
      required: ['task'],
    });
    expect(sections[0].text).toContain('simple tasks');
    expect(sections[0].text).toContain('front agent');
    expect(sections[0].text).not.toContain('soluna_run');
    expect(starts).toHaveLength(0);
  });

  it('routes fixed roles and forwards plan/context', async () => {
    const tools: any[] = [];
    const starts: any[] = [];
    const ctx = {
      tools: { register(definition: any) { tools.push(definition); }, schemas: () => tools.map(({ name }: any) => ({ name })).concat([{ name: 'read' }, { name: 'write' }]) },
      systemPrompt: { section: () => undefined },
      subagents: { list: () => ['spawn'], async start(provider: string, request: any) { starts.push({ provider, request }); return { id: 'child', result: Promise.resolve({ output: [], structured: { result: 'ok' }, stopReason: 'completed' }), dispose: async () => undefined }; } },
    };
    apply(ctx);
    const exec = { agent: { id: 'parent', session: { header: { cwd: '/repo' } } }, signal: new AbortController().signal };
    await tools.find((tool) => tool.name === 'soluna_sol').execute({ task: 'analyze', context: 'ctx' }, exec);
    await tools.find((tool) => tool.name === 'soluna_luna').execute({ task: 'implement', plan: 'plan', context: 'ctx' }, exec);
    expect(starts.map(({ request }) => request.agentOptions)).toEqual([
      { provider: 'openai-codex', model: 'gpt-5.6-sol' },
      { provider: 'openai-codex', model: 'gpt-5.6-luna' },
    ]);
    expect(starts[0].request.toolFilter).toEqual({ allow: ['read'] });
    expect(starts[1].request.toolFilter).toEqual({ allow: ['read', 'write'] });
    expect(starts[1].request.prompt[0].text).toContain('Sol plan to follow:\nplan');
    expect(starts[1].request.prompt[0].text).toContain('Caller context:\nctx');
    await expect(tools.find((tool) => tool.name === 'soluna_sol').execute(
      { task: 'analyze' },
      { agent: { id: 'missing-cwd' }, signal: new AbortController().signal },
    )).rejects.toThrow('requires a calling Harness session with an absolute cwd');
    expect(starts).toHaveLength(2);
  });

  it('fails loud when the host cannot enumerate tools', () => {
    expect(() => apply({
      tools: { register: () => undefined },
      systemPrompt: { section: () => undefined },
      subagents: { list: () => ['spawn'] },
    })).toThrow('requires ctx.tools.schemas');
  });
});

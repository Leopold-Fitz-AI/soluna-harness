import { defineTool } from '@deepseek-ai/dsh-tools';
import { z } from 'zod';
import { DshSubagentBackend } from '../dist/dsh-backend.js';

export const name = 'soluna-harness-dsh';
export const inject = ['tools', 'systemPrompt', 'subagents'];

const resultSchema = z.object({ result: z.string() });
const textResultSchema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } };
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
const output = () => ({ schema: textResultSchema, render });

function register(ctx, definition) {
  ctx.tools.register(defineTool(definition));
}

function promptFor(role, task, context, plan) {
  const lines = [`Act as the ${role} role for the supplied task.`, `Task:\n${task}`];
  if (context) lines.push(`Caller context:\n${context}`);
  if (plan) lines.push(`Sol plan to follow:\n${plan}`);
  lines.push('Return a concise textual result in the requested structured format.');
  return lines.join('\n\n');
}

export function apply(ctx) {
  if (typeof ctx.tools.schemas !== 'function') throw new Error('soluna-harness-dsh requires ctx.tools.schemas');
  const backend = new DshSubagentBackend({
    runtime: ctx.subagents,
    provider: process.env.SOLUNA_DSH_MODEL_PROVIDER ?? 'openai-codex',
    subagentProvider: 'spawn',
    toolNames: (parent) => ctx.tools.schemas(parent).map((tool) => tool.name),
  });
  const withAgent = (exec, operation) => backend.withParent(exec.agent, operation);
  const cwdOf = (exec) => {
    const cwd = exec.agent?.session?.header?.cwd;
    if (!cwd) throw new Error('Soluna role delegation requires a calling Harness session with an absolute cwd');
    return cwd;
  };

  ctx.systemPrompt.section({
    name: 'soluna-harness:roles',
    order: 145,
    text: '# Soluna Harness\nKeep simple tasks with the front agent. For difficult work, the front agent may ask Sol for read-only planning or analysis and then pass that plan to Luna for implementation under the caller\'s existing Harness permissions. Pass all needed context explicitly. The front agent owns complexity decisions, testing, review, user interaction, approvals, delegation, goals, and lifecycle.',
  });

  register(ctx, {
    name: 'soluna_sol',
    description: 'Ask the read-only Sol role for planning or analysis of a task.',
    parameters: {
      task: { type: 'string', required: true },
      context: { type: 'string' },
    },
    output: output(),
    timeoutMs: 10 * 60 * 1000,
    async execute(args, exec) {
      const result = await withAgent(exec, () => backend.execute({
        prompt: promptFor('Sol read-only planning and analysis', args.task, args.context),
        cwd: cwdOf(exec),
        model: 'gpt-5.6-sol',
        effort: 'high',
        sandbox: 'read-only',
        json: true,
        signal: exec.signal,
        timeoutMs: 10 * 60 * 1000,
      }, resultSchema));
      return result.value;
    },
  });

  register(ctx, {
    name: 'soluna_luna',
    description: 'Ask Luna to implement a task under the caller\'s existing Harness permissions, optionally following a Sol plan.',
    parameters: {
      task: { type: 'string', required: true },
      plan: { type: 'string' },
      context: { type: 'string' },
    },
    output: output(),
    timeoutMs: 60 * 60 * 1000,
    async execute(args, exec) {
      const result = await withAgent(exec, () => backend.execute({
        prompt: promptFor('Luna implementation under the caller permission policy', args.task, args.context, args.plan),
        cwd: cwdOf(exec),
        model: 'gpt-5.6-luna',
        effort: 'max',
        sandbox: 'workspace-write',
        json: true,
        signal: exec.signal,
        timeoutMs: 60 * 60 * 1000,
      }, resultSchema));
      return result.value;
    },
  });
}

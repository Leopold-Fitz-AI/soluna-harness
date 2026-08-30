import { defineTool } from '@deepseek-ai/dsh-tools';
import { doctorDsh } from '../dist/doctor.js';
import { SolunaOrchestrator } from '../dist/orchestrator.js';

export const name = 'soluna-harness-dsh';
export const inject = ['tools', 'systemPrompt'];

const objectSchema = { type: 'object', additionalProperties: true, properties: {} };
const objectOrArraySchema = {
  oneOf: [objectSchema, { type: 'array', items: objectSchema }],
};
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
const output = (schema = objectSchema) => ({ schema, render });

function register(ctx, definition) {
  ctx.tools.register(defineTool(definition));
}

export function apply(ctx) {
  const orchestrator = new SolunaOrchestrator();

  ctx.systemPrompt.section({
    name: 'soluna-harness:orchestration',
    order: 145,
    text: `# Soluna Harness\nFor non-trivial software implementation, refactoring, debugging, testing, performance, architecture, or multi-file work, use soluna_run with mode "exec" unless the user explicitly asks for a cooperative/manual flow. Soluna routes planning and review to Sol, bounded implementation and repair to Luna Max, and exhausted retries to Terra. Treat returned states, verification evidence, and review decisions as authoritative; never claim completion before the run reaches done. Use soluna_status/resume/cancel for persisted runs. The DSH plugin is a native Cordis integration; its execution backend still requires the configured Codex CLI and authenticated Sol/Luna/Terra model access.`,
  });

  register(ctx, {
    name: 'soluna_run',
    description: 'Run the complete persisted Soluna engineering lifecycle. In DSH, exec mode is the default and performs Sol planning, Luna implementation/repair, verification, and Sol review.',
    parameters: {
      task: { type: 'string', required: true },
      cwd: { type: 'string', required: true },
      mode: { type: 'string', enum: ['auto', 'exec', 'cooperative'] },
      overrides: { type: 'object', additionalProperties: true, properties: {} },
    },
    output: output(),
    timeoutMs: 60 * 60 * 1000,
    async execute(args, exec) {
      return orchestrator.run({ task: args.task, cwd: args.cwd, mode: args.mode ?? 'exec', ...(args.overrides ? { overrides: args.overrides } : {}) }, exec.signal);
    },
  });

  register(ctx, {
    name: 'soluna_plan',
    description: 'Persist task classification and repository reconnaissance, then return the next cooperative Sol/Luna dispatch.',
    parameters: {
      task: { type: 'string', required: true },
      cwd: { type: 'string', required: true },
      overrides: { type: 'object', additionalProperties: true, properties: {} },
    },
    output: output(),
    async execute(args, exec) {
      return orchestrator.run({ task: args.task, cwd: args.cwd, mode: 'cooperative', ...(args.overrides ? { overrides: args.overrides } : {}) }, exec.signal);
    },
  });

  register(ctx, {
    name: 'soluna_submit_plan',
    description: 'Validate and persist a cooperative Sol plan and return the bounded Luna dispatch.',
    parameters: {
      runId: { type: 'string', required: true },
      plan: { type: 'object', required: true, additionalProperties: true, properties: {} },
    },
    output: output(),
    async execute(args) { return orchestrator.submitPlan(args.runId, args.plan); },
  });

  register(ctx, {
    name: 'soluna_dispatch',
    description: 'Validate and persist a cooperative Luna worker result.',
    parameters: {
      runId: { type: 'string', required: true },
      result: { type: 'object', required: true, additionalProperties: true, properties: {} },
    },
    output: output(),
    async execute(args) { return orchestrator.submitWorker(args.runId, args.result); },
  });

  register(ctx, {
    name: 'soluna_verify',
    description: 'Run the persisted structured verification gate with caller cancellation.',
    parameters: { runId: { type: 'string', required: true } },
    output: output(),
    timeoutMs: 60 * 60 * 1000,
    async execute(args, exec) { return orchestrator.verify(args.runId, exec.signal); },
  });

  register(ctx, {
    name: 'soluna_review',
    description: 'Validate and persist a cooperative Sol review decision.',
    parameters: {
      runId: { type: 'string', required: true },
      review: { type: 'object', required: true, additionalProperties: true, properties: {} },
    },
    output: output(),
    async execute(args) { return orchestrator.submitReview(args.runId, args.review); },
  });

  register(ctx, {
    name: 'soluna_resume',
    description: 'Resume a persisted non-terminal Soluna run and return its next bounded action.',
    parameters: { runId: { type: 'string', required: true } },
    output: output(),
    async execute(args, exec) { return orchestrator.resume(args.runId, exec.signal); },
  });

  register(ctx, {
    name: 'soluna_status',
    description: 'Read one persisted Soluna run or list all runs.',
    parameters: { runId: { type: 'string' } },
    output: output(objectOrArraySchema),
    isConcurrencySafe: () => true,
    async execute(args) { return orchestrator.status(args.runId); },
  });

  register(ctx, {
    name: 'soluna_cancel',
    description: 'Cancel a persisted Soluna run and terminate its active planner, worker, or verification process tree.',
    parameters: { runId: { type: 'string', required: true } },
    output: output(),
    async execute(args) { return orchestrator.cancel(args.runId); },
  });

  register(ctx, {
    name: 'soluna_doctor',
    description: 'Diagnose the active DeepSeek Harness integration and required Codex execution backend.',
    parameters: { live: { type: 'boolean' } },
    output: output(),
    isConcurrencySafe: () => true,
    async execute(args, exec) { return doctorDsh({ live: args.live ?? false, signal: exec.signal }); },
  });
}

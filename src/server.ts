#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { doctor } from './doctor.js';
import { ImplementationPacketSchema, RunSchema } from './domain.js';
import { SolunaOrchestrator } from './orchestrator.js';
import { RunStore } from './storage.js';

export interface ServerOptions {
  orchestrator?: SolunaOrchestrator;
  version?: string;
}

const DispatchSchema = z.object({
  runId: z.string(), phase: z.enum(['plan', 'implement', 'review']), role: z.enum(['Sol', 'Luna']),
  model: z.string(), effort: z.string(), prompt: z.string(), packet: ImplementationPacketSchema.optional(),
}).strict();
const OrchestrationResultSchema = z.discriminatedUnion('action', [
  z.object({ run: RunSchema, action: z.literal('native-dispatch'), dispatch: DispatchSchema }).strict(),
  z.object({ run: RunSchema, action: z.literal('execute-local') }).strict(),
  z.object({ run: RunSchema, action: z.literal('completed') }).strict(),
  z.object({ run: RunSchema, action: z.literal('failed') }).strict(),
]);
const VerificationReportSchema = z.object({ passed: z.boolean(), startedAt: z.string(), finishedAt: z.string(), evidence: z.array(z.record(z.string(), z.unknown())) }).strict();
const VerifyResultSchema = z.object({ run: RunSchema, report: VerificationReportSchema, dispatch: DispatchSchema.optional() }).strict();
const DoctorOutputSchema = z.object({ healthy: z.boolean() }).passthrough();

function response(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  return { content: [{ type: 'text' as const, text }], structuredContent: { result: value } };
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

export function createServer(options: ServerOptions = {}): McpServer {
  const orchestrator = options.orchestrator ?? new SolunaOrchestrator({
    store: new RunStore(process.env['SOLUNA_STATE_DIR']),
  });
  const server = new McpServer({ name: 'soluna-harness', version: options.version ?? '0.1.0' });

  server.registerTool('soluna_run', {
    title: 'Start Soluna engineering run',
    description: 'Classify, profile, plan, and either return the next native cooperative dispatch or execute the full Codex fallback pipeline.',
    inputSchema: {
      task: z.string().min(1).max(100_000),
      cwd: z.string().min(1),
      mode: z.enum(['auto', 'exec', 'cooperative']).default('cooperative'),
      overrides: z.record(z.string(), z.unknown()).optional(),
    },
    outputSchema: { result: OrchestrationResultSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async (input) => {
    try {
      const request = { task: input.task, cwd: input.cwd, mode: input.mode, ...(input.overrides ? { overrides: input.overrides } : {}) };
      return response(await orchestrator.run(request));
    } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_plan', {
    title: 'Prepare Soluna plan',
    description: 'Classify and profile a task, persist its run state, and return a planning or implementation dispatch without modifying the repository.',
    inputSchema: {
      task: z.string().min(1).max(100_000),
      cwd: z.string().min(1),
      mode: z.enum(['auto', 'exec', 'cooperative']).default('cooperative'),
      overrides: z.record(z.string(), z.unknown()).optional(),
    },
    outputSchema: { result: OrchestrationResultSchema },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (input) => {
    try {
      const request = { task: input.task, cwd: input.cwd, mode: input.mode, ...(input.overrides ? { overrides: input.overrides } : {}) };
      return response(await orchestrator.prepare(request));
    } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_submit_plan', {
    title: 'Submit native Sol plan',
    description: 'Validate and persist the structured plan returned by a native Sol planner, then return a Luna dispatch.',
    inputSchema: { runId: z.string().min(1), plan: z.record(z.string(), z.unknown()) },
    outputSchema: { result: OrchestrationResultSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ runId, plan }) => {
    try { return response(await orchestrator.submitPlan(runId, plan)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_dispatch', {
    title: 'Submit native Luna worker result',
    description: 'Persist a native worker result and advance the run to the verification gate.',
    inputSchema: { runId: z.string().min(1), result: z.record(z.string(), z.unknown()) },
    outputSchema: { result: RunSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ runId, result }) => {
    try { return response(await orchestrator.submitWorker(runId, result)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_verify', {
    title: 'Run verification gate',
    description: 'Run only structured, allowlisted verification argv commands for a persisted run.',
    inputSchema: { runId: z.string().min(1) },
    outputSchema: { result: VerifyResultSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ runId }) => {
    try { return response(await orchestrator.verify(runId)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_review', {
    title: 'Submit native Sol review',
    description: 'Validate and persist a native Sol review, completing or returning the run to repair.',
    inputSchema: { runId: z.string().min(1), review: z.record(z.string(), z.unknown()) },
    outputSchema: { result: RunSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ runId, review }) => {
    try { return response(await orchestrator.submitReview(runId, review)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_resume', {
    title: 'Resume Soluna run',
    description: 'Resume a persisted non-terminal run and return the next bounded native dispatch or gate result.',
    inputSchema: { runId: z.string().min(1) },
    outputSchema: { result: OrchestrationResultSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ runId }) => {
    try { return response(await orchestrator.resume(runId)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_status', {
    title: 'Inspect Soluna run status',
    description: 'Read one run or list all persisted runs.',
    inputSchema: { runId: z.string().min(1).optional() },
    outputSchema: { result: z.union([RunSchema, z.array(RunSchema)]) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ runId }) => {
    try { return response(await orchestrator.status(runId)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_cancel', {
    title: 'Cancel Soluna run',
    description: 'Cancel a non-terminal persisted run and signal any active Codex exec child.',
    inputSchema: { runId: z.string().min(1) },
    outputSchema: { result: RunSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ runId }) => {
    try { return response(await orchestrator.cancel(runId)); } catch (error) { return failure(error); }
  });

  server.registerTool('soluna_doctor', {
    title: 'Diagnose Soluna installation',
    description: 'Run read-only local capability and configuration checks. Live model smoke tests remain opt-in.',
    inputSchema: { live: z.boolean().default(false) },
    outputSchema: { result: DoctorOutputSchema },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ live }) => {
    try { return response(await doctor({ live })); } catch (error) { return failure(error); }
  });

  return server;
}

export async function startStdioServer(options: ServerOptions = {}): Promise<void> {
  const server = createServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

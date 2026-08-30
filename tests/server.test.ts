import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { ExecutionBackend, ExecutionRequest, ExecutionResult } from '../src/backend.js';
import { builtInConfig } from '../src/config.js';
import { SolunaOrchestrator } from '../src/orchestrator.js';
import { createServer } from '../src/server.js';
import { RunStore } from '../src/storage.js';

class UnusedBackend implements ExecutionBackend {
  async execute<T>(_request: ExecutionRequest, _schema: z.ZodType<T>): Promise<ExecutionResult<T>> {
    throw new Error('backend should not run in status contract test');
  }
}

describe('MCP server', () => {
  it('publishes the orchestration tools and serves status over MCP transport', async () => {
    const state = await mkdtemp(join(tmpdir(), 'soluna-mcp-'));
    const orchestrator = new SolunaOrchestrator({ backend: new UnusedBackend(), config: structuredClone(builtInConfig), store: new RunStore(state) });
    const server = createServer({ orchestrator });
    const client = new Client({ name: 'soluna-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
        'soluna_run', 'soluna_plan', 'soluna_submit_plan', 'soluna_dispatch', 'soluna_verify',
        'soluna_review', 'soluna_resume', 'soluna_status', 'soluna_cancel', 'soluna_doctor',
      ]));
      const result = await client.callTool({ name: 'soluna_status', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ result: [] });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

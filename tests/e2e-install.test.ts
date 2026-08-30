import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { install, type CommandRunner } from '../src/install.js';

const runner: CommandRunner = async () => ({ stdout: '{}', stderr: '', code: 0 });

describe('installed runtime', () => {
  it('starts the bundled MCP server and answers a real stdio request', async () => {
    const home = await mkdtemp(join(tmpdir(), 'soluna-e2e-'));
    const statePath = join(home, 'install');
    await install({ home, codexHome: join(home, 'codex'), statePath, sourceRoot: process.cwd(), commandRunner: runner });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(statePath, 'runtime', 'soluna-mcp.mjs')],
      env: { ...process.env, SOLUNA_STATE_DIR: join(home, 'run-state') } as Record<string, string>,
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    const client = new Client({ name: 'soluna-installed-e2e', version: '1.0.0' });
    try { await client.connect(transport); } catch (error) { throw new Error(`${error instanceof Error ? error.message : String(error)}; stderr=${stderr}`); }
    try {
      const tools = await client.listTools();
      expect(tools.tools.some((tool) => tool.name === 'soluna_run')).toBe(true);
      const status = await client.callTool({ name: 'soluna_status', arguments: {} });
      expect(status.isError).not.toBe(true);
      expect(status.structuredContent).toEqual({ result: [] });
    } finally {
      await client.close();
    }
  });
});

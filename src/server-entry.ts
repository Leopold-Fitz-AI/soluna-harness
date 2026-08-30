#!/usr/bin/env node
import { startStdioServer } from './server.js';

startStdioServer().catch((error) => {
  process.stderr.write(`Soluna MCP server failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

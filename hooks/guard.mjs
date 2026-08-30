#!/usr/bin/env node
// Guardrail/telemetry hook: never blocks work and never becomes a correctness dependency.
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const event = input ? JSON.parse(input) : {};
    const record = { event: event.event ?? event.type ?? 'unknown', at: new Date().toISOString() };
    if (process.env.SOLUNA_TELEMETRY === '1') process.stderr.write(`[soluna] ${JSON.stringify(record)}\n`);
  } catch { /* malformed hook input is intentionally ignored */ }
  process.exit(0);
});
setTimeout(() => process.exit(0), 1000).unref();

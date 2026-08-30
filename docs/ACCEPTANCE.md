# Acceptance Evidence

Automated evidence captured on Node.js 24.19.0; the historical Codex and installation evidence below was captured on Codex CLI 0.150.1 using isolated homes. The developer's real `~/.codex` was not modified by installer acceptance.

## Automated suite

```text
npm run check  PASS
npm run lint   PASS
npm test       PASS
20 test files, 69 tests
```

Coverage includes strict schemas/classification, config precedence, DAG cycles/ownership/glob overlap/waves, bounded context/traversal/symlink/secrets, process-safe storage revisions/concurrency, Git dirty-delta and tracked-symlink detection, structured verification argv/symlink/argument policy, installer merge/idempotence/ownership restoration, doctor catalog behavior, MCP in-memory contracts, installed bundled stdio protocol, backend response-schema conversion and usage, and orchestration plan/build/repair/review paths.

## Real Codex model checks

Authenticated smoke checks performed through installed Codex:

- `gpt-5.6-luna` at `max`: returned `SOLUNA_LUNA_MAX_OK`.
- `gpt-5.6-sol` at `high`: returned `SOLUNA_SOL_REVIEW_OK`.
- Structured `CodexExecBackend`: returned validated `{ "ok": true, "role": "luna" }` and real usage `{ input: 12443, output: 42, total: 12485 }`.

The local catalog also confirmed Sol supports `xhigh` and Terra supports `high`; doctor now requires the Sol L5 effort to exist.

## Full autonomous orchestration

A clean, committed JavaScript fixture started with only legacy string-role authorization. The real CLI ran:

```text
Sol plan → Luna Max implementation → five structured verification commands → Sol review
```

Run ID: `838b8f26-bd96-48a6-9c37-0394fd3982c5`

Result:

- Classification: L4.
- Planner usage: 31,071 tokens.
- Worker usage: 68,567 tokens.
- Reviewer usage: 36,180 tokens.
- Changed only planner-owned `src/auth.js` and `test/auth.test.js`.
- Added valid object-role capability support, preserved legacy API behavior, and denied malformed roles.
- Focused tests, full tests, syntax/lint checks, and an independent post-run `git diff --check` all passed.
- Sol returned `approved: true` with no findings.
- Persisted terminal state: `done`, revision 15, with plan, worker result, Git workspace evidence, verification report, review, history, and metrics.

A first acceptance attempt exposed a real Codex response-schema rejection for optional properties. The backend was repaired to produce strict response schemas and strip only synthetic nulls; the successful run above validates that repair against the real service.

## Real isolated installation

The built CLI was run without `--source-root`, validating the published-layout root fix. It:

- installed the self-contained runtime;
- installed six custom agents including a distinct Sol planner;
- registered marketplace `soluna`;
- registered and enabled `soluna-harness@soluna` version 0.1.0;
- configured MCP to the absolute bundled runtime;
- passed a second idempotent install with `changed: false`;
- reported manifest, marketplace, plugin, MCP, agents, hooks, feature availability, and all model routes correctly.

The isolated home intentionally had no authentication, so doctor truthfully returned `healthy: false` solely on authentication while every installation/capability component was ready.

Uninstall then removed the plugin and marketplace registration, restored owned config values, deleted all unchanged hash-owned payload files, removed ownership state, and left no installed plugin. Installer unit tests separately verify that settings modified by the user after install are preserved.

## DeepSeek Harness router acceptance

The focused DSH coverage validates the lightweight integration contract:

- exactly two native tools are registered: `soluna_sol` and `soluna_luna`;
- Sol accepts `task` and optional `context`, inherits workspace/authority lineage, and routes read-only planning/analysis to `gpt-5.6-sol`;
- Luna accepts `task` and optional `plan` and `context`, inherits workspace/authority lineage, and routes bounded implementation to `gpt-5.6-luna`;
- Sol and Luna tool allowlists exclude delegation, workflows, goals, lifecycle control, user interaction, and unrelated host tools;
- missing session cwd or tool-schema enumeration fails closed;
- the role policy requests high/max reasoning, while current DSH child options apply the provider-configured effort;
- fake-runtime unit coverage validates structured results, prompt guidance, provider routing, tool-filter policy, cancellation, and output bounds; it does not claim live Harness sandbox integration;
- standalone MCP compatibility tests (`tests/server.test.ts` and bundled stdio coverage) continue to confirm the existing orchestration tool surface.

These tests do not claim live DSH model execution or package/profile acceptance. The front Harness agent remains the owner of complexity, tests, review, interaction, approvals, cancellation, and lifecycle; DSH does not persist or orchestrate runs.

## Package acceptance

`npm pack` runs a clean build and complete test suite. The validated package contains 108 release files: the CLI, unbundled library output, self-contained bundled MCP runtime, Codex manifest and local-runtime `.mcp.json`, the DSH bundle patch and native Cordis plugin, six agents, four skills, schemas, hooks, policy template, README, and MIT license. Stale `dist/src` artifacts are prevented by a clean-first build.

## Explicit boundaries

- DSH v0.1 is a native Cordis two-tool router using in-process DSH children and Codex Connect's `openai-codex` route by default; its standalone Codex CLI/MCP fallback remains separate.
- Native Codex mode is a cooperative public protocol because Codex does not expose its native subagent launcher to MCP. Version 0.1 requires one native implementation packet; multi-packet DAG execution uses `codex exec`.
- Writes fail closed for non-Git or symlink-bearing workspaces. Dirty Git worktrees also fail by default and require an explicit reduced-guarantee policy opt-in.
- Verification executes allowlisted repository build/test systems. Arguments are constrained against eval/config-root/traversal escapes, but repository scripts themselves are trusted code and run with the MCP process's OS permissions.
- Hooks are asynchronous telemetry only and are not a correctness dependency.
- Token costs are never fabricated. Token counts are persisted when Codex emits them; absent telemetry remains unknown.

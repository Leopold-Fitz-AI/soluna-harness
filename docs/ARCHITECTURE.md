# Soluna Harness Architecture

## Planes

Soluna has two deliberately separate host integrations:

1. **DSH model-routing plane** — one profile bundle contributes a scoped prompt and exactly two native tools, `soluna_sol` and `soluna_luna`. They route read-only planning/analysis and bounded implementation under caller permissions to native in-process DSH children.
2. **Standalone Codex CLI/MCP control plane** — versioned MCP tools around one application service; stdout is reserved for MCP protocol messages.
3. **Standalone orchestration plane** — classification, profiling, planning, packet validation, scheduling, execution, verification, review, repair, and escalation.
4. **Standalone persistence plane** — per-run atomic snapshots, process-safe lock files, optimistic revisions, and append-only evidence.

The DSH plane is lightweight: it does not own the standalone classifier, scheduler, verification, review, Terra retries, persistence, or run lifecycle. The front Harness agent chooses complexity, supplies context, runs tests, reviews output, handles interaction and approvals, and controls cancellation and lifecycle.

## Standalone orchestration state machine

The following state machine belongs to the persisted Codex CLI/MCP orchestrator, not to the DSH router.

```text
received → classified → recon → planned → ready → implementing
                                                      ↓
                                                  verifying
                                                      ↓
                                                  reviewing → done
                                                      ↓
                         ready ← escalating ← repairing

Any active state → cancelled | failed
```

Transitions are validated. A run is complete only after verification and any required review pass.

## Standalone routing

The classifier is deterministic and explains its L0–L5 decision. L0 remains local. L1/L2 use a single bounded Luna packet without spending a Sol planning/review call by default. L3+ use Sol planning and review. L5 raises Sol effort to `xhigh`. Model IDs and thresholds are policy values.

## Packets and DAG

An Implementation Packet contains objective, owned files, interfaces, invariants, non-goals, dependencies, structured verification argv, and acceptance criteria. DAG validation rejects duplicate/missing/self dependencies, cycles, and concurrently runnable ownership overlap. Empty ownership is rejected; a deliberate whole-repository packet must explicitly own `**`.

Scheduler ordering is deterministic: critical-path length, priority, risk, then task ID. Independent ownership waves may execute concurrently up to `maxWorkers`.

## Context isolation

Workers receive compiled packets and explicit file references, never the parent conversation. The compiler:

- uses estimated tokens (`ceil(characters/4)`) and labels them as estimates;
- defaults to 64K soft and 128K hard limits;
- sorts inputs deterministically and records SHA-256 evidence;
- rejects absolute/traversal/symlink paths and secret/binary/oversized files;
- never recursively dumps a repository.

## Execution

`CodexExecBackend` uses `spawn` with an argv array and no shell. It supplies model, effort, sandbox, cwd, final-output schema, last-message path, JSONL telemetry, timeout, output cap, sanitized environment, and cancellation. Final JSON is validated again locally. Token usage is recorded only when emitted by Codex.

The native cooperative backend is a protocol: the front skill receives an exact dispatch and returns structured output through MCP. This avoids coupling MCP to private Codex launcher APIs while preserving the native path.

DeepSeek Harness loads `dsh/cordis.patch.yml` as a profile bundle. Its package-resolved plugin registers exactly two native DSH tools—`soluna_sol` and `soluna_luna`—and one order-145 system-prompt section. Registration is Cordis-fiber scoped and publishes no process-global service. Sol accepts `task` and optional `context`; Luna accepts `task` and optional `plan` and `context`. Both derive the working directory from the calling Agent's session rather than accepting a parallel workspace parameter.

`DshSubagentBackend` binds each tool call's parent Agent with `AsyncLocalStorage`, then starts a one-shot fresh-context child through the fixed `spawn` provider in `ctx.subagents`. Missing session cwd or tool-schema enumeration fails closed. Sol selects `gpt-5.6-sol` with only repository read tools; Luna selects `gpt-5.6-luna` with only repository read/edit tools. Neither child can delegate, manage goals or lifecycle, run workflows, or interact with the user. Role policy requests high/max reasoning, but current DSH `AgentOptions` exposes provider/model rather than a per-child effort field, so the provider-configured effort is applied. The child selects the configured DSH provider (`openai-codex` / Codex Connect by default). Children inherit workspace and authority lineage—not front-conversation context—and cannot elevate the parent Harness permission ceiling. DSH's structured result is projected into the supported JSON-Schema subset, byte-bounded, and validated again with the original Zod schema; child runs are disposed after settlement.

The front Harness agent remains responsible for complexity selection, explicit context transfer, tests, review, interaction, approvals, delegation, goals, cancellation, and lifecycle. DSH tool-call cancellation is linked to its child run, but DSH does not run standalone verification or persistence. Standalone CLI/MCP construction still defaults to `CodexExecBackend`, preserving the external Codex CLI fallback and its full persisted orchestration surface.

## Standalone verification and workspace evidence

The following guarantees belong to standalone Codex CLI/MCP orchestration. Verification commands are structured argv. The runner enforces repository-contained cwd, an executable allowlist, per-command timeout, bounded output, and no shell. Required gate failures prevent review/completion.

Before execution Soluna snapshots Git HEAD and content hashes for all tracked, dirty, untracked, and nonvolatile ignored paths. It compares the final workspace to the original baseline, so a worker cannot hide a new edit or an additional edit to a pre-dirty file merely by omitting it from `changedFiles`. Out-of-scope deltas force repair/failure.

## Standalone persistence

Default state for the Codex CLI/MCP orchestrator is `${XDG_STATE_HOME:-~/.local/state}/soluna`. Every run owns:

```text
runs/<run-id>/
  run.json
  workers.jsonl
  workspace.jsonl
  verification.jsonl
  reviews.jsonl
```

Atomic rename protects snapshots. A per-run exclusive lock serializes standalone CLI/MCP writers, stale-lock takeover fails closed rather than racing a newer owner, and expected revisions reject lost updates.

## Installation

The Codex installer builds/copies a self-contained MCP bundle into a stable user data directory, writes a local marketplace layout, calls the official Codex plugin commands, merges supported settings, and stores prior/installed snapshots. Uninstall changes a setting only when its current value still equals the installed Soluna value.

The DSH installer delegates package ownership and profile reconciliation to the official `dsh plugin --profile … add/remove` interface. The npm manifest declares `dsh.bundle.patch`; activation is verified from the selected profile manifest, and no shipped agent preset is edited.

Plugin-contributed hooks are not required. Codex 0.150.1 reports `plugin_hooks` removed, so machine config owns hook registration; failures cannot bypass orchestration gates.

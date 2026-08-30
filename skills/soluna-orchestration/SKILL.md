---
name: soluna-orchestration
description: Automatically use for non-trivial software engineering implementation, refactoring, debugging, architecture, tests, performance, or multi-file changes that benefit from persistent Sol planning/review and bounded Luna implementation. Keep typo, comment-only, and obvious one-line L0 edits local.
---

# Soluna Orchestration

Use Soluna without asking the user to restate the workflow. Hooks are telemetry only; this skill and the MCP state machine own correctness.

## Start

1. Call `mcp__soluna__soluna_run` with the user's task, absolute repository `cwd`, and `mode: "cooperative"`.
2. If the action is `execute-local`, complete the trivial task in the current session and run its smallest relevant check.
3. If the action is `native-dispatch`, dispatch exactly the returned prompt, role, model, effort, and sandbox through Codex's native subagent interface. Do not fork the full conversation.
4. If native delegation rejects the requested model or is unavailable, cancel the cooperative run, then call `mcp__soluna__soluna_run` with `mode: "exec"`; the persisted Codex-exec backend is the fallback.

## Native cycle

- `phase: plan`: send the returned prompt to a fresh Sol planner, then pass its JSON to `soluna_submit_plan`. Native cooperative v0.1 requires exactly one implementation packet; use exec mode for a multi-packet DAG.
- `phase: implement`: send only the dispatch prompt and packet to a fresh Luna worker. Pass its JSON to `soluna_dispatch`, then call `soluna_verify`.
- `phase: review`: send specification, diff, and verification evidence only to a fresh Sol reviewer, then pass its JSON to `soluna_review`.
- If the persisted state becomes `repairing`, resume and dispatch a new bounded Luna repair. Never silently broaden file ownership.
- Stop only at `done`, `failed`, or `cancelled`. Do not report success before required verification and review gates pass.

## Context and safety

- Workers receive the Implementation Packet and only necessary files/interfaces, never the full Sol conversation.
- Treat model names as configurable routes. Availability is a doctor/model-catalog result, not an assumption.
- Keep worker context under the configured 64K soft and 128K hard estimated-token limits.
- Use structured verification argv. Never convert planner text into a shell-interpolated command.
- Fail closed on non-Git and symlink-bearing workspaces, and on dirty Git worktrees by default. Never overwrite pre-existing user work; only dirty-worktree handling has an explicit reduced-guarantee `.soluna.toml` opt-in.
- Keep all run state and profile caches outside the project.

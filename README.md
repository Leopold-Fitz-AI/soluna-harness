# Soluna Harness

<div align="center">

**Turn one coding request into an auditable engineering run**

**Sol plans. Luna builds. Terra escalates. Your tests decide.**

[![CI](https://github.com/Leopold-Fitz-AI/soluna-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/Leopold-Fitz-AI/soluna-harness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-7c3aed.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](package.json)
[![Tests: 68 passing](https://img.shields.io/badge/tests-68%20passing-22c55e.svg)](docs/ACCEPTANCE.md)
[![Codex + DSH](https://img.shields.io/badge/hosts-Codex%20%2B%20DeepSeek%20Harness-111827.svg)](#two-native-integration-surfaces)

A policy-driven engineering toolkit with two integration surfaces: a persisted orchestrator for **OpenAI Codex CLI/MCP**, and a lightweight two-tool router for **DeepSeek Harness**.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Configuration](#configuration) · [Architecture](docs/ARCHITECTURE.md) · [Acceptance evidence](docs/ACCEPTANCE.md)

</div>

> [!IMPORTANT]
> Soluna Harness is an early `0.1.0` release. The implementation is tested and usable from source; the npm package is prepared but not yet published.

## Why Soluna?

Coding agents are good at changing files. Shipping reliable software needs more: scoped plans, explicit ownership, deterministic verification, independent review, bounded retries, cancellation, and evidence you can inspect later.

Soluna turns that engineering discipline into a reusable orchestration layer for the standalone Codex CLI/MCP host. The DSH integration is intentionally narrower: a two-tool model router described below.

| Role | Responsibility | Default route |
| --- | --- | --- |
| **Sol** | Architecture planning and independent final review | `gpt-5.6-sol`, high / xhigh |
| **Luna** | Repository exploration, implementation, testing, and repair | `gpt-5.6-luna`, max |
| **Terra** | Escalation after Luna exhausts its retry budget | `gpt-5.6-terra`, high |

### What you get

- **Automatic L0–L5 routing** — trivial edits stay lightweight; risky work earns a real plan and review.
- **Validated implementation packets** — file ownership, invariants, dependencies, acceptance criteria, and structured verification commands.
- **DAG-aware scheduling** — independent packets can run concurrently; overlapping ownership is rejected.
- **Verification as a gate** — allowlisted argv execution, bounded output, timeouts, cancellation, and no shell interpolation.
- **Workspace accountability** — Git HEAD and content hashes detect unreported or out-of-scope edits.
- **Durable runs** — atomic state snapshots plus append-only worker, workspace, verification, and review evidence.
- **Fail-closed safety** — strict schemas, bounded context, secret redaction, symlink/traversal rejection, and ownership-safe uninstall.
- **Zero project configuration by default** — add `.soluna.toml` only when you want policy overrides.

## Quick start

### Requirements

- Node.js `>=20`
- For Codex CLI/MCP use: an authenticated [Codex CLI](https://github.com/openai/codex) installation (`0.150.1` is the validated baseline)
- For native DSH use: DeepSeek Harness `0.1.x` (`0.1.0-rc.7` validated), an in-process `spawn` subagent provider, and an authenticated model provider such as Codex Connect's `openai-codex` route
- Standalone Codex orchestration needs configured Sol/Luna/Terra routes; the DSH router needs only its configured Sol and Luna model IDs

### Install from source

```bash
git clone https://github.com/Leopold-Fitz-AI/soluna-harness.git
cd soluna-harness
npm ci
npm test
npm link
```

Install into Codex:

```bash
node dist/cli-entry.js install --platform codex
node dist/cli-entry.js doctor --platform codex
```

Install into the DeepSeek Harness `web` profile:

```bash
node dist/cli-entry.js install \
  --platform dsh \
  --dsh-profile web \
  --package-spec "$PWD"
# Restart the profile, then confirm soluna_sol and soluna_luna appear.
```

Or install both at once:

```bash
node dist/cli-entry.js install \
  --platform all \
  --dsh-profile web \
  --package-spec "$PWD"
node dist/cli-entry.js doctor --platform codex
# Restart DSH, then confirm soluna_sol and soluna_luna appear.
```

`npm link` exposes the local `soluna` executable; remove it later with `npm unlink -g @soluna-harness/install`. The Codex installer creates a timestamped config backup and records every owned setting/file. The DSH installer delegates package reconciliation to `dsh plugin` and preserves independently managed or user-modified dependencies during uninstall.

## Use it in Codex

Start a **new Codex session** inside a trusted Git repository:

```bash
cd your-project
codex
```

Then ask normally:

```text
Implement role-based access control for the API, add regression tests,
and verify backward compatibility.
```

The implicit `soluna-orchestration` skill routes non-trivial work automatically. You can also be explicit:

```text
Use Soluna orchestration. Have Sol produce the plan, let Luna implement and
repair it, run every required verification gate, then have Sol review the result.
```

Useful operational commands:

```bash
soluna doctor                    # validate installation and model routes
soluna status                    # list persisted runs
soluna status <RUN_ID>           # inspect one run
soluna resume <RUN_ID>           # continue a cooperative run
soluna cancel <RUN_ID>           # cancel active work
```

## Use it in DeepSeek Harness

After installing the bundle, restart the selected DSH profile. The profile adds only two native router tools:

```text
soluna_sol   # read-only planning or analysis
soluna_luna  # implementation under caller permissions
```

Keep simple tasks with the front Harness agent. For difficult work, ask `soluna_sol` for a plan, then pass that result as `plan` to `soluna_luna`. Both tools accept a required `task`; Sol also accepts optional `context`, while Luna accepts optional `plan` and `context`. Children inherit workspace and authority lineage, not the front conversation; pass all needed context explicitly.

Sol routes to `gpt-5.6-sol` with read-only repository tools. Luna routes to `gpt-5.6-luna` with only repository read/edit tools and remains bounded by the caller's existing Harness permission policy. The role policy requests high/max reasoning, but current DSH child options apply the provider-configured effort. Native execution uses DSH's in-process child-agent path and Codex Connect's `openai-codex` provider by default. The front Harness agent remains responsible for complexity selection, context, tests, review, user interaction, sandbox and approval decisions, delegation, goals, cancellation, and lifecycle. Override the model-provider route with `SOLUNA_DSH_MODEL_PROVIDER` when needed; the child provider remains fixed to fresh-context `spawn`. The out-of-process `soluna doctor --platform dsh` command cannot observe live Cordis providers; validate the router by confirming both tools after restart and making a small `soluna_sol` call.

## How it works

The flow below describes the persisted standalone Codex CLI/MCP orchestrator, not the DSH router:

```mermaid
flowchart LR
  A[Request] --> B{Classify L0-L5}
  B --> C[Bounded repository profile]
  C --> D[Sol plan for L3+]
  D --> E[Validate packet DAG]
  E --> F[Luna Max implementation]
  F --> G{Verification gates}
  G -- fail --> H[Repair loop]
  H --> F
  H -- retry budget exhausted --> I[Terra escalation]
  I --> F
  G -- pass --> J[Sol review for L3+]
  J -- changes requested --> H
  J -- approved --> K[Done + persisted evidence]
```

Every run follows a validated state machine:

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

Run data lives under:

```text
${XDG_STATE_HOME:-~/.local/state}/soluna/runs/<run-id>/
```

Each run contains an atomic `run.json` and append-only evidence logs for workers, workspace changes, verification, and reviews.

## Two native integration surfaces

### Codex Plugin

- implicit Skills for orchestration, debugging, review, and doctor flows;
- MCP server exposing versioned orchestration tools;
- six user-level agent roles;
- optional, non-blocking telemetry hooks;
- cooperative native dispatch plus autonomous `codex exec` fallback.

### DeepSeek Harness Cordis bundle

- profile-scoped package bundle;
- exactly two native tools: `soluna_sol` (read-only planning/analysis) and `soluna_luna` (implementation under caller permissions);
- native in-process child agents routed through DSH's active provider (`openai-codex` / Codex Connect by default);
- one scoped prompt section that recommends simple-versus-difficult routing;
- host agent-loop, tool, sandbox, approval, OAuth, and cancellation reuse;
- no sandbox, approval, credential, or shipped-preset modifications.

The surfaces have different scopes. Standalone Codex CLI/MCP owns the classifier, packet scheduler, verification, review, retries, Terra escalation, and persisted state. DSH supplies only the lightweight Sol/Luna routing plane; the front Harness agent owns complexity, context, tests, review, interaction, approvals, cancellation, and lifecycle.

## Configuration

Projects need no Soluna files. To override policy, add `.soluna.toml`:

```toml
version = 1

[quality]
requireTests = true
requireReview = true
forbidNewUnsafe = true

[routing]
maxWorkers = 4
plannerFromLevel = "L3"
reviewFromLevel = "L3"

[context]
softTokens = 64000
hardTokens = 128000

[roleModels]
Sol = "gpt-5.6-sol"
Luna = "gpt-5.6-luna"
Terra = "gpt-5.6-terra"
```

The model IDs above match the validated deployment but are not assumed to exist for every Codex account. Override `roleModels` with routes available in your model catalog, then run `soluna doctor` before starting work.

Precedence is:

```text
built-in defaults → machine config → user config → project .soluna.toml → task overrides
```

## CLI reference

```text
soluna install [--platform codex|dsh|all] [--dsh-profile web] [--package-spec SPEC]
soluna uninstall [--platform codex|dsh|all] [--dsh-profile web]
soluna doctor [--platform codex|dsh|all] [--json] [--live]
soluna status [RUN_ID]
soluna run "TASK" [--cwd PATH]
soluna resume RUN_ID
soluna cancel RUN_ID
soluna serve
```

`doctor --live` performs paid, opt-in model smoke tests. Ordinary doctor checks are non-generative.

## Security model

Soluna is designed to make orchestration evidence explicit, not to turn untrusted repositories into trusted code.

- Model output crosses strict Zod / JSON Schema boundaries.
- Context compilation rejects traversal, symlinks, secret-like paths, binaries, and hard-limit overflow.
- Child processes use argv arrays; verification has an executable allowlist and repository-contained cwd.
- Secrets are redacted before model/backend output is persisted or returned through status tools.
- Dirty worktrees, non-Git roots, nested Git cwd, and workspace symlinks fail closed by default.
- Installer ownership records prevent uninstall from deleting user-modified configuration or DSH packages.

Repository test/build scripts remain trusted code and execute with the host process's OS permissions. Read the complete [security policy](SECURITY.md) before using Soluna on sensitive code.

## Verified acceptance

The automated gates for this source tree currently pass. Additional live and installation bullets below are historical evidence from the validated release run and are not a claim of a new live-model or packed-plugin rerun.

- **20 test files / 68 tests** passing;
- real Sol, Luna Max, and structured backend smoke checks;
- a full autonomous `Sol → Luna → verification → Sol review` run;
- isolated Codex install, idempotence, doctor, MCP stdio, and uninstall checks;
- focused DSH router registration and contract tests;
- standalone MCP compatibility coverage preserving the existing orchestration tools;
- final security and product audits with no open P0/P1 findings.

See [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) for the exact evidence and explicit boundaries.

## Development

```bash
npm ci
npm run check
npm run lint
npm test
npm pack --dry-run
```

Core implementation:

```text
src/orchestrator.ts   classification, state machine, repair, review, escalation
src/scheduler.ts      packet DAG validation and scheduling
src/context.ts        bounded context compilation and secret redaction
src/workspace.ts      Git workspace evidence
src/verification.ts   structured verification runner
src/storage.ts        atomic persistent state and locking
src/server.ts         MCP tool surface
src/dsh-backend.ts    native DSH subagent execution backend
dsh/plugin.js         native DeepSeek Harness Cordis tools
```

## Roadmap

- Publish `@soluna-harness/install` to npm.
- Expand DSH-native backend compatibility beyond the validated Codex Connect/spawn route.
- Expand cooperative native execution to multi-packet DAGs.
- Add richer run visualization and cost reporting.
- Validate additional operating systems and host versions in CI.

## Contributing

Issues, design discussions, tests, and pull requests are welcome. Start with [`CONTRIBUTING.md`](CONTRIBUTING.md), and please include verification evidence for behavioral changes.

For security vulnerabilities, use GitHub's private vulnerability reporting instead of a public issue.

## License

[MIT](LICENSE) © 2026 Soluna Harness Contributors

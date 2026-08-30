# Soluna for DeepSeek Harness

This directory is the native DeepSeek Harness bundle exported by Soluna Harness.

## Install from this checkout

Build the package, then add the repository directory to a profile:

```bash
npm ci
npm run build
dsh plugin --profile web add "$PWD"
```

Or use Soluna's ownership-aware installer:

```bash
npm link
soluna install --platform dsh --dsh-profile web --package-spec "$PWD"
# Restart the profile, then confirm soluna_sol and soluna_luna appear.
```

After `@soluna-harness/install` is published to npm, the native DSH command will also be:

```bash
dsh plugin --profile web add @soluna-harness/install
```

The package's `dsh.bundle.patch` inserts one host-plane Cordis plugin. It contributes exactly two tools: `soluna_sol` and `soluna_luna`. It publishes no service, does not modify shipped presets, and does not alter the host sandbox or approval policy.

## The two-tool router

The DSH integration is deliberately lightweight. Keep simple tasks with the front Harness agent. For difficult work, the front agent may call:

- `soluna_sol` with required `task` and optional `context`, for read-only planning or analysis;
- `soluna_luna` with required `task` and optional `plan` and `context`, for implementation under the caller's existing permissions.

Both children inherit workspace and authority lineage, not the front conversation; callers do not supply a parallel `cwd` and must pass needed context explicitly. Sol routes to `gpt-5.6-sol` with repository read tools. Luna routes to `gpt-5.6-luna` with repository read/edit tools and cannot delegate, manage goals/lifecycle, or interact with the user. The role policy requests high/max reasoning respectively, but current DSH child options apply the provider-configured effort. The front agent decides complexity, supplies context, runs tests, reviews results, interacts with the user, and owns approvals, cancellation, delegation, goals, and lifecycle. DSH does not persist Soluna runs or provide the standalone orchestration state machine.

When using both tools, request a Sol plan first and pass its textual result as `plan` to Luna. Both tools return a structured textual `result`.

## Native model execution

The plugin uses DSH's in-process `subagents` service; those children follow the active DSH model provider, OAuth lifecycle, agent loop, tools, sandbox, approvals, and cancellation. The default model route is Codex Connect's `openai-codex`; the child provider is fixed to fresh-context `spawn`:

```text
model provider:    openai-codex   (Codex Connect)
subagent provider: spawn
```

Optional model-provider override:

```bash
export SOLUNA_DSH_MODEL_PROVIDER=openai-codex
```

Install and authenticate `dsh-codex-connect` (or configure another provider route) in the same DSH profile before using the router. Confirm the two tools after restart and make a small `soluna_sol` call to validate the live route. The out-of-process `soluna doctor --platform dsh` command cannot observe Cordis providers and is not a router health check. The external `codex` executable and persisted run state belong to the standalone Codex CLI/MCP integration; the DSH router does not require or own them.

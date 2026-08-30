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
soluna doctor --platform dsh --dsh-profile web
```

After `@soluna-harness/install` is published to npm, the native DSH command will also be:

```bash
dsh plugin --profile web add @soluna-harness/install
```

The package's `dsh.bundle.patch` inserts one host-plane Cordis plugin. It registers the ten `soluna_*` tools and a scoped orchestration prompt section for every session in that profile. It publishes no service, does not modify shipped presets, and does not alter the host sandbox or approval policy.

## Native model execution

The plugin injects DSH's `subagents` and `llm` services. Sol, Luna, and Terra execute as in-process Harness child agents, so their requests follow the active DSH provider, OAuth lifecycle, agent loop, tools, sandbox, approvals, and cancellation. Defaults:

```text
model provider:    openai-codex   (Codex Connect)
subagent provider: spawn
```

Optional environment overrides:

```bash
export SOLUNA_DSH_MODEL_PROVIDER=openai-codex
export SOLUNA_DSH_SUBAGENT_PROVIDER=spawn
```

Install and authenticate `dsh-codex-connect` (or configure another provider route) in the same DSH profile before running a live doctor check. The external `codex` executable remains the standalone CLI/MCP fallback, but the native DSH plugin path does not require it. Persistent run state remains under `${XDG_STATE_HOME:-~/.local/state}/soluna`.

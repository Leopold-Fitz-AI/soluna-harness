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

Soluna's v0.1 DSH mode uses the existing Codex execution backend for Sol/Luna/Terra model calls, so `codex` must be installed and authenticated. Persistent run state remains under `${XDG_STATE_HOME:-~/.local/state}/soluna`.

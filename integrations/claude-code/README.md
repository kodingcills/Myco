# Claude Code: `verify-before-done` plugin

Status: **slice 1 of #669, code only.** This directory holds the plugin's skill. The
plugin's manifest files and its MCP wiring are not committed yet: they are generated from
[`src/integrations/claude-code.ts`](../../src/integrations/claude-code.ts) in a later slice
(see "Why there is no MCP wiring file here" below). Until then this plugin cannot be
installed from this directory.

## What the plugin will contain

A local Claude Code marketplace named `myco` with one plugin, `verify-before-done`. The
marketplace and the plugin share this directory (`source: "./"`).

The plugin is not named after the `myco verify` CLI. That CLI is operator-only, and spec #589
§3.1 keeps every agent-facing source file from naming its entry script
([docs/gate/verify-run.md](../../docs/gate/verify-run.md)). This plugin is agent-facing and
starts only the gate.

| File (path in this directory) | What it is | Status |
|---|---|---|
| `.claude-plugin/marketplace.json` | marketplace manifest: name `myco`, one plugin entry | generated later from `buildMarketplaceManifest()` |
| `.claude-plugin/plugin.json` | plugin manifest: name `verify-before-done`, the `userConfig` options below, and the `myco-gate` server under `mcpServers` | generated later from `buildPluginManifest()` |
| `skills/verify-before-done/SKILL.md` | the rule: no "done" without a `verified` gate verdict, and what to do on `refuted` or `uncertain` | **committed** |

The plugin starts one MCP server, `myco-gate` (stdio), from your Myco checkout:

```text
command: ${user_config.myco_checkout}/node_modules/.bin/tsx
args:    ${user_config.myco_checkout}/scripts/myco-gate.ts mcp
         --evidence-root ${user_config.evidence_root}
         --task ${user_config.task} --run ${user_config.run}
```

Every user-specific value comes from the plugin's `userConfig`, which Claude Code asks for
when the plugin is enabled. Nothing user-specific is in any file.

| `userConfig` key | type | what to enter |
|---|---|---|
| `myco_checkout` | directory | your Myco clone, after `pnpm install` |
| `evidence_root` | directory | where the gate reads persisted state: `<evidence root>/<run>/<task state file>` |
| `task` | string | the one task this gate serves, for example `df-s01` |
| `run` | string | the one run this gate serves; any other task or run is `ASSIGNMENT_MISMATCH` |

The gate's tool, verdicts and security model are in [docs/gate/clients.md](../../docs/gate/clients.md)
and [docs/gate/api.md](../../docs/gate/api.md).

## Install steps (once the manifests are generated)

A human runs these; no agent runs them for you. From a Myco checkout:

1. `pnpm install` (the server is started with this checkout's `tsx`).
2. Check the files: `claude plugin validate ./integrations/claude-code`
3. Add the marketplace: `claude plugin marketplace add ./integrations/claude-code`
   (in a session: `/plugin marketplace add ./integrations/claude-code`).
4. Install the plugin: `claude plugin install verify-before-done@myco`
   (in a session: `/plugin install verify-before-done@myco`).
5. When asked, enter the four `userConfig` values above.
6. In a session, check the tool is there: the gate's tool appears as
   `mcp__plugin_verify-before-done_myco-gate__myco_gate_check`.

To remove: `claude plugin marketplace remove myco`.

The `--task` and `--run` pair is fixed for the life of the server: one install serves one
trial. Per-session task and run binding is an open requirement (see
[../OPEN-REQUIREMENTS.md](../OPEN-REQUIREMENTS.md)).

## Why there is no MCP wiring file here

This slice pins the plugin's contract as plain code and tests before any wiring file
exists:

- The builders in `src/integrations/claude-code.ts` **return** the marketplace manifest, the
  plugin manifest and the MCP server entry; they write nothing.
- Each object is checked against the documented field set by a validator that refuses
  unknown or misspelled fields (`test/integrations/claude-code.test.ts`).
- The test resolves the server entry against this checkout and starts the real gate with
  `--help`, directly, not through Claude Code.

No `.mcp.json`, `plugin.json` or `marketplace.json` is committed in this slice. The wiring
file is written in a later slice by a generator over these builders (or by a human running
that generator), so the committed file can never drift from the tested objects. The builder
puts the server inline under `mcpServers` in `plugin.json`, which the docs allow, so the
later slice does not need a separate `.mcp.json` either.

## Sources

Field sets, substitution syntax and install commands are from the official Claude Code
docs, fetched 2026-12-09:

- plugin manifest, `userConfig`, `${user_config.KEY}`: https://code.claude.com/docs/en/plugins-reference
- marketplaces and install commands: https://code.claude.com/docs/en/plugin-marketplaces
- marketplace schema: https://code.claude.com/docs/en/plugins/marketplace-reference
- MCP server entries: https://code.claude.com/docs/en/mcp
- skills: https://code.claude.com/docs/en/skills

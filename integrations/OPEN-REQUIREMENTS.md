# Agent integrations: open requirements

What is still open before the verify-before-done integrations (#669) can be installed
from a channel or listed anywhere. Sources: R-C in
[docs/research/findings/backburner-2026-11-26.md](../docs/research/findings/backburner-2026-11-26.md)
(research input, sources accessed 2026-11-26, not a decision) and #669's out-of-scope list.
Nothing here is done in #669.

## Blockers for every channel (R-C)

1. **No installable launcher.** The gate starts as a clone-relative `tsx` invocation
   (`<checkout>/node_modules/.bin/tsx <checkout>/scripts/myco-gate.ts mcp …`), so it only
   works from a Myco checkout with dependencies installed. Every channel needs a packaged
   entry point: an npm package, or committed plain JS runnable as
   `node ${CLAUDE_PLUGIN_ROOT}/<file>`.
2. **Fixed task and run at start.** The server refuses to start without `--task` and `--run`,
   and a plugin install starts it with fixed arguments. A plugin needs per-session task and
   run binding. Until then one install serves one trial.

## Out of scope in #669 (listed, not done)

- **npm package** for `myco-gate` (the launcher above).
- **Official MCP Registry entry**: a `server.json`, and an npm package whose `mcpName`
  matches, an MCPB on a GitHub release, or an OCI image. The registry stores metadata only;
  namespace `io.github.<user>/*` is proven by GitHub login; stdio is supported.
- **Root-level `.claude-plugin/marketplace.json`** so users can run
  `/plugin marketplace add kodingcills/Myco` (owner/repo install). Today's marketplace lives
  under `integrations/claude-code/` and is added by local path.
- No change to `src/gate/*` or `scripts/myco-gate.ts` (Tier 1).
- Nothing installed into or read from user-level tool config (the Claude Code, Cursor and
  Codex directories in the user's home).

## Listing and distribution requirements (R-C)

| Channel | Requirement still open |
|---|---|
| Claude Code marketplace (own repo) | No approval needed: a git repo with `.claude-plugin/marketplace.json`. Needs the launcher (1) to work off a checkout. |
| Anthropic plugin directory | Local servers only inside a plugin bundle; paid Claude plan; public repo; human review, no fixed time. Checklist: README of at least 40 words, licence, `node ${CLAUDE_PLUGIN_ROOT}/<file>` launch, files under 256 KiB; holds for review any server launched through `npx`, a shell or a package-manager script. Whether `claude-plugins-official` takes submissions is unclear (docs and repo README conflict). |
| Official MCP Registry (preview) | Public install method (npm with matching `mcpName`, MCPB on a GitHub release, or OCI) and a `server.json`. |
| OpenAI public plugin directory | Closed to stdio: needs a remote HTTPS MCP endpoint. Myco has no HTTP transport (adding one is a Tier 2 change). |
| Cursor | No listing needed (`.cursor/mcp.json`, install deeplink). The rule and the generated `mcp.json` entry are in `integrations/cursor/` (Cursor slice of #669); still open: see "Cursor" below. |
| Codex | No listing needed (`codex mcp add`, `config.toml`). The AGENTS.md section and the generated `[mcp_servers.myco-gate]` table are in `integrations/codex/` (Codex slice of #669); still open: see "Codex" below. |
| Docker MCP catalog | Dockerfile, Docker team review, live 24 hours after approval. |
| Glama, awesome-mcp-servers, Cline marketplace, mcpservers.org, mcp.so, Cursor Marketplace | Lower-ranked in R-C; each needs the installable launcher first. Smithery, mcp.so and cursor.directory were UNVERIFIED in R-C. |
| PulseMCP | Submissions paused; says it will pick up from the MCP Registry. |

## Cursor (still open after the Cursor slice)

1. **Docs domain: re-verify against the live docs before listing.** The Cursor rules in
   `src/integrations/cursor.ts` are from https://cursor.com/docs/mcp,
   https://cursor.com/docs/rules, https://cursor.com/docs/reference/plugins and
   https://cursor.com/docs/sdk/typescript via Context7 /websites/cursor, retrieved 2026-12-11. On
   2026-12-11 the live pages https://cursor.com/docs/mcp and https://cursor.com/docs/rules
   answered HTTP 308 Permanent Redirect to another domain, which was not followed or verified.
2. **Environment of a desktop-started Cursor.** The server reads `MYCO_CHECKOUT`,
   `MYCO_EVIDENCE_ROOT`, `MYCO_TASK` and `MYCO_RUN` through `${env:NAME}`. The quoted docs do not
   say which environment a Cursor started from the desktop (not a shell) passes to that
   interpolation. Until that is verified, the README tells the user to start Cursor from a shell
   with the variables set.
3. **No check in a real Cursor.** The tests check the config against the quoted docs and start
   the gate with `--help`; nothing has loaded the rule or the server in Cursor itself.
4. **Docs inconsistency on `type`.** The MCP page's STDIO table marks `type` required; the
   page's own example and the SDK's `McpServerConfig` omit it or mark it optional. By the
   coordinator ruling of 2026-12-11 the validator accepts a missing `type` on servers other
   than `myco-gate`. Confirm with the live docs.
5. **Install deeplink** (a one-click install link for the server) is not built; its format is not
   in the quoted sources.
6. The launcher (1) and per-session task and run binding (2) above apply to Cursor too.
7. **An unset variable.** The quoted docs do not say what Cursor substitutes for an
   `${env:NAME}` whose variable is not set. If it substitutes an empty string, the command
   becomes `/node_modules/.bin/tsx`. The test's resolve helper leaves an unset reference as is;
   that describes the helper, not Cursor.
8. **Remote servers are only partly checked.** The validator checks a remote server's `url`,
   `headers`, `auth` (an object, with `${…}` checked in its string values) and `type`, and
   accepts its other fields unchecked, because the quoted sources do not list a remote server's
   full field set.

## Codex (still open after the Codex slice)

1. **The sources are Codex's GitHub source, not a published docs page; re-verify against a
   tagged release before listing.** The config rules in `src/integrations/codex.ts` were read
   in openai/codex main at 114057a7, committed 2026-12-11T10:29:37Z
   (`codex-rs/config/src/mcp_types.rs`, `mcp_types_tests.rs`, `config_toml.rs`); the
   install-step facts are from openai/codex main via Context7, retrieved 2026-12-11
   (`codex-rs/config/src/loader/mod.rs`, `codex-rs/core/src/agents_md.rs`,
   `codex-rs/codex-home/src/instructions/mod.rs`). Main can change before a release.
2. **Which config rules are Codex's, and which are Myco's.** On servers other than
   `myco-gate` the validator enforces only what Codex enforces at 114057a7: what
   `RawMcpServerConfig` and `TryFrom<RawMcpServerConfig>` check (`mcp_types.rs:397-650`). It
   accepts every `RawMcpServerConfig` field and ignores unknown fields and `type`, as Codex
   does (`mcp_types_tests.rs:750`). It refuses an entry with neither `command` nor `url`,
   `command` with `url` or another HTTP-only field, `args` and the other stdio-only fields on a
   `url` server, a negative timeout, and a malformed `env_vars` element, each cited by
   file:line. The `myco-gate` entry must equal the builder output, field for field: that is
   Myco's own rule and its messages say so. Check the struct and the `TryFrom` checks again in
   a tagged release; a field Codex adds is accepted, and a check Codex adds is missed.
3. **Checks Codex makes that the validator does not repeat.** The types of the other
   `RawMcpServerConfig` fields (`enabled`, `required`, `startup_timeout_ms`, `scopes`, `tools`,
   `cwd`, `default_tools_approval_mode`, ...) and the `http_headers_helper` and `oauth` checks
   (`mcp_types.rs:559-626`). The validator accepts such a config; Codex refuses it when it
   loads. Neither affects `myco-gate`, which must equal the builder output.
4. **How Codex resolves `command`, and the child's environment.** The quoted source does not say
   whether a relative `command` is resolved against `cwd`, the project or `PATH`, nor which
   environment the stdio server inherits (the gate's `tsx` needs `node` on `PATH`). The README
   tells the user to fill in an absolute checkout path.
5. **`project_doc_max_bytes` default.** The quoted source names the budget, not its default
   value. The section is kept under 2 KiB by a Myco test, not by a Codex number.
6. **`AGENTS.override.md` in a project directory.** The quoted source says it is checked before
   `AGENTS.md`; whether `AGENTS.md` in the same directory is then still read is not quoted. The
   README tells the user to append the section to both when the project root has an override.
7. **`codex mcp add`.** The CLI command that writes a server into `config.toml` is not in the
   quoted source; the README uses the file only.
8. **No check in a real Codex.** The tests check the table against the quoted source and start
   the gate with `--help`; nothing has loaded the table or the section in Codex itself.
9. The launcher (1) and per-session task and run binding (2) above apply to Codex too.

R-C's ranked path: (1) Myco's own Claude Code marketplace with a launcher that runs from
`${CLAUDE_PLUGIN_ROOT}`; (2) npm package, then the MCP Registry; (3) README snippets for
Cursor, Codex and VS Code; (4) the Anthropic directory as a plugin bundle; then the rest.

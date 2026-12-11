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
| Codex | No listing needed (`codex mcp add`, `config.toml`). Integration is a later slice of #669. |
| Docker MCP catalog | Dockerfile, Docker team review, live 24 hours after approval. |
| Glama, awesome-mcp-servers, Cline marketplace, mcpservers.org, mcp.so, Cursor Marketplace | Lower-ranked in R-C; each needs the installable launcher first. Smithery, mcp.so and cursor.directory were UNVERIFIED in R-C. |
| PulseMCP | Submissions paused; says it will pick up from the MCP Registry. |

## Cursor (still open after the Cursor slice)

1. **Docs domain: re-verify against the live docs before listing.** The Cursor rules in
   `src/integrations/cursor.ts` are from https://cursor.com/docs/mcp,
   https://cursor.com/docs/rules and https://cursor.com/docs/reference/plugins via Context7
   /websites/cursor, retrieved 2026-12-11. On 2026-12-11 the live pages
   https://cursor.com/docs/mcp and https://cursor.com/docs/rules answered HTTP 308 Permanent
   Redirect to another domain, which was not followed or verified.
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
   `headers`, `auth` (an object) and `type`, and accepts its other fields unchecked, because
   the quoted sources do not list a remote server's full field set.

R-C's ranked path: (1) Myco's own Claude Code marketplace with a launcher that runs from
`${CLAUDE_PLUGIN_ROOT}`; (2) npm package, then the MCP Registry; (3) README snippets for
Cursor, Codex and VS Code; (4) the Anthropic directory as a plugin bundle; then the rest.

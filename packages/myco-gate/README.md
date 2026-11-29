# myco-gate

Myco's completion gate as a stdio MCP server and CLI. It runs without a Myco checkout. The
gate has one tool, `myco_gate_check`, which takes `taskId`, `runId` and an optional `claim`
(`myco.gate/v1`). It answers `verified`, `refuted` or `uncertain`. It reads the app's
persisted state itself, and the agent cannot supply evidence. Only `verified` means done.
The API is in `docs/gate/api.md` in the Myco repo, and client setup is in
`docs/gate/clients.md`.

The package is one file, `dist/myco-gate.mjs`. It has no dependencies and no install scripts,
and needs Node.js 24 or later. It reads no environment variable, takes no key or token and
needs no network.

## Install

Pick one. None of these clones the repo.

- **npm:** `npm install -g myco-gate`, then run `myco-gate --help`.
- **One-off:** `npx myco-gate --help`.
- **From a tarball:** `npm install -g ./myco-gate-0.1.0.tgz`. A maintainer builds the tarball
  with `pnpm pack:myco-gate` in the Myco repo.
- **Claude Code plugin:** run `/plugin marketplace add kodingcills/Myco`, then
  `/plugin install myco-gate@myco`. The marketplace entry installs this npm package, not a
  path in a checkout.

The first two need the package on the npm registry. It is not published yet (see
"Publishing" below). Until then, use the tarball.

## Setting the task and run

The package has no task, run or path baked in. One gate serves one trial: the `--task` and
`--run` pair is the assignment, and any other pair is answered `ASSIGNMENT_MISMATCH`.

- **Claude Code plugin:** Claude Code asks for `evidence_root`, `task_id` and `run_id` when
  you enable the plugin. They are the plugin's `userConfig`, and you can change them later
  with `/config`. Claude Code puts them into the server's arguments.
- **Any other MCP client:** put them in the client's own server entry:

  ```json
  {
    "mcpServers": {
      "myco-gate": {
        "type": "stdio",
        "command": "myco-gate",
        "args": ["mcp", "--evidence-root", "/path/to/evidence", "--task", "df-s01", "--run", "run-42"]
      }
    }
  }
  ```

A harness writes this entry for each trial, starts one server for one agent session, and
stops it with the session.

## Publishing

This is not done yet, and it needs a human decision. `package.json` has `"private": true`, so
`npm publish` refuses to run. To publish:

1. Confirm the `myco-gate` name on the registry.
2. Run `pnpm pack:myco-gate`.
3. Remove `"private": true`.
4. Publish the tarball.

The marketplace entry in `.claude-plugin/marketplace.json` pins this version.

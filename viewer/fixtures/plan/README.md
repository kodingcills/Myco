# Recorded plan run for `#/plan`

`run-trace.json` is the `myco.planner.run-trace/1` trace of the planner example on main
(`examples/planner/`), shown as per-step verdicts on the viewer's `#/plan` screen (#1296).

It was made offline with the repo's own command, from the Myco checkout, with no model call, no
VM, no key and no network. The scripted agent copies each step's file from
`examples/planner/state/`, and the real gate decides each step against that fixture state:

```sh
pnpm myco plan run --recorded examples/planner/recorded-goal.json --goal "Put milk, eggs and bread on the shopping list, milk first." --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run example --trace viewer/fixtures/plan/run-trace.json > /dev/null
```

It prints `myco plan run: ALL_VERIFIED (exit 0)`. `--trace` must not exist yet, so move the old
file aside before making it again. The trace holds no timestamp and no host path, so the same
command gives the same JSON. The committed file is that output in the repo's formatter layout
(`npx biome check`: short arrays on one line); the content is unchanged, which
`jq -S . <file>` on both files shows.

This is a rehearsal against fixture state. It is not evidence.

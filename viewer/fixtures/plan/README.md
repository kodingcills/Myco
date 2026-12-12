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

## Opened runs (`opened/`)

The files in `opened/` stand in for an operator's own run, opened on `#/plan` with the file
pickers (#1305, `viewer/test/plan-open.test.tsx`, `viewer/e2e/plan.pw.ts`). Each trace was made
on main with the same offline command, from the Myco checkout, with no model call, no VM, no key
and no network; each prints `myco plan run: ALL_VERIFIED (exit 0)`:

```sh
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run operator-run --trace viewer/fixtures/plan/opened/operator-trace.json > /dev/null
pnpm myco plan run --plan viewer/fixtures/plan/opened/two-step-plan.json --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run two-step --trace viewer/fixtures/plan/opened/two-step-trace.json > /dev/null
```

- `operator-trace.json` is the run of the example plan (`examples/planner/plan.json`) under its
  own run id, so the screen can tell it apart from the bundled run.
- `two-step-plan.json` is a smaller plan written by hand (milk, then bread, with the example's
  done-checks), and `two-step-trace.json` is its run. Each trace is the other plan's
  "trace for another plan".

As above, the committed traces are the command's output in the repo's formatter layout; the
content is unchanged (`jq -S . <file>` on both files shows it).

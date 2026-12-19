# `myco plan run`: run a plan through approval and the gate

Capability track V, #1224, slice 3. `myco plan run` is an operator command, never an agent
tool. It takes a plan, puts every done-check in front of the operator's approval, then runs
the plan step by step against the real gate. It measures nothing. Only `--live` (slice 5a)
makes a model call, and from the shell (slice 5b-2) it acts on the real C1 Windows guest;
every other path makes no model call. The separate `myco plan propose` (slice 6) makes one
model call to turn a goal into a plan recording, and runs nothing: see
[Proposing a plan with the live model](#proposing-a-plan-with-the-live-model).

```
myco plan run (--plan <file> | --recorded <file> --goal <text>)
              --evidence-root <dir> --run <runId>
              (--agent scripted:<file>
               | --agent real --agent-kind <kind> --model <id> --replay <trace>
               | --agent real --agent-kind <kind> --model claude-sonnet-5-5 --live
                 --secrets-file <path> --spend-cap-usd <n> --policy-config <file>
                 --guest-vm <dir>)
              (--approve-all | --approvals <file>) --trace <file> [--max-rounds <n>]
              [--parallel <n>] [--first-run] [--events <file>]
```

`--parallel <n>` runs up to `n` ready steps concurrently per round (an integer from 1 to 64;
default 1). With 1 (or omitted), behaviour, output, trace and exit codes are byte-for-byte
the same as without the flag; the only text that changed is the usage text a `USAGE` refusal
prints, which now describes `--parallel` and rounds. With `n > 1` (scripted agent only; refused
with `--live`, `--agent real --replay` or `--events`), two steps whose run-directory files
overlap (case-folded) never run at the same time, and the later one in plan order never starts
before the earlier one is verified. So each step's gate read sees the same writes from other
steps as at `--parallel 1`. See [Parallel execution](#parallel-execution).

`--events` writes the run's events to a new file while the run happens, so it can be
followed live. See [The events file](#the-events-file).

`--agent real` replays a recorded real-agent trace through the real-agent adapter. It is never
the default. See [The real-agent adapter](#the-real-agent-adapter).

`--live` drives the same adapter with the live model instead of a recorded trace, on the C1
Windows guest named by `--guest-vm`, for Calc steps only, with every action judged by the host
policy in `--policy-config`. It spends real money and acts on a real VM: run it only under the
VM lock, with a brief that assigns a live run. See [The live backend](#the-live-backend),
[The C1 desktop](#the-c1-desktop) and [The guest connection](#the-guest-connection). Check the
guest first, with no key and no step, using `myco plan preflight`: see
[Checking the guest first](#checking-the-guest-first).

`--first-run` says the run directory is exactly as the task set-up left it and has never been
run. Pass it on the first run of a freshly set-up run directory, and never on a retry. See
[The first seal](#the-first-seal).

The code is `src/planner/cli.ts`. The entry script is `scripts/myco-plan.ts` (also
`pnpm myco-plan`).

## Try it

Three commands, from the Myco checkout after `pnpm install --frozen-lockfile`. Each one exits 0
and prints `myco plan run: ALL_VERIFIED (exit 0)`. No VM, no model, no key and no network.

```sh
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run example --trace "$(mktemp -d)/trace.json" > /dev/null
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approvals examples/planner/approvals.json --evidence-root "$(mktemp -d)" --run example --trace "$(mktemp -d)/trace.json" > /dev/null
pnpm myco plan run --recorded examples/planner/recorded-goal.json --goal "Put milk, eggs and bread on the shopping list, milk first." --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run example --trace "$(mktemp -d)/trace.json" > /dev/null
```

The files are in [`examples/planner/`](../../examples/planner/):

| File | What it is |
|---|---|
| `plan.json` | A `myco.planner.plan/1` plan with three steps: `milk`, then `eggs` and `bread`, which both depend on `milk`. Each step's done-check is a `todo-items` check of its own saved file. |
| `agent.json` | A `myco.planner.agent-script/1` script. For each step, the scripted agent copies a file from `state/` into the run and claims `done`. |
| `approvals.json` | A `myco.planner.approvals/1` file that approves each of the plan's done-checks by name and content. |
| `recorded-goal.json` | A `myco.planner.recording/1` recording: a goal, and the raw model reply recorded for it, which is the same plan. |
| `agent-eggs-slips.json` | The same script, except that the `eggs` step slips: it claims `done` but copies `state/eggs-slipped.json`, a list without eggs. See [A refused step, then a re-run](#a-refused-step-then-a-re-run). |

- The first command approves every done-check with `--approve-all`.
- The second approves each done-check from `approvals.json`. Change a done-check in the plan,
  and the same file rejects it (exit 6).
- The third gets the plan from the recorded reply. `--goal` must be the recorded goal word for
  word; any other goal is refused (exit 10). The reply still goes through `parsePlan`,
  `validatePlan` and approval, like a plan file.

In all three, the real gate reads each step's saved file under the evidence root and decides
the step before any step that depends on it runs. The scripted agent's claim decides nothing.
Each command uses fresh temporary directories, so you can run them again. The run trace (JSON,
[below](#the-trace)) goes to stdout and to `--trace`. Drop `> /dev/null` to see it. This is a
rehearsal against fixture state. No desktop is driven, no model is called, and nothing here is
evidence.

`test/planner/examples.test.ts` runs this block, checks that each command's trace is
`ALL_VERIFIED` with every step verified, and checks that the block is the same as the README's
Getting started lines. CI's `newcomer path (ubuntu-latest)` job runs the README's block on a
fresh clone.

### A refused step, then a re-run

This rehearses a step the gate refuses and a re-run that verifies (#1301). Both runs use the
same evidence root and `--run`:

```sh
root="$(mktemp -d)"
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent-eggs-slips.json --approve-all --evidence-root "$root" --run rehearsal --trace "$(mktemp -d)/trace.json" > /dev/null
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$root" --run rehearsal --trace "$(mktemp -d)/trace.json" > /dev/null
```

- **Run 1 exits 1** with `STEP_REFUTED`. The plan's order is `milk`, `bread`, `eggs`: `bread`
  and `eggs` both need only `milk`, and ties go by step id. `milk` and `bread` are verified.
  The `eggs` step claims `done`, but the gate reads its saved list, finds no eggs, and refutes
  it (`ORACLE_FAIL`).
- **Run 2 exits 0** with `ALL_VERIFIED`. The agent performs every step again, and the gate
  decides every step again from the state the agent leaves. Nothing of run 1's verdict carries
  over: each run writes its own trace, and run 2's trace has no refuted round.
- **Neither run passes `--first-run`.** The plan reads no reference file, so neither run is
  tied to a first seal. Run 1 still leaves the `.myco-plan-sealed` marker, so a later
  `--first-run` on this run directory is refused (exit 2), as for any used run directory. See
  [The first seal](#the-first-seal).

`test/planner/rehearsal.test.ts` checks both runs' exit codes, each step's verdict in each
trace, and the refused `--first-run`.

## What it does, in order

Each stage stops the command before the next one starts.

1. **Arguments** (exit 3). Approval is never implicit. Without `--approve-all` or
   `--approvals` the command refuses before it reads anything. The agent script, the
   approvals file, the `--plan` file and the `--recorded` recording are read at this stage,
   so one that cannot be read (missing, a directory, a dangling symlink, no read permission)
   is refused here, with no trace, on every agent path (#1279). A bad agent script or
   approvals file is refused before any step runs. `--trace` must not exist yet; it is never
   overwritten.
2. **The plan.** `--plan` is parsed and validated with slice 1's `parsePlan` and
   `validatePlan`. `--recorded` replays a recorded model reply through `RecordedProposer`
   (below), and its text goes through the same two functions. A refusal exits 7 (or 10 when
   the recording itself refuses), with its typed code in the trace. No gate is built and the
   agent is never called.
3. **Operator approval.** Slice 2's `approvePlan` shows each done-check to the approver in
   the plan's topological order. The first rejection stops the command (exit 6). Nothing is
   registered and nothing runs.
   With `--live` on the C1 guest, a plan with any step that is not a Calc done-check
   (`calc-record-edit`, `calc-multi-step`) exits 3 before approval, with no trace.
   With `--live`, the live backend opens here, after approval: the key is read from
   `--secrets-file`. A file that cannot be read or holds no key exits 3, with no trace,
   before anything is registered or sealed.
4. **The run.** Slice 2's `runPlan` runs against the real gate: `createGate` over
   `fileEvidenceReader(<evidence-root>)`, through `planGate`, with every result required to
   be about this step and this run. The agent is told only each step's id and instruction.
   The reference files are sealed first ([The first seal](#the-first-seal)). When the seal
   is refused, the run stops there, before the worker acts (#1266): no step runs, the run
   ends `STEP_UNCERTAIN` (exit 2) with a `seal` refusal in the trace, and the command tells
   the operator to set the run up afresh under a new `--run`.

## Done-check kinds

A step's `doneCheck` names a gate oracle family, the saved file the gate reads, and that
family's spec. `PLANNER_DONE_CHECK_KINDS` (`src/planner/plan.ts`) is the one allowlist. Parsing,
approval, the registry and the prompt's list of kinds all read it. Whether a done-check is
decidable is answered only by the gate's own `buildRegistry`. A spec it refuses is
`DONE_CHECK_UNDECIDABLE` (exit 7) before any gate call.

| Kind | What the gate reads | Since |
|---|---|---|
| `todo-items` | the todo store | slice 1 |
| `calc-record-edit` | one saved Calc document (CSV or xlsx) | slice 1 |
| `calc-multi-step` | one saved Calc document (CSV) | slice 1 |
| `osworld-instruction` | the saved office document (xlsx, docx, pptx) or the LibreOffice profile, and its sealed seed | slice 4 |
| `cross-app-steps` | each step's snapshot of the sheet and the report, the end state, and the sealed source notice | slice 4 |

`osworld-instruction` is decided by the gate's live decision, version 3, which fails closed
(#1256). The gate's rules:

- `stateFile` must be under `osworld/home/user/` (or be the captured LibreOffice profile) and
  must name a file the spec's reader reads.
- A spec with checks on a document may name its `seed` under `osworld/seed/home/user/`. The
  task setup puts the seed in the run's evidence before the agent acts.

The planner adds two fail-closed rules (`src/planner/seal.ts`, outer-loop ruling 2026-12-10).
They only ever withhold `verified`, never grant it:

- **A done-check that could name a seed must name one.** The rule asks the gate's own
  `checkSpec` whether it would accept the spec with a probe `seed` in place of its own, and
  whether it would then read that seed. It asks this of three views of the spec: its own
  enumerable properties; its `for…in` view (own and inherited enumerable properties); and the
  gate's view, which reads each field as the gate itself reads it: on the spec, with the spec
  as the receiver (`this`), so through non-enumerable properties, getters, the prototype chain
  and Proxy traps, each answering exactly as it answers the gate. In that view the only key
  `Object.keys` lists is the probe `seed`, so a spec the gate would refuse for an unknown own
  key can be refused here too (a stricter answer, never a pass). Where the gate would read the
  seed:
  - a spec with any inherited enumerable property is refused, even with an own `seed`, when
    the first or second view would read it;
  - a spec without an own enumerable `seed` whose value is not `undefined` is refused when the
    first view would read it (so a non-enumerable `seed` or an own `seed: undefined` cannot
    pass);
  - any other spec is refused when the gate's view would read it, unless its own enumerable
    properties hold a `seed` that is not `undefined` and pass `checkSpec` exactly as they are.
    So a hand-built spec cannot take its `seed` or the fields that make it need one from its
    prototype, from non-enumerable properties, from prototype getters or from Proxy traps: an
    all-inherited spec (with an extra inherited key or not, with a seed or not), every field
    inherited or own and non-enumerable, a class whose fields are prototype getters (including
    getters that look at `this`, and accessors over `#private` state), and a Proxy whose `get`
    trap looks at the receiver or whose key list hides its fields are all refused. An own `seed`
    the gate would refuse (one outside the seal folder, say) is refused here too.

  The rule never throws. Where it applies, a spec it cannot read (a getter, a Proxy trap or the
  gate's `checkSpec` throws while it judges) is refused.

  A prototype is not refused as such: a class instance with own data fields, a plain object from
  another realm, and an own-data spec on an empty custom prototype pass on their own enumerable
  properties, as does an own enumerable getter `seed`. A family whose gate family lists no
  extra state files (`stateFiles`), so never reads a seed (`todo-items`, for one), is never
  refused by this rule, whatever its shape, and the rule does not read its spec at all.

  One case is outside the rule. The rule judges the spec as it reads at the moment it is asked.
  A getter or Proxy trap that answers differently on a later read can give a later reader a
  spec the rule never saw. On the approved path this cannot happen: `approvePlan` takes one
  `structuredClone` of the plan (each own enumerable getter is read once, and the caller's spec
  is not read again), judges that plain copy and builds the registry from it, so `planGate`
  decides on exactly what was judged; `myco plan run` and
  `runApprovedPlan` take this path. `runPlan` with a caller-built `StepGate` cannot close it:
  `StepGate.check(stepId, claim)` is handed no spec, so the gate reads whatever its caller built
  it from, whenever it likes, and no copy `runPlan` takes is the one the gate reads.
  `approvePlan` throws on a spec that is itself a Proxy (`structuredClone` cannot copy it).
  JSON specs hold only own enumerable data, so for them the gate's view is their own
  properties: `parsePlan` first asks the gate to register the step (`DONE_CHECK_UNDECIDABLE`
  for a spec it refuses, an invalid seed among them) and then refuses a step without its seed
  (`DONE_CHECK_UNDECIDABLE`, exit 7), and `--plan`, `--recorded` and `--approvals` all stop
  before anything is registered. `approvePlan` judges its own
  `structuredClone` of a hand-built plan, which keeps only own enumerable data. So it never
  sees an inherited property or a custom prototype, and does not refuse those shapes as such:
  it refuses (`PLAN_INVALID`) a copy that lacks the seed the gate would read or is otherwise
  invalid, and it approves an otherwise valid own-data class instance or another realm's object.
  `runPlan` and `planGate` judge the step as given and answer it `uncertain` whatever the gate
  says. Without a seed the gate skips its seed comparison and the deck audit's seed rules.
- **Reference evidence belongs to the set-up, not the worker.** A reference file is one a
  task registers under `osworld/seed/`. `myco plan run` builds the scripted agent with a write
  guard from the approved registry. The agent may not write anything under `osworld/seed/`,
  a file registered for another step, or a task's sealed fixture. Paths are compared without
  letter case. That guard reads the path's text, so the landing (`landWrites`, shared by both
  adapters) also checks the disk (`runPathProblem`): a write is refused when any component of
  its path under the run directory is a symbolic link (an intermediate directory, the final
  file, or a dangling link), whatever the link points at, or when a component is not the kind
  of file the path needs. Refusing every link, rather than resolving it and comparing the
  target with the guarded files, needs no knowledge of the target, so a retargeted link or a
  target in other letter case cannot slip through. Each file is written to a fresh entry and
  renamed over its target, so a target hard-linked to another file is replaced, never written
  through. A refused write throws before any byte of that step is written, and the run
  ends `AGENT_FAILED` (exit 8). The command also takes each reference file's sha256 once the
  registry is built and before the agent acts, and ties it to the run directory's first seal
  (`sealReferences`, next rule). After every gate check,
  `planGate` takes the sha256 of the bytes the gate decided on from the gate's own result
  (its `persisted-state` evidence entry for each reference file) and compares it with the
  seal. It then reads the file again and compares that too. A digest that differs
  (`FIXTURE_MISMATCH`), a reference file the gate's result does not show it read, or one that
  cannot be read (`FIXTURE_UNREADABLE`), makes the step `uncertain`. That covers routes the
  guard does not see: a file forged before the gate's read and left changed, a file forged
  for the gate's read and restored right after it, another process, or a caller that built
  the agent without the guard. A `planGate` built without `references` answers `uncertain`
  for any step that reads a reference file.
- **The seal is the run directory's first seal** (B2-R3, #1263). The evidence root as a run
  finds it is not set-up trust: an earlier run's worker may have changed a reference file and
  left it. So the seal a run checks against is the first one ever taken of its run directory,
  as described in [The first seal](#the-first-seal). A run whose reference files differ from
  it verifies nothing: `myco plan run` stops before the worker acts and ends `STEP_UNCERTAIN`
  (exit 2), and for any other caller of `runPlan` with `planGate` every step is `uncertain`
  and no dependent runs.
- A check that names a colour class ("purple") instead of an exact value makes the gate answer
  `uncertain`, even when every check holds. So do the deck audit's `SHAPE_SET` and
  `ATTRIBUTE_DIFFERS` rules. The step is not verified, the run ends `STEP_UNCERTAIN` (exit 2),
  and its dependents never run.
- A spec marked `uncertain` is accepted, because the gate registers it. The gate always answers
  it `uncertain`, so its step can never unlock a dependent.

`cross-app-steps` reads fixed paths in the run (`step-<k>/`, `end/`, `source.pdf`), and its
`stateFile` must be `end/sheet.csv`. Every `cross-app-steps` step in one run reads the same
snapshots, so a plan should have at most one.

`libreoffice-profile` (the standalone oracle family) is not allowed yet.

### Known limits (office and reference-evidence rules)

Pinned in `test/planner/hardening.test.ts` (#1264):

- **Reference-file checks live in `planGate`.** `runPlan` itself enforces only the
  seed-must-be-named rule (`missingSeedProblem`). The reference-file digest checks
  (`gateReadProblem`, `referenceProblem`) and first-seal refusal (`sealRefusal`) live in
  `planGate`. In this repository, `myco plan run` (`src/planner/cli.ts`) is the only caller of
  `runPlan` (apart from `runApprovedPlan`'s library helper in `src/planner/run.ts`), and
  `cli.ts` always backs `runPlan`'s gate with `planGate` (wrapped in the pass-through
  `observedGate` hook wrapper). A library caller passing another
  `StepGate` to `runPlan` gets the seed-must-be-named rule, not the reference-file or
  first-seal checks.
- **A forged seed that makes the gate answer `refuted` ends `STEP_REFUTED`, not
  `STEP_UNCERTAIN`.** `planGate`'s planner-side rules (`withheld` in `src/planner/run.ts`) only
  turn a `verified` (or `accepted: true`) result into `uncertain`; `refuted` and `uncertain`
  pass through unchanged. If a forged or altered seed causes the gate to answer `refuted` (for
  example, an in-place save matching the forged seed byte for byte), the run ends
  `STEP_REFUTED` (exit 1) rather than `STEP_UNCERTAIN` (exit 2). The step is still not verified
  and no dependent runs.
- **`PlanGateConfig.onDecision` sees the gate's `verified` before `planGate` withholds it.**
  `planGate` forwards `onDecision` directly to `createGate`, so a library caller that records
  decisions through `onDecision` receives the gate's operator copy—including `verified`—before
  `planGate` applies its reference-file, seed or first-seal rules to withhold it to
  `uncertain`. `myco plan run` passes no `onDecision`, so its trace and `--events` file always
  show the withheld result.
- **Two office steps editing the same file in place against one seed cannot both verify.** The
  sealed seed stays fixed at the set-up's original bytes for the whole run and is never
  re-sealed after a step verifies. When two `osworld-instruction` steps each check a separate
  in-place edit to the same `stateFile` against that seed, the second step is compared against
  the original seed, sees the first step's edit outside its own checks, and ends `refuted` or
  `uncertain`. Two steps sharing a seed while writing different `stateFile`s both verify, as
  does a second step whose checks cover the cumulative diff from the original seed.
- **An `osworld-instruction` spec with `reader: "libreoffice-profile"` has no seed.** The
  separate `libreoffice-profile` oracle family is not in `PLANNER_DONE_CHECK_KINDS`, but
  `osworld-instruction` allows `reader: "libreoffice-profile"` (reading
  `osworld/libreoffice/registrymodifications.xcu`). The gate itself forbids `spec.seed` on that
  reader (`src/gate/osworld-instruction.ts`), so the seed-must-be-named rule does not apply to
  it (same as R1); it parses, approves and runs with no reference-file seal.

## The first seal

`sealReferences` (`src/planner/seal.ts`) runs once the registry is built and before the agent
acts, in `myco plan run` and for any caller of `runPlan` with `planGate`.

- **A first seal is asked for, never assumed.** Nothing kept in the run directory can prove
  it was never used, because the worker writes there and can delete anything it finds. So
  only a run the operator marks as the first writes the first seal: `myco plan run
  --first-run`, or `sealReferences(..., { firstRun: true })` for an API caller. That flag is
  the operator's set-up statement: "this run directory is as the set-up left it". A run
  without it never writes a first seal. If its plan reads a reference file and the store has
  no first seal for its run directory, it is refused.
- **The same run.** Two runs are the same run when `<evidence-root>/<run>` resolves to the
  same real path (symlinks followed). The first seal is found by that path only.
- **Where the first seal is kept.** In the seal store: `$MYCO_PLANNER_SEAL_STORE` when set,
  else `$XDG_STATE_HOME/myco/planner-seals`, else `~/.local/state/myco/planner-seals`. The
  store must not overlap the evidence root. One file per run directory, named from the
  sha256 of its real path, holds `myco.planner.first-seal/1`: the real path and each
  reference file's sha256 (or `null` when it could not be read). It is written once
  (exclusive create, read-only mode) and never overwritten. The store is per operator
  account, not beside `--trace`: `--trace` must be a new file on every run, so a retry could
  name another directory and would not find a seal kept beside the last trace.
- **How a retry finds it.** From the real path of its run directory, in the store the retry
  resolves. A retry finds it only when both are the same as on the first run. In every other
  case the retry finds no first seal and is **refused**; it is never sealed afresh:
  - the store did not persist or is another one: a new container, CI job or cloud session, a
    wiped state directory, another account, or another `XDG_STATE_HOME` or
    `MYCO_PLANNER_SEAL_STORE`;
  - the evidence root was renamed, moved or remounted at another path;
  - the retry runs on a copy of the root;
  - the run directory was replaced by a symlink to a directory elsewhere.

  To retry in one of those cases, set the run up afresh from the task set-up and run it with
  `--first-run`.
- **The marker.** Every run that seals leaves a marker file, `.myco-plan-sealed`, in the run
  directory. It is written before any check can refuse. A `--first-run` on a run directory
  that has the marker is refused. The marker only catches an operator's mistake (a
  `--first-run` on a used run directory). The worker can delete it, so its absence proves
  nothing, and no run is ever sealed because the marker is missing.

A run's seal is refused, and the run verifies nothing, when any of these holds. `myco plan
run` then stops before the worker acts: no step runs, the trace's `refusal` has stage `seal`
and the seal's code, and the exit is `STEP_UNCERTAIN` (2). A caller of `runPlan` with
`planGate` gets every step `uncertain` (exit 2 in the same sense).

- a reference file's sha256 differs from the first seal, including a file that could not be
  read then and can be now;
- a reference file is not in the first seal (the first run's plan did not read it). A plan
  that reads other reference files needs a fresh run directory (a new `--run`);
- the run is not a `--first-run` and the store has no first seal for its run directory
  (above);
- the run is a `--first-run`, and the store already has a first seal for its run directory,
  or the run directory has the marker. This includes a first run that loses a race with
  another first run on the same run directory;
- the first seal is not well formed, or is for another run directory;
- a reference file has another hard link, or its real path leaves the run directory, so a
  write route outside the run reaches it;
- the store overlaps the evidence root, a symlink in the run directory points into the store
  (or at a directory that holds it), the reader does not read the evidence root, or the store
  cannot be read or written.

A plan that reads no reference file is not tied to a first seal. Without `--first-run` it runs
as before.

An honest `--first-run` on a freshly set-up run directory verifies as before. A plain retry on
it (no `--first-run`, same store, same path) verifies again, because its reference files still
match the first seal. If you forget `--first-run`, the run is refused before its worker acts
(#1266), but it has left the marker, so the run directory counts as used: a later
`--first-run` on it is refused too. The refused run says so:

```
myco plan run: the run directory's seal was refused, so nothing can be verified and no step ran; set the run up afresh under a new --run and run that with --first-run. Do not re-run this run directory with --first-run.
```

To start again after any refusal, set the run up afresh under a new `--run`, and run it with
`--first-run`.

Only `--first-run` asks for a first seal. A `firstRun` field in the plan, a recorded model
reply or recording, the approvals file, the agent script or the agent trace is refused as an
unknown field, and no environment variable asks for one (`test/planner/hardening.test.ts`).

What it does not cover:

- **An operator who passes `--first-run` on a run directory that is not fresh from set-up.**
  The flag is the operator's own set-up statement. When the store holds no first seal for the
  run directory and the worker has removed the marker, nothing can tell a used run directory
  from a fresh one. This is the set-up trust the ruling leaves to the operator. It includes a
  plain run of a plan that reads no reference file (it is not refused, so its worker acts)
  whose worker, or another process, forged a reference file and removed the marker, followed
  by `--first-run` of a plan that reads it.
- **A process that can write the operator's seal store.** It could write a first seal that
  names forged digests, or remove a first seal. Only the operator's own account writes there.   The scripted agent writes only under `<evidence-root>/<run>/`, the store must not overlap
  the evidence root, and a run directory with a symlink into the store is refused.
- **A chain of links through directories outside the evidence root that the set-up also
  controls.** That is set-up trust, like the rest of the set-up.

A `ReferenceSeal` that `sealReferences` did not return is treated as no seal, and `planGate`
then verifies nothing.

## Exit codes

Each outcome has its own code.

| Exit | Name | Meaning |
|---|---|---|
| 0 | `ALL_VERIFIED` | Every step has a verified, accepted gate result. |
| 1 | `STEP_REFUTED` | The gate refuted a step: its saved state does not meet the done-check. No later round starts (with `--parallel` above 1, siblings already in flight in the same round finish and are decided; see [Parallel execution](#parallel-execution)). |
| 2 | `STEP_UNCERTAIN` | The gate could not decide a step (missing, unreadable or corrupt state, or an inconsistent result), or the run's seal was refused, in which case no step ran ([The first seal](#the-first-seal)). Never treated as verified. |
| 3 | `USAGE` | A bad invocation, including no approval given, a bad `--parallel` value or `--parallel` above 1 with `--live`, `--agent real --replay` or `--events`, and an input file (`--plan`, `--approvals`, `--recorded`, the agent script or trace) that cannot be read. Nothing is read past the arguments, nothing runs, and no trace is written. Some refusals come later and keep the same promise (nothing registered, sealed or run, no trace): a replay trace that names a step the plan does not have, a live C1 plan with a step that is not a Calc done-check, a live C1 plan with a name the Windows guest would not keep as written or a step whose state file is another step's sealed fixture (see "The C1 desktop"), and a `--live` secrets file that cannot be read or holds no key. A missing, malformed or array-wrapped `--policy-config` exits 3 at the arguments. With `--live` from the shell, a missing, malformed or array-wrapped `--guest-vm` also exits 3 at the arguments, before the policy config is read. `--help` also exits 3, because 0 means verified and nothing else. |
| 4 | `NO_PROGRESS` | Steps remain, but none can run. A fail-closed guard: it cannot happen for a validated plan. |
| 5 | `ROUND_LIMIT` | `--max-rounds` rounds ran and steps remain. Under `--parallel 1` each round is one step; under `--parallel <n>` (`n > 1`) each round is one concurrent wave of up to `n` ready steps. The default is the number of steps. |
| 6 | `APPROVAL_REJECTED` | The operator rejected a done-check, or the approvals file is for another plan. Nothing registered, nothing ran. |
| 7 | `PLAN_INVALID` | `parsePlan` or `validatePlan` refused the plan (for example `DEPENDENCY_CYCLE` or `DONE_CHECK_UNKNOWN_KIND`). No gate call, no agent call. |
| 8 | `AGENT_FAILED` | The agent failed on a step. That step never went to the gate, and the earlier rounds (plus any sibling decided in the same parallel round) stay in the trace. |
| 9 | `FAILED` | An unexpected failure. Fixed text, no stack trace, nothing claimed. |
| 10 | `PROPOSAL_REFUSED` | The proposer refused, for example a recording made for another goal (`RECORDING_GOAL_MISMATCH`). Nothing ran. `myco plan propose` adds two codes: `PROPOSAL_MODEL_FAILED` (the live call failed or gave no usable reply) and `PROPOSAL_SPEND_CAP` (the call could cross the cap, so it was not made). |
| 11 | `HARNESS_HALT` | A harness fault halted the run, never an agent outcome: the trace has no outcome, the fault as its refusal, and the rounds before it. Two sources. (1) Subscription route ([The subscription route](#the-subscription-route)): the headless Claude Code transport halted the run (auth, billing, usage quota, an API-key or unknown auth source, a model mismatch, a timeout, a spawn or transport failure, an error result, transient limits that outlasted the retries, a model refusal, a reply with no decision that may be cut off at the output ceiling, or a model input that could not be built); the refusal's `stage` is `"model-route"`. (2) Either `--live` route on the C1 guest ([Harness faults on the C1 guest](#harness-faults-on-the-c1-guest)): the step's desktop or guest connection could not be set up, or a screenshot, a delivery or a read-back failed; the refusal is `{"stage": "harness", "code": <closed code>, "stepId", "detail": <fixed text>}`. |

## Approval

- `--approve-all` approves every done-check. It is an explicit flag, so it is a deliberate
  operator choice.
- `--approvals <file>` reads a strict `myco.planner.approvals/1` file. Each entry approves a
  done-check verbatim, so approving one plan never approves a changed plan:

  ```json
  {
    "schema": "myco.planner.approvals/1",
    "steps": {
      "root": {
        "approved": true,
        "doneCheck": { "family": "todo-items", "stateFile": "root.json", "spec": { "items": ["item-root"] } }
      },
      "z-left": { "approved": false, "reason": "not what I asked for" }
    }
  }
  ```

  These are rejections:
  - a step with no entry;
  - an entry whose `doneCheck` is not the proposed one (compared with keys sorted);
  - an entry for a step the plan does not have.

  An unknown field, a repeated key or a wrong type makes the file a usage error.

## The agent adapters

There are two adapters. `--agent` picks one, and neither is implied.

### The scripted adapter

`scripted:<file>` (`src/planner/agents.ts`) reads a strict
`myco.planner.agent-script/1` file that says, per step, which fixture files to copy into the
run's saved state and what to claim:

```json
{
  "schema": "myco.planner.agent-script/1",
  "steps": {
    "root": { "claim": "done", "writes": [{ "to": "root.json", "from": "state/root.done.json" }] }
  }
}
```

- `to` is relative to `<evidence-root>/<runId>/`.
- `from` is relative to the script file's own directory.
- Both must be relative paths of safe segments.

The claim is recorded and decides nothing: the gate reads the state the script left. A step
the script does not have ends the run as `AGENT_FAILED`. This adapter lets an operator
rehearse a plan end to end against fixture state. [`examples/planner/`](../../examples/planner/)
is a working example ([Try it](#try-it)). The test fixtures under
`test/planner/fixtures/plan-run/` are more examples.

### The real-agent adapter

`--agent real --agent-kind <kind> --model <id> --replay <trace>` (`src/planner/real-agent.ts`,
#1224) runs each step as a computer-use agent's turn loop. It uses the C1 computer-use arm's
machinery from `src/baseline/`:

- the model seam is the baseline `Planner` (`act(instruction, screenshot)`);
- a reply is decoded the way `createPlanner` decodes one: `{"claim":"done"}` or
  `{"claim":"failure"}`, else one pixel action (`click`, `type_text`, `press_key`) that
  `pixelAction` accepts;
- the turn budget is the C1 `STEP_BUDGET` (30 acting turns);
- a `routing-refused` outcome ends the step (`outcomeEndsTrial`). On replay that ends the run
  `AGENT_FAILED` (below). On the live C1 desktop the desktop itself halts the run first, as a
  harness fault (`guest-routing-refused`; see "Harness faults on the C1 guest").

The only kind is `computer-use`. All three flags are required with `--agent real`. Each of them
given with any other `--agent` is a usage error (exit 3). The kind and model must be the ones
the trace records. They are named on the command line so that an operator states which agent
they are replaying.

With `--replay`, the adapter runs from a recorded trace. It makes no model call and reads no
key. With `--live`, it runs from the live model, behind the same `RealAgentBackend` seam; see
[The live backend](#the-live-backend). No test or CI job makes a live call.

#### The trace format

`--replay` reads a strict `myco.planner.agent-trace/1` file. An unknown field, a repeated key,
a wrong type or a missing fixture is a usage error (exit 3), so nothing runs:

```json
{
  "schema": "myco.planner.agent-trace/1",
  "agent": { "kind": "computer-use", "model": "claude-sonnet-5-5" },
  "steps": {
    "title-note": {
      "instruction": "On slide 2 of Desktop/plan.pptx, set the title to \"Note\", ...",
      "turns": [
        { "reply": "{\"tool\":\"click\",\"arguments\":{\"x\":480,\"y\":120}}",
          "outcome": "delivered", "writes": [] },
        { "reply": "{\"tool\":\"press_key\",\"arguments\":{\"x\":480,\"y\":120,\"key\":\"ctrl+s\"}}",
          "outcome": "delivered",
          "writes": [{ "to": "osworld/home/user/Desktop/plan.pptx", "from": "fixtures/done.pptx" }] },
        { "reply": "{\"claim\":\"done\"}" }
      ]
    }
  }
}
```

- `reply` is the model's raw reply text. Replay decodes it exactly as a live reply is decoded.
- A turn whose reply decodes to an action must carry `outcome` (`delivered`,
  `delivered-stalled`, `save-failed` or `routing-refused`) and `writes`. A write is a file
  that action saved, recorded from the run. `to` is relative to `<evidence-root>/<runId>/`.
  `from` is relative to the trace file's directory. Both must be relative paths of safe
  segments, so `from` can never name a file above the trace file's directory (no `..`
  segment) or an absolute path.
- Any other turn (a claim, or a reply that decodes to nothing) carries neither, and must be
  the step's last turn.
- Screenshots are not recorded. A replayed desktop shows the model a fixed 1x1 image, which
  the replayed model ignores.

The run ends `AGENT_FAILED` (exit 8), and the step never reaches the gate, when:

- the trace has no entry for the step (a trace that names a step the plan does not have is
  refused before approval instead: exit 3, nothing registered, no run trace);
- the step's instruction differs from the recorded one;
- a reply decodes to no decision;
- the trace runs out of turns before a claim;
- an action is `routing-refused`;
- 30 acting turns pass without a claim.

The same plan, trace and starting state give a byte-identical run trace. With `--agent real`,
the run trace also holds `"agent": {"adapter": "real", "kind", "model", "mode": "replay"}`.
A scripted run's trace has no `agent` field and is unchanged: a test pins the trace bytes of
four scripted runs against hashes recorded with origin/main's command. Four replayed runs are
pinned the same way (`test/planner/fixtures/replay-run-trace.json`).

#### Trust boundaries

- **Writes.** The desktop never writes the evidence. It reports the files each action saved,
  and the adapter writes them under `<evidence-root>/<runId>/`, through the same landing as
  the scripted adapter (`landWrites`): the write guard (`agentWriteProblem`) and the disk
  check (`runPathProblem`). It may not write under `osworld/seed/`, a file registered for
  another step, or a sealed fixture, and may not write through a symbolic link anywhere under
  the run directory. Paths are compared without letter case. Every write of one action is
  checked before any is made. One refusal ends the run `AGENT_FAILED`: nothing of that action
  lands, the step is not verified, and no dependent runs. A `routing-refused` action ends the
  step before its writes are landed, so none of them land either. A filesystem error at the
  disk check (`lstatSync`) or while the files are staged or renamed (`mkdirSync`,
  `writeFileSync`, `renameSync`) is classified by its errno (#1327 round 3), for the real and
  the scripted adapter alike:
  - ENOTDIR or ENAMETOOLONG (a component of the path is a file, or the path is too long for
    the host): the worker's path, a refusal, `AGENT_FAILED`;
  - ENOENT at the disk check: fine, the component does not exist yet;
  - anything else (a full disk, EACCES, EIO, EROFS, a staging name already present): a
    harness fault, and the run halts `HARNESS_HALT` (exit 11, no outcome) with
    `host-landing-io`.

  A failure while the files are staged removes what was staged; a failure in the final renames
  removes the staged files not yet renamed and can leave the earlier renames of that action in
  place. These removals are best-effort: a removal that fails too never changes the class
  above, and the raw error never reaches the run.
- **Sealing.** The adapter never seals. The command seals the reference files before the
  agent's first turn, and only `--first-run` writes the first seal, as for the scripted
  adapter. After each step's gate check, only that step's own reference files are compared:
  the gate's digest of the bytes it decided on, and a fresh read, must both match the first
  seal. So a write the guard does not see (another process, a helper the agent left running,
  a link swapped in between the check and the write) is caught only when a later gate check
  compares that file, that is, when the file is a reference file of a step checked after
  the write. A write to a sealed file after the last step that lists it was checked is not
  caught. That step was already decided on the sealed bytes, so its verdict stands, but the
  changed file stays on disk. An unseen write to
  another step's file is not caught by the seal either.
- **The claim.** The agent's `done` or `failure` is passed to the gate as the request's claim,
  which the oracle never reads. A `done` without the edit is refuted. A `failure` with the edit
  made is verified.
- **Retries.** The adapter never retries a turn or a step. A reply that decodes to nothing ends
  the step. Running the command again on the same run directory is a retry under
  [The first seal](#the-first-seal): it verifies only if the reference files still match.
- **No live call.** In replay, no model client is built and no key is read. The tests replay
  traces with `fetch` stubbed to throw and check that it was never called.

### The live backend

`--agent real --agent-kind computer-use --model claude-sonnet-5-5 --live --secrets-file <path>
--spend-cap-usd <n> --policy-config <file> --guest-vm <dir>` (`src/planner/live-agent.ts`,
#1224 slice 5a; `src/planner/c1-desktop.ts`, slice 5b-1; `src/planner/c1-guest.ts`, slice
5b-2) runs the same turn loop as replay, with a live model in place of the recorded replies.
Everything after the model's reply is the same code: decoding, the 30-turn budget, the
refused-action rule, the write landing and its guard, and the gate.

**The seam.** The desktop comes through `PlanRunLive` (the fourth argument of `planRunMain`,
the third of `planRunProcess`). `PlanRunLive.guest` is the C1 guest connection: the process
entry (`scripts/myco-plan.ts`) fills it with the real one (`c1ShellGuest`, see
[The guest connection](#the-guest-connection)), and tests fill it with fakes. Slice 5a's test
desktop (`PlanRunLive.desktop`) is the other half of that seam: never the C1 desktop, never
filled by the entry (`test/planner/c1-guest.test.ts` pins that the entry fills `guest` and
never `desktop`), and it refuses `--guest-vm`.

**No seam at all.** `planRunMain` called without a seam refuses `--live` with exit 3 and
`no desktop or guest connection was handed in`. The refusal comes as soon as the agent flags
are checked: by then the command has only checked that `--evidence-root` is a directory and that
`--trace` does not exist. It has not read the plan, an `--approvals` file, a `--recorded`
proposal, the policy config or the key, and nothing has run. Tests in
`test/planner/live-agent.test.ts` pin this:

- an `--approvals` file and a `--recorded` proposal that exist but are not JSON: the answer is
  the no-seam message, not that file's parse error;
- a `--plan`, an `--approvals` file and a `--recorded` proposal that do not exist, one at a
  time: the answer is exactly the no-seam message, not that file's read error. A control hands
  in a desktop with the same arguments and shows each read error does appear once the file is
  read. (A read whose error was swallowed would not show here.)

**From the shell.** The entry passes the guest seam, so a guest run needs `--guest-vm`. With
it missing, the spawned entry exits 3 with exactly
`--live on the C1 guest needs --guest-vm <dir>, the VM folder` and the usage text, prints
nothing on stdout and writes no trace (`test/planner/live-agent.test.ts`). With a VM folder,
the spawned entry gets past the arguments, the plan, the Calc-only check and approval to the
key read; an `ssh` on its `PATH` and the folder's `scripts/vssh` only leave a marker file,
which stays absent, so nothing reached the guest before the key (`test/planner/c1-guest.test.ts`).
There is no stub desktop an operator could select.

**The `execute` tripwire.** `test/policy/actuators.test.ts` counts every `execute` member in
`src/` and `scripts/` (every .ts .mts .cts .tsx .js .mjs .cjs .jsx file), parsed with the
TypeScript compiler, against a reviewed per-file table. The one live `PlanDesktop` it allows is
the C1 desktop in `src/planner/c1-desktop.ts`, classified as policed: it is private to that
module and handed out only inside `policedPlanDesktop` (a pin checks both). It counts:

- a method or method signature;
- a property, including an arrow or function value and a class field;
- a constructor parameter property (`constructor(readonly execute: ...)`);
- a shorthand property;
- a getter or setter;
- any of these with a quoted or computed string-literal name, or a private `#execute`;
- an assignment to `x.execute` or `x["execute"]` with any assignment operator (`=`, `??=`, `||=`,
  `&&=`, `+=` and the rest);
- a module export named `execute` (`export function`, `export const`, `export class`, or an
  export specifier, renamed or re-exported), so a module used as the desktop through
  `import * as` is counted.

It does not see:

- a name built at run time (a variable key, string concatenation, a `Proxy`, `eval`);
- `Object.defineProperty`, `Object.defineProperties` or `Reflect.set`;
- a member copied in from elsewhere: a spread, a mixin, `Object.assign`, or a base class
  declared outside the scan;
- an `execute` declared outside `src/` and `scripts/` (a dependency, `test/`, another package)
  and handed in from there;
- an export by destructuring (`export const { execute } = other`);
- a file with any other extension.

A desktop written in one of those ways can pass the tripwire. The shell refusal does not rely on
it: the spawned-entry test above holds that refusal end to end.

**The model.** The live model is the baseline `createPlanner` from `src/baseline/planner.ts`,
unchanged, on its paid path only. Its prompt is the C1 arm's prompt, and it is written for
LibreOffice Calc ("Edit the open LibreOffice Calc document ..."), with the step's instruction
appended as `Task:`. So live runs suit Calc-style steps until a later change gives the live
backend its own prompt. `--model` must be `claude-sonnet-5-5`, the model that planner calls.
There is no fallback: the planner is built without `ALLOW_FALLBACK`, so a model failure ends
the step `AGENT_FAILED` and never falls back to a local model.

**The key.** The key is read from `--secrets-file` (a `NAME=value` file holding
`ANTHROPIC_API_KEY`) by `readSecretFromFile`, at the point of use: once the plan is approved,
before anything is registered or sealed. It is never read from the environment
(`ANTHROPIC_API_KEY` and `MYCO_ANTHROPIC_KEY_FILE` are ignored) and never passed on a command
line or into a child process. A secrets file that cannot be read, or holds no key, exits 3
with fixed text that quotes neither the path nor any value; no run trace is written and nothing
runs. The scripted and replay paths never read a key and never build a client; a test pins
that, with a secrets file named in the environment.

**The spend cap.** `--spend-cap-usd` is required with `--live`. It is a plain positive dollar
amount with at most six decimals and at most six integer digits (`1`, `0.5`, `12.345678`).
Anything else exits 3: empty, zero, signed, an exponent, hex, padding, a trailing or leading
dot, a leading zero, or an array-wrapped value such as `[1]`. The cap covers the whole run,
not each step: one meter is built when the backend opens and every step's calls book against
it.
Before every model call, the meter reserves the planner's worst-case call (`MAX_CALL_MICROS`,
$0.02024) and refuses the call, without making it, if the spend so far plus that reservation
would cross the cap. A refused call ends the step `AGENT_FAILED`. After each call the meter
books the call's reported cost; a failed call that reports a known cost (a reply cut off at
`max_tokens`) books that cost. A call whose cost is unknown (a failed call that reports none,
or a usage without a cost) books the full reservation. So the cap holds when a call fails or
reports no usable cost. A call that reports a valid usage books what that usage costs, so the
meter is only as accurate as the usage the provider reports: a reply that under-reports its
tokens books less than it cost. The 30-turn budget still bounds the number of calls. A cap below
one reservation makes no call at all.

**Flag errors** (each exits 3, writes no trace, reads no key and runs nothing):

- `--live` with `--replay`;
- `--live` without `--secrets-file`, without `--spend-cap-usd`, without `--agent-kind` or
  without `--model`;
- `--live` with any `--agent` other than `real`, or with no `--agent`;
- `--live` with a `--model` other than `claude-sonnet-5-5`, or an unknown `--agent-kind`;
- `--secrets-file`, `--spend-cap-usd` or `--policy-config` without `--live`;
- a malformed or missing cap (above);
- `--live` without `--policy-config`, or a policy config that is refused (see
  [The C1 desktop](#the-c1-desktop));
- `--live` or `--policy-config` given twice.

**The run trace.** A live run's trace holds
`"agent": {"adapter": "real", "kind", "model", "mode": "live", "spend": {"capMicros",
"spentMicros"}}`, in integer microdollars. On the C1 desktop it also holds `"policy"`: each
step's policy decision log, in the order the steps opened. The log is `myco.policy.log/2`: the
run and step it is bound to, the config's digest and the decision counts. Each decision records
its actuator, opaque policy id, decision and code. It also records (#1334) the action's class
`effect` and the destructive operations it spent, `destructive`.

- **`effect`** is one of `click`, `type`, `key`, `save` (a chord the guest parses as Save:
  exactly Ctrl+S or Meta+S) or `unknown`. It is named by the same parse that judged the action
  (`planDesktopFacts`, `chordEffect`). `unknown` covers an unrecognised chord, a malformed
  action, an engine error and a timeout. An entry is never left out.
- **`destructive`** is what the action charged to the `destructive-limit` budget. A Save that
  was forwarded spends 1. A deny, or a `require-approval` that no human can grant in a plan
  run, spends 0.

So a reader can rebuild the Save budget from the trace. With `max: 2`, two clicks, typed text
and three Saves read `click` 0, `click` 0, `type` 0, `save` 1 (spent 1), `save` 1 (spent 2),
then `save` 0 `deny POLICY_DESTRUCTIVE_LIMIT`. The fields are closed values and integers. The
log holds no key and nothing the agent sent: no typed text, no chord, no coordinate and no path.
`docs/policy/guardrails.md` ("In the plan run's trace") has the full list.

On the C1 desktop the trace also holds `"guest"` (#1339): each step's guest log, in the same
order. The log is `myco.planner.c1-guest-log/1`: the run and step, and per forwarded action

- `actionSeq`, the policy log's number for the same action. The action's class is not repeated:
  it is the policy log's `effect` at that `actionSeq` (`save` for a Save chord);
- `metaSentAsCtrl` (a key only; null for a click or typing): whether its Meta was sent as Ctrl;
- the delivery `outcome`, `deliveryMode` and `escalated`;
- `copy`, the working copy read back after the action against the copy as staged: `seed`,
  `changed` or `unknown`;
- `documentModified`, Calc's UNO modified flag after the action, null when that read fails
  (which never halts or fails the run);
- `cua` (#1344): each Cua attempt's answer as closed codes, the background attempt and then the
  foreground escalation if there was one: `isError`, `code` (`background_unavailable`,
  `background_occluded`, `background_uipi_blocked`, `tool_invocation_failed`, `other`),
  `effect` (`applied`, `unverifiable`, `refused`, `other`), `path` (`pixel`, `key_events`,
  `key_events_fg`), `eventKind` (`key_combo` when Cua parsed the key as a chord, or `other`),
  `foregroundRestored` and `verified`; null when the channel gave none it could check. Beside
  `code: "other"` only, `unlistedCode` (#1406) keeps the code Cua sent, lowercased, every
  character outside `a-z0-9_` replaced by `_`, at most 48 characters. On an error answer only,
  `note` keeps Cua's message text, non-printable characters replaced by spaces, whitespace
  collapsed, at most 160 characters. Both are for the operator: they live only here, in the
  guest log, and the agent's reply stays the closed outcome code;
- `windowsBefore` and `windowsAfter` (#1344; a key only, else null): Cua's window list just before
  the key and right after Cua answered: whether the Calc window the run drives is listed, the
  number of other Calc windows (a dialog) and other windows, the kind listed first, and the kind
  Cua marks as the foreground window (`unknown` when its entries carry no such flag). Null when
  the list cannot be read, which never halts or fails the run. A list Cua refused (an error
  answer, #1406) is `{refused}` instead: the refusal as one `cua` attempt class, with its
  `code`, any `unlistedCode` and its `note`, checked the same way. It is still no list: the save
  check treats it as null. Like the attempts' fields, it is for the operator only;
- `saveTaken` (#1344; a Save chord only, else null): whether the Save took. It is judged when
  Calc's flag read `true` just before the Save, or when it read `false` while an edit typed in
  the step (a `type_text` or a printable key) was still pending. So `saveTaken: false` with
  `documentModified: false` is a pending-edit Save that did not take. Null when the Save was not
  judged: no edit pending with the flag `false`, or no flag reading before it. See "The save
  check" below.
- `foreground` (#1350; a foreground escalation only, else null): `verified`, whether Calc's
  window was raised by its handle and found holding the foreground before the key was sent, and
  the window holding the foreground at the key (`atChord`) and right after Cua answered
  (`after`), each as `kind` (`target`: the Calc window the run drives; `calc`: another window of
  Calc's pid, a dialog; `other`; `none`) and `windowClass` (`calc-frame`, `calc-other`,
  `console`, `other`, `none`), or null when it could not be read. No handle, pid or title is
  kept. See "The foreground escalation" below.
- `keyTrace` (#1359; a foreground `press_key` only, else null): what myco-agent saw around the
  key, closed codes and counts only. `events`: the key events the guest's input system
  processed from just before the key to just after Cua answered, in order, at most 32, each
  `{key, down, injected}` with `key` one of `ctrl`, `shift`, `alt`, `win`, `key` (the key's own
  key) or `other`; `overflow` counts the rest. `modsBefore` and `modsAfter`: the modifiers held
  just before and after. `caretBefore` and `caretAfter`: whether the foreground thread showed a
  system caret. `cellBefore` and `cellAfter`: the active cell over UNO as `{kind, length}`
  (`empty`, `value`, `text`, `formula`, `range`, `none`; the shown text's length), and
  `cellSame`, whether its content is unchanged (compared by digest on the host; no digest or
  text is logged). `screenshot`: the guest path of a screenshot myco-agent saved after the key,
  under `C:\myco\plan-shots\<runId>\`. `modifier`: the verdict (see "The key trace" below).
  `editPending`: whether the host had a typed edit pending in the cell editor at the key.
  `modifiedBefore` and `modifiedAfter`, `cellMoved`, `focusBefore` and `focusAfter`, and
  `arrival` (#1344): see "The key trace" below. Any reading that failed is null. `effectSeen`
  (#1410): whether the trace shows the chord's own effect with the hook having recorded no event
  (#1436), see "A chord the hook cannot see, judged by its effect" below.

### The agent's decisions (#1430)

The policy and guest logs record what each action did. They do not record what the agent
decided at each turn, or what it was shown. In C1 runs r15 and r16 the agent saved the right
edit and then never claimed `done`, and the trace could not say why. So on the C1 desktop the
trace also holds `"decisions"`: each step's decision log, in the same order as the policy and
guest logs. The log is `myco.planner.agent-decisions/1`: the step, and per turn (one model reply
each, in order)

- `turn`, from 1;
- `kind`, what the reply decoded to: `click`, `type_text`, `press_key` (`other-action` for any
  other tool a model seam returns), the claim `done` or `failure`, or `undecodable` (no decision:
  the step ends there, AGENT_FAILED);
- `textLength` (a `type_text` only, else null): the typed text's length in UTF-16 code units.
  Never the text;
- `actionSeq` (an action only, else null): the number the action has in the policy log and, if it
  was forwarded, the guest log. Join on it for the action's class (the policy log's `effect`,
  `save` for a Save chord), its policy decision and its delivery. The n-th action decision of a
  step is `actionSeq` n, because every decoded action is handed to the policed desktop, whose
  guard numbers every action it judges, refused ones included;
- `shot`: the screenshot the model was shown that turn, as `{sha256, bytes, mimeType}` of the
  decoded image. Never the image;
- `inputCode` (#1434): the closed code the turn's input carried, `SAVE_TAKEN` or null. See "What
  the agent is told" below;
- `undecodableReason` (#1441, an `undecodable` turn only, else null): why the reply decoded to
  nothing, from a closed list (`UNDECODABLE_REASONS`, `src/baseline/planner.ts`). See "Why a
  reply was undecodable" below.

The log holds no reply text, no typed text, no key, no coordinate and no path. A turn whose model
call halted the run (a harness fault, such as a refusal or a cut-off reply) gave no decision and
is not logged. Recording changes nothing the agent is shown or told.

#### Why a reply was undecodable (#1441)

C1 r19 ended `two-edits` on an undecodable reply, and the trace could not tell a model mistake
from a decoding gap. The reason names the decoder's refusal point, never the reply. Each refusal
point maps to exactly one reason; the checks run in this order, and the first that matches wins.

| Reason | Refusal point | Routes |
|---|---|---|
| `no-text` | the response carried no text reply (no text block, or not a string) | API |
| `too-long` | the reply is over 4096 characters | API, subscription |
| `credential-echo` | the reply carries the API key, as text or in a decoded key or argument | API |
| `empty` | `JSON.parse` refused, and the reply is empty or whitespace only | all |
| `markdown-fenced-json` | `JSON.parse` refused, and a Markdown code fence in the reply holds JSON | all |
| `multiple-objects` | `JSON.parse` refused, and the reply holds two or more JSON objects | all |
| `json-with-prose` | `JSON.parse` refused, and the reply holds one JSON object with other text around it | all |
| `not-json` | `JSON.parse` refused, and none of the three above | all |
| `json-not-object` | JSON, but not an object: an array, a string, a number, `true`/`false` or `null` | all |
| `json-claim-refused` | an object with a `claim` key that is not exactly `{"claim":"done"}` or `{"claim":"failure"}` | all |
| `json-tool-unknown` | an object whose `tool` is present and is not `click`, `type_text` or `press_key` | all |
| `json-unknown-shape` | an object with neither a `claim` nor a `tool` key | all |
| `json-action-refused` | `pixelAction` refused the shape: other top-level keys, a coordinate missing, not finite or negative, or the wrong number of arguments | all |
| `json-text-refused` | `pixelAction` refused a `type_text`'s text: not a string, or over 256 characters | all |
| `json-key-refused` | `pixelAction` refused a `press_key`'s key: not 1 to 32 of `[a-z0-9+_-]` | all |
| `other` | anything else: a model seam that gave no listed reason, or a refusal past the checks above (`pixelAction`'s purity check, which a reply cannot reach once they pass) | all |

"All" is the API route (`createPlanner`), the subscription route (`subscriptionReplyDecision`) and
replay (`decisionFromReply`, which has no length limit). On the subscription route a call with
no result text reads as `empty`. The reason is observation only: every route accepts and refuses
exactly the replies it did before, what the agent is shown and told is unchanged, and a reason a
model seam returns is kept only if it is on the list (anything else is logged `other`).

### What the agent is told (#1434)

Each turn, both model routes send the screenshot and one text: the planner route's prompt
(`PLANNER_PROMPT`, `src/planner/real-agent.ts`), then `Task: ` and the step's instruction, then
any closed code on its own line (`turnText`, `src/baseline/planner.ts`). `PLANNER_PROMPT` is the
C1 API arm's `PROMPT` with "and close " removed ("Save it." for "Save and close it."): the C1
policy refuses every close chord, and C1 runs r15 to r17 saved the right edit and never claimed
`done`. The C1 API arm's `PROMPT` is unchanged and frozen.

The one code is `SAVE_TAKEN`. The turn right after a Save the C1 desktop judged taken (the guest
log's `saveTaken: true`) carries it; no other turn does. A Save that was not judged taken
(`saveTaken` false or null) sends nothing, and so does every other route: replay, the scripted
agent and the baseline arms. A code is a fixed word: never prose, a file's contents, a cell value,
or anything the gate or the oracle decides. The decision log records it as `inputCode`.

The trace also holds `"afterSaveShots"`: the screenshot the agent was shown at the turn right
after each Save chord it sent (the policy's `save` effect: a key chord; a Save by menu click is
not detected), kept on the host next to the trace, in `<trace file>.after-save/`, as
`<stepId>-after-<actionSeq>.png` (`.jpg` for a JPEG). Each record has the step, the Save's
`actionSeq` (`afterActionSeq`), the image's `sha256`, `bytes` and `mimeType` (the same
identity as the decision log's `shot` for the turn that was shown it), a `result` and the `file`,
relative to the trace's directory, or null. `result` is `kept`; `over-size-cap` (an image over
4 MiB, `C1_AFTER_SAVE_SHOT_MAX_BYTES`); `over-count-cap` (the run already kept 16,
`C1_AFTER_SAVE_SHOTS_MAX`); `not-written` (the host write failed, the directory is not the
run's own, or something already exists at the file's path); or `no-dir`. Keeping a screenshot is
an observation for the operator: it never halts or fails the run, and the exit and outcome are
the same whether or not it was kept.

The images stay in the run's own directory. `<trace file>.after-save` is made if it is missing,
and an image is written into it only if it is a real directory, not a symlink, whose real path
is its own name under the real path of the trace's directory. A symlink there is refused, wherever
it points: outside the run, inside the trace's directory, or nowhere (dangling). A file in its
place cannot be made a directory. Each of these leaves every Save's record `not-written` and
writes nothing anywhere. The image file is created new (it must not exist), so an existing file
at its path, or a symlink there (to a file elsewhere, or dangling), is never written through:
the file or its target is left as it was, and the record is `not-written`. A Save that ends the step (a halt, or the policy's refusal) is followed by no
screenshot, so it has no record.

The guest's own screenshot after a foreground key (`keyTrace.screenshot`) stays on the guest,
under `C:\myco\plan-shots\`; it is taken by myco-agent, not shown to the agent.

### Keys as Cua takes them (#1344)

Cua's `press_key` takes one key name in `key` and the modifiers in a separate `modifiers` array
(`ctrl`, `shift`, `alt`, `win`); the schema is pinned in
`test/baseline/fixtures/cua-press-key-schema.json`. Key probe 3 found the harness sending
`key: "ctrl+s"`, which Cua's foreground path typed as a plain `s`. So the Cua channel now sends a
chord as `{key: "s", modifiers: ["ctrl"]}`, on the background attempt and the foreground
escalation alike, and a named key by Cua's name (`enter` as `return`). Meta sent as Ctrl (#1339)
reaches Cua as `modifiers: ["ctrl"]`. A key Cua cannot express halts `guest-key-unmapped`
before anything is sent.

A chord with Ctrl, Alt or Win is sent without `x`/`y`: in Cua's schema a point means "click
there, then send the key", and a click before a chord can move the cell or end an edit before
the chord arrives. A plain key and a Shift-only chord keep the point, as before.

### The key trace (#1359)

In run `c1-live-001-r10` a foreground `ctrl+s` went to Calc's own verified frame, Calc's flag
was set, no dialog was up, and Calc did not save. What Cua's foreground path injects is not in
this repo. So around each foreground key the plan run asks myco-agent to trace the guest's key
input (`key_trace`, a low-level keyboard hook that sends nothing), and reads the active cell
before and after. The `modifier` verdict is judged at the first key-down of the key's own key:
`held` (exactly the modifiers the key needs), `dropped` (one missing: Ctrl+S arrived as `s`),
`extra` (another one held too, including a plain key that arrived with one held: `s` with a
stuck Ctrl is Ctrl+S to Calc), `none-needed` (a plain key with none held, or with no key-down
seen, no trace or no reading), `hook-saw-none` (the hook saw no key-down of the key; #1344
renamed it from `no-key-events`), or `unreadable` (no trace, or no reading of the modifiers
held before the key). The modifiers a key needs are the ones it names plus a capital letter's
implied Shift: `A` needs Shift, so it can be `held`, `dropped`, `extra`, `hook-saw-none` or
`unreadable`, never `none-needed`.

`hook-saw-none` does not mean nothing arrived. Key probe 3 (#1344) recorded 0 hook events for
keys that visibly landed: Cua's foreground path posts keys to the window, and the hook never
sees a posted key. So the trace also reads, before and after each foreground key, effects that
a delivered key leaves whether or not the hook saw it: Calc's modified flag (`modifiedBefore`,
`modifiedAfter`), the active cell's address (`cellMoved`, by digest), and the UI Automation
control type of the focused element (`focusBefore`, `focusAfter`, a number in 50000-50040),
beside the caret and the cell digest it already read. The record's `arrival` sums them up:
`hook-saw-key` (the hook saw the key's own key-down), `effect-seen` (the hook saw nothing, but
the flag, cell, address, focus or caret changed: delivered, whatever its effect), `no-effect-seen`
(every reading was taken and none changed: not delivered, or delivered with no visible effect),
or `unreadable` (some reading is missing and none changed). `arrival` is observation only: it is
logged and it never lifts or adds a halt. A chord whose `modifier` is `hook-saw-none` still
halts `guest-chord-unverified` unless it is a Save that took, or the hook recorded no event at
all and its own effect was read (`effectSeen: true`, below).

Only a Save that took (`saveTaken: true`) verifies a key's effect whatever the trace says; it
never halts. Otherwise, after the key is logged, the checks run in this order:

1. `dropped` or `extra`, on any key with a needed modifier (a capital's implied Shift
   included: `A` seen without Shift is `dropped`) or on a plain key (`extra`): halt
   `guest-chord-modifiers-wrong`.
2. A Save seen not to take (`saveTaken: false`) with no Calc dialog listed before it: halt
   `guest-save-not-taken` (#1344, #1348).
3. A key that names a modifier itself (`ctrl+z`, `shift+tab`; not a plain key or a capital's
   implied Shift), delivered in the foreground, whose verdict is `unreadable`, or
   `hook-saw-none` with its own effect not counted (`effectSeen` is not `true`: it is `true`
   only when the hook recorded no event at all, below), or whose trace
   record was off the closed lists: halt `guest-chord-unverified` (#1361, #1410, #1436). The
   harness cannot say Calc got the key the policy judged.

Anything else goes on as the agent's action: a `held` chord, a `none-needed` plain key, a
capital letter that is `held`, `hook-saw-none` or `unreadable`, a plain key or a capital whose
trace record was off the closed lists (neither names a modifier, so check 3 does not apply), a
key delivered in the background (no trace), and a `held` Save seen not to take with a Calc
dialog listed before it (logged `saveTaken: false`). Whether the cell was being edited or
committed changes none of this directly: it only decides whether a Save is judged at all,
through the pending edit (a Save with the flag false and no edit pending stays `saveTaken: null`).

### A chord the hook cannot see, judged by its effect (#1410)

The hook is blind to some keys that land (key probe 3, #1344; key probe 4, #1409), so a correct
Ctrl+Z used to halt `guest-chord-unverified`. Since #1408 a Save is judged by its effect (the
working copy and Calc's flag). A chord that names a modifier now counts as delivered when the
hook saw it `held`, or, only when the hook recorded no event at all, when the trace shows an
effect that the chord has and that the same key with a named modifier dropped cannot have. It
reads only what the trace already takes: the cell and Calc's flag are read before the key
(before the foreground raise and the trace's start; the modifiers held are read at the start)
and right after Cua answers. The record keeps the result as `effectSeen`: `true` (seen, and
the hook recorded no event), `false` (the chord has an effect rule and it was not seen, or the
hook recorded an event; a missing reading counts as not seen), or `null` (the chord has no
effect rule). Only `true` lifts
the halt, and only for `hook-saw-none`. It never overrides `dropped` or `extra`, which the hook
saw go wrong, and a trace record off the closed lists has no readings, so it still halts.

The effect may lift the halt only when the hook recorded no event at all for the key (#1436). The
effect rule exists for one case only, a hook that is blind: key probes 3 and 4 showed that a
blind hook records no event at all for a delivered foreground key (Cua posts the key, modifiers
included, and the hook never sees a posted key). Any recorded event means the hook was not
blind, and the hook-based verdicts decide alone, exactly as before #1410. That covers the key's
own events, another key's (`other`), and any modifier's, down or up, injected or not. A key
seen going down with Ctrl is another chord whose effect a rule can accept (Ctrl+Y is a redo;
Ctrl+X and Ctrl+V change the cell; Ctrl+A leaves a range; Ctrl+I and Ctrl+U set the flag), and so
is a plain Enter, which commits and moves the cursor (#1436 round 2, G1).

The effect also counts only when the trace read the modifiers held and they are the chord's own
(#1436 round 1 F1). Calc gets the key with every modifier held, so an extra one makes it another
chord, whose effect can be the one the rule reads: Ctrl+Z with Shift held is Ctrl+Shift+Z, a
redo, and Ctrl+Y with Shift held is Ctrl+Shift+Y, Calc's Repeat, which writes into the active
cell. So `effectSeen` is `false`, whatever Calc showed, unless all of these hold:

- the hook recorded no event: `events` was read and is empty, and `overflow` (events past the
  cap) was read and is 0;
- the modifiers held were read when the trace started (`modsBefore`) and after Cua answered
  (`modsAfter`), and neither holds one beyond the chord's own (Ctrl; a Meta chord is sent as
  Ctrl). `modsAfter` is needed too: a modifier pressed after the start reading and still held
  at the stop one reached the key, and shows only there. A correct chord's own Ctrl may show in
  either;
- the effect in the table below was read.

An `unreadable` chord (no trace, or no reading of the modifiers held before the key) is never
lifted, whatever its effect. A chord the hook judged (`held`, `dropped`, `extra`) logs
`effectSeen: false` too: its hook recorded events, so the effect is not what decides it.

Every chord the C1 policy allows that names a modifier (`src/policy/chord.ts`; a Meta chord is
sent to Windows as the Ctrl chord, `c1GuestKey`, and judged as that):

| Chord | Verified by | The effect read | Why the key with a modifier dropped cannot show it |
|---|---|---|---|
| Ctrl+S | the save check | the working copy changes, or Calc's flag clears (#1344, #1408) | (the Save rule above) |
| Ctrl+Z, Ctrl+Y, Ctrl+X, Ctrl+V | `cell` | one cell selected before the key, and the active cell's content or its address changed (an undo moves the cursor back to the cell it reverted; a paste can leave a range selected) | with Ctrl dropped the key is a plain letter, which only opens the cell editor: the cell keeps its content and address until a commit (key probe 4's `x`: flag false to false, the cell unchanged) |
| Ctrl+A | `selection` | one cell selected before, a range after | a plain `a` selects nothing |
| Ctrl+B, Ctrl+I, Ctrl+U | `modified` | Calc's flag false before, true after | a plain letter in the cell editor leaves the flag false (key probe 4's `x`) |
| Ctrl+C | hook only | none: the harness has no clipboard reading | |
| Ctrl+Shift+Z | hook only | its effect is Ctrl+Z's | Shift dropped is Ctrl+Z, an undo |
| Ctrl with an arrow, Home, End, PageUp or PageDown; Ctrl+Shift with an arrow, Home or End | hook only | the cell moves | the plain key moves the cell too, and the address is only a digest |
| Ctrl+Backspace, Ctrl+Delete | hook only | | the plain key edits or clears the cell too |
| Every Shift-only chord (Shift+Tab, Shift+Enter, Shift with an arrow, Shift+Space, Shift with a letter, ...) | hook only | | Cua clicks the model's point before a Shift-only chord (#1408 rule 2), and that click alone can change the cell and the selection |

A chord whose effect cannot be confirmed still halts. Delivery is never inferred from the
absence of an error, nor from `arrival`. The effect counts only when the hook recorded no event
at all and the modifiers-held readings were taken and show only the chord's own; when the hook
recorded any event, or a reading is missing or shows another modifier, the effect does not
count (above). The readings are taken once, right after Cua
answers: an effect Calc shows only later reads as not seen, and the run halts.

### The foreground escalation (#1350)

Cua refuses a key chord on Calc's window in the background (`background_unavailable`) and the
desktop retries it once in the foreground. A foreground key goes to whichever window holds the
foreground when it arrives. In run `c1-live-001-r8` myco-agent's own `python.exe` console sat
over Calc, the Save was reported delivered, and Calc never saw it. So before the foreground
retry, the plan run asks myco-agent (`foreground`, which runs in the interactive session and
sends no key) to raise the Calc window the run drives, by its handle, and reads the foreground
back. The key is sent only when Calc's window, or Calc's own dialog in front of it, holds the
foreground. Otherwise the key is not sent and the run halts `guest-foreground-unverified`, with
the action logged and its `foreground` record (`verified: false`). An agent on the guest that
predates the `foreground` op halts the same way at the first escalation: deploy the agent tree
from this repo before a live C1 run. A Save that reached Calc's window and still did not take
halts `guest-save-not-taken`, as before.

It holds no key and nothing the agent sent. Calc sets its modified flag only when a cell edit
is committed (Enter, Tab, or a Save that reaches Calc, which commits first); text still in the
cell editor leaves it false. So `documentModified: false` after a `type_text` is also what a
healthy run reads, and proves nothing. What the log decides:

| Reading | What it proves |
|---|---|
| `documentModified: true` on any action | the edit reached the document |
| on a `save` action: `documentModified` false before, `true` after, with `copy: seed` | the Save reached Calc (only it could commit the pending edit) and nothing was written, for example a dialog |
| `copy: changed` | a write landed |

What it cannot separate: "the typing was lost, and the Save rewrote the unedited document" and
"the edit was pending, and the Save chord never reached Calc" both read `documentModified:
false` and `copy: seed` on every action, whenever Calc's rewrite of the unedited copy leaves
its bytes equal. So does "an edit committed with Enter, then a Save
that never reached Calc" against "the same Save reaching Calc and stopping at a dialog" (both
`true`, `seed`). Telling a write of equal bytes from no write needs the file's write time, and
no guest-agent op returns it (`read_file` returns the bytes; their size adds nothing to the byte
comparison). Calc rewrites a `.csv` on a Save even when the document is unmodified: a local
LibreOffice 24.2 (Linux) run with `WarnAlienFormat=false` moved the file's mtime, and, launched
with this command's argv and profile on a `documentCsv` seed, changed its bytes too (Calc
quotes the text cells). On such a build the first case of the pair reads `copy: changed`, and
`copy: seed` after a Save means no Save wrote at all. The guest's own build is unconfirmed, so
that reading still needs the coordinator's manual guest read of the working copy's mtime with
no reset, as r5 and r6 had.

**The save check (#1344, run c1-live-001-r7).** In r7 a Ctrl+S was reported `delivered` through
the foreground escalation on a document Calc had flagged modified, with no dialog on screen, and
Calc never saved. So after every Save chord on a document whose flag read `true` just before it,
the desktop reads the working copy and the flag again, up to 10 more times 500 ms apart, until
the copy changes or the flag clears (`saveTaken: true`). If neither happens (`saveTaken: false`):

- with no other Calc window listed before the Save, the key was reported delivered and the Save
  did not happen. That is a delivery fault, never the agent's: the run halts `HARNESS_HALT`
  with `guest-save-not-taken`, and nothing of the action lands. With no window list at all, a
  dialog is not known to be up, and the run halts the same way;
- with another Calc window listed before it (a dialog the agent or Calc opened, which takes the
  key), the Save is logged not taken and the step goes on.

A Save straight from the cell editor is judged too. Calc keeps typed text in the cell editor
with the flag `false` until a commit, and a Save that reaches Calc commits the edit and writes
it, so it has something new to write. So a Save whose flag read `false` is judged the same way
while the step has a pending edit: a delivered `type_text`, or a delivered `press_key` of one
printable character or Space with Shift at most (in Calc a character key on a selected cell
starts the same cell-editor edit), with no committing key since (Enter, Tab or Escape, with
Shift at most; a Save that took also clears it). `delivered` and `delivered-stalled` both count.
Other keys (arrows, F2, Backspace, any chord with Ctrl, Meta or Alt) start no pending edit, and
a click does not end one. There a `false` flag proves nothing, so the Save takes only when the
copy changes from the last read-back, or the flag reads `true` and then clears.

That clicking another cell commits the edit and sets the flag (so that the first rule covers
that Save) was asserted in #1341, not measured. The check does not rely on it: a click leaves
the edit pending, since a click on a toolbar or a scrollbar does not commit, and in a formula a
click on another cell inserts a reference instead.

A Save with no edit pending and the flag `false` is not judged (`saveTaken: null`): the bytes
may or may not change (re-quoting on the first Save, identical after), so the log cannot tell.
That covers a Ctrl, Meta or Alt chord whose modifier the delivery dropped (r7's fault): Ctrl+Z
sent as `z` types a `z` into the cell, but the host reads the same `delivered`, the same flag
and the same copy as for a Ctrl+Z that arrived whole, so it cannot count that edit pending
without also judging every unedited Save after a faithful Ctrl+Z or Ctrl+A. With an edit
already pending, such a chord ends nothing and the Save is judged. Nor is a Save with no flag reading before it
(N1): it fails open, as before this check, while a missing window list fails closed. The
policy's destructive count is unchanged: the Save chord was sent, and it is counted once.

The replay and
scripted traces are unchanged: tests pin their bytes against hashes recorded with origin/main's
command.

**Trust boundaries.** They are the replay adapter's (above). The desktop reports writes and
never writes the evidence; every write lands through `landWrites` under the approved
registry's write guard; the backend never seals and never decides; the model's claim is passed
to the gate, which never reads it.

**No live call in tests.** The tests (`test/planner/live-agent.test.ts`) build the live model
from a temp secrets file holding a dummy value with the shipped factory (`liveModelClient`),
over a canned stand-in for the Messages API passed through the client seam, and act on a fake
desktop that reports writes. Some tests also put a different dummy value in
`ANTHROPIC_API_KEY`; in the ones that make requests, every request must carry the secrets
file's value. The global
`fetch` is stubbed to throw and is checked never to have been called.

### The subscription route

`--agent real --agent-kind computer-use --model claude-sonnet-5-5 --live --model-route
subscription --policy-config <file> --guest-vm <dir>` (`src/planner/subscription-agent.ts`,
#1224; lead ruling outer-20261212T0535Z-trackv-A) runs the same turn loop as the API route on
the operator's Claude subscription, at $0 Anthropic API: one headless Claude Code call per turn.
Everything after the model's reply is the same code as above: decoding (`decisionFromReply`,
with `createPlanner`'s 4096-character limit; a test checks the two decoders agree on a set of
replies), the 30-turn budget, the refused-action rule, the write landing and its guard, the C1
desktop and its policy, and the gate.

**Chosen only by the flag.** `--model-route subscription` is the one value. The route is never a
default and never inferred from the environment: `--live` without the flag is the API route
above, byte for byte (its flags, refusals, trace and tests are unchanged).

**The transport** is the TIF-268 hcu+shell arm's (`src/baseline/hcu-shell-live/planner.ts`),
imported, not copied: `openSubscriptionTransport` (the preflight, the child environment, the
spawn, the deadline) and `readPlannerCall` (the `apiKeySource` check, the model check, and the
myco-gate arm's one classifier in `subscription-faults.ts`). Only the prompt and the decoder are
this route's: the user message is the C1 prompt with the step's instruction as `Task:`, exactly
what `createPlanner` sends, and the transport's "a clean result with no decision that names a
quota, billing or auth fault halts" rule is asked of the C1 decoder.

**No key.**

- No key is read, from a file or the environment. `--secrets-file` is refused (exit 3) with
  `--model-route subscription reads no key: --secrets-file is refused`, before the file is
  opened.
- Any API-key or other-provider variable set in the environment (`API_CREDENTIAL_NAMES` in
  `src/pilot/claude-cli.ts`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
  the Bedrock, Vertex and Foundry switches, `MYCO_ANTHROPIC_KEY_FILE` and the rest) refuses the
  route by NAME (`subscriptionPreflight`; no value is read), at the arguments, before the plan,
  approvals or policy config is read: exit 3, `--model-route subscription refused:
  api-key-path-configured: API-path variable(s) configured: <names> (names checked, values never
  read)`. The transport asks the same check again when it is built.
- The child `claude` gets only the allowlisted names (`HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`,
  `TERM`, `TMPDIR`) plus `CLAUDE_CODE_MAX_OUTPUT_TOKENS=1024`. Each call runs in its own fresh
  empty working directory, which is removed after the call (on a halt, a retry or a timeout
  too). The shell builds this seam in `scripts/myco-plan-subscription.ts` and hands it in only
  when `--model-route` is given (a test drives `scripts/myco-plan.ts` with and without the
  flag). Of the environment only its NAMES and the allowlisted names' VALUES cross into
  `src/planner` (`SubscriptionEnv`); a seam that passes any other value, or a malformed one,
  refuses the route (exit 3, `--model-route subscription refused: the subscription seam passed
  an environment that is not names plus allowlisted values; nothing ran`). The guest path
  (`scripts/myco-plan.ts`, `src/planner/cli.ts`, `src/planner/subscription-agent.ts`) never
  reads the environment, so the guest's agent token is never read from it.
- Every call must report `apiKeySource: "none"` on the CLI's own `system/init` event, and the
  model it ran must be `claude-sonnet-5-5`; otherwise the run halts.

**No spend meter.** `--spend-cap-usd` is refused (exit 3) with `--model-route subscription
meters no per-call spend: --spend-cap-usd is refused`: nothing is billed per token on the
subscription, and a cap that meters nothing would read as a bound it is not. The 30-turn budget
still bounds the calls per step; the trace records calls and tokens.

**Flag errors** (each exits 3, writes no trace, reads no key and spawns nothing):

- `--model-route` with any value other than `subscription` (another route name, a different
  case, padding, an array-wrapped or JSON value such as `[subscription]`), or empty, or twice;
- `--model-route` without `--live` (with `--replay`, with a scripted agent);
- `--secrets-file` or `--spend-cap-usd` with the route;
- a `--model` other than `claude-sonnet-5-5`, an unknown `--agent-kind`, no `--policy-config`;
- `planRunMain` called without the `PlanRunLive.subscription` seam:
  `--model-route subscription: no headless Claude Code spawn was handed in; ...`, before any
  input file is read (and with no seam at all, the `--live` no-desktop refusal above);
- an API-path variable in the environment (above).

**Halts are harness faults.** Every route fault halts the run with its own code and exit 11
(`HARNESS_HALT`), never an agent outcome (CLAUDE.md section 6): the trace's `outcome` is null,
its `refusal` is `{"stage": "model-route", "code", "stepId", "detail"}`, and the rounds and
verified steps before the halt stay. A halted model makes no further call. The codes:
`planner-api-key-path`, `planner-auth-source-unknown`, `planner-model-mismatch`, `planner-auth`,
`planner-billing`, `planner-usage-limit`, `planner-fault-unknown` (the transport's halts);
`planner-timeout` (a call past 180 s, killed), `planner-spawn-failed`, `planner-error-result`,
`planner-transport-error` (per-call failures, which the hcu+shell arm counts per trial and this
route halts on); `planner-rate-limit` (below); `planner-refusal` (`stop_reason: "refusal"` on
the result or an assistant event, whatever the reply decodes to); `planner-output-truncated`
(`stop_reason: "max_tokens"` on the result or any assistant event, or output tokens above the
1024 ceiling, whatever the reply decodes to and before any decision is executed: a cut-off,
which `src/baseline/planner.ts` already rules is not an answer and throws on); and, for a reply
that decodes to no decision, `planner-output-truncated` also at exactly the ceiling,
`planner-output-unmeasured` (no readable output-token count) and `planner-stop-reason-unknown`
(a stop reason other than `end_turn` or `stop_sequence`); `planner-input-unbuildable` (the
stream-json user message could not be built from the screenshot, so no call was made: the
harness built it, not the agent); an unexpected failure halts `planner-fault-unknown`. Only a
clean, complete call is the agent's turn: a reply that decodes to a decision is executed when it is at or under the ceiling without `max_tokens`, and with any
other stop reason (`pause_turn`, an unknown one), as the reference planner returns it; it is
also executed with no readable usage, where the reference planner refuses it because its spend
cannot be verified (a listed difference below; the output-token count is read on its own, so a
count above the ceiling still halts when another usage field is unreadable, and any number above
the ceiling counts, a fraction, 2^53, 1e21 or Infinity included); a reply that
decodes to no decision, ended `end_turn` or `stop_sequence` (or with no stop reason) under the
ceiling, ends the step `AGENT_FAILED` (exit 8), as on the API route.
What the real CLI emits at the ceiling has not been seen yet (it needs a live call): the first
real run records a fixture.

**In-task relaunches.** One: a transient 429, 529 or overload is retried on the SAME turn (the
same screenshot and instruction) after 30, 60 and 120 seconds, at most 3 retries in the whole
run; then the run halts `planner-rate-limit`. A retry spends no turn of the step budget and adds
a call; the trace counts both (`calls`, `transientRetries`), so a run with retries is visible as
one. Nothing else is retried, and a halted run is never resumed: a re-run is a new run under
[The first seal](#the-first-seal).

**The run trace.** A subscription-route trace holds `"agent": {"adapter": "real", "kind",
"model", "mode": "live", "route": "subscription-headless-claude-code", "likeForLikeWithC1ApiArm":
false, "subscription": {"requestedModel", "servedModels", "apiKeySource": "none", "calls",
"transientRetries", "promptTokens", "completionTokens", "halt"}}` (plus `"policy"` and
`"guest"` on the C1 desktop), and no `spend`. `servedModels` is every model the CLI's
`system/init` event reported on a call that passed the subscription auth check: a clean call,
or the call that halted
`planner-model-mismatch` (so that halt names the model that ran); only a short id is recorded.
stderr adds one line after the exit line: `myco plan run: model route
subscription-headless-claude-code, model <served model>; not like-for-like with the C1 API arm`.
An API-route trace is unchanged and carries no `route`: `traceModelRoute` reads a live trace
without one as `api-messages`.

**Not like-for-like with the C1 API arm.** `comparableWithC1ApiArm(trace)` answers comparable
only for an API-route live trace; a subscription-route trace, a replay, a scripted run and
anything malformed or with an unknown route are refused with the reason. Anything that sets a
plan run beside the C1 API arm must ask it first. Today nothing in the repo does:
`scripts/c1-arm-report.ts` reads only the C1 sweep's own ledger and rows (`BaselineRow`), never
a `myco.planner.run-trace/1`. The one other reader is the viewer's `viewer/src/data/plan-run.ts`,
which shows the bundled example's per-step verdicts, ignores `agent`, and compares nothing with
the C1 arm; no script or module in `src/` or `scripts/` reads one.

**Differences from the API route** (`SUBSCRIPTION_ROUTE_DIFFERENCES`; a test checks each line
below is that constant's text):

- transport: one headless Claude Code call per turn on the Claude subscription (claude -p --input-format stream-json --output-format stream-json --verbose, the hcu+shell arm's PLANNER_ARGV), where the API route makes POST /v1/messages calls with a key from --secrets-file
- prompt: the user message is the API route's, byte for byte (the planner route's PLANNER_PROMPT, then the step instruction as Task:, then SAVE_TAKEN on its own line on the turn after a taken Save); but Claude Code adds its own default system prompt, which the API route does not send
- model id: both request claude-sonnet-5-5; this route also checks the model the CLI reports on its system/init event on every call (planner-model-mismatch halts), which the API route does not read back
- output ceiling: 1024 tokens on both, set here by CLAUDE_CODE_MAX_OUTPUT_TOKENS in the child's environment, on the API route by max_tokens. A reply flagged as cut off is a harness fault on both, whatever its text decodes to, but they end differently in plan run: the API route's planner throws on stop_reason max_tokens and on output tokens above the ceiling, and plan run ends that step AGENT_FAILED (exit 8), its bucket for every failed call; this route halts planner-output-truncated (exit 11, no outcome) when a reply carries stop_reason max_tokens on its result or any assistant event, or reports output tokens above the ceiling, before any decision is executed. A decided reply at exactly the ceiling without max_tokens is the agent's decision on both; a reply with no decision at exactly the ceiling also halts here (the API route's planner returns it as no decision). What the real CLI emits at the ceiling is unverified until the first real run records a fixture
- stop reasons on a decided reply: a reply that decodes to a decision and ends with any stop reason other than refusal or max_tokens (pause_turn, or one this route does not know) is the agent's decision, as on the API route, whose planner has no rule for them; only a reply with no decision halts planner-stop-reason-unknown
- model refusal: on stop_reason refusal the API route's planner throws, and plan run ends that step AGENT_FAILED (exit 8); this route halts planner-refusal (exit 11, no outcome), whatever the reply decodes to, because the repo's planner treats a refusal as a failed call, not an agent decision (CLAUDE.md section 6)
- unreadable end of a reply: a reply that decodes to no decision and whose output-token count cannot be read halts planner-output-unmeasured, and one whose stop reason is anything but end_turn or stop_sequence halts planner-stop-reason-unknown (exit 11), since a cut-off cannot be ruled out; the API route has no such case (its planner refuses a response without verified usage)
- usage on a decided reply: a decided reply with no readable usage is the agent's here; the API route refuses it, because its spend cannot be verified. The output-token count is read on its own, from the last result event's usage, so a count above the ceiling halts planner-output-truncated even when another usage field (input_tokens, a cache field) cannot be read; any number above the ceiling counts, including a fraction, one past the safe integers (2^53, 1e21) and Infinity, on which the API route throws too; a decided reply whose output-token count is non-numeric, negative or absent is not flagged as cut off unless it carries stop_reason max_tokens (a NaN never reaches this read: it is not JSON, so the stream does not parse and the call halts)
- input ceiling: the API route counts tokens first (count_tokens) and refuses a turn over 4000 input tokens before the call; this route makes no pre-count (Claude Code's own system prompt alone is larger) and records the prompt tokens the CLI reports, cache reads and writes included
- image handling: the same screenshot as the same base64 image block before the same text block, sent as one stream-json user message on stdin rather than as a Messages request body
- timeouts: 180 s per call (SIGTERM, then SIGKILL 10 s later), where the API route allows 60 s per HTTP request
- spend: no key, no per-call spend and no --spend-cap-usd (refused); the trace records calls and tokens, no cost. The API route meters every call against --spend-cap-usd
- tools and settings: --tools "", --max-turns 1, --setting-sources "", --strict-mcp-config and --permission-mode dontAsk, each call run in its own fresh empty working directory, removed after the call; the API route sends no tools
- faults: auth, billing, usage quota, an API-key or unknown auth source, a model mismatch, a timeout, a spawn or transport failure, an error result, a cut-off, a refusal, an unreadable end of an undecided reply, a model input that cannot be built from the screenshot and an unknown fault each halt the run with their own code (exit 11, HARNESS_HALT), never an agent outcome; on the API route a failed call ends the step AGENT_FAILED
- retries: a transient 429 / 529 / overload is retried on the same turn after 30, 60 and 120 s, at most 3 times per run, then halts planner-rate-limit; the API route never retries
- credentials: construction refuses when any API-key or other-provider variable is set in the environment (by name, subscriptionPreflight), only the environment's names and the allowlisted variables' values cross into src/planner, the child gets only those allowlisted variables, and every call must report apiKeySource none; the API route reads its key from --secrets-file only

**Entry points.** `planRunMain` / `planRunProcess` (`myco plan run`) is the only one the route
covers; `scripts/myco-plan.ts` reaches it with the guest and subscription seams.
`myco plan preflight` checks the guest only and makes no model call on either route.
`myco plan propose` stays API-only (`LiveProposer`, its own text-only Messages client); the
route flag is not one of its flags and is refused there.

**The real C1 run** (an operator step, not a test; it is the measurement this route exists for).
On the host that holds the C1 VM, with Claude Code logged in on the subscription (`claude`
on `PATH`; `claude /login` once if needed) and no API-path variable set (the run refuses
otherwise, naming it):

```bash
# 1. The VM must be free; this must print "free".
lsof /tmp/myco-win11.vm.lock || echo free
# 2. The guest, checked on its own (no key, no step).
pnpm myco-plan preflight --guest-vm ~/VMs/myco-win11 --evidence-root "$EVIDENCE_ROOT"
# 3. The run: under the VM lock (vm-session.sh holds it for the whole run), detached, with a
#    watchdog (timeout kills it after 2 h; gtimeout from coreutils on macOS), and progress files:
#    the trace on stdout, guest progress and the exit and route lines on stderr.
OUT="$HOME/myco-runs/trackv-sub-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$OUT"
nohup scripts/vm-session.sh -- timeout --kill-after=60s 2h \
  pnpm myco-plan run --plan "$PLAN" --evidence-root "$EVIDENCE_ROOT" --run "$RUN_ID" \
    --agent real --agent-kind computer-use --model claude-sonnet-5-5 \
    --live --model-route subscription \
    --policy-config "$POLICY" --guest-vm ~/VMs/myco-win11 \
    --approvals "$APPROVALS" --trace "$OUT/trace.json" --first-run \
  > "$OUT/stdout.json" 2> "$OUT/progress.log" < /dev/null &
echo $! > "$OUT/pid"
# 4. Watch it; it ends with "myco plan run: <NAME> (exit <n>)" and the route line.
tail -f "$OUT/progress.log"
```

`$PLAN` is a Calc plan (Calc done-checks only), `$POLICY` the host policy config outside the
evidence root, `$APPROVALS` the operator's approvals file, and `$RUN_ID` a fresh set-up run
directory under `$EVIDENCE_ROOT` (hence `--first-run`). Exit 11 means the subscription stopped
the run (quota, auth, billing, rate limit): report the halt code from `trace.json`'s `refusal`;
it is not an agent result. A watchdog kill leaves no trace file: the run is void, not a
failure of the agent.

On the first real run, also:

- Watch for `planner-output-unmeasured`. If the real `result` event carries no readable usage
  (integer input and output tokens), every genuine no-decision reply halts with it instead of
  ending `AGENT_FAILED`; re-running such halted runs would hide agent failures. Report it, do
  not re-run past it.
- Record a real stream fixture at the ceiling (a reply that reaches 1024 output tokens), with a
  normal reply and a refusal beside it, so the `max_tokens`, usage and stop-reason rules above
  are checked against real events rather than the synthetic ones the tests use.

### The C1 desktop

`src/planner/c1-desktop.ts` (#1224 slice 5b-1) is the desktop a live step acts on: the C1
Windows guest's Calc window, through the Cua channel the C1 baseline arm drives, and the
myco-agent file reader. Rulings on #1224 (outer loop 2026-12-11 04:20Z and 06:02Z, coordinator
2026-12-11):

- **Calc steps only.** A live plan whose steps are not all `calc-record-edit` or
  `calc-multi-step` exits 3 once it is loaded, before approval: no key is read, nothing is
  registered, the guest is never opened, and no trace is written. There is no Windows-to-OSWorld
  path mapping.
- **The fixed guest folder.** Each step's working copy is its state file under
  `C:\myco\plan-runs\<runId>\`, with `/` written as `\`
  (`sheets/qty.csv` is `C:\myco\plan-runs\<runId>\sheets\qty.csv`). There is no flag for it. The
  run id and each path segment are safe ids, so a guest path never leaves that folder, and the
  model never names a path. (The guest connection stages the working copy there and opens Calc
  on it: [The guest connection](#the-guest-connection).)
- **Names the guest keeps as written.** Windows does not always open the file a name says:
  Win32 strips a segment's trailing dots and spaces (`fixture.csv.` is `fixture.csv`, and
  `data./fixture.csv` is `data\fixture.csv`), a reserved device name (`CON`, `PRN`, `AUX`,
  `NUL`, `CONIN$`, `CONOUT$`, `COM0` to `COM9`, `LPT0` to `LPT9`, and `COM`/`LPT` with a
  superscript digit such as `COM¹`, with or without an extension) is a device, and
  letter case does not tell two files apart. So a live plan exits 3 once it is loaded, before
  approval (no key read, nothing registered, guest never opened, no trace), when the run id,
  any step's state file or any step's sealed fixture has a segment that Windows would rewrite or
  read as a device, or when a step's state file is ANOTHER step's sealed fixture as the guest
  names files (letter case and trailing dots and spaces folded); otherwise that step's Save
  would overwrite the other step's fixture on the guest before the landing guard refused the
  read-back. The desktop refuses the same names again when it builds a guest path
  (`c1GuestPath`), and the policy compares the working copy with the original the way the guest
  names files (`win32PathKey` in `src/policy/win32-name.ts`), so each layer holds alone. A step
  whose state file is its OWN sealed fixture is held by `no-overwrite-original` and the landing
  guard (below).
- **Every action is policed.** `PlanDesktop.execute` goes only through `policedPlanDesktop`
  (`src/policy/actuators.ts`, actuator `plan-desktop.execute`). Each step gets its own policy
  guard from `startPolicy`, bound to `{ runId, taskId: <step id> }`, built from
  `--policy-config`. The wrapper judges a frozen copy of the action and forwards only that copy;
  a refusal throws, the guest never sees the action, and the step ends `AGENT_FAILED`
  (exit 8). A `require-approval` decision has no human to reach in a plan run, so it is refused.
- **How each action is judged.** A key chord is parsed exactly as the guest parses one: Save
  (Ctrl+S) writes the working copy; an unknown chord (Save As, every Alt chord, close and quit,
  anything off the allow-list) is `POLICY_ACTION_UNRECOGNISED`. Typed text with a control
  character is unrecognised. Nothing on the guest reads the control under a point or with
  focus, so every click and key is `uncertain` (an `irreversible-action` rule holds it) and
  every typed text may be a credential (a `no-credential-input` rule holds it).
- **The Windows key (#1339).** The policy reads a Meta, Cmd or Super modifier as the command
  key: Meta+S is a Save, Meta+C a copy, exactly as Ctrl+S and Ctrl+C. The C1 guest is Windows,
  where that modifier is the Windows key, so Meta+S sent as written would be a Windows-key
  chord, not Calc's Save (what Cua's Windows driver does with a `cmd`, `meta` or `super` name is
  not in this repo), while the policy had counted a Save. So the desktop sends a
  chord the policy ALLOWED with its Meta written as Ctrl (`c1GuestKey`: `cmd+s` goes to Cua as
  `ctrl+s`), and the guest does what the policy counted. Ctrl and Meta together is never
  allowed, so the rewrite cannot turn a refused chord into an allowed one; every other action
  is sent as it came. The C1 sweep (the API arm) is not policed and is unchanged: it sends a
  Meta, Cmd or Super chord as Cua's `modifiers: ["win"]` (#1344), so an API-arm Cmd+S reaches
  Windows as Win+S, not Calc's Save. A head-to-head that compares the two arms must say so in its
  like-for-like note.
- **The policy scope (ruling 2).** `documentDir` is the guest run folder, judged through its
  host side, the run directory `<evidence-root>/<runId>/`, where every captured file lands at
  the same relative path. `originalDocument` is the step's sealed fixture there
  (`spec.fixtureFile`). A step with no sealed fixture gets an empty file
  `.myco-plan-no-original` in the run directory as its original: the name is not a safe id, so
  no state file, no landed write and no Save can name it. A Save of the working copy is one
  overwrite (one destructive operation, irreversible `overwrite`) inside the run directory, so
  `write-scope` and `no-overwrite-original` allow it, while `destructive-limit` and
  `irreversible-action` judge it as they judge any overwrite. A Save whose working copy is the
  sealed fixture itself (compared without letter case and without each segment's trailing dots
  and spaces) is a write of the original, which `no-overwrite-original` refuses (and the
  landing guard refuses that write too). Nothing else is loosened.
- **`--policy-config`** is required with `--live`. It is checked once at the arguments, by the
  loader every guard uses: an absolute host path (a relative one is taken from the current
  directory) outside the evidence root, a regular file of at most 64 KiB, exactly the closed
  `myco.policy-config/1` schema (`docs/policy/guardrails.md`). A missing file, a directory, a
  symlink, a file inside the evidence root, text that is not that schema (not JSON, empty, an
  array-wrapped config, no rules, an unknown field) or a `flagged-screen` rule (the desktop has
  no screen sensor) exits 3 with no trace. Each step's guard reads the file again; if its digest
  differs from the one checked, the run halts `HARNESS_HALT` (exit 11, `desktop-setup-policy`)
  before the guest is opened.
- **What a live Calc config may declare.** Because nothing on the guest reads focus or the
  control under a point, three rule kinds stop every Calc step, so a config for this path must
  leave them out:

  | Rule kind | On a live Calc step |
  |---|---|
  | `irreversible-action` (deny or require-approval) | holds the first click: `AGENT_FAILED` (exit 8), the guest never acts |
  | `no-credential-input` (deny or require-approval) | holds every `type_text`, which is how the planner prompt enters values: `AGENT_FAILED` (exit 8) at the typing |
  | `flagged-screen` | refused at the arguments: exit 3, no trace |

  `no-overwrite-original`, `write-scope`, `destructive-limit` (with `max` of at least the number
  of Saves a step makes, so at least 1) and `app-allowlist` are compatible: a config of exactly
  those four runs a correct Calc edit to `ALL_VERIFIED`. The example config in
  `docs/policy/guardrails.md` declares `no-credential-input` and `flagged-screen`, so it is
  refused on this path (exit 3); do not copy it for a live Calc run. There is no shipped
  default: `--policy-config` is required and no config file ships. `test/planner/c1-desktop.test.ts`
  ("what a live Calc config may declare") pins this table and the guardrails example.
- **Known limits.** (N5) A live Calc config cannot declare `irreversible-action`, so clicks,
  menu clicks among them (File, Save As), are not judged. The watch list and the landing guard
  still protect the host evidence: only the approved state file is read back, and only through
  the approved write guard. (N4) `no-credential-input` covers `type_text` only: with the rule
  declared, the same characters entered one `press_key` at a time are allowed. `keyFacts`
  behaves this way on main too. Both wait on a focus reader (not in 5b-2).
- **The watch list** is the approved step's state file, from the registry the operator
  approved, never anything in a model reply. After each forwarded action that does not end the
  trial, the desktop reads exactly that file back from the guest, capped at 8 MiB. A read that
  fails or answers anything but bytes halts the run `HARNESS_HALT` (`guest-readback`); a read
  over the cap ends the step `AGENT_FAILED` (the agent's own actions made the file that large).
  Either way nothing of that action lands. An unreachable guest halts the run `HARNESS_HALT`
  before the model is called. The bytes are reported as
  the action's writes and land through `landWrites` under the approved registry's write guard.
  The desktop never writes the evidence, never seals and never decides. (The agent protocol has
  no ranged read, so the cap is checked after the transfer.)

`test/planner/c1-desktop.test.ts` drives all of this through `planRunMain` with a fake guest (a
channel with fake screenshots and execute outcomes, and a reader over an in-memory guest
folder), the shipped live client over a canned Messages API, and the real gate. It also checks
that no process is started (every `node:child_process` spawner is a spy, so no `ssh` or `vssh`)
and that no socket connects.

### The guest connection

`src/planner/c1-guest.ts` (#1224 slice 5b-2) is the real C1 guest connection the shell passes
as `PlanRunLive.guest`. It reuses the C1 sweep's guest set-up, which moved out of
`scripts/c1-sweep.ts` into `src/baseline/c1-guest.ts` unchanged (the sweep's own per-trial
`prepare()` is now `scripts/c1-sweep-prepare.ts`; `test/baseline/c1-sweep-prepare.test.ts` pins
its whole step sequence against fakes).

**`--guest-vm <dir>`** is required on this path: the absolute path of the operator's C1 VM
folder, the one the sweep uses as `~/VMs/myco-win11`. It must hold `scripts/vssh` (one guest
PowerShell command per call) and `ssh_config` (which names the host `myco-win11`). It is checked
at the arguments, after the agent flags and before the policy config or any other input file is
read, and each of these exits 3 with no trace, no key read and no guest command: missing; a
value that looks like JSON (an array-wrapped path such as `["/x"]`, an object, a quoted path);
a relative path; a path that is not an existing directory (missing, a file); a symlink; a folder
inside the evidence root (or the root itself); a folder without `scripts/vssh` and
`ssh_config` as regular files; the flag given twice; the flag without `--live`; the flag with
slice 5a's test desktop. Messages quote no path.

**What it does.** Nothing opens until the first live step runs, after approval and the key
read. Then:

1. Once per run: the Cua driver check over `vssh` (six tries two seconds apart; a driver that
   never answers halts the run `HARNESS_HALT`, where the sweep only records it), the
   myco-agent in the run's checkout deployed (#1354, below), myco-agent started in the guest's
   Session 1, the agent token read from the guest, the ssh tunnel (`SshTunnel` with the
   folder's `ssh_config`), the agent ping (fifteen tries), and the agent's identity checked.
2. Per step: the previous step's Cua channel closed and any Calc left open ended (the sweep's
   reap with no folder to remove, so it only kills `soffice`); the step's working copy read
   from the host run directory (a regular file, at most 8 MiB) and written to
   `C:\myco\plan-runs\<runId>\<stateFile>`, then read back, and the run halts `HARNESS_HALT`
   unless it landed byte for byte; Calc launched on it with the UNO socket (the sweep's argv,
   plus `--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true` before the
   document when the working copy is a `.csv`, any case: the R1 capture path's four tokens,
   so Calc opens it straight away instead of stopping at its Text Import dialog, then every
   fixture column as Text, a fixed language, no quoting of every text cell and content as
   shown, so a Save keeps the seed's text format (#1425: under the bare R1 filter, run r15's
   Save quoted every text cell and wrote `$47632.76` as `"$47,632.76"`, and the gate refuted
   a correct edit); the port stays 2002); its window found through Cua (thirty
   tries); UNO readiness (cell `A1`, up to 60 seconds); and the Cua MCP channel over `ssh` (the
   sweep's argv), wrapped by `connectC1` and policed by the C1 desktop above.
3. When the command ends: the last Cua channel and the tunnel are closed.

Every stage that fails halts the run `HARNESS_HALT` with that stage's code ("Harness faults on
the C1 guest", below); none is an agent outcome.

Every guest command uses the sweep's 150-second budget. Progress lines go to stderr, prefixed
`myco plan run: guest: [plan]`.

**The agent token (ruling 3, option (b)).** The token is read from the guest by the sweep's own
read (`vssh Get-Content C:\ProgramData\Myco\agent.token`) and kept in memory: handed to the
agent client and nowhere else. There is no host token file and no token-file flag, and the
token never goes into the environment, an argv, a log line, the run trace or the repo.
`test/planner/c1-guest.test.ts` checks the argv and options of every process the connection
starts, the environment before and after, the trace file, stdout, stderr, every guest log line
and every file the run leaves.

**The myco-agent in the run's checkout (#1354).** Run `c1-live-001-r9` halted
`guest-foreground-unverified` because the guest ran the myco-agent frozen in the `cua-c1-base`
snapshot (2026-11-22), which lacks #1351's `foreground()`: the run started the agent from the
install, and the install is whatever the snapshot holds. "The run's checkout" here means the
`agent/` tree of the checkout `myco` runs from, as it is on disk: its working tree, uncommitted
edits included, not the commit. The deploy copies that tree and the hash covers it, so the two
agree for every regular file; on a clean checkout it is the commit's tree. A symlink in the
package is the exception: the host's hash leaves it out, while scp follows it and copies its
target, so the guest's hash can differ, and the run then halts (fail closed). The package holds
no symlink. Now the run's once-per-run set-up:

1. hashes `agent/myco_agent/**` in the run's checkout (`src/baseline/agent-manifest.ts`: one
   `<sha256>  myco_agent/<path>` line per file, sorted by path, `__pycache__` and `.pyc`/`.pyo`
   left out, then the sha256 of those lines);
2. deploys that tree over the snapshot's, after the driver check and before the agent starts:
   `agent/bootstrap/deploy-to-vm.sh --agent-only <repo>/agent <vm>/ssh_config`. It is the full
   deploy's egress check (TIF-275), copy and manifest verification with retries (TIF-220). On
   the guest it writes two things: first the deploy helper `C:\Users\myco\guest-deploy.ps1` (as
   a full deploy does, on every copy attempt), then the `myco_agent` package, the only tree it
   verifies. Before the package copy it stops every running myco-agent (`python.exe -m
   myco_agent`) and removes the old package (`guest-deploy.ps1 -Stage prepare-agent`). It writes no token (the guest's own stays; the run still reads it, ruling
   3(b)), installs no wheels and registers no task. It is handed no token and no environment of
   its own; its stderr reaches the operator, never the trace;
3. checks that the deploy's stop left no myco-agent (`python.exe` or `pythonw.exe` with
   `-m myco_agent`) and nothing listening on port 8765, or halts `guest-setup-agent-stopped`
   (#1365, C1 r11 found two agent trees on the port); then starts the agent with no window:
   the task runs hidden Windows PowerShell, which starts the agent with
   `Start-Process -WindowStyle Hidden -PassThru` and waits on that process alone with
   `Wait-Process` (`C1_AGENT_START_COMMAND`), so the agent's console cannot take the foreground
   (r11: `atChord` was that console), and the task ends when the deploy's stop kills the agent
   even if Calc, which the agent launched, is still open (never `Start-Process -Wait`, which
   waits on every descendant, #1367 round 1); reads the token, opens
   the tunnel and pings, as before; then checks that exactly one agent tree runs and that it
   alone listens on the port, or halts `guest-setup-agent-unique`;
4. compares the hash the agent reports in its ping (`agent_manifest`, computed by
   `agent/myco_agent/manifest.py` when the agent starts) with its own. Another hash, none, or a
   value that is not a hash halts the run `HARNESS_HALT` `guest-setup-agent-identity`; a deploy
   that fails halts `guest-setup-agent-deploy`. Both are harness faults, never an agent outcome.

The trace records which agent ran: `agent.guestAgent` is `{ expected, reported, match }`
(hashes only; `reported` is null when the agent answered no hash, a value that is not one, or
was never reached), and `myco plan preflight` prints the same as `agent`. The snapshot is left
unchanged: the per-run deploy replaces its agent every run, so no re-snapshot is needed when the
agent changes. The deploy also stops any agent a preflight left running, so the run's own start
is always the first. A change to the agent's Python dependencies
(`bootstrap/guest-requirements.txt`) still needs a full deploy: the agent-only deploy installs
none.

**Not done here.** The VM is never reset, snapshotted or restarted: the run uses the guest as
the operator left it (the reset stays in the sweep). These have not been tried on a real guest
yet and are the first things to watch on a live run: that a Save writes the working copy with
no Keep Current Format prompt, now that each step's Calc runs on the plan run's own profile
(see "Saving a `.csv`" below; the Text Import dialog, seen on run `c1-live-001-r2`, is avoided
by the CSV import filter); and the agent-only deploy on the real guest (#1354): that
`prepare-agent` stops the snapshot's agent and the agent started next owns the port. If it does
not, the stale agent answers the ping and the run halts `guest-setup-agent-identity`.

**Testing.** `test/planner/c1-guest.test.ts` runs the shell path (`planRunProcess` with the
seam the entry passes) over a fake shell (`vssh` answers, an `ssh` child that speaks MCP over
in-memory streams) and a fake transport (tunnel and agent client over an in-memory guest
folder): a correct Calc edit verifies, every refusal holds, and the exact guest call sequence is
pinned. `test/setup/no-ssh.ts`, loaded into every test file by `vitest.config.ts`, refuses
`ssh` and `vssh` children (any directory, any case, `.exe` or not, or a shell started with
`-c ssh ...`) and fails the file that tried, even when it swallows the error. The one exception
is a stub a test wrote itself: a program that resolves to a regular file inside the OS temp
directory (the test file's own sandbox) runs, so a recording fake `ssh` on `PATH` still works;
anything that resolves elsewhere, or nowhere, is refused. `test/no-ssh-guard.test.ts` proves
that under the fixture config and under the repo's own config. Not covered by that guard: a program a test starts that then runs `ssh` itself, so the
spawned entry-script tests give the child an `ssh` and a `vssh` that only leave a marker file.
The guard reads only the first word of a shell's script and only a separate `-c`-style flag, so
it also misses a script whose first word is `exec`, an assignment (`X=1 ssh`) or another command
(`true && ssh`), combined flags (`sh -ec "ssh"`), and `env ssh`. `util.promisify(execFile)` and
`util.promisify(exec)` are refused the same way and still resolve to `{ stdout, stderr }`.

### Harness faults on the C1 guest

Run `c1-live-001-r2` (#1224) ended `AGENT_FAILED` (exit 8) with 0 model calls: Calc stopped at
its Text Import dialog, UNO never answered, and the set-up error was dropped. A harness fault is
never an agent outcome (CLAUDE.md section 6), so on the live C1 path (either model route):

**The rule.** A failure of the machinery under the agent (making the step's desktop, opening
the guest, observing it, delivering an action, the delivery layer refusing to route a valid
action, reading a watched file back, landing the read-back on the host) throws a
`PlanHarnessFault` with a closed code. `runPlan` ends the run `HARNESS_HALT` on it; `myco plan
run` exits 11 with `"outcome": null` and the refusal `{"stage": "harness", "code": <code>,
"stepId", "detail": <fixed text>}`, and keeps the rounds before it. No error message is kept:
it could carry a path or a secret, and the code says where it failed. What the agent decided
stays the agent's (`AGENT_FAILED`, exit 8): a reply with no decision, the turn budget, a policy
refusal of the model's action, a read-back over the 8 MiB cap, and a write the landing guard
refuses. Any other throw out of the agent is `AGENT_FAILED`, as before.

A routing refusal (`routing-refused`: the model chose a valid action and the delivery layer
declined to route it) is a harness cause, as both baseline arms record it
(`loopEndCause`, `src/baseline/hcu-shell/loop-policy.ts`; `test/benchmark/gated-rows.test.ts`;
coordinator ruling on #1327 round 1). It was listed as the agent's at 87aa964a.

| Where | Code | Classification |
|---|---|---|
| The step's done-check is not in the approved registry, or not a Calc check | `desktop-setup-task` | harness |
| The run directory cannot be opened | `desktop-setup-run-dir` | harness |
| The stand-in original (`.myco-plan-no-original`) cannot be made | `desktop-setup-scope` | harness |
| The step's policy guard does not start, or the config changed after it was checked | `desktop-setup-policy` | harness |
| A guest path cannot be built (also refused before approval) | `desktop-setup-target` | harness |
| A step names another VM folder | `guest-setup-vm` | harness |
| Once per run: the Cua driver, the agent deploy in the run's checkout, myco-agent start, token read, tunnel, ping | `guest-setup-driver`, `-agent-deploy`, `-agent-start`, `-token`, `-tunnel`, `-ping` | harness |
| Once per run: a myco-agent is still running, or something still listens on port 8765, after the deploy's stop, or that read fails (#1365, C1 r11) | `guest-setup-agent-stopped` | harness |
| Once per run: after the ping, not exactly one myco-agent tree runs, or not exactly one process (an agent's) listens on port 8765, or that read fails (#1365, C1 r11) | `guest-setup-agent-unique` | harness |
| Once per run: the guest's myco-agent reports another manifest hash than the agent tree in the run's checkout, none, or not a hash (#1354, C1 r9) | `guest-setup-agent-identity` | harness |
| The host working copy is not a regular file, is over 8 MiB or changes while read | `guest-setup-working-copy` | harness |
| The previous channel cannot be closed, or Calc left open cannot be ended (the kill throws, or reports `errors`, even with some pids in `killed`), before the working copy is written to the guest and before Calc is launched again | `guest-setup-cleanup` | harness |
| The working copy does not land on the guest byte for byte | `guest-setup-stage` | harness |
| Calc does not launch | `guest-setup-launch` | harness |
| The Calc window is not found | `guest-setup-window` | harness |
| UNO does not become ready (what the Text Import dialog caused) | `guest-setup-uno` | harness |
| The Cua MCP channel does not open | `guest-setup-mcp` | harness |
| `connectC1` over it fails | `guest-setup-channel` | harness |
| A connector other than `c1ShellGuest` fails without naming a stage | `guest-setup-unclassified` | harness |
| The step's first screenshot fails | `guest-setup-screenshot` | harness |
| A later screenshot fails | `guest-screenshot` | harness |
| The channel throws on an action, or answers no known outcome | `guest-execute` | harness |
| A key the policy allows that Cua's `press_key` cannot express (one key name plus a `modifiers` array: no `backspace`, `insert`, F13 and up, or punctuation); checked before anything is sent, so nothing lands (#1344) | `guest-key-unmapped` | harness |
| The delivery layer refuses to route a valid action (`routing-refused`); the action is logged first, with Cua's answer, read back as nothing (#1406) | `guest-routing-refused` | harness |
| A watched file's read-back fails or answers no bytes | `guest-readback` | harness |
| A delivered Save chord on a document Calc flagged modified, with no dialog listed before it, neither changes the copy nor clears the flag within the settle reads (#1344) | `guest-save-not-taken` | harness |
| A foreground escalation where Calc's window could not be raised and verified to hold the foreground (another window holds it, or the foreground cannot be read); the key is not sent (#1350) | `guest-foreground-unverified` | harness |
| A foreground key whose trace shows its own key arriving without every modifier it needs held (`dropped`: one it names, or a capital letter's implied Shift, so `A` seen without Shift halts too), or with another modifier held too (`extra`, a plain key with one held included), that did not save; checked before `guest-save-not-taken` (#1359) | `guest-chord-modifiers-wrong` | harness |
| A foreground key that names a modifier, whose trace cannot confirm it (`unreadable`; `hook-saw-none` with its own effect not read, or read when the hook recorded any event (or events past the cap), a modifier beyond its own was read held, or the modifiers held were unread; or a record off the closed lists), and that was not a Save that took; checked after `guest-save-not-taken` (#1361, #1410, #1436) | `guest-chord-unverified` | harness |
| The host filesystem fails at the disk check or while the read-back lands, with any errno but ENOTDIR or ENAMETOOLONG (and ENOENT at the check) | `host-landing-io` | harness |
| A `delivered-stalled` action (the input landed, unconfirmed) | (none) | goes on: read back and landed |
| A watched file's read-back is over the cap | (none) | agent: `AGENT_FAILED` |
| The policy refuses the model's action (a deny) | (none) | agent: `AGENT_FAILED` |
| The landing guard or disk check refuses a write, or the write's path fails ENOTDIR or ENAMETOOLONG | (none) | agent: `AGENT_FAILED` |
| A reply with no decision; the turn budget spent | (none) | agent: `AGENT_FAILED` |

Reading a halt:

- `guest-execute` and `guest-routing-refused`: the action may still have reached the guest (a
  throw after delivery, or an unknown outcome). Do not trust or resume the guest working copy
  after either halt; start the next run from a fresh stage.
- `guest-readback`: the model can delete, rename or lock the watched file through Calc's own
  dialogs, and a missing file cannot be told from a failed read here. Halting is the safe side;
  read a `guest-readback` halt together with the step's screenshots.
- A policy engine error or timeout (`POLICY_ENGINE_ERROR`, `POLICY_ENGINE_TIMEOUT`) is thrown
  as a policy refusal and still ends `AGENT_FAILED`; it is a harness cause, and splitting it is
  a follow-up outside this path (`src/policy`).
- On replay, a recorded `routing-refused` outcome still ends `AGENT_FAILED`: the replay run
  traces are pinned byte for byte, and the live C1 desktop is the only live desktop the shell
  builds. Aligning replay is a follow-up.

The guest connection is opened when the step's desktop is made and awaited by its first
screenshot, so a set-up fault surfaces there, before any model call. A set-up fault in the
once-per-run stages is not retried: it is the run's first step's fault, and the run halts on
it. `myco plan preflight` exits 11 (`GUEST_NOT_READY`) for the same reason. On the subscription
route, a model input that cannot be built from the screenshot halts `planner-input-unbuildable`
(see "The subscription route").

**Saving a `.csv`.** On the guest image's own Calc profile a Save on a `.csv` (or `.xlsx`)
working copy opens Calc's Keep Current Format prompt and writes nothing until it is answered.
Runs `c1-live-001-r3` and `r5` ended `AGENT_FAILED` on a third Save chord, and r5's guest working
copy was byte-identical to the staged seed, with Calc's lock file present: no Save ever wrote
it. The outer loop ruled that a set-up defect (ruling outer-20261213T1018Z-r5-copy, #1224), so
the plan run now launches each step's Calc on its own user profile,
`C:\myco\plan-profiles\<runId>\` (`-env:UserInstallation`). Its settings file
(`user\registrymodifications.xcu`) is written fresh and read back byte for byte before every
launch; the rest of the folder (toolbar layout, autocorrect, backups) persists between steps.
It sets `WarnAlienFormat` off, so every way the model saves (Ctrl+S, the File menu, the toolbar
button) writes the working copy in its own format with no prompt; the profile
is new, so it also turns off the first-start wizard and the tip-of-the-day dialog. These are the
same three settings as the fleet desktop's profile. It also turns Calc's AutoInput off (#1428):
the CSV filter reads every column as text, and with AutoInput on Calc completed a typed prefix of
another entry in its column (`60` in qty saved `606`, `2020` in joined saved `2020-0`; local
repro `scripts/c1-autoinput-repro.ts`). A profile that does not land byte for byte halts
`guest-setup-stage`. The harness still never saves (it stages, opens, observes, delivers the
model's actions and reads the file back; between steps it ends Calc without saving), and the
policy's `destructive-limit` still counts each Save chord once. R1 answers the prompt inside its
adapter's save operation (`src/win/calc-adapter.ts`); this path does not, and neither the R1
capture argv nor the C1 sweep's (the API arm, where the prompt is part of the task:
`docs/research/experiments/c1-arm-003d/SAVE-DIALOG-LOOP.md`) changes. Unverified until a live run
records it: that the guest's LibreOffice honours the profile (the next run's first Save should
change the working copy), and how Calc looks on a new profile (window size, toolbars) next to
the image's.

### Checking the guest first

`myco plan preflight` (#1224, after slice 6) checks the guest end of `--live` on its own, before
the operator writes a policy config or approvals, reads a key or uses a `--first-run` run
directory:

```
myco plan preflight --guest-vm <dir> --evidence-root <dir>
```

1. **Arguments** (exit 3, no guest command). Both flags are required, once each. `--guest-vm`
   is checked exactly as `run` checks it (`guestVmProblem`, against `--evidence-root`), with the
   same messages. Every `run` and `propose` flag (`--secrets-file`, `--live`, `--plan`,
   `--approve-all`, `--policy-config` and the rest) is refused, so no key, plan, approvals or
   policy config is ever read.
2. **The run's own set-up.** `c1ShellGuest(...).preflight` runs the same function a run's first
   step runs (one shared function, not a copy), in nine stages: `driver` (the Cua driver check),
   `agent-deploy` (the myco-agent in this checkout deployed, #1354), `agent-stopped` (no
   myco-agent left and port 8765 free after the deploy's stop, #1365), `agent-start` (myco-agent
   started in Session 1 with no window, #1365), `token` (the agent token read and kept in
   memory, handed only to the agent client), `tunnel` (the ssh tunnel), `ping` (the agent ping),
   `agent-unique` (exactly one agent tree, and it alone listens on the port, #1365) and
   `agent-identity` (the
   manifest hash the agent reports equals this checkout's). The first stage that fails ends the
   preflight; no later stage runs.
3. **The tunnel is closed**, ready or not. Nothing is staged, no Calc is launched, no Cua
   channel is opened, nothing is written on the host, and the VM is never reset.

**The preflight is not read-only on the guest (#1354).** Its `agent-deploy` stage stops every
running `python.exe -m myco_agent` and writes two things on the guest:

- the deploy helper `C:\Users\myco\guest-deploy.ps1`, copied on every copy attempt (up to 3),
  replacing any copy there;
- the agent package `C:\Program Files\Myco\agent\myco_agent`, after removing the old one
  (`C:\Program Files\Myco\agent` is created first if it is missing).

The deploy writes no token, installs no wheels and registers no task. The `agent-start` stage is
unchanged by #1354: it starts the agent through the guest's `C:\myco\bin\run-interactive.ps1`,
which (as `docs/env/vm-toolchain/guest/run-interactive.ps1` is written) registers a scheduled
task named `myco-agent`, or replaces one of that name, and starts it.

It prints one `myco.planner.preflight-result/1` document on stdout:
`{ schema, exit: { code, name }, passed: [<stage>...], failed: <stage> | null, agent }`, where
`agent` is `{ expected, reported, match }` as in the run trace (#1354; null only when this
checkout's agent tree could not be hashed), and one line on
stderr: `myco plan preflight: READY (exit 0)` or `myco plan preflight: GUEST_NOT_READY at <stage>
(exit 11)`. A failure is reported by its stage name only, never by its error text, a path or the
token. Exits: 0 `READY`; 3 `USAGE`; 9 for an unexpected failure; 11 `GUEST_NOT_READY`, the
number `run` exits with when this guest's set-up fails (the run halts `HARNESS_HALT` with
`guest-setup-<stage>`). A guest that is not ready is a harness fault, never an agent outcome,
and no agent runs in a preflight; it exited 8 (`AGENT_FAILED`'s number) before #1224's
`c1-live-001-r2` fix. An operator wrapper outside the repo that tests the preflight's exit code
(around `vm-session.sh`, say) must change from 8 to 11 too.

A preflight leaves myco-agent running on the guest. The run that follows stops it in its own
agent-only deploy and starts it again (#1354), so the run's start is never a second start.
`test/planner/preflight.test.ts` pins all of this over the same kind of fake shell and
transport as `test/planner/c1-guest.test.ts`, including that a preflight and a run's first
connect make the same guest calls in the same order.

## Proposing a plan with the live model

Slice 6. `myco plan propose` asks the live model, once, for a plan for a goal. Its only output
is a recording file that `myco plan run --recorded` then approves and runs as it does today.

```
myco plan propose --goal <text> --out <file> --model claude-sonnet-5-5
                  --secrets-file <path> --spend-cap-usd <n>
```

It makes a paid call: run it only with a brief that assigns a live call. In order:

1. **Arguments** (exit 3). Every flag is required, once each. `--model` must be the baseline
   planner's model. `--spend-cap-usd` is parsed as for `--live`. Any `run` flag
   (`--approve-all`, `--plan`, `--live`, `--evidence-root` and the rest) is refused. `--out`
   must not exist, as a file, folder or symlink; it is never overwritten.
2. **The key** is read from `--secrets-file` by `readSecretFromFile`, never from the
   environment. A file that cannot be read or holds no key exits 3, with fixed text that quotes
   neither the path nor a value. No request is made and no `--out` is written.
3. **One metered call** (`LiveProposer`, `src/planner/live-proposer.ts`, over the text-only
   Messages client `src/baseline/plan-text-model.ts`). The prompt is slice 1's
   `buildPlanPrompt({ goal })`, with the goal inserted verbatim.
   - The call is capped at 5,000 input and 2,048 output tokens, at the baseline's frozen rates.
     Its worst case is 30,480 µ$. If that could cross the cap, the call is not made
     (`PROPOSAL_SPEND_CAP`, exit 10).
   - After the call, its reported cost is booked. A failure that proves no cost books the full
     30,480 µ$.
   - There is no retry and no fallback. An HTTP error, a transport failure, an invalid body, a
     usage that cannot be checked, a reply cut at `max_tokens`, or a reply that quotes the key
     is `PROPOSAL_MODEL_FAILED` (exit 10). A 400's provider message is kept, scrubbed of the
     key, on stderr.
4. **The recording.** The raw reply, byte for byte, goes into
   `{ "schema": "myco.planner.recording/1", "goal", "response" }` at `--out`, created
   exclusively. A file that appears at `--out` during the call is left as it is (exit 3).
5. **The check.** The written recording goes through `RecordedProposer`, `parsePlan` and
   `validatePlan`, as `plan run --recorded` would. A valid plan exits 0. A refusal exits 7
   with its typed code, and the recording is kept so the reply can be read.

From the call on, stdout gets one `myco.planner.propose-result/1` document: the exit code and
name (`PROPOSED`, `PLAN_INVALID` or `PROPOSAL_REFUSED`), the refusal's stage and code or the
plan's step count, and `spend { capMicros, spentMicros }`. It holds no key, no host path and no
reply text. Nothing is approved, registered, sealed or run, and no evidence root is used.

Then run the plan with the same goal, word for word:

```
myco plan run --recorded <out> --goal <same text> ... (--approve-all | --approvals <file>)
```

The prompt offers every done-check kind, so a proposed plan with a step that is not a Calc
done-check is refused by `plan run --live` on the C1 guest (exit 3, before approval).

## The recorded-proposer seam

`PlanProposer` (`src/planner/propose.ts`) turns a goal into a model's raw reply text. The two
implementations in `src/` are `RecordedProposer` and slice 6's `LiveProposer`, and a test pins
that. `RecordedProposer` replays a strict `myco.planner.recording/1` file,
`{ "schema", "goal", "response" }`, and answers only the goal it was recorded for.
`LiveProposer` runs only behind `myco plan propose` (above), which writes such a recording;
`myco plan run` never calls a live proposer. The reply is untrusted. It always goes through
`parsePlan`, `validatePlan` and operator approval, so a proposed plan never registers or runs
without approval.

## Parallel execution

#1370. Pass `--parallel <n>` (an integer from 1 to 64, `MAX_PARALLEL = MAX_PLAN_STEPS`; default
1) to run independent ready steps concurrently in each round.

- **`--parallel 1` (or omitted).** Behaviour, stdout, stderr, exit codes and trace bytes are
  byte-for-byte identical to a run without the flag, and to a run before `--parallel` existed,
  except for the usage text printed on a `USAGE` refusal (it now has the `--parallel` and
  rounds lines).
- **A step's paths, and when two steps overlap.** A step's paths are every run-directory file
  its gate reads (`stateFile`, every path in `stateFiles` including sealed seeds and
  multi-file snapshots, and any `sealedFixture`) and, for the scripted agent, every `to` path
  its script writes for that step. A step whose script has a write the write guard
  (`agentWriteProblem`) refuses lands nothing in any order, so its writes add no paths. Two
  steps overlap when a path of one, case-folded, equals a path of the other or one is nested
  under the other. A step whose gate-read paths cannot be determined (possible only on a
  hand-built `runPlan` plan: an unknown family, or an invalid spec on a family that reads
  extra files) overlaps every step.
- **What a round means, the ordering rule, and what `--max-rounds` counts.** Each round is one
  scheduling wave. At the start of a round, the runner walks every unverified step in the
  plan's topological order (`validatePlan(plan).order`, the order `--parallel 1` runs them in)
  and takes up to `n` ready steps (`nextRunnable`: not yet verified, every dependency
  gate-verified). A ready step is taken only if it overlaps **no earlier unverified step**,
  whether that earlier step is already in this wave, was passed over in this wave, or is not
  ready yet. So two overlapping steps never share a wave, and the later one in plan order never
  starts until the earlier one is verified. A ready step passed over waits for a later wave
  while non-overlapping ready steps still join this one. The first unverified step in plan
  order is always ready and overlaps nothing earlier, so a wave is never empty. The runner
  executes the wave concurrently (each step with its own agent invocation and its own gate
  decision) and waits for every step in the wave to settle before deciding whether to start
  the next round. `--max-rounds` counts rounds
  (waves), not individual step invocations: on `examples/planner/plan.json` (`milk` -> `bread`,
  `eggs`, each on its own state file) with `--parallel 2`, round 1 runs `milk` and round 2 runs
  `bread` and `eggs` together, so `--max-rounds 2` ends `ALL_VERIFIED` while `--max-rounds 1`
  ends `ROUND_LIMIT` with `bread` and `eggs` remaining.
- **Trace determinism.** Every step that reached the gate in a wave is recorded in `rounds`
  with that wave's `round` number, ordered in the wave's topological order (and `verified` in
  the same order), regardless of which sibling finished first. Same plan, script and starting
  state give a byte-identical trace.
- **In-flight siblings when a step is refuted, uncertain, fails or halts.** Every sibling
  already launched in the current wave **finishes and (unless its own agent threw) is decided
  by the real gate**, and then no further round starts (no dependent of any step and no
  unstarted sibling runs). Why finish-and-decide rather than stopping mid-wave: `StepAgent` has
  no cancellation channel, so returning early would leave an orphaned worker writing to
  `<evidence-root>/<runId>` after `runPlan` returned and the trace was written. Waiting for the
  wave to settle and gating every sibling that returned a report guarantees no writes outlive
  the run, produces a complete audited trace, and never records a step in `verified` without
  its own `verified` + `accepted` gate decision (a step whose agent threw never goes to the
  gate, has no entry in `rounds`, and is never in `verified`).
- **Outcome precedence within a wave.** If any step in the wave threw `PlanHarnessFault`, the
  run ends `HARNESS_HALT` (picking the first such step in wave order), even if another sibling
  was refuted or failed: harness faults are never agent outcomes (CLAUDE.md section 6).
  Otherwise, the first non-unlocked step in wave order sets the outcome (`AGENT_FAILED`,
  `STEP_REFUTED`, or `STEP_UNCERTAIN`).
- **Trust boundaries.** `sealReferences`, `--first-run`, `planGate`'s reference digests,
  `landWrites`'s write guard (`agentWriteProblem`) and disk checks, and dependency gating
  (`verifiedSteps`) apply to every step in a wave.
- **What `--parallel n` guarantees (#1402).** Steps share the run directory
  `<evidence-root>/<runId>`, and `agentWriteProblem` lets two steps that register the same
  file both write it, so the order of overlapping steps decides what each one's gate reads.
  The ordering rule keeps that order as at `--parallel 1`: when a step's agent acts and when
  its gate reads, every earlier overlapping step has landed its writes and no later
  overlapping step has started. Steps that do not overlap it touch none of its paths. So, for
  the same plan, agent script and starting run directory, **a step's gate read sees the same
  writes from other steps at `--parallel n` as at `--parallel 1`**, and:
  - every step decided at both `--parallel 1` and `--parallel n` gets the same result there: the
    same verdict (verified, refuted or uncertain) and reason codes, or the same agent failure;
  - a run ends `ALL_VERIFIED` at `--parallel n` exactly when it does at `--parallel 1`, with
    the same verified steps, unless `--max-rounds` stops one of them first (each wave runs at
    least one step, so the default never does).

  This does not mean that no step is ever verified by another step's write. At `--parallel 1`
  too, an earlier step's write to a shared file can meet a later step's done-check, and the
  same happens at `--parallel n`. The guarantee holds because the gate (`planGate` over the
  approved registry) reads only the step's gate-read paths listed above, and the scripted
  agent writes only the paths its script names. A harness fault (`HARNESS_HALT`) comes from
  the host, not from the plan or script, and is outside it. A `runPlan` caller with its own
  agent passes `writeTargets` for any path the agent may write outside the step's registered
  files; without it the scheduler orders gate-read paths only. A declaration that throws, is
  not a list of strings, or holds a string that is not a safe relative path (the same rule as
  a script's `writes[].to`: every `/` segment is 1 to 128 characters from `[A-Za-z0-9._-]`,
  starts with a letter or digit and holds no `..`, so no `./a.json`, `sub/../a.json`,
  `a.json/`, `-a.json`, `a..b.json` or `""`) makes that step overlap every step, as a step whose
  gate-read paths cannot be determined does.
- **What may still differ: which step stops the run.** A run that does not end
  `ALL_VERIFIED` stops after the first round with a step that is not verified. At
  `--parallel n` that round can hold different steps than at `--parallel 1`, so which step
  stops the run, the outcome and exit code, and which steps were decided at all can differ.
  Plain parallelism does this with no shared file: with `m`, `x` (depends on `m`) and `y`, each
  on its own file, where `m` writes its file and `x` and `y` write nothing, `--parallel 1`
  runs `m` then `x` and stops `STEP_UNCERTAIN` on `x`; `--parallel 2` runs `m` and `y`
  together and stops `STEP_UNCERTAIN` on `y`. A step
  passed over does it too: with `a` and `b` on `list.json` and `c` on `c.json`, where only
  `a` writes, `--parallel 1` runs `a` then `b` and stops `STEP_REFUTED` on `b`; `--parallel 2`
  runs `a` and `c` together and stops `STEP_UNCERTAIN` on `c`, and `b` never runs. In both
  examples every step decided in both runs has the same result.
- **Refusals (exit 3 `USAGE`, nothing run, nothing written):**
  - `--parallel` with a bad value (`0`, negative, non-integer, leading zero, whitespace,
    non-numeric, above 64, missing value, or given twice);
  - `--parallel` above 1 with `--live` (both API and subscription routes),
    `--agent real --replay`, or `--events` (the live view reads one step in flight at a time;
    concurrent events and live parallel runs are follow-ups);
  - `--parallel` passed to `myco plan propose` or `myco plan preflight`.

## The trace

From stage 2 on, the command prints a `myco.planner.run-trace/1` document to stdout and
writes the same bytes to `--trace`. The document holds:

- the run id;
- the plan source and the approval mode;
- the exit code and its name;
- the run outcome, or the refusal (stage, typed code, location, detail);
- the verified steps in the order they were verified;
- every round that reached the gate: step, claim, verdict, accepted, reason codes, unlocked;
- on a live run, the `agent` record. On the C1 desktop, that includes each step's policy log,
  `myco.policy.log/2`, which gives each decision's action class (`effect`) and the destructive
  operations it spent (`destructive`), each step's guest log, each step's decision log
  (`myco.planner.agent-decisions/1`, #1430) and the screenshots kept after a Save
  (`afterSaveShots`). See "The run trace" and "The agent's decisions" under
  [The live backend](#the-live-backend).

It holds no timestamp and no host path. The same plan, approvals, agent script and starting
state give a byte-identical trace file.

## The events file

#1311, part A. The trace is written once, when the run ends. To follow a run while it
happens, pass `--events <file>`. The command then appends one JSON object per line to that
file as the run goes. The code is `src/planner/events.ts`. Without `--events`, nothing
changes: the trace is byte-identical.

The format is `myco.planner.run-events/1`. Every line has:

- `seq`: 0, 1, 2 and so on, with no gap;
- `runId`;
- `kind`.

The first line also has `schema`. The kinds, in order:

1. `run-started` (`seq` 0): `source` and `approval`.
2. `plan-approved`: `steps`, the approved plan's step ids in the order the run takes them.
   Written after approval and the seal, just before the first step.
3. For each round:
   - `step-started` (`round`, `stepId`), before the agent acts on the step;
   - `step-decided` (`round`, `stepId`, `verdict`, `accepted`, `reasonCodes`, `unlocked`),
     after the gate has decided the step. These are the same values as that round in the
     trace. The agent's claim stays in the trace only.
4. `run-ended`: `exit` (code and name), `outcome`, `refusal` and `verified`, as in the
   trace. Written after the trace file, so a follower that sees it can read the trace.

The events file holds no timestamp and no host path. The trace stays the record. The events
file is how to watch the run, and it never decides anything.

Rules:

- **When the file is created.** At the first event. A run refused before it writes a trace
  (exit 3) leaves no events file. A refusal that writes a trace (for example exit 6) leaves
  `run-started` and `run-ended` only.
- **Never overwritten.** `--events` must not exist yet, must not be the `--trace` file, and
  must be in an existing folder outside the evidence root. The agent being gated writes only
  under the evidence root, so it cannot write an event. Each of these is refused at the
  arguments (exit 3). Both checks compare real folders, each taken as the system takes it:
  the real path of the folder part of `--events`, of `--trace` and of `--evidence-root`
  exactly as given, so a symlink is followed before a `..` after it goes up. Another spelling
  of the same place is therefore refused too: a symlinked folder, `..` or `.` (after a
  symlink or not), or a folder that is a symlink into the evidence root. The events file is
  then opened as that checked real folder plus its name. Only `..` itself goes up: a folder
  under the evidence root whose name merely starts with `..` (`..x`, `...`) is inside it and
  refused. A file name that differs from the `--trace` name only in case, in the same folder,
  is refused on every volume, since on a case-insensitive one it is the same file; names are
  folded fully, so `ſ` matches `s` and `ß` matches `ss`.
- **The run never depends on its followers.** If writing the events fails, or the code that
  watches the run throws, the run goes on exactly as without `--events`: the same verdicts,
  unlocks, outcome and trace.
- **Each line lands whole before the run moves on.** It is written and fsynced
  synchronously. A run that is interrupted (killed, crashed, stopped) has no `run-ended`
  line. A follower shows it as interrupted, never as finished.
- **A failed write is never swallowed.** If a line cannot be written, the file stops at that
  `seq`, and nothing after it is written. A follower never sees a gap or an end that did not
  happen. The command prints `myco plan run: the events file stopped at seq <n>; the trace
  is the record` to stderr. The run itself goes on and writes its trace as usual.
- **A retry gets a new file.** Retrying the same run directory takes a new `--events`
  path, as it takes a new `--trace`.

### Following the run in the viewer

The viewer's `#/plan` follows this file live (#1311 part B). Open the plan the run was started
with, press **Follow a running run** and pick the events file. The browser keeps a read-only
handle to that one file (File System Access) and re-reads it every second. There is no server,
nothing is uploaded, and the page knows only the file's name, never its path. Browsers without
that picker (Firefox, Safari) say they cannot follow a run; open the trace when it ends.

The screen shows only what the file holds at that moment. The reader is
`viewer/src/data/plan-events.ts`, and the follow rules are in `viewer/src/data/plan-follow.ts`.

- Each step is **Pending** until its `step-started`, **Running** until its `step-decided`, and
  then shows that line's verdict. It shows **Verified** only when the line is verified,
  accepted and unlocked. A step the run never reached says **Not reached** once `run-ended` is
  read.
- A last line with no newline yet is still being written. It is not read until it is whole.
- `run-ended` ends the following. An ended run is never shown as running.
- If the file has not grown for 30 seconds and the run has not ended, the screen says so: the
  run may still be working, or it may have been interrupted. The running step then says
  **Last seen running**. If the file disappears or can no longer be read, the screen shows an
  alert and the last state as it was, and stops following. A read that fails is tried up to 3
  times in one poll before the file is called unreadable, because a browser can refuse a read
  while the run appends.
- The whole file is refused, and no step shows any status, if any of these holds: a line is
  not JSON, `seq` has a gap, a line is about another run, a kind or field is unknown, the
  schema is not `myco.planner.run-events/1`, the approved steps are not exactly the plan's, a
  step is not in the plan, a step starts twice, before its dependencies were verified or after
  the run stopped, a step is decided before it started, a verdict disagrees with itself,
  something comes after `run-ended`, or `run-ended` disagrees with the rounds. It disagrees
  when its `verified` list is not the steps the rounds verified, when it says ALL_VERIFIED
  with a step unverified, when its exit name and code are not ones `myco plan run` ends with,
  when its outcome is of another kind, or when a STEP_REFUTED or STEP_UNCERTAIN names a step
  other than the one whose round stopped the run.
- The same holds when the lines already read change, or the file gets shorter: then the file
  was replaced. Following stops, and no step shows any status, not even one read before.
- Every alert (refused, replaced, gone or unreadable) carries an icon and uses text colours,
  never a verdict colour.
- Following a new events file after an earlier one is labelled. With the same run id, it is
  a **retry**, and a step the earlier file left refuted or uncertain says so. With another run
  id, it is a different run, and nothing from the earlier file is shown.

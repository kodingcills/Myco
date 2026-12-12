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
              [--first-run] [--events <file>]
```

`--events` writes the run's events to a new file while the run happens, so it can be
followed live. See [The events file](#the-events-file).

`--agent real` replays a recorded real-agent trace through the real-agent adapter. It is never
the default. See [The real-agent adapter](#the-real-agent-adapter).

`--live` drives the same adapter with the live model instead of a recorded trace, on the C1
Windows guest named by `--guest-vm`, for Calc steps only, with every action judged by the host
policy in `--policy-config`. It spends real money and acts on a real VM: run it only under the
VM lock, with a brief that assigns a live run. See [The live backend](#the-live-backend),
[The C1 desktop](#the-c1-desktop) and [The guest connection](#the-guest-connection).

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

- **A done-check that could name a seed must name one.** If the gate would accept the same
  spec with a `seed` and would then read it, a spec without one is refused. `parsePlan`
  refuses it (`DONE_CHECK_UNDECIDABLE`, exit 7), so `--plan`, `--recorded` and `--approvals`
  all stop before anything is registered. `approvePlan` refuses a hand-built plan that skipped
  parsing (`PLAN_INVALID`). `runPlan` and `planGate` answer such a step `uncertain` whatever the
  gate says. Without a seed the gate skips its seed comparison and the deck audit's seed rules.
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

`libreoffice-profile` is not allowed yet.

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
| 1 | `STEP_REFUTED` | The gate refuted a step: its saved state does not meet the done-check. Nothing after it ran. |
| 2 | `STEP_UNCERTAIN` | The gate could not decide a step (missing, unreadable or corrupt state, or an inconsistent result), or the run's seal was refused, in which case no step ran ([The first seal](#the-first-seal)). Never treated as verified. |
| 3 | `USAGE` | A bad invocation, including no approval given and an input file (`--plan`, `--approvals`, `--recorded`, the agent script or trace) that cannot be read. Nothing is read past the arguments, nothing runs, and no trace is written. Some refusals come later and keep the same promise (nothing registered, sealed or run, no trace): a replay trace that names a step the plan does not have, a live C1 plan with a step that is not a Calc done-check, a live C1 plan with a name the Windows guest would not keep as written or a step whose state file is another step's sealed fixture (see "The C1 desktop"), and a `--live` secrets file that cannot be read or holds no key. A missing, malformed or array-wrapped `--policy-config` exits 3 at the arguments. With `--live` from the shell, a missing, malformed or array-wrapped `--guest-vm` also exits 3 at the arguments, before the policy config is read. `--help` also exits 3, because 0 means verified and nothing else. |
| 4 | `NO_PROGRESS` | Steps remain, but none can run. A fail-closed guard: it cannot happen for a validated plan. |
| 5 | `ROUND_LIMIT` | `--max-rounds` rounds ran (one step each) and steps remain. The default is the number of steps. |
| 6 | `APPROVAL_REJECTED` | The operator rejected a done-check, or the approvals file is for another plan. Nothing registered, nothing ran. |
| 7 | `PLAN_INVALID` | `parsePlan` or `validatePlan` refused the plan (for example `DEPENDENCY_CYCLE` or `DONE_CHECK_UNKNOWN_KIND`). No gate call, no agent call. |
| 8 | `AGENT_FAILED` | The agent failed on a step. That step never went to the gate, and the earlier rounds stay in the trace. |
| 9 | `FAILED` | An unexpected failure. Fixed text, no stack trace, nothing claimed. |
| 10 | `PROPOSAL_REFUSED` | The proposer refused, for example a recording made for another goal (`RECORDING_GOAL_MISMATCH`). Nothing ran. `myco plan propose` adds two codes: `PROPOSAL_MODEL_FAILED` (the live call failed or gave no usable reply) and `PROPOSAL_SPEND_CAP` (the call could cross the cap, so it was not made). |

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
- a `routing-refused` outcome ends the step (`outcomeEndsTrial`).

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
  step before its writes are landed, so none of them land either. An I/O failure while the
  files are staged removes what was staged; a failure in the final renames can leave the
  earlier renames of that action in place.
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
step's policy decision log (`myco.policy.log/1`: the run and step it is bound to, the config's
digest, the decision counts, and each decision's actuator, opaque policy id, decision and code),
in the order the steps opened. It holds no key and nothing the agent sent. The replay and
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
  differs from the one checked, the step ends `AGENT_FAILED` before the guest is opened.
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
  fails, answers anything but bytes, or is over the cap ends the step `AGENT_FAILED` with
  nothing of that action landed; an unreachable guest does the same. The bytes are reported as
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
   never answers ends the step `AGENT_FAILED`, where the sweep only records it), myco-agent
   started in the guest's Session 1, the agent token read from the guest, the ssh tunnel
   (`SshTunnel` with the folder's `ssh_config`), and the agent ping (fifteen tries).
2. Per step: the previous step's Cua channel closed and any Calc left open ended (the sweep's
   reap with no folder to remove, so it only kills `soffice`); the step's working copy read
   from the host run directory (a regular file, at most 8 MiB) and written to
   `C:\myco\plan-runs\<runId>\<stateFile>`, then read back, and the step ends `AGENT_FAILED`
   unless it landed byte for byte; Calc launched on it with the UNO socket (the sweep's argv);
   its window found through Cua (thirty tries); UNO readiness (cell `A1`, up to 60 seconds);
   and the Cua MCP channel over `ssh` (the sweep's argv), wrapped by `connectC1` and policed by
   the C1 desktop above.
3. When the command ends: the last Cua channel and the tunnel are closed.

Every guest command uses the sweep's 150-second budget. Progress lines go to stderr, prefixed
`myco plan run: guest: [plan]`.

**The agent token (ruling 3, option (b)).** The token is read from the guest by the sweep's own
read (`vssh Get-Content C:\ProgramData\Myco\agent.token`) and kept in memory: handed to the
agent client and nowhere else. There is no host token file and no token-file flag, and the
token never goes into the environment, an argv, a log line, the run trace or the repo.
`test/planner/c1-guest.test.ts` checks the argv and options of every process the connection
starts, the environment before and after, the trace file, stdout, stderr, every guest log line
and every file the run leaves.

**Not done here.** The VM is never reset, snapshotted or restarted: the run uses the guest as
the operator left it (the reset stays in the sweep). These have not been tried on a real guest
yet and are the first things to watch on a live run: Calc may show its Text Import dialog when
it opens a `.csv` working copy, and its Keep Current Format dialog on Save; and starting
myco-agent when one is already running relies on the second start failing harmlessly, as the
sweep never meets that case after its reset.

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

## The trace

From stage 2 on, the command prints a `myco.planner.run-trace/1` document to stdout and
writes the same bytes to `--trace`. The document holds:

- the run id;
- the plan source and the approval mode;
- the exit code and its name;
- the run outcome, or the refusal (stage, typed code, location, detail);
- the verified steps in the order they were verified;
- every round that reached the gate: step, claim, verdict, accepted, reason codes, unlocked.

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
  refused. The folders are also compared by device and inode, so the evidence root is found
  under `--events` even where the text of the two real paths differs (another case on a
  case-insensitive volume, a bind mount). A file name that differs from the `--trace` name
  only in case, in the same folder, is refused on every volume, since on a case-insensitive
  one it is the same file; names are folded fully, so `ſ` matches `s` and `ß` matches `ss`.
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

Part B of #1311 is the viewer's `#/plan` following this file live.

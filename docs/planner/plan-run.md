# `myco plan run`: run a plan through approval and the gate

Capability track V, #1224, slice 3. `myco plan run` is an operator command, never an agent
tool. It takes a plan, puts every done-check in front of the operator's approval, then runs
the plan step by step against the real gate. It makes no model call and measures nothing.

```
myco plan run (--plan <file> | --recorded <file> --goal <text>)
              --evidence-root <dir> --run <runId>
              (--agent scripted:<file>
               | --agent real --agent-kind <kind> --model <id> --replay <trace>)
              (--approve-all | --approvals <file>) --trace <file> [--max-rounds <n>]
              [--first-run]
```

`--agent real` replays a recorded real-agent trace through the real-agent adapter. It is never
the default. See [The real-agent adapter](#the-real-agent-adapter).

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

## What it does, in order

Each stage stops the command before the next one starts.

1. **Arguments** (exit 3). Approval is never implicit. Without `--approve-all` or
   `--approvals` the command refuses before it reads anything. The agent script and the
   approvals file are loaded at this stage, so a bad one is refused before any step runs.
   `--trace` must not exist yet; it is never overwritten.
2. **The plan.** `--plan` is parsed and validated with slice 1's `parsePlan` and
   `validatePlan`. `--recorded` replays a recorded model reply through `RecordedProposer`
   (below), and its text goes through the same two functions. A refusal exits 7 (or 10 when
   the recording itself refuses), with its typed code in the trace. No gate is built and the
   agent is never called.
3. **Operator approval.** Slice 2's `approvePlan` shows each done-check to the approver in
   the plan's topological order. The first rejection stops the command (exit 6). Nothing is
   registered and nothing runs.
4. **The run.** Slice 2's `runPlan` runs against the real gate: `createGate` over
   `fileEvidenceReader(<evidence-root>)`, through `planGate`, with every result required to
   be about this step and this run. The agent is told only each step's id and instruction.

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
  it verifies nothing: every step is `uncertain`, the run ends `STEP_UNCERTAIN` (exit 2), and
  no dependent runs.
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

A run verifies nothing (every step `uncertain`, exit 2) when any of these holds:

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
match the first seal. If you forget `--first-run`, the run is refused and its worker has
already acted, so the run directory is used. To start again after any refusal, set the run up
afresh under a new `--run`, and run it with `--first-run`.

What it does not cover:

- **An operator who passes `--first-run` on a run directory that is not fresh from set-up.**
  The flag is the operator's own set-up statement. When the store holds no first seal for the
  run directory and the worker has removed the marker, nothing can tell a used run directory
  from a fresh one. This is the set-up trust the ruling leaves to the operator.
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
| 2 | `STEP_UNCERTAIN` | The gate could not decide a step (missing, unreadable or corrupt state, or an inconsistent result). Never treated as verified. |
| 3 | `USAGE` | A bad invocation, including no approval given. Nothing is read past the arguments, nothing runs, and no trace is written. `--help` also exits 3, because 0 means verified and nothing else. |
| 4 | `NO_PROGRESS` | Steps remain, but none can run. A fail-closed guard: it cannot happen for a validated plan. |
| 5 | `ROUND_LIMIT` | `--max-rounds` rounds ran (one step each) and steps remain. The default is the number of steps. |
| 6 | `APPROVAL_REJECTED` | The operator rejected a done-check, or the approvals file is for another plan. Nothing registered, nothing ran. |
| 7 | `PLAN_INVALID` | `parsePlan` or `validatePlan` refused the plan (for example `DEPENDENCY_CYCLE` or `DONE_CHECK_UNKNOWN_KIND`). No gate call, no agent call. |
| 8 | `AGENT_FAILED` | The agent failed on a step. That step never went to the gate, and the earlier rounds stay in the trace. |
| 9 | `FAILED` | An unexpected failure. Fixed text, no stack trace, nothing claimed. |
| 10 | `PROPOSAL_REFUSED` | The proposer refused, for example a recording made for another goal. Nothing ran. |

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

`myco plan run` drives this adapter only from a recorded trace. It makes no model call and
reads no key. A live run (the baseline `createPlanner` plus a desktop channel, behind the same
`RealAgentBackend` seam) is not wired into this command. No test or CI job makes one.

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
four scripted runs against hashes recorded with origin/main's command.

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

## The recorded-proposer seam

`PlanProposer` (`src/planner/propose.ts`) turns a goal into a model's raw reply text. The
only implementation in `src/` is `RecordedProposer`, and a test pins that. It replays a
strict `myco.planner.recording/1` file, `{ "schema", "goal", "response" }`, and answers only
the goal it was recorded for. The reply is untrusted. It always goes through `parsePlan`,
`validatePlan` and operator approval, so a proposed plan never registers or runs without
approval. A live proposer is not part of this slice.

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

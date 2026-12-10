# `myco plan run`: run a plan through approval and the gate

Capability track V, #1224, slice 3. `myco plan run` is an operator command, never an agent
tool. It takes a plan, puts every done-check in front of the operator's approval, then runs
the plan step by step against the real gate. It makes no model call and measures nothing.

```
myco plan run (--plan <file> | --recorded <file> --goal <text>)
              --evidence-root <dir> --run <runId> --agent scripted:<file>
              (--approve-all | --approvals <file>) --trace <file> [--max-rounds <n>]
```

The code is `src/planner/cli.ts`. The entry script is `scripts/myco-plan.ts` (also
`pnpm myco-plan`).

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

## The agent adapter

The only adapter is `scripted:<file>` (`src/planner/agents.ts`). It reads a strict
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
rehearse a plan end to end against fixture state. The fixtures under
`test/planner/fixtures/plan-run/` are a working example.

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

# `myco verify`: re-verify a recorded run

`myco verify` re-runs the gate's own check on a recorded run's captured data and compares it
with what the run's gate logged. It is an operator CLI, never an agent tool, and it only reads.
Spec: [demo-replay-and-verify-any-agent.md](../product/demo-replay-and-verify-any-agent.md) §3
(issue #666). This is build PR V1's mock-evidence subset.

```
myco verify <runId> --task <taskId> --mock-evidence <evidenceRoot>
            [--tasks <file> [--no-builtin]] [--decision-log <file>] [--json]
```

Also `pnpm myco-verify …`. Exit codes: 0 verified, 1 refuted, 2 uncertain, 3 usage (the same
as `myco-gate check`). Exit 0 means a verified verdict and nothing else: `--help` exits 0 only
as the sole argument.

## What it does

1. A fresh gate, bound to the operator's `--task` and `<runId>`, reads the evidence and decides
   `{ taskId, runId }`. The request is built from the operator's flags only. The oracle, the
   registry and the decision rule are the gate's, unchanged. A task the registry does not have
   is a usage error, as it is for `myco-gate`.
2. With `--decision-log` (the audit log of the one gate bound to this run), every line is one
   of this run's calls. Calls are attributed by that binding, never by the line's
   `request.runId`. The log must pass the binding check of spec §1.2. A log shared by several
   gates gives `uncertain` with `VERIFY_LOG_BINDING`, and then no call is compared. A line that
   is not a gate decision, or an unterminated last line (a cut-off write), cannot be attributed
   either and gives the same code.
3. Each call is recomputed by its shape. A parse rejection (exactly the S1 shape of §1.2) is
   reported with its logged codes and never compared. Every other line's logged request goes
   through the same bound gate whole, exactly as a live call would: the gate's parser refuses
   any field beyond `taskId`, `runId` and `claim` (an oracle input gives
   `ORACLE_INPUT_REJECTED` for that call). A call naming another run is recomputed as
   `ASSIGNMENT_MISMATCH` against this run's assignment.
4. Compare, never adopt. A logged decision is compared only when it read the same bytes as the
   recompute: the same evidence refs, each with the same kind, path, sha256 and size (an
   assignment rejection read none, and neither does its recompute). A call made before the
   agent saved, or on an older save, is reported with `loggedVerdictAgrees: null`. A compared
   call whose verdict, `accepted` or reason codes (in order) differ makes the result
   `uncertain` with `VERIFY_LOG_DISAGREES`. The log never changes the run's verdict otherwise.

The output (`--json`) is a closed `myco.verify/1` object. It holds no claim, reason text,
path or evidence path. An id that carries an identity string (the host's account name,
hostname or home) is written as `h-<60hex>`. Before anything is printed, the line is scanned
by the leak backstop (`src/proof/backstop.ts`) with the host's account name and directories;
if it flags anything, nothing of the result is printed and the run is `uncertain` (exit 2).
Usage messages are fixed text and never quote a path or flag value.

## Trust

This build has the mock / development source only. Every result is `trust: "mock"` and
`simulated: true`: it is never evidence, never an R1 number and never a grader result. It
writes no file.

`myco verify` uses the gate's oracle, so it is never the independent grader. Its import graph
never reaches `src/benchmark/grade/`, and the grader never reaches it
(`test/benchmark/independence.test.ts`).

## Not in this build

Every other flag of spec §3.1 is a usage error here (exit 3), never a silent fallback:
`--vault`, `--seal-receipt`, `--vault-key-file`, `--recording`, `--transcript`, `--client`,
`--episode`, `--ledger` and `--out`. The spec rows that need them are later work: VA-03 to
VA-08, VA-10 to VA-12 and VA-14 to VA-16, the sealed-vault fixtures of VA-02, the `--vault` and
`--recording` forms of VA-01, and the recording-trust check of VA-09.

## Tests

| Spec row | Probe |
|---|---|
| VA-01 (mock form) | `test/verify-run/cli.test.ts` |
| VA-02 (mock fixtures of every oracle family) | `test/verify-run/parity.test.ts` |
| VA-09 (import direction, no grade field) | `test/benchmark/independence.test.ts` |
| VA-13 | `test/verify-run/attribution.test.ts`, on P1's logs (`test/fixtures/verify-run/codex/`) |

`test/verify-run/verify.test.ts` covers the recompute, the comparison set, the binding check's
fail-closed paths and read-only.

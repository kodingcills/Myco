# `myco verify`: re-verify a recorded run

`myco verify` re-runs the gate's own check on a recorded run's captured data and compares it
with what the run's gate logged. It is an operator CLI, never an agent tool, and it only reads.
Outside `src/verify-run/`, the one module that imports it is its entry script,
`scripts/myco-verify.ts`, and no other source file (the gate, the MCP servers, the in-guest
agent, any language) names that script or the module's directory
(`test/verify-run/surface.test.ts`). The same test also reads the import graph, from each
module's syntax tree: only the entry reaches `src/verify-run/`, at any depth; an `import()` or
`require()` with a computed specifier fails closed (the modules with one are pinned); and no
module or other source file names the launcher `bin/myco` or passes it, or a program named
`myco`, together with `verify`. Not seen: a launcher path that is itself computed.
Spec: [demo-replay-and-verify-any-agent.md](../product/demo-replay-and-verify-any-agent.md) §3
(issue #666). This is build PR V1's mock-evidence subset.

```
myco verify <runId> --task <taskId> --mock-evidence <evidenceRoot>
            [--tasks <file> [--no-builtin]] [--decision-log <file>] [--json]
```

Also `pnpm myco-verify …`. Exit codes: 0 verified, 1 refuted, 2 uncertain, 3 usage (the same
as `myco-gate check`). Exit 0 means a verified verdict and nothing else: `--help` exits 0 only
as the sole argument.

A failure is `uncertain`, exit 2, never 0, 1 or 3. That covers anything that throws in
`myco verify` (a working directory deleted during the run, a stdout write that throws, a reader
fault), and an `error` on stdout (a write the system refuses outright: `/dev/full`, a disk
already full, a reader that closed the pipe: EPIPE) or on stderr, even after the verdict was
written. stderr then carries exactly `myco verify: the run could not be verified; uncertain`
(nothing, if stderr itself failed), never the error or Node's crash dump, which name host paths.

A working directory deleted before the start is caught by `bin/myco` itself, before `npx`,
`tsx` or esbuild load (each would crash with a trace naming host paths): `bin/myco verify` exits
2 with the same fixed line. The shell may print its own `getcwd` notice first; it names no path.
`pnpm myco-verify` and a direct `tsx scripts/myco-verify.ts` have no such pre-check: `pnpm` and
`tsx` fail before any `myco verify` code runs. Use `bin/myco verify`.

Not reported: a stdout file that the system cuts short. Under `ulimit -f`, or on a disk that
fills part-way through the write, the system can accept only part of the output. Node's
synchronous file stream does not check how much was written, and no `error` follows, so the run
exits with its verdict's code and the file holds a prefix. `myco verify` cannot check this
itself: it writes no file and does not touch descriptors (it imports nothing from `node:fs`).
No wrong verdict can be read from such a file: the exit code is still the run's true verdict,
a cut-off `--json` object does not parse, and the text form starts with the verdict word. Check
the exit code, and parse the whole `--json` output.

## What it does

1. A fresh gate, bound to the operator's `--task` and `<runId>`, reads the evidence and decides
   `{ taskId, runId }`. The request is built from the operator's flags only. The oracle, the
   registry and the decision rule are the gate's, unchanged. A task the registry does not have
   is a usage error, as it is for `myco-gate`.
2. With `--decision-log` (the audit log of the one gate bound to this run), every line is one
   of this run's calls. Calls are attributed by that binding, never by the line's
   `request.runId`. The log must pass the binding check of spec §1.2. A log shared by several
   gates gives `uncertain` with `VERIFY_LOG_BINDING`, and then no call is compared. The mock
   demo's shared `gate-decisions.jsonl` is such a log; each demo run's own log, under
   `<out>/replay/<runId>/gate-decisions.jsonl` (issue #1019), binds. A line that
   is not a gate decision, or an unterminated last line (a cut-off write), cannot be attributed
   either and gives the same code. An empty or blank-only log is a gate that was never called:
   no calls, the same result as no log. A blank line is skipped (B1's rule, and the watch
   view's), and a CR before the LF is JSON whitespace, so a CRLF line is the same decision and
   is compared as usual. Neither can hide a disagreement, and a log can only lower a result.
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
Usage messages are fixed text and never quote a path or flag value. `--tasks` must name a
regular file: a FIFO, a device, a directory or a symbolic link is refused at once with
`--tasks is not a regular file` (exit 3), never read or waited on (#815 F2). An empty flag value is no
value (`--mock-evidence ""` would otherwise read the working directory), and any flag given
twice is refused.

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
fail-closed paths, the empty, blank and CRLF log decisions and read-only.
`test/verify-run/cli.test.ts` also covers the failure paths (exit 2), and
`test/verify-run/surface.test.ts` that no agent-facing module reaches the command.

# Linux desktop fleet: N parallel Linux desktops that run the Myco gate

**Status: spec plus a simulated throughput measurement. No real number is claimed here.**
This is Workstream 2, track U, issue #668 (lead ruling 2026-11-27 ~09:4xZ; parent TIF-265).
Binding rulings, all on #668 or linked from it:

- **Real-numbers rules** (lead ~09:5xZ, on #668). Trials run real, pre-registered task sets
  only. Baselines are the strongest honest ones. Numbers come only from live runs graded by
  the independent grader. Mock and simulated runs prove plumbing only, are labelled
  MOCK/SIMULATED everywhere, and are never reported as results.
- **The fleet's first real target is the OSWorld LibreOffice subset** (#675; imported under
  #682, with OSWorld's own evaluators as ground truth). Live trial tokens go only to public
  OSWorld and WindowsAgentArena subsets. Myco-authored task sets (fc-v1, ms-long-v1, the
  capability packs, demo rows) never get live fleet trials.

## 1. Goal, and the one meaning of success

The goal is N Linux desktops on one host, each running one trial under the Myco gate, so
benchmark and capability rows can run many trials at once instead of one at a time on the Mac's
Windows VM. Unprivileged namespaces come first. A microVM backend is used only if it runs
without root and without paid cloud, on a stock CI runner or a Linux dev box. No paid cloud
boxes.

**Success has one meaning** (rule 4). On a pre-registered pilot overlap, the same real task set
must give the same verdict distribution as the Windows VM, within a pre-registered tolerance,
at N times the throughput. If the Linux desktops cannot reproduce real-task outcomes, the fleet
does not count, however fast it is. Nothing in this document measures that. The simulated
throughput in §8 is plumbing.

## 2. Architecture

The fleet adds no second runner. **The fleet runner is track L's pool**: `runPool`
(`src/parallel/pool.ts`), driven per concurrency level by `runThroughput`
(`src/parallel/throughput.ts`), with the CLI `pnpm myco-parallel`. Its design and guards are in
`docs/product/safe-parallelism.md`. This page states what the fleet relies on and adds the
committed measurement (§8).

| Layer | What | Where |
|---|---|---|
| Fleet runner | A fixed set of workers, one desktop per trial, created fresh and destroyed after | `src/parallel/pool.ts` |
| Caps | Checked before the pool starts; enforced while it runs (§6) | `src/parallel/caps.ts`, `src/parallel/linux-backend.ts` |
| Backend today | `linux-plain`: unprivileged, a private root and HOME, its own process group, its own Xvfb | `src/parallel/linux-backend.ts` |
| Backend next | strict `linux-ns` (#551): user, mount, network and pid namespaces | follow-up (§10) |
| Backend later | a rootless microVM, only at $0 | follow-up (§10) |
| Gate, per trial | The existing gated path, unchanged (`runGatedTrial`), with one vault per trial | `src/parallel/pool.ts` §2 step 5 in safe-parallelism.md |
| Throughput artifact | Raw per-trial rows plus a summary recomputed from them | `src/parallel/throughput-artifact.ts` |

The fleet does not touch the Windows VM, `scripts/vm-session.sh`, the pilot runner, ledger or
transport, `src/gate/*`, or the R1 evidence logic.

## 3. Isolation and zero contamination between desktops

The fleet reuses track L's checks unchanged (safe-parallelism.md §2 and §5):

- **Every trial gets a fresh desktop** in an empty private root that must not exist yet. A
  desktop is never reused.
- **Every trial gets a random marker** that only the harness and that trial know. Before the
  desktop is destroyed, the pool scans its tree, evidence and vault for every other trial's
  marker. A hit marks the trial `contaminated`, and it is never counted.
- **Capture follows no link and never blocks.** It refuses symlinks, hard links, FIFOs,
  devices and files over 16 MiB, each with a code.
- **The destroy report is checked.** No process may be left and the root must be gone. If
  either fails, the trial gets `teardown`.
- **A desktop that does not hide other trials' roots is never counted.** `linux-plain` leaves
  them visible, so every `linux-plain` trial carries `shared-host-dirs`. It is measured and its
  gate verdict is checked, but it is never counted as verified. Counted results need a backend
  that really hides other trials: strict `linux-ns` (#551) or a microVM.

Zero contamination is a guardrail, not a result. One contamination event in a batch voids the
batch's counts.

## 4. How a trial binds to one desktop

One trial is one run id, one desktop, one vault and one gate:

- The run id is claimed by its case-folded form, so `Run-A` and `run-a` cannot both run, and a
  lock refuses the same id in a second pool on the same lock dir.
- The desktop's root is `<run>/trials/<runId>`. The vault's root is `<run>/vaults/<runId>`,
  with a fresh key, and the desktop's root is its agent root.
- The gate is bound to `{ runId, receipt }` of that vault. The agent sends only `taskId`,
  `runId` and `claim` (`myco.gate/v1`). The fleet adds no gate input. A gate never answers
  another trial's request.
- Evidence goes to `<run>/evidence/<runId>/` only.

## 5. The gate and the independent grader per desktop

- **The gate** runs per trial on the host, from that trial's sealed capture, after the agent
  stops (§4). The agent sees codes only. Every refusal fails closed.
- **The independent grader** also runs per trial on the host, from the same captured bytes,
  after the desktop stops. It shares no code with the gate (`src/benchmark/grade` stays
  separate from `src/gate`). For the first real target (#675), ground truth is OSWorld's own
  evaluator for each task (#682), run against that trial's captured document.
- **Simulated runs grade nothing.** A scripted agent's behaviour fixes the verdict it should
  get, and the harness checks the gate's verdict against it (`correct`, `mismatches`). That is
  a plumbing check, not a grade, and it never produces a result.
- Wiring the grader into the fleet for live rows is part of the first real-target follow-up
  (§10). Until it lands, no fleet row has a grade, so no fleet row can be a result.

## 6. Hard caps, enforced in code

`caps` is a required option of `runPool`, and `runPool` itself calls `resolveCaps`
(`src/parallel/caps.ts`) before any desktop starts (`src/parallel/pool.ts`, `PoolRefused`). The
CLI passes them from its flags or its defaults. The pool refuses to start, with each problem
listed, when:

- any cap is not a positive integer;
- **the desktop count** (`maxConcurrent`) is above the hard ceiling `HARD_MAX_CONCURRENT` (64);
- **the total memory** (`memoryBudgetMb`, by default 75% of host memory) is above the host's
  memory;
- `maxConcurrent × memoryMbPerTrial` (**memory per desktop**) is above the total memory
  budget;
- the CPU budget is above the host's CPUs, or `maxConcurrent × cpusPerTrial` is above it.

While the pool runs:

- **Desktop count:** a fixed number of workers, with a guard on the live count. The peak is
  recorded (`peakConcurrent`).
- **Memory per desktop and CPU time:** the backend's watchdog samples every 200 ms. It
  destroys the whole desktop when its processes' resident memory goes above `memoryMbPerTrial`
  or their CPU seconds go above `cpuSecondsPerTrial`. The trial gets `resource-cap` and is
  never counted.
- **Wall clock:** the desktop is destroyed at `trialTimeoutMs`.

**Limit.** The watchdog caps sustained use. A spike shorter than one sample can pass it. A
kernel limit (a cgroup, or a microVM's guest RAM size) is the backend's job. `linux-plain`
has none.

The committed artifact (§8) records the caps each level ran under and the host's memory and
CPUs. Its check re-runs `resolveCaps` on those recorded caps and host, so a level whose caps
the pool would have refused fails (above the hard ceiling of 64 desktops, a memory budget
above host memory, memory or CPUs oversubscribed, recorded caps that differ from the resolved
ones). It also refuses a level that ran outside its caps: K above `maxConcurrent`, or a peak
that is missing, not a positive integer, or above K (`CAP_BREACH`).

## 7. Attempt-ledger semantics

Fleet attempts follow the R1 runner's attempt semantics exactly (`src/pilot/ledger.ts`, and
#518's hash-chained attempt ledger in `src/m2/attempt-ledger.ts` for evidence):

- Every attempt is recorded: a start before the agent launches, and an end after the trial is
  decided or faulted. Lines are only appended, never rewritten.
- **A harness fault is never an agent outcome.** A desktop that failed to start, a refused
  capture or evidence write, an incomplete scan, a failed teardown and a harness error are
  harness faults. The faulted attempt stays in the ledger, and the trial is re-run in place
  as the next attempt, linked to it (`supersedes`).
- A decided attempt is final. It is never re-run and never gets a second row.
- A start with no end (a crash) is closed as a harness fault on resume, then re-run.
- A harness fault stays in the denominator and is reported by cause. Nothing is excluded.

**This PR writes no ledger.** Its rows are simulated, and simulated rows never become
evidence. Wiring #518's ledger into the fleet for anything that could become evidence needs a
lead ruling first (§10). Before any live fleet run, the pre-registration fixes which pool
disqualifiers are harness faults and which are agent outcomes.

## 8. Simulated K-parallel throughput (MOCK/SIMULATED, plumbing only)

**Every line below is MOCK/SIMULATED.** Task set: track L's scripted `l-calc-edit` (a
plumbing task, not a benchmark task). n = 8 trials per K. Model: none (scripted agents).
Baseline: none. Grader: none (the gate's verdict is checked against each scripted behaviour's
expected verdict). Mode: mock. It is never a result, never R1 evidence and never a fleet
success.

The committed artifact is
[`docs/research/experiments/fleet-sim-throughput-2026-11-29/throughput.json`](../research/experiments/fleet-sim-throughput-2026-11-29/throughput.json)
(`myco.fleet.sim-throughput/1`). It was made on a 4-CPU, 16 GiB Linux x64 cloud container with
real headless LibreOffice Calc under one Xvfb per desktop, on `linux-plain`, with the default
caps (1024 MiB per desktop, budget 75% of host memory):

| K | trials | wall s | trials/h | correct | contaminated | peak | counted |
|---|---|---|---|---|---|---|---|
| 1 | 8 | 6.5 | 4429.4 | 8 | 0 | 1 | 0 |
| 2 | 8 | 3.4 | 8448.2 | 8 | 0 | 2 | 0 |
| 4 | 8 | 1.8 | 16125.4 | 8 | 0 | 4 | 0 |

`counted` is 0 by design: `linux-plain` never counts a trial (§3). The K = 1 level runs first
and so also pays any cold start. The ratios say nothing about real-task outcomes.

**To recompute or check it:**

```sh
pnpm myco-parallel --check-artifact docs/research/experiments/fleet-sim-throughput-2026-11-29/throughput.json
```

The check (`checkThroughputArtifact`) recomputes every summary number from the raw rows and
the measured wall time and peak, with the same function the live run uses (`pointFromRows`).
It refuses the artifact on any difference (`SUMMARY_MISMATCH`). It also refuses:

- a missing or changed MOCK/SIMULATED label, `simulated: true`, `evidence: false`, null cost
  or notice (`NOT_LABELLED_SIMULATED`);
- levels other than exactly K = 1, 2, 4, a `trialsPerN` that is not a positive integer, a
  level without `trialsPerN` rows, a level whose peak is not exactly K (it did not run K
  desktops in parallel), or run ids that are not distinct (`LEVELS`);
- a level outside its caps (`CAP_BREACH`);
- a wrong gate verdict or a blocking disqualifier (`WRONG_VERDICT`). The expected verdict is
  derived from each row's scripted behaviour, never read from the row's own `expected` field.
  Each row's behaviour must be the one the run scripted for its trial index, so every unknown
  behaviour is refused whatever its gate verdict or `expected` field says, and a row whose
  `expected` field disagrees is refused too;
- a row counted as verified without a `verified` gate verdict or with any disqualifier, or a
  `linux-plain` row that is counted or lacks `shared-host-dirs` (`COUNTED`; §3);
- a contaminated trial (`CONTAMINATED`).

The check never throws: a malformed field is refused with a code. It checks that the file is
consistent with how the run writes one. It cannot prove that a file which is consistent in
every field was not edited.

**To make a new one** (the file must not exist yet):

```sh
pnpm myco-parallel --n 1,2,4 --trials 8 --agent calc --display xvfb --allow-weak-isolation \
  --artifact <new file>
```

**In public CI**, the `safe parallelism (ubuntu-latest)` job runs the same K = 1, 2, 4
throughput with real Calc, and `test/parallel/throughput-artifact.test.ts` builds and checks an
artifact from a K-parallel run on the portable fake backend on every runner: K = 1, 2, 4 where
the host has at least 4 CPUs, and K = 1, 2 on the 3-CPU macOS runner, where the pool's cap
check (rightly) refuses 4 desktops. It also checks the committed artifact and every refusal
above, and runs `myco-parallel --artifact` end to end on the fake backend.

## 9. What is NOT claimed

- **Linux rows are not Windows rows.** A fleet row never counts as R1 evidence unless the lead
  rules so.
- **No simulated, MOCK, smoke or plumbing row is evidence.** That includes everything in §8.
- **No fleet success is claimed.** Success is only the rule-4 reproduction on real tasks (§1).
- **`linux-plain` is not a security boundary.** Other trials' roots, `/tmp` and the network
  are shared, and no `linux-plain` trial is ever counted (§3).
- **No kernel memory limit on `linux-plain`.** The per-desktop memory cap is a sampling
  watchdog there (§6).
- No real model call, no VM and no paid service is used. Cost: $0.

## 10. Follow-ups (not in this PR)

1. Adapt strict `linux-ns` (#551) into the pool as a fleet backend, plus the pool-level D1
   regression.
2. A Firecracker or other microVM backend, only if it runs rootless at $0.
3. Wire #518's hash-chained attempt ledger for anything that could ever become evidence (needs
   a lead ruling first).
4. Wire the independent grader per desktop for the first real target (OSWorld LibreOffice
   subset, #675, #682), and pre-register the pilot overlap and its tolerance against the
   Windows VM (rule 4).
5. A kernel memory limit per desktop (a cgroup in the namespace backend), so the per-desktop
   cap is hard rather than sampled.

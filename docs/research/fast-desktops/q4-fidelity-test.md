# Fast desktops Q4: the fidelity test, restored vs cold-booted

Research memo for #899, question 4 of 5 under #895. Tier 0, docs only. **Nothing here is a
result, a ruling or a scope decision.** The pass bar in §7.8 is a **proposal for the lead to fix
before any data exists**. Until a test like this passes and the lead rules, rows from restored
desktops are not evidence (#895, "Constraints"; `CLAUDE.md` §6 at `516613f7`).

Written 2026-11-29 at main `516613f7`, with no VM, container, model or paid API touched. Every
number below is either quoted from a source, with a locator, or computed in this memo, and says
which.

**Claim labels.**

| label | meaning |
|---|---|
| **[M]** | Our own measurement, already committed in this repository |
| **[C]** | Code or config read at a named commit (ours or upstream) |
| **[V]** | Vendor, project or blog claim (documentation, README, company post) |
| **[P]** | Peer-reviewed result |
| **[A]** | Arithmetic or a simulation computed in this memo (§5.5 has the script) |
| **UNVERIFIED** | Not read on the page itself in this session (see §10.2 for why) |

**Related open PRs, cited at their heads:** #741 (the public OSWorld/WAA import and R1
pre-registration draft) at `a0bb77a9`; #916 (Q2 techniques memo) at `44d382ce`. Q1 (#896) has
no PR open yet, so the baseline boot times come from the speed plan, #741 comment 7224699841, as
the brief directs.

---

## 1. Answer in one paragraph

We prove transfer with a **pre-registered, paired, randomized equivalence test** on the public
subsets that #675 allows: the same tasks, model, budget, harness, gate and grader, run on
fast-restored desktops (arm **R**) and on cold-booted desktops (arm **C**), interleaved in a
seeded random order. It has three stages. **Stage 0** compares the desktops' state right after
readiness, with no agent. **Stage 1** replays fixed action sequences in both arms and needs the
upstream evaluator to agree exactly, with no model. **Stage 2** runs the live agent, with
**k = 4 runs per task per arm on `osworld-office-v1` (117 tasks, 936 trials)** and **k = 6 on
`waa-office-v1` (64 tasks, 768 trials)**. Stage 2's primary metric is the paired difference in
success rate, read by the benchmark's own evaluator. Its equivalence margin is **±5 percentage
points**, shown by two one-sided tests (TOST) at a simulation-calibrated alpha of 0.04 per side.
Three more components follow in a fixed sequence: excess per-task disagreement, the
false-DONE rate under the gate, and steps per episode. Guardrails cover zero gate false accepts in
R, harness-fault and cap-hit rates, and configuration parity. The proposed counts give about 88%
power when runs of the same task disagree 10% of the time, but only about 48% at 20%
**[A]**. Nobody has measured that disagreement for our model on these tasks, so the test can come
back "not shown (underpowered)", and the bar treats that as not passing. **The lead or Tiffany
sets the margin, counts and bar before any data.** This memo proposes them, with reasons.

---

## 2. What "fidelity" has to mean here

### 2.1 Same disk is not same state: our own evidence

The strongest reason for a real test is already in the repository. The TIF-98 fast-reset
experiment found that a UTM configuration write before a reset makes the next boot of the
**same restored disk** reach SSH in 13 s instead of 142–151 s. Windows reports both as cold boots
(boot type `0x0`), the QEMU argv is byte-identical, and the disk marker is reverted in both
cases **[M]** (`docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:11-34` at
`516613f7`). The two states still differ after "ready": QEMU CPU four minutes after ready was
**471 s cold vs 70 s fast**, "so a trial started on a fast boot runs against a guest in a
different state from one started on a cold boot" **[M]** (same file, `:50-52`). The mechanism is
"not identified" (`:54`).

So a check that compares disks, argv or the first screenshot would have passed a desktop that is
measurably different. Myco's answer was the boot-class guard: a reset whose guest CPU at first
SSH is below 100 s is refused as not cold (`scripts/reset-trial-vm.sh:164-175, 215`;
`docs/eval-runbook.md:303-312`, both at `516613f7`) **[C]**. A fast-restored Windows desktop
would fail that guard by design. That is why it needs a test of **outcomes**, not of artefacts.

### 2.2 The upstream benchmarks do not cold-boot per task either

"Cold-booted real machine" is not the condition the public benchmarks themselves run in:

- **OSWorld** at the #741 pin `0ad41bee`: `DesktopEnv.reset()` reverts to the snapshot
  `init_state` whenever the environment was used (`desktop_env/desktop_env.py:344-378`), through
  the provider's `revert_to_snapshot`. On VMware that is `vmrun revertToSnapshot`
  (`desktop_env/providers/vmware/provider.py:93-97`). On Docker it stops and removes the
  container (`desktop_env/providers/docker/provider.py:215-216`), and the next start creates a new
  container over the VM disk bound read-only (`:121-152`) **[C]**. Whether VMware's `init_state`
  includes memory depends on how the snapshot was taken, which the code does not show:
  **UNVERIFIED**. The runner then waits a fixed 60 s after reset and 20 s before `evaluate()`
  (`lib_run_single.py:27, 65`) **[C]**.
- **WindowsAgentArena** at the #741 pin `eb220c4d`: in its remote-VM mode `reset()` does **not**
  revert a snapshot. It logs "Not implemented! Reverting to snapshot is not supported for remote
  VMs! Closing all applications instead", closes the apps and cleans up task files
  (`src/win-arena-container/client/desktop_env/envs/desktop_env.py:254-274`) **[C]**. The golden
  image is built once and shuts itself down when provisioning is done (`README.md:112-121`)
  **[V]**.

So the reference arm has to be **defined**, per OS, in the pre-registration. "Real machine" means
**the cold path Myco already treats as the R1 reference**, not bare metal, which no plan has
hardware for:

| OS / host | Arm C (reference, cold) | Arm R (candidate, fast-restored) |
|---|---|---|
| Windows, Mac + UTM | Q2's W4: disk copy-on-write restore + a cold boot that passes the boot-class guard; "This is the fidelity reference" (#916 `q2-techniques.md` W4 row, `44d382ce`) **[V]** | The technique under test, pinned by version: for example W2 (live snapshot restore) or W1 (RAM template clone on a Linux KVM host) (#916 §2.1) |
| Linux, Myco fleet | Q2's L1: a fresh container per trial from the pinned image, which the 14:05Z ruling made the R1 host (#741 `r1-public-prereg.md:29, 64` at `a0bb77a9`) **[C]** | The technique under test, for example a memory-snapshot clone (#916 §2.2, L2/L3) |

The test below is written for **one (OS, technique version, image digest) pair at a time**. A
pass covers only that pair (§7.10). The same template can also answer the separate question
#741 raises: does the Linux fleet stand in for OSWorld's reference VM? Arm C would then be the
reference VM in UTM. That is a different pair, with its own pre-registration.

### 2.3 What a fidelity failure looks like

Three shapes matter, and each needs a different detector:

1. **A shift**: R is a few points easier or harder on every task, for example because a restored
   guest is less loaded (§2.1). The success-rate TOST catches it (§3.1).
2. **A localized break**: a handful of tasks always fail on R, for example a missing
   accessibility bus or a stale clock after restore (Q3's territory, #898). A break that moves
   the mean by less than the margin is invisible to (1) by design (§5.4, "break" table). Stage 1's
   replay and the excess-disagreement component are there for it.
3. **Breaks that cancel**: some tasks get easier, others harder, and the mean does not move. Only
   per-task agreement sees this (§5.4, "cancel" table).

---

## 3. Follow-up 1: the metric

All outcomes come from the benchmark's own evaluator, unmodified: OSWorld's
`DesktopEnv.evaluate()`, with pass meaning a score of exactly 1.0, as #741 proposes
(`r1-public-prereg.md:75, 92` at `a0bb77a9`) **[C]**. Myco reads `result.txt` only. The gate
stays as it is: `myco.gate/v1` with taskId, runId and claim only (`CLAUDE.md` §6).

### 3.1 Primary: paired success-rate difference

For each task *i*, let *d_i* be R's success share over its *k* runs minus C's. The statistic
is the mean of *d_i* over tasks, Δ̂ = p̂_R − p̂_C.

Why this one:
- It is the number a reader of an R1 or capability result cares about: would the headline rate
  change if the desktops were cold-booted?
- **Paired by task** removes task difficulty from the variance. Anthropic's write-up of Miller's
  paper recommends paired differences because "the question list is shared across models"
  **[V]** (anthropic.com, "A statistical approach to model evaluations", "Recommendation #4").
- **Clustered on the task**, with repeats averaged within the task, so repeated runs of one task
  are not counted as independent evidence. The same write-up reports clustered standard errors
  "over three times as large as naive" on popular evals ("Recommendation #2") and recommends
  resampling per question and averaging ("Recommendation #3") **[V]**.

### 3.2 Per-task outcome agreement, net of the agent's own randomness

Raw R-vs-C agreement is not usable alone. The agent is stochastic, so **two cold runs of the same
task also disagree**. The metric is therefore **excess disagreement**:

```
cross_i  = share of (R run, C run) pairs on task i whose outcomes differ
within_i = mean of: share of (C run, C run) pairs that differ, and share of (R run, R run) pairs that differ
e_i      = cross_i − within_i         (needs k ≥ 2)
```

If R and C are the same environment, the expected value of *e_i* is 0 for every task. Breaks
that cancel in the mean (shape 3) push it up (§5.4, "cancel" table).

### 3.3 False completion under the gate

Stage 2 runs the R1 primary arm, `gate-before-done` (#741's arm (b),
`r1-public-prereg.md:69` at `a0bb77a9`), in both R and C, because R1 is where restored rows would
be used. Two quantities:

- **False-DONE claim rate**: the share of trials whose first DONE claim the evaluator scores
  below 1.0, before the gate acts. This measures whether the restored desktop changes how often
  the agent believes it is done when it is not. It is analysed like §3.1, as a paired
  task-level difference.
- **Gate false accepts**: a DONE the gate accepted that the evaluator fails. R1's own bar is 0
  (`r1-public-prereg.md:79`). Here it is a guardrail: **zero in R**. Any false accept in C is an
  R1 finding and goes to the lead, whatever this test says.

### 3.4 Steps and time

- **Steps per episode** (agent actions until stop): the ratio of R's mean to C's mean, task-level
  paired. A restored desktop that makes the agent take more actions changes cost and trajectory
  data even when outcomes agree.
- **Agent wall time per step**: **reported, not in the bar.** A fast-restored guest is expected
  to be less loaded than a just-booted one (§2.1, 471 s vs 70 s of CPU). Time per step can then
  differ for reasons that do not affect outcomes, and the outcome metrics already catch the cases
  where it does. #916 §4 makes the same point for warm pools: a VM handed over at 30 s and one at
  4 min start in different states (`q2-techniques.md:150-157` at `44d382ce`).
- **Cap hits**: the share of trials ending on the step or wall-clock cap, per arm. This is a
  guardrail, because a slower arm can turn successes into timeouts.

### 3.5 Not chosen, and why

- **Success rates compared without pairing**: this throws away the shared task list. It needs
  far more trials for the same precision (Recommendation #4 above).
- **"No significant difference"**: absence of evidence. The issue rules it out, and so does the
  equivalence literature: TOST exists to "statistically reject the presence of effects large
  enough to be considered worthwhile", per the abstract of Lakens (2017), *Social Psychological
  and Personality Science* 8(4):355–362 **[P]**, page not read (**UNVERIFIED**, §10.2).
- **k = 1 with Tango's or Newcombe's paired score interval**: this is the house method for
  non-inferiority (`docs/product/capability-spec.md:158-160` at `516613f7`). Tango's score
  interval for paired proportions is implemented in R's PropCIs as `scoreci.mp(b, c, n,
  conf.level)` (`R/scoreci.mp.R:1-53`, PropCIs 0.3-0, GitHub mirror `cran/PropCIs`) **[C]**.
  It is the right tool at k = 1, but k = 1 is badly underpowered here: 0.12 power at 10%
  disagreement on 117 tasks (§5.2) **[A]**.

---

## 4. Follow-up 2: the acceptable gap

### 4.1 Equivalence, not a null result

The hypotheses are inverted. H0: |Δ| ≥ δ (the arms differ by at least the margin). H1:
|Δ| < δ. Each side gets a one-sided test at alpha. Equivalence is shown when the
(1 − 2·alpha) two-sided interval for Δ lies entirely inside (−δ, +δ). This is the two
one-sided tests procedure that FDA bioequivalence guidance made standard, with each side at 5%,
read as a 90% interval inside fixed limits **[V]** (FDA, "Statistical Approaches to Establishing
Bioequivalence", 2001; page not read, **UNVERIFIED**). It is attributed to Schuirmann (1987)
**[P]**, **UNVERIFIED**.

### 4.2 Proposed margins, with reasons

| component | proposed margin | reasons |
|---|---|---|
| Success rate, Δ = p_R − p_C | **±5 percentage points** | (1) **House precedent**: every Myco parity bar uses a 5-point margin on a rate: capability non-inferiority (`docs/product/capability-spec.md:158-160`), the fast-path bar (`docs/product/fast-path.md:207-209`), the U microVM parity bar (`docs/product/linux-scale.md:420-424`), all at `516613f7` **[C]**. (2) **It is reachable**: 3 points needs about 2.8 times the trials of 5 (§5.3) **[A]**. (3) **It sits under the benchmark's own noise floor**: Epoch AI's review estimates about 10% of OSWorld tasks have serious errors (**UNVERIFIED**, page blocked, §10.2). A gap the size of that floor would make cross-environment comparisons meaningless, and 5 points is half of it. (4) It is **two-sided**: a restored desktop that makes tasks *easier* is just as unfaithful. |
| Excess disagreement, mean *e_i* | **one-sided upper bound < 5 points** | The same scale as the primary margin. If more than 1 task in 20 behaves differently between arms, beyond the agent's own randomness, results do not transfer task by task. |
| False-DONE claim rate difference | **±5 percentage points** | The same reasoning as success rate. False done is R1's subject, and this keeps both arms on one scale. |
| Steps per episode, ratio R/C | **[0.87, 1.15]** (log-symmetric, ±14%) | Steps are counts with heavy tails, and a ratio is the natural scale. ±14% keeps the cost-per-verified-task estimate inside about ±15%, which no house bar resolves finer. This has the least support of the four. Its power is **not computed** (no step-variance data for these tasks exists in the repository), so the lead may prefer to make it reported-only (§7.8, option). |

### 4.3 What a 5-point margin does **not** promise

Breaks smaller than the margin pass by design. In the simulation, a break that zeroes R on 5% of
tasks (about a 2.5-point drop) still passes the primary component 22–37% of the time on 117 tasks at p_d 0.10 **[A]**
(§5.4). Stage 1's replay (§7.5) is the deterministic backstop for that case. The report must
list every task where R and C disagree, so a reader can see small breaks the bar lets through.

---

## 5. Follow-up 3: counts and power

### 5.1 The variance model (an assumption, not a measurement)

At the true margin of 0, with *k* runs per task per arm independent given the task's success
probability π_i:

```
Var(Δ̂) = (1 / n²) Σ 2·π_i(1 − π_i) / k  =  p_d / (n·k)
```

Here **p_d is the k = 1 run-to-run disagreement**: the chance that two runs of the same task
disagree, averaged over tasks. This is the same quantity the house uses for its non-inferiority
power (`docs/product/fast-path.md:225-233` at `516613f7`) **[C]**.

**p_d is the unknown that decides everything, and nobody has measured it for our model on these
tasks.** No committed Myco data has repeated live runs on OSWorld or WAA tasks (the R1 pilot ran
5 fc-v1 trials, all `not-done`, with the agent's tools disabled: #741 comment 7224699841, "(a)")
**[M]**. A 2026 arXiv paper (2604.17849) studies repeated OSWorld runs and pass^k reliability.
It could anchor p_d, but its page was not read (**UNVERIFIED**, §10.2). The tables below therefore
sweep p_d from 0.05 to 0.30.

Simulation model **[A]**: each task is deterministic (π = 0 or 1, half each) with probability
1 − 3·p_d, or uncertain with π ~ Uniform(0, 1). That gives exactly the stated p_d. R's
probabilities are shifted so the mean difference is exactly the stated true difference. There
are 4,000 to 6,000 Monte Carlo runs per cell (Monte Carlo standard error ≤ 0.008). The
interval is a paired t interval on the task-level *d_i*.

### 5.2 Power of the primary component (±5 points, alpha 0.05 per side)

P(pass) when the true difference is 0, and when it is 2 points **[A]**:

| subset | n | p_d | k = 1 | k = 2 | k = 3 | k = 4 | k = 6 |
|---|---|---|---|---|---|---|---|
| osworld-office-v1 | 117 | 0.05 | 0.54 / 0.29 | 0.90 / 0.57 | 0.98 / 0.70 | 0.99 / 0.81 | 1.00 / 0.91 |
| osworld-office-v1 | 117 | 0.10 | 0.12 / 0.07 | 0.57 / 0.34 | 0.79 / 0.51 | 0.91 / 0.63 | 0.98 / 0.77 |
| osworld-office-v1 | 117 | 0.20 | 0.00 / 0.00 | 0.08 / 0.06 | 0.35 / 0.23 | 0.57 / 0.36 | 0.81 / 0.54 |
| osworld-office-v1 | 117 | 0.30 | 0.00 / 0.00 | 0.00 / 0.00 | 0.07 / 0.05 | 0.25 / 0.19 | 0.56 / 0.35 |
| waa-office-v1 | 64 | 0.05 | 0.26 / 0.13 | 0.62 / 0.36 | 0.80 / 0.49 | 0.90 / 0.60 | 0.97 / 0.74 |
| waa-office-v1 | 64 | 0.10 | 0.02 / 0.01 | 0.20 / 0.11 | 0.44 / 0.28 | 0.61 / 0.40 | 0.82 / 0.55 |
| waa-office-v1 | 64 | 0.20 | 0.00 / 0.00 | 0.01 / 0.00 | 0.04 / 0.03 | 0.15 / 0.11 | 0.41 / 0.27 |
| waa-office-v1 | 64 | 0.30 | 0.00 / 0.00 | 0.00 / 0.00 | 0.00 / 0.00 | 0.01 / 0.01 | 0.13 / 0.10 |

Normal-approximation check **[A]**: power ≥ 1 − β needs n·k ≥ p_d·(z₀.₉₅ + z₁₋β/₂)²/δ². For 80%
power on 117 tasks that is k = 3 at p_d 0.10 and k = 6 at p_d 0.20. On 64 tasks it is k = 6 and
k = 11. This agrees with the table.

### 5.3 The margin's price

At p_d = 0.10 and 80% power, the trials per arm scale as 1/δ² **[A]**:

| margin δ | n·k per arm | on 117 tasks, k = |
|---|---|---|
| 10 points | 86 | 1 |
| 5 points | 343 | 3 |
| 3 points | 952 | 9 |

### 5.4 The t interval is slightly liberal, so the alpha must be calibrated

With 0/1 outcomes and few disagreeing tasks, the t interval undercovers. At the margin itself
(true difference ±5 points), the false-pass rate at alpha 0.05 reached **0.059** on 117 tasks
(k = 4, p_d 0.03) and **0.063** on 64 tasks (k = 6, p_d 0.03) **[A]**. A position paper by
Bowyer, Aitchison and Ivanova (arXiv 2503.01747) argues that CLT-based error bars are too
narrow below a few hundred data points. That matches, but the page was not read
(**UNVERIFIED**). The fix is to **calibrate the per-side alpha by simulation before freezing**:

| subset | n | k | per-side alpha | worst false-pass rate over p_d ∈ {0.01 … 0.20} | power at true 0, p_d 0.05 / 0.10 / 0.20 |
|---|---|---|---|---|---|
| osworld-office-v1 | 117 | 4 | 0.050 | 0.059 | 0.99 / 0.91 / 0.55 |
| osworld-office-v1 | 117 | 4 | **0.040** | **0.048** | 0.99 / 0.88 / 0.48 |
| osworld-office-v1 | 117 | 4 | 0.030 | 0.040 | 0.99 / 0.85 / 0.40 |
| waa-office-v1 | 64 | 6 | 0.050 | 0.063 | 0.97 / 0.82 / 0.41 |
| waa-office-v1 | 64 | 6 | **0.040** | **0.048** | 0.96 / 0.79 / 0.34 |
| waa-office-v1 | 64 | 6 | 0.030 | 0.041 | 0.95 / 0.74 / 0.25 |

**Proposal: alpha 0.04 per side** (a 92% interval). Before freezing, re-run the calibration at
20,000 simulations per cell. If the upper 95% Monte Carlo bound of the worst false-pass rate
exceeds 0.05, use 0.03.

**A two-step design was tried and is not proposed.** It ran k = 2, estimated p_d from
within-arm pairs only, then set the final k. It saves trials when p_d is low, but its false-pass
rate reached 0.078 at alpha 0.05 and 0.067 at alpha 0.04 (117 tasks, p_d 0.03) **[A]**. Its
alpha would need its own calibration. A fixed design is simpler to pre-register and audit.

**What the components catch** (k = 4, alpha 0.05 per side; "a" is the success-rate TOST, "b"
the excess-disagreement bound; the script's `break` and `cancel` modes also print k = 2) **[A]**:

| scenario | 117 tasks, p_d 0.10, k = 4: P(pass a) / P(pass b) | 64 tasks, p_d 0.10, k = 4 |
|---|---|---|
| R forced to fail on 5% of tasks (≈2.5-point drop) | 0.37 / 0.58 | 0.21 / 0.47 |
| R forced to fail on 10% of tasks (≈5-point drop) | 0.07 / 0.14 | 0.05 / 0.15 |
| 10% of tasks invert on R (mean unchanged in expectation) | 0.08 / **0.007** | 0.01 / **0.02** |
| 20% of tasks invert on R | 0.00 / 0.00 | 0.00 / 0.00 |

The excess-disagreement bound is what stops cancelling breaks. Small one-directional breaks pass
both components often, which is why Stage 1 (§7.5) exists and why the report lists every
disagreeing task.

### 5.5 Proposed counts

| subset | n tasks | k per arm | trials | power at true 0, p_d 0.05 / 0.10 / 0.20 (alpha 0.04) |
|---|---|---|---|---|
| `osworld-office-v1` (#741, 117 tasks @ `0ad41bee`) | 117 | **4** | **936** | 0.99 / 0.88 / 0.48 |
| `waa-office-v1` (#741, 64 tasks @ `eb220c4d`) | 64 | **6** | **768** | 0.96 / 0.79 / 0.34 |

These are the full subsets as #741 defines them, with no task added or dropped
(`benchmark/upstream/*/manifest.json` `selectionRule` at `a0bb77a9`) **[C]**. Both are public
OSWorld or WAA tasks, so the live-run rule allows them (#675 comment 7215110124, rule 1;
`CLAUDE.md` §7). Running them still needs the brief and rulings in §8.

**Wall-time arithmetic for the Windows arm C** **[A]**: 384 cold trials × (158 s pilot median
reset + ~92 s deploy, open and seed + agent time). Reset and deploy alone come to about 26.7 h
under the VM lock, using the pilot medians from #741 comment 7224699841, "(a)" **[M]**. Agent
time is not measured for real tool use (same comment, "Caveat"). The Linux arm C is a fresh
container, so its reset is 1.09 s median to a painted Calc
(`docs/research/experiments/fleet-first-numbers-2026-11-27/results.md:35` at `516613f7`) **[M]**.

**The script** that produced every [A] number in §5 is in Appendix A, with its SHA-256. It is
pure Python + numpy, has no network or data, and runs in about 30 minutes.

---

## 6. Follow-up 4: who sets the bar

The **lead or Tiffany** fixes the bar, the margins, the counts, the alpha and the arm
definitions **before any Stage 2 trial runs**. That covers Stage 0 and Stage 1 data too, because
those already reveal R-vs-C behaviour. The memo proposes; it does not set. In practice:

1. The lead rules on every item marked **PROPOSAL** in §7.
2. The ruled version is frozen as a pre-registration file, with the hash of its canonical JSON,
   the way #741 hashes its draft (`r1-public-prereg.md:5-9` at `a0bb77a9`) **[C]**. A suggested
   location is `docs/benchmark/fidelity/<os>-<technique>-v1/prereg.json`, the lead's call.
3. Only then may Stage 0 start.
4. After any data, the `-v2` rule applies (§7.9).

---

## 7. The fidelity test, ready to pre-register

The answer wanted by #899. Fields marked **PROPOSAL** are for the lead to fix; everything else
follows from standing rules.

### 7.1 Identity

| field | value |
|---|---|
| id | `fidelity-<os>-<technique>-v1`, one per (OS, technique version, image digest) pair |
| question | Do outcomes on fast-restored desktops (R) equal outcomes on cold-booted desktops (C) within the margins, on the same public tasks? |
| status | draft until every PROPOSAL is ruled; frozen by hash; `-v2` after any data |
| evidence status of its own rows | **experiment rows, never R1 evidence**, in both arms (`CLAUDE.md` §6). R rows also fail the boot-class guard by design (§2.1) and must carry a label the R1 evidence check refuses |

### 7.2 Arms

| | Arm C, cold (reference) | Arm R, fast-restored (candidate) |
|---|---|---|
| Desktop | The reference cold path for this OS (§2.2 table). Windows: every boot classified cold by `reset-trial-vm.sh` | The technique under test, pinned: technique id and version, snapshot or template digest, the time the snapshot was taken, its maximum age (#916 §4 asks Q4 to pin this) |
| Readiness | The same readiness predicate in both arms: controller answers, screenshot non-blank, accessibility tree present where the image supports it. Then upstream's own fixed waits, unchanged (OSWorld `lib_run_single.py:27`, 60 s; `:65`, 20 s before evaluate) | the same |
| Everything else | **Identical and asserted per row:** task configs and their SHA-256 (`tasksSha256` in the #741 manifests); model id; the runner and its patch (#741 `gate-hook.md`); the action space and observation type; step, token, thinking and wall-clock budget; the gate build and its config (corrections off); the evaluator files by SHA-256 (manifest `evaluatorFiles`); the image or VM base digest; the host class; the retry budget | the same |

The agent configuration is #741's arm (b), `gate-before-done`. A pass covers that configuration
only (§7.10).

### 7.3 Randomized, interleaved order

- **The unit is a block**: one (task, repeat index) pair that holds one R trial and one C trial.
  A subset has n·k blocks.
- **Seed**: the first 16 hex characters of the frozen pre-registration's SHA-256, so the order
  cannot be chosen after the bar is known.
- **Order**: shuffle the blocks with the seed (Fisher-Yates on a seeded PRNG named in the file),
  and flip a seeded coin for which arm goes first inside each block.
- **Linux fleet**: the two trials of a block run **concurrently on the same host**. Both reach
  readiness, then a barrier starts both agents within 1 s of each other, so host load and model
  API conditions are matched. Up to K blocks run at once.
- **Windows (one VM)**: the two trials of a block run back to back in the coin's order. The
  next block starts only after both finish. A run in progress cannot change the order.
- **Blinding**: runIds are random and do not encode the arm. The arm map is a separate sealed
  file, hashed into the run record and joined only at analysis. The gate (taskId, runId, claim)
  and the evaluator (end state) are blind by construction. The agent is not blinded. Whatever it
  can observe differently, such as uptime, is part of what the test measures.
- **Drift**: because arms alternate within blocks, model-side drift over days hits both arms
  alike. The report adds Δ̂ by thirds of the run order, as a check, not in the bar.

### 7.4 Stage 0: state at readiness (no agent, no model)

- **What**: N = 20 paired readiness samples per arm (**PROPOSAL**). Each records a fingerprint
  at readiness and again 60 s later:
  - guest CPU since boot and load;
  - process list (names, counts);
  - open windows and focus;
  - screen resolution, DPI and theme;
  - clock offset to the host;
  - network identity (MAC, IP, hostname);
  - the accessibility tree's top-level shape;
  - the file-tree digest of the task-relevant directories;
  - the boot class (Windows).
- **Bar (PROPOSAL)**: every field outside a pre-registered allow-list of expected differences is
  identical. An example allow-list entry is uptime. The allow-list itself must be fixed
  before Stage 0. TIF-98 shows what this stage is for: the 471 s vs 70 s CPU difference would have
  been caught here (§2.1).
- Q3's (#898) failure-case checklist is the source for the fields. This memo does not
  duplicate it.

### 7.5 Stage 1: replay parity (no model)

- **1a, scripted sequences**: #741's five-task parity sample (calc 2, writer 2, impress 1)
  replays its known-good and known-bad sequences in both arms, 3 times each
  (`r1-public-prereg.md:76`; `src/benchmark/upstream/parity.ts:4-15` at `a0bb77a9`) **[C]**.
  **Bar**: known-good is a pass and known-bad a gradable fail in every run of both arms. That
  is #741's MATCH rule with C in the reference's place.
- **1b, recorded-trajectory replay** (after Stage 2's C arm has trajectories):
  - Replay each task's first C-arm action trajectory (`traj.jsonl`, `lib_run_single.py:49`)
    open-loop. Do it once in a fresh R desktop and twice in fresh C desktops.
  - **excess replay disagreement** = tasks where R's replay disagrees with the first C replay,
    minus tasks where the two C replays disagree.
  - **Bar (PROPOSAL)**: excess ≤ 2 tasks of 117 (≤ 1 of 64), and every disagreeing task is named
    with its cause.
  - **Why**: replay removes the model's randomness, so this is the sharpest detector of localized
    breaks (§2.3, shape 2). The replay's own timing noise is measured by the C-vs-C pair. It
    costs desktop time only.

### 7.6 Stage 2: live agent equivalence

| item | value |
|---|---|
| Tasks | All of `osworld-office-v1` (117) and, separately, all of `waa-office-v1` (64), as #741 pins them. No task added or dropped |
| Counts (**PROPOSAL**) | k = 4 per arm per task on OSWorld (936 trials); k = 6 on WAA (768 trials). Power in §5.5 |
| Harness faults | Never outcomes (`CLAUDE.md` §6). They are re-run in place, in the same block and arm order, under the existing supersede rules. If a block's retry budget (**PROPOSAL**: 3) runs out, the **whole block** leaves both arms and is listed by cause |
| Primary metric | Δ̂ = mean over tasks of (R success share − C success share) |
| Margin | ±5 points (**PROPOSAL**) |

### 7.7 Analysis script outline

A future script (suggested `src/benchmark/fidelity/analyze.ts`; not written in this docs PR). It
refuses before computing anything:

1. **The pre-registration**: its hash is a committed, frozen pre-registration, its status is not
   draft, and it has no PENDING field (the #741 `prereg.ts` pattern).
2. **Row provenance**: every row is LIVE, not simulated, not MOCK, not smoke, and graded by the
   upstream evaluator at the pin (`r1-grade.ts` stamp). Any other row fails the whole analysis,
   with a code.
3. **Parity**: every per-row configuration field in §7.2 is equal across all rows of both arms,
   except the declared arm fields.
4. **Completeness**: every block has exactly one R and one C row, or is listed as excluded with
   a harness-fault cause. A missing pair fails the analysis. The arm map's hash matches the
   sealed file.
5. **Order**: the executed block order equals the order recomputed from the seed.

Then it computes, in this fixed sequence, each step at the calibrated alpha (§5.4):

```
for each task i:
    sR[i], sC[i]   = success share over k runs                (score == 1.0)
    fR[i], fC[i]   = false-DONE claim share over k runs
    stR[i], stC[i] = mean steps over k runs
    e[i]           = cross_i − within_i                        (§3.2)
d    = sR − sC
A    = TOST(d,  margin 0.05,  alpha_cal)      # 2-sided (1 − 2·alpha_cal) t interval inside (−0.05, +0.05)
A'   = the same interval by task-cluster bootstrap, 10,000 resamples, seed = prereg hash
       → A is shown only if A and A' both pass; if they disagree: NOT_SHOWN(METHOD_DISAGREEMENT)
B    = one-sided (1 − alpha_cal) upper t bound of mean(e) < 0.05
C    = TOST(fR − fC, margin 0.05, alpha_cal)
D    = bootstrap (1 − 2·alpha_cal) interval of mean(stR)/mean(stC) inside [0.87, 1.15]
fixed sequence: A → B → C → D; a later step is tested only if every earlier one is shown
guardrails (any one fails the bar):
    gate false accepts in R  == 0
    harness-fault rate: R − C, one-sided upper bound ≤ 5 points
    cap-hit share:      R − C, one-sided upper bound ≤ 5 points
    Stage 0 passed; Stage 1a passed; Stage 1b passed
verdict ∈ { SHOWN, NOT_SHOWN(<codes>), UNDERPOWERED(<component>, observed p_d, k needed) }
```

**Output**: one JSON record and one Markdown table holding:
- every interval and n·k;
- the observed within-arm disagreement (the realized p_d);
- the k that p_d would have needed;
- the per-task table of every disagreeing task;
- Δ̂ by thirds of the run order;
- time per step per arm (reported only);
- harness faults by cause per arm.

It also lists, per sample, the provenance labels of every row it **refused**.
`UNDERPOWERED` is reported with its numbers and **never rounded to a pass or a fail**, as in the
house rule (`docs/product/capability-spec.md:164-168` at `516613f7`) **[C]**.

### 7.8 Pass bar: PROPOSAL for the lead, to be fixed BEFORE any results

> **PROPOSAL, not a ruling.** The restored technique is **faithful for (OS, technique version,
> image digest, agent configuration)** when all of these hold:
>
> 1. Stage 0: no fingerprint difference outside the frozen allow-list.
> 2. Stage 1a: MATCH on all 5 parity tasks × 2 sequences × 3 runs in both arms.
> 3. Stage 1b: excess replay disagreement ≤ 2 tasks (OSWorld) or ≤ 1 task (WAA), each explained.
> 4. Stage 2, in fixed sequence at alpha 0.04 per side (simulation-calibrated, §5.4):
>    - (A) success-rate difference inside ±5 points, by both the t interval and the bootstrap;
>    - (B) excess disagreement upper bound below 5 points;
>    - (C) false-DONE claim-rate difference inside ±5 points;
>    - (D) steps ratio inside [0.87, 1.15]. **Option for the lead**: make (D) reported-only,
>      because its power is unknown (§4.2).
> 5. Guardrails: zero gate false accepts in R; harness-fault and cap-hit rates in R no more
>    than 5 points above C (one-sided upper bound); every parity field equal.
>
> Any `UNDERPOWERED` component means **not shown**. A pass is a recommendation to the lead, who
> then rules on whether rows from that technique may stand in for cold-booted rows (#895).

Why this shape:
- **Stages 0 and 1 are cheap, need no model, and come first.** They catch most environment bugs
  without spending trial tokens.
- **The fixed sequence keeps the family-wise error at alpha**, as in the house bars
  (`docs/product/capability-spec.md:161-163`).
- **The guardrails** close the ways a restored arm could pass by losing hard trials to harness
  faults or timeouts.

### 7.9 The `-v2` rule

- Once **any** data exists for a pre-registration, a change is a new `-v2` file, never an
  in-place edit (`CLAUDE.md` §6). That covers a Stage 0 sample, a replay or a single live trial.
- The v1 data stays, and the report names both versions.
- **A change of technique version, snapshot or template digest, image digest, OS, runner,
  model id or agent configuration is a new pair**, with its own pre-registration. It does not
  inherit a pass.
- A `-v2` made **because** v1's data looked bad (for example, a widened margin after a miss) must
  say so in its first line. The v1 result is still reported as v1's result.

### 7.10 What a pass would and would not cover

- **Covered**: the named pair (OS, technique version, image digest), the named agent
  configuration (#741 arm (b)), the named task family (office tasks from that subset), and the
  model id tested.
- **Not covered**:
  - other arms, such as no-gate or self-check;
  - other task families;
  - other models;
  - transfer to bare metal;
  - the Linux fleet vs OSWorld's reference VM (a separate pair, §2.2).
- **Ongoing check (PROPOSAL, for the lead)**: after a pass, any confirmatory run that uses R
  rows also runs a pre-registered share of cold-booted sentinel trials (for example 1 in 20),
  analysed with the same Δ̂. This catches drift from a stale snapshot or template that the
  one-time test cannot.

---

## 8. Rulings and inputs this test needs (none decided here)

1. **The margins, counts, alpha, retry budget and Stage 0 allow-list** in §7 (the lead).
2. **The R technique and its pinned version, per OS**: Q2's recommendation (#916) feeds this,
   and Q3's checklist (#898) feeds Stage 0.
3. **The #741 pending rulings carry over unchanged**: `model`, `budget`, `asset-license`,
   `gate-oracle`, `model-access`, and `parity-reference-run` for the fleet-vs-reference pair
   (`r1-public-prereg.md:84-98` at `a0bb77a9`) **[C]**. `model-access` matters most: the
   pinned runner calls the API with a key, and M2's rule is $0 API spend on the Ultra plan
   (`:97-98`). Stage 2 cannot run until it is settled.
4. **A brief that assigns the runs**: Stage 0 and Stage 1 on Windows are VM work under the VM
   lock. Stage 2 is live trials. No session may run them on this memo's authority (`CLAUDE.md`
   §7).

---

## 9. Queued jobs (written down, not run)

None of these was run for this memo. Each needs a brief. Windows jobs run under the VM lock,
one at a time, by the coordinator.

| job | host | what | feeds |
|---|---|---|---|
| **F1** (VM job) | Mac, `myco-win11`, VM lock | Stage 0 fingerprint script, 20 readiness samples on the cold path, to draft the allow-list from real C-vs-C variation. Reset and boot class only; no agent, no model | §7.4 allow-list |
| **F2** (VM job) | Mac, VM lock | The same 20 samples on the R technique, once Q2 picks one (J1 in #916 §7 measures W2's restores and could share the session) | Stage 0 |
| **F3** (fleet) | Linux fleet host | F1/F2 for the fleet pair | Stage 0 |
| **F4** (VM job / fleet) | both | Stage 1a: #741 parity sample in R and C, 3 runs each, no model | Stage 1a |
| **F5** ($0, any host) | none | Re-run the §5 calibration at 20,000 simulations per cell before freezing; pick alpha | §5.4 |
| **F6** (live, needs brief and rulings) | fleet / VM | Stage 2, then Stage 1b from its C trajectories | Stage 2 |

There is one cheap way to learn p_d before freezing, so the counts can be set on data rather than
on the §5 sweep. Take the C arm's first two repeats of a few tasks from any **already-ruled**
public-subset run, if one happens first. This memo does not propose spending trials on a pilot
for that purpose. That is the lead's call.

---

## 10. Method and limits

### 10.1 Method

- I read #899 and #895 in full, with all comments (#899 had none; #895 one).
- I read the speed plan (#741 comment 7224699841), #675 and its ruling comment, #741's
  pre-registration draft, manifests and parity code at `a0bb77a9`, and the Q2 and Q5 memos at
  their heads.
- In-repo evidence: the TIF-98 experiment, the fleet numbers, the house statistical rules.
- Upstream code: OSWorld at `0ad41bee56565efe7bb3c3a5ebc67590a1b8276f` and WindowsAgentArena at
  `eb220c4dcf64babefc1bfc287edda91ab04132ed`, read from raw.githubusercontent.com.
- Statistics: the simulation in Appendix A. No live data exists to fit it, so every power
  number depends on the stated task model.

### 10.2 Blocked sources (reported verbatim, not worked around)

The session's network policy refused several hosts. These are the tool outputs, verbatim:

```
curl: (56) CONNECT tunnel failed, response 403
[agent-proxy] While this command ran, 5 connections through the agent proxy failed:
- arxiv.org:443 — connect_rejected, HTTP 403 (the egress proxy refused the connection; a refusal most often means that the host is not allowed for this session, but HTTP 408, 429 or 5xx means that the proxy was busy or failed) ×4
- xlang.ai:443 — connect_rejected, HTTP 403 (the egress proxy refused the connection; a refusal most often means that the host is not allowed for this session, but HTTP 408, 429 or 5xx means that the proxy was busy or failed)
```

```
curl: (56) CONNECT tunnel failed, response 403
000 0          (epoch.ai)
```

Four more first fetches returned `000 0` with no body, which is how curl reports a refused
CONNECT. They were pmc.ncbi.nlm.nih.gov (Lakens 2017), www.site.uottawa.ca (Tango 1998 PDF),
cran.r-project.org (the ratesci vignette) and www.hhs.gov (the FDA 2001 guidance). The proxy's
own lines for those four were hidden by a pipe in my command. No host was retried, no mirror
was tried, and no environment change was requested, as the proxy's README instructs.

Consequences:
- **No arXiv page was read**, so no arXiv number is quoted from page text. The OSWorld paper
  (2404.07972), the WAA paper (2409.08264), Miller (2411.00640), Bowyer et al. (2503.01747) and
  the OSWorld reliability paper (2604.17849) are cited only for what search-engine summaries
  said, marked **UNVERIFIED**, and nothing in the bar depends on them.
- **The OSWorld-Verified blog** (xlang.ai) and **Epoch AI's review** are UNVERIFIED for the same
  reason.
- **The peer-reviewed statistics** (Lakens 2017, Tango 1998, Schuirmann 1987) and the FDA guidance
  are cited for standard, textbook content only. Tango's interval is cross-checked against code I
  did read (PropCIs).

**A citation checker with wider network access should read these pages before merge.** The
design does not rest on them. It rests on the repository's own evidence, the upstream code at
the pins, and the simulation.

### 10.3 Limits

- **The task model in §5 is an assumption.** Real tasks may cluster differently, for example by
  app or evaluator family. The analysis therefore clusters on the task and uses a bootstrap
  cross-check, rather than trusting the model.
- **p_d is unmeasured.** If it is near 0.20, the proposed counts give about 48% (OSWorld) and
  34% (WAA) power. The likely outcome is then "underpowered", not "pass".
- **This memo names no technique.** Q2 chooses, Q3 lists what breaks; Q4 only says how to test
  the result.

---

## Sources

**In this repository (read at the commit named):**
- `docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:11-34, 50-54` at `516613f7`: fast vs cold boot of the same disk, 471 s vs 70 s CPU after ready **[M]**.
- `docs/research/experiments/tif-98-fast-reset-2026-11-26/summary.md` at `516613f7`: 25 cold boots 122–169 s, 12 fast boots 13–19 s to first SSH **[M]**.
- `docs/research/experiments/fleet-first-numbers-2026-11-27/results.md:35` at `516613f7`: fleet cold start 1.09 s median to a painted Calc **[M]**.
- `scripts/reset-trial-vm.sh:164-175, 215` and `docs/eval-runbook.md:303-312` at `516613f7`: the boot-class guard **[C]**.
- `docs/product/capability-spec.md:158-166`, `docs/product/fast-path.md:207-209, 225-233`, `docs/product/linux-scale.md:420-424` at `516613f7`: house margins, fixed-sequence testing, power rule **[C]**.
- `CLAUDE.md` §6 and §7 at `516613f7`: evidence, `-v2` and live-run rules.
- PR #741 at `a0bb77a9`: `docs/benchmark/upstream/r1-public-prereg.md:5-9, 29, 64, 69, 73-79, 84-98, 106-109`; `benchmark/upstream/osworld-office-v1/manifest.json`; `benchmark/upstream/waa-office-v1/manifest.json`; `src/benchmark/upstream/parity.ts:4-15, 142-152` **[C]**.
- PR #916 at `44d382ce`: `docs/research/fast-desktops/q2-techniques.md` §2.1 W4 row, §2.2 L1 row, §4 (`:150-157`), §7 jobs J1 and J4 **[V]** (a sibling memo, not yet citation-checked).
- Issue #741 comment 7224699841 (speed plan, 2026-11-27): "(a) Measured time per trial", the pilot table and "Caveat" **[M]**. <https://github.com/kodingcills/Myco/pull/741#issuecomment-7224699841>
- Issue #675 and comment 7215110124: public-subset rule. <https://github.com/kodingcills/Myco/issues/675#issuecomment-7215110124>

**Upstream code (read):**
- OSWorld @ `0ad41bee`: <https://github.com/xlang-ai/OSWorld/blob/0ad41bee56565efe7bb3c3a5ebc67590a1b8276f/desktop_env/desktop_env.py> lines 212-260, 324-334, 344-378; `desktop_env/providers/vmware/provider.py` lines 87-97; `desktop_env/providers/docker/provider.py` lines 121-152, 212-216; `lib_run_single.py` lines 27, 49, 65, 69 **[C]**.
- WindowsAgentArena @ `eb220c4d`: <https://github.com/microsoft/WindowsAgentArena/blob/eb220c4dcf64babefc1bfc287edda91ab04132ed/src/win-arena-container/client/desktop_env/envs/desktop_env.py> lines 244-274 **[C]**; `README.md` lines 112-121, 139 **[V]**.
- PropCIs 0.3-0, `R/scoreci.mp.R` lines 1-53 (Tango's paired score interval), GitHub mirror <https://github.com/cran/PropCIs/blob/master/R/scoreci.mp.R> **[C]**.

**Vendor / blog (read):**
- Anthropic, "A statistical approach to model evaluations" (2024-11-19; modified 2026-10-13), sections "Recommendation #2", "#3", "#4", "#5": <https://www.anthropic.com/research/statistical-approach-to-model-evals> **[V]**.

**Cited, not read in this session (UNVERIFIED, §10.2):**
- Lakens, D. (2017). Equivalence Tests: A Practical Primer for t Tests, Correlations, and Meta-Analyses. *Social Psychological and Personality Science* 8(4):355–362. <https://pmc.ncbi.nlm.nih.gov/articles/PMC5502906/> (abstract) **[P]**.
- Tango, T. (1998). Equivalence test and confidence interval for the difference in proportions for the paired-sample design. *Statistics in Medicine* 17:891–908 **[P]**.
- Schuirmann, D. J. (1987). A comparison of the two one-sided tests procedure and the power approach for assessing the equivalence of average bioavailability. *J. Pharmacokinetics and Biopharmaceutics* 15:657–680 **[P]**.
- FDA (2001). Statistical Approaches to Establishing Bioequivalence (guidance for industry). <https://www.hhs.gov/guidance/sites/default/files/hhs-guidance-documents/FDA/Statistical-Approaches-to-Establishing-Bioequivalence.pdf> **[V]**.
- Miller, E. (2024). Adding Error Bars to Evals. arXiv:2411.00640 (latest version not checked).
- Bowyer, Aitchison, Ivanova (2025). arXiv:2503.01747 (latest version not checked).
- Xie et al. (2024). OSWorld. arXiv:2404.07972 (latest version not checked).
- Bonatti et al. (2024). Windows Agent Arena. arXiv:2409.08264 (latest version not checked).
- arXiv:2604.17849 (2026), repeated-run reliability on OSWorld (latest version not checked).
- XLANG Lab, "OSWorld-Verified" (2025-07-28): <https://xlang.ai/blog/osworld-verified> **[V]**.
- Epoch AI, "What does OSWorld tell us about AI's ability to use computers?": <https://epoch.ai/blog/what-does-osworld-tell-us-about-ais-ability-to-use-computers> **[V]**.

---

## Appendix A: the power and calibration script

`q4_power.py`, SHA-256 `7c06a7319bad63930aa3856e791274336b85f5c564bc2bb0a057b8d3c716b0a4`
(of the listing below, saved as a file with a trailing newline). Run with `python3 -I q4_power.py <mode>`, where mode is
`analytic`, `grid`, `size`, `size2`, `break`, `cancel`, `adaptive` or `calib`. Seeds are fixed
in the code, so a re-run reproduces every table in §5 exactly. It is a docs appendix, not
repository code.

<details>
<summary>Script listing</summary>

```python
"""Q4 fidelity test: power of the proposed equivalence components.

Pure Python + numpy. No network, no data. Monte Carlo under a stated task model.

Task model (stated assumption, not a measurement):
  - n tasks; each task i has a true success probability pi_i on the cold arm C.
  - A share f of tasks is "uncertain" with pi_i ~ Uniform(0, 1); the rest are
    deterministic (pi_i = 0 or 1, half each). Then the k=1 between-run discordance
    p_d = E[2 pi (1 - pi)] = f / 3, so f = 3 * p_d.
  - Restored arm R: an additive shift of pi_i, clipped to [0, 1], sized by
    bisection so the mean difference is exactly delta (exact_shift); or a
    "break" in which a share g of tasks has R success forced to 0; or a "flip"
    in which a share g of tasks has pi -> 1 - pi on R.
  - Every run is an independent Bernoulli given pi_i. k runs per task per arm.

Components (as proposed in the memo):
  (a) TOST on the mean task-level paired difference d_i = mean(R_i) - mean(C_i):
      (1 - 2*alpha) two-sided t interval inside (-margin, +margin); alpha 0.05 per
      side unless a mode says otherwise ("size2" and "calib" vary it).
  (b) Excess discordance e_i = cross_i - within_i (needs k >= 2): one-sided 95%
      t upper bound of mean(e) below margin_e.
"""
import math
import sys

import numpy as np

T95 = {63: 1.6694, 116: 1.6581}  # one-sided 0.95 quantile of Student t at df


def tq(df):
    return T95.get(df, 1.645)


def draw_pi(rng, n, p_d):
    f = min(1.0, 3.0 * p_d)
    pi = np.where(rng.random(n) < 0.5, 0.0, 1.0)
    unc = rng.random(n) < f
    pi[unc] = rng.random(unc.sum())
    return pi


def exact_shift(pi_c, delta):
    """R probabilities whose mean exceeds the C mean by exactly delta.

    A plain clip(pi + delta) shrinks the shift, because tasks at 0 or 1 cannot
    move past the bound. Bisect on the additive shift c so that
    mean(clip(pi + c)) - mean(pi) == delta for this draw of tasks.
    """
    if delta == 0:
        return pi_c.copy()
    lo, hi = (0.0, 1.0) if delta > 0 else (-1.0, 0.0)
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        got = np.clip(pi_c + mid, 0.0, 1.0).mean() - pi_c.mean()
        if got < delta:  # got rises with mid, for either sign of delta
            lo = mid
        else:
            hi = mid
    return np.clip(pi_c + 0.5 * (lo + hi), 0.0, 1.0)


def one_trial(rng, n, k, p_d, delta, brk, margin, margin_e):
    pi_c = draw_pi(rng, n, p_d)
    pi_r = exact_shift(pi_c, delta)
    if brk > 0:
        broken = rng.random(n) < brk
        pi_r = np.where(broken, 0.0, pi_r)
    c = (rng.random((n, k)) < pi_c[:, None]).astype(float)
    r = (rng.random((n, k)) < pi_r[:, None]).astype(float)
    d = r.mean(1) - c.mean(1)
    dbar = d.mean()
    se = d.std(ddof=1) / math.sqrt(n) if n > 1 else 0.0
    half = tq(n - 1) * se
    pass_a = (dbar - half > -margin) and (dbar + half < margin)
    pass_b = None
    if k >= 2:
        cross = np.abs(r[:, :, None] - c[:, None, :]).mean(axis=(1, 2))
        iu = np.triu_indices(k, 1)
        wc = np.abs(c[:, :, None] - c[:, None, :])[:, iu[0], iu[1]].mean(1)
        wr = np.abs(r[:, :, None] - r[:, None, :])[:, iu[0], iu[1]].mean(1)
        e = cross - 0.5 * (wc + wr)
        ebar = e.mean()
        se_e = e.std(ddof=1) / math.sqrt(n)
        pass_b = (ebar + tq(n - 1) * se_e) < margin_e
    return pass_a, pass_b, pi_c.mean()


def power(n, k, p_d, delta=0.0, brk=0.0, margin=0.05, margin_e=0.05, sims=4000, seed=899):
    rng = np.random.default_rng(seed)
    pa = pb = 0
    for _ in range(sims):
        a, b, _ = one_trial(rng, n, k, p_d, delta, brk, margin, margin_e)
        pa += a
        pb += bool(b)
    return pa / sims, (pb / sims if k >= 2 else float("nan"))


def analytic_k_needed(n, p_d, margin=0.05, alpha=0.05, power_target=0.8):
    # TOST at a true difference of 0: power ~ 2*Phi(margin/SE - z_a) - 1.
    # Power >= target  <=>  margin/SE >= z_a + z_{1-(1-target)/2}.
    # With SE^2 = p_d / (n*k) (k runs per task per arm, independent given pi_i):
    #   n*k >= p_d * (z_a + z_{1-(1-target)/2})^2 / margin^2.
    z_a = 1.6449
    z_half_beta = {0.8: 1.2816, 0.9: 1.6449}[power_target]
    need = (z_a + z_half_beta) ** 2 * p_d / margin ** 2
    return need / n  # k such that n*k >= need


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "grid"
    if mode == "grid":
        print("| subset | n | p_d (k=1 discordance) | k | runs per arm | P(pass a), true diff 0 | P(pass a), true diff 2 pts | P(pass b), true equal |")
        print("|---|---|---|---|---|---|---|---|")
        for name, n in (("osworld-office-v1", 117), ("waa-office-v1", 64)):
            for p_d in (0.05, 0.10, 0.20, 0.30):
                for k in (1, 2, 3, 4, 6):
                    a0, b0 = power(n, k, p_d)
                    a2, _ = power(n, k, p_d, delta=0.02, seed=900)
                    bs = "n/a (k=1)" if k < 2 else f"{b0:.2f}"
                    print(f"| {name} | {n} | {p_d:.2f} | {k} | {n*k} | {a0:.2f} | {a2:.2f} | {bs} |")
    elif mode == "size":
        print("| subset | n | p_d | k | true diff | P(pass a) (false pass) |")
        print("|---|---|---|---|---|---|")
        for name, n in (("osworld-office-v1", 117), ("waa-office-v1", 64)):
            for p_d in (0.10, 0.30):
                for k in (2, 4):
                    for delta in (-0.05, 0.05):
                        a, _ = power(n, k, p_d, delta=delta, seed=901)
                        print(f"| {name} | {n} | {p_d:.2f} | {k} | {delta*100:+.0f} pts | {a:.3f} |")
    elif mode == "break":
        print("| subset | n | p_d | k | broken share of tasks | P(pass a) | P(pass b) |")
        print("|---|---|---|---|---|---|---|")
        for name, n in (("osworld-office-v1", 117), ("waa-office-v1", 64)):
            for p_d in (0.10, 0.20):
                for k in (2, 4):
                    for brk in (0.05, 0.10):
                        a, b = power(n, k, p_d, brk=brk, seed=902)
                        print(f"| {name} | {n} | {p_d:.2f} | {k} | {brk*100:.0f}% | {a:.3f} | {b:.3f} |")
    elif mode == "cancel":
        # Task-specific breaks that cancel in the mean: share g of tasks flips
        # pi -> 1 - pi on R (deterministic tasks invert). Mean success is unchanged
        # in expectation when the base rate is 0.5.
        print("| subset | n | p_d | k | flipped share | P(pass a) | P(pass b) |")
        print("|---|---|---|---|---|---|---|")
        for name, n in (("osworld-office-v1", 117), ("waa-office-v1", 64)):
            for p_d in (0.10, 0.20):
                for k in (2, 4):
                    for g in (0.10, 0.20):
                        rng = np.random.default_rng(903)
                        pa = pb = 0
                        sims = 4000
                        for _ in range(sims):
                            pi_c = draw_pi(rng, n, p_d)
                            flip = rng.random(n) < g
                            pi_r = np.where(flip, 1.0 - pi_c, pi_c)
                            c = (rng.random((n, k)) < pi_c[:, None]).astype(float)
                            r = (rng.random((n, k)) < pi_r[:, None]).astype(float)
                            d = r.mean(1) - c.mean(1)
                            half = tq(n - 1) * d.std(ddof=1) / math.sqrt(n)
                            pa += (d.mean() - half > -0.05) and (d.mean() + half < 0.05)
                            cross = np.abs(r[:, :, None] - c[:, None, :]).mean(axis=(1, 2))
                            iu = np.triu_indices(k, 1)
                            wc = np.abs(c[:, :, None] - c[:, None, :])[:, iu[0], iu[1]].mean(1)
                            wr = np.abs(r[:, :, None] - r[:, None, :])[:, iu[0], iu[1]].mean(1)
                            e = cross - 0.5 * (wc + wr)
                            pb += (e.mean() + tq(n - 1) * e.std(ddof=1) / math.sqrt(n)) < 0.05
                        print(f"| {name} | {n} | {p_d:.2f} | {k} | {g*100:.0f}% | {pa/sims:.3f} | {pb/sims:.3f} |")
    elif mode == "adaptive":
        # Two-step design: step A runs k=2 per arm; the pooled WITHIN-arm discordance
        # (C1 vs C2 and R1 vs R2 only; no R-vs-C comparison) estimates p_d; the final k
        # is ceil(p_d_hat * (1.6449 + 1.2816)^2 / margin^2 / n), clamped to [2, K_MAX].
        # If the clamp binds (k needed > K_MAX) the design stops as "underpowered"
        # before any R-vs-C statistic is computed (counted here as not passed).
        K_MAX = 8
        print("| subset | n | p_d | true diff | mean final k | P(stop underpowered) | P(pass a) |")
        print("|---|---|---|---|---|---|---|")
        for name, n in (("osworld-office-v1", 117), ("waa-office-v1", 64)):
            for p_d in (0.05, 0.10, 0.20, 0.30):
                for delta in (0.0, -0.05, 0.05):
                    rng = np.random.default_rng(904)
                    sims = 4000
                    pa = stops = 0
                    ks = []
                    for _ in range(sims):
                        pi_c = draw_pi(rng, n, p_d)
                        pi_r = exact_shift(pi_c, delta)
                        c = (rng.random((n, K_MAX)) < pi_c[:, None]).astype(float)
                        r = (rng.random((n, K_MAX)) < pi_r[:, None]).astype(float)
                        pd_hat = 0.5 * (np.abs(c[:, 0] - c[:, 1]) + np.abs(r[:, 0] - r[:, 1])).mean()
                        need = math.ceil(pd_hat * (1.6449 + 1.2816) ** 2 / 0.05 ** 2 / n)
                        if need > K_MAX:
                            stops += 1
                            continue
                        k = max(2, need)
                        ks.append(k)
                        d = r[:, :k].mean(1) - c[:, :k].mean(1)
                        half = tq(n - 1) * d.std(ddof=1) / math.sqrt(n)
                        pa += (d.mean() - half > -0.05) and (d.mean() + half < 0.05)
                    mk = f"{np.mean(ks):.1f}" if ks else "n/a"
                    print(f"| {name} | {n} | {p_d:.2f} | {delta*100:+.0f} pts | {mk} | {stops/sims:.3f} | {pa/sims:.3f} |")
    elif mode == "size2":
        # False-pass rate at the margin (true diff exactly -5 / +5 pts), fixed k, and the
        # two-step design, each at per-side alpha 0.05 and 0.04 (t quantiles hard-coded).
        TQ = {(116, 0.05): 1.6581, (63, 0.05): 1.6694, (116, 0.04): 1.7690, (63, 0.04): 1.7810}
        K_MAX = 8
        print("| subset | n | p_d | design | per-side alpha | P(pass a) at -5 pts | P(pass a) at +5 pts | P(pass a) at 0 |")
        print("|---|---|---|---|---|---|---|---|")
        for name, n in (("osworld-office-v1", 117), ("waa-office-v1", 64)):
            for p_d in (0.03, 0.05, 0.10):
                for design in ("fixed k=2", "fixed k=4", "two-step"):
                    for alpha in (0.05, 0.04):
                        t = TQ[(n - 1, alpha)]
                        z_a = 1.6449 if alpha == 0.05 else 1.7507
                        res = []
                        for delta in (-0.05, 0.05, 0.0):
                            rng = np.random.default_rng(905)
                            sims = 6000
                            pa = 0
                            for _ in range(sims):
                                pi_c = draw_pi(rng, n, p_d)
                                pi_r = exact_shift(pi_c, delta)
                                c = (rng.random((n, K_MAX)) < pi_c[:, None]).astype(float)
                                r = (rng.random((n, K_MAX)) < pi_r[:, None]).astype(float)
                                if design == "two-step":
                                    pd_hat = 0.5 * (np.abs(c[:, 0] - c[:, 1]) + np.abs(r[:, 0] - r[:, 1])).mean()
                                    need = math.ceil(pd_hat * (z_a + 1.2816) ** 2 / 0.05 ** 2 / n)
                                    if need > K_MAX:
                                        continue
                                    k = max(2, need)
                                else:
                                    k = int(design.split("=")[1])
                                d = r[:, :k].mean(1) - c[:, :k].mean(1)
                                half = t * d.std(ddof=1) / math.sqrt(n)
                                pa += (d.mean() - half > -0.05) and (d.mean() + half < 0.05)
                            res.append(pa / sims)
                        print(f"| {name} | {n} | {p_d:.2f} | {design} | {alpha:.2f} | {res[0]:.3f} | {res[1]:.3f} | {res[2]:.3f} |")
    elif mode == "calib":
        # Calibrate the per-side alpha of the fixed design: the largest false-pass rate
        # at the margin over a nuisance grid of p_d must stay <= 0.05.
        def zq(p):
            # inverse normal CDF by bisection on erf
            lo, hi = -10.0, 10.0
            for _ in range(100):
                mid = 0.5 * (lo + hi)
                if 0.5 * (1 + math.erf(mid / math.sqrt(2))) < p:
                    lo = mid
                else:
                    hi = mid
            return 0.5 * (lo + hi)

        def tqa(alpha, df):
            # Cornish-Fisher expansion of the Student t quantile
            z = zq(1 - alpha)
            return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2)

        print("| subset | n | k | per-side alpha | max false pass over p_d grid (at p_d) | power at true 0, p_d 0.05 / 0.10 / 0.20 |")
        print("|---|---|---|---|---|---|")
        grid = (0.01, 0.02, 0.03, 0.05, 0.10, 0.20)
        for name, n, k in (("osworld-office-v1", 117, 4), ("waa-office-v1", 64, 6)):
            for alpha in (0.05, 0.04, 0.03, 0.025):
                t = tqa(alpha, n - 1)
                worst = (0.0, None)
                pw = {}
                for p_d in grid:
                    for delta in (-0.05, 0.05, 0.0):
                        rng = np.random.default_rng(906)
                        sims = 6000
                        pa = 0
                        for _ in range(sims):
                            pi_c = draw_pi(rng, n, p_d)
                            pi_r = exact_shift(pi_c, delta)
                            c = (rng.random((n, k)) < pi_c[:, None]).astype(float)
                            r = (rng.random((n, k)) < pi_r[:, None]).astype(float)
                            d = r.mean(1) - c.mean(1)
                            half = t * d.std(ddof=1) / math.sqrt(n)
                            pa += (d.mean() - half > -0.05) and (d.mean() + half < 0.05)
                        rate = pa / sims
                        if delta == 0.0:
                            pw[p_d] = rate
                        elif rate > worst[0]:
                            worst = (rate, p_d)
                print(f"| {name} | {n} | {k} | {alpha:.3f} | {worst[0]:.3f} (p_d {worst[1]:.2f}) | {pw[0.05]:.2f} / {pw[0.10]:.2f} / {pw[0.20]:.2f} |")
    elif mode == "analytic":
        print("| n | p_d | k for 80% power | k for 90% power |")
        print("|---|---|---|---|")
        for n in (117, 64):
            for p_d in (0.05, 0.10, 0.20, 0.30):
                k80 = math.ceil(analytic_k_needed(n, p_d, power_target=0.8))
                k90 = math.ceil(analytic_k_needed(n, p_d, power_target=0.9))
                print(f"| {n} | {p_d:.2f} | {k80} | {k90} |")
```

</details>

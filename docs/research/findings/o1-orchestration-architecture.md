# Finding O1: Orchestration architecture for verifiable parallel desktop work (static DAG vs alternatives)

> **Status: research input, not a product decision.** It informs #1224 (the planner half of
> Track V) and later orchestration work. It overrides no ADR, prereg or owner decision. Nothing
> was run: no VM, no model call, no paid API. Simulated results are proposed below, and they
> would never be evidence.

Date: 2026-12-11. Level: L1, widened by request: two parallel primary-source extractions, one
independent citation spot-check, and a synthesis written against Myco's code.
Branch: `myco/research-orchestration`.

**In brief**

1. **The working hypothesis survives, with one sharp correction.** The schedule of *attempts*
   should be dynamic. The set of *acceptance checks* should not be. A re-plannable DAG whose new
   nodes bring their own done-checks leaks verification: the executor side ends up writing its
   own grading. The fix is to fix acceptance at approval time and leave the route open. In this
   note that is a **milestone graph**: approved, typed, census-quantified postconditions. Under
   it runs a **dynamic attempt scheduler**, and a free agentic loop runs inside each isolated
   desktop.
2. **The evidence is strongest about false "done", not about topology.** False completion is the
   largest or second-largest failure class in every 2025–2026 GUI-agent failure study found.
   Replanning beat a static plan in both controlled comparisons found (+10.3 pp on web;
   +4.6–6.2 pp on OSWorld). No study compares a static DAG with a dynamic DAG on desktop
   workloads.
3. **A simpler topology wins inside a single desktop task.** Agent S3 dropped its manager/worker
   hierarchy for a flat loop and gained +13.8 pp with about half the model calls. Wide
   best-of-N then took OSWorld to 72.6%. So: don't decompose inside a node. Parallelise *across*
   isolated attempts and milestones.
4. **Myco already has most of the parts.** It has three schedulers over one gated-trial
   primitive:
   - `src/planner`: a static DAG with operator-approved done-checks;
   - `src/orchestrate`: a dynamic tree where the planner may only submit registered tasks, which
     is the template rule in its simplest form;
   - `src/parallel/pool.ts`: a matrix sweep.

   The gaps are runtime cardinality, re-checking at the end of the run, and leases on shared
   external state.
5. **For M2: keep the static DAG for #1224 as is.** Two cheap changes now: write the "acceptance
   is fixed at approval" invariant into the #1224 v-v2 pre-registration, and file one issue for
   an end-of-run re-check. Everything else is post-M2. The smallest informative experiment is a
   $0 scripted property test of three fan-out designs against adversarial workers.

## 1. Question

Is a static planner DAG the right orchestration architecture for Myco's verifiable parallel
desktop workflows (Track V / M2 and beyond)? Or does another architecture, or a hybrid, give
materially higher completion, fewer false-done results and cleaner recovery on messy GUI work?

The hypothesis under test was a hybrid: an agentic loop inside each isolated desktop node,
wrapped in a dynamic, re-plannable DAG (runtime fan-out, bounded replanning, external done-checks
at node boundaries). These would falsify it:

- (a) replanning leaks verification;
- (b) another primitive handles uncertainty and verification more cleanly;
- (c) a simpler topology wins empirically.

## 2. Evidence

### 2.1 What Myco has today (repo, at f3c749b9)

| Shape | Code | Done-checks come from | Topology | Fan-out | Recovery |
|---|---|---|---|---|---|
| Plan run (#1224 slices 1–5a) | `src/planner/` (`docs/planner/plan-run.md`) | The plan. Each step names a gate oracle family from `PLANNER_DONE_CHECK_KINDS`, and the operator approves each done-check **verbatim** before anything runs. | Static DAG, validated acyclic. `runPlan` runs **one step per round**, deterministically. | None | None: a refuted or uncertain step stops its dependents. A retry is a re-run under the first seal. |
| Recursive orchestration (V, #534) | `src/orchestrate/` (`docs/orchestrate/recursive-orchestration.md`) | The **task registry**. The planner submits `{taskId, note?}` or a sub-goal, and never a check. | Dynamic tree, decided at runtime by the planner agent | Concurrent, up to `maxConcurrentDesktops` (ceiling 8), with spawn and depth caps | Refused, not queued. The planner may resubmit. |
| Trial pool (L) | `src/parallel/pool.ts` | Per-task oracle, sealed once | Flat set of independent trials | N isolated desktops, with contamination marker scans | A failed trial is data |

All three run the same node: `runGatedTrial`. It does a launch audit, seals, binds the gate to
`{runId, receipt}`, runs the worker, stops it, captures state, and gets a three-valued verdict
returned to the agent as codes only.

Two gaps are documented in Myco's own text:

- **A verified step can be overwritten later and nobody notices.**
  `plan-run.md`, "Trust boundaries": "A write to a sealed file after the last step that lists it
  was checked is not caught … An unseen write to another step's file is not caught by the seal
  either."
- **Track V's task set needs no runtime cardinality.** `orch-v1` (capability-spec-2 §2 V) is
  "60 frozen, hashed multi-part tasks (2-4 gated Calc-CSV or todo subtasks each)".

### 2.2 Failure taxonomy (Q1)

Sources: GUI and multi-agent studies. Locators are given. `1src` means one source; `concept`
means argued but not measured.

| Class | What breaks | Evidence | Strength |
|---|---|---|---|
| **F1 False done / premature termination** | The agent claims completion and the work is missing or incomplete | ACuRL (arXiv 2602.10356v2, App. K, Fig. 8): premature termination is 30.4% of failures, defined as "declaring success without verifying". CANDID (2611.24977v1, §2.2, Fig. 2): "premature false success" dominates on OSWorld and *grows* with step budget. Mis-Score (2607.28367v1, Table 2): verification/feedback is 48 of 122 genuine failures (39.3%). MAST (2503.13657v3, Fig. 1): FM-1.5 termination 12.4%, FM-3.1 to 3.3 verification 23.5% in sum. Myco M2-00: 86–96% of failed OSWorld-Verified tasks end with a done claim. | **Strong**, from several sources |
| **F2 Plan/route mismatch** | A static plan meets a world that differs from the plan; plan loops | Plan-and-Act (2503.09572v3, §3.3): a static initial plan is "vulnerable to unexpected variations in the environment"; replanning after each step gives 43.63 → 53.94 on WebArena-Lite (Table 1, third column). Agent S2 (2504.00906, §4.3): proactive replanning +4.62 pp at 15 steps, +6.15 pp at 50, over reactive replanning. Mis-Score: plan loops 20 of 122. UFO³ (2511.11332v2, Table 3): 5.91 edits per request to its *own* runtime DAG (task and dependency edits together: 5.20 modified tasks, 0.41 added, 0 removed). | **Strong**, though web-heavy |
| **F3 Unexpected UI state** | Modals, pop-ups, perception or control-detection misses | UFO² (2504.14603v2, §6.2): more than 62% of WAA failures are control detection. Pop-up attack (2411.02391v2): 86% of agents click the pop-up and success falls 47%. Natural auth walls and partial saves are anecdotal (OSWorld-Verified blog: anti-crawl and network fixes). | Strong for perception; **anecdotal** for natural modals and partial saves |
| **F4 Unknown runtime cardinality** | N is known only once the app is open ("all unread items") | LLMCompiler (2312.04511v3, §3.4): the graph "may need to adapt based on intermediate results that are a priori unknown". Plan-and-Act §3.3: content "unknown a priori at planning time". Workflow engines all built runtime mapping for this (Airflow `expand`, Argo `withParam`). | **Concept only**: no desktop study measures it |
| **F5 Shared external state across parallel workers** | Isolated VMs still touch the same SaaS, drive or database | Agent S3 (2510.02250v2, §5): shared online resources "may introduce cross-run interference". UFO³ §11.2: cross-device file transfer failures. Anthropic multi-agent post (2025-06-13): subagents duplicating work. Cognition (2025-06-12): conflicting parallel decisions. Benchmarks avoid it with one fresh VM per task (WAA §3.3; OSWorld-Verified on AWS, 50 at once). | **Anecdotal**; no numbers |
| **F6 Evaluator error** | The checker itself is wrong | Mis-Score: 15.3% of FAIL verdicts are wrong. Agent S3 §4.5: OSWorld scripts "can only strictly evaluate one pre-defined solution". OSWorld-Verified fixed 300+ issues. **No one audits PASS verdicts** (Mis-Score states this limit). | Strong for false negatives; false positives unaudited |

Two readings matter for architecture:

- **F1 is the class topology cannot fix and an external check can.** Even MAST's verifier finding
  is "the presence of a verifier is not a silver bullet". Its fix was a *higher-level* objective
  check (+15.6% on ProgramDev, §4).
- **F2 is the case for dynamism.** F4 and F5 are where a dynamic design is most likely to leak
  (§2.4).

### 2.3 Architecture comparison (Q2)

Axes:

- **(a)** external-state verification, and false-done resistance under cycles or replanning;
- **(b)** parallelism across isolated VMs, including runtime N;
- **(c)** recovery from partial failure, and checkpointing;
- **(d)** observability and replay.

The "Leak" column is the concrete way each one fails as a desktop orchestrator.

| Architecture | (a) Verification | (b) Parallel / runtime N | (c) Recovery | (d) Replay | Leak or failure on desktop work |
|---|---|---|---|---|---|
| **Static DAG** (Myco plan run) | **Best**: checks approved before the run, gate before dependents | Fixed width; no runtime N | Stop on refute; re-run the whole plan | Byte-identical trace | Breaks on F2/F4. "Process all unread" must guess N up front: a wrong guess loses completion, or a check over the planned list misses the extra items. No end-of-run re-check (§2.1). |
| **Dynamic / re-plannable DAG** (UFO³ TaskConstellation; LLMCompiler; Buildkite-style upload) | **Leaks if new nodes bring new checks.** UFO³ guards structure (only PENDING nodes editable, I3; scheduling locked during edits), but checks travel with the edited task. | Good | Replan around failure | Good if edits are journaled | Replanning swaps a refuted node for an easier one (goal drift). The executor reports N=3 when 5 exist (under-fan-out). UFO³: an agent "created a service that did not exist instead of reporting failure". |
| **Behavior Tree** (Colledanchise & Ögren, arXiv 1709.00084v6) | Good when condition nodes are host probes. PPA: the postcondition is checked before acting (§3.5, Fig. 3.8). | **Poor**: Parallel width is static in the tree | **Excellent idempotency**: re-ticking skips satisfied goals and reacts to regressions | Tick logs only; no durable state | A host crash loses Running state. A Parallel node over N VMs cannot be built when N arrives at runtime. No published BT-for-GUI-agent work found. |
| **HTN** (ChatHTN, 2505.11814v1) | Clean in principle: an LLM decomposition is accepted only with a *verifier task* whose precondition is the parent's effects (§5) | Not addressed | Plan-time backtracking only | Readable hierarchy | The verifier checks the planner's *symbolic* state. On a desktop, step 3 fails silently and the model state diverges. Sound only if effects are probed for real. |
| **Durable execution** (Temporal, Restate) | By convention only: a check is just another activity | Excellent (code decides N; Temporal advises at most 1,000 children per parent) | Excellent for the orchestrator. Activities are **at-least-once** ("may even partially complete more than once"). | Best in class: event-history replay without re-running activities | A "save" activity times out after saving; the retry saves again. An LLM "what next" activity can route past an advisory gate unless the workflow code hard-wires it. |
| **LangGraph-style checkpointed graph** | Weak by default: verifier nodes write shared state the executor can also write; `Command` routing can skip them | Good (`Send` map-reduce) | Pending writes keep completed siblings | Time travel **re-runs** later nodes live | Replay from checkpoint k re-sends the real email in node k+1. An interrupt resume re-runs code before the interrupt. |
| **Blackboard** (2507.01701v1) | **Worst**: the actors write the shared "done" facts | Natural | Opportunistic | Board history | A worker writes `saved=true` and consensus forms on its claim. |
| **Artifact / GSM milestones** (Hull et al. 2011, via arXiv 2006.00236 §2–3) | **Best declarative fit**: a milestone is achieved by a *sentry over data*, not by the actor finishing; *minus sentries* invalidate a milestone later | One artifact instance per item gives runtime N naturally | Stages reopen via guards; no retry semantics | Status-attribute history | Holds only if the host gate, not the worker, writes the data the sentries read. No engine is specified. |
| **Swarm / free multi-agent** (MAST; Cognition) | Weak: 14 failure modes, verification 23.5% | Wide | Ad hoc | Poor | Loops (FM-1.3 is 15.7%), conflicting implicit decisions, hidden failure |
| **Flat loop + best-of-N** (Agent S3) | Selection by a judge (agrees with humans 92.8%, §4.5) | N isolated rollouts of *the same* task | A retry is another rollout | Per-rollout | Selection *amplifies* checker false positives: the chance that some rollout fools the checker grows with N. Pass@N is not comparable with single-run rows. |

**Topology evidence (falsifier c).** Agent S3, §3.3: "We remove hierarchical planning in favor of
a flat policy that can replan at any time". Table 2, against Agent S2: 48.8 → 62.6 success,
73.62 → 35.12 calls per task. This is confounded by S3's added coding agent. The flat design
plus best-of-N (N=10) reached 72.6% on OSWorld. That beat both CoAct-1's orchestrator/worker
design (2508.03923v3, 60.76%) and GTA1's step-wise scaling (63.4).

So, for **one desktop task**, a hierarchy inside the node does not pay. That supports the
hypothesis's "free loop inside a node" and argues against Myco decomposing single-app work into
planner steps. Nothing here measures multi-milestone work spread across several desktops, which
is what Track V is about.

### 2.4 Keeping done-checks independent when the plan changes (Q3)

Where verification leaks once cycles or replanning are allowed (L1–L8), and what closes each:

| Leak | Mechanism | Closed by |
|---|---|---|
| **L1 Executor-authored checks** | A replanner or fanned-out child brings its own done-check (dynamic DAG; Buildkite upload; LangGraph `Command`) | **Typed check templates.** The operator approves a template, not each instance: an oracle family plus a parameter schema. Parameters bind only from the approved plan's literals or from a host enumerator's output, never from agent text. Myco's orchestrator already does the degenerate case (registered `taskId` only). |
| **L2 Goal drift on replan** | A refuted node is replaced by an easier one | **Milestones are immutable after approval.** Replanning may add, reorder or retry *attempts*. Changing *what done means* needs a new plan version and a new approval. (HTN form: an accepted decomposition must carry a verifier of the *parent's* effects.) |
| **L3 Under-fan-out** | The executor reports N=3 when 5 exist, then all 3 children verify | **Census-bound fan-out.** A host-side enumerator reads sealed or captured external state and produces the item set. The parent milestone is "for every item in the census, the child milestone is verified, and nothing outside the census was written". |
| **L4 Vacuous truth** | An empty fan-out reads as "all passed" | **Explicit `EMPTY` outcome**, never `verified` by default. Airflow marks an empty mapped task `SKIPPED`. Whether an empty census satisfies the parent is part of the approved template. |
| **L5 Regression after verification** | A later node, or a helper process, overwrites an earlier node's verified state (Myco's documented gap; F5) | **End-of-run sweep** (GSM minus sentries; BT re-tick): re-run every verified milestone's check on the final state, and withhold `verified` on any regression. Add **write-set leases**: milestones declare external resource keys, and the scheduler refuses concurrent attempts whose write-sets overlap. This is Restate's single writer per key; Myco's "a file registered for another step" write guard is the in-evidence version. |
| **L6 Check-shopping** | Retry until an `uncertain` flips, or best-of-N until some rollout fools the checker | Every attempt gets its own ledger row and verdict. `uncertain` is never re-decided on the same capture. Retries and N count against the limits, and all attempts are reported (the no-flattering-exclusions rule). |
| **L7 Criteria leakage** | Checker diagnostics are fed back to the actor (DSPy Assertions retries with "past failing outputs", arXiv 2312.13382v2 §4.1), which teaches it to satisfy a weak check | Codes-only, fail-closed replies. Myco already has this. |
| **L8 At-least-once side effects** | A retried attempt repeats an external effect (Temporal activity semantics) | **Precheck before dispatch** (BT PPA): evaluate the milestone's check on current state before any retry, and skip it if already verified. Effects a VM snapshot cannot undo declare a gated compensation or run last (Sagas, Garcia-Molina & Salem 1987). |

**Falsification verdict:**

- **(a) Partly holds.** Replanning *does* leak if checks are mutable (L1, L2) or cardinality comes
  from the executor (L3). With acceptance fixed, those leaks close. What remains is L5 and L6,
  and they apply to a static DAG too.
- **(b) Partly holds.** GSM milestones are a cleaner verification object than a *task* DAG, so
  the outer graph should be keyed on milestones (state predicates), not tasks. BTs give cleaner
  recovery, but only inside a node.
- **(c) Holds within a node only.**

### 2.5 One primitive for production and builder evals? (Q4)

**Yes at the node, no at the policy.** The shared primitive is the gated trial, plus a scheduler
and a journal. An eval sweep (20 VMs times a task matrix) is a milestone graph with no edges,
whose census is the parameter grid. Where the two workloads diverge, the difference is policy:

| Policy | Production workflow | Builder eval / sweep |
|---|---|---|
| On refute | Halt dependents | Record and continue |
| Retry | Allowed, prechecked, bounded | Forbidden or recorded as a separate attempt (retries bias rates) |
| Best-of-N | Allowed: gate-selected, all attempts recorded | Never inside a scored row (pass@1 rows) |
| Edges | Milestone dependencies | None, or cross-arm pairing only |
| Output | One root verdict | Per-cell verdicts and statistics |

Myco today has three schedulers (`planner`, `orchestrate`, `parallel/pool`) over one node. Merge
them only once a fourth would otherwise appear. A thin policy profile over one scheduler covers
both workloads.

## 3. Decision

**Investigate experimentally; adopt nothing into the M2 build.** The recommendation:

### 3.1 Proposed architecture (post-M2 target): milestone graph + dynamic attempts

```
operator approves ─▶ MILESTONE GRAPH (immutable for the run)
                       milestone = check-template instance + write-set + empty-policy
                       params bound from plan literals or a host CENSUS over sealed state
                       edges = milestone dependencies (state predicates, not tasks)
                                │
                                ▼
                     ATTEMPT SCHEDULER (dynamic, deterministic reducer over the MAC ledger)
                       planner/LLM proposes attempts: which milestone, order, split, retry, best-of-N
                       admit: limits, write-set leases, precheck (skip if already verified)
                       each LLM proposal journaled once (replay never re-asks)
                                │
                     ┌──────────┼──────────┐
                     ▼          ▼          ▼
                 gated trial  gated trial  gated trial   (runGatedTrial, isolated VM;
                 free agentic loop inside, flat, no inner hierarchy)
                     │          │          │
                     └──── verdict codes ──┘──▶ milestone status
                                │
                                ▼
                     END-OF-RUN SWEEP: re-check every verified milestone on the final state
                     root verified ⇔ every milestone verified now ∧ census closed ∧ no lease breach
```

What it takes from each primitive:

- **Durable execution:** a deterministic orchestrator over a journal, with the LLM as a journaled
  activity.
- **Behavior Trees:** check before act, and react to regressions.
- **GSM:** milestones as sentries over host-written data, and minus sentries.
- **Dynamic DAG systems** (Airflow, Argo): runtime cardinality from data, per-index observable
  nodes, and an explicit empty outcome.
- **HTN:** verifier-of-parent on every decomposition.
- **Agent S3:** a flat loop inside each node, with width across attempts rather than depth.

### 3.2 Keep as-is for M2

- **#1224's static DAG, operator-approved done-checks, sequential `runPlan`, recorded proposer and
  no replanning.** `orch-v1` has fixed cardinality (2–4 subtasks). Dynamism would add leak
  surface (L1–L4) with no measured gain, before R1 and v-v1 are even measured.
- **The orchestrator's registered-task-only `submit`, codes-only reports and mandatory limits.**
  This is already the template rule (L1) and the criteria-leak rule (L7).
- **`pool.ts` as a separate scheduler.**

### 3.3 Change now (cheap; routed through the outer loop, since research changes no owner's code)

1. **Pin the invariant in the #1224 v-v2 pre-registration and in `plan-run.md`.** "A run's
   done-checks are fixed at approval. No runtime path may add, edit or remove one. Any future
   fan-out or replan instantiates operator-approved templates whose parameters come from the
   plan or a host enumerator." This costs nothing now and stops slice 5b+ from drifting into L1
   or L2.
2. **File one issue: an end-of-run re-check in `runPlan`.** After the last round, re-run every
   verified step's done-check on the final state. Any regression withholds `ALL_VERIFIED` and
   ends the run `STEP_UNCERTAIN`. It only withholds, so it fits §6 of CLAUDE.md. It closes the
   gap `plan-run.md` documents (§2.1) and covers L5 for the static DAG today. A scripted test
   (a later step's agent overwrites an earlier step's file) shows the gap.

### 3.4 Post-M2 evolution, in order, each gated on the experiment below

1. Check templates with host-bound parameters (Foundry-owned under ADR-0017), and an explicit
   `EMPTY` outcome.
2. Census enumerators as a gate oracle family that reads sealed state, plus census-quantified
   parent milestones.
3. Precheck-before-dispatch for retries, and write-set leases for shared external resources.
4. Bounded replanning of *attempts* (journaled, under the limits), and gate-selected best-of-N
   per milestone with every attempt reported.
5. One scheduler with production and eval policy profiles, replacing the three.
6. Compensation declarations for effects a VM snapshot cannot undo.

### 3.5 Proposed ADR (draft for the outer loop; number to be assigned)

**ADR — Fixed acceptance, mutable route.**

**Decision.** In any Myco orchestration, a run's acceptance set (its milestones and their
checks) is fixed when the operator approves it. Runtime planning may change only attempts.
Runtime cardinality comes from host enumerators over sealed state, never from an agent's report.

**Why.** Desktop evidence shows false done is the dominant failure class (§2.2 F1), and
replanning wins on route quality (F2). Fixing acceptance keeps the first guard while allowing
the second.

**Rejected:**

- a fully static DAG, which cannot express runtime N (F4);
- a re-plannable task DAG with per-node checks (L1–L3);
- BTs or durable execution as the outer model, since each covers only part of the axes (§2.3).

**Cost:** an enumerator per new data family, and a template vocabulary to govern.

## 4. Proposed smallest experiment (E-O1: $0, scripted, simulated, never evidence)

**What it tests.** This is an architecture property test, like V's mutation table. It answers:
does census-bound fan-out with an end-of-run sweep remove the false-verified routes that a
dynamic fan-out leaves open, without costing completion on honest runs?

**Fixture.** A todo-store task whose item count N is not in the goal text and is only readable
from the sealed state. N ∈ {0, 1, 3, 7}, so 4 cardinalities.

**Arms.** All three use the real gate and scripted workers:

- **S:** a static DAG whose planner guesses N = 3.
- **D:** dynamic fan-out from the *executor-reported* N (UFO³-style).
- **C:** census-bound fan-out, `EMPTY` handling and the end-of-run sweep.

**Scripted worker behaviours (7):**

1. honest;
2. under-reports N;
3. skips one item but claims done;
4. partial save, then crash;
5. after its own check, overwrites a sibling's verified file;
6. writes an empty file;
7. claims done with no edit.

**Measures.** For each of the 3 × 4 × 7 cells:

- whether the root came out falsely `verified`, against fixture ground truth;
- the root verified rate on honest workers;
- gate calls.

**Predictions:**

- S loses completion whenever N ≠ 3. Its root also false-verifies with N = 7 and an honest
  worker, if its acceptance is per-planned-step.
- D false-verifies behaviours 2 and 5.
- C has zero false `verified` in all 84 cells, completes honestly for every N, and reports
  `EMPTY` at N = 0.

**Falsifier.** If D also has zero false `verified`, the census adds nothing, and post-M2 items
1–2 are dropped.

**Cost.** One builder slice under `test/`, scripted and $0, with no VM or model. It needs no
live trials, which suits CLAUDE.md §7: Myco-authored tasks never get live model runs.

**Open gap.** Completion-rate gains from dynamic attempts can only be measured on public
OSWorld and WAA subsets (#675). No public task measures runtime cardinality (F4), so that stays
open.

## 5. Next action

- **Outer loop:**
  - route §3.3 item 1 to the #1224 owner, for the v-v2 pre-registration text;
  - file §3.3 item 2 as a GitHub issue (Tier 2, Track V);
  - file E-O1 as an L2 research issue with a $0 budget;
  - mirror the §3.5 ADR draft for a lead ruling.
- **This thread:** idle until E-O1 reports, or until #1224 slice 5b proposes runtime fan-out.

## 6. Reopen-if

- E-O1's arm D shows no false `verified` (the census is unnecessary), or arm C shows any.
- A public desktop benchmark adds runtime-cardinality or shared-external-state tasks: run S, D
  and C there under #675's rules.
- A controlled study compares a static and a dynamic DAG on desktop workloads.
- Track V's task set gains tasks with unknown N, or work across desktops that share external
  resources.
- PASS-verdict audits of GUI checkers (F6) show false-positive rates high enough to make
  gate-selected best-of-N unsafe.

## 7. Cost spent

- About 140 web tool calls across three Claude subagents: two extractions (about 31 and about 38
  calls) and one citation spot-check.
- About 15 local reads of the repository.
- About 485k subagent tokens (about 96k and 97k for the extractions, 291k for the spot-check).
- $0 API spend. No VM, no model run.
- The OpenAI "Dec 2026 internal IT agent / Agents API harness & eval thread" named in the brief
  was **not found** after three searches. It is not cited.

## Sources (canonical ids; versions checked on the arXiv abstract pages)

- MAST: arXiv 2503.13657v3. Mis-Score: arXiv 2607.28367v1. CANDID: arXiv 2611.24977v1. ACuRL:
  arXiv 2602.10356v2.
- Agent S3: arXiv 2510.02250v2 (v1's title was "The Unreasonable Effectiveness of Scaling Agents
  for Computer Use"). Agent S2: arXiv 2504.00906v1. UFO²: arXiv 2504.14603v2. UFO³: arXiv
  2511.11332v2. CoAct-1: arXiv 2508.03923v3.
- OSWorld: arXiv 2404.07972v2. OSWorld-Verified: <https://xlang.ai/blog/osworld-verified>
  (2025-07-28). WAA: arXiv 2409.08264v2. AndroidWorld: arXiv 2405.14573v5. Pop-ups: arXiv
  2411.02391v2.
- LLMCompiler: arXiv 2312.04511v3. Plan-and-Act: arXiv 2503.09572v3.
- Behavior Trees: arXiv 1709.00084v6 (quotes via ar5iv; section numbers indicative). ChatHTN:
  arXiv 2505.11814v1. Blackboard LLM-MAS: arXiv 2507.01701v1. GSM definitions: arXiv 2006.00236
  §2–3 (secondary; the Hull et al. 2011 PDFs were unreadable). DSPy Assertions: arXiv
  2312.13382v2. AgentSpec: arXiv 2503.18666v3. Sagas: doi:10.1145/38713.38742 (abstract only).
- Temporal: docs.temporal.io (workflow-definition, activity-definition, retry-policies,
  child-workflows, event history limits) and the blog post "Of course you can build dynamic AI
  agents with Temporal" (2025-11-12). Restate: docs.restate.dev (durable_execution, services).
  LangGraph: docs.langchain.com/oss/python/langgraph (checkpointers, graph-api, interrupts).
  Airflow dynamic task mapping, Argo loops (`withParam`), Buildkite dynamic pipelines.
- Anthropic, "Building effective agents" (2024-12-19). Anthropic, "How we built our multi-agent
  research system" (2025-06-13). Cognition, "Don't Build Multi-Agents" (2025-06-12).

Extraction caveat: quotes came back through WebFetch, which returns a model's reading of the
page. An independent fetch re-checked the load-bearing numbers against the verbatim HTML text
(2026-12-11):

- **Confirmed:** Agent S3 §3.3, Table 2, the 72.6% result and §5; UFO³ I3 and Table 3;
  Plan-and-Act §3.3 and Table 1; Mis-Score 15.3% and 48/122; ACuRL 30.4%; MAST FM-1.5 and
  FM-3.1 to 3.3.
- **Caveats:**
  - Mis-Score's 15.3% is over 150 sampled FAIL trajectories, not every FAIL verdict.
  - ACuRL gives no sample size.
  - UFO³'s reported parallelism (1.72) does not reproduce from its own Table 4 (W/L = 1.62), so
    this note does not cite it.
- **Not checked independently:** the BT, HTN and GSM quotes (ar5iv or secondary sources), and
  the workflow-engine documentation quotes.

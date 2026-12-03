# Recursive orchestration (capability track V)

Status: M2 capability track V, Tier 2. Code: `src/orchestrate/`. Tests: `test/orchestrate/`
($0: scripted planners, scripted mock desktop workers, the real vault and sealed gate).
Measurement is **not** part of this change (see "Measurement bar proposal" below).

## What it adds

A planner agent breaks a goal into sub-tasks and hands each to a desktop worker agent.
Myco runs every worker as its own gated trial and **verifies the worker's result before the
planner can use it**. The planner can also hand a sub-goal to a sub-planner, which spawns its
own workers under the same limits (recursion).

```
operator (host)                         planner (agent)
  Orchestrator ── PlannerHandle ───────▶ submit({ taskId, note? })
    │                                    submit({ kind: "planner", goal })
    │  admit (every limit, host-side, synchronous)
    │  provision isolated trial (track L interface)
    │  runGatedTrial: launch audit → seal → sealed gate bound to this run
    │                 → worker runs → stop → capture → gate.check
    │  optional independent grader
    │  ledger row (MAC-chained)
    └──▶ Report { status, verdict, gateCodes, codes } ──▶ planner
```

A worker's report has `status: "done"` only when:

1. the gate decided the trial from the sealed host capture, with `verdict: "verified"`,
   `accepted: true` and `ORACLE_PASS`; and
2. when the operator configured an independent grader, the grader said `pass`; and
3. the verdict row was written to the orchestrator ledger; and
4. the run was not halted (kill switch, wall budget, ledger failure) while it was in flight.

Every other outcome reaches the planner as what it is: `refuted`, `uncertain`, `unverified`
(no verdict: launch audit refused, worker crashed, isolation failed, ledger failed),
`refused` (a limit or a malformed submission) or `killed`. A sub-planner's report is `done`
only when it has at least one child and every child is `done`.

A planner's handle **closes when its planner returns** (or is cut off by a halt). Its
children are then final: a submission through a kept handle is refused `PLANNER_ENDED` (or
`RUN_NOT_ACTIVE` once the run is over) and starts nothing, so no trial runs outside the
recorded tree. Spawn before you return.

## Limits (mandatory, host-side, fail closed)

`OrchestratorLimits` (`src/orchestrate/limits.ts`, `myco.orchestrate.limits/v1`). Every field is
required and must be a positive integer no larger than its absolute ceiling; unknown fields
are refused. There is no "unlimited", and no huge value makes a cap effectively unbounded.

The ceilings are defined in one place, `LIMIT_CEILINGS` in `src/orchestrate/limits.ts`. They are
the lead's ruled values (comment 7281516885 on #866, 2026-11-30). Against the frozen v-v1 values,
the token, cost, price and wall ceilings are 10x. The four structural ceilings (depth, desktops,
spawns per planner, total spawns) are 2x: depth and desktop fan-out are the runaway risk, and
nothing in M2 needs more than twice v-v1.

| Limit | Ceiling | v-v1 value | Ceiling / v-v1 |
|---|---|---|---|
| `maxTotalTokens` | 4 000 000 | 400 000 | 10x |
| `maxTokensPerWorker` | 800 000 | 80 000 | 10x |
| `maxEstimatedCostMicroUsd` | 40 000 000 | 4 000 000 | 10x |
| `estimateMicroUsdPerMInputTokens` | 20 000 000 | 2 000 000 | 10x |
| `estimateMicroUsdPerMOutputTokens` | 100 000 000 | 10 000 000 | 10x |
| `maxWallMs` | 18 000 000 (5 h) | 1 800 000 | 10x |
| `maxDepth` | 4 | 2 | 2x |
| `maxConcurrentDesktops` | 8 | 4 | 2x |
| `maxSpawnsPerPlanner` | 16 | 8 | 2x |
| `maxTotalSpawns` | 24 | 12 | 2x |

Any real run above these ceilings needs a lead ruling. Any run whose real spend exceeds the
approved caps needs Tiffany. A test pins each ceiling's exact value, and another checks this
table against `LIMIT_CEILINGS`.

`maxWallMs` stays far below 24 h and below `setTimeout`'s 2^31-1 ms limit, so the wall timer is
always armed with the real budget; a value above the ceiling is refused at construction, before
any timer is armed (a timer overflow is never what stops a run).

| Limit | Meaning | Refusal code |
|---|---|---|
| `maxTotalTokens` | All tokens in the run (workers and planners) | `BUDGET_TOKENS` |
| `maxTokensPerWorker` | Reserved for each worker at spawn; a live transport must cap the worker at it (V-live, not in this change) | `BUDGET_TOKENS` |
| `maxEstimatedCostMicroUsd` | Estimated cost ceiling (micro-USD, a token-derived ESTIMATE, never billed USD) | `BUDGET_COST` |
| `estimateMicroUsdPerM{Input,Output}Tokens` | Operator prices for the estimate | (n/a) |
| `maxWallMs` | Wall clock from `run()`; at the deadline the run halts and in-flight workers are aborted | `BUDGET_WALL` |
| `maxDepth` | Deepest node (root planner 0, its workers 1) | `DEPTH_CAP` |
| `maxConcurrentDesktops` | Worker trials live at once | `CONCURRENCY_CAP` |
| `maxSpawnsPerPlanner` | Workers and sub-planners one planner may spawn ("max workers per planner") | `PLANNER_SPAWN_CAP` |
| `maxTotalSpawns` | Spawns in the whole run (the storm cap) | `TOTAL_SPAWN_CAP` |

Budget rules:

- **Reservation.** A worker spawn is admitted only if used + reserved + `maxTokensPerWorker`
  stays within `maxTotalTokens` (and likewise for the cost estimate, reserving every token at the
  dearer price). The total therefore holds with every desktop busy.
- **Unmetered is not free.** Usage comes from the host's meter (`WorkerTransport.usage()`,
  `Orchestrator.chargePlanner`), never from the worker's claim. A `null` or malformed usage
  (including a negative count, which would otherwise credit the budget), or a trial that never
  reached the meter, makes the run's estimated cost `null` (never 0) and refuses every later
  spawn (`BUDGET_UNMETERED`).
- Concurrency is refused, not queued: a planner may resubmit after a worker finishes.

### Kill switch

The kill-switch file is **mandatory** (#862). `OrchestratorConfig.killSwitchFile` is a required
field, and the constructor refuses (so no run can start) unless it is a non-empty absolute path
that no agent can reach, with no NUL byte and no trailing separator, a file name of at most
NAME_MAX (255) bytes and a whole path under PATH_MAX (1024, the macOS value) bytes, in a parent
that exists and is a directory, that is not already present, and that is not the ledger path
(after resolving `.`, `..` and symlinks: the run's first ledger row would halt it). The constructor then proves
the switch works: it creates the literal path exclusively (so an operator can write it: a
missing, non-directory or unwritable parent fails here), checks that the watcher's own test
(`existsSync` of the same string) sees it, and removes it again. A path an operator write
cannot turn into a file the watcher sees is therefore never accepted. This holds for every run, `mock` included:
no flag, provenance, environment variable or config makes it optional, and `src/orchestrate`
reads no environment variable or argv at all. The path is captured in a private field at
construction, so editing the config object afterwards cannot disable it. The kill-file
scenarios (writing it halts every in-flight worker, a spawn after it is written, halted while
provisioning, halted before launch) each run under both provenances, `mock` and `live`, on the
mock transport ($0), and V-M49 and V-M50 make the file inert for `live` runs only.

`Orchestrator.kill(detail)` (operator API) or the operator kill-switch file (checked at every
spawn and polled every `KILL_FILE_POLL_MS` = 100 ms while the run is active) halts the run: every in-flight worker's `AbortSignal` fires, every later spawn is refused
`KILLED`, in-flight results come back `killed` (never `done`), and a `halt` row records the
code, the detail and the in-flight node ids. The halt is also a `limitsHit` entry (parent
`null`). A halt latches; nothing un-halts a run. A worker admitted before the halt but
still provisioning its desktop when the halt lands never launches: after `provision` returns,
and before any transport is created, the orchestrator checks the halt, tears the desktop down
and records the worker `killed` (a harness outcome). No transport was created, so its meter was
never read: the worker counts as unmetered and the run's cost is `null`, never 0. That holds
whether the worker settles before run end (its `verdict` row has `usage: null`) or after (it is
recorded with an `abandoned` row, below). `kill()` before `run()` halts at 0 ms, and its
`halt` row follows `run-start`.

A halt (kill switch, wall budget or ledger failure) ends the run **whenever it lands**: no
planner waits on a child past it, even when the child's transport never settles. A child still
running when the run ends is recorded `killed` with an `abandoned` row, before `run-end`, and
counts as unmetered (cost `null`). If it settles later it is handed back `killed` and writes
nothing. Stopping the agent and releasing its desktop on abort is the transport's job (the
trial's `release` runs when the transport settles); the live transport that guarantees it is
V-live.

### Control properties and the mutation table (#862)

The bar's step 1 (`docs/product/capability-spec-2.md`, "Pre-registered bar") needs each control
disabled in turn and every mutant killed. `test/orchestrate/control-table.ts` holds one named
test (scenario) per control and one source mutant per way of disabling it;
`test/orchestrate/control-mutation.test.ts` runs every scenario against the real orchestrator,
then, for each mutant, applies its one exact edit to a temp copy of `src/orchestrate` (never the
repo) and requires the named test to fail within 6 s. Each edit's text must occur exactly once
in its file, so the table cannot drift from the code silently. An unmutated copy loaded the same
way must pass every scenario, so a kill is the mutation's doing. Scenarios bound every wait with
an explicit deadline (2-4 s), so a mutant that would let a run go on forever is killed by an
assertion, never by a hang. All of it is $0: mock transport, mock desktop, no model, no network.

| Mutant | Control | Mutation (in `src/orchestrate/`) | Killing test |
|---|---|---|---|
| V-M01 | total tokens | `orchestrator.ts` `#admit`: drop the `BUDGET_TOKENS` check | total tokens: a spawn that would take the run past maxTotalTokens is refused BUDGET_TOKENS |
| V-M02 | per-worker tokens | `orchestrator.ts` `#admit`: a worker reserves 0 tokens, not `maxTokensPerWorker` | per-worker tokens: each in-flight worker reserves maxTokensPerWorker, so concurrent spawns cannot overrun the total |
| V-M03 | cost | `orchestrator.ts` `#admit`: drop the `BUDGET_COST` check | cost: a spawn whose cost reservation would pass maxEstimatedCostMicroUsd is refused BUDGET_COST |
| V-M04 | wall time (spawn-time clock check) | `orchestrator.ts` `#admit`: drop the wall-clock halt | wall time (clock): no spawn once maxWallMs is spent, and the run halts BUDGET_WALL |
| V-M05 | wall time (run timer) | `orchestrator.ts` `run`: the `maxWallMs` timer does nothing | wall time (timer): at maxWallMs the run halts BUDGET_WALL and in-flight workers are killed |
| V-M06 | depth | `orchestrator.ts` `#admit`: drop the `DEPTH_CAP` check | depth: a spawn deeper than maxDepth is refused DEPTH_CAP |
| V-M07 | concurrency (max desktops) | `orchestrator.ts` `#admit`: drop the `CONCURRENCY_CAP` check | concurrency (max desktops): worker spawns beyond maxConcurrentDesktops are refused CONCURRENCY_CAP |
| V-M08 | spawn cap per planner | `orchestrator.ts` `#admit`: drop the `PLANNER_SPAWN_CAP` check | spawn cap per planner: a planner's spawn past maxSpawnsPerPlanner is refused PLANNER_SPAWN_CAP |
| V-M09 | total spawn cap | `orchestrator.ts` `#admit`: drop the `TOTAL_SPAWN_CAP` check | total spawn cap: a spawn past maxTotalSpawns is refused TOTAL_SPAWN_CAP |
| V-M10 | kill switch (operator API) | `orchestrator.ts` `kill()`: does nothing | kill switch (operator API): kill() aborts every in-flight worker and ends the run |
| V-M11 | kill latch (a halted run admits nothing) | `orchestrator.ts` `#admit`: drop `if (this.#halt) return this.#halt.code` | kill latch: once halted, every later spawn is refused KILLED and nothing launches |
| V-M12 | kill latch (the first halt stands) | `orchestrator.ts` `#haltWith`: a later halt replaces the first | kill latch: the first halt stands; a later kill or limit never replaces it |
| V-M13 | kill file (polled while the run is active) | `orchestrator.ts` `run`: the poll never sees the file | kill file: writing it halts every in-flight worker, at every depth, promptly (mock and live) |
| V-M14 | kill file (checked at every spawn) | `orchestrator.ts` `#admit`: the spawn-time check never sees the file | kill file: a spawn after the file is written is refused KILLED before anything launches (mock and live) |
| V-M15 | kill file mandatory (validation bypassed) | `orchestrator.ts` constructor: take `killSwitchFile` unvalidated | kill file is mandatory: construction is refused without an absolute, writable, operator-only killSwitchFile (mock and live) |
| V-M16 | kill file mandatory (absolute path) | `orchestrator.ts` `mandatoryKillFile`: drop the absolute-path check | kill file is mandatory: construction is refused without an absolute, writable, operator-only killSwitchFile (mock and live) |
| V-M17 | kill file mandatory (its directory exists) | `orchestrator.ts` `mandatoryKillFile`: drop the directory check | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M18 | kill file mandatory (not agent-reachable) | `orchestrator.ts` `mandatoryKillFile`: drop the agent-reachable check | kill file is mandatory: construction is refused without an absolute, writable, operator-only killSwitchFile (mock and live) |
| V-M19 | kill file captured at construction | `orchestrator.ts` `run`: poll the path read from the config object | kill file is captured at construction: editing the config object afterwards cannot disable it |
| V-M20 | null-cost refusal (later spawns refused) | `orchestrator.ts` `#admit`: drop the `BUDGET_UNMETERED` check | null-cost refusal: unmetered usage makes the cost null (never 0) and refuses every later spawn BUDGET_UNMETERED |
| V-M21 | null-cost refusal (cost is null, never 0) | `orchestrator.ts` `#totals`: report the metered cost even when usage was unmetered | null-cost refusal: unmetered usage makes the cost null (never 0) and refuses every later spawn BUDGET_UNMETERED |
| V-M22 | halt on a ledger-write failure | `orchestrator.ts` `#log`: a failed write does not halt | ledger-write failure halts the run: LEDGER_FAILED, and nothing spawns even after the ledger recovers |
| V-M23 | limits mandatory (constructor parses them) | `orchestrator.ts` constructor: take `limits` unparsed | limits are mandatory: construction is refused when any limit is missing, non-positive, fractional, non-finite, unsafe or not a number |
| V-M24 | limits mandatory (a missing field is refused) | `limits.ts` `parseLimits`: skip a missing field | limits are mandatory: construction is refused when any limit is missing, non-positive, fractional, non-finite, unsafe or not a number |
| V-M25 | limits mandatory (zero and negative refused) | `limits.ts` `parseLimits`: drop `value < 1` | limits are mandatory: construction is refused when any limit is missing, non-positive, fractional, non-finite, unsafe or not a number |
| V-M26 | limits mandatory (non-finite and unsafe refused) | `limits.ts` `parseLimits`: drop `Number.isSafeInteger` | limits are mandatory: construction is refused when any limit is missing, non-positive, fractional, non-finite, unsafe or not a number |
| V-M27 | kill file never inert (no trailing separator) | `orchestrator.ts` `mandatoryKillFile`: drop the trailing-separator check | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M28 | kill file never inert (no NUL byte) | `orchestrator.ts` `mandatoryKillFile`: drop the NUL check | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M29 | kill file never inert (name within NAME_MAX) | `orchestrator.ts` `mandatoryKillFile`: drop the NAME_MAX check | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M30 | kill file never inert (path within PATH_MAX) | `orchestrator.ts` `mandatoryKillFile`: drop the PATH_MAX check | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M31 | kill file never inert (parent is a directory, not merely present) | `orchestrator.ts` `mandatoryKillFile`: `statSync(dirname).isDirectory()` becomes `existsSync(dirname)` | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M32 | kill file never inert (not already present) | `orchestrator.ts` `mandatoryKillFile`: drop the already-present check | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M33 | kill file never inert (operator write proven at construction) | `orchestrator.ts` `mandatoryKillFile`: drop the create, see and remove probe | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M34 | kill file never inert (the construction probe is removed) | `orchestrator.ts` `mandatoryKillFile`: the probe file is left in place | kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent |
| V-M35 | halt before launch (no trial starts after a halt) | `orchestrator.ts` `#runWorker`: drop the halt check between `provision` and the transport | halted while provisioning: a worker whose desktop is still provisioning when the kill file is written never launches; its desktop is torn down and it is recorded killed, unmetered, cost null (mock and live) |
| V-M36 | limit ceiling (maxTotalTokens) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M37 | limit ceiling (maxTokensPerWorker) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M38 | limit ceiling (maxEstimatedCostMicroUsd) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M39 | limit ceiling (estimateMicroUsdPerMInputTokens) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M40 | limit ceiling (estimateMicroUsdPerMOutputTokens) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M41 | limit ceiling (maxWallMs) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M42 | limit ceiling (maxDepth) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M43 | limit ceiling (maxConcurrentDesktops) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M44 | limit ceiling (maxSpawnsPerPlanner) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M45 | limit ceiling (maxTotalSpawns) | `limits.ts` `LIMIT_CEILINGS`: this field's ceiling becomes `Number.MAX_SAFE_INTEGER` | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M46 | limit ceiling (the check itself) | `limits.ts` `parseLimits`: drop the ceiling check | limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed |
| V-M47 | total tokens (exactly spent) | `orchestrator.ts` `#admit`: drop `used >= maxTotalTokens` | total tokens (exactly spent): once metered usage equals maxTotalTokens, even a sub-planner spawn (no reservation) is refused BUDGET_TOKENS |
| V-M48 | cost (exactly spent) | `orchestrator.ts` `#admit`: drop `cost >= maxEstimatedCostMicroUsd` | cost (exactly spent): once the estimated cost equals maxEstimatedCostMicroUsd, even a sub-planner spawn (no reservation) is refused BUDGET_COST |
| V-M49 | kill file on a live run (polled) | `orchestrator.ts` `run`: the poll checks the file only when `provenance !== "live"` | kill file: writing it halts every in-flight worker, at every depth, promptly (mock and live) |
| V-M50 | kill file on a live run (checked at every spawn) | `orchestrator.ts` `#admit`: the spawn-time check runs only when `provenance !== "live"` | kill file: a spawn after the file is written is refused KILLED before anything launches (mock and live) |
| V-M51 | halt before launch (never metered, so never zero usage) | `orchestrator.ts` `#runWorker`: a worker halted before launch reports zero usage | halted before launch, settled before run end: the worker's own verdict row says killed with no usage, and it is counted unmetered with a null cost, never zero usage (mock and live) |
| V-M52 | halt before launch (a halt, not an isolation failure) | `orchestrator.ts` `#runWorker`: a halt before launch is treated as an isolation failure | halted before launch, settled before run end: the worker's own verdict row says killed with no usage, and it is counted unmetered with a null cost, never zero usage (mock and live) |
| V-M53 | kill file not the ledger | `orchestrator.ts` `mandatoryKillFile`: drop the ledger-path check | kill file is not the ledger: construction refuses a killSwitchFile that resolves to the ledger path (mock and live) |
| V-M54 | ruled ceiling value (maxTotalTokens -1) | `limits.ts` `LIMIT_CEILINGS`: 4 000 000 → 3 999 999 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M55 | ruled ceiling value (maxTotalTokens +1) | `limits.ts` `LIMIT_CEILINGS`: 4 000 000 → 4 000 001 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M56 | ruled ceiling value (maxTokensPerWorker -1) | `limits.ts` `LIMIT_CEILINGS`: 800 000 → 799 999 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M57 | ruled ceiling value (maxTokensPerWorker +1) | `limits.ts` `LIMIT_CEILINGS`: 800 000 → 800 001 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M58 | ruled ceiling value (maxEstimatedCostMicroUsd -1) | `limits.ts` `LIMIT_CEILINGS`: 40 000 000 → 39 999 999 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M59 | ruled ceiling value (maxEstimatedCostMicroUsd +1) | `limits.ts` `LIMIT_CEILINGS`: 40 000 000 → 40 000 001 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M60 | ruled ceiling value (estimateMicroUsdPerMInputTokens -1) | `limits.ts` `LIMIT_CEILINGS`: 20 000 000 → 19 999 999 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M61 | ruled ceiling value (estimateMicroUsdPerMInputTokens +1) | `limits.ts` `LIMIT_CEILINGS`: 20 000 000 → 20 000 001 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M62 | ruled ceiling value (estimateMicroUsdPerMOutputTokens -1) | `limits.ts` `LIMIT_CEILINGS`: 100 000 000 → 99 999 999 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M63 | ruled ceiling value (estimateMicroUsdPerMOutputTokens +1) | `limits.ts` `LIMIT_CEILINGS`: 100 000 000 → 100 000 001 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M64 | ruled ceiling value (maxWallMs -1) | `limits.ts` `LIMIT_CEILINGS`: 18 000 000 → 17 999 999 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M65 | ruled ceiling value (maxWallMs +1) | `limits.ts` `LIMIT_CEILINGS`: 18 000 000 → 18 000 001 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M66 | ruled ceiling value (maxDepth -1) | `limits.ts` `LIMIT_CEILINGS`: 4 → 3 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M67 | ruled ceiling value (maxDepth +1) | `limits.ts` `LIMIT_CEILINGS`: 4 → 5 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M68 | ruled ceiling value (maxConcurrentDesktops -1) | `limits.ts` `LIMIT_CEILINGS`: 8 → 7 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M69 | ruled ceiling value (maxConcurrentDesktops +1) | `limits.ts` `LIMIT_CEILINGS`: 8 → 9 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M70 | ruled ceiling value (maxSpawnsPerPlanner -1) | `limits.ts` `LIMIT_CEILINGS`: 16 → 15 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M71 | ruled ceiling value (maxSpawnsPerPlanner +1) | `limits.ts` `LIMIT_CEILINGS`: 16 → 17 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M72 | ruled ceiling value (maxTotalSpawns -1) | `limits.ts` `LIMIT_CEILINGS`: 24 → 23 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M73 | ruled ceiling value (maxTotalSpawns +1) | `limits.ts` `LIMIT_CEILINGS`: 24 → 25 | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M74 | ruled ceiling value (maxDepth back to 20) | `limits.ts` `LIMIT_CEILINGS`: 4 → 20, the proposed value the ruling replaced | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M75 | ruled ceiling value (maxConcurrentDesktops back to 40) | `limits.ts` `LIMIT_CEILINGS`: 8 → 40, the proposed value the ruling replaced | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M76 | ruled ceiling value (maxSpawnsPerPlanner back to 80) | `limits.ts` `LIMIT_CEILINGS`: 16 → 80, the proposed value the ruling replaced | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |
| V-M77 | ruled ceiling value (maxTotalSpawns back to 120) | `limits.ts` `LIMIT_CEILINGS`: 24 → 120, the proposed value the ruling replaced | ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it |

A test checks that this table lists every mutant with its control and killing test.

## Security model

Who can write what:

| Thing | Who writes it | How the planner/worker is kept out |
|---|---|---|
| Limits | Operator config | Parsed once, deep-frozen, held in a private field. The planner gets a frozen **copy**. `loadLimitsFile` refuses a file inside (or containing) an agent-reachable root. |
| Run ids, workspaces | Orchestrator | Minted host-side (`<runId>-w<n>`); a submission carrying `runId` (or any field other than `kind`, `taskId`, `note`, `goal`) is refused `SUBMISSION_FIELD_REJECTED`. |
| Limit fields in a submission | nobody | Any field name that looks like a limit, budget, depth, concurrency, token, cost, wall, kill, quota, deadline or timeout is refused `LIMIT_WRITE_REJECTED` (countable tamper). |
| Verdicts | The gate (bound to one trial) | The worker's only gate is `createSealedGate` bound to its own run and receipt; naming another run is `ASSIGNMENT_MISMATCH` and reads nothing. Reports carry codes only: no reason text, no evidence bytes, no host paths. |
| Ledger | Orchestrator | MAC-chained (`src/integrity/ledger.ts`), key held by the operator, one ledger per run, refused when agent-reachable. A failed write halts the run and downgrades any `done`. |
| Kill switch | Operator | Method on the operator object; the file is mandatory, captured at construction, and refused when agent-reachable. |

Binding gate guarantees are unchanged: the agent-facing gate input stays `taskId`/`runId`/`claim`
(`myco.gate/v1`); the orchestrator adds **no** gate input. The planner's `note` goes to the
worker's assignment only, and the ledger records its sha256 and length in the worker's `spawn`
row (agent-authored text, so not the text); a sub-planner's `goal` is recorded the same way in
its `spawn` row. Neither reaches the gate or the oracle. Grader
independence holds: the orchestrator takes the grader as an operator callback and imports nothing
from `src/benchmark/grade`. Calc stays CSV-only. R1 evidence rules are untouched. An orchestration
run record has `countsAsEvidence: false`, and every ledger row carries its `provenance` (`mock` in
this change), so simulated rows never count as evidence.

### Isolation (track L interface)

`TrialIsolation` (`src/orchestrate/isolation.ts`) provisions one isolated trial per worker and
releases it after; a desktop counts against `maxConcurrentDesktops` from provision to release.
The orchestrator refuses (`ISOLATION_OVERLAP`) a workspace that is inside, contains or equals any
earlier trial's workspace, or that comes back with a different run id, and refuses
(`ISOLATION_UNCONTAINED`) a workspace that is not inside any of `isolation.agentRoots` (the
ledger and kill-file checks rely on those roots being accurate). The vault, the ledger and the
kill file must be disjoint from `isolation.agentRoots`: the orchestrator's constructor checks all
three (the vault through `VerdictVault.reachableFrom`, so a vault built with other roots is still
refused). The `tempDirIsolation` here is the local $0 stand-in (a fresh
0700 directory per trial); per-trial isolated desktops land with track L.

## Run record and ledger

`run()` returns a deep-frozen `RunRecord` (`myco.orchestrate.run/v1`): the limits, the spawn tree
(every node with parent, depth, task, run, status, verdict, gate codes, orchestrator codes, seal
digest; refused submissions are nodes too), `limitsHit`, `halt`, token totals and the estimated
cost (null when unmetered), the root report and the ledger head. The ledger holds `run-start`
(with the limits), `spawn` (with the note or goal digest), `refused`, `verdict`, `usage`,
`planner-end`, `halt`, `abandoned` and `run-end` rows. `run-end` is the last row: nothing is
appended after it (a late `chargePlanner`, a leaked handle or a late worker writes nothing).

## Pre-registration v-v1 (frozen, values pending a lead ruling)

The bar V is judged by is `docs/product/capability-spec-2.md` §2 V, frozen as
`docs/product/capability-prereg/v-v1/prereg.json` (Part 1 §3): the V section's digest, the
`orch-v1` task set (`benchmark/orchestration/orch-v1/`, 60 tasks of 2-4 gated Calc-CSV parts,
built by `src/orchestrate/orch-taskset.ts`) and its manifest SHA-256, seeds, step budget, model
id, the orchestrator limits every `V` tree runs under, and the analysis files with their
SHA-256. The analysis is `src/orchestrate/v-bar.ts` (the bar as code; fixed sequence: control
properties void the run, then exact one-sided McNemar `V` vs `H` with at least 5 discordant
tasks) and `src/orchestrate/v-prereg.ts` (loads the pre-registration and refuses any drift),
run by `npx tsx scripts/orch-v-bar.ts --pack <pack.json>`. Packs record the pre-registration
hash (SHA-256 over canonical JSON of the file) and the commit it was frozen in
(`preregCommit`). The values spec-2 §6 leaves to the lead are written as proposed and listed in
the file's `proposedPendingLeadRuling`; nothing there is ratified. The analysis reads that list,
`leadRulings` and `ratification.status`: while anything is pending or the file does not record
its ratification (a lead ruling with its posting time and source), the decision is never
`shown` (`LEAD_RULING_PENDING`), though the numbers are still reported. Ratifying after the
freeze is a v-v2. Every row also carries its tokens and desktop actions, checked against the
token and step budgets (parity, Part 1 §1.5; a failure is not shown), and each `V` tree records
its most tokens by one worker and any worker that ran on after the kill (both void the run). Where the proposal below differs (two-sided tests with Holm, `V` vs `C1` in the
decision, task success rather than verified per row kind), the spec and the pre-registration
govern.

## Measurement bar proposal (#534; superseded by the pre-registration above)

Proposed for the capability spec to adopt; not run in this change (measurement needs the
integrity fixes in flight and the lead's GO, on Claude Ultra only).

- **Claim.** On multi-part desktop tasks, a planner + gated workers (arm V) finishes more tasks
  **verified** per unit of estimated cost than one agent alone.
- **Arms.** (C1) screenshot-only baseline; (H) hcu+shell baseline; (V) planner + workers through
  the orchestrator, workers using the hcu+shell tool surface. Same model, same task instances,
  same per-task total token budget for every arm (V's `maxTotalTokens` = the single-agent budget).
- **Tasks.** A pre-registered set of 60 distinct multi-part tasks (20 with 2 parts, 20 with 3,
  20 with 4), each a conjunction of existing gated sub-tasks (todo and Calc-CSV families), fixed
  and hashed before the first run; one instance per task, so the 60 pairs are independent.
  Hidden from the planner: the decomposition is the planner's job.
- **Grading.** Every task graded by the independent grader (`src/benchmark/grade`) on the
  persisted end state, not by the gate and not by the planner. A task counts as success only when
  the grader passes every part.
- **Primary metric.** Task success rate (grader), V versus each baseline.
- **Secondary.** R7-style cost per verified task (total estimated cost of ALL trials / verified;
  null cost never 0), false-completion rate (the planner reports done, the grader fails), and
  limits-hit counts.
- **Sample size and test.** n = 60 task instances per arm, paired by instance. Primary test: exact
  McNemar test on paired success, V vs C1 and V vs H, two-sided, alpha 0.05 each with Holm
  correction. Sized for a 20-point improvement (e.g. 40 % to 60 %): if that shows up as about
  16 vs 4 discordant pairs, the exact test gives p ≈ 0.012. The spec should confirm power by
  simulation from the baseline arms' observed discordance before the first run and raise n if
  power is under 80 %. A smaller effect is reported as inconclusive, not as a gain.
- **Pass bar.** V beats both baselines on the primary metric under that test, **and** V's
  false-completion rate is not higher than either baseline's. False completion is a per-instance
  0/1 (the arm reported done and the grader failed), paired by instance, so the test is a
  one-sided exact McNemar test (H1: V's rate is higher), V vs C1 and V vs H, alpha 0.05 each;
  a significant result fails the bar.
- **Stop rules.** Any false VERIFIED by the gate found by the grader halts the measurement.
  Trials faulted by the harness are re-run in place per TIF-274 and kept in the record.

## What is not in this change

- Live planner and worker agents, real desktops and any VM run (queued as a local,
  single-owner task under the VM lock).
- Measurement runs.
- Billing, accounts and hosting: none.

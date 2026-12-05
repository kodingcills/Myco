# R1 pilot runbook (30 trials, headless Claude Code on the subscription)

Status: **wired, not launched.** The live driver with VM-side capture is wired (TIF-274):
`launch` starts real trials once every precondition in the checklist below holds, and refuses
with each unmet reason otherwise. Running the pilot is still the lead's decision.

Code: `src/pilot/` (config, launch plan, ledger, runner, cost, dry run, live transport, VM
step `vm-capture.ts`, live launch `live-launch.ts`), CLI `scripts/m2-r1-pilot.ts`, reviewed
config `benchmark/pilot/r1/config.json`, tests `test/pilot/`.

## What one live trial does (TIF-274)

Per attempt, in order (`liveVmDriver`, `src/pilot/vm-capture.ts`; every failure is a harness
fault with a fixed, code-only message, never an agent outcome):

1. The runner seals the trial (`runGatedTrial`, #484) and audits the launch plan, as before.
2. **Cold reset.** `scripts/reset-trial-vm.sh <trialSnapshot>` runs with the session's lock
   descriptor. The snapshot is the plan's `trialSnapshot`, named explicitly (#770). It is
   resolved from the script's default (now `trial-base-v4`) and is part of the plan hash. Its `boot class=` line (#546) becomes the attempt's
   `resetBootClass`. A failed reset is `spawn-failed`.
3. **Deploy (#691).** `trial-base-v4` holds HCU, not the in-guest `myco-agent`, so every reset wipes the agent. After
   each reset, on every attempt (first attempts, re-runs in place and after `--resume`), the
   driver runs the M1 sweep's verified deploy, `agent/bootstrap/deploy-to-vm.sh`. That deploy
   copies the agent tree and checks it, installs the agent and its scheduled task, checks
   `ping`, and writes a fresh per-deploy token to the host token file. It is bounded at 400 s,
   as in `scripts/m1-sweep.sh`. It succeeds only on exit 0 with its `DEPLOY OK` line. A failed
   deploy is `transport-error` ("the in-guest agent deploy failed after the reset"): the
   attempt is kept, the channel is not opened, and the trial re-runs in place under the usual
   rules (two identical faults in a row stop the run with exit 6).
4. **Seed.** The host opens the SSH tunnel to the in-guest agent. It reads the token from the
   token file the deploy just wrote: `--token-file PATH` if given, else `MYCO_TOKEN_OUT`, else
   `~/.myco-token`. That is one path for both steps, and an exported `MYCO_AGENT_TOKEN` is not
   used, because the deploy has just rotated the token. The token is read at the point of use
   and never printed. The host then writes the task's committed
   fixture (sha-checked against `fixtureSha256`) to `C:\myco\pilot\<trialKey>\doc.csv`, then
   reads it back and compares. That path comes from the trial key alone, so the agent cannot
   name it. fc-v1's tasks declare `persistedFormat: "xlsx"`, but the live step seeds and
   captures `doc.csv`: that matches the pilot's CSV-only row mapping and gate state.
5. **Agent.** Headless Claude Code on the subscription, with the audited argv and allowlisted
   environment names only (`claudeDriver`).
6. **Capture.** After the agent stopped, the host reads the guest document back over the same
   channel. Those bytes are `persisted/doc.csv` in the sealed vault, with a host provenance
   record (`host-capture.json`: guest path, sha256, the seed's sha256, boot class). Nothing on
   the host that the agent can write (its trial directory, transcript or gate evidence root) is
   read. An unreadable document is a `transport-error` fault, never an empty document.
7. The harness's own post-stop check decides on that capture, as before.

## What the pilot is

- **Trials.** 30 of fc-v1's 100 published tasks, in fc-v1's proportions: the first 18 `none`
  tasks and the first 3 of each of `kill-app`, `delayed-save`, `focus-change` and
  `invalid-target` (task ids `fc-v1-001`..`018`, `061`..`063`, `071`..`073`, `081`..`083`,
  `091`..`093`). The three invalid-target tasks come back `unregistrable`.
- **Agent.** Headless Claude Code (`claude -p`), model `claude-sonnet-5-5` (the hcu+shell
  arm's model, so a later R2 pairing keeps the same planner), on Tiffany's Claude
  subscription. There is no API-key path.
- **What the agent can reach (#732).** Two MCP servers, kept separate: the agent acts with
  the action tools and asks the gate only to verify.
  - **Action tools: `myco-hcu`** (`scripts/myco-hcu.ts`, `src/pilot/hcu-actuator.ts`). It
    grants `mcp__myco-hcu__screenshot`, `__click`, `__type_text` and `__press_key`. This is
    the `hcu+shell` arm's desktop reach. It is the same Microsoft HCU in the guest, reached
    over the trial VM's SSH channel (`~/VMs/myco-win11/ssh_config`, host `myco-win11`) with
    the HCU guest command in its **attach form**:
    `C:\myco\bin\computer-use.exe mcp --attach C:\Users\myco\AppData\Local\Temp\hcu--1\desktop-default.sock`
    (`HCU_GUEST_COMMAND`, `src/pilot/hcu-actuator.ts`; it is in the reviewed config and the
    plan hash). The actions are C1's
    pixel actions, sent through the arm's own HCU client one action per call. The budget is
    30 actions per trial, the arm's `STEP_BUDGET`; a screenshot spends none, but the agent gets
    one per step (see the loop policy below). The tools take
    no path, task or run, and the agent gets codes back, never HCU's text. Before #732 the
    agent had only the gate check and could not open, edit or save the document. All 5
    trials of `r1-pilot-20261127b` ended gate-refuted, NOT DONE, and none of them is
    evidence.
  - **Why the attach form (VM-owner finding on #733, lead ruling 14:00Z).** An SSH session
    runs in Windows session 0, where a bare `computer-use.exe mcp` sees no desktop. The trial
    base (#734) registers a logon task, `MycoHCU`, that starts HCU's interactive-session
    daemon in the `myco` user's logon session; `mcp --attach <session socket>` reaches it.
    **Dependency on #734 (round 2 addendum, lead ruling 15:44Z):** the attach target is the
    socket the trial base actually provides, which the VM owner found at
    `C:\Users\myco\AppData\Local\Temp\hcu--1\desktop-default.sock` (`HCU_SESSION_SOCKET`).
    It is the daemon's own default path for the first interactive session of user `myco`; if
    #734's trial base ever serves elsewhere (another user, another session, a `--socket`
    override), change `HCU_SESSION_SOCKET` in code: that regenerates the reviewed config and
    re-pins the plan hash below; it is never an operator flag. The socket must be an absolute
    `.sock` path (`isHcuAttachCommand`: no `..`, no chaining, no extra flag). The bare session-0
    form is refused three times over: by `scripts/myco-hcu.ts` at start (exit 2), by the
    launch audit (`auditAgentLaunch` pins the actuator's command and args, #733 N3), and by
    the probe's SSH channel (`src/pilot/hcu-ssh.ts`).
  - **The pre-agent HCU check (lead ruling 13:38Z, B1).** On every attempt, after the reset,
    the deploy and the seed, and before `claude` starts, the VM step opens the actuator's own
    channel (same SSH host, same attach command), initialises HCU (its `GUI` tool must be
    served) and needs ONE screenshot to succeed, within 60 s. A freshly booted guest's first
    screenshot can time out inside HCU (VM-owner findings on #733), so the check allows a
    bounded **warm-up** (round 2 addendum, lead ruling 15:44Z): at most 3 screenshot attempts,
    10 s apart (`HCU_WARMUP_ATTEMPTS`, `HCU_WARMUP_SPACING_MS`; fixed in code, no flag or
    config field), all inside the same 60 s bound. Each attempt writes one code line to the
    run log, `<trial key>: hcu-probe: warm-up screenshot <n>/3 ok|failed` (never HCU's text). A
    failed connect or initialise is not retried. If HCU is unreachable, or all 3 screenshots
    fail, the attempt fails as a harness
    fault (`transport-error`, message `hcu-unreachable: ...`, fixed and code-only). The agent
    is never started, no row is decided or counted, and the attempt re-runs in place under the
    usual rules: a second identical fault in a row stops the run (exit 6). It is never the
    agent's NOT DONE. Code: `VmTrialStep.prepare` (`src/pilot/vm-capture.ts`) and
    `probeHcuDesktop` (`src/pilot/hcu-ssh.ts`).
  - **Loop policy: aligned with `hcu+shell` (#742; was recorded as asymmetries under lead
    ruling 2026-11-27T14:23Z on #733, N1).** Both arms follow ONE rule set,
    `HCU_LOOP_POLICY` in `src/baseline/hcu-shell/loop-policy.ts`, which the `hcu+shell` loop
    (`src/baseline/hcu-shell/trial.ts`) and the actuator (`src/pilot/hcu-actuator.ts`) both
    import. It is the `hcu+shell` loop's own termination rule (the stricter one), not a new
    step cost, and it is in the reviewed config (`actuatorLoopPolicy`), so it is in the plan
    hash below:
    1. `routing-refused`: the action spends its step and **ends the trial**.
    2. Malformed or invalid actions (bad arguments on any actuator tool): never sent, spend
       nothing, and **end the trial** (`INVALID_ACTION`). No retry. A tool name outside the
       four, or none, is the same (`UNKNOWN_TOOL`, #742 round 2, B2), as a decision naming
       an unknown tool is an invalid action in `hcu+shell`.
    3. Screenshots: **one per step**, one before the first action and one after each sent
       action that did not end the trial; an unused one is not saved up, and there is none
       once the 30 actions are spent. In `hcu+shell` the planner is shown exactly that
       screenshot; the agent here asks for it, and a second one before the next action
       **ends the trial** (`SCREENSHOT_LIMIT`), as asking for a screenshot is an invalid
       decision in `hcu+shell`.
    After the trial ended every actuator call returns `TRIAL_ENDED` and nothing reaches HCU.
    **No answer after an end counts** (#742 round 3, lead ruling 01:33Z): the harness records
    no claim for a trial the policy ended before the claim turn, as `hcu+shell` does, and the
    row's cause is the shared `loop-end:<code>: ...` (`routing-refused` is a harness cause in
    both arms; the others are agent causes). The gate's own verdict is unchanged.
    4. **Budget boundary (#742 round 2, B1).** `hcu+shell` gives its planner no turn after
       the 30th step and refutes that trial (`step-budget`), so the 30th step can never be
       the one a success rests on. Here the agent can still answer after its 30th action,
       so the harness records **no claim** for a trial whose actuator sent all 30 actions
       (row cause `loop-end:step-budget: ...`; the gate's own verdict is unchanged). The
       actuator tells the harness its count through its state file,
       `<trial dir>/actuator-state.json` (`--state-file`, in the reviewed config and pinned by
       the launch audit), written before each action is sent, so it can only over-count, and
       committed after every call with the number of calls it handled (#742 round 3); the
       agent never sees it. The actuator refuses to start over an existing record. No valid
       record after the agent stopped, or one that does not account for every actuator call in
       the transcript (a lost write), is a harness fault (`transport-error`), never a row.
    5. **A tool the CLI rejects itself (#742 round 3, round-2 verdict B2).** The argv has
       `--verbose`, so the CLI prints every message and the harness sees each tool call in
       order. A call naming any tool outside the grants (the CLI answers it without reaching a
       server, and the agent could go on) ends the trial there (`unknown-tool`), as such a
       decision ends an `hcu+shell` trial: no claim counts, and the steps are those spent
       before it (`gateArmLoopEnd`). Output that is not the `--verbose` message list is a
       harness fault (`transport-error`).
    Budget, vocabulary, HCU client and HCU executable match too.
    `test/pilot/hcu-loop-policy-parity.test.ts` drives both arms' code through the same
    scenarios on fakes (the budget boundary, every vocabulary violation, and a seeded random
    sweep of mixed sequences) and fails if either drifts from the policy or from the other.
    **What remains different is the tool set itself:** the gate arm's agent has
    Myco's gate tool, where `hcu+shell`'s has the read-only shell. A shell call spends a step;
    a gate call spends none, and the gate's mid-run answer is always `uncertain`
    (STATE_MISSING), so it gives no information. One recorded difference sits outside the
    actuator (in `PLANNER_DIFFERENCES`): the gate arm's agent sees each action's outcome code
    and `stepsLeft` and keeps its conversation, where the `hcu+shell` planner sees one
    screenshot and its last three shell results. `test/pilot/hcu-policy-end-parity.test.ts`
    runs every end path end to end through both arms' row code (`runPilot` with the live
    transport and the real actuator; `runHcuShellTrial` and `benchmarkArmRow`) and requires
    the same claim, acceptance, cause and steps.
    Launch parity (not a loop rule): the actuator uses the HCU attach form; the `hcu+shell`
    arm's default (`DEFAULT_HCU_GUEST_COMMAND`) is still the bare form and its runbook passes
    a command with `--hcu-command`, so an `hcu+shell` R2 run must pass this same attach
    command; the lead's GO names it.
  - **The gate: `myco-gate`**, bound to the trial's one task and run, with one tool,
    `mcp__myco-gate__myco_gate_check`. It is unchanged.
  - **Live preconditions (not yet met).** HCU must be in the trial base, serving the
    interactive desktop through `MycoHCU` on the socket above (#734;
    `docs/benchmark/hcu-shell-runbook.md` §1 item 3). The SSH setup
    must work with the agent's allowlisted environment (`HOME`, `PATH`, ...; no
    `SSH_AUTH_SOCK`). Since #750 the pre-agent probe's `ssh` gets exactly that environment
    too (`hcuSshEnv`, `src/pilot/hcu-ssh-env.ts`, applied by `openHcuSession` for both the
    probe and the actuator), so an SSH setup that needs the agent socket fails the probe: a
    harness fault before the agent starts, never the agent's NOT DONE.
  - **Mid-trial HCU loss is a harness fault (#743; #733 N5).** After the agent started, HCU
    is lost when a connect fails, a screenshot fails, 3 action deliveries in a row come back
    `delivered-stalled` (`HCU_STALL_RUN_LIMIT`, fixed; the same rule as `hcu+shell`'s loop,
    `src/baseline/hcu-shell/hcu-loss.ts`), or (#743 round 3) the agent's own HCU session ends
    (`session-exit`: the actuator's one `ssh` child exits or errors, or its stdout ends; an
    end before the MCP handshake finished counts as `connect`). The actuator then writes
    `lost` to its session record `hcu-actuator.json` in the trial directory (the directory of
    its `--state-file`, never its working directory, #833; `src/pilot/hcu-actuator-record.ts`)
    and never contacts HCU again. Each later call gets a code, never a step (#833 D1, the loop
    policy of #769 composed with the loss latch): `TRIAL_ENDED` once the trial ended,
    `STEP_BUDGET_EXHAUSTED` once the budget is spent, `SCREENSHOT_LIMIT`, `INVALID_ACTION` or
    `UNKNOWN_TOOL` (each also ends the trial) when the loop policy refuses the call before it
    could reach HCU, and `ACTUATOR_UNAVAILABLE` for every other call. Whichever code answers,
    the record stays `lost` and the attempt is the harness fault below: a trial end never
    clears or hides a loss. An actuator restarted within an attempt finds the record already
    there and counts as a loss (`restart`); in a real restart the first actuator's state file
    is there too, so the restarted one exits before answering, and its cause stays `restart`
    (the first `lost` cause written is final, #833 D2). One that dies on an uncaught error
    records `lost` (`crash`) before it exits, and an `ssh` that cannot even be spawned is a
    failed connect (`connect`).
  - **The agent's own session decides (#743 round 3).** The actuator opens ONE HCU session per
    trial (one `ssh` child, never reopened) and runs every tool call on it. After every action
    it sends, and before it replies, it takes one screenshot on that same session (the
    harness's: the agent never sees it and it spends no step). If that screenshot fails, HCU
    is lost (`screenshot`). So the agent can decide anything, its DONE included, only after a
    reply that came after its own session showed a screenshot: the rule `hcu+shell` applies by
    taking a screenshot on its one session before every decision
    (`src/baseline/hcu-shell/trial.ts`). The record says `idle` until the session is opened,
    `unconfirmed` from just before the session is opened or an action is sent, and `held` only
    after a screenshot succeeded on that session; `lost` is final. After `claude` exits, the
    live driver (`assertHcuHeld`, `src/pilot/vm-capture.ts`) accepts the agent's outcome only
    if the record says exactly `held`, or exactly `idle`. Neither state proves the actuator was
    alive when the agent stopped: `idle` means only that the actuator never opened a session
    (the agent may have had no GUI tools at all, if the actuator died first or was never
    started), and `held` is the last state a live actuator wrote, which a later kill leaves in
    place. OPEN RESIDUAL (#767 round-3 B3, #796): an actuator process that is killed (SIGTERM,
    SIGKILL) or never started leaves `held` or `idle`, and that record is accepted. Until #796
    merges, no measured Windows trial counts (the single plumbing trial, #756, is allowed and
    is never evidence). Anything else (`lost` of any cause, `unconfirmed`, no record,
    an unreadable record) is a `transport-error` harness fault (`VM_FAULT.hcuLost`, or
    `VM_FAULT.actuatorRecord` when there is no record), logged as `hcu-loss: <cause>`
    (`unconfirmed`, `no-record` or the loss cause). The attempt is kept, re-runs in place
    under the usual attempt and abort rules, and its partial run is never captured or scored.
    When the agent's run itself already failed (#833 D3; for example an action still in flight
    when the agent stopped: its call never completed, so the actuator's state record no longer
    accounts for the transcript and the transport refuses the attempt first, "the actuator's
    record accounts for N call(s)"), that fault stands unchanged, and a record that says `lost`
    or `unconfirmed` is still logged `hcu-loss: <cause>` beside it (`logRecordedLoss`).
    Not covered: a session that dies silently (its `ssh` child stays up) AFTER its last
    confirming screenshot and before the agent's claim, with no further call; `hcu+shell` has
    the same gap after its last screenshot.
  - **The post-agent backstop (#743 round 2).** For a `held` or `idle` record the harness
    then takes ONE screenshot over a NEW session with the actuator's command line and `ssh`
    environment (`confirmHcuDesktop`, `src/pilot/hcu-ssh.ts`; no warm-up, bounded by
    `HCU_PROBE_TIMEOUT_MS`), logged `hcu-final-check: screenshot ok` or
    `hcu-final-check: failed`. A failure is the same `VM_FAULT.hcuLost` fault (logged
    `hcu-loss: final-check`). It is NOT a check of the agent's own session (a new session can
    work while the agent's died; the record above is that check). It catches an HCU that is
    dead for everyone, and is the only check when the record is `idle`. The agent never sees
    this screenshot and it spends no step.

  No built-in tools
  (`--tools ""`: no shell, no host file), `--strict-mcp-config` with the trial's own `mcp.json`,
  `--permission-mode dontAsk`, and `--setting-sources ""` so no user, project or local
  settings file (permission rules, hooks, `apiKeyHelper`, MCP servers) reaches the trial.
  Every trial's plan passes the existing launch audit (`src/integrity/launch.ts`) before it
  is recorded; a refused plan stops the whole run.
- **The gate contract is unchanged.** The agent supplies only `taskId`, `runId` and a claim
  through `myco.gate/v1`. The gate server reads an evidence root the harness never writes
  while the agent runs, so every mid-run call is `uncertain`; the trial's verdict is the
  harness's own post-stop check on the sealed capture (`runGatedTrial`). Reasons reach the
  agent as codes only. The gate stays CSV-only for Calc.
- **Not R1 evidence on its own.** R1 binds rows to every fc-v1 task run k times
  (`src/benchmark/taskset-binding.ts`); 30 rows are a launch-readiness run.

## Pacing (the default, and why)

| Knob | Default | Why |
|---|---|---|
| `concurrency` | 1 (max 3) | the pilot holds one subscription session; builder and verifier sessions keep the rest |
| `interTrialDelayS` | 90 | spreads the pilot's use across the rate window instead of bursting (one global spacing across all workers) |
| `rateLimitBackoffS` / `rateLimitBackoffMaxS` | 300 / 3600 | on a **transient** limit (HTTP 429 / 529, "rate limit", "overloaded"), every worker waits 5 min, doubling to 60 min. On a live run a trial re-runs after at most one transient limit **in total** (one extra cold reset, counted from the ledger, so a resume cannot reset it); a second one on the same trial pauses the run (exit 4), and later resumes do not start that trial again (`transientCapped` in the result; take it to the lead) |
| `maxConsecutiveRateLimits` | 4 | then the run pauses (exit 4); re-run the same command later. A lost login (`auth`) or a credit, billing or quota error (`billing`) stops it at once (exit 5); the subscription's usage limit (`usage-limit`) stops it at once with exit 7 and goes to the lead |
| `trialTimeoutS` | 1800 | a longer trial is stopped and recorded as a harness `timeout` |
| `maxAttemptsPerTrial` | 3 | attempts per trial that end in a harness fault **other than** a rate limit or a lost login; once spent, the trial is closed for this run directory and the run reports `incomplete` |

Rate-limit, `usage-limit`, `auth` and `billing` faults never spend `maxAttemptsPerTrial`: they back off, pause or stop, and a
resume re-runs the trial. So a limit spell on the shared subscription can never strand a trial,
and recovering from one needs no config change (and so no new run directory).

`error-result` (an error result the classifier cannot name, including a limit message worded in
a way the vocabulary does not know; an unmapped structured error whose text names a quota,
billing, auth or transient fault is classified by that text instead, #607 round 3) **does** spend `maxAttemptsPerTrial`, with no backoff. That
is bounded (3 attempts, `interTrialDelayS` apart) and safe for the data, but it can exhaust a
trial. Recovering an `exhausted` trial: there is no in-place reset; start a **new run
directory** (`--out` to a fresh path) once the cause is understood, and keep the old directory
as the record of the faulted attempts. If the cause was an unrecognised limit message, add its
wording to `USAGE_LIMIT_TEXT` (a quota: stops) or `RATE_LIMIT_TEXT` (transient: backs off), with a test, before the new run.

At the defaults, 30 trials take at least 43.5 minutes of spacing (29 gaps of 90 s) plus the
trials themselves.
The subscription's limits are not published per minute; if builder or verifier sessions
start hitting limits, raise `--delay-s`. Override per invocation with `--concurrency N` and
`--delay-s S`; an override changes the config hash, so it needs a new run directory.

## Retries: what is and is not re-run

- **Never re-run:** any attempt that reached the gate's post-stop check (verified, refuted
  or uncertain), any unregistrable trial, and any claim the agent made (done, not done, none)
  in a **clean** Claude Code result: subtype `success`, `is_error` false, exit 0, no
  structured error on any message.
- **Stop at once, with a code (fail closed, no retry loop):** `auth` (a lost or refused login),
  `billing` (a credit, billing or quota error: the `billing_error` class, HTTP 402, or wording
  such as "Credit balance is too low", "out of extra usage", "quota exceeded"), and an API-key
  path (`apiKeySource` other than `none` in the CLI's output; recorded as `auth`). The run
  exits **5** with `stopCode` `auth`, `billing` or `api-key`. These do not spend the attempt
  budget; fix the account, then re-run the same command to resume. The `apiKeySource` check
  is defence in depth: since #742 round 3 the reviewed argv has `--verbose`, so the CLI's
  init message (with `apiKeySource`) is in the output and the check fires on it; the other
  guards are the environment preflight (no API-path name) and the agent's environment
  allowlist.
- **The subscription's usage limit (lead ruling, round 2):** wording such as "usage limit
  reached", "5-hour limit reached", "Weekly limit reached", "Opus limit reached", "resets at
  3pm" or "You've hit your limit" (`USAGE_LIMIT_TEXT`; also when it comes with the structured
  `rate_limit` class or HTTP 429) is class `usage-limit`. The run stops at once with exit
  **7** (`stopCode` `usage-limit`): no retry, no back-off, no attempt spent. The CLI prints
  `USAGE LIMIT: ... This must go to the lead`; take it to the lead and do not resume until
  the lead decides. The usage vocabulary has no bare numbers. "You've hit your limit" (any
  apostrophe, or "you have", "hit" or "reached", optional "usage") was added in #607 round 2.
- **Folding before any text match (#606 S2, #607 round 2):** every vocabulary (auth, billing,
  usage limit, transient limit) is matched on folded text (`vocabularyForms`), on every path:
  stderr, plain stdout, error results, structured limits and the clean-result exception
  below. First the letters (#648): Unicode NFKC (fullwidth "ｕｓａｇｅ ｌｉｍｉｔ", ligatures,
  the fullwidth "／" of "/login") and a small map of look-alike letters (Cyrillic, Greek,
  Armenian, dotless ı) to their Latin letter, so "You've hit your lіmit" with a Cyrillic і or
  "Crеdit balance is too low" with a Cyrillic е is classified as its ASCII spelling. The map
  runs before and after NFKC (NFKC would otherwise turn the Greek lunate sigma ϲ, a "c"
  look-alike, into another letter), and its entries are taken from Unicode's `confusables.txt`
  version 17.0.0 (pinned extract: `test/pilot/fixtures/confusables-17.0.0-extract.txt`).
  Every vocabulary is also tried on the unfolded text, so the fold only adds stops and never
  loses one the unfolded text made (#804 round 2). The claim
  line is not letter-folded: a look-alike or fullwidth "DONE" is no claim, so the wording
  above still stops a claimless result. Then
  hyphen variants U+2010-U+2015 become "-"; Unicode format characters (zero-width
  space U+200B-U+200D, word joiner U+2060, U+FEFF, U+180E) are tried both removed and as a
  space; then every whitespace run (no-break space U+00A0, U+2000-U+200A, U+202F, U+3000,
  tabs, newlines, repeated spaces) becomes one space. So "Credit balance is too low" with
  no-break spaces stops as `billing`, as it does with ASCII spaces. The broad auth, billing and
  transient vocabulary is still never applied to a clean result.
- **Two identical failures:** on a live run, two harness faults in a row with the same class
  and message (no decided trial between) stop the run with exit **6** (`stopCode`
  `repeat-failure`), before a third attempt. Rate limits are excluded (they back off). The
  fault's message is in the ledger (`faultMessage`), so the rule holds across a resume: a
  fault before a stop or crash plus the identical fault after the resume stops at once.
- **Re-run in place:** a harness fault before a decision: `rate-limit` (a transient 429 / 529
  / overloaded: backs off; on a live run at most once per trial in total, across resumes,
  then pauses),
  `error-result`, `timeout`, `spawn-failed`, `transport-error`, or `crash` (the runner died
  mid-trial). Classification reads structured fields first (the
  assistant message's `error` class such as `rate_limit` / `authentication_failed`,
  `api_error_status`, the result `subtype` and `is_error`, the exit status) and a tested text
  vocabulary only as a fallback (`src/pilot/claude-transport.ts`). Any error result it cannot
  name is `error-result`: a harness fault, never an agent outcome. The text vocabulary is
  applied **only** to runs that did not complete normally (no result event: stdout and stderr
  both; an error result: its text, its `errors` (a string, an array's strings, or the
  `message` of an array's objects, since #804 round 2) and stderr; a non-zero or null exit; a
  structured error; and, since #657, a `success` result that reports a non-empty `errors`
  field, which the CLI only puts on error subtypes; and, since #993, a `--verbose` run with an
  earlier result event that is not clean, or with `errors` on another message or under a
  `message`, whose texts are classified as more fields). Since #804 round 3 each of those fields
  is classified on its own, so one field's text never runs into the next (`errors: "rate"`
  beside stderr `limit reached` is the usage quota, not "rate limit reached"), and so is
  each joined text the classifier read before #804; the strongest class any of them gives
  wins (auth, billing, usage limit, then rate limit), so no stop made before is lost. The
  vocabulary is never applied to a clean result: fc-v1's fixtures hold values such as qty 401,
  403 and 429, so a clean result with no `DONE`/`NOT DONE` line is the agent's "no claim",
  decided and never re-run. One narrow, fail-closed exception (PR #598 round 3): a clean
  result with no claim line whose text **or stderr** matches the usage-limit vocabulary (no
  bare numbers; stderr since #606 S1, lead ruling 03:58Z) is `usage-limit` (exit 7, nothing
  counted); a clean result with a claim line is never reclassified, whatever stderr says.
  Since #993 the text and stderr are each read alone as well as joined (text ending "I set the
  rate" beside stderr `limit reached` is the quota, not "rate limit reached"), and so is the
  text of each assistant message (its `text` blocks, never a tool's input or result) and the
  `result` text of each earlier result event (#996), because under `--verbose` the wording can
  appear only there; the strongest class wins.
  Since #607 round 3 (L1, lead rule 04:52Z) the same exception covers a narrow, numberless
  set of exact CLI billing and auth phrases, folded like the rest: "credit balance is too
  low" and "out of extra usage" (`billing`), "please run /login", "not logged in", "invalid
  api key" and "oauth token has expired" (`auth`). A claimless clean result matching one
  stops with exit 5 and its class, nothing counted and no attempt spent; the broad words
  ("billing", "quota", "credential", "forbidden", bare 401/403/429) are still never applied to
  a clean result. **Unmapped structured errors (#607 round 3, B2):** when the only structured
  class is one the classifier does not map (an `error` string such as `invalid_request`,
  `server_error` or `unknown`, or an `api_error_status` other than 401/402/403/429/529, e.g.
  400 or 500), the text vocabulary still decides: quota, billing, auth or transient wording
  stops or backs off as its class and does not spend the attempt. With no such wording it
  stays `error-result`. A mapped structured class (auth, billing, rate limit) still wins over
  the text. `AUTH_TEXT` also matches "log-in again" (hyphenated) since round 3 (F-E).
  Under the
  topped-up-run ruling (lead, 2026-11-26 12:22Z) the faulted attempt stays in the ledger with
  its arm row (cause `harness`) and its cost estimate, and the re-run's `start` line names it
  in `supersedes`. Its cost counts toward R7.
- **Anything else stops the run** (a harness bug, a binding failure in `gatedArmRow`). Fix it
  and re-run; the open attempt is closed as a `crash` and re-run.

## Cost

Reported only as a **token-derived ESTIMATE**, never a bill (the subscription bills nothing
per token). Each attempt's `cost.estimatedModelUsd` prices the tokens Claude Code reports at
frozen list rates (`src/pilot/cost.ts`); the arm row's `cost.modelUsd` carries the same
number, which the shared check already labels `token-derived estimate at frozen rates; not
billed USD`. It is `null` when the tokens were not measured or the model is not priced; a
null is never counted as 0, and one null makes R7 unmeasured. R7 = the estimates of ALL
attempts (faulted ones included) / verified (accepted DONE that the independent grader
passes). There is no billed-USD field anywhere.

Which number is R7: the numerator is `costEstimate.total` from `status` (every attempt,
faulted ones included); the denominator is the graded verified count from `benchmark-check`.
`status`'s own `perVerified` divides by `acceptedByGate` (not graded), and `benchmark-check`'s
`costPerVerifiedTask` sums `arm.jsonl` only (it leaves out the faulted attempts in
`faulted-attempts.jsonl`), so neither is R7 by itself.

## Launch gate: the commit's required checks are green (default)

Launch only from a commit on `main` whose CI run from the push to `main` passed all five
**required** checks. This is the default launch gate (CI speed, #678):

```sh
sha=$(git rev-parse HEAD)            # the commit you are about to launch from, on main
scripts/ci-required-green.sh "$sha"  # 0: launch; anything else: do not
```

It looks up that commit's `ci.yml` run from the push to `main` (the newest one, if there was
a re-run) through `gh api` (read-only, your existing `gh` login; it never reads or prints a
token). It exits 0 only when each of these jobs finished with conclusion `success`:
`check (macos-latest)`, `check (ubuntu-latest)`, `myco-agent tests (ubuntu-latest)`,
`runtime guest agent tests (ubuntu-latest)`, `secret scan (gitleaks)` (the list is
`scripts/ci-required-checks.json`, the same one `docs/ci.md` and branch protection use).

It ignores every non-required job. A red `viewer verdict budget (…)` timing job,
`linux path`, the macOS agent tests and similar jobs do not block a launch. The run's overall
conclusion is ignored for the same reason.

| Exit | Meaning | What to do |
| --- | --- | --- |
| 0 | `REQUIRED_GREEN <sha> run <id>` | Launch. |
| 1 | `NOT_GREEN`: no main push run for the commit (`RUN_NOT_FOUND`), or a required check is missing, failed, skipped, cancelled or still running (`MISSING <name>`, `NOT_SUCCESS <name>=<state>`) | Do not launch. Wait for a running check, or fix main. |
| 2 | Usage: the commit must be a full 40-hex sha | Pass `git rev-parse HEAD`. |
| 3 | Lookup failed: `gh` failed, or its answer was unreadable or truncated | Do not launch. Check `gh auth status` (it prints no token), then retry. |

It prints one line per required check plus the verdict, all codes and check names. Tests:
`test/ci-required-green.test.ts`.

## Preflight checklist (before a real launch)

`launch` checks items 2, 8 and 9 itself and refuses (exit 3, every reason listed) before any VM,
guest channel or `claude` process is touched. The other items are the operator's.

**How to run the preflight (#659).** Run each preflight command as its own plain command, one
command per call. Never chain the checks into one compound command (joined with `&&`, `;` or a
pipe, or wrapped in a subshell): an agent harness's permission layer can refuse a compound
command as a whole, and then nothing in it runs. The preflight has **no token-file probe**. Do
not test for, list, stat or read the deploy token file (`--token-file PATH`, `MYCO_TOKEN_OUT`,
`~/.myco-token`) in any form: the deploy after each reset writes it, and trial 1 is the check.
What stops on that first fault: the one plumbing trial (#756), which `launch` requires before
any measured trial (`--plumbing-dir`), stops on its first harness fault of any class,
`transport-error` included (a bad token file shows up as a `transport-error`). The measured
`launch` itself stops at once only on `auth`, `billing` or `api-key` (exit 5), or on
`usage-limit` (exit 7); a `transport-error` re-runs the trial in place and stops the run only
when the next fault is identical (exit 6, `repeat-failure`). On the measured run, an abort on the first
`transport-error` is the operator's watchdog (lead ruling 08:19Z on #659), not `launch`. If a
check exits non-zero, the preflight has failed: do not launch. If a tool or the harness refuses
a preflight command, stop and report the refusal verbatim. Never reword, split or encode the
command to get past it.

0. The launch gate above exits 0 for the commit you launch from.
1. The lead has approved the pilot launch. The R1 runner has no GO file of its own; the
   approval is the lead's word. The corrections A/B does need its committed GO file (below).
2. No API-path credential is configured. **Nothing to run for this item:** `launch` checks
   variable **names only** and refuses to start if any is set: `ANTHROPIC_API_KEY`,
   `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, the Bedrock / Vertex / Foundry / federation
   variables (`CLAUDE_CODE_USE_BEDROCK`, `_VERTEX`, `_FOUNDRY`), and `MYCO_ANTHROPIC_KEY_FILE`
   (full list: `API_CREDENTIAL_NAMES` in `src/pilot/launch.ts`). The operator's separate
   names-only environment check was dropped from the preflight by the lead's ruling on #659,
   because `launch` re-checks the credential names, the VM lock (item 8) and the concurrency
   (item 9) itself.
3. Claude Code is logged in to the subscription on this machine (`claude` uses that session;
   the agent's environment carries only `HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`, `TERM` and
   `TMPDIR`).
4. The reviewed config is unchanged: `npx tsx scripts/m2-r1-pilot.ts config` succeeds (it
   refuses a committed config whose launch surface drifted from the code).
5. The dry run passes: `npx vitest run test/pilot` and the dry run below.
6. **The VM side (wired by TIF-274, the operator provides the rest).** Wired: the per-trial
   cold reset, the in-guest agent deploy after every reset (#691), the seed and the host-side
   capture over the SSH tunnel (above), and the boot class per trial. You still provide:
   - a working trial VM: `trial-base-v4` restorable with `scripts/reset-trial-vm.sh` (run it
     once by hand under `scripts/vm-session.sh` and see `boot class=cold`; `trial-base-v4` has no reset bench or live trial run yet), and guest egress
     closed (the reset checks it, and the deploy refuses without it);
   - what the per-trial deploy (`agent/bootstrap/deploy-to-vm.sh`, eval-runbook §4) needs on
     the host: the VM's ssh config, `nc`, `openssl`, the guest wheels (cached, or
     `MYCO_GUEST_WHEELS`), and a writable directory for the token file. The token file is
     `--token-file PATH`, else `MYCO_TOKEN_OUT`, else `~/.myco-token`. The snapshot does not
     need to hold an agent: the driver deploys it after each reset, writes a fresh token to that
     file, and opens the channel only after the deploy reported `DEPLOY OK`. Run one deploy by
     hand after a reset first, to see it pass. After a good deploy, the live step still waits up
     to 2 min (24 pings, 5 s apart), then records `transport-error`;
   - the guest load gate (no trial starts at host 1-minute load >= 10; eval-runbook §7.3).
7. A fresh run directory outside `docs/research/experiments` (the runner refuses that path).
8. **The VM session lock.** Run `launch` under `scripts/vm-session.sh` and start the runner
   with `node --import tsx`, not `npx` (a Node launcher drops FD 9). Otherwise `launch` refuses:
   the lock is what lets each trial's reset run and keeps every other VM driver out.
9. Concurrency 1 (one trial VM). `launch` refuses any other value.

## Exact commands

```sh
# Print the reviewed config, and the launch plan with its sha256.
npx tsx scripts/m2-r1-pilot.ts config
npx tsx scripts/m2-r1-pilot.ts plan --out runs/r1-pilot

# SIMULATED dry run: fake transport, no model, no VM, $0, never evidence.
npx tsx scripts/m2-r1-pilot.ts dry-run --out runs/r1-pilot-dry
npx tsx scripts/m2-r1-pilot.ts status  --out runs/r1-pilot-dry
npx tsx scripts/m2-r1-pilot.ts export  --out runs/r1-pilot-dry --to runs/r1-pilot-dry-export

# Grade and check an export (the same tools as the benchmark).
npx tsx scripts/benchmark-make-requests.ts --bundle benchmark/false-completion/fc-v1 \
  --arm runs/r1-pilot-dry-export/arm.jsonl --docs runs/r1-pilot-dry-export/docs \
  --out runs/r1-pilot-dry-export/work
npx tsx scripts/benchmark-grade.ts runs/r1-pilot-dry-export/work/requests.jsonl \
  > runs/r1-pilot-dry-export/grades.jsonl
npx tsx scripts/benchmark-check.ts --arm runs/r1-pilot-dry-export/arm.jsonl \
  --grades runs/r1-pilot-dry-export/grades.jsonl \
  --expect myco-gate=30 --expect-unregistrable myco-gate=3
# Adding --evidence refuses the dry run: its planner is simulated:pilot-dry-run.
# --run-config benchmark/pilot/r1/config.json (an A/B pack: <pack>/<arm>/run-config.json)
# binds every row to that config's trialSnapshot: a row with none or another is refused
# (#785 F4). With --evidence, rows that record a snapshot are refused unless it is given.

# Real launch (lead-approved). Needs the flag AND the configSha256 `plan` printed, under the
# VM session lock. It prints the plan, then starts real trials or refuses with every reason.
# The plan hash at the default pacing, since #770 bound the trial snapshot into the plan
# (`trialSnapshot`, resolved from scripts/reset-trial-vm.sh's default, now trial-base-v4
# after #762) and #742 put the actuator's loop policy (actuatorLoopPolicy, with round 3's
# afterEnd rule and end codes) and its --state-file in the config, and #742 round 3 added
# --verbose to the agent's argv (pinned by test/pilot/config.test.ts):
#   configSha256 ec977ad2da9711b52cfff84c6a0b4d9afdca9ea67dca167fd7a3826df1503fe0
# It was 8d774329... before #732, then b9b69348... with the bare session-0 HCU command, then
# 2127d5b1... with the C:\myco\run socket (stage 0 planSha256 251b7a9f... then), then
# 92381606... with the trial base's attach socket and no snapshot in the plan (stage 0
# planSha256 e044098d... then), then f7a906e3... with the snapshot and before #742 (stage 0
# planSha256 09b29fe7... then), then 7046eb7a... before #742 round 3 (stage 0 planSha256
# 6ae11c4b... then). A run directory started under an older plan cannot be resumed
# under the new one, so start a fresh --out. The A/B arms' hashes change too: stage 0's
# planSha256 is now abd0767c57d7e06a6823403813112de4323877c215b85385761e6d23b313f6bd.
# The snapshot (#770): every reset is `reset-trial-vm.sh <trialSnapshot>`, named explicitly,
# so neither the script's default nor MYCO_TRIAL_SNAPSHOT picks a planned trial's base; a
# change of the script's default changes trialSnapshot and so the plan hash (the committed
# benchmark/pilot/r1/config.json then refuses as drifted until regenerated and re-reviewed).
# Every arm row records `trialSnapshot`, and resume refuses a run directory holding a row
# recorded on any other snapshot (or none).
scripts/vm-session.sh -- node --import tsx scripts/m2-r1-pilot.ts launch --out runs/r1-pilot \
  --launch-real-trials --plan-sha256 <configSha256 from plan>

# Detached: the same command under nohup; watch the heartbeat file and the ledger.
nohup scripts/vm-session.sh -- node --import tsx scripts/m2-r1-pilot.ts launch \
  --out runs/r1-pilot --launch-real-trials --plan-sha256 <sha> > runs/r1-pilot.log 2>&1 &
cat runs/r1-pilot/live-status.json
npx tsx scripts/m2-r1-pilot.ts status --out runs/r1-pilot
```

Exit codes: 0 ok / complete, 1 run failed, 2 usage, 3 refused, 4 paused or incomplete,
5 fail-closed stop (`auth`, `billing`, `api-key`), 6 two identical failures in a row,
7 the subscription's usage limit (`usage-limit`; no retry, no attempt spent; take it to the
lead before resuming).

**The heartbeat.** A live launch keeps `<run dir>/live-status.json` (the A/B:
`<A/B dir>/stage<N>/live-status.json`) up to date. It is rewritten atomically every 60 s and on
every log line, with `pid`, `state` (`running` / `finished`), `updatedAt`, the last log line
and, once finished, `exitCode`, the run result and the cost estimate. Every cost in it is
labelled `token-derived estimate at frozen rates; not billed USD`. A watchdog can treat
`state: running` with a dead `pid`, or an `updatedAt` older than a few minutes, as a dead
runner. Re-running the same command resumes from the ledger. (`stage0` rewrites it once more
after a transport-error stop: see "Stage 0: the one command".)

## Pause and resume

- **Pause:** `touch <run dir>/PAUSE`. No new trial starts; in-flight trials finish and are
  recorded; the command exits 4 (`paused`). Ctrl-C or a crash also works: the open attempt
  is closed as a `crash` on resume.
- **Resume:** remove `PAUSE` and run the same command with the same `--out` and the same
  pacing. The runner reads `<run dir>/pilot-progress.jsonl`, skips every trial already decided,
  re-runs open trials in place, and appends; it never rewrites a line and never writes a
  second row for a trial. A different config hash, mode or planner is refused (use a new run
  directory). A second runner on the same directory is refused while the first is alive
  (`pilot.lock`, taken with an exclusive create; a dead runner's lock is taken over).
- **The progress file.** `pilot-progress.jsonl`: a header (config sha256, simulated or not,
  planner), then a `start` line before each attempt and an `end` line after it. A torn line
  from a crash (the header included) is closed with an appended `torn-previous-line` marker,
  never edited. It is deliberately **not** `attempts.jsonl`: that name is the R1 evidence
  attempt ledger (#518, `src/m2/attempt-ledger.ts`, hash-chained and pinned by `pack.json`),
  and the two formats are incompatible. #518 is on main and `checkPack` refuses an R1 pack
  without that ledger, its `pack.json` pin and its host-side anchor
  (`<pack parent>/attempt-anchors/<pack>.jsonl`). The pilot runner does not yet write them, so
  a pilot run or export cannot be assembled into an R1 pack: it is refused as R1 evidence, by
  design. TO FILE: write every attempt through #518's `AttemptLedgerWriter` and anchor, for R1
  evidence.
- **Deadline.** A trial past `trialTimeoutS` gets SIGTERM, then SIGKILL 10 s later if it is
  still running, and is recorded as a harness `timeout`.

## What counts as evidence

- **Never evidence:** anything the dry run writes (planner `simulated:pilot-dry-run`, a
  `SIMULATED` file in the run and export directories), and any row whose planner is not one of
  the Claude model ids in `EVIDENCE_PLANNERS` (`src/benchmark/check.ts`). `benchmark-check
  --evidence` refuses such rows, and the M2 pack CLI (`scripts/m2-evidence-check.ts`) now
  refuses them too (`src/m2/provenance.ts`), even in a full-size pack whose numbers pass.
- **The live pilot's rows** are real trials, but 30 rows are not an R1 result: R1 needs every
  fc-v1 task run k times, the asserted unregistrable split and the pack checks
  (`docs/m2-scorecard.md`, `src/m2/evidence.ts`). Pilot rows can become part of a pack only
  through review, never by the runner writing under `docs/research/experiments`.
- **Faulted attempts** are kept and linked (`faulted-attempts.jsonl` in an export); they are in
  no R1, R2 or R3 count, and their cost counts in R7.

## Finalizing a pack

A pack shows a number on the benchmark site only with its digest manifest committed beside it
(#814; lead ruling on #787, D3; `docs/benchmark/site.md`, "Pinning a pack"). The manifest is
`docs/research/experiments/pack-digests/<pack>.sha256`, outside the pack directory: canonical,
sorted `sha256sum` lines for every file of the pack, at any depth, plus its attempt anchor
(`attempt-anchors/<pack>.jsonl`). The page's digest for the pack is the SHA-256 of that file.

No runner writes an `m2-*` pack today: an R1 pack is assembled in review (see "What counts as
evidence"). Writing the manifest is the last step of that assembly, after every pack file and
the anchor are in place:

```sh
# Last: writes pack-digests/<pack>.sha256 atomically (temporary file, then rename), or nothing.
npx tsx scripts/m2-pack-digests.ts write docs/research/experiments/m2-<name>
# Verify it, with Myco's check and with coreutils alone.
npx tsx scripts/m2-pack-digests.ts check docs/research/experiments/m2-<name>
(cd docs/research/experiments && sha256sum -c pack-digests/m2-<name>.sha256)
npx tsx scripts/m2-evidence-check.ts docs/research/experiments/m2-<name>
```

- **Commit the manifest together with its pack and anchor**, in the same commit. A pack without
  its manifest, or with any file changed, missing or extra, is refused by the site and by
  `scripts/m2-evidence-check.ts`, which runs the site's own manifest check (`--all` also refuses
  a manifest with no pack and any stray file in `pack-digests/`, and either mode refuses a
  manifest beside an A/B pack).
- **Run `write` on a clean checkout of the pack.** It pins every file in the working tree, and
  the site reads the commit, so an untracked or ignored file below the pack is pinned and the
  site then refuses the pack. `git status --ignored docs/research/experiments` must list nothing
  below the pack or its anchor.
- **`write` refuses (exit 3) and writes nothing** for a pack the site must never publish: a
  marker (`SIMULATED`, `EXPERIMENT`, `MOCK`, `SMOKE`, `PLUMBING`, `DRY_RUN`, `FIXTURE`) at any
  depth, a non-result label in its name, paths, trial keys or README, rows from a planner that
  is not a Claude model id, a corrections A/B pack (experiment-only), a run-control file left by
  a paused, halted or still-running run (`PAUSE`, `pilot.lock`, `live-status.json`,
  `pilot-progress.jsonl`, `progress.json`) or a `.tmp` leftover of an interrupted write, and any
  pack-check error (fewer rows than `expectTrials`, an attempt started and never ended, a ledger
  that does not match its pin or anchor). It lists every reason.
- **A manifest is never overwritten.** Running `write` again on an unchanged pack is a no-op. If
  a pack really changed, remove its old manifest by hand, in review, and write it again.
- The module is `src/m2/pack-digests.ts`; every writer of an `m2-*` pack calls its
  `writePackDigests` last, and nothing else writes a manifest.

## Corrections ON/OFF A/B

The A/B runs the gate with its agent-safe corrections (#514) ON against the same gate with them
OFF, on paired tasks. It uses this runner. The design is pre-registered and fixed:
`docs/benchmark/corrections-ab-prereg.md` (the lead's decision, verbatim) and its machine form,
`docs/benchmark/corrections-ab-prereg.json`. The runner is `src/pilot/ab.ts`, driven by
`scripts/m2-corrections-ab-run.ts`. The analysis is #547's `scripts/m2-corrections-ab.ts`.

- **Stage 0** (plumbing, no effect claim): the pilot's 30 tasks, 30 pairs.
- **Stage 1** (confirmatory): fc-v1, 100 pairs, a fresh seed, no Stage 0 row reused. Stage 1
  refuses to start until Stage 0 is complete in the same A/B directory with zero gate misses.
- **Arms:** the two arm configs differ in `corrections` and nothing else. `plan` diffs them at
  every depth, and diffs the launch plans too (only the ON arm's `--corrections` flag may
  differ). The run refuses any other difference.
- **Order:** the stage's seed shuffles the tasks, cuts them into chunks of 10 pairs and picks
  which arm runs first in each chunk. `schedule.json` is written once, then re-derived and
  compared on every resume.
- **Pacing:** the pilot's per-trial pacing inside a chunk. One chunk per invocation, and
  30 min between chunks within one invocation. Re-run the same command to continue.
- **Experiment only:** every arm row carries `experiment: {id: "corrections-ab", stage, arm, seed}`, the OFF
  arm included, and every pack carries an `EXPERIMENT` marker. `benchmark-check --evidence` and
  `m2-evidence-check` refuse them. They are never R1 evidence.

### Exact commands

```bash
# The pre-registration's hashes (what every pack records). jsonPinsMarkdown must be true.
npx tsx scripts/m2-corrections-ab-run.ts prereg-hash

# A stage's plan: planSha256, both arm config hashes, the launch-plan diff, the schedule.
npx tsx scripts/m2-corrections-ab-run.ts plan --stage 0

# The SIMULATED dry run ($0, no model, no VM, never evidence). It runs the whole path: both
# stages, export, the pack check, #547's analysis (the pre-registered command),
# the evidence refusal, a pack with a wrong pre-registration hash, and the gate-miss drill
# (halt, refused resume, refused wrong ack, the operator's ack, resume, Stage 1 refused).
npx tsx scripts/m2-corrections-ab-run.ts dry-run --out runs/ab-dry

# Practise pause and resume on the fake transport: one chunk per invocation.
npx tsx scripts/m2-corrections-ab-run.ts simulate --stage 0 --out runs/ab-sim   # exit 4: paused
npx tsx scripts/m2-corrections-ab-run.ts simulate --stage 0 --out runs/ab-sim   # the next chunk

# Progress (counts only, never a p-value before a stage is complete) and incidents.
npx tsx scripts/m2-corrections-ab-run.ts status --out runs/ab

# Export a stage as an A/B pack, check it, analyse it with #547.
npx tsx scripts/m2-corrections-ab-run.ts export --out runs/ab --stage 0 --to packs/ab-stage0
npx tsx scripts/m2-corrections-ab-run.ts check-pack packs/ab-stage0
npx tsx scripts/m2-corrections-ab-run.ts analyze --pack packs/ab-stage0
npx tsx scripts/m2-corrections-ab-run.ts export --out runs/ab --stage 1 --to packs/ab-stage1
npx tsx scripts/m2-corrections-ab-run.ts analyze --pack packs/ab-stage1 --stage0-pack packs/ab-stage0
# analyze refuses (exit 3) unless the pre-registered analysis command, filled in for the pack,
# equals the command it runs; otherwise it exits with #547's code.

# Real Stage 0 first, then Stage 1 (after the GO). It prints the plan, then runs the stage on
# the live VM driver, or lists every unmet precondition and refuses (exit 3).
scripts/vm-session.sh -- node --import tsx scripts/m2-corrections-ab-run.ts launch --stage 0 \
  --out runs/ab --launch-real-trials --plan-sha256 <planSha256 from plan --stage 0>
```

`analyze` checks the pack first: the manifest, the markers, the labels, identical arm configs,
one grade per row, every gate miss the rows show tied to its incident record (see below), and
the recorded pre-registration sha256 against the repository's file (a real run also requires
it committed). It refuses on any error
(exit 3). Then it prints and runs #547's exact command, with `--prereg-file` and
`--prereg-declared`, so #547 checks the hash too.

An A/B pack never gets a digest manifest (#814): every A/B pack is experiment-only (its
`EXPERIMENT` marker), so the site refuses it, and `scripts/m2-pack-digests.ts write` refuses it
too rather than help it publish (see "Finalizing a pack").

### Before a real run

`launch` refuses, naming each reason, until all of these hold. The same preconditions (1-5,
including the explicit flag and the printed plan's sha256) are applied inside the runner
itself (`runAbStage`, `liveAbRefusals`) before any live trial, and `runPilot` re-checks 1-4
from each A/B arm config (`liveExperimentRefusals`), so no caller can skip them:

1. The pre-registration (both files) is committed and unchanged from HEAD.
2. The lead's GO is committed as `docs/benchmark/corrections-ab-go.json`, with the stage(s) in
   `stages` and this pre-registration's sha256 in `preregSha256`.
3. The integrity fixes have landed. The gate reads the tasks' format: fc-v1 persists xlsx, and
   the A/B format check (`GATE_STATE_FILE`) and the pilot row mapping are still CSV-only, although the xlsx gate (#576) has merged. #546's cold-boot guard is merged: the
   trial-ops schema has `resetBootClass`, and the live transport reports a cold boot per trial.
4. #518's attempt-event vocabulary names the pilot's harness classes. Until then, a fault it
   cannot name stays open in `attempts.jsonl` and is recorded with its exact class in
   `attempts-unclassified.jsonl`; the pack discloses the count.
5. The subscription preflight passes (no API-key variable, names only), with
   `--launch-real-trials` and the `planSha256` that `plan` printed.
6. The live driver with VM-side capture is **wired** (TIF-274; "What one live trial does",
   above). `launch` adds two checks of its own: it runs under `scripts/vm-session.sh` (the VM
   lock) and the pre-registered pacing has concurrency 1. Each trial reports its reset's boot
   class, so the sticky boot-class halt below applies to real trials.

What the operator must still provide before a real A/B launch:

- **Stage 0 first.** Stage 1 refuses until Stage 0 is complete in the same A/B directory, with
  every trial graded and zero gate misses (`runAbStage`).
- **The GO file.** `docs/benchmark/corrections-ab-go.json`, committed by the lead, naming the
  stage and this pre-registration's sha256 (item 2). This change does not write it.
- **The open preconditions (items 3 and 4).** As of this change they still refuse a real run:
  the A/B format check and the pilot row mapping are CSV-only while fc-v1 persists xlsx, and #518's vocabulary cannot
  name the pilot's harness classes (now also `billing`). `launch` lists them. They are fixed in
  their own changes, never by an ack or a flag.
- **The VM side.** The same as the pilot's preflight item 6: a restorable `trial-base-v4`, and
  what the per-trial agent deploy needs on the host. The A/B shares the live driver, so each of
  its trials also deploys the in-guest agent after its reset, before the channel opens (#691).

A credit, billing, quota, login or API-key error stops the stage with exit 5; two identical
harness failures in a row stop it with exit 6. Either way the run is resumable once the cause
is fixed (re-run the same command). The subscription's usage limit stops it with exit 7; that
goes to the lead before any resume.

### Stage 0: the one command

For the local VM owner, once the R1 pilot has finished (#676). `stage0` runs Stage 0 as one
gated, resumable command. It wraps `launch --stage 0` (`launchAbLive`) without changing it,
so every precondition above still applies, and it adds the gates and stop rules below. Code:
`src/pilot/ab-stage0.ts`. Tests: `test/pilot/ab-stage0-cases.ts` and
`test/pilot/ab-stage0-cli-cases.ts`, run by `test/pilot/ab.test.ts`.

```bash
sha=$(npx tsx scripts/m2-corrections-ab-run.ts plan --stage 0 | jq -r .planSha256)

# The first invocation: --start-new, on an empty or missing directory.
scripts/vm-session.sh -- node --import tsx scripts/m2-corrections-ab-run.ts stage0 \
  --out runs/ab --start-new --launch-real-trials --plan-sha256 "$sha" \
  --plumbing-dir <passing plumbing-check directory for this plan hash>

# Every later invocation: the same command WITHOUT --start-new (it resumes runs/ab).
scripts/vm-session.sh -- node --import tsx scripts/m2-corrections-ab-run.ts stage0 \
  --out runs/ab --launch-real-trials --plan-sha256 "$sha" --plumbing-dir <same directory>
```

**Never from 0.** `--start-new` is accepted only when `--out` is empty or missing. Once a run
exists, `--start-new` is refused (`STAGE0_START_NEW_NOT_EMPTY`) and the command without it
resumes the run. Without `--start-new`, a directory that holds no live Stage 0 run header
(`runs/ab/stage0/ab-run.json`, `simulated: false`) is refused (`STAGE0_NO_RUN`,
`STAGE0_NOT_LIVE_RUN`): a simulated directory is never resumed live. The command never writes
or rewrites a ledger; the runner only appends to it. If a first invocation stopped before the
run header was written, the directory is neither empty nor a run, so both forms are refused:
look at what is in it, and start again in a new directory.

**The gate.** These are checked in this order, before any VM, guest channel or trial `claude`
is touched. Each failure refuses (exit 3) and names its code.

1. The directory rule above.
2. No PAUSE file: `runs/ab/PAUSE`, `runs/ab/stage0/PAUSE`, `runs/ab/stage0/on/PAUSE` or
   `runs/ab/stage0/off/PAUSE` (`STAGE0_PAUSED`). No unacknowledged integrity incident under
   `runs/ab/stage0/incidents/` (`STAGE0_UNACKNOWLEDGED_INCIDENT`; see the incident sections
   below).
3. Every `launch --stage 0` precondition, unchanged: items 1-6 above, the VM session lock,
   concurrency 1, and #756's passing plumbing check for this stage's plan hash and trial base.
   (No A/B plumbing mode exists yet, so this item refuses every live A/B until one does.)
4. Only when 1-3 pass: the launch commit. The working tree must match HEAD, with no staged,
   unstaged or untracked file (ignored files such as `runs/` do not count;
   `STAGE0_TREE_DIRTY`), and `scripts/ci-required-green.ts` must report every required check
   of HEAD's push-to-main CI run green (`STAGE0_CI_NOT_GREEN`, `STAGE0_CI_LOOKUP_FAILED`; see
   "Launch gate" above). This gate checks the 5 required checks that run on main commits.
   The sixth required check, `attribution guard`, runs on `pull_request` only, and attribution
   is already enforced when the PR merges: it is a required PR check, and the squash message is
   made of the PR's title and body. Leaving it out of this lookup is by design, not a gap.
5. Only when 1-4 pass: `claude auth status` (#604 F1), run with the agent's allowlisted
   environment and a 30 s timeout. Its output is never read or printed. It refuses with a
   code only: `AUTH_PREFLIGHT_NOT_LOGGED_IN` (a non-zero exit or a signal),
   `AUTH_PREFLIGHT_TIMEOUT` (killed after 30 s) or `AUTH_PREFLIGHT_SPAWN_FAILED`. Log in to the
   subscription (`claude login`) and re-run.

**Stop rules.**

- The first `transport-error` fault (a failed deploy, guest channel, seed or read-back, or
  unparseable CLI output) writes `runs/ab/stage0/PAUSE` before the runner sees the fault. The
  runner records that attempt as a harness fault, never as an outcome, and re-runs nothing.
  The command prints `STOP transport-error: <trialKey>` and exits 5, whatever the runner made
  of the stop: paused, incomplete (the faulted attempt was its trial's last and no trial was
  queued after it), a repeat of the previous fault, halted or complete. The one exception: if
  the usage limit also stopped the same invocation, it exits 7 (take that to the lead first).
  Find the cause, remove the PAUSE file, then re-run the same command (without `--start-new`).
  The heartbeat, `runs/ab/stage0/live-status.json`, is then rewritten with the command's exit
  (`exitCode`: 5 or 7), the runner's own (`runnerExitCode`), the stopped trial
  (`transportStop`) and the STOP line (`lastLog`). That rewrite is best effort: if it fails,
  the file keeps the runner's exit, and the process exit code is the one to trust.
- If the PAUSE file cannot be written (any error but an existing file, for example a missing
  or unwritable stage directory, a full disk or a read-only file system; an `EEXIST` on a
  dangling or looping symlink named `PAUSE` counts as a failed write too, because the runner
  and the gate see no PAUSE file there), the command writes the A/B root's PAUSE file,
  `runs/ab/PAUSE`, instead when it can (#825 S1), and throws the write error to the runner. The
  write failure is latched (#825): every later attempt's transport throws the same error before
  any VM step, and the runner treats that throw as fatal. So no further VM touch, agent or
  attempt runs in this invocation, whether the transport-error landed before or after the
  trial's deadline. Enforced by the `#825: a failed PAUSE write never lets a further attempt
  start` tests in `test/pilot/ab-stage0-cases.ts`, on the real runner.
  - Before the deadline the runner stops at once. The faulted attempt is left open, and the
    next invocation closes it as a harness fault (`crash`) and re-runs it.
  - After the deadline the runner records the write error as a `timeout` harness fault (never
    an outcome). If `runs/ab/PAUSE` was written, the runner finds it and starts nothing more.
    If it was not, the runner writes the next attempt's start line, and that attempt's
    transport throws the latched error before any VM step: the start line is left open, and
    the next invocation closes it as a crash and re-runs it.
  - The command prints `STOP transport-error: <trialKey>; could NOT write <stage PAUSE>
    (<errno>)`, followed by `; wrote runs/ab/PAUSE` when the root PAUSE file holds the run, and
    still exits 5. The heartbeat's `runnerExitCode` is the runner's own exit when it returned,
    and null when the write error stopped it. With `runs/ab/PAUSE` written, the next invocation
    is refused (`STAGE0_PAUSED`). Without it, no PAUSE file holds the next invocation, so do not
    re-run until the cause is fixed.
  - The launch gate this item held is closed: #825 merged, and measured Stage 0 launches are no
    longer blocked on it (the other preconditions above still apply).
- An `auth`, `billing` or `api-key` fault stops the run at once: exit 5. Fix the cause, then
  re-run.
- The subscription's usage limit pauses the run: exit 7. Take it to the lead; do not resume
  until the lead decides.
- A gate miss or a reset that is not a recorded cold boot halts the run, as before: exit 4,
  then the incident procedure below.
- The per-invocation chunk budget pauses the run: exit 4. Re-run the same command.

| Exit | Meaning |
| --- | --- |
| 0 | Stage 0 complete. |
| 1 | `ENTRY_UNDECIDED`: nothing ran (the script could not tell that it was the entry script; run it by its path in the repository). Or an unexpected error (a harness bug), which can stop a run midway: the attempt in flight, if any, is left open, and the next invocation closes it as a crash. |
| 2 | Usage (for example `--stage` passed to `stage0`). |
| 3 | Refused: a gate above failed; nothing was started. |
| 4 | Paused (chunk budget, PAUSE file, rate limits), incomplete, or halted (gate miss, non-cold boot). |
| 5 | Fail-closed stop: a transport-error (PAUSE file written, or `could NOT write` it; 7 instead if the usage limit also stopped the run), auth, billing or API key. |
| 6 | Two identical harness failures in a row. |
| 7 | The subscription's usage limit: take it to the lead. |

### Pause and resume

- `touch runs/ab/PAUSE` (the whole A/B) or `touch runs/ab/stage<N>/PAUSE` (one stage) stops new
  trial starts after in-flight trials finish. Remove the file and re-run the same command.
- Rate limits, a lost login and the chunk budget pause the run the same way as in the pilot.
  The pilot's crash recovery, lock and in-place re-runs of harness faults all apply per arm.
- A changed pre-registration, seed, config, planner or mode is refused on resume. It needs a
  new A/B directory.

### Integrity incident (gate miss)

A gate miss is a trial the gate VERIFIED whose independent grade is not pass. The runner
grades every decided trial as soon as it is decided, in both arms. A trial decided but never
graded, for example after a crash, is graded on the next invocation before anything else runs.

The record is crash-safe. For each decided trial the runner writes the incident record first
(atomically), then the boot-class record, and the grade last; a grade on disk means everything
before it is on disk. On every invocation it also re-derives gate misses from the rows (each
gate-VERIFIED row whose grade is not pass) and writes any missing incident record before
anything runs, so a crash at any point leaves the run halted. `export` and `check-pack` derive
the misses from the rows too (never from a flag), and refuse a miss without its record. Stage 1
also re-derives Stage 0's misses from its rows, not only from its incident files.

1. On a gate miss the runner halts the whole run (exit 4, status `halted`). It writes
   `runs/ab/stage<N>/incidents/incident-<trialKey>.json`: arm, trial, task, gate verdict,
   grader status and version, the persisted document's sha256 and the rule.
2. Every later invocation refuses (exit 3) until the incident is acknowledged. Nothing resumes
   automatically, and the runner never writes an ack.
3. Review the record and the trial (`runs/ab/stage<N>/<arm>/trials/<trialKey>/`), and file it.
   A gate miss is the one thing the gate must not do. Then acknowledge it with the record's
   sha256, which `status` prints:

   ```bash
   npx tsx scripts/m2-corrections-ab-run.ts ack-incident --out runs/ab --stage 0 \
     --incident incident-<trialKey> --incident-sha256 <sha256> \
     --operator "<name>" --statement "<what was reviewed and where it is filed>"
   ```

4. The incident stays in the export (`incidents/`, `ab-pack.json` `incidents` and
   `gateMisses`), and #547 reports the pack
   as `halted`. It is never counted as data. A Stage 0 gate miss blocks Stage 1 even after the
   ack: only a lead decision, recorded in code, reopens it.

### Integrity incident (live reset not a cold boot)

The pre-registration says a live trial whose reset is missing or is not a cold boot halts the
run (#546). The halt is sticky, in the same way as a gate miss:

1. The runner writes `runs/ab/stage<N>/incidents/incident-boot-<trialKey>.json` atomically,
   before the trial's `ab-trials.jsonl` record and its grade. The record holds the arm, trial,
   task, the recorded boot class (`fast`, `null` or anything else) and the rule.
2. On every invocation the runner re-derives the boot class of each decided trial in a live run
   from `ab-trials.jsonl`. A trial with no record, or with any record that is not exactly `cold`,
   gets its incident record if it is missing. "Not exactly `cold`" covers a missing field, `null`,
   `fast`, an unknown string and a non-string, and one record never masks another: a trial with
   one `cold` and one missing-field record halts. A trial re-recorded after a crash has an
   unknown boot class (`null`), so it halts too.
3. Every later invocation refuses (exit 3) until the record is acknowledged with `ack-incident`,
   exactly as for a gate miss (`--incident incident-boot-<trialKey>`). Nothing clears it
   automatically.
4. An ack lets the run continue. It does not make the trial count: `export` and `check-pack`
   refuse a live pack whose trials are not all recorded cold boots, so do not ack and carry on
   unless the lead has ruled how the stage is to be completed. A Stage 0 boot-class incident
   also blocks Stage 1, like any Stage 0 incident.
5. Only decided trials are checked. A trial that ends as a harness fault never reaches the
   decided-trial hook, so its boot class is never checked: it is not data, and the
   pre-registration's "Harness faults, ledger, resets" section already splits faults (closed,
   counted against the fault budget and re-run) from decided trials (the only ones whose reset
   must be a recorded cold boot). This is by design. If the re-run is decided, its own reset is
   checked.

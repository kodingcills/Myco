# Myco product surface: prompt to verified desktops (UX spec v2, #1073)

Status: **draft v2 for Tiffany's review.** Tier 0, docs only. No builder starts until Tiffany
has reviewed this spec (#1073). It changes no code, no gate, no grader, no evidence rule and no
test.

Purpose: Track UX (M2 product surface). Today a user gets a CLI and the read-only `myco watch`
page: one run, one desktop. M2 needs a product people actually use. A researcher or engineer
types a goal. Myco plans it, gets the right number of desktops, runs agents on them in
parallel, shows them live, lets the human step in, and hands back a result it has checked, with
the evidence. It has to be fast.

v2 rebuilds the v1 draft (`0eff0258`) around Tiffany's seven steers on #1073 (comments
7305295358, 7305333611, 7305352809, 7305392477, 7305411618, 7305536634, 7305651477). The v1
research, wireframes, override-as-record design and integrity rules are kept, shortened and
moved behind the walkthroughs. §0.2 maps each steer to the section that answers it.

## 0. How to read this

### 0.1 Labels

- **[ON MAIN]** `path:line`: the capability exists on `origin/main` at `526ad284`, at that line.
- **[NEW]**: not on main. Either nothing exists, or it exists only in an open PR (named).
- **[OPEN PR #n]**: built or written in PR #n, which is open and not merged. Treated as [NEW] for
  planning.
- Numbers: **measured** (here, or in the cited committed record), **estimated** (arithmetic or
  a vendor claim, said which), or **unknown**. No number is guessed.
- **UNVERIFIED**: an outside claim I could not read in its primary text (reason given).

### 0.2 The seven steers, and where each is answered

| # | Steer (#1073 comment) | Answered in |
|---|---|---|
| 1 | Open with personas, how Myco is invoked with one diagram, 3-4 screen-by-screen walkthroughs; every feature traces to a step (7305295358) | §1, §2, §3; trace table §3.5 |
| 2 | Myco runs and steers desktops; verification is one built-in part; label [ON MAIN] / [NEW] (7305333611) | §2.1, §2.3, every walkthrough step |
| 3 | How Myco sees the screen (7305352809) | §6 |
| 4 | Build on gui-spec, ui-prompt-template, tokens, dev-surface-decision; Developer API with an SDK example (7305392477) | §10 (keep / change / supersede), §7 (SDK) |
| 5 | Prompt-to-desktops is walkthrough #1 and the spine; Speed budget; speed as its own P0 track (7305411618) | §3.1, §8, §11 |
| 6 | Task breakdown (planner) with an audit of main and prior art (7305536634) | §5 |
| 7 | Right-sizing and a Resource governor; show it beats naive fan-out (7305651477) | §5.7, §8.4 |

Contents: 1 personas · 2 what Myco is and how it is invoked · 3 walkthroughs · 4 screens and
interaction spec · 5 task breakdown (planner) and resource governor · 6 how Myco sees the screen
· 7 developer API · 8 speed budget · 9 prior art (supporting evidence) · 10 what this keeps,
changes or supersedes in the existing design docs · 11 phased plan · 12 open questions for
Tiffany · 13 follow-ups.

---

## 1. Who uses Myco

Three personas. The GUI is built for the first; the other two use the same engine through other
doors.

| | **Maya, applied researcher / engineer** (primary GUI user) | **Theo, agent developer** | **Priya, eval and ops lead** |
|---|---|---|---|
| Who | Works on data and documents all day; not an infrastructure person. Uses Claude daily | Builds agents with Claude Code or the Agent SDK; wants desktops his agent can drive and a verdict he can trust | Runs batches of desktop tasks on a shared Linux box and reports results that must stand up |
| Job to be done | "Collect these figures from 12 spreadsheets into one sheet, and tell me it is right" | "Give my agent a fresh desktop from code, let it act, and tell me if it really finished" | "Run 40 tasks overnight on this host without wrecking it, and show me which results are evidence" |
| What she / he types | A prompt in the GUI | `@myco/sdk` calls, or an MCP config in Claude Code | A schedule or a batch, then reads the results in the GUI |
| What matters most | Speed to a correct answer; seeing what the agents do; stepping in when one is stuck | A small API; the same contract as the agent's MCP tools | Right-sizing, host headroom, honest labels (MOCK, assisted, simulated never evidence) |
| Walkthroughs | W1, W2, W3 | W4 (and W1 to watch his run) | W1 (governor, results), W3 |

---

## 2. What Myco is, and how it is invoked

### 2.1 The mental model

**Myco is the system that runs and steers agent desktops.** You give it a goal, or your agent
calls it. It:

1. **plans** the goal into sub-tasks, each with a done-condition it can check [NEW];
2. **gets desktops**: decides how many are worth it (often 1 to 3), reuses warm ones first, and
   boots fresh, isolated ones when needed [NEW for the decision; boot and isolation ON MAIN,
   below];
3. **runs agents** on them in parallel and **drives every action through its own host-side
   policy**, so a risky action waits for a human [ON MAIN `docs/policy/guardrails.md:12-25`];
4. **checkpoints** as it goes and **detects a wrong step** the moment a checkpoint fails
   [ON MAIN for Calc multi-step: `src/gate/multistep.ts`, `docs/gate/api.md:833-866`];
5. **corrects and retries from the last good checkpoint**, or hands the desktop to a human, or
   forks a new branch [retry ON MAIN `docs/gate/api.md:858-866`; handoff ON MAIN
   `src/handoff/`; fork NEW];
6. **proves the outcome**: its gate reads the saved result, not the agent's word, and returns
   verified, refuted or uncertain, with the evidence [ON MAIN `docs/gate/api.md:3-5,10-19`].

Verification is step 6 and is built into steps 4 and 5. It is not the whole product. The tagline
`bin/myco:40` ("Verified GUI test runner for desktop coding agents") undersells this and should
change [NEW, F11].

### 2.2 One diagram

```
             you (GUI / CLI)                    your own agent (Claude Code, SDK script)
                   │  a goal, approvals,                 │  MCP tool calls
                   │  take over, fork                    │  (act, observe, verify)
                   ▼                                     ▼
 ┌──────────────────────────────── MYCO (runs on your machine or a host you point it at) ─┐
 │  planner ─► resource governor ─► desktop pool (warm first, boot if needed)              │
 │     │            "using 3 desktops because ..."                                         │
 │     ▼                                                                                   │
 │  agents ──► policy (allow / deny / hold for you) ──► desktop ──► checkpoints            │
 │                       │                                             │                   │
 │                       ▼                                             ▼                   │
 │              hold card for you                       wrong step? retry from checkpoint, │
 │                                                      or hand to you, or fork            │
 │  gate: reads the SAVED result ──► verified / refuted / uncertain + evidence bundle      │
 └─────────────────────────────────────────────────────────────────────────────────────────┘
                   │                                     │
                   ▼                                     ▼
        desktops (Linux containers today,       result + evidence: verdict, what was read
        microVMs later, one Windows VM)         (hashes), decisions, who helped, timings
```

The agent never talks to a desktop directly. It talks to Myco's tools, and Myco owns the desktop,
the policy, the checkpoints and the verdict. The human talks to Myco through an operator channel
that the agent cannot reach (`docs/handoff/security.md:28-48`, ON MAIN for handoffs).

### 2.3 How you start it (four doors, one engine)

| Door | How it starts | Who | Today |
|---|---|---|---|
| **GUI** | `myco` in a terminal opens the app on a TTY; or `myco ui` | Maya, Priya | [NEW]. Today `myco` with no argument prints help and exits 1 (`bin/myco:39-60`). A read-only watch page exists: `myco watch` [ON MAIN `bin/myco:23-25`, `src/watch/server.ts:494`] |
| **CLI** | `myco run "<goal>"`, `myco watch`, `myco verify`, `myco fork` | all | `test`, `watch`, `clip`, `verify`, `init` [ON MAIN `bin/myco:20-38`]; `run "<goal>"` and `fork` [NEW] |
| **MCP in Claude Code / Codex** | `myco init` writes the MCP config; the agent then calls Myco's tools | Theo | `myco init` writes the `myco-gate` config [ON MAIN `bin/myco:32-38,50-51`]. The runtime's tools are served by `myco-rt-mcp` [ON MAIN `runtime/crates/myco-rt-mcp/src/main.rs:262-346`]; adding it to `init` [NEW] |
| **SDK** | `import { Myco } from "@myco/sdk"` | Theo | [NEW]: no package on main. Decided shape: wraps `myco-rt-mcp` over stdio (`docs/product/dev-surface-decision.md:11-14`). §7 |

All four doors call the same host operations. The GUI has no private path (gui-spec §10,
`docs/design/gui-spec.md:373-380`).

### 2.4 What exists on main that the walkthroughs stand on

| Piece | Where on main | Used in |
|---|---|---|
| Disposable desktops: create / run / capture / destroy | `src/desktops/backend.ts:104-114` | W1 step 4 |
| Pool of N isolated desktops, each gated, contamination-checked, with host admission caps | `src/parallel/pool.ts:1-30`, `src/parallel/caps.ts:1-16,77-83` | W1 steps 3-5 |
| Recursive orchestration: a planner agent spawns gated workers within hard limits; a worker counts as done only when the gate verified it | `src/orchestrate/orchestrator.ts:1-21,179-188,593-623`, `src/orchestrate/limits.ts:20-46` | W1 steps 3, 5 |
| Scheduled and triggered runs through the same gated path | `src/schedule/scheduler.ts:1-30`, `src/schedule/executor.ts:1-13` | Priya, W1 variant |
| Runtime MCP tools: create, observe, observe_screenshot, act, evidence, read_file, write_file, launch/kill/relaunch_process, reset, destroy | `runtime/crates/myco-rt-mcp/src/main.rs:265-346`, pinned by the test at `:830-850` | W1 step 5, W4 |
| Gate `myco.gate/v1`: verdict from persisted bytes; five oracle families | `docs/gate/api.md:10-19`; `src/gate/families.ts:453-457`; `src/gate/gate.ts:64-80` | W1 steps 5-8 |
| Multi-step checkpoints and one retry from the last verified checkpoint | `src/gate/multistep.ts`; `docs/gate/api.md:833-866` | W1 step 6 |
| Document checkpoints the agent can take and restore | `src/recovery/tools.ts:5-12` | W1 step 5, W3 |
| Host policy per action; irreversible-action classifier | `src/policy/`, `docs/policy/guardrails.md:12-25,239-357` | W1 step 7 |
| Human handoff: broker, pause gate, operator endpoint, pre/post snapshots, assistance labels | `src/handoff/` (`protocol.ts:34-37,104-109`, `operator-server.ts:89`, `snapshot.ts:1-25`, `agent-server.ts:25`); `docs/handoff/protocol.md:72-76,115-128` | W1 step 7, W2 |
| Read-only live watch page (frames + gate timeline over SSE) and MOCK run trust | `src/watch/server.ts:494,531`; `src/watch/run-trust.ts:42-43` | W1 steps 4-8 |
| React viewer with Proof and Why modes | `viewer/src/` (`Proof.tsx`, `Scrubber.tsx`, `Inspector.tsx`, `VerdictBar.tsx`) | W1 step 8 |
| Re-verify a recorded run; MOCK clip export | `bin/myco:26-31` | W1 step 9 |

What is **not** on main, and what the walkthroughs need: a prompt box, a planner that turns a
free-text goal into sub-tasks with done-conditions, a resource governor that sizes from live host
capacity, warm reuse, a live frame stream and input path, desktop fork, the operator channel
mounted beside the watch server (`docs/handoff/protocol.md:179`), and the SDK.

---

## 3. Walkthroughs, screen by screen

Each step says what is on screen, what the user does, what Myco does, and the label. Screen ids
(S1 to S8) point to §4.

### 3.1 W1 (the spine): "Collect Q3 prices from 12 supplier sheets"

Maya has 12 supplier price sheets (`.xlsx`) in `~/inbox/q3`. She wants one summary sheet:
supplier, SKU count, average unit price, and a flag on any price above list. Laptop: 8 cores,
16 GiB, her own apps running.

| Step | On screen | User does | Myco does | Label |
|---|---|---|---|---|
| 1. Open | **S1 Home**: a prompt box (focus on load), recent runs below, one capacity line: `This Mac: up to 3 desktops (keeping 40% CPU and 6 GiB free for you)` | Types `myco` in a terminal (or opens the app) | Starts the local host service and the UI on loopback; reads live CPU, RAM, disk and load | GUI and capacity line [NEW]; loopback-only serving pattern [ON MAIN `src/watch/server.ts:242`] |
| 2. Ask | Prompt box with the goal; the folder dropped on it shows as a chip `~/inbox/q3 (12 files, read-only)` | Types the goal, drops the folder, presses `⌘⏎` | Grants the folder read-only; nothing runs yet | [NEW]; read grant mirrors `create {read_root}` [ON MAIN `main.rs:265-275`] |
| 3. Plan | **S2 Plan review** (a few seconds later): a node graph. `inventory (1)` → `extract ×12` → `merge (1)` → `final check`. Each node shows its done-condition in words and in machine form, e.g. `extract: acme.xlsx → row {supplier, skuCount, avgPrice, overList} equals the oracle's recompute from acme.xlsx`. Header: `Using 3 desktops because: 12 independent extracts of ~1 min each; this Mac can safely run 3; a 4th would cost your apps CPU. 9 extracts queue.` Desktop count stepper `1 2 [3]` (4+ disabled, tooltip: the cap and why) | Reads the plan; may edit a node's instruction or done-condition, delete a node, or change the desktop count within the cap; presses **Run** (`⏎`) | Decomposes the goal (§5), compiles each done-condition to a host-side check, sizes the run (§5.7). Nothing is sealed until Run | Planner, done-condition compiler, governor [NEW]. Orchestrator admission against hard limits [ON MAIN `orchestrator.ts:593-623`] |
| 4. Desktops up | **S3 Run canvas**: three desktop tiles appear left to right, each `booting → ready 0.9 s` then a live thumbnail; the plan graph sits above them, nodes lighting up as they are assigned; a queue chip `9 waiting` | Watches | Takes warm desktops from the pool first, boots the rest; each desktop is isolated and seeded with its one input file | Pool and isolation [ON MAIN `pool.ts:1-30`]; warm pool and reuse [NEW]; Linux cold start to painted Calc 1.09 s median (`docs/benchmark/upstream/host-requirements.md:61-62`) |
| 5. Agents work | Each tile: current action in mono (`setValue C4`), a source badge (`app-api ✓` or `pixels ~`, §6.5), a checkpoint tick row (`✓ ✓ ·`). Plan nodes turn **Verified** as their done-condition passes; a freed desktop takes the next queued node (`reused, reset 0.2 s`) | Can click a tile to zoom (S4) or just wait | Drives each action through the policy; checkpoints after each step; on node done, calls the gate for that node; resets the desktop's document and hands it the next node | Policy [ON MAIN `guardrails.md:12-25`]; checkpoints [ON MAIN `src/recovery/tools.ts:5-12`]; gate per node [ON MAIN gate, NEW per-node binding]; source badge and reuse [NEW] |
| 6. Wrong step | Node `extract globex` shows a **Failed** mark on checkpoint 2 with `TARGET_MISMATCH`, then a dashed `retry` edge to `globex·2` that runs from checkpoint 1 and turns **Verified** | Nothing (may open it to see why) | Detects the refuted checkpoint, restores the document to the last verified checkpoint, retries once | [ON MAIN for Calc multi-step: `docs/gate/api.md:858-866`, mock demo `pnpm myco-gate demo --transport mock --family calc-multi-step`]; showing it on a canvas [NEW] |
| 7. Hold | Needs-you strip at the top: `HOLD merge · overwrite ~/inbox/q3/q3-summary.xlsx (exists) · class overwrite` with **Approve**, **Reject**, **I'll do it** | Presses **Approve** (`⏎`) | The policy classified the save as irreversible and held it; the broker paused that desktop; on approve the held action runs; the decision is recorded | Policy hold, broker, pause gate, record [ON MAIN `guardrails.md:239-357`, `docs/handoff/protocol.md:72-76`]; card in the GUI [NEW]; the operator handler exists but is not mounted (`docs/handoff/protocol.md:179`) |
| 8. Result | **S5 Result (Proof)**: verdict bar `✓ Verified  Q3 price summary · 12/12 nodes · 1 retry · 1 approval · 4 min 10 s · 3 desktops`, label `HUMAN-GATED`; a preview of the summary sheet; per-node verdicts; evidence: what the gate read (file, sha256, bytes), decision logs, the plan as run | Reads it; clicks a node to see its evidence | Final check: the gate reads the saved `q3-summary.xlsx` and recomputes every row from the 12 inputs | Gate and evidence refs [ON MAIN `docs/gate/api.md:10-19`]; Proof mode [ON MAIN `viewer/src/Proof.tsx`]; human-gated label [ON MAIN `src/handoff/protocol.ts:104-109`]; multi-node result [NEW] |
| 9. Share | `Export` menu: run folder (trace + result + decisions), MOCK clip GIF for a mock run, and the CLI line `myco verify <run> ...` that re-checks it anywhere | Exports the run folder, sends it to a colleague | Writes the bundle; nothing in it can mark a run real | Verify and clip [ON MAIN `bin/myco:26-31`]; MOCK watermark [ON MAIN `run-trust.ts:42-43`]; export bundle [NEW] |
| 10. Wind down | Tiles fade to `kept warm 2:00` then `released` | Nothing | Keeps desktops warm for a follow-up prompt, then destroys them; frees RAM | Destroy [ON MAIN `backend.ts:114`]; idle scale-down [NEW] |

Variant (Priya): the same flow from a schedule (`src/schedule/`, ON MAIN) on a 16-core Linux host.
The plan header reads `Using 8 desktops because: 40 independent tasks; host cap 8 (ruled
ceiling, pending #1061); 32 queue`. The result screen lists each row's label (`simulated`,
`mock`, `assisted`), and only rows that meet the evidence rules are marked as evidence.

Variant (research question): "Find the list price of these 20 products on their vendors'
sites". The planner can still give each node a structural done-condition (a row per product,
each with a captured source page whose DOM contains the price string) [NEW, needs the browser
source in §6]. Whether the price is *right* beyond that capture is not machine-checkable, so the
gate answers **uncertain** for that part and the UI says **Unknown**. It never says Verified for
what it could not check.

### 3.2 W2: co-drive and take over (inside W1)

Node `extract initech` opens a password-protected file.

| Step | On screen | User does | Myco does | Label |
|---|---|---|---|---|
| 1 | Needs-you strip: `⚑ initech · agent asks: blocked · "file asks for a password"` | Clicks the card | — | Agent handoff request [ON MAIN `src/handoff/agent-server.ts:25`]; card [NEW] |
| 2 | **S4 Focus** on that desktop: live frame at full rate, the agent cursor and its next judged action, the decision rail at right | Presses **I'll do it** (`⌘⇧T`) | Shuts the pause gate after the in-flight action settles; takes the pre-snapshot | Pause gate and snapshot [ON MAIN `protocol.md:72-76`, `snapshot.ts:5-7`]; frame stream and input path [NEW, F1] |
| 3 | Banner `YOU HAVE CONTROL · agent paused`; agent cursor hidden | Types the password, clicks OK | Sends input over the operator channel; records only counts per input kind, never keys or text | [NEW, F2] |
| 4 | Hand-back control: `(•) I changed things; agent looks again` | Presses **Hand back** | Post-snapshot; resolves the handoff `fixed-it`; drops the agent's held action; the agent re-observes | `fixed-it` → skip [ON MAIN `protocol.md:78-79`]; `operator` source [NEW, F2] |
| 5 | Node continues and turns Verified; its label shows `ASSISTED` | — | The node's assistance label is recomputed from the record; the run's overall label becomes `assisted` | [ON MAIN `src/handoff/protocol.ts:104-109`; R1 refuses assisted rows, `src/handoff/evidence.ts:117`] |

If Maya walks away while holding control, nothing hands back by itself. The handoff deadline
ends the attempt with a host cause, never an agent cause (`docs/handoff/protocol.md:115-128`).

### 3.3 W3: fork and retry (inside W1)

Node `extract umbrella` fails twice: the SKU column is called `Item #` in that file, and the
agent keeps reading the wrong column. Its one retry is used up.

| Step | On screen | User does | Myco does | Label |
|---|---|---|---|---|
| 1 | Node is **Failed**; result screen shows `11/12 Verified, 1 Failed`; the merge node waits | Opens the node (S4, replay) | — | [NEW] canvas; replay of a recorded run [ON MAIN `docs/gate/replay.md`] |
| 2 | Scrubber with checkpoint markers `cp1 ✓  cp2 ✕`; button **Fork from cp1** | Scrubs to cp1, presses **Fork from cp1**, adds a note: `SKU column is "Item #" in this file` | Restores the document to cp1 on a warm desktop (interim) or forks the desktop copy-on-write (target), and runs a child node with the note | Document restore [ON MAIN `src/recovery/tools.ts:7`]; desktop fork [NEW, F7] |
| 3 | A child node `umbrella·f1` hangs off cp1 with a solid `fork@cp1` edge; it turns Verified and gets the 2 px `winner` edge | — | Gate verifies the child; re-plans only what depends on it (the merge) | Re-plan [NEW, §5.6] |
| 4 | Merge re-runs, final verdict Verified; the record shows the fork, the note's hash, and that a human steered it (`human-gated`) | — | — | Record [NEW, extends `myco.handoff.log/1`] |

### 3.4 W4: a developer calls Myco from code

Theo wants his own agent loop to drive a fresh desktop and to get a verdict he can trust.

| Step | What Theo sees or does | Label |
|---|---|---|
| 1 | `pnpm add @myco/sdk` | [NEW]: no package on main |
| 2 | Writes the ~15-line script in §7.1: create a desktop, act, observe, verify, fork | each call labelled in §7.1 |
| 3 | Runs it. Stdout prints `watch: http://127.0.0.1:8740/run/<id>` | deep link pattern [ON MAIN `docs/gate/watch.md:27`] |
| 4 | Opens the link: the same S3/S4 screens as W1, with his run's desktop and decisions | [NEW] live; read-only watch [ON MAIN] |
| 5 | `verify` returns `{ verdict: "verified", reasonCodes: ["ORACLE_PASS", ...] }`; the result screen is the same S5 | gate [ON MAIN]; SDK `verify` [MISSING in runtime MCP, `dev-surface-decision.md:52-53`] |

### 3.5 Trace: every feature to a walkthrough step

| Feature | Steps | Label |
|---|---|---|
| Home with prompt box and capacity line | W1.1-2 | NEW |
| Plan review as an editable node graph with done-conditions | W1.3 | NEW |
| "Using N desktops because …" with override within caps | W1.3 | NEW |
| Warm pool, reuse, idle scale-down | W1.4, W1.5, W1.10 | NEW |
| Run canvas: desktop tiles, plan graph, queue | W1.4-6, W3.3 | NEW |
| Per-step source and confidence badge | W1.5 | NEW |
| Checkpoint verdicts and retry from checkpoint, drawn on the canvas | W1.6 | ON MAIN (logic), NEW (display) |
| Needs-you strip with hold cards (Approve / Reject / I'll do it) | W1.7, W2.1 | ON MAIN (policy, broker), NEW (GUI) |
| Focus view: live frame, agent cursor and judged action, decision rail | W2.2 | NEW |
| Take over and hand back, recorded as a handoff | W2.2-4 | ON MAIN (broker, snapshots), NEW (operator source, input path) |
| Result (Proof) for a multi-node run, labels, evidence | W1.8, W2.5 | ON MAIN (Proof, labels), NEW (multi-node) |
| Export bundle, re-verify, MOCK clip | W1.9 | ON MAIN (verify, clip), NEW (bundle) |
| Fork from a checkpoint, winner edge, partial re-plan | W3.2-4 | NEW |
| Replay of a recorded node | W3.1 | ON MAIN (`docs/gate/replay.md`) |
| CLI equivalent on every control | W1.3, W1.9 | NEW (on controls) |
| `@myco/sdk` and deep link to the GUI | W4 | NEW |

**Cut from v1** because no walkthrough step needs them: the gate-verdict "dispute" annotation
(v1 §5.4, F6); the narrate-before-act hold seam (v1 §4.2, F4); the 100-desktop heat grid as a
separate Fleet screen (v1 S8). The governor never defaults to 100 desktops (§5.7); the canvas's
group zoom (§4.4) covers Priya's 40-task batch. Each can come back with a walkthrough that needs
it.

---

## 4. Screens and interaction spec

### 4.1 Screens

| # | Screen | Steps | gui-spec home |
|---|---|---|---|
| S1 | Home: prompt box, capacity line, recent runs | W1.1-2 | Open screen (`gui-spec.md:206`), changed (§10) |
| S2 | Plan review: editable node graph, desktop count, Run | W1.3 | NEW mode **Plan** |
| S3 | Run canvas: plan graph over desktop tiles, queue, needs-you strip | W1.4-7, W3 | **Now** (`gui-spec.md:239-244`), extended to many desktops |
| S4 | Focus: one desktop at full rate, decision rail, take over, scrubber, fork | W2, W3.1-2 | **Now** for one desktop, Inspector slot = decision rail |
| S5 | Result: verdict, per-node verdicts, output preview, evidence, labels | W1.8, W2.5 | **Proof** (`gui-spec.md:15`) |

### 4.2 Wireframes

S2 Plan review:

```
┌─ myco ─ new run ────────────────────────────────────────────────────────────── [?] ┐
├─ PLAN  Q3 price summary from ~/inbox/q3 (12 files, read-only)                       ┤
│  Using 3 desktops because: 12 independent extracts (~1 min each); this Mac can     │
│  safely run 3; a 4th would cost your apps CPU. 9 extracts will queue.   [1 2 (3)]  │
├────────────────────────────────────────────────────────┬───────────────────────────┤
│ [inventory]──►[extract acme]   ─┐                      │ NODE  extract acme        │
│            ├─►[extract globex] ─┤                      │ instruction (editable)    │
│            ├─► … ×12            ├─►[merge]──►[final]   │ done when                 │
│            └─►[extract wayne]  ─┘                      │  row(acme) == recompute   │
│                                                         │  (acme.xlsx)  calc-collect│
│ edges: depends-on (solid)                               │ desktop: linux-calc       │
│                                                         │ est. 1 min · retry 1      │
├────────────────────────────────────────────────────────┴───────────────────────────┤
│ [Run ⏎]  [Edit goal]  [Cancel]     CLI: myco run --plan plan-7f3a.json --desktops 3 │
└────────────────────────────────────────────────────────────────────────────────────┘
```

S3 Run canvas:

```
┌─ myco ─ Q3 price summary ──────────────────────────────────── 3 desktops · +1:42 ┐
├─ ● Running   7/12 extracts verified · 1 retry · 2 queued                          ┤
│ ⚑ NEEDS YOU  HOLD merge · overwrite q3-summary.xlsx (exists)  [Approve][Reject][I'll do it]
├───────────────────────────────────────────────────────────────────────────────────┤
│ PLAN   [inventory ✓]─►[acme ✓][globex ✕┄►globex·2 ✓][initech ●]…[merge ⏸]─►[final]│
├───────────────────────────────────────────────────────────────────────────────────┤
│ ┌ d1  initech ─────────┐ ┌ d2  wayne ───────────┐ ┌ d3  merge ───────────┐         │
│ │ ▢ live 2 fps          │ │ ▢ live 2 fps          │ │ ▢ paused (hold)       │         │
│ │ setValue C4           │ │ keyPress ctrl+s       │ │ key ctrl+s  HOLD      │         │
│ │ app-api ✓  cp ✓✓·     │ │ a11y ✓  cp ✓·         │ │ app-api ✓             │         │
│ └───────────────────────┘ └───────────────────────┘ └───────────────────────┘         │
│ queue: umbrella, stark                                                              │
└───────────────────────────────────────────────────────────────────────────────────┘
```

S4 Focus (one desktop; v1's co-drive screen, kept):

```
├──────────────────────────────────────────────────┬─────────────────────┤
│ LIVE DESKTOP d1 (16:10, letterboxed)  app-api ✓   │ DECISIONS (rail)    │
│ ┌──────────────────────────────────────────────┐ │ #07 setValue C4     │
│ │   A        B        C                         │ │   policy  allow     │
│ │ 4 EMP-0003 …     ┌4242┐ ◄─ agent cursor       │ │ #08 key ctrl+s      │
│ │                   └────┘   "setValue C4"      │ │   policy  hold ▸    │
│ └──────────────────────────────────────────────┘ │  [Approve] [Reject] │
│ Control: AGENT · you are watching                 │  [I'll do it]       │
│ [Take over ⌘⇧T]  Follow live ⌘L  [Fork from here] │ GATE  cp2 ✕ Failed  │
├──────────────────────────────────────────────────┴─────────────────────┤
│ SCRUBBER ▮▮▮▮▮▮|▸ live   markers: ✓cp1 ✕cp2 ◆hold#08                     │
└─────────────────────────────────────────────────────────────────────────┘
```

S5 Result: gui-spec's Proof layout (Verdict Bar, Comparator, Checks; `gui-spec.md:153-178`)
with three additions: a `NODES` list (one VerdictBadge per plan node), the `HUMAN INTERVENTION`
block (v1 S5: each handoff with outcome, `via`, pre/post hashes), and a `RUN` line (desktops
used and why, total time, per-phase times from §8).

### 4.3 Shared control (from v1 §4, kept)

One owner per desktop at a time. The broker's pause gate is the single source of truth; the UI
never decides ownership.

```mermaid
stateDiagram-v2
  [*] --> AgentDriving
  AgentDriving --> Holding: policy require-approval / agent handoff request
  AgentDriving --> TakeoverPending: human presses Take over
  TakeoverPending --> HumanDriving: in-flight action settled (pause gate shut)
  Holding --> AgentDriving: Approve / Reject
  Holding --> HumanDriving: "I'll do it"
  HumanDriving --> AgentDriving: Hand back (fixed-it, or approve held action)
  Holding --> Ended: handoff timeout (fail closed)
  HumanDriving --> Ended: handoff timeout (fail closed)
  AgentDriving --> Ended: agent stops; gate decides
```

Rules, each traced to W2:
- **Watching is passive** (W1.5). Opening, following, scrubbing and zooming tell the agent
  nothing. The watch page stays GET-only (`src/watch/server.ts:494`).
- **Take over is explicit** (W2.2): a button or `Mod+Shift+T`; it lands on an action boundary
  (`guardAction` waits on the pause gate, `docs/handoff/protocol.md:72-76`).
- **The held action is dropped on hand-back** unless the human approves it (W2.4), matching
  `fixed-it` → skip (`protocol.md:78-79`). The agent gets a code, never human text beyond a
  validated note (`protocol.md:52-54`).
- **Silence fails closed** (W2, last paragraph). A timeout never approves.
- **Human input is operator input**, sent over the operator channel, recorded by kind and count
  only (W2.3).
- **The agent cursor** draws the action the policy judged, from its frozen copy
  (`guardrails.md:157-160`): kind, target, and for typing a length only. Agent prose is not shown
  (`docs/gate/watch.md:80-83`).

Keyboard: `Mod+Shift+T` take over / hand back · `Enter` Approve on the focused card ·
`Backspace` Reject · `Mod+L` follow live · `F6` cycles regions · `⌘⏎` submit a prompt (S1) ·
`⏎` Run (S2). The stream takes the keyboard only while the human has control and it has focus;
gui-spec single-letter keys are ignored then (gui-spec §3).

### 4.4 Inline decisions: two different things, kept apart

| Stream | Values | Shown as | Human can |
|---|---|---|---|
| Policy, per action (`myco.policy.log/1`) | `allow`, `deny`, `require-approval` | Rail row text + Lucide icon (`circle-slash` deny, `pause` hold); never a verdict colour (`gui-spec.md:57`) | On a hold: Approve, Reject, I'll do it |
| Irreversible class | `send`, `delete`, `pay`, `overwrite`, `close-unsaved`, `publish`, `uncertain` | `class:` line on the hold card; `uncertain` reads `cannot tell` | same |
| Agent handoff request | `uncertain`, `needs-approval`, `blocked` + note | `agent asks: <reason>` | same |
| Checkpoint and node verdicts, final gate verdict | `verified`, `refuted`, `uncertain` + reason codes | VerdictBadge: Verified / Failed / Unknown (`gui-spec.md:59-68`) | **No override, ever.** Retry, fork or take over only change what runs next |

Canvas zoom levels (W1.4-5, Priya's variant): **group** (more than ~12 nodes in view: one glyph
cell per node, no streams), **tiles** (up to ~12: thumbnails at 1-2 fps, only for on-screen
tiles), **focus** (S4: one full-rate stream), **pixel** (one paused frame with the target box and
the element it resolved to). Layout is lineage, left to right, computed, not dragged
(`docs/product/vision.md:53`). Follow mode breaks on any manual pan or zoom (tldraw mechanics,
§9).

### 4.5 Human acts as a record (v1 §5, kept)

A human decision is recorded beside the run's evidence, never as an input to the gate or the
grader.

| Human act | Record | Status |
|---|---|---|
| Approve / reject / fix a hold or an agent request | `myco.handoff.log/1` entry with `resolvedBy: "operator:watch-view"` | ON MAIN (`docs/handoff/protocol.md:132-151`, `src/handoff/broker.ts:753`) |
| Document change while the human held the desktop | pre/post SHA-256 snapshots | ON MAIN (`src/handoff/snapshot.ts`) |
| Take over | handoff with `source: "operator"` | NEW (F2; today `HandoffSource = "agent" \| "policy"`, `protocol.ts:34`) |
| Human input during take over | counts per kind, first/last time; never keys, text or coordinates | NEW (F2) |
| Plan edits and fork notes (W1.3, W3.2) | the approved plan file and each note's sha256 and length in the run record | NEW (F12) |
| Assistance label | recomputed: any `fixed-it` → `assisted`; other handoffs → `human-gated` | ON MAIN (`protocol.ts:104-109`) |

Integrity rules held, one by one:
- **Harness faults are never agent outcomes.** A stream drop, UI crash, operator silence, a
  governor refusal or a desktop that will not boot ends or queues the node with a host cause
  (`resolvedBy: "host:timeout" | "host:harness"`, `protocol.md:121-128`), never an agent failure.
- **Simulated, MOCK, smoke and plumbing rows are never evidence.** The first-run demo, every UI
  test and the measurements in §8.2 are mock or simulated; every mock frame carries
  `MOCK · NOT EVIDENCE` and only a verified real-run record lifts it (`docs/gate/watch.md:186-188`).
  No control, plan edit or override can mark a run real.
- **Agent-facing replies are codes only, and fail closed** (`docs/handoff/security.md:53-61`).
- **Gate and grader untouched.** No new gate input; the gate keeps `taskId`, `runId`, `claim`
  (`docs/gate/api.md:10-19`) and stays bound to one trial; nothing here reads into
  `src/benchmark/grade`. Per-node gates are separate gate instances, each bound to its own node's
  trial (§5.4).
- **R1 evidence rules unchanged.** Helped and planner-run rows are not R1 rows.

### 4.6 CLI parity (W1.3, W1.9)

| GUI action | CLI today | CLI proposed |
|---|---|---|
| Open the UI | — | `myco` (TTY) or `myco ui` |
| Submit a goal / run an approved plan | — | `myco run "<goal>" [--dir <path>] [--desktops N]` / `myco run --plan <file>` |
| Watch a run | `myco watch --run <id> ...` | unchanged |
| Approve / reject / fix a hold | `pnpm myco-handoff resolve ho-N approve\|reject\|fixed-it` (`protocol.md:95-96`) | `myco handoff resolve ...` |
| Take over / hand back | — | `myco takeover <run> <desktop>` / `myco handback ...` |
| Fork from a checkpoint | — | `myco fork <run> <node> --from cpN [--note ...]` |
| Re-verify a run | `myco verify <run> ...` | unchanged |
| Export a MOCK clip | `myco clip export ...` | unchanged |

---

## 5. Task breakdown (planner)

### 5.1 Audit: what main does today

| Area | Files on main | What it does | Does it decompose a goal? |
|---|---|---|---|
| `src/orchestrate/` (Track V) | `orchestrator.ts` (1,079 lines), `limits.ts`, `isolation.ts`, `orch-taskset.ts`, `v-bar.ts`, `v-prereg.ts` | A **planner agent** holds a frozen `PlannerHandle` and submits sub-tasks: `{ taskId, note? }` for a worker or `{ kind: "planner", goal }` for a sub-planner (`orchestrator.ts:179-188`). The host admits each spawn against every limit, synchronously, fail closed (`:593-623`): depth, spawns per planner, total spawns, tokens, estimated cost, wall time, concurrent desktops. A worker runs through `runGatedTrial` and is `done` only when the gate verified its persisted state (`:17-21`). Limits are mandatory, strictly parsed, frozen (`limits.ts:20-46,66-86`). The ruled ceilings (maxDepth 4, maxConcurrentDesktops 8, maxSpawnsPerPlanner 16, maxTotalSpawns 24) are in **PR #1061, open, not merged**; main holds no ceiling values, only the fields | **Partly.** The decomposition is done by the planner *model*, and it can only choose from tasks already in the operator's registry (`orchestrator.ts:187`, `UNKNOWN_TASK` code). There is no host-side DAG, no dependency edges, no done-condition generation, no merge, and no plan the human sees before it runs |
| `src/parallel/` (Track L) | `pool.ts`, `caps.ts`, `backend.ts`, `linux-backend.ts`, `throughput.ts`, `agents.ts`, `runid.ts`, `cli.ts` | Runs N isolated, disposable desktops at once, each its own gated trial, with contamination checks (`pool.ts:1-30`). Caps are validated before start and refuse oversubscription: `maxConcurrent × memoryMbPerTrial ≤ memoryBudgetMb ≤ host memory` and `maxConcurrent × cpusPerTrial ≤ cpuBudget ≤ host CPUs` (`caps.ts:12-15`); memory budget defaults to 75% of *total* host memory (`caps.ts:77`), CPU budget to `availableParallelism()` (`caps.ts:42`); hard ceiling 64 (`caps.ts:20`) | **No.** It runs a given list of trials. N is set by the operator, not derived from the work |
| `src/schedule/` (Track S) | `scheduler.ts`, `executor.ts`, `cron.ts`, `inbox.ts`, `webhook.ts`, `manual.ts`, `service.ts`, `state.ts`, `conformance/` | A trigger names a schedule; the schedule fixes the task; admission order is the contract (pause, idempotency, runs/day, concurrency, durable claim, policy, kill) and every run goes through `runGatedTrial` (`scheduler.ts:1-30`, `executor.ts:1-13`). `conformance/trg-v1.ts` is a pure-data corpus of expected outcomes (`trg-v1.ts:1-20`) | **No.** One trigger, one fixed task |

Summary: main has the **safe execution half** of a planner (admission, limits, gated workers,
isolation, concurrency caps) and **no planning half** (goal → DAG → done-conditions → sizing →
merge → re-plan → human review).

### 5.2 The plan object [NEW]

A plan is a file the host writes and the human approves (`myco.plan/1`, proposal):

```
node: { id, kind: "work" | "merge" | "check",
        instruction,                 // what the worker agent is told
        inputs: [file refs],         // read grants, host-resolved
        deps: [node ids],            // DAG edges
        done: { family, spec },      // the done-condition, compiled to an oracle spec
        desktop: profile,            // linux-calc | linux-browser | windows-office ...
        estimate: { minutes, confidence },
        retry: 0..1 }
```

### 5.3 How a goal is broken down [NEW]

1. **Inventory first.** A cheap host-side read of the inputs (file list, sheet names, sizes)
   before any desktop starts. The planner sees facts, not guesses.
2. **Decompose** into the smallest units that are independent in their inputs and outputs (one
   file, one product, one record range). Two units that write the same output are not
   independent; they get an edge or a merge.
3. **Build the DAG**: parallel where inputs and outputs are disjoint; sequential where one
   node's output is another's input; a `merge` node wherever several outputs combine; a final
   `check` node.
4. **Attach a done-condition to every node** (§5.4). A node that cannot get a machine-checkable
   one is marked `unverifiable` in the plan, and its result can only ever be **Unknown**.
5. **Size it** with the governor (§5.7).
6. **Show it** (S2) and wait for Run. The planner never starts work the human has not approved.
   (Devin's default auto-proceeds after 30 s; Myco does not, §5.8.)

### 5.4 The verified done-condition per node: what Myco does differently

Every node's "done" is decided by a gate reading persisted state, never by the node's agent
saying so. That is the difference from every system in §5.8.

- **Where done-conditions come from.** The planner proposes them in the plan file; the host
  **compiles** each into an oracle spec of a known family; the human **approves** the plan; then
  the host **registers** each node as a task in a per-run registry and seals it. The worker agent
  only ever sees its instruction and its own gate tool. It cannot send expected values, paths or
  a verdict (`docs/gate/api.md:12-19`, `ORACLE_INPUT_REJECTED`). This keeps the gate contract and
  independence exactly as they are: the done-condition is operator config that the human
  approved, not agent input.
- **Families.** Main has five (`src/gate/families.ts:453-457`). W1 needs one more:
  `calc-collect` (recompute each output row from its input file and compare). Others follow per
  use case (`browser-capture` for the research variant). Each new family is Tier 2 and
  pre-registered before any run data (CLAUDE.md §6) [NEW, F13].
- **One gate per node.** Each node is its own trial with its own bound gate, as Track V does
  today for workers (`orchestrator.ts:12-13`). The final `check` node's gate reads the merged
  output.
- **Never fail-open.** If a family cannot read what it needs, the verdict is `uncertain` with a
  code, and the node shows Unknown.

### 5.5 Desktop allocation [NEW]

Nodes are assigned to desktops from the ready frontier of the DAG (nodes whose deps are
Verified), longest estimate first. A desktop that finishes a node takes the next ready node of
the same profile after a **document reset** (track K restore, `src/recovery/tools.ts:8`) instead
of a desktop reset, when the next node is part of the same user goal. Rows from reused desktops
are product results, not evidence trials: an evidence trial still gets a fresh desktop per the
cold-reset rule (§8.5).

### 5.6 Merge, dedupe, re-plan [NEW]

- **Merge** is a node like any other, with its own done-condition (the merged file equals the
  union of verified node outputs, recomputed host-side). Only Verified node outputs enter a merge.
- **Dedupe** happens in the merge oracle by a declared key (supplier id, product id). Duplicate
  keys with different values fail the merge with a code; they are never silently resolved.
- **Re-plan on failure.** A refuted node first gets its retry from the last verified checkpoint
  (ON MAIN for multi-step). If it still fails, the planner may propose a replacement subgraph
  (split the node, change the instruction), shown as a dashed branch the human approves, or the
  human forks it (W3). Only nodes downstream of a changed node re-run. Max re-plans per run is an
  operator limit (extends `limits.ts`).

### 5.7 Resource governor [NEW, inside the planner]

The governor answers one question: **how many desktops should this run use right now?** The
default answer is small. 100 is never a default.

**Inputs, read live** (not from config):
- free RAM (not total: `caps.ts:77` uses `totalmem()`; the governor uses available memory),
  CPU count and the 1-minute load average from the user's own processes, free disk on the run
  root;
- the desktop profile's measured cost: Linux Calc desktop 87 MiB idle RAM
  (`docs/benchmark/upstream/host-requirements.md:60`; working-set RAM with an agent is unknown);
  Windows trial VM 4-6 GiB pinned and **one at a time under the VM lock**
  (`host-requirements.md:142`);
- the plan: width of the ready frontier, per-node estimates;
- operator ceilings: `HARD_MAX_CONCURRENT` 64 (`caps.ts:20`), Track V `maxConcurrentDesktops`
  (field at `limits.ts:41`; ruled value 8 pending #1061), the model-concurrency budget.

**Rule** (a proposal):

```
cap  = min( ceilings,
            floor((freeRAM − headroomRAM) / ramPerDesktop),
            floor((cpus − userLoad − headroomCPU) / cpuPerDesktop),
            floor((freeDisk − diskFloor) / diskPerDesktop),
            profileMax )                       // windows: 1
want = smallest N where adding one more desktop saves less time than it costs
       (boot or warm handoff + merge overhead + model-concurrency limit),
       never above the ready frontier's width
N    = min(want, cap, userOverride ≤ cap)
```

**Behaviour:**
- **Admission and queueing, never overcommit.** Nodes beyond N wait in a visible queue. If live
  capacity drops (the user opens a heavy app), no new desktop starts until it recovers; running
  nodes are not killed. Main already refuses oversubscription at pool start (`caps.ts:12-15`);
  measured here: `pool refused: maxConcurrent × cpusPerTrial = 8 exceeds cpuBudget 4` on a
  4-vCPU box (§8.2). The governor turns that refusal into a queue.
- **Warm reuse first.** A ready desktop of the right profile is used before booting one.
- **Scale down when idle.** A desktop with no ready node is kept warm for a short grace period
  (proposal 120 s), then destroyed.
- **The user's machine comes first.** Proposal defaults: keep at least 25% of CPU and 4 GiB RAM
  free, and a 20 GB disk floor. On a laptop (battery present) the default cap is 2. The owner's
  laptop today runs a load of about 5 from the user's own apps and has roughly 30-55 GB free
  (#1073 comment 7305651477): on it the governor would pick 1-2 Linux desktops and never the
  Windows VM alongside them.
- **Cloud or remote burst only when configured**: an operator-set remote host; never by default,
  never a paid service without an explicit operator setting (CLAUDE.md §7).
- **Tell the user why.** The plan header and the run bar say `Using N desktops because: <reason>`.
  Reasons are a closed set: `frontier width`, `cpu headroom`, `ram headroom`, `disk floor`,
  `operator ceiling`, `vm lock (windows: 1)`, `laptop cap`, `user override`. The stepper lets the
  user lower N, or raise it up to the cap; above the cap it is disabled with the binding reason.

### 5.8 Prior art, and how Myco differs

Checked 2026-12-01 by web search only (no browser, per Tiffany's rule). Search summaries are not
the primary text: every row below is **UNVERIFIED** at quote level unless marked, and quotes are
from the search result text for the named page.

| System | How it breaks work down | Human in the loop on the plan | "Done" decided by | Source |
|---|---|---|---|---|
| **Magentic-One** (Microsoft) | An Orchestrator keeps a **Task Ledger** (facts, guesses, plan) in an outer loop and a **Progress Ledger** in an inner loop; it re-plans when progress stalls ("Stall count > 2") | Not described | The Orchestrator's own self-reflection on the progress ledger | arXiv 2411.04468 (v1 HTML); Microsoft Research article. UNVERIFIED (search summary) |
| **LangGraph plan-and-execute** | A planner node, an executor node and a replanner node in a `StateGraph`; the replanner returns either a final response or an updated plan | Optional interrupts (framework feature) | The replanner model | LangGraph.js tutorial, LangChain blog "planning agents". UNVERIFIED (search summary) |
| **OpenAI deep research** | Multi-step browsing research; in ChatGPT, "creates a proposed research plan" that "you can review and modify ... before the research begins"; the API "will not ask for additional context" | ChatGPT: yes, plan review and mid-run interrupt; API: no | The model | developers.openai.com deep-research guide; help.openai.com article 10500283. UNVERIFIED (search summary) |
| **Manus Wide Research** | A main agent "breaks it into independent sub-tasks"; each sub-agent has its own context; sub-agents never talk to each other; up to 100 parallel sub-agents at launch; triggered automatically | No (automatic) | The main agent collects results | manus.im/docs/features/wide-research; VentureBeat launch article. UNVERIFIED (search summary) |
| **Devin Interactive Planning** | Devin drafts a detailed plan with code citations | Yes, but "by default, Devin will wait thirty seconds for feedback ... before automatically proceeding" | The agent (and later CI / review) | docs.devin.ai/work-with-devin/interactive-planning. UNVERIFIED (search summary) |
| **AutoGen / Magentic-One orchestrator** | as Magentic-One above (it ships in AutoGen) | — | — | same |
| **Agent S2** (Simular) | Manager and Worker planning modules with specialist grounding experts; "Proactive Hierarchical Planning" | No | The agent | arXiv 2504.00906 (v1). UNVERIFIED (search summary) |
| **UFO2** (Microsoft) | A HostAgent decomposes and coordinates application-specialised AppAgents on Windows | No | The agent | arXiv 2504.14603. UNVERIFIED (search summary) |
| **Multi-Agent Computer Use** (Koh, Salakhutdinov, Fried) | A manager builds a DAG of subtasks "executed in parallel by computer use subagents" on the ready frontier and "continuously revises the DAG"; reports +4.7% on OSWorld | No | The manager | arXiv 2606.01533. UNVERIFIED (search summary; version not checked) |
| **ParaGUI / ParaGUIBench** | A planner decomposes a long-horizon GUI task into parallelizable subtasks dispatched to "multiple GUI workers running concurrently on separate desktop instances" | No | The planner | arXiv 2607.22689. UNVERIFIED (search summary) |
| **Agentic Lybic** | A manager decomposes queries by DAG planning, with quality control and re-planning | No | A quality-control agent | arXiv 2509.11067. UNVERIFIED (search summary) |

What Myco does differently, in three lines:
1. **A verified done-condition per node.** Every system above lets a model decide that a sub-task
   is done. Myco's gate decides from persisted bytes, per node, and the merge only takes Verified
   outputs.
2. **The plan is approved by a human before anything runs**, as an editable graph, with no
   auto-proceed timer.
3. **Right-sized, not maximal.** Manus advertises up to 100 sub-agents; ParaGUI and MACU
   parallelise across desktops. Myco sizes from live host capacity and the DAG's real width and
   explains the number (§5.7, §8.4).

---

## 6. How Myco sees the screen

Two consumers, one rule. **Agents and the live view** use the best available source to perceive
the desktop. **The completion gate** reads only persisted state (`docs/gate/api.md:3-5`). No
perception source can make the gate say Verified; a weaker source can only make Myco say less.

### 6.1 Sources: what main reads today vs planned

| Source | What it gives | On main today | Planned |
|---|---|---|---|
| **App automation API** | Exact model: cells, formulas, sheets, document status | LibreOffice Calc over Python-UNO, read-only, bound to one trial's document: `state_list_sheets`, `state_document_status`, `state_read_range`, `state_ui_tree` [ON MAIN `src/state/api.ts:92-99`, `src/state/linux/uno.ts:1-12`, `src/state/backend.ts:1-12`]. Served to the agent only in the `structured-state` arm, never as R1 evidence [ON MAIN `src/state/arms.ts:1-22`]. Windows Calc: UIA tree in the harness [ON MAIN `src/win/calc-adapter.ts:197`] | Writer UNO backend and `state_text` [OPEN PR #994, not merged]; Windows UNO backend [NEW]; Office COM [NEW]; macOS AppleScript dictionary [NEW, #904]. AppleScript on main is only the handoff notifier (`src/handoff/notifier.ts`), not sensing |
| **Browser DOM / CDP** | DOM, browser accessibility tree, network | None in the product. CDP appears only in test tooling (`scripts/verify-direction-a-viewer.ts`) | [NEW] (perception design row "Browsers", OPEN PR #915) |
| **Accessibility tree** | Roles, names, values, bounds, actions | AT-SPI tree with positional refs, capped at 2,000 nodes and depth 24 [ON MAIN `runtime/crates/myco-rt-agent/src/observe.rs:1-18,69`], served by `observe` [ON MAIN `myco-rt-mcp/src/main.rs:276`]; UNO `XAccessible` via `state_ui_tree` | macOS AX [NEW] |
| **Files on disk** | What is saved, read-only | The gate's own read of persisted state (`docs/gate/api.md:12-16`); `read_file` for the agent when granted [ON MAIN `main.rs:299`] | A perception-side parser sharing no code with the gate or grader [OPEN PR #915] |
| **Processes and windows** | Windows, dialogs, focus, crashes | Process and window info in `observe` [ON MAIN `observe.rs:1`]; `launch_process` / `kill_process` [ON MAIN `main.rs:316-333`] | OS event feed (inotify, window events) [OPEN PR #915] |
| **Pixels** | The screenshot | `observe_screenshot`: state version and a screenshot **path** only [ON MAIN `main.rs:281`, #910 is still open for the arm-parity follow-ups] | Return the image as MCP image content [OPEN PR #992, not merged] |
| **OCR / vision on regions** | Text and boxes from pixels | Only the clip exporter's OCR backstop, for MOCK clips (`src/watch/clip/cli.ts:39-44`) | [NEW] for perception |
| **Pixel diff** | What changed between frames | None | [NEW] |

PR states checked on 2026-12-01: #915 (perception design, pb-v1 arms), #994 (Writer UNO,
`state_text`) and #992 (`observe_screenshot` as an image) are all **open, not merged**. #910 is
an open issue; the tree-free `observe_screenshot` tool itself is on main and pinned by the tool
list test (`main.rs:838-841`).

### 6.2 The fallback ladder, and what happens to confidence

The ranking is #915's chain (`docs/product/perception-beyond-pixels.md:33-49` at `30119e92`),
extended at the bottom:

| Rung | Source | When Myco drops below it | Per-step confidence shown | Effect on decisions |
|---|---|---|---|---|
| 1 | App API | app has none, it is locked, or not public | `exact` | Live step checks may pass a step |
| 2 | Accessibility tree | Electron or custom-drawn UI with no nodes (Tk registers none, `act.rs:30`), canvas apps, games | `structural` | Live step checks may pass a step |
| 3 | Files and processes | nothing saved yet, or the state is only on screen | `saved-only` | Tells saved vs unsaved; flags dialogs and crashes |
| 4 | OCR / vision on regions | text not readable, remote desktop at low resolution | `inferred` | May **flag** a wrong step (trigger a retry or a hold); may never pass a node |
| 5 | Pixel diff | — | `changed / unchanged` | Detects "nothing happened" and "something unexpected changed"; nothing more |

The gate's rule does not move with the ladder. A node is **Verified** only when its family's
oracle read the persisted result it needs. If the task's result exists only on screen (a canvas
app with nothing saved, a remote desktop session), the gate returns **uncertain** and the node
reads **Unknown**. Missing, locked or stale sources fall back with a recorded
`{field, from, to, reason}` code (#915 `:64-75`); a reader crash is a harness fault, never an
agent outcome. Nothing in the ladder can fail open.

### 6.3 Breaking a screen down fast

| Source | Per-read cost | Status |
|---|---|---|
| `state_*` over UNO (one call spawns the reader once, `uno.ts:1-12`) | unknown; dominated by a Python process spawn per call (estimate: tens to hundreds of ms) | **unknown**, measure in F8 |
| AT-SPI full tree (≤ 2,000 nodes) | unknown | **unknown** |
| Screenshot capture and PNG write | unknown | **unknown** |
| OCR on a region | unknown here | **unknown** |
| Pixel diff of two frames | unknown here | **unknown** |
| Watch server serving state to the UI | 0.41-0.84 ms per `/api/state` | **measured** (v1 §8.2, loopback, mock) |

Techniques [all NEW]:
- **Diff-only observation.** Keep the last reading per source; after an action, re-read only the
  source and region the action could touch (the cell range, the focused window, the dirty screen
  rectangles), plus a cheap pixel diff to catch anything unexpected elsewhere.
- **Event-driven invalidation.** An OS or app event feed (#915 `os-events`) marks what is stale,
  so unchanged regions are never re-read.
- **Persistent readers.** Keep one UNO reader process per trial instead of one spawn per call.
- **Which source wins when they disagree:** the higher rung wins for that field, and the
  disagreement is recorded. A disagreement between the app API and what is saved is information
  (unsaved changes), not an error. A disagreement between the app API and pixels on a value the
  agent is about to rely on holds the step and re-reads once.

### 6.4 Wrong-step detection (W1.6)

Today: Calc multi-step checkpoints decide each step from persisted bytes after the agent stops
(`docs/gate/api.md:833-866`). Next [NEW]: a live step check after each action, from the highest
available rung, that can flag a step as wrong *during* the run and trigger the retry early. A
live check can trigger a retry or a hold; it can never mark a node done.

### 6.5 What the user sees

A badge on every step row and on each tile: `app-api ✓` (`exact`), `a11y ✓` (`structural`),
`file ✓` (`saved-only`), `ocr ~` (`inferred`), `pixels ~` (`changed`). Text tokens and icons only,
never verdict colours (`gui-spec.md:57`). Hover shows the fallbacks for that step
(`state_read_range → a11y: SOURCE_MISSING`). A node whose done-condition could not be checked
shows Unknown with `could not look` (gui-spec §4 rule 6).

---

## 7. Developer API

### 7.1 The intended `@myco/sdk` usage (~15 lines)

```ts
import { Myco } from "@myco/sdk";                                  // [MISSING] package
const myco = await Myco.connect();                                  // [MISSING] SDK; spawns myco-rt-mcp over stdio [ON MAIN server]
const d = await myco.desktop.create({ readRoot: "/home/myco/work" });// [ON MAIN] tool `create` (main.rs:265)
await d.act({ kind: "launch", app: "localc", args: ["prices.xlsx"] });// [ON MAIN] tool `act` (main.rs:286)
const s = await d.observe();                                        // [ON MAIN] tool `observe` (main.rs:276)
const cell = s.tree.find({ role: "table cell", name: "C4" });
await d.act({ kind: "click", ref: cell.ref });                       // [ON MAIN] tool `act`
await d.act({ kind: "typeText", ref: cell.ref, text: "4242\n" });   // [ON MAIN] tool `act`
await d.act({ kind: "keyPress", keys: "ctrl+s" });                  // [ON MAIN] tool `act`
const v = await d.verify({ taskId: "calc-ms-demo", claim: "saved" });// [MISSING] in myco-rt-mcp; gate exists as myco-gate MCP [ON MAIN]
if (v.verdict !== "verified") {
  const b = await d.fork({ from: "cp1" });                          // [MISSING] no fork anywhere in the runtime
  await b.act({ kind: "keyPress", keys: "ctrl+z" });
}
const ev = await d.evidence();                                      // [ON MAIN] tool `evidence` (main.rs:294)
await d.destroy();                                                  // [ON MAIN] tool `destroy` (main.rs:346)
```

The example uses only the action kinds the `act` tool lists (launch, click, typeText,
typeTextGlobal, clickAt, keyPress; `main.rs:286-291`). The tool's schema types `action` as a
plain object (`main.rs:288-290`), so the SDK's typed shapes must be pinned to the agent's
parser before it ships. The wireframes' `setValue` is the policed Calc actuator's action kind
(`src/policy/actuators.ts`), not a runtime `act` kind.

### 7.2 Today vs missing

| SDK call | Backing on main | Status |
|---|---|---|
| `connect` | `myco-rt-mcp` stdio server (`main.rs:239-244`) | server ON MAIN; SDK **MISSING** |
| `desktop.create`, `observe`, `observeScreenshot`, `act`, `evidence`, `readFile`, `writeFile`, `launchProcess`, `killProcess`, `relaunchProcess`, `reset`, `destroy` | the twelve tools at `main.rs:265-346`, pinned by `tools_list_exposes_exactly_the_six_ops` (`:830-850`) | ON MAIN as MCP tools |
| `verify` | `myco-gate` MCP server (`src/gate/mcp-server.ts`), bound to one trial; not in `myco-rt-mcp` | **MISSING** from the runtime surface (`dev-surface-decision.md:52-53`) |
| `fork` | none (`DesktopBackend` has create/run/capture/destroy only, `src/desktops/backend.ts:104-114`) | **MISSING** |
| `replay` | offline replay of recorded runs (`docs/gate/replay.md`), not a runtime op | **MISSING** as an op |
| `run(goal)` (the W1 flow from code) | none | **MISSING** (needs §5) |

Note: dev-surface-decision lists "six ops" (`dev-surface-decision.md:22-23`); main now serves
twelve. That line is stale; §10 records it.

### 7.3 The minimal SDK (proposal: P1, with a P0 stub)

- **P0 stub:** `@myco/sdk` with `connect`, `desktop.create/observe/act/evidence/destroy` as
  typed pass-throughs to `myco-rt-mcp`, plus `verify` that starts the one-trial `myco-gate`
  beside it. Enough for W4 steps 1-5 without fork.
- **P1:** `fork` (after F7), `run(goal)` (after the planner), progress via MCP progress
  notifications, never MCP's experimental tasks (`dev-surface-decision.md:36-39`); screenshots
  as files referenced by path and sha256, never inline (`:40-41`).

---

## 8. Speed budget

### 8.1 Today, per phase

"Prompt" does not exist on main, so the nearest real path stands in for each phase.

| Phase | Windows R1 path (one VM) | Linux fleet path | Mock path (this sandbox) | Status |
|---|---|---|---|---|
| Prompt → plan | no planner | no planner | — | **unknown** (does not exist) |
| Plan → first desktop ready | default reset **~21 s warm / ~165 s from a fresh UTM start** (`docs/research/findings/m2-05-fast-vm-reset.md:11-17`, also quoted at `docs/product/dev-surface-decision.md:28-29`); the R1 pilot measured **158 s median** (140-161) because the boot-class guard now refuses fast boots (Q1, PR #949 at `b4ab57b1`, `q1-boot-time-floor.md:64-72,130`) | fresh container to Calc painted **1.09 s median, 1.21 s max** (`host-requirements.md:61-62`; Q1 `:144`) | — | measured (committed records) |
| Agent ready (deploy + open + seed) | **~92 s** (85-97) (Q1 `:69`) | inside the 1.09 s for Calc; agent deploy unknown | — | measured / unknown |
| First action: observe | unknown | unknown | — | **unknown** |
| Model call per step | episode **69.0 s median** (C1 screenshot arm, 29 rows; Q1 `:81`); per step unknown | — | none (scripted) | measured per episode; per step unknown |
| Act | unknown | unknown | — | **unknown** |
| Verify (gate) | post phase (capture, gate, ledger) **~1.4 s** (Q1 `:71`) | — | back-to-back gate decisions **8-10 ms** apart (§8.2) | measured |
| Retry / reset between attempts | one more VM reset (above) | a fresh container | document checkpoint restore inside a mock episode | mixed |
| **Trial total** | **255 s median** (234-265) (Q1 `:66`) | unknown with an agent | 8 gated mock decisions + 6 episodes in **1.55-1.63 s** warm, of which **~0.5-0.6 s** is process start | measured |

**Dominant costs, in order:** (1) the Windows cold boot, 131-149 s of every reset (Q1 `:68`);
(2) agent redeploy and seeding, ~92 s, because the base image holds no agent (Q1 `:108-110`);
(3) model time, 69 s per episode median; (4) everything else (observe, act, gate, UI) is
seconds or less, and most of it is unmeasured per step.

### 8.2 Measured in this sandbox (for this spec)

4-vCPU Intel Xeon 2.10 GHz container, 16 GiB, Node v22.23.5, main at `526ad284`, no VM, no
model, no network beyond loopback. All rows are mock or simulated: **never evidence**.

| What | Samples |
|---|---|
| `pnpm myco-gate demo --transport mock --family calc-multi-step` (8 gate decisions, 6 episodes) | 2,669 (cold), 1,629, 1,549 ms |
| `pnpm myco-gate --help` (process + tsx start) | 614, 516, 599 ms |
| Gate decision timestamps inside that demo (`checkedAt`) | back-to-back calls 8-10 ms apart; scenario to scenario 147-218 ms |
| `pnpm myco-parallel --agent calc --display xvfb --allow-weak-isolation`, 8 trials per level (real headless Calc + own Xvfb per desktop, scripted agent, `linux-plain`, simulated) | N=1: 5.6, 6.3, 5.6 s · N=2: 3.1, 2.8, 3.0 s · N=4: 1.7, 1.8, 1.7 s. Speedup at N=4: 3.31x, 3.42x, 3.32x. Every trial got its expected verdict; 0 contaminated |
| Same with `--n 1,2,4,8` | refused before start: `pool refused: maxConcurrent × cpusPerTrial = 8 exceeds cpuBudget 4` |
| v1 measurements kept: `myco watch --demo` launch → URL 499-555 ms, → `PASS` 1,626-1,636 ms; `/api/state` 0.41-0.84 ms; SSE first byte 0.65-1.42 ms | (v1 §8.2, main `36e517e2`) |

Reading: one Linux desktop with Calc, a scripted edit and a gated verdict costs about **0.7 s
per trial** here (5.6 s / 8). Myco's own machinery is not the bottleneck; boot (Windows), deploy
and the model are.

### 8.3 100x targets per phase, and how

| Phase | Today | 100x target | Techniques | Research tie |
|---|---|---|---|---|
| Prompt → plan on screen | none | ≤ 3 s (one model call; not 100x of anything) | inventory read host-side first; one planner call; template plans for repeated goals | — |
| Plan → first desktop ready | 21 s default / 158 s pilot (Windows); 1.09 s (Linux cold) | **≤ 0.2 s** (100x of ~21 s); Linux warm handoff ≤ 50 ms | warm pool (a ready desktop handed over, not booted); memory-snapshot or copy-on-write fork per node; agent baked into the image (removes ~92 s) | Q1 #949 (where time goes), Q2 #916 W1/L1-L3 (`q2-techniques.md:84-109`): Linux L1 already ~1 s, L3 microVM snapshot "start almost instantly" [V]; Windows has **no** ~1 s path without a memory snapshot (`q2-techniques.md:60-73`) |
| Observe | unknown | ≤ 20 ms per step | structured reads instead of screenshots; diff-only, event-invalidated reads; persistent readers (§6.3) | #909 / PR #915 |
| Model call | 69 s per episode | **fewer calls**, not faster calls: ÷10 steps per node via structured state and batched actions; parallel nodes; speculative next action prepared while the current one is checked | batched/parallel model calls; prompt caching; a smaller model for routine steps | — |
| Act | unknown | ≤ 20 ms | structural actions over AT-SPI/UNO, no pointer (`act.rs:153-158`) | — |
| Verify | ~1.4 s post phase; gate 8-10 ms (mock) | ≤ 15 ms per node | gate already fast; read only the node's file | — |
| Retry from checkpoint | a VM reset | ≤ 0.2 s | document restore (track K) today; desktop CoW fork later | Q3 #947 (what breaks on restore), Q4 #951 (fidelity) |

What 100x means honestly: infrastructure phases (boot, reset, observe, act, verify) can each get
100x or more. The model phase cannot get 100x faster per call; the end-to-end task gets its big
cut from **fewer steps per node** and **parallel nodes**. On the Windows path, the R1 trial
(255 s) is ~97% boot and deploy (Q1 `:66-69`); removing those is the 10x-30x that exists today
without touching the model.

Integrity limit on speed: rows from restored or reused desktops are **not evidence** until Q4's
fidelity test passes and the lead rules (`q4-fidelity-test.md:3-5` at `1b32fd80`). Product runs
(W1) may use them; evidence trials keep the cold-reset rule. Q3 lists what breaks on a memory
restore (clock, shared entropy, frozen connections; `q3-restore-failure-cases.md:26-40` at
`140f9a35`); the speed track must handle each before a restored desktop is used even for product
runs.

### 8.4 Right-sizing plus warm reuse vs naive fan-out

Worked on W1 (12 extract nodes + merge). Arithmetic on the measured numbers above; per-node
agent time **T = 60 s** is an estimate (the C1 episode median is 69 s, Q1 `:81`).

**Windows path (one VM fits, VM lock):**

| Strategy | Desktops booted | Wall time (estimate) |
|---|---|---|
| Naive: a fresh VM per node | 12 (serialised by the VM lock) | 12 × (158 reset + 92 deploy + 60 + 1.4) ≈ **3,735 s ≈ 62 min** |
| Right-sized: 1 VM, document reset between nodes | 1 | 158 + 92 + 12 × (60 + 1.4 + ~3 s restore, estimate) ≈ **1,023 s ≈ 17 min** |

3.7x faster and 11 fewer boots, with no performance trade-off, because the naive plan cannot run
in parallel on this host anyway.

**Linux path, a 4-vCPU host like this sandbox:**

| Strategy | Desktops | Wall time (estimate) | Host cost |
|---|---|---|---|
| Naive: 12 at once | 12 | refused by today's caps on this host (§8.2). Forced, 12 agents share 4 vCPUs: no better than ~4-way parallel (measured ceiling 3.3-3.4x at N=4), so ≈ 3 × 61 s plus contention ≈ **≥ 185 s** | 12 × boot RAM (≥ 1 GiB idle, working set unknown); CPU pegged; the user's apps starve |
| Right-sized: N = 4 (cap), warm reuse | 4 | 4 cold starts (fleet ladder: 4 ready in 0.99 s, `host-requirements.md:67`) + 3 rounds × (60 + ~0.2 s reset) ≈ **182 s** | one third of the RAM; headroom kept |
| Right-sized on a laptop with load 5: N = 2 | 2 | 1 s + 6 × 60.2 ≈ **362 s** | user's apps keep their CPU |

Right-sizing ties or beats naive fan-out on latency whenever the naive N exceeds what the host or
the model budget can actually run in parallel, and always wins on resources: it boots fewer
desktops, holds less RAM and keeps the user's machine responsive. When the host *can* run 12
(Priya's 16-core box, cap 8 pending #1061), the governor picks the larger N, and the queue shows
why it stops there.

### 8.5 How this will be measured (no live model)

- Per-phase fields already exist for real rows (`src/pilot/phase-timing.ts:5-16,24-45`; Q1
  `:48-55`); no committed real row carries them yet.
- F8: a latency harness on the Linux fleet and, under the VM lock, the VM owner's run: boot,
  warm handoff, observe per source, act, gate, stream fps, input round trip, fork. Scripted
  actions, no model. Numbers are reported, not gated.

---

## 9. Prior art for the desktop surface (supporting evidence, shortened from v1 §2)

Checked 2026-12-01 against each project's default branch on GitHub (v1 method; quotes exact,
lines as fetched). Closed products the v1 sandbox could not open are **UNVERIFIED**.

| Tool | Take over / hand back | What breaks, or the gap | Source |
|---|---|---|---|
| Anthropic computer-use demo | A button rewrites the noVNC iframe's `view_only=1` to `view_only=0` ("Toggle Screen Control (On)") | The agent is not told; both drive one pointer | `computer-use-demo/image/static_content/index.html:36-68`, github.com/anthropics/claude-quickstarts. Verified |
| E2B Desktop | `desktop.stream.get_url(view_only=True)`; optional `require_auth=True` | "There can be only one stream at a time" | `README.md:70-82,137-138`, github.com/e2b-dev/desktop. Verified |
| Cua | "You and your agents work on the same desktop, each with your own cursor. Step in to make a choice, then hand the desktop back." | No verification step | `README.md:74,95`; `libs/cua-driver/docs/cursor-themes.md:3-14`, github.com/trycua/cua. Verified (README level) |
| Browserbase | Live-view URLs valid up to 21,600 s | Control rests on a bearer URL; input semantics UNVERIFIED | `src/resources/sessions/sessions.ts:573-576`, github.com/browserbase/sdk-node. Verified (API shape) |
| Steel, Scrapybara | live view UI; `pause()` stops the instance | not a co-drive pause | v1 §2.2 rows. Verified (README / SDK) |
| tldraw | follow mode broken by any camera move; culling and debounced zoom | built for shapes, not N video tiles | `packages/editor/src/lib/editor/Editor.ts:3278-3294,3647-3653,5808-5815`. Verified |
| LangSmith | feedback "bound to a run by a unique run ID" | UI UNVERIFIED | `src/langsmith/observability-concepts.mdx:86`, github.com/langchain-ai/docs. Verified (concepts) |
| Operator / ChatGPT agent, Devin panes, Manus computer window, Figma, Braintrust UI | reported takeover and side panes | UNVERIFIED (hosts refused in v1) | — |

Copy: (1) view-only by default, control only by an explicit act, tied to the pause gate;
(2) a separate, labelled agent cursor with "step in, hand back"; (3) human input as its own record
bound to the run. Avoid: (1) a control toggle the agent does not know about; (2) one stream at a
time; (3) control by a bearer URL alone. The planner rows are in §5.8.

---

## 10. What this keeps, changes or supersedes in the existing design docs

| Doc and lines | Kept | Changed | Superseded |
|---|---|---|---|
| `docs/design/gui-spec.md:1-6` (binding status, owner) | binding for every surface; deviations need sign-off | — | — (reviewer question, §12 Q8) |
| `gui-spec.md:10-21` (Viewer as "flight recorder", three questions, modes) | Proof, Why, Now and their questions | The product is no longer only a recorder: it starts runs. Adds **Home** and **Plan** (S1, S2) | "It is not a chat app" stays; the prompt box is one input line, not a chat |
| `gui-spec.md:37-104` (visual system: colours, type, space) and `docs/design/tokens.json` (`bg` :5, `text` :17, `live` :25, `verdict` :26, `motion` :284) | all of it; verdict colours stay the only accents (`gui-spec.md:57`) | one new non-verdict token for the agent-cursor overlay and one for the source badge outline (D3) | — |
| `gui-spec.md:105-118` (layout grid) | App bar, Verdict Bar, Scrubber fixed | Center hosts the canvas (S3); Inspector slot hosts the decision rail in Now (D2) | — |
| `gui-spec.md:239-254` (J4-J6) | J4 (live run with branch) is S3/S4's base; J5 compare and J6 replay feed W3 | J4 grows from one desktop to many; J6 "Replay" becomes "Fork from here" for live runs | — |
| `gui-spec.md:256-284` (continuity rules, negatives) | all, including "no modal", "no toasts in v0", "Unknown never softened" | the needs-you strip is a pinned region, not a toast | — |
| `gui-spec.md:361-371` (MVP cut line) | v0 as shipped | Now mode, live follow, branches, compare, replay leave the v1+ deferred list (D5) | the "fleet Desk overview" item is replaced by the canvas group zoom (§4.4) |
| `gui-spec.md:373-380` (four doors, core API `create, observe, act, verify, fork, replay, close`) | thin layers, GUI never on a private path | adds `run(goal)` to the core API | — |
| `gui-spec.md:394-398` (open questions) | — | Q2 (live transport) gets a proposal: an operator-only stream (F1) | Q3 resolved by dev-surface-decision |
| `docs/design/ui-prompt-template.md:6-55` | the template for every UI brief | slot "Question it answers" adds `Plan`; slot "Journey(s)" adds W1-W4 (`:9-10`) | — |
| `docs/product/dev-surface-decision.md:11-14` (SDK over MCP/stdio) | the decision | — | — |
| `dev-surface-decision.md:22-23` ("serves six ops") | — | **stale**: main serves twelve tools (`main.rs:830-850`) | — |
| `dev-surface-decision.md:52-53` (lacks verify, fork, replay) | still true on main | §7.3 proposes verify in the P0 stub, fork in P1 | — |
| v1 of this spec (`0eff0258`) | research, wireframes S2-S5 → S4/S5, shared control, override-as-record, integrity rules | reordered behind personas and walkthroughs; plan, governor, sensing, SDK, speed added | dispute annotation, narrate-before-act hold, Fleet screen (cut, §3.5) |

gui-spec deviations needing sign-off: **D1** new modes Home, Plan and the canvas in Now;
**D2** decision rail in the Inspector slot; **D3** two non-verdict tokens; **D4** hold cards as an
inline row, not a modal; **D5** Now and live streaming leave the deferred list.

---

## 11. Phased plan

Every item is cloud-builder work testable on the mock transport with fakes, except the named
measurements, which are VM-owner work under the VM lock with scripted actions and no model. No
live model trials on Myco-authored tasks (CLAUDE.md §7).

### P0, three tracks in parallel

**P0-GUI: W1 on one host, mock first.**
- S1 Home, S2 Plan review (with a *scripted* planner on mock tasks first), S3 canvas with up to
  4 desktops, S4 focus, S5 result; operator channel mounted beside the watch server (watch stays
  GET-only); hold cards; take over and hand back (F1-F3); CLI parity.
- Done when: on the mock transport, a test drives W1 end to end: a scripted plan of 4 nodes, 2
  desktops, one refuted checkpoint retried, one hold approved, one take over with `fixed-it`; the
  result shows 4 node verdicts, labels `assisted`, pre/post hashes; every frame says
  `MOCK · NOT EVIDENCE`; the agent cannot reach the operator channel (boundary tests in the style
  of `test/handoff/boundary.test.ts`); a UI failure mid-take-over ends with a host cause;
  gui-spec §11 checklist passes.

**P0-SPEED: the 100x infrastructure track.**
- Warm pool and warm reuse for Linux desktops; document reset between nodes; agent baked into
  the Windows base image (removes ~92 s; Q1 `:108-110`); persistent state readers; the latency
  harness (F8).
- Done when: on the Linux fleet, warm handoff to a ready desktop is measured p50 ≤ 50 ms and
  document reset ≤ 0.5 s; the VM owner reports Windows trial time with the agent baked in;
  every number reported per phase with its sample list. Microvm snapshot restore (Q2 L3) and the
  Windows RAM-template (Q2 W1) stay gated on Q3/Q4 and a lead ruling.

**P0-GOV: resource governor.**
- Live capacity reading, the rule in §5.7, admission queue, the closed reason set, laptop cap,
  user override within cap.
- Done when: with a fake host (scripted free RAM, load, disk), tests show the chosen N and reason
  for each case in §5.7, a queue instead of overcommit when capacity drops, and no desktop
  started below the headroom floor.

### P1

- **Planner for real goals:** free-text goal → plan file → compiled done-conditions → approval →
  per-node registry and gates; `calc-collect` family (pre-registered, Tier 2); merge and dedupe;
  partial re-plan. Builds on `src/orchestrate/` admission and limits.
- **Minimal SDK** (§7.3): P0 stub ships with P0-GUI if cheap, otherwise P1; `fork` and `run(goal)`
  in P1.
- **Fork** (F7): desktop copy-on-write fork on the Linux microVM backend; canvas fork edges and
  winner; document-restore fork as the interim.
- **Sensing:** source badges from #915's fused observation; diff-only reads.
- Done when: W1 runs on the Linux fleet with scripted agents (simulated, never evidence) from a
  typed goal over 12 real `.xlsx` files, and W3's fork produces a winner edge; W4's script runs.

### P2

- Remote-host burst (configured only); canvas group zoom for 40+ nodes; Windows desktops in the
  same plan (VM lock respected, N = 1 for that profile); browser DOM source and the research
  variant.

---

## 12. Open questions for Tiffany

1. **Identity.** Retitle Myco from "Verified GUI test runner" (`bin/myco:40`) to "the system that
   runs and steers agent desktops"? Proposed wording in F11.
2. **Plan approval.** Always require Run on the plan, with no auto-proceed timer (unlike Devin's
   30 s default)? Proposal: yes; a per-user "skip review for template plans" later.
3. **Reused desktops for product runs.** W1 resets the *document* between nodes on one desktop,
   not the desktop. OK for product runs (never evidence), with evidence trials keeping the
   cold-reset rule?
4. **Governor defaults.** 25% CPU and 4 GiB RAM headroom, 20 GB disk floor, laptop cap 2, idle
   grace 120 s. Right numbers?
5. **Done-conditions for open-ended research.** Accept that a research-style node can at best be
   "structure and capture verified, content Unknown"?
6. **One app.** The React viewer becomes the one product UI (Home, Plan, Now, Why, Proof), with
   the plain watch page as fallback?
7. **Stream for P0.** RFB/VNC from the guest behind the operator channel, with a Tier 2 security
   review?
8. **Reviewer.** gui-spec names the outer loop (Grok Bot) as UI reviewer (`gui-spec.md:6`). Still
   so?
9. **SDK in P0 or P1?** Proposal: the stub in P0 only if it does not delay P0-GUI.
10. **`myco` with no argument opens the UI on a TTY** (today: help, exit 1). OK?
11. **Cuts.** Confirm cutting the dispute annotation, the narrate-before-act hold and the Fleet
    screen until a walkthrough needs them.
12. **Unverified prior art.** Re-check the UNVERIFIED rows (§5.8, §9) from a machine that can
    open those pages, before P1's planner work starts?

---

## 13. Follow-ups (for the coordinator to file after review; none filed by this PR)

Each serves Track UX (M2 product surface); without it the named phase cannot be built.

- **F1** Operator-only frame stream and input channel per desktop (Tier 2, security review). P0-GUI.
- **F2** Handoff source `operator` and the `human-input` counts summary (Tier 2, schema). P0-GUI.
- **F3** Agent-facing code for "a human took over; your held action was not run" (Tier 2). P0-GUI.
- **F5** CLI: `myco` → UI on a TTY; `myco run`, `takeover`, `handback`, `handoff`, `fork`. P0-GUI.
- **F7** Desktop fork in `DesktopBackend` plus the `branch` event (Track U). P1.
- **F8** Latency harness and the VM owner's measurement run, per phase and per source, under the
  VM lock, no model. P0-SPEED.
- **F9** Re-check the UNVERIFIED rows of §5.8 and §9.
- **F10** Resource governor (live capacity, queue, reasons, laptop cap). P0-GOV.
- **F11** Product identity: tagline and help text in `bin/myco`, docs entry points. P0-GUI.
- **F12** `myco.plan/1` plan file and its record in the run (plan edits, fork notes by hash). P1.
- **F13** `calc-collect` oracle family, pre-registered (Tier 2). P1.
- **F14** Warm pool, warm reuse and document reset between nodes (Linux). P0-SPEED.
- **F15** Bake the agent into the Windows base image (Q1's biggest non-boot cut). P0-SPEED.
- **F16** Correct `dev-surface-decision.md:22-23` ("six ops") to the twelve tools on main. Tier 0.

(F4 and F6 from v1 are cut; see §3.5.)

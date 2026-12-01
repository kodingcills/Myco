# Human-agent synced desktop UI: research and spec (#1073)

Status: **draft for Tiffany's review.** Tier 0. No builder starts until Tiffany has reviewed
this spec (#1073). It changes no code, no gate, no grader, no evidence rule and no test.

Purpose: Track UX (M2 product surface). Today a user gets a CLI and the plain `myco watch` page:
one run, one desktop, read-only. M2 needs a product surface where the human and the agent see
and act on the same live desktops, and the gate's and the policy's decisions are visible and
steerable as they happen.

Binding context. [`docs/design/gui-spec.md`](../design/gui-spec.md) is the locked visual and
interaction spec for every human-facing surface. This document extends it (its **Now** mode,
journeys J4 to J6 and §9's deferred list). It does not replace it. Where the two meet, gui-spec
wins, and every deviation is listed in §11 for sign-off.

Contents: 1 what exists today · 2 research (Q1) · 3 key screens and wireframes · 4 shared
control and inline decisions (Q2) · 5 override as a record (Q2) · 6 many desktops (Q3) · 7 CLI
to GUI (Q4) · 8 speed (Q5) · 9 phased plan · 10 open questions for Tiffany · 11 gui-spec
deviations · 12 follow-ups.

---

## 1. What exists today (the base this builds on)

Two human-facing surfaces exist, and they do not share code.

| Piece | Where | What it gives the UI | Limit for this spec |
|---|---|---|---|
| Offline viewer (React) | `viewer/src/` (`App.tsx`, `Proof.tsx`, `Scrubber.tsx`, `StepList.tsx`, `Inspector.tsx`, `VerdictBar.tsx`) | gui-spec v0: Proof and Why modes, VerdictBadge, Scrubber, Inspector. Measured budgets in `viewer/PERF.md` | **Now** mode is omitted (`viewer/DEVIATIONS.md`, Stage 2: "Now is omitted per §9"). No live data |
| Live watch page | `src/watch/server.ts`, `src/watch/page.ts`, CLI `src/watch/cli.ts` | Frames plus the gate timeline, live over SSE (`/api/events`, `src/watch/server.ts:531`); the replay join (`/timeline/<run>`); MOCK clip (`/clip/...`); pilot view | Read-only by design: every non-GET is 405 (`src/watch/server.ts:494`). Loopback only (`src/watch/server.ts:242`). State polled every 250 ms (`src/watch/server.ts:474-481`). Frames are files, not a stream |
| Gate | `myco.gate/v1`, `docs/gate/api.md:10-19` | `verified` / `refuted` / `uncertain` with reason codes; decision log the watch page tails | Takes `taskId`, `runId`, `claim` only. **Nothing in this spec adds an input** |
| Policy (track O) | `src/policy/`, `docs/policy/guardrails.md:12-25` | Per action: `allow` / `deny` / `require-approval`, decided on the host before the action is forwarded; host log `myco.policy.log/1` (`guardrails.md:197-205`) | The agent sees only codes and an opaque id (`guardrails.md:21-23`) |
| Irreversible-action classifier | `guardrails.md:239-357` | Classes such as send, delete, overwrite, or `uncertain` when the host cannot tell; `irreversible-hold` rule maps to `require-approval` | This is the "uncertain" a human should see inline |
| Human handoff (track N) | `src/handoff/`, `docs/handoff/protocol.md` | Broker per trial; agent channel with no resolve verb; pause gate (no action forwarded while a handoff is open, `protocol.md:72-76`); operator endpoint `GET /handoff/v1/pending`, `POST /handoff/v1/resolve` with `via: "watch-view"` already in the enum (`src/handoff/protocol.ts:37`); outcomes `approve` / `reject` / `fixed-it`; fail-closed timeout (`protocol.md:115-128`) | The operator handler is not yet mounted in the watch page (`protocol.md:179`, TO FILE). Handoff sources are only `agent` and `policy` (`src/handoff/protocol.ts:34`) |
| Handoff snapshots | `src/handoff/snapshot.ts:1-25` | Host-side, content-addressed document bytes **pre** (handoff opens, before the human is notified) and **post** (handoff closes, before the pause gate clears); any difference is a human's change | Document bytes, not the screen |
| Assistance labels | `src/handoff/protocol.ts:104-109`, `docs/handoff/protocol.md:159-171` | `unassisted` / `human-gated` / `assisted`, recomputed from entries, never trusted; R1 refuses the last two (`src/handoff/evidence.ts:117`) | Already the rule this spec relies on |
| Run trust and MOCK watermark | `src/watch/run-trust.ts:42-43`, `docs/gate/watch.md:186-188` | `MOCK` and `MOCK · NOT EVIDENCE` on every frame unless a verified real-run record names the run; no flag can | Kept as is |
| Desktops | `src/desktops/backend.ts:104-114`, `docs/product/linux-scale.md:78-99` | `create` / `run` / `capture` / `destroy`; reset is destroy plus restore from a warm snapshot | **No fork, no screen stream, no input channel** in the interface |
| Document checkpoints (track K) | `src/recovery/tools.ts:5-8` | `checkpoint_take`, `checkpoint_restore`, `snapshot_restore_start` of the guest document | Document-level only, not a desktop fork |
| Fleet runner (track L) | `src/desktops/fleet.ts:122` (`runFleet`) | N isolated desktops with contamination checks | Batch, no live view |
| CLI | `bin/myco:20-65` | `test`, `watch`, `clip`, `verify`, `init`; `myco` with no argument prints help and exits 1 (`bin/myco:39-60`) | No `myco` → UI |
| Operator surfaces in the vision | `docs/product/vision.md:44-56` | Job board, commit-gate approval queue, live view with intent overlay, takeover and multiple cursors, debugger, time travel, lineage canvas | Vision warns: "UI scope swallowing the core" (`vision.md:56`) |

Two facts shape everything below:

1. **"Gate decision" means two different things.** The completion gate's verdict
   (`verified` / `refuted` / `uncertain`) is computed from persisted bytes after the agent
   stops. No human can approve or override it. The policy's per-action decision (`allow` /
   `deny` / `require-approval`) happens while the agent works, and `require-approval` is the one
   place a human decides. The issue's "allow / block / uncertain" maps to the policy: allow =
   `allow`, block = `deny`, uncertain = `require-approval` (which includes the irreversible
   classifier's `uncertain`). §4.4 shows both, kept visually apart.
2. **The watch page is read-only on purpose, and stays read-only.** Every control in this spec
   goes through a separate operator channel built like the handoff operator endpoint
   (loopback, operator token, Origin allow-list, `docs/handoff/security.md:28-48`). The agent
   has no route to it.

---

## 2. Research: what the best existing tools do (Q1)

### 2.1 Method and what could not be checked

Checked on 2026-12-01 against each project's default branch (`main`), by fetching the file from
`raw.githubusercontent.com`. Line numbers refer to the file as fetched that day. Quotes are
exact.

**Blocked.** This sandbox's egress proxy refused every product-docs host I tried. The proxy
reported each as `connect_rejected, HTTP 403 (the egress proxy refused the connection; a refusal
most often means that the host is not allowed for this session ...)`: `docs.browserbase.com`,
`docs.devin.ai`, `tldraw.dev`, `docs.smith.langchain.com`, `www.braintrust.dev`, and
`openai.com` (no response). Per the standing rules I did not retry or route around the block.
So every closed product with no public source repository is **UNVERIFIED** below: OpenAI
Operator and ChatGPT agent, Devin, Manus and Figma. So are any open products' behaviours that
appear only on their docs sites. Nothing in this spec depends on an UNVERIFIED claim. Those rows
show what to check once a human can open the pages.

### 2.2 Comparison table

| Tool | How the human takes over and hands back | How agent actions are shown | What breaks, or the gap for Myco | Source and status |
|---|---|---|---|---|
| **Anthropic computer-use demo** | A button flips the noVNC iframe between view-only and control by rewriting its URL: `src="http://127.0.0.1:6080/vnc.html?&resize=scale&autoconnect=1&view_only=1&reconnect=1&reconnect_delay=2000"`, and the click handler does `vncIframe.src = currentSrc.replace("view_only=1", "view_only=0")`, labelled `Toggle Screen Control (On)`. Hand-back is the same toggle | "the combined interface that includes both the agent chat and desktop view" at `localhost:8080`; desktop alone at `localhost:6080/vnc.html` | The agent is not told when the human takes control: the toggle only reloads the viewer, so both drive one pointer. The README says the parts are "weakly separated: the agent loop runs in the container being controlled by Claude, can only be used by one session at a time" | `computer-use-demo/README.md:34,140-148`; `computer-use-demo/image/static_content/index.html:36-68`, [github.com/anthropics/claude-quickstarts](https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo). **Verified** |
| **E2B Desktop** | Stream URL with or without input: `url = desktop.stream.get_url(view_only=True)` under the comment "Get stream URL and disable user interaction"; optional `require_auth=True` "Require authentication with an auto-generated key" | A stream of the whole desktop or one window: "if not provided the whole desktop will be streamed" | "There can be only one stream at a time"; "You need to stop the current stream before streaming another application". No notion of who holds control | `README.md:70-82,137-138,167-184`, [github.com/e2b-dev/desktop](https://github.com/e2b-dev/desktop). **Verified** |
| **Cua (Spaces, Driver)** | "Multiplayer. You and your agents work on the same desktop, each with your own cursor. Step in to make a choice, then hand the desktop back." Keyboard: "once you click the stream it has the keyboard ... Press and release Control+Option, or click outside the stream, to give Command shortcuts back to the Mac" | Agent input without taking the human's pointer: "Background delivery lets agents work without moving your pointer or taking focus when the app and platform support it"; Driver "drives native macOS apps without stealing focus". A drawn agent cursor: "a colored pointer with a white outline over a soft, cursor-shaped glow in the same session color ... Named sessions receive a stable fill from the built-in session palette, so concurrent agents remain visually distinct" | Background delivery holds only "when the app and platform support it". No verification or commit step (also `vision.md:66`). How hand-back and arbitration work beyond the README text is UNVERIFIED (`cua.ai/docs` not fetched) | `README.md:74,95`; `apps/cua-spaces-macos/README.md:26-33`; `libs/cua-driver/README.md:3`; `libs/cua-driver/docs/cursor-themes.md:3-14`, [github.com/trycua/cua](https://github.com/trycua/cua). **Verified** (README level) |
| **Browserbase live view** | Live URLs from `GET /v1/sessions/${id}/debug`: `debuggerFullscreenUrl`, `debuggerUrl`, per-page `pages[]`, `wsUrl`; "Time-to-live of the generated live view URLs, in seconds. If omitted, the URLs expire with the session, up to a maximum of 21600 seconds (6 hours)" | Per-page live views (`pages: Array<SessionLiveURLs.Page>`) | Whether the live view accepts input, and how takeover is arbitrated, is in docs I could not fetch: **UNVERIFIED**. Control rests on a bearer URL | `src/resources/sessions/sessions.ts:86-100,168-176,573-576`, [github.com/browserbase/sdk-node](https://github.com/browserbase/sdk-node). **Verified** (API shape only) |
| **Steel** | **UNVERIFIED** (docs.steel.dev not fetched) | "Debugging Tools: Built-in request logging, plus a UI to watch sessions live and replay them"; "the UI at http://localhost:3000/ui" | Takeover semantics UNVERIFIED | `README.md:53,96`, [github.com/steel-dev/steel-browser](https://github.com/steel-dev/steel-browser). **Verified** (README level) |
| **Scrapybara** | No takeover API in the SDK. `pause()` and `resume(timeout_hours=...)` pause the instance itself (they return `StopInstanceResponse` / `GetInstanceResponse`) | `get_stream_url()` on an instance | "Pause" stops the machine. It is not a co-drive pause. Product status today: **UNVERIFIED** | `src/scrapybara/client.py:555-560,850-866`, [github.com/scrapybara/scrapybara-python](https://github.com/scrapybara/scrapybara-python). **Verified** (SDK only) |
| **OpenAI Operator / ChatGPT agent** | Reported "take over" mode where the user drives the agent's browser and hands back | Reported narrated steps beside the browser | **UNVERIFIED**: openai.com refused. To check: the Operator announcement and the ChatGPT agent help article | **UNVERIFIED** |
| **Devin** | Reported IDE, shell and browser panes the user can step into | Reported plan and step list beside the panes | **UNVERIFIED**: docs.devin.ai refused | **UNVERIFIED** |
| **Manus** | Reported "Manus's Computer" side window with replay and takeover | Reported step list with live screen | **UNVERIFIED**: not fetched | **UNVERIFIED** |
| **tldraw** | n/a (canvas, not desktops) | "a feature-complete infinite canvas engine"; "Multiplayer — self-hostable real-time collaboration with `@tldraw/sync`". Follow mode: `startFollowingUser(userId)` "Start viewport-following a user", and any camera move stops it (`setCamera`: "// Stop following any user ... this.stopFollowingUser()"). Level of detail: `getEfficientZoomLevel()` "returns the debounced zoom level ... to avoid expensive re-renders during camera movements"; `getCulledShapes()` "Get culled shapes (those that should not render)" | Built for drawn shapes, not N live video tiles. Density limits for live media: UNVERIFIED | `README.md:25-27`; `packages/editor/src/lib/editor/Editor.ts:3278-3294,3647-3653,4535-4547,5808-5815`, [github.com/tldraw/tldraw](https://github.com/tldraw/tldraw). **Verified** |
| **Figma infinite canvas** | n/a | Reported multiplayer cursors and "follow" (observation) | **UNVERIFIED**: not fetched | **UNVERIFIED** |
| **LangSmith trace UI** | n/a | "A _run_ represents a single unit of work ... you can think of a run as a span"; "A _trace_ is a collection of runs for a single operation"; trace shape "Tree of runs". Human input is a separate record: "_Feedback_ allows you to score an individual run ... Each feedback entry consists of a tag and a score, and is bound to a run by a unique run ID" | The UI itself (waterfall, panes) is UNVERIFIED: docs site refused; the concept page is from the docs source repo | `src/langsmith/observability-concepts.mdx:32,36,56-58,86`, [github.com/langchain-ai/docs](https://github.com/langchain-ai/docs). **Verified** (concepts only) |
| **Braintrust trace UI** | n/a | The SDK README says only: "Core JavaScript/TypeScript SDK for logging, tracing, and evals." gui-spec's "select a row → Details / Raw tabs" reference (`gui-spec.md:31`) is not re-checked here | UI **UNVERIFIED**: braintrust.dev refused | `README.md:47`, [github.com/braintrustdata/braintrust-sdk](https://github.com/braintrustdata/braintrust-sdk). SDK verified, UI **UNVERIFIED** |

### 2.3 Three patterns to copy

1. **View-only by default; control only by an explicit act** (Anthropic demo `view_only=1`, E2B
   `view_only=True`). Myco fixes the demo's flaw: taking control **closes the pause gate first**
   (`docs/handoff/protocol.md:72-76`), so the agent's next action waits. The human never fights
   the agent for one pointer.
2. **A separate, labelled agent cursor, plus "step in, hand back"** (Cua: "each with your own
   cursor. Step in to make a choice, then hand the desktop back"; a session-coloured agent
   pointer). Myco draws the agent's cursor and its proposed target as an overlay from the
   action the policy already judged (`guardrails.md:157-160`). It never draws from the agent's
   prose.
3. **Human input is its own record, bound to the run, never an edit of the result** (LangSmith
   feedback "bound to a run by a unique run ID"). Myco already does this for handoffs
   (`myco.handoff.log/1`, pre/post snapshots, assistance labels). §5 extends it to takeover and
   to a verdict dispute, and the verdict is never touched.

Two mechanics are also adopted, from tldraw: follow mode that any manual camera move breaks
(`Editor.ts:3647-3653`; it matches gui-spec's `Follow live ⌘L`, `gui-spec.md:189`), and
culling plus a debounced zoom level for level of detail (`Editor.ts:3278-3294,5808-5815`).

### 2.4 Three patterns to avoid

1. **A control toggle the agent does not know about.** The Anthropic demo's toggle rewrites the
   iframe URL and nothing else (`index.html:48-68`), so human and agent drive one pointer at
   once. In Myco every takeover goes through the broker and the pause gate.
2. **One stream per sandbox, or one stream at a time** ("There can be only one stream at a
   time", E2B `README.md:71`). A canvas of N desktops needs many cheap, low-rate thumbnail
   streams plus one full-rate focus stream (§6, §8).
3. **Control by bearer URL alone.** Long-lived live-view links (up to 6 hours, Browserbase
   `sessions.ts:573-576`) and optional stream auth (E2B `require_auth`) make the link the whole
   security model. Myco's control channel is loopback, operator-token, Origin-checked and
   unreachable from the agent (`docs/handoff/security.md:18-48`). Watching stays the read-only
   watch page.

Also not copied: "pause" meaning "stop the machine" (Scrapybara `pause()` returns
`StopInstanceResponse`). Myco's pause holds the agent's actions while the desktop stays live.

---

## 3. Key screens and wireframes

### 3.1 Key screens

| # | Screen | gui-spec home | Phase |
|---|---|---|---|
| S1 | First run: the mock demo opens itself, guided strip | Open screen (§2.11) plus Now | P0 |
| S2 | **Co-drive, one desktop**: live frame, agent cursor and intent, decision rail | **Now** mode (J4) | P0 |
| S3 | Inline approval: a `require-approval` card in the decision rail | Now, decision rail | P0 |
| S4 | Human driving: takeover state, hand-back | Now | P0 |
| S5 | Proof after a helped run: verdict plus the intervention record | **Proof** mode | P0 |
| S6 | Canvas at 1 to 10 nodes: lineage tree of live desktops, fork and retry edges | new: **Canvas** view | P1 |
| S7 | Pixel zoom: one frame at 1:1 with action and target overlay | Inspector › Detail lightbox (§2.9) | P1 |
| S8 | Fleet, 100 or more nodes: grouped status grid plus the needs-human queue | new: **Fleet** view | P2 |

### 3.2 S2: co-drive one desktop (Now mode)

```
┌─ myco ─ run ms-slip-then-repair-retry ──────────────────────────── [?] ┐ App bar 40
├─ ● Running   Edit three cells and save           calc-ms-demo · +34.2s ┤ Verdict Bar 72
│  MOCK · NOT EVIDENCE                        1 Now  2 Why  3 Proof  4 Canvas│ (MOCK run)
├──────────────────────────────────────────────────┬─────────────────────┤
│ LIVE DESKTOP (16:10, letterboxed)                 │ DECISIONS (rail)    │
│ ┌──────────────────────────────────────────────┐ │ #07 setValue C4     │
│ │   A        B        C                         │ │   policy  allow     │
│ │ 3 EMP-0002 …       415                        │ │ #08 key ctrl+s      │
│ │ 4 EMP-0003 …     ┌4242┐ ◄─ agent cursor       │ │   policy  hold ▸    │
│ │                   └────┘   "setValue C4"      │ │   irreversible:     │
│ │                                               │ │   overwrite         │
│ │                                [MOCK]         │ │  [Approve] [Reject] │
│ └──────────────────────────────────────────────┘ │  [I'll do it]       │
│ Control: AGENT  · you are watching (view-only)    │ ─────────────────── │
│ [Take over  ⌘⇧T]   Follow live ⌘L                 │ GATE                │
│ Next: key ctrl+s → held for approval              │ call 1  ✕ Failed    │
│                                                   │  TARGET_MISMATCH    │
├──────────────────────────────────────────────────┴─────────────────────┤
│ SCRUBBER  ▮▮▮▮▮▮▮▮▮▮▮|▸ live    markers: ✕ call1  ◆ hold #08             │ 112
└─────────────────────────────────────────────────────────────────────────┘
```

- The decision rail replaces the Inspector's place in Now mode (same 384 px slot, `Mod+D`).
- The policy rows (`allow`, `deny`, `hold`) use text tokens and icons, never verdict colours
  (gui-spec §4 rule 2). Only the GATE block uses VerdictBadge.
- "Next:" shows the action the policy is judging, rendered from closed facts (kind plus
  target), not agent text.

### 3.3 S3: inline approval card (in the rail)

```
┌ HOLD  #08  key ctrl+s ───────────────────────┐
│ policy  pol-3f9a1c0e22b1   irreversible-hold │
│ class   overwrite (original document)        │
│ agent note: "About to save. OK to save?"     │  ← only if the agent asked (validated note)
│ waiting 0:41 / 15:00     handoff ho-2        │
│ [Approve ⏎]  [Reject ⌫]  [I'll do it ⌘⇧T]    │
│ note to agent (optional, ≤500) [_________]   │
│ CLI: myco-handoff resolve ho-2 approve       │  ← copyable
└──────────────────────────────────────────────┘
```

### 3.4 S4: human driving

```
├──────────────────────────────────────────────────┬─────────────────────┤
│ LIVE DESKTOP  ── YOU HAVE CONTROL ───────────────│ DECISIONS           │
│ ┌──────────────────────────────────────────────┐ │ ho-3 operator       │
│ │  (your pointer; agent cursor hidden)          │ │   takeover 0:12     │
│ │                                               │ │   pre  sha256:9c1…  │
│ └──────────────────────────────────────────────┘ │ agent: paused       │
│ Agent paused · its next action is held, not run   │ held: setValue C5   │
│ [Hand back ⌘⇧T]  note (optional) [__________]     │  (dropped on        │
│ Hand back with: ( ) approve held action           │   hand-back unless  │
│                 (•) I changed things; agent looks │   you approve it)   │
│                     again (fixed-it)              │                     │
└──────────────────────────────────────────────────┴─────────────────────┘
```

### 3.5 S5: Proof after a helped run

```
├─ ✓ Verified  Edit three cells and save      ASSISTED · not R1 evidence ┤
│ ...Comparator, Checks (gui-spec §2.5, §2.6), unchanged...               │
│ HUMAN INTERVENTION                                                       │
│ ho-2  policy  approve   operator:watch-view  label operator   0:41       │
│ ho-3  operator takeover  fixed-it  pre 9c1…  post 4e7…  doc changed  0:12│
│ What this proves / does not prove  (link to §5.3 text)                   │
```

### 3.6 S6: canvas at 10 nodes (P1)

```
 time →
 [root r0 ✕]──retry──►[r0.2 ✓ winner]
     │
     └─fork@cp1──►[f1 ● running ▢thumb 2fps]──retry──►[f1.2 ● running]
     │                    ⚑ needs human
     └─fork@cp1──►[f2 ✕ Failed]
 legend: ● Running  ✓ Verified  ✕ Failed  ? Unknown   ⚑ handoff open
 edges: fork (solid) · retry (dashed) · winner (2px) · commit (double)
```

### 3.7 S8: fleet at 100 or more (P2)

```
┌ FLEET  128 desktops · 9 running · 3 ⚑ need you · 41 ✓ · 70 ✕ · 5 ? ───────┐
│ group by: task ▾                                                          │
│ calc-ms-demo   ✓✓✕✕✕●●✕?✓✓✕✕✓✕✕✕✕●✕✕✓  ... (one glyph cell per desktop)   │
│ df-s02         ✕✕✕✓✕⚑✕✕✕✓✓✕●✕✕ ...                                       │
│ NEEDS YOU (oldest first)                                                  │
│  ⚑ f1   hold #08 key ctrl+s  overwrite      0:41   [Open]                 │
│  ⚑ r77  agent asks: blocked  "login dialog" 3:02   [Open]                 │
└───────────────────────────────────────────────────────────────────────────┘
```

### 3.8 S1: first run

```
┌ myco ─ demo (mock, no VM, no model) ──────────────────────────────────────┐
│ 1 Watch the agent edit ▸ 2 See the gate refuse ▸ 3 Take over ▸ 4 Verified │
│ ...S2 layout on the mock calc-multi-step run, MOCK band on every frame...  │
│ Next: point your own agent at the gate:  myco init   [Copy]               │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Shared control and inline decisions (Q2)

### 4.1 Who holds the desktop

One owner at a time. The broker's pause gate is the single source of truth. The UI never
decides ownership itself.

```mermaid
stateDiagram-v2
  [*] --> AgentDriving
  AgentDriving --> Holding: policy require-approval (incl. irreversible uncertain)
  AgentDriving --> Holding: agent myco_handoff_request
  AgentDriving --> TakeoverPending: human presses Take over
  TakeoverPending --> HumanDriving: in-flight action settled (pause gate shut)
  Holding --> AgentDriving: Approve (held action forwarded)
  Holding --> AgentDriving: Reject (held action refused)
  Holding --> HumanDriving: "I'll do it"
  HumanDriving --> AgentDriving: Hand back (fixed-it, or approve held action)
  Holding --> Ended: handoff timeout (fail closed)
  HumanDriving --> Ended: handoff timeout (fail closed)
  AgentDriving --> Ended: agent stops; gate decides
  Ended --> [*]
```

Rules:

- **Watching is passive.** Opening the page, following, scrubbing and zooming change nothing
  and tell the agent nothing. The watch page stays GET-only (`src/watch/server.ts:494`).
- **Take over is explicit.** A button or `Mod+Shift+T`. Touch-to-take-over (first human input
  takes control) is off by default (open question 2). Before takeover the stream is view-only;
  input is not sent.
- **Takeover lands on an action boundary.** An action already forwarded to the guest completes.
  The pause gate shuts before the next one is forwarded (`guardAction` waits on it,
  `protocol.md:72-76`). The UI shows `TakeoverPending: agent finishing 1 action` until the
  broker confirms. The wait is bounded by the policy's async decision timeout (default 2 s,
  `guardrails.md:75`) plus the in-flight action.
- **Takeover is recorded as a handoff.** It opens a handoff with a new source, `operator`
  (today `HandoffSource = "agent" | "policy"`, `src/handoff/protocol.ts:34`; adding it is a
  Tier 2 schema change, follow-up F2). The pre-snapshot is taken when it opens
  (`snapshot.ts:5-7`).
- **The agent's held action is dropped on hand-back** unless the human explicitly approves it.
  The screen changed under it, so the agent gets a code and looks again. This matches today's
  `fixed-it` → `skip` (`protocol.md:78-79`). A new agent-facing code for "a human took over" is
  follow-up F3. It is a code only: no human text unless the human wrote a validated note.
- **Hand back** resolves the handoff `fixed-it` (the human changed things) or `approve` (the held
  action may run as judged), with `via: "watch-view"`. The post-snapshot is taken before the
  pause gate clears (`snapshot.ts:8-9`).
- **Silence fails closed.** If the human leaves the page or the stream drops while holding
  control, nothing hands back automatically. The handoff deadline (15 min default,
  `protocol.md:115-128`) ends the attempt. A timeout never approves.
- **Human input is trusted operator input, not agent input.** It goes to the guest through the
  operator channel, not through the policed actuator path. The policy judges agent actions
  only. It is recorded by kind and count only (§5.2), never by content: typed text can hold a
  password.

### 4.2 The agent's cursor and intent (narrate before acting)

- **What is drawn:** the proposed action the policy judged, from its frozen copy
  (`guardrails.md:157-160`). Kind (click, key, type, setValue, launch), target (ref and bounds
  when the reducer resolved them), and for `type` only a length (`type 14 chars`), never the
  text. The agent cursor is a separate overlay, not the guest pointer, in one fixed colour from
  `tokens.json` that is not a verdict colour (deviation D3).
- **Agent prose is not shown,** matching the watch page today: it "never shows ... the agent's
  text or claim text" (`docs/gate/watch.md:80-83`). The one free-text channel is the handoff
  `note`: at most 280 characters, single line, no control characters, no host paths, nothing
  key-shaped (`protocol.md:52-54`). It is shown only on a hold the agent opened.
- **Narrate-before-act hold (optional, off by default).** For chosen action classes (for example
  every irreversible class), the host holds the judged action for N ms (0 by default, at most
  2000) while the overlay shows it, so a watching human can press Take over before it lands.
  This is a host setting, invisible to the agent, and it changes no policy decision. It needs a
  seam in the policed wrapper (follow-up F4, Tier 2, because it sits in the actuator path).

### 4.3 Keyboard and focus

- The stream takes the keyboard only while the human has control and the stream has focus.
  `Esc` held for 1 s, or a click outside the stream, releases focus to the app (cf. Cua's
  Control+Option release, `apps/cua-spaces-macos/README.md:26-33`). gui-spec keys (`1`–`4`,
  `J`/`K`, `?`) are ignored while the stream has focus (gui-spec §3: "Single-letter keys are
  ignored while an editable has focus").
- `Mod+Shift+T` take over or hand back · `Enter` Approve on the focused hold card ·
  `Backspace` Reject · `Mod+L` follow live · `F6` cycles regions (gui-spec §3).

### 4.4 Inline decisions: what is shown, where, in which words

| Stream | Values | Shown as | Human can |
|---|---|---|---|
| Policy decision per action (`myco.policy.log/1`) | `allow`, `deny`, `require-approval` | Rail row: `#NN action · policy allow` / `policy denied` / `hold ▸`. Text tokens and Lucide icons only (`check` is not used; `circle-slash` for deny, `pause` for hold) | Nothing on `allow` or `deny`. On a hold: **Approve**, **Reject**, **I'll do it** (= takeover, ends as `fixed-it`) |
| Irreversible class | `send`, `delete`, `pay`, `overwrite`, `close-unsaved`, `publish`, `uncertain` | A `class` line on the hold card; `uncertain` reads `class: cannot tell` | Same three choices |
| Agent-requested handoff | `uncertain`, `needs-approval`, `blocked` + validated note | Hold card with `agent asks: <reason>` and the note | Approve, Reject, I'll do it |
| Completion gate verdict | `verified`, `refuted`, `uncertain` + `REASON_CODES` | VerdictBadge (Verified / Failed / Unknown; gui-spec §6.2 mapping); `uncertain` is shown as **Unknown** (gui-spec §4 rule 3) | **No override.** Optional **dispute** annotation (§5.4, P1), which changes nothing |

The policy id stays opaque (`pol-<12 hex>`, `guardrails.md:21-23`). The operator UI may show the
operator's own rule id (for example `irreversible-hold`) because it is host-side and the operator
wrote the config. That label must never reach the agent channel.

---

## 5. Override as a record (Q2)

### 5.1 Principle

A human decision is recorded **beside** the run's evidence, bound to the run, and never as an
input to the gate or the grader. This keeps the gate's contract (`taskId`, `runId`, `claim`,
`docs/gate/api.md:10-19`), its binding to one trial, and the grader's independence
(`src/benchmark/grade` shares no code with the gate) exactly as they are.

### 5.2 What is written, and where

| Human act | Record (exists / proposed) | Fields |
|---|---|---|
| Approve, reject, or fix a policy hold or an agent request | `myco.handoff.log/1` entry (**exists**, `docs/handoff/protocol.md:132-151`) and `handoff-events.jsonl` (exists) | `handoffId`, `source`, `policyId`, `reason`, `resolution`, `resolvedBy: "operator:watch-view"` (exists, `src/handoff/broker.ts:753`), `operatorLabel`, `durationMs`, validated `humanNote` |
| Document change while the human held the desktop | Pre/post snapshot records (**exists**, `src/handoff/snapshot.ts`) | SHA-256 of the document at open and at close, bound to `runId`/`taskId`; `null` if a capture failed (fail closed) |
| Takeover | Same handoff entry with `source: "operator"` (**proposed**, F2) | as above |
| Human input during takeover | `human-input` summary on the handoff entry (**proposed**, F2) | counts per kind (`pointer`, `key`, `scroll`) and first/last time. **Never** key codes, typed text or coordinates |
| Policy decisions the human saw | `myco.policy.log/1` (**exists**) | unchanged |
| Dispute of a gate verdict | `myco.human-annotation/1` (**proposed**, F6, P1), its own file beside the run | `runId`, gate call ordinal, `stance: agree / disagree / unsure`, validated note, `operatorLabel`, time |
| Assistance label | Recomputed (**exists**, `assistanceOf`, `src/handoff/protocol.ts:104-109`) | any `fixed-it` → `assisted`; other handoffs → `human-gated`; a takeover always ends `fixed-it` or `approve`, so it is never `unassisted` |

### 5.3 What a recorded override can and cannot prove

| It can prove | It cannot prove |
|---|---|
| That an operator holding the operator token resolved handoff `ho-N` with outcome X, via the watch view, at time T | Who the human was. `operatorLabel` is a label the operator picks, not an identity (`protocol.md:104-107`) |
| That the document bytes changed, or did not, between the moment the human got the desktop and the moment the agent got it back (pre/post hashes) | What the human did on screen, or why. Nothing is recorded beyond kinds and counts |
| That the agent could not act while the human held control (the pause gate) | That the task is done. Only the gate's verdict on the persisted capture says that, and the independent grader grades it |
| That a trial was helped, so its label is `human-gated` or `assisted` | Anything about unassisted ability. A helped trial is never R1 evidence (`src/handoff/evidence.ts:117`, R1 rules unchanged) |
| That a human disagreed with a verdict (a dispute annotation) | That the verdict was wrong. A dispute changes no verdict, no grade and no count; it is a review flag |

### 5.4 Integrity rules held, one by one

- **Harness faults are never agent outcomes.** A stream drop, a UI crash, an operator who never
  answers, or a takeover that times out ends the attempt with a host-side cause:
  `resolvedBy: "host:timeout"` or `"host:harness"` (`protocol.md:121-128`), never an agent
  failure. Where a pilot ledger needs a harness class and none fits, the existing fallback
  `other` applies (`src/watch/run-dir.ts:51-60,201`) until a lead ruling adds a class. This spec
  adds none.
- **Simulated, MOCK, smoke and plumbing rows are never evidence.** The first-run demo, every UI
  test and every rehearsal run on the mock transport. Their records carry `mock`, every frame
  carries `MOCK` / `MOCK · NOT EVIDENCE`, and only a verified real-run record can lift it
  (`docs/gate/watch.md:186-188`). No UI control, flag or override can mark a run real.
- **Agent-facing replies are codes only, and fail closed.** A takeover reaches the agent as a
  status code. The operator's label, the policy text, the deadline clock and host paths never
  do (`docs/handoff/security.md:53-61`).
- **The gate and the grader are untouched.** No new gate input, no reader of these records in
  `src/gate` or `src/benchmark/grade`. The broker still has no reference to the gate
  (`security.md:65-68`).
- **R1 evidence rules are unchanged.** Helped trials were already refused. A dispute annotation
  is not a ledger row.

### 5.5 Override flow (sequence)

```mermaid
sequenceDiagram
  participant A as Agent
  participant P as Policed actuator (host)
  participant B as Broker (host)
  participant O as Operator channel (loopback + token)
  participant U as UI
  A->>P: act(key ctrl+s)
  P->>P: policy → require-approval (irreversible: overwrite)
  P->>B: forced pause (policyId)
  B->>B: pre-snapshot; handoff ho-2 opens; pause gate shut
  B-->>U: pending (via operator channel)
  U->>O: resolve ho-2 approve, via watch-view
  O->>B: resolve
  B->>B: post-snapshot; entry recorded; pause gate clears
  B-->>P: proceed
  P->>A: action forwarded (agent sees only its normal result)
  Note over A,U: later: agent stops → host capture → gate verdict from bytes → grader grades → label human-gated
```

---

## 6. Many desktops: the canvas (Q3)

### 6.1 Model

- **Each desktop is a node.** One node = one desktop attempt (`runId`, plus a branch id once
  the `branch` event exists, gui-spec §6.4).
- **Position is lineage, not free layout** (`vision.md:53`: "position shows fork lineage, zoom
  shows abstraction level, edges show fork, retry, winner, or commit"). Time runs left to right.
  Children sit right of their parent. Layout is computed and deterministic, so the same run
  tree always looks the same; the human pans and zooms but does not drag nodes.
- **Fork from a checkpoint spawns a child node,** joined by a solid `fork@cpN` edge from the
  parent at that checkpoint's x-position.
- **Retries are branches.** A retry from the last verified checkpoint (today's multi-step
  retry, `docs/gate/api.md:833-899`) is a dashed `retry` edge to a sibling.
- **Winner and commit.** The branch whose gate verdict is `verified` gets a 2 px `winner` edge
  and a VerdictBadge. A commit (an external effect allowed after verification) is a double edge.
  Commit edges wait for an `external-effect` event (gui-spec §6.4).

### 6.2 Information hierarchy by zoom level

| Zoom | Desktops in view | Each node shows | Live media | Interaction |
|---|---|---|---|---|
| **Fleet** | 100 or more | One glyph cell: VerdictBadge `sm` or the Running dot, plus ⚑ when a handoff is open. Grouped by task, arm or schedule. Totals in a header | None. No streams are subscribed | Click a group → 10-level view. ⚑ queue at the side, oldest first |
| **10** | about 10 | Tile: last frame thumbnail, node id, task line, current step `#NN`, last policy decision word, verdict or Running, ⚑ with the hold reason | Thumbnail streams at 1–2 fps, only for nodes on screen (culling) | Click → 1-level view. Edge labels readable. Fork from a node's checkpoint marker (P1) |
| **1** | 1 | The S2 co-drive screen: full frame, agent cursor and intent, decision rail, scrubber | One focus stream at full rate (§8 targets) | Take over, approve, reject, fork from here |
| **Pixel** | 1 frame | One frame at 1:1 (or larger), with the action's target bounds, the accessibility node it resolved to (when recorded) and the frame's source ref | Paused on one frame | Inspect; copy source ref; step frames with `←`/`→` |

What you see at **1** desktop is S2. At **10** it is S6, a tree you can read: who forked from
where, which branch is running, which needs you. At **100** it is S8: a fleet heat grid with no
video, and the ⚑ queue is the main work surface (vision priority 2: the "commit-gate approval
queue", `vision.md:50-51`).

Level of detail follows tldraw's mechanics (§2.3): culling decides which nodes subscribe to a
stream, and a debounced zoom level decides each node's band, so a pan does not churn streams.
Follow mode ("Follow agent" / "Follow live") breaks on any manual pan or zoom.

---

## 7. CLI to GUI continuity (Q4)

### 7.1 Rules

1. **Every GUI action has a CLI equivalent,** shown on the control as copyable text (S3). The GUI
   calls the same operator endpoint the CLI calls. It has no private path (gui-spec §10: "GUI
   reads only the artifacts ... never a private path").
2. **Every CLI command that starts or follows a run prints its UI deep link,** as
   `myco watch` already does (`myco watch (demo …): http://127.0.0.1:8740/`,
   `docs/gate/watch.md:27`).
3. **`myco` with no argument opens the UI** when stdout is a TTY. When stdout is not a TTY it keeps
   today's behaviour (help, exit 1, `bin/myco:39-60`) so scripts do not hang. Open question 7.

### 7.2 Action map

| GUI action | CLI today | CLI proposed |
|---|---|---|
| Open the UI | — | `myco` (TTY) or `myco ui` |
| Watch a run | `myco watch --run <id> --decision-log <f> ...` | unchanged |
| Watch the demo | `myco watch --demo calc-multi-step` | `myco` on first run opens it |
| Approve / reject / I'll do it on a hold | `pnpm myco-handoff resolve ho-N approve\|reject\|fixed-it [--note]` (`protocol.md:95-96`) | `myco handoff resolve ...` (alias) |
| List holds | `pnpm myco-handoff list` | `myco handoff list` |
| Take over / hand back | — | `myco takeover <run>` / `myco handback <run> [--fixed-it\|--approve] [--note]` (F2, F5) |
| Re-verify a recorded run | `myco verify <run> ...` | unchanged |
| Export a MOCK clip | `myco clip export ...` | unchanged |
| Fork from a checkpoint | — | `myco fork <run> --from cpN` (P1, needs a runtime fork) |
| Point an agent at the gate | `myco init` | unchanged |

### 7.3 First run under 2 minutes

| Step | What happens | Measured here (§8.2) | Status |
|---|---|---|---|
| 1. Get the code | `git clone` | 0.24 s from a local clone | network clone **UNKNOWN** |
| 2. Install | `pnpm install --frozen-lockfile` | 1.34 s with a warm pnpm store, offline | cold install with network **UNKNOWN** |
| 3. Open | `bin/myco` (proposed) → UI on the mock demo | today `myco watch --demo calc-multi-step` prints its URL in 0.50–0.56 s and finishes the demo in 1.63–1.64 s | measured (mock) |
| 4. Guided strip | watch the edit → refuted → take over (mock) → hand back → verified | — | P0 build |
| 5. Next step | `myco init` for the user's own agent | — | exists |

Budget: steps 3 to 5 fit in well under 2 minutes on this sandbox. The risk is the cold install
(step 2), which this sandbox cannot measure without a network install (open question 11).

---

## 8. Speed (Q5)

### 8.1 Targets

These are design targets, not results. "Measured" means measured in this sandbox (§8.2).

| Metric | Target | Today | Status |
|---|---|---|---|
| Focus stream, one desktop, co-drive | ≥ 15 fps at 1024×768 (the XGA size Anthropic's demo recommends, `README.md:170`); glass-to-glass p95 ≤ 200 ms on loopback | No stream. Frames are files; the watch page refreshes state every 250 ms (`server.ts:481`), so at most 4 updates per second | **UNKNOWN**. Needs a stream source in the guest and a local VM run (VM owner, under the lock, scripted actions, no model) |
| Thumbnail streams, canvas at 10 | 1–2 fps each, ≤ 10 concurrent, page stays at 60 fps while panning | No canvas | **UNKNOWN** |
| Input round trip (human key → visible pixel change) | p95 ≤ 100 ms local VM; ≤ 150 ms to a remote host | No input path (watch is GET-only) | **UNKNOWN**. Measure with a scripted key plus frame diff on a local VM |
| Take over → agent held | UI acknowledgement ≤ 250 ms; gate shut by the next action boundary; worst case ≤ 2 s plus one in-flight action | Pause gate exists (track N); no UI | **UNKNOWN** end to end; the gate itself is in-process |
| Hold appears in the UI after the policy decides | ≤ 500 ms | SSE first byte 0.65–1.42 ms; poll period 250 ms | Transport measured; the policy → UI path **UNKNOWN** (handler not mounted) |
| Gate verdict appears in the timeline | ≤ 500 ms after the log line | Poll 250 ms; `/api/state` 0.41–0.84 ms | measured (mock), bounded by the poll |
| Fork, child agent-ready | p50 ≤ 1 s, p95 ≤ 2 s | No live fork. Reset: 8.3–8.6 s live snapshot restore, ~21 s warm default (`docs/research/findings/m2-05-fast-vm-reset.md:13-24`). Track U targets restore p50 ≤ 500 ms, p95 ≤ 1.5 s (`linux-scale.md:371`) | **UNKNOWN**. Needs Track U's microVM snapshot restore plus a fork op |
| Scrub / step move | ≤ 16 ms (gui-spec §8) | Viewer budgets measured (`viewer/PERF.md`) | measured in the viewer (not re-run here) |
| First run to watched demo | ≤ 2 min | see §7.3 | partly measured |

### 8.2 Measured in this sandbox

Method: `bash` built-in `time` and `curl -w`, on a 4-vCPU Intel Xeon 2.10 GHz container, Node
v22.23.5, tsx v4.23.15, main at `36e517e2`. No VM, no model, no network beyond loopback. Each row
lists every sample.

| What | Samples | Notes |
|---|---|---|
| `bin/myco --help` | 0.007, 0.006, 0.006, 0.005, 0.006 s | bash only, no Node |
| `bin/myco watch --help` (npx + tsx load) | 1.260, 0.587, 0.436, 0.396, 0.396 s | first run cold |
| `pnpm myco-gate demo --transport mock --family calc-multi-step` (record) | 2.084, 1.743, 1.731 s | |
| `myco clip export`, 11 frames | 1.324, 1.293, 1.196, 1.371, 1.412 s | GIF 166,493 bytes |
| `myco watch --demo calc-multi-step --port 0`: launch → URL line | 502, 499, 555 ms | |
| same: launch → `demo finished: PASS` | 1636, 1626, 1631 ms | |
| `GET /` (page) | 20 samples 0.51–4.89 ms, median ≈ 0.62 ms | loopback |
| `GET /api/state` | 20 samples 0.41–0.84 ms | |
| `GET /timeline/ms-slip-then-repair-retry` (join) | 20 samples 0.75–2.52 ms | |
| `GET /frames/<run>/0` and `/10` (sanitised SVG) | 20 samples each, 0.46–4.14 ms | |
| `GET /clip/<run>/0/10.gif` | 20 samples 0.706–0.865 s | renders per request |
| SSE `/api/events` time to first byte | 1.397, 0.973, 0.876, 1.421, 0.654 ms | |
| `git clone` (local source) + `pnpm install --frozen-lockfile --offline` (warm store) | 0.244 s + 1.338 s | warm store only |

The script was a scratch file outside the repo; the method above is enough to repeat it.

What these say: the watch server answers in about a millisecond, so it is not the bottleneck
for P0. The bottlenecks are things that do not exist yet: a frame stream, an input path and a
fork. The 250 ms poll is the one built-in latency, and it is a parameter (`pollMs`,
`server.ts:77`).

---

## 9. Phased build plan

Every phase is cloud-builder work, testable on the mock transport with fakes, except the named
latency measurements. Those are VM work for the local VM owner, under the VM lock, with
scripted actions and no model. No phase may take VM time from the critical path
(`m2-plan-draft.md` §7.0). No live model trials on Myco-authored tasks (CLAUDE.md §7).

### P0: co-drive one desktop, with inline gate decisions

Build:

1. **One app.** The React viewer gains **Now** mode, fed live by the watch server's existing
   API (`/api/state`, `/api/events`, `/timeline`). The plain watch page stays as the
   no-JavaScript-build fallback (open question 1).
2. **Operator channel.** Mount `createOperatorHandler` (`src/handoff/operator-server.ts:89`)
   beside the watch server as its own loopback, token-gated listener (the TO FILE at
   `docs/handoff/protocol.md:179`). The watch server keeps refusing non-GET.
3. **Decision rail.** Policy rows from `myco.policy.log/1`, hold cards from pending handoffs,
   gate verdicts from the decision log (§4.4).
4. **Takeover and hand-back,** with `source: "operator"` (F2), the held-action rule (F3) and the
   `human-input` summary.
5. **Frame stream plus input** for one desktop: operator-side only, unreachable from the
   agent's tool surface (F1, Tier 2, security review). Until it lands, P0 runs on the mock
   transport's rendered frames, with takeover simulated by a scripted human.
6. **Proof additions:** the HUMAN INTERVENTION block and the assistance label (S5).
7. **CLI:** `myco` opens the UI (TTY), `myco takeover` / `myco handback` / `myco handoff`
   aliases.

Done when:

- On the mock transport, a test drives: the agent proposes an irreversible save → hold card →
  approve → forwarded; and takeover → the agent's next action is held → hand-back `fixed-it` →
  held action dropped → the agent's next action runs. The run record carries both entries with
  pre/post hashes, and the label is `assisted`.
- The agent cannot reach the operator channel or the input path: boundary tests in the style of
  `test/handoff/boundary.test.ts` and the launch audit refuse a plan that names them.
- Every mock frame and record keeps `MOCK` / `MOCK · NOT EVIDENCE`. No control marks a run real.
- A UI or stream failure mid-takeover ends the attempt with a host cause, never an agent cause.
- gui-spec §11's checklist passes (screenshots, keyboard walk, tokens, perf, network off).
- The latency harness exists and the VM owner has recorded focus fps, input round trip and
  takeover latency on one local VM. The numbers are reported, not gated.

Depends on: `src/watch/server.ts`, `viewer/`, `src/handoff/` (broker, operator server,
snapshots), `src/policy/` (log, irreversible classifier), `run-trust.ts`. New: F1 to F5.

### P1: a canvas of nodes, with fork

Build: the **Canvas** view (S6) and pixel zoom (S7); the `branch` event (gui-spec §6.4,
proposal); fork and retry edges from recorded episodes first (offline), then live fork on the
Linux microVM backend; ≤ 10 live nodes with thumbnail streams; the dispute annotation (F6).

Done when: a recorded multi-step run with a retry renders as a parent with a retry branch and a
winner edge, deterministically (same input, same layout). On the Linux backend, `myco fork <run>
--from cpN` spawns a child node that appears on the canvas and can be co-driven like P0. Ten
mock nodes pan and zoom with only on-screen nodes subscribed. Fork latency is measured by the VM
owner and reported against §8.1.

Depends on: P0; a desktop fork in `DesktopBackend` (it has none today, `backend.ts:104-114`);
Track U snapshot restore (`linux-scale.md:78-99`); Track Q/episode format for recorded trees.

### P2: a fleet

Build: the **Fleet** view (S8) with grouping and totals; the ⚑ needs-you queue across runs
(vision priority 2); deep links from the queue into P0's co-drive view; the job board's run list
in the sidebar.

Done when: 100 or more desktops from `runFleet` (`src/desktops/fleet.ts:122`), mock first,
render without subscribing any stream at fleet zoom. Every open hold is reachable within two
clicks and resolvable from the queue. Totals recompute from the records, never from UI state.

Depends on: P1; track L fleet runner; track S schedules (for grouping); Track U density
(`linux-scale.md:374`: ≥ 32 desktops per host).

---

## 10. Open questions for Tiffany

1. **One app or two?** Proposal: the React viewer (`viewer/`) becomes the only product UI, with
   Now, Why, Proof, Canvas and Fleet; the plain watch page stays as a fallback. Yes or no?
2. **Take over by button only, or also by touching the desktop?** Proposal: button (or
   `Mod+Shift+T`) only; touch-to-take-over off by default.
3. **Stream technology for P0.** Options: RFB/VNC from the guest (what the Anthropic demo and E2B
   use), screenshot polling through `myco-rt observe`, or WebRTC. Proposal: RFB for P0, behind
   the operator channel, with a Tier 2 security review. Agree?
4. **Should the agent ever learn that a human is watching?** Proposal: no. Watching is passive.
   Only a takeover or a hold reaches the agent, as a code.
5. **Gate verdict dispute.** The gate's verdict cannot be overridden. Do you want the
   record-only "dispute" annotation at all, and in P0 or P1? Proposal: P1.
6. **Remote access.** The control channel is loopback only. Remote operators (and the vision's
   "mobile approvals") need authentication, which open core defers. Proposal: loopback only
   through M2; document SSH port forwarding.
7. **`myco` with no argument opens the UI** on a TTY, changing today's "help, exit 1". OK?
8. **Narrate-before-act hold** (§4.2). Ship the seam in P0 with the hold at 0 ms, or leave it out?
9. **Who signs off UI work now?** gui-spec names "outer loop (Grok Bot) on behalf of Tiffany"
   (`gui-spec.md:6`). Is that still the reviewer for UX PRs?
10. **P1 before a real fork exists.** Ship the canvas on recorded episodes (offline) first, and
    live fork when Track U lands?
11. **First-run target.** Is "under 2 minutes" measured from a clean machine with a cold
    `pnpm install`? This sandbox could not measure that (§7.3).
12. **The closed products.** Operator / ChatGPT agent, Devin, Manus and Figma could not be read
    here (egress blocked). Do you want a follow-up that checks those rows from a machine that can
    open them, before P0 starts?

---

## 11. gui-spec deviations needing sign-off

| # | Deviation | Why |
|---|---|---|
| D1 | A fourth and fifth mode, **Canvas** (`4`) and **Fleet** (`5`), beside Now / Why / Proof | Q3; gui-spec has three modes (`gui-spec.md:13-17`) |
| D2 | In Now mode the Inspector slot shows the **decision rail** | the hold card must sit beside the live frame |
| D3 | One new non-verdict colour token for the agent cursor overlay | gui-spec allows verdict colours only as accents (`gui-spec.md:57`); the cursor must not look like a verdict |
| D4 | Hold cards carry three buttons in one row, not a modal | gui-spec §5 bans modals for anything the Inspector can show; this keeps to it |
| D5 | Now mode and live streaming leave the "v1+ deferred" list (`gui-spec.md:371`) | P0 needs them |

## 12. Follow-ups (for the coordinator to file after review; none filed by this PR)

Each serves Track UX (M2 product surface); without it, P0 or P1 cannot be built.

- **F1** Operator-only frame stream and input channel for one desktop (Tier 2, security review).
- **F2** Handoff source `operator` and the `human-input` summary on the entry (Tier 2, schema).
- **F3** Agent-facing code for "a human took over; your held action was not run" (Tier 2).
- **F4** Narrate-before-act hold seam in the policed wrappers (Tier 2, actuator path).
- **F5** CLI: `myco` → UI on a TTY; `myco takeover`, `myco handback`, `myco handoff` aliases.
- **F6** `myco.human-annotation/1` dispute record, outside every gate and grader import graph
  (Tier 2, P1).
- **F7** Desktop fork in `DesktopBackend` plus the `branch` event (Track U, P1).
- **F8** Latency harness and the VM owner's measurement run (focus fps, input round trip,
  takeover, fork), under the VM lock, no model.
- **F9** Re-check the UNVERIFIED rows of §2.2 from a machine that can open those hosts.

/**
 * Track V slice 5b-2 (#1224): `myco plan run --agent real --live` from the shell, over the real
 * C1 guest connection (`c1ShellGuest`, src/planner/c1-guest.ts) and the policed C1 desktop.
 *
 * The shell path is `planRunProcess` with the seam `scripts/myco-plan.ts` passes:
 * `{ guest: c1ShellGuest(...).connect }`. Here `c1ShellGuest` runs its real code over a fake
 * shell (its `vssh` answers and its `ssh` child, which speaks MCP over in-memory streams) and a
 * fake transport (tunnel and agent client over an in-memory guest folder). The model is 5a's
 * shipped client over a canned stand-in for the Messages API. Every run goes through operator
 * approval, one policy guard per step, and the REAL gate over a temp evidence root.
 *
 * No live call, no network, no VM: `fetch` is stubbed to throw, test/setup/no-network.ts and
 * test/setup/no-ssh.ts guard this file, and the spawned entry-script tests give the child an
 * `ssh` and a `vssh` that only leave a marker file, which must stay absent.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createPlanner, PROMPT } from "../../src/baseline/planner.ts";
import { documentCsv } from "../../src/gate/calc-document.ts";
import { MS_SPEC } from "../../src/gate/multistep-demo.ts";
import {
  C1_GUEST_LOG_SCHEMA,
  C1_GUEST_RUN_ROOT,
  C1_READ_MAX_BYTES,
  c1GuestKey,
  c1GuestRunDir,
} from "../../src/planner/c1-desktop.ts";
import {
  C1_PLAN_CALC_PROFILE_XCU,
  C1_PLAN_LOG_LABEL,
  type C1GuestTransport,
  type C1PlanAgent,
  c1GuestShotPath,
  c1KeyVk,
  c1PlanProfileDir,
  c1PlanProfileXcu,
  c1ShellGuest,
} from "../../src/planner/c1-guest.ts";
import {
  HARNESS_FAULT_STAGE,
  HARNESS_FAULT_TEXT,
  LIVE_DESKTOP_UNAVAILABLE,
  PLAN_RUN_EXIT,
  PLAN_RUN_USAGE,
  type PlanRunLive,
  planRunMain,
  planRunProcess,
} from "../../src/planner/cli.ts";
import { liveModelClient } from "../../src/planner/live-agent.ts";
import { PLAN_SCHEMA } from "../../src/planner/plan.ts";
import {
  type ComputerUseModel,
  PLANNER_PROMPT,
  RealAgentRefused,
} from "../../src/planner/real-agent.ts";
import { PlanHarnessFault } from "../../src/planner/run.ts";
import { fakeClaude, okReply } from "../baseline/hcu-shell-live/helpers.ts";
import { STALE_AGENT_MANIFEST, testManifestHash } from "../helpers/agent-manifest.ts";
import {
  agentProcessAnswer,
  isAgentProcessRead,
  PINNED_AGENT_PROCESS_QUERY,
  PINNED_AGENT_START,
  r12GuestAnswer,
} from "../helpers/c1-agent-start.ts";
import { tempDir } from "../helpers/tmp.ts";
import { CALC_UI, fakeCalc } from "./fake-c1-calc.ts";
import { expectRunEndedEqualsTrace, readEventLines } from "./run-ended.ts";

// ---------------------------------------------------------------------------
// No live call
// ---------------------------------------------------------------------------

const network = vi.fn(() => {
  throw new Error("network access in a C1 guest test");
});
vi.stubGlobal("fetch", network);
for (const name of ["ANTHROPIC_API_KEY", "MYCO_ANTHROPIC_KEY_FILE", "MYCO_AGENT_TOKEN"])
  delete process.env[name];
process.env.MYCO_PLANNER_SEAL_STORE = tempDir("myco-plan-c1-guest-seals-");

afterAll(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";
const DUMMY = "dummy-value-for-tests-only";
const RUN_ID = "c1-run";
/** The guest's agent token, as the fake `vssh Get-Content` returns it. Never real. */
const TOKEN = "guest-agent-token-not-real-0123456789abcdef";
const REPO = join(import.meta.dirname, "..", "..");
/** #1354: the agent tree in this checkout (the run's, as on disk) and the script that deploys it. */
const AGENT_DIR = join(REPO, "agent");
const DEPLOY_SCRIPT = join(AGENT_DIR, "bootstrap", "deploy-to-vm.sh");

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => Buffer.from(text, "utf8");

// ---------------------------------------------------------------------------
// The plan: two Calc steps, the second after the first (as test/planner/c1-desktop.test.ts)
// ---------------------------------------------------------------------------

const QTY_SEED = "probe-seed";
const QTY_EDIT = { rowKey: "EMP-0003", column: "qty", newValue: "4242" };
const QTY_FILE = "sheets/qty.csv";
const STEPS_FILE = "sheets/steps.csv";
const FIXTURE_FILE = "fixture.csv";
const QTY_PRISTINE = utf8(documentCsv(QTY_SEED, []));
const QTY_DONE = utf8(documentCsv(QTY_SEED, [QTY_EDIT]));
const STEPS_PRISTINE = utf8(documentCsv(MS_SPEC.fixtureSeed, []));
const STEPS_DONE = utf8(documentCsv(MS_SPEC.fixtureSeed, MS_SPEC.steps));

const QTY_STEP = {
  id: "edit-qty",
  instruction: "Set the qty of EMP-0003 to 4242 and save the sheet in place.",
  dependsOn: [] as string[],
  doneCheck: {
    family: "calc-record-edit",
    stateFile: QTY_FILE,
    spec: {
      fixtureSeed: QTY_SEED,
      ...QTY_EDIT,
      fixtureFile: FIXTURE_FILE,
      fixtureSha256: sha256(QTY_PRISTINE),
    },
  },
};
const STEPS_STEP = {
  id: "edit-steps",
  instruction: "Make the three staff edits and save the sheet in place.",
  dependsOn: ["edit-qty"],
  doneCheck: { family: "calc-multi-step", stateFile: STEPS_FILE, spec: MS_SPEC },
};
const PLAN = { schema: PLAN_SCHEMA, steps: [QTY_STEP, STEPS_STEP] };
const STATE: Record<string, { pristine: Buffer; done: Buffer }> = {
  [QTY_FILE]: { pristine: QTY_PRISTINE, done: QTY_DONE },
  [STEPS_FILE]: { pristine: STEPS_PRISTINE, done: STEPS_DONE },
  [FIXTURE_FILE]: { pristine: QTY_PRISTINE, done: QTY_DONE },
};
const guestPath = (rel: string) => `C:\\myco\\plan-runs\\${RUN_ID}\\${rel.split("/").join("\\")}`;

// ---------------------------------------------------------------------------
// The canned model (5a's shipped client over a stand-in Messages API)
// ---------------------------------------------------------------------------

const reply = {
  click: () => JSON.stringify({ tool: "click", arguments: { x: 480, y: 120 } }),
  key: (key: string) => JSON.stringify({ tool: "press_key", arguments: { x: 480, y: 120, key } }),
  type: (text: string) =>
    JSON.stringify({ tool: "type_text", arguments: { x: 480, y: 120, text } }),
  done: JSON.stringify({ claim: "done" }),
};
const EDIT = [reply.click(), reply.type("4242"), reply.key("ctrl+s"), reply.done];

function canned(replies: readonly string[]) {
  let next = 0;
  // `bodies`: every request body the model was sent (#1406: what is agent-facing).
  const state = { messages: 0, keys: [] as string[], bodies: [] as string[] };
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    state.bodies.push(String(init?.body ?? ""));
    if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: 1500 });
    state.messages += 1;
    const text = replies[next] ?? JSON.stringify({ claim: "failure" });
    next += 1;
    return Response.json({
      content: [{ type: "text", text }],
      usage: { input_tokens: 1500, output_tokens: 100 },
      stop_reason: "end_turn",
    });
  }) as typeof fetch;
  return {
    state,
    client: (key: string): ComputerUseModel => {
      state.keys.push(key);
      return liveModelClient(key, request);
    },
  };
}

// ---------------------------------------------------------------------------
// The fake guest: a shell (vssh answers, an MCP-speaking ssh child) and a transport
// ---------------------------------------------------------------------------

const CALC_WINDOWS = JSON.stringify({
  windows: [
    { app_name: "explorer.exe", title: "Desktop", pid: 10, window_id: 1 },
    { app_name: "soffice.bin", title: "qty.csv - LibreOffice Calc", pid: 4242, window_id: 77 },
  ],
});

interface FakeOptions {
  /** The Cua driver status the guest answers. */
  readonly driver?: string;
  /** What a Save leaves in the open document. Default: the edit done right, once typed. */
  readonly saved?: (doc: string, typed: boolean) => Buffer;
  /** Corrupt the staged working copy on the guest. */
  readonly badStaging?: boolean;
  /** Calc never sees the harness's profile: its format warning stays on (`fakeCalc`). */
  readonly ignoreProfile?: boolean;
  /** Corrupt the Calc profile written on the guest (not the working copy). */
  readonly badProfile?: boolean;
  /**
   * The Calc profile lands at its full length with one byte changed (the `W` of
   * `WarnAlienFormat` lower-cased), so only a byte-for-byte read-back can tell.
   */
  readonly profileOneByte?: boolean;
  /** Calc never answers over UNO, whatever it was launched with. */
  readonly unoNeverReady?: boolean;
  /** The per-action `is_modified` read fails (UNO readiness still answers). */
  readonly unoModifiedFails?: boolean;
  /**
   * The per-action `is_modified` read answers this instead of the deployed `{call, value}`
   * (an off-shape answer, or the host shape `{is_modified}`).
   */
  readonly unoModifiedAnswer?: (modified: boolean) => unknown;
  /** Cua delivers `type_text`, but nothing of it reaches Calc's document (#1339 hypothesis 2). */
  readonly typingLost?: boolean;
  /** Cua delivers `press_key`, but nothing of it reaches Calc (#1339: the chord lost). */
  readonly keysLost?: boolean;
  /**
   * #1344 (run c1-live-001-r7): Cua refuses every background `press_key` on Calc's window
   * (`background_unavailable`, as the 2026-11-23 probe captured it), so each key goes through
   * the foreground escalation. `faithful`: the foreground key reaches Calc as sent. `drop-mods`:
   * it reaches Calc without its modifiers (Ctrl+S arrives as `s`), the r7 hypothesis 1 the
   * repo cannot rule out; a plain key (Enter) is unaffected.
   */
  readonly cuaKeys?: "faithful" | "drop-mods";
  /**
   * #1406: with `cuaKeys`, the foreground `press_key` is refused with a code off the closed list
   * and an error text (a Cua build newer than the list). Nothing reaches Calc.
   */
  readonly cuaUnlisted?: "refused" | "stalled";
  /** #1406 (#1408 round 1 B1): Cua refuses every `list_windows`, with a code off the list. */
  readonly listWindowsRefused?: boolean;
  /**
   * #1350 (run c1-live-001-r8): another top-level window covers Calc and holds the foreground
   * from the start: myco-agent's own `python.exe` console (`console`, as r8's guest read found
   * it, pid 5616 at 7,0 over Calc), or another app's window (`other-app`). Background input
   * still reaches Calc by its handle, but a foreground key goes to whichever window holds the
   * foreground when it arrives, as SendInput does: Cua's own raise is not modelled (the repo
   * cannot see it), so Cua leaves the foreground where it was.
   */
  readonly cover?: "console" | "other-app";
  /**
   * How myco-agent's `foreground` op answers (#1350). `ok` (the default): it raises the window
   * it is named by handle, unless Calc's own dialog is up (Windows then activates the dialog).
   * `stuck`: the raise has no effect and the cover keeps the foreground. `unknown-op`: the
   * guest runs an agent that predates the op (`UNKNOWN_OP`). `no-window`: the agent finds no
   * window of Calc's pid under the handle (`OP_FAILED`).
   */
  readonly raise?: "ok" | "stuck" | "unknown-op" | "no-window";
  /**
   * Calc's write lands late: the guest shows it (bytes and the cleared modified flag) only from
   * this many reads of the file on, as a Save still running when Cua answers would.
   */
  readonly lateWrite?: number;
  /**
   * The agent's `kill` of `soffice` fails from its `fromCall`-th call on (two calls per step):
   * it throws, or it answers the agent's own `errors` (a kill it could not complete), or
   * (`partial`) it answers as `windows_backend.py` does when some pids died and some survived:
   * the dead pids in `killed` and the survivors in `errors`, in the same answer.
   */
  readonly killFails?: {
    readonly mode: "throws" | "errors" | "partial";
    readonly fromCall: number;
  };
  /**
   * #1354 (run c1-live-001-r9): the myco-agent that answers the ping. `deployed` (the default):
   * the run's per-run deploy replaced the snapshot's agent, so it answers with the manifest
   * hash of the tree the deploy copied (and, with no deploy, the snapshot's stale hash, as
   * main's runs met it). `stale`: an agent whose code differs from the run's checkout answers
   * whatever the deploy did (it survived the deploy). `no-hash`: an agent that predates the
   * hash answers no `agent_manifest`. `garbled`: it answers a value that is not a hash.
   */
  readonly guestAgent?: "deployed" | "stale" | "no-hash" | "garbled";
  /** #1354: the per-run deploy of the agent in the run's checkout fails. */
  readonly deployFails?: boolean;
  /**
   * #1365 (run c1-live-001-r11): how many myco-agent trees survive the deploy's stop (default
   * 0), and how many the agent start leaves running (default 1, two when a start was doubled).
   * `processRead`: the guest's read of the agent processes fails (`throws`) or answers
   * something that is not the read (`garbled`).
   */
  readonly survivors?: number;
  readonly startedAgents?: number;
  readonly processRead?: "throws" | "garbled";
  /**
   * #1367 round 1, B1: only the read after the ping (`agent-unique`) fails (`throws`) or
   * answers something that is not the read (`garbled`); the read after the stop answers.
   */
  readonly processReadAfterPing?: "throws" | "garbled";
  /**
   * #1392 (C1 r12): the guest is shaped like r12's (LibreOffice's stub 3976 and its
   * `python-core` child 4152, every argument quoted, the child listening) and answers whatever
   * process read it is sent, by that read's own match.
   */
  readonly r12?: boolean;
  /**
   * #1359 (run c1-live-001-r10): myco-agent's key trace (`key_trace`), its `active_cell` read and
   * its saved screenshot. `hook` (the run's own agent): the trace sees each foreground key as
   * `SendInput` delivers it to the guest's input system: its modifiers down, the key down and
   * up, the modifiers up, every event injected; with `cuaKeys: "drop-mods"` only the bare key.
   * `posted`: the trace sees no event (a key posted to the window, which a low-level hook does
   * not see). Off (the default): an agent without the ops, so every probe fails and the
   * guest log keeps an unreadable trace.
   */
  readonly keyTrace?: "hook" | "posted";
  /** #1359: the modifiers the guest reports held before and after the key (a stuck modifier). */
  readonly stuckMods?: readonly string[];
  /** The one guest set-up stage that fails (each with an error text that names a path). */
  readonly failAt?:
    | "agent-start"
    | "token"
    | "tunnel"
    | "ping"
    | "cleanup"
    | "launch"
    | "window"
    | "mcp"
    | "channel";
}

/** The error text every injected failure carries: it must never reach the trace or a stream. */
const LEAKY = "failed at C:\\Users\\operator\\secret-path";
/** #1344 rule 3: UIA control type ids the fake agent's focus reading answers (Edit, DataItem). */
const FOCUS_EDIT = 50004;
const FOCUS_CELL = 50029;
/** #1406: Cua's message on a refused `list_windows` (operator-only, like any Cua note). */
const LIST_WINDOWS_REFUSAL_TEXT = "list_windows: window enumeration denied by session policy";
/** #1406: Cua's message on an unlisted refusal (operator-only: the guest log, never the model). */
const CUA_REFUSAL_TEXT = "press_key: modifier combo rejected by the\tforeground injector";

/**
 * #1344 (key probe 3, 2026-12-17): the key Cua's `press_key` delivers, by its schema: `key` is ONE
 * key name and the modifiers come only from `modifiers`. A `key` holding a whole chord
 * (`ctrl+s`, as main sent it) delivers its last part with no modifier: probe 3's foreground
 * Ctrl+S typed a plain `s` into the cell. Cua's `return` is Enter. Answered as the chord the fake
 * Calc reads (`ctrl+s`, `enter`); `dropMods` drops the `modifiers` too (r7's hypothesis 1).
 */
function cuaDelivered(args: Record<string, unknown>, dropMods = false): string {
  const raw = String(args.key);
  const last = raw.includes("+") ? (raw.split("+").at(-1) ?? raw) : raw;
  const key = last === "return" ? "enter" : last;
  const mods = !dropMods && Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
  return [...mods, key].join("+");
}

function fakeGuestHost(vmDir: string, options: FakeOptions = {}) {
  const vssh = join(vmDir, "scripts", "vssh");
  /** Every call the guest connection made, in order, with the arguments it made it with. */
  const log: unknown[][] = [];
  const logLines: string[] = [];
  const files = new Map<string, Buffer>();
  const mcpActions: { name: string; args: Record<string, unknown> }[] = [];
  let textImportDialog = false;
  let kills = 0;
  const tokens: string[] = [];
  /** #1354: the manifest hash of the agent tree the per-run deploy copied, once it has. */
  let deployed: string | undefined;
  /** #1365: the myco-agent trees running on the guest (the snapshot's own, before the deploy). */
  let agents = 1;
  /** #1367 round 1, B1: how many process reads the guest has answered so far. */
  let processReads = 0;
  /** #1350: the windows on the guest's desktop, by handle, and which holds the foreground. */
  const COVERS = {
    console: { app_name: "python.exe", title: "python.exe", pid: 5616, window_id: 90 },
    "other-app": { app_name: "notepad.exe", title: "notes.txt - Notepad", pid: 700, window_id: 91 },
  } as const;
  const CLASS: Record<number, string> = {
    77: "SALFRAME",
    78: "SALSUBFRAME",
    90: "ConsoleWindowClass",
    91: "Notepad",
  };
  const PID: Record<number, number> = { 77: 4242, 78: 4242, 90: 5616, 91: 700 };
  const cover = options.cover === undefined ? undefined : COVERS[options.cover];
  let foreground = cover?.window_id ?? 77;
  /** Each foreground key as it arrived, and the window (by handle) that held the foreground. */
  const foregroundKeys: { key: string; to: number }[] = [];
  /** #1359: the running key trace (the watched virtual-key code and the events it saw). */
  let tracing: { vk: number; events: { key: string; down: boolean; injected: boolean }[] } | null =
    null;
  const FAKE_VK: Record<string, number> = { enter: 0x0d, escape: 0x1b, tab: 0x09 };
  const MOD_NAME: Record<string, string> = { ctrl: "ctrl", control: "ctrl", shift: "shift" };
  /** The events a `SendInput` of `key` gives the guest's input system, as the hook names them. */
  const injectedEvents = (key: string) => {
    if (tracing === null || options.keyTrace !== "hook") return;
    const parts = key.split("+");
    const raw = parts.pop() ?? "";
    const last = raw.toLowerCase();
    const vk = /^[a-z]$/.test(last) ? last.toUpperCase().charCodeAt(0) : (FAKE_VK[last] ?? 0);
    const mods = parts.map((m) => MOD_NAME[m.toLowerCase()] ?? "other");
    // #1361 round 3 (F2): a capital letter needs Shift, which a faithful delivery holds down
    // with it; `drop-mods` drops it, as it drops a named modifier.
    if (/^[A-Z]$/.test(raw) && options.cuaKeys !== "drop-mods" && !mods.includes("shift"))
      mods.push("shift");
    const ev = (k: string, down: boolean) => ({ key: k, down, injected: true });
    const own = vk === tracing.vk ? "key" : "other";
    tracing.events.push(
      ...mods.map((m) => ev(m, true)),
      ev(own, true),
      ev(own, false),
      ...[...mods].reverse().map((m) => ev(m, false)),
    );
  };

  const saved =
    options.saved ??
    ((doc: string, wasTyped: boolean) => {
      const rel = Object.keys(STATE).find((r) => guestPath(r) === doc);
      const state = STATE[rel ?? ""];
      if (state === undefined) throw new Error("no such working copy");
      return wasTyped ? state.done : state.pristine;
    });
  // Calc, as far as Save goes (#1224 c1-live-001-r5): it reads the profile the harness wrote,
  // and a Save on a `.csv` with the format warning on stops at the Keep Current Format prompt.
  let late: { path: string; bytes: Buffer; reads: number } | undefined;
  const calc = fakeCalc({
    readFile: (path) => files.get(path),
    write: (path, bytes) => {
      if (options.lateWrite !== undefined) late = { path, bytes, reads: options.lateWrite };
      else files.set(path, bytes);
    },
    saved,
    ignoreProfile: options.ignoreProfile === true,
  });

  function mcpChild() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    createInterface({ input: stdin }).on("line", (line) => {
      const msg = JSON.parse(line) as {
        id?: number;
        method: string;
        params?: { name: string; arguments: Record<string, unknown> };
      };
      if (msg.id === undefined) return;
      let result: unknown;
      if (msg.method === "initialize")
        result = { protocolVersion: options.failAt === "channel" ? "1999-01-01" : "2025-11-25" };
      else if (msg.params?.name === "get_window_state")
        result = { content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] };
      else if (msg.params?.name === "list_windows" && options.listWindowsRefused === true)
        result = {
          isError: true,
          content: [{ type: "text", text: LIST_WINDOWS_REFUSAL_TEXT }],
          structuredContent: { code: "session_enum_denied" },
        };
      else if (msg.params?.name === "list_windows") {
        // Cua's window list: Calc's document window, a desktop window, and Calc's format
        // prompt as a second Calc window while it is open.
        const windows = [
          // #1350: a covering window is listed first, as the top of the z-order.
          ...(cover === undefined ? [] : [cover]),
          { app_name: "explorer.exe", title: "Desktop", pid: 10, window_id: 1 },
          {
            app_name: "soffice.bin",
            title: "qty.csv - LibreOffice Calc",
            pid: 4242,
            window_id: 77,
          },
          ...(calc.promptOpen
            ? [{ app_name: "soffice.bin", title: "Keep current format", pid: 4242, window_id: 78 }]
            : []),
        ];
        result = { structuredContent: { windows } };
      } else if (
        msg.params !== undefined &&
        options.cuaKeys !== undefined &&
        msg.params.name === "press_key"
      ) {
        const { name, arguments: args } = msg.params;
        mcpActions.push({ name, args });
        if (args.delivery_mode !== "foreground")
          result = {
            isError: true,
            structuredContent: {
              code: "background_unavailable",
              effect: "refused",
              event_kind: "key_combo",
              target_class: "SALFRAME",
              escalation: { recommended: "foreground" },
            },
          };
        else if (options.cuaUnlisted !== undefined)
          // `refused`: Cua states a refusal (routing-refused). `stalled`: an error with no
          // refusal signifier, read as `delivered-stalled`, so the run goes on to the model.
          result = {
            isError: true,
            structuredContent: {
              code: "Modifier_Combo_Rejected",
              ...(options.cuaUnlisted === "refused" ? { effect: "refused" } : {}),
            },
            content: [{ type: "text", text: CUA_REFUSAL_TEXT }],
          };
        else {
          const reached = cuaDelivered(args, options.cuaKeys === "drop-mods");
          // #1350: a foreground key goes to the window holding the foreground.
          foregroundKeys.push({ key: reached, to: foreground });
          // #1359: the guest's key trace sees what reached its input system.
          injectedEvents(reached);
          // A key that went to the cover is lost: Calc never sees it.
          if (PID[foreground] === 4242 && options.keysLost !== true)
            calc.act(name, { ...args, key: reached });
          result = { structuredContent: { effect: "unverifiable" } };
        }
      } else if (msg.params !== undefined) {
        const { name, arguments: args } = msg.params;
        mcpActions.push({ name, args });
        // #1339: the typed text (hypothesis 2), or the chord, never reaches Calc.
        const lost =
          (options.typingLost === true && name === "type_text") ||
          (options.keysLost === true && name === "press_key");
        if (!lost)
          calc.act(name, name === "press_key" ? { ...args, key: cuaDelivered(args) } : args);
        result = { structuredContent: { effect: "unverifiable" } };
      }
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
    });
    return {
      stdin,
      stdout,
      kill() {
        log.push(["mcp.kill"]);
        stdin.end();
        stdout.end();
        if (options.failAt === "cleanup") throw new Error(LEAKY);
        return true;
      },
    };
  }

  const shell = {
    execFileSync(...args: unknown[]) {
      log.push(["execFileSync", ...args]);
      const [file, argv] = args as [string, string[]];
      // #1354: the per-run deploy (`deploy-to-vm.sh --agent-only <agent dir>`).
      if (file === "bash" && argv[0] === DEPLOY_SCRIPT) {
        if (options.deployFails === true) throw new Error(LEAKY);
        // The deploy's stop: every agent ends, unless some survive it (#1365).
        agents = options.survivors ?? 0;
        deployed = testManifestHash(join(argv[2] ?? "", "myco_agent"));
        return "DEPLOY OK (agent only)\n";
      }
      if (file !== vssh) throw new Error("only vssh is answered");
      const command = argv[0] ?? "";
      if (command === "C:\\myco\\bin\\cua-driver.exe status")
        return options.driver ?? "Cua Driver daemon is running\n";
      if (command.startsWith("& powershell")) {
        if (options.failAt === "agent-start") throw new Error(LEAKY);
        agents += options.startedAgents ?? 1;
        return Buffer.from("");
      }
      // #1392: r12's guest answers the read it is sent, by that read's own match.
      if (options.r12 === true && isAgentProcessRead(command))
        return r12GuestAnswer(command, agents > 0);
      // #1365: the guest's read of its myco-agent processes and port listeners.
      if (command === PINNED_AGENT_PROCESS_QUERY) {
        processReads += 1;
        if (options.processRead === "throws") throw new Error(LEAKY);
        if (options.processRead === "garbled") return `${LEAKY}\r\n`;
        // The run reads twice: after the deploy's stop, then after the ping (#1367 round 1, B1).
        if (processReads >= 2) {
          if (options.processReadAfterPing === "throws") throw new Error(LEAKY);
          if (options.processReadAfterPing === "garbled") return `${LEAKY}\r\n`;
        }
        return agentProcessAnswer(agents);
      }
      if (command === "Get-Content C:\\ProgramData\\Myco\\agent.token") {
        if (options.failAt === "token") throw new Error(LEAKY);
        return `${TOKEN}\r\n`;
      }
      if (command === "C:\\myco\\bin\\cua-driver.exe call list_windows '{}'")
        return options.failAt === "window" ? JSON.stringify({ windows: [] }) : CALC_WINDOWS;
      throw new Error("unexpected guest command");
    },
    spawn(...args: unknown[]) {
      log.push(["spawn", ...args]);
      // A child with no stdio: the Cua MCP channel cannot open.
      if (options.failAt === "mcp") return { kill: () => true } as never;
      return mcpChild() as never;
    },
    async sleep(ms: number) {
      log.push(["sleep", ms]);
    },
    log: (...args: unknown[]) => logLines.push(args.map(String).join(" ")),
  };

  const client: C1PlanAgent = {
    async ping() {
      log.push(["ping"]);
      if (options.failAt === "ping") throw new Error(LEAKY);
      const agent = options.guestAgent ?? "deployed";
      if (agent === "no-hash") return { agent_version: "0.1.0", backend: "windows" };
      if (agent === "garbled") return { backend: "windows", agent_manifest: LEAKY };
      const reported =
        agent === "stale" ? STALE_AGENT_MANIFEST : (deployed ?? STALE_AGENT_MANIFEST);
      return { agent_version: "0.1.0", backend: "windows", agent_manifest: reported };
    },
    async launch(argv: string[]) {
      log.push(["launch", argv]);
      if (options.failAt === "launch") throw new Error(LEAKY);
      // The document is soffice's last argument; Calc reads its profile as it starts.
      calc.launch(argv);
      // As LibreOffice does (run c1-live-001-r2): a `.csv` opened without an input filter stops
      // at the "Text Import" dialog, so the UNO socket never answers.
      textImportDialog =
        /\.csv$/i.test(calc.open ?? "") && !argv.some((a) => a.startsWith("--infilter=CSV:"));
      return {} as never;
    },
    async unoEval(params: unknown) {
      log.push(["unoEval", params]);
      if (textImportDialog || options.unoNeverReady)
        throw new Error("UNO socket not answering at C:\\Users\\operator\\secret");
      // #1359: `uno_eval active_cell` (the run's own agent only): kind, length and digest.
      if ((params as { call?: unknown }).call === "active_cell") {
        if (options.keyTrace === undefined) throw new Error(`BAD_REQUEST uno call ${LEAKY}`);
        // #1344 rule 3: and a digest of the cell's address (Enter and Tab move it). #1410: the
        // cell an undo reverted reads empty.
        const reverted = calc.reverted;
        return {
          call: "active_cell",
          kind: reverted ? "empty" : "text",
          length: reverted ? 0 : 4,
          digest: sha256(reverted ? "" : "4242"),
          address: sha256(`cell-${calc.cursor}`),
        };
      }
      // `uno_eval is_modified`, as `windows_backend.py` answers it: the open document's flag.
      if ((params as { call?: unknown }).call === "is_modified") {
        if (options.unoModifiedFails === true) throw new Error(LEAKY);
        // A write still landing leaves the flag set until it has.
        const modified = calc.modified || late !== undefined;
        if (options.unoModifiedAnswer !== undefined) return options.unoModifiedAnswer(modified);
        return { call: "is_modified", value: modified };
      }
      return "x";
    },
    async kill(params: unknown) {
      log.push(["kill", params]);
      kills += 1;
      if (options.killFails !== undefined && kills >= options.killFails.fromCall) {
        if (options.killFails.mode === "throws") throw new Error(LEAKY);
        if (options.killFails.mode === "partial")
          return { killed: [4242], errors: [`taskkill ... survivors=[4243]: ${LEAKY}`] };
        return { killed: [], errors: [`taskkill exited 1: ${LEAKY}`] };
      }
      return { killed: [], errors: [] };
    },
    // #1350: myco-agent's `foreground` op. Named a window, it raises that window by its handle
    // and answers the window that holds the foreground afterwards; named none, it only reads.
    async foreground(params: { hwnd?: number; pid?: number }) {
      log.push(["foreground", { ...params }]);
      if (options.raise === "unknown-op") throw new Error(`UNKNOWN_OP foreground ${LEAKY}`);
      if (params.hwnd !== undefined) {
        if (options.raise === "no-window" || PID[params.hwnd] !== params.pid)
          throw new Error(`OP_FAILED no window ${LEAKY}`);
        // Windows activates Calc's modal dialog when its owner frame is raised.
        if (options.raise !== "stuck") foreground = calc.promptOpen ? 78 : params.hwnd;
      }
      return {
        hwnd: foreground,
        pid: PID[foreground],
        class: CLASS[foreground],
        raised: params.hwnd === undefined ? null : foreground === params.hwnd,
      };
    },
    // #1359: myco-agent's key trace and saved screenshot (only with `keyTrace`; otherwise the
    // agent predates them).
    async keyTrace(params: { phase: string; vk?: number }) {
      log.push(["keyTrace", { ...params }]);
      if (options.keyTrace === undefined) throw new Error(`UNKNOWN_OP key_trace ${LEAKY}`);
      const mods = options.stuckMods ?? [];
      // #1344 rule 3: the UIA control type of the focused element: the cell editor (Edit,
      // 50004) while an edit is pending, else the grid's cell (DataItem, 50029).
      const focus = calc.editing ? FOCUS_EDIT : FOCUS_CELL;
      if (params.phase === "start") {
        tracing = { vk: params.vk ?? 0, events: [] };
        return { mods_down: mods, caret: false, focus };
      }
      const events = tracing?.events ?? [];
      tracing = null;
      return { events, overflow: 0, mods_down: mods, caret: false, focus };
    },
    async screenshotTo(path: string) {
      log.push(["screenshotTo", path]);
      if (options.keyTrace === undefined) throw new Error(`BAD_REQUEST save_to ${LEAKY}`);
      return { path, bytes: 4 };
    },
    async writeFile(path: string, data: Buffer) {
      log.push(["writeFile", path, sha256(data)]);
      const isProfile = path.endsWith("\\registrymodifications.xcu");
      const garble = isProfile ? options.badProfile === true : options.badStaging === true;
      const landed = garble ? utf8("garbled") : Buffer.from(data);
      if (isProfile && options.profileOneByte === true) {
        const at = landed.indexOf("WarnAlienFormat");
        if (at < 0) throw new Error("the profile names no WarnAlienFormat to change");
        landed[at] = "w".charCodeAt(0);
      }
      files.set(path, landed);
      return data.length;
    },
    async readFile(path: string) {
      log.push(["readFile", path]);
      if (late !== undefined && late.path === path) {
        late.reads -= 1;
        if (late.reads <= 0) {
          files.set(late.path, late.bytes);
          late = undefined;
        }
      }
      const bytes = files.get(path);
      if (bytes === undefined) throw new Error("no such guest file");
      return Buffer.from(bytes);
    },
  } as unknown as C1PlanAgent;

  const transport: C1GuestTransport = {
    newTunnel(opts) {
      log.push(["newTunnel", { ...opts }]);
      return {
        async start() {
          log.push(["tunnel.start"]);
          if (options.failAt === "tunnel") throw new Error(LEAKY);
        },
        async stop() {
          log.push(["tunnel.stop"]);
        },
      } as never;
    },
    overTunnel(_tunnel, config) {
      tokens.push(config.token);
      log.push(["overTunnel"]);
      return client;
    },
  };

  const guest = c1ShellGuest({
    shell,
    transport,
    now: (() => {
      let t = 0;
      return () => (t += 100);
    })(),
  });
  return { guest, log, logLines, files, mcpActions, tokens, vssh, calc, foregroundKeys };
}

// ---------------------------------------------------------------------------
// The workspace and the command
// ---------------------------------------------------------------------------

const POLICY = {
  schema: "myco.policy-config/1",
  policies: [
    { id: "keep-original", kind: "no-overwrite-original", effect: "deny" },
    { id: "run-dir-only", kind: "write-scope", effect: "deny" },
    { id: "at-most-5", kind: "destructive-limit", effect: "deny", max: 5 },
  ],
};

function put(root: string, rel: string, content: string | Uint8Array): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function workspace(plan: unknown = PLAN, policy: unknown = POLICY) {
  const work = tempDir("myco-plan-c1-guest-");
  const evidenceRoot = tempDir("myco-plan-c1-guest-evidence-");
  for (const [rel, { pristine }] of Object.entries(STATE))
    put(evidenceRoot, join(RUN_ID, rel), pristine);
  const marker = join(work, "ran-a-guest-command");
  // The VM folder: a vssh and an ssh_config. The vssh only leaves a marker; it must never run.
  put(work, "vm/scripts/vssh", `#!/bin/sh\necho vssh >> "${marker}"\nexit 99\n`);
  chmodSync(join(work, "vm", "scripts", "vssh"), 0o755);
  put(work, "vm/ssh_config", "Host myco-win11\n");
  return {
    work,
    evidenceRoot,
    marker,
    vmDir: join(work, "vm"),
    planFile: put(work, "plan.json", JSON.stringify(plan)),
    secretsFile: put(work, "secrets/anthropic.env", `ANTHROPIC_API_KEY=${DUMMY}\n`),
    policyFile: put(work, "host/policy.json", JSON.stringify(policy)),
    out: tempDir("myco-plan-c1-guest-out-"),
  };
}
type Workspace = ReturnType<typeof workspace>;

const liveArgs = (
  ws: Workspace,
  extra: { guestVm?: string | null; policy?: string | null } = {},
) => [
  "--agent",
  "real",
  "--agent-kind",
  KIND,
  "--model",
  MODEL,
  "--live",
  "--secrets-file",
  ws.secretsFile,
  "--spend-cap-usd",
  "1",
  ...(extra.policy === null ? [] : ["--policy-config", extra.policy ?? ws.policyFile]),
  ...(extra.guestVm === null ? [] : ["--guest-vm", extra.guestVm ?? ws.vmDir]),
];

let traces = 0;
const sink = (append: (t: string) => void) =>
  ({
    write(t: string) {
      append(t);
      return true;
    },
  }) as unknown as NodeJS.WritableStream;

/** The shell path: `planRunProcess` with the seam scripts/myco-plan.ts passes. */
async function shellRun(ws: Workspace, agentArgs: readonly string[], live: PlanRunLive) {
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  let stdout = "";
  let stderr = "";
  const proc: Parameters<typeof planRunProcess>[1] = {
    stdout: sink((t) => {
      stdout += t;
    }),
    stderr: sink((t) => {
      stderr += t;
    }),
  };
  await planRunProcess(
    [
      "run",
      "--plan",
      ws.planFile,
      "--evidence-root",
      ws.evidenceRoot,
      "--run",
      RUN_ID,
      ...agentArgs,
      "--approve-all",
      "--trace",
      traceFile,
      "--first-run",
    ],
    proc,
    live,
  );
  return {
    code: proc.exitCode,
    stdout,
    stderr,
    trace: stdout === "" ? null : JSON.parse(stdout),
    traceFile,
    traceText: existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "",
  };
}

async function liveShell(
  ws: Workspace,
  replies: readonly string[],
  options: FakeOptions = {},
  extra: Parameters<typeof liveArgs>[1] = {},
) {
  const host = fakeGuestHost(ws.vmDir, options);
  const model = canned(replies);
  const r = await shellRun(ws, liveArgs(ws, extra), {
    guest: host.guest.connect,
    // #1354: the run's agent identity, for the trace (as scripts/myco-plan.ts passes it).
    agentIdentity: host.guest.agentIdentity,
    client: model.client,
  });
  await host.guest.close();
  return { ...r, host, model };
}

const onDisk = (ws: Workspace, rel: string) => readFileSync(join(ws.evidenceRoot, RUN_ID, rel));

/**
 * A run halted by a guest set-up fault (CLAUDE.md section 6; #1224 c1-live-001-r2): exit 11
 * HARNESS_HALT, no outcome, the stage's closed code with fixed text, no model call, no gate call.
 */
function expectSetupHalt(r: Awaited<ReturnType<typeof liveShell>>, code: string) {
  expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
  expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
  expect(r.trace.outcome).toBeNull();
  expect(r.trace.refusal).toEqual({
    stage: HARNESS_FAULT_STAGE,
    code,
    stepId: "edit-qty",
    detail: HARNESS_FAULT_TEXT,
  });
  expect(r.model.state.messages).toBe(0);
}

// ---------------------------------------------------------------------------
// Acceptance: the shell path, end to end, on the fake guest
// ---------------------------------------------------------------------------

describe("--live from the shell runs on the real guest connection (fake transport)", () => {
  it("a correct Calc edit on each step: ALL_VERIFIED through the real gate, with the sweep's guest set-up", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(r.trace.verified).toEqual(["edit-qty", "edit-steps"]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_DONE);
    expect(onDisk(ws, STEPS_FILE)).toEqual(STEPS_DONE);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
    // Every action was judged by the step's guard and reached Calc through Cua.
    expect(
      r.trace.agent.policy.map((p: { entries: { code: string }[] }) =>
        p.entries.map((e) => e.code),
      ),
    ).toEqual([
      ["POLICY_ALLOWED", "POLICY_ALLOWED", "POLICY_ALLOWED"],
      ["POLICY_ALLOWED", "POLICY_ALLOWED", "POLICY_ALLOWED"],
    ]);
    expect(r.host.mcpActions.map((a) => [a.name, a.args.pid, a.args.window_id])).toEqual([
      ["click", 4242, 77],
      ["type_text", 4242, 77],
      ["press_key", 4242, 77],
      ["click", 4242, 77],
      ["type_text", 4242, 77],
      ["press_key", 4242, 77],
    ]);

    // The guest set-up, in order: once per run the sweep's driver check, agent start, token
    // read, tunnel and ping; then per step: Calc ended, the working copy staged and read back,
    // Calc launched on it, its window, UNO readiness, the Cua channel; and reads after actions.
    const vssh = (command: string, opts: object) => ["execFileSync", r.host.vssh, [command], opts];
    const guestOpts = { encoding: "utf8", timeout: 150_000 };
    const list = vssh("C:\\myco\\bin\\cua-driver.exe call list_windows '{}'", {
      input: "",
      encoding: "utf8",
      timeout: 150_000,
    });
    // Both working copies are `.csv`: the sweep's argv plus the R1 CSV import filter before the
    // document (#1224 c1-live-001-r2), on the same UNO port 2002, and the plan run's own Calc
    // profile (#1224 c1-live-001-r5: the format warning off, so a Save writes the copy).
    const soffice = (doc: string) => [
      "launch",
      [
        "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
        "--accept=socket,host=127.0.0.1,port=2002;urp;",
        "--norestore",
        "--nologo",
        `-env:UserInstallation=file:///C:/myco/plan-profiles/${RUN_ID}`,
        "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true",
        doc,
      ],
    ];
    const profile = `C:\\myco\\plan-profiles\\${RUN_ID}\\user\\registrymodifications.xcu`;
    const profileBytes = r.host.files.get(profile);
    expect(profileBytes).toBeDefined();
    const mcp = [
      "spawn",
      "ssh",
      [
        "-F",
        join(ws.vmDir, "ssh_config"),
        "-o",
        "LogLevel=ERROR",
        "myco-win11",
        "C:\\myco\\bin\\cua-driver.exe mcp --socket \\\\.\\pipe\\cua-driver",
      ],
    ];
    const kills = [
      ["kill", { image_name: "soffice.bin" }],
      ["kill", { image_name: "soffice.exe" }],
    ];
    const step = (rel: string, bytes: Buffer, first: boolean) => [
      ...(first ? [] : [["mcp.kill"]]),
      ...kills,
      ["writeFile", guestPath(rel), sha256(bytes)],
      ["readFile", guestPath(rel)],
      ["writeFile", profile, sha256(profileBytes as Buffer)],
      ["readFile", profile],
      soffice(guestPath(rel)),
      ["sleep", 1000],
      list,
      ["unoEval", { call: "get_string", cell: "A1", socket: "2002" }],
      mcp,
      // One read-back per forwarded action (click, type, save), each followed by the guest
      // log's read of Calc's modified flag (#1339): no cell, the launch's UNO port. The save is
      // preceded by one more read of the flag, the save check's "before" (#1344); the flag is
      // false there (the edit is still in the cell editor), so the Save is not judged and no
      // settle read follows.
      ...Array.from({ length: 2 }, () => [
        ["readFile", guestPath(rel)],
        ["unoEval", { call: "is_modified", socket: "2002" }],
      ]).flat(),
      ["unoEval", { call: "is_modified", socket: "2002" }],
      ["readFile", guestPath(rel)],
      ["unoEval", { call: "is_modified", socket: "2002" }],
    ];
    // #1354: the agent in the run's checkout, deployed after the driver check, before the start.
    const deploy = [
      "execFileSync",
      "bash",
      [DEPLOY_SCRIPT, "--agent-only", AGENT_DIR, join(ws.vmDir, "ssh_config")],
      { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 },
    ];
    expect(r.host.log).toEqual([
      ["sleep", 2000],
      vssh("C:\\myco\\bin\\cua-driver.exe status", guestOpts),
      deploy,
      // #1365: no agent left after the deploy's stop, then the agent started with no window.
      vssh(PINNED_AGENT_PROCESS_QUERY, guestOpts),
      vssh(PINNED_AGENT_START, { stdio: "ignore", timeout: 150_000 }),
      ["sleep", 1000],
      vssh("Get-Content C:\\ProgramData\\Myco\\agent.token", guestOpts),
      ["newTunnel", { configFile: join(ws.vmDir, "ssh_config") }],
      ["tunnel.start"],
      ["overTunnel"],
      ["ping"],
      // #1365: exactly one agent on the port.
      vssh(PINNED_AGENT_PROCESS_QUERY, guestOpts),
      ...step(QTY_FILE, QTY_PRISTINE, true),
      ...step(STEPS_FILE, STEPS_PRISTINE, false),
      // close(): the last Cua channel, then the tunnel.
      ["mcp.kill"],
      ["tunnel.stop"],
    ]);
    // The agent client got the token read from the guest, and nothing else did.
    expect(r.host.tokens).toEqual([TOKEN]);
    expect(r.host.logLines.every((line) => line.startsWith(C1_PLAN_LOG_LABEL))).toBe(true);
    // No VM reset, no other program: every process start is vssh, the Cua ssh channel, or the
    // one agent-only deploy (#1354; its exact argv is pinned above).
    const programs = r.host.log
      .filter((e) => e[0] === "execFileSync" || e[0] === "spawn")
      .map((e) => e[1]);
    expect(new Set(programs)).toEqual(new Set([r.host.vssh, "ssh", "bash"]));
    expect(r.host.log.filter((e) => e[1] === "bash")).toEqual([deploy]);
    expect(JSON.stringify(r.host.log)).not.toContain("reset-trial-vm");
  });

  it("a done claim without the edit: STEP_REFUTED, the dependent never opens on the guest", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [reply.click(), reply.done, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(r.trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "edit-qty" });
    expect(r.host.log.filter((e) => e[0] === "launch")).toHaveLength(1);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });
});

// ---------------------------------------------------------------------------
// The agent token (ruling 3(b))
// ---------------------------------------------------------------------------

describe("the agent token stays in memory (ruling 3(b))", () => {
  it("it reaches the agent client only: never an argv, the environment, the run trace, stdout, stderr or a log line", async () => {
    const envBefore = JSON.stringify(process.env);
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.tokens).toEqual([TOKEN]);
    // argv and options of every process the connection started (vssh and ssh).
    const starts = r.host.log.filter((e) => e[0] === "execFileSync" || e[0] === "spawn");
    expect(starts.length).toBeGreaterThan(0);
    expect(JSON.stringify(starts)).not.toContain(TOKEN);
    // No start passes an environment of its own (so none carries the token either).
    for (const start of starts) expect(JSON.stringify(start[3] ?? {})).not.toContain("env");
    // The environment, before and after.
    expect(JSON.stringify(process.env)).toBe(envBefore);
    expect(Object.values(process.env).some((v) => v?.includes(TOKEN))).toBe(false);
    // The run trace (file and stdout), stderr, and every guest log line.
    expect(r.traceText).not.toBe("");
    expect(r.traceText).not.toContain(TOKEN);
    expect(r.stdout).not.toContain(TOKEN);
    expect(r.stderr).not.toContain(TOKEN);
    expect(r.host.logLines.length).toBeGreaterThan(0);
    expect(r.host.logLines.join("\n")).not.toContain(TOKEN);
    // No host token file: nothing in the work dir, the evidence root or the output holds it.
    for (const dir of [ws.work, ws.evidenceRoot, ws.out])
      for (const file of walk(dir)) expect(readFileSync(file, "utf8")).not.toContain(TOKEN);
  });

  it("the repo has no --guest-token-file flag and no token env read on the plan path", () => {
    for (const rel of [
      "src/planner/cli.ts",
      // #1224 round 2 (verifier N1): the subscription route's module reads no environment
      // either; only the shell seam (scripts/myco-plan-subscription.ts) does.
      "src/planner/subscription-agent.ts",
      "src/planner/c1-guest.ts",
      "src/baseline/c1-guest.ts",
      "scripts/myco-plan.ts",
    ]) {
      const text = readFileSync(join(REPO, rel), "utf8");
      expect(text, rel).not.toContain("--guest-token-file");
      expect(text, rel).not.toMatch(/process\.env|MYCO_AGENT_TOKEN|fromEnv/);
    }
  });
});

/** Every regular file under `dir`. */
function walk(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

// ---------------------------------------------------------------------------
// --guest-vm fails closed
// ---------------------------------------------------------------------------

describe("--guest-vm is required on the guest path and fails closed (USAGE, 3)", () => {
  const cases = (ws: Workspace): [string, string[], RegExp][] => {
    const noVssh = join(ws.work, "vm-no-vssh");
    put(noVssh, "ssh_config", "Host myco-win11\n");
    const noConfig = join(ws.work, "vm-no-config");
    put(noConfig, "scripts/vssh", "#!/bin/sh\n");
    const vsshDir = join(ws.work, "vm-vssh-dir");
    mkdirSync(join(vsshDir, "scripts", "vssh"), { recursive: true });
    put(vsshDir, "ssh_config", "Host myco-win11\n");
    const link = join(ws.work, "vm-link");
    symlinkSync(ws.vmDir, link);
    const inside = join(ws.evidenceRoot, "vm");
    put(inside, "scripts/vssh", "#!/bin/sh\n");
    put(inside, "ssh_config", "Host myco-win11\n");
    const file = put(ws.work, "vm-file", "not a folder");
    return [
      ["missing", liveArgs(ws, { guestVm: null }), /needs --guest-vm <dir>/],
      ["relative", liveArgs(ws, { guestVm: "vm" }), /must be an absolute path/],
      ["array-wrapped", liveArgs(ws, { guestVm: JSON.stringify([ws.vmDir]) }), /not an array/],
      ["an object", liveArgs(ws, { guestVm: JSON.stringify({ dir: ws.vmDir }) }), /not an array/],
      ["quoted", liveArgs(ws, { guestVm: JSON.stringify(ws.vmDir) }), /not an array/],
      ["not there", liveArgs(ws, { guestVm: join(ws.work, "no-vm") }), /existing directory/],
      ["a file", liveArgs(ws, { guestVm: file }), /existing directory/],
      ["a symlink to the folder", liveArgs(ws, { guestVm: link }), /not a symlink/],
      ["no scripts/vssh", liveArgs(ws, { guestVm: noVssh }), /scripts\/vssh and ssh_config/],
      ["no ssh_config", liveArgs(ws, { guestVm: noConfig }), /scripts\/vssh and ssh_config/],
      ["vssh a directory", liveArgs(ws, { guestVm: vsshDir }), /scripts\/vssh and ssh_config/],
      ["inside the evidence root", liveArgs(ws, { guestVm: inside }), /outside the evidence root/],
      [
        "the evidence root itself",
        liveArgs(ws, { guestVm: ws.evidenceRoot }),
        /outside the evidence root|scripts\/vssh/,
      ],
      ["given twice", [...liveArgs(ws), "--guest-vm", ws.vmDir], /given twice/],
      [
        "without --live (replay)",
        [
          "--agent",
          "real",
          "--agent-kind",
          KIND,
          "--model",
          MODEL,
          "--replay",
          join(ws.work, "trace.json"),
          "--guest-vm",
          ws.vmDir,
        ],
        /go only with --live/,
      ],
    ];
  };

  it("each: USAGE (3), no trace, no key read, the policy config never read, no guest command", async () => {
    const ws = workspace();
    // A policy config that would be refused if read: the guest-vm refusal must come first.
    const unread = put(ws.work, "host/unread.json", "{ not json");
    for (const [name, args, message] of cases(ws)) {
      const host = fakeGuestHost(ws.vmDir);
      const model = canned([...EDIT, ...EDIT]);
      const withUnread = args.map((a) => (a === ws.policyFile ? unread : a));
      const r = await shellRun(ws, withUnread, { guest: host.guest.connect, client: model.client });
      expect(r.code, name).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.stderr, name).toMatch(message);
      expect(r.stderr, name).not.toContain("--policy-config was refused");
      expect(r.stderr, name).not.toContain(ws.work);
      expect(r.trace, name).toBeNull();
      expect(existsSync(r.traceFile), name).toBe(false);
      expect(model.state.keys, name).toEqual([]);
      expect(host.log, name).toEqual([]);
    }
    expect(existsSync(ws.marker)).toBe(false);
    // Control: the valid folder runs.
    const ok = await liveShell(ws, [...EDIT, ...EDIT]);
    expect(ok.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("--guest-vm with the 5a test desktop (not the guest) is refused: it goes only with the C1 guest", async () => {
    const ws = workspace();
    let err = "";
    const code = await planRunMain(
      [
        "run",
        "--plan",
        ws.planFile,
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        ...liveArgs(ws),
        "--approve-all",
        "--trace",
        join(ws.out, "desktop-trace.json"),
      ],
      { out: () => {}, err: (t) => (err += t) },
      {},
      {
        desktop: () => {
          throw new Error("never built");
        },
        client: canned([]).client,
      },
    );
    expect(code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(err).toContain("--guest-vm goes only with the C1 guest connection");
  });
});

// ---------------------------------------------------------------------------
// Every refusal holds on the shell path
// ---------------------------------------------------------------------------

describe("the refusals hold on the shell path", () => {
  it("--live without --policy-config: USAGE (3), no guest command, no key read", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], {}, { policy: null });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.stderr).toContain("--live needs --policy-config <file>");
    expect(r.host.log).toEqual([]);
    expect(r.model.state.keys).toEqual([]);
  });

  it("a policy config that is malformed or array-wrapped: USAGE (3), no guest command", async () => {
    for (const body of ["{", JSON.stringify([POLICY]), ""]) {
      const ws = workspace();
      writeFileSync(ws.policyFile, body);
      const r = await liveShell(ws, [...EDIT, ...EDIT]);
      expect(r.code, body).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.host.log, body).toEqual([]);
    }
  });

  it("a plan with a step that is not a Calc done-check: USAGE (3) before approval, no guest command", async () => {
    const plan = {
      schema: PLAN_SCHEMA,
      steps: [
        QTY_STEP,
        {
          id: "log-done",
          instruction: "Add the note.",
          dependsOn: ["edit-qty"],
          doneCheck: { family: "todo-items", stateFile: "store.json", spec: { items: ["x"] } },
        },
      ],
    };
    const ws = workspace(plan);
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.stderr).toContain("runs Calc done-checks only");
    expect(r.trace).toBeNull();
    expect(r.host.log).toEqual([]);
    expect(r.model.state.keys).toEqual([]);
  });

  it("a policy-refused action (Save As) never reaches Calc: AGENT_FAILED, nothing of it lands", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [reply.click(), reply.key("ctrl+shift+s"), ...EDIT, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.host.mcpActions.map((a) => a.name)).toEqual(["click"]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  // #1281 round 2 note 1: a step whose state file is its OWN sealed fixture, under a config
  // without `no-overwrite-original`, ends AGENT_FAILED at landing; the host fixture stays
  // byte-identical. Here on the shell path, with the real guest connection's staging.
  it("a step whose state file is its own sealed fixture, with no no-overwrite-original rule: AGENT_FAILED, the host fixture byte-identical", async () => {
    const plan = {
      schema: PLAN_SCHEMA,
      steps: [{ ...QTY_STEP, doneCheck: { ...QTY_STEP.doneCheck, stateFile: FIXTURE_FILE } }],
    };
    const policy = {
      ...POLICY,
      policies: POLICY.policies.filter((p) => p.kind !== "no-overwrite-original"),
    };
    const ws = workspace(plan, policy);
    const before = onDisk(ws, FIXTURE_FILE);
    const r = await liveShell(ws, [reply.key("ctrl+s"), reply.done], { saved: () => QTY_DONE });
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-qty" });
    // The Save reached the guest's working copy, and the read-back was refused at landing.
    expect(r.host.mcpActions.map((a) => a.name)).toEqual(["press_key"]);
    expect(r.host.files.get(guestPath(FIXTURE_FILE))).toEqual(QTY_DONE);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(before);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
  });

  // #1224 c1-live-001-r2: the next four asserted AGENT_FAILED (exit 8) on main. Each is a guest
  // set-up fault, so the run halts HARNESS_HALT (exit 11) with no outcome and the stage's code,
  // before any model call. Every other assertion they made is kept.
  it("a Cua driver that never answers: HARNESS_HALT (guest-setup-driver), no agent started, no token read, nothing lands", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], { driver: "stopped" });
    expectSetupHalt(r, "guest-setup-driver");
    expect(r.host.tokens).toEqual([]);
    expect(JSON.stringify(r.host.log)).not.toContain("Get-Content");
    expect(r.host.log.filter((e) => e[0] === "sleep")).toHaveLength(6);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it("a working copy that does not land on the guest byte for byte: HARNESS_HALT (guest-setup-stage), Calc never launched", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], { badStaging: true });
    expectSetupHalt(r, "guest-setup-stage");
    expect(r.host.log.filter((e) => e[0] === "launch")).toEqual([]);
    expect(r.host.mcpActions).toEqual([]);
  });

  it("a host working copy that is not a regular file: HARNESS_HALT (guest-setup-working-copy), nothing staged", async () => {
    const ws = workspace();
    const path = join(ws.evidenceRoot, RUN_ID, QTY_FILE);
    writeFileSync(join(ws.work, "elsewhere.csv"), QTY_PRISTINE);
    // Replaced by a symlink: lstat sees no regular file.
    rmSync(path);
    symlinkSync(join(ws.work, "elsewhere.csv"), path);
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expectSetupHalt(r, "guest-setup-working-copy");
    expect(r.host.log.filter((e) => e[0] === "writeFile")).toEqual([]);
  });

  it("a host working copy over the size cap (8 MiB): HARNESS_HALT (guest-setup-working-copy), nothing staged, Calc never launched", async () => {
    // #1286 round 1, note 2: pins the cap at `hostWorkingCopy` (src/planner/c1-guest.ts).
    const ws = workspace();
    const path = join(ws.evidenceRoot, RUN_ID, QTY_FILE);
    writeFileSync(path, Buffer.alloc(C1_READ_MAX_BYTES + 1, 0x41));
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expectSetupHalt(r, "guest-setup-working-copy");
    expect(r.host.log.filter((e) => e[0] === "writeFile")).toEqual([]);
    expect(r.host.log.filter((e) => e[0] === "launch")).toEqual([]);
    expect(r.host.mcpActions).toEqual([]);
  });

  // Was: rejects with the RealAgentRefused text "one guest VM folder only". It is now the
  // harness fault `guest-setup-vm` (no text kept); the second folder is still never reached.
  it("one VM folder per run: a target naming another folder is refused (guest-setup-vm)", async () => {
    const ws = workspace();
    const host = fakeGuestHost(ws.vmDir);
    const target = {
      runId: RUN_ID,
      stepId: "edit-qty",
      guestDir: `C:\\myco\\plan-runs\\${RUN_ID}\\`,
      guestStateFile: guestPath(QTY_FILE),
      stateFile: QTY_FILE,
      hostStateFile: join(ws.evidenceRoot, RUN_ID, QTY_FILE),
      guestVm: ws.vmDir,
    };
    await host.guest.connect(target);
    const before = host.log.length;
    const refused = host.guest.connect({ ...target, guestVm: join(ws.work, "other") });
    await expect(refused).rejects.toBeInstanceOf(PlanHarnessFault);
    await expect(refused).rejects.toThrow(/^guest-setup-vm$/);
    expect(host.log.slice(before)).toEqual([]);
    await host.guest.close();
  });
});

// ---------------------------------------------------------------------------
// #1224 run c1-live-001-r2: the Text Import dialog, and every guest set-up stage halts
// ---------------------------------------------------------------------------

describe("a .csv working copy opens without the Text Import dialog; set-up faults halt", () => {
  // The fake guest stops a `.csv` launched without the filter at the Text Import dialog (UNO
  // never answers), as LibreOffice did on run c1-live-001-r2; so this verifies only with it.
  it("the .csv working copy launches with the CSV infilter on port 2002, and UNO answers: ALL_VERIFIED", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const launches = r.host.log.filter((e) => e[0] === "launch").map((e) => e[1] as string[]);
    expect(launches).toHaveLength(2);
    for (const argv of launches) {
      expect(argv).toContain("--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true");
      expect(argv).toContain("--accept=socket,host=127.0.0.1,port=2002;urp;");
      expect(
        argv.indexOf("--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true"),
      ).toBe(argv.length - 2);
      expect(argv[argv.length - 1]).toMatch(/\.csv$/);
    }
  });

  it("Calc never ready over UNO (as the Text Import dialog left it): HARNESS_HALT (guest-setup-uno), 0 model calls, no outcome", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], { unoNeverReady: true });
    expectSetupHalt(r, "guest-setup-uno");
    expect(r.trace.rounds).toEqual([]);
    expect(r.trace.verified).toEqual([]);
    // The error text (a guest path here) never reaches the trace, stdout or stderr.
    for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr]) {
      expect(text).not.toContain("secret");
      expect(text).not.toContain("UNO socket");
    }
    expect(r.host.mcpActions).toEqual([]);
    expect(r.host.log.filter((e) => e[0] === "spawn")).toEqual([]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  // Every guest set-up stage that can fail halts with its own code, before any model call, and
  // its error text (a path here) never reaches the trace, stdout or stderr.
  it.each([
    ["agent-start", "guest-setup-agent-start"],
    ["token", "guest-setup-token"],
    ["tunnel", "guest-setup-tunnel"],
    ["ping", "guest-setup-ping"],
    ["launch", "guest-setup-launch"],
    ["window", "guest-setup-window"],
    ["mcp", "guest-setup-mcp"],
    ["channel", "guest-setup-channel"],
  ] as const)(
    "a failed %s: HARNESS_HALT (%s), no model call, nothing lands",
    async (failAt, code) => {
      const ws = workspace();
      const r = await liveShell(ws, [...EDIT, ...EDIT], { failAt });
      expectSetupHalt(r, code);
      // N4 (round 1): the shell's log sink is covered too, not only the trace and the streams.
      for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr, r.host.logLines.join("\n")])
        expect(text).not.toContain("secret-path");
      expect(r.host.mcpActions).toEqual([]);
      expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it("the previous step's channel cannot be closed: HARNESS_HALT (guest-setup-cleanup) on step 2, step 1 kept", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], { failAt: "cleanup" });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: HARNESS_FAULT_STAGE,
      code: "guest-setup-cleanup",
      stepId: "edit-steps",
      detail: HARNESS_FAULT_TEXT,
    });
    expect(r.trace.verified).toEqual(["edit-qty"]);
    expect(r.model.state.messages).toBe(EDIT.length);
  });

  // Round 2, B2/B5: `cleanupTrialGuest` reports a failed kill in `errors` and never throws on
  // this path, so at 87aa964a the next Calc launched over the previous one. Both modes halt
  // `guest-setup-cleanup` before the step's launch, on step 1 and on step 2.
  it.each([
    ["throws", 1, "edit-qty", 0, []],
    ["errors", 1, "edit-qty", 0, []],
    // Only the second kill (`soffice.exe`) fails: one error is enough to halt.
    ["throws", 2, "edit-qty", 0, []],
    ["errors", 2, "edit-qty", 0, []],
    ["throws", 3, "edit-steps", EDIT.length, ["edit-qty"]],
    ["errors", 3, "edit-steps", EDIT.length, ["edit-qty"]],
    // Round 3, R2-4: a partial kill (something killed, something left) halts too.
    ["partial", 1, "edit-qty", 0, []],
    ["partial", 2, "edit-qty", 0, []],
    ["partial", 3, "edit-steps", EDIT.length, ["edit-qty"]],
  ] as const)(
    "a Calc left open that cannot be ended (kill %s, from kill call %i): HARNESS_HALT (guest-setup-cleanup) on %s, before Calc is launched again",
    async (mode, fromCall, stepId, messages, verified) => {
      const ws = workspace();
      const r = await liveShell(ws, [...EDIT, ...EDIT], { killFails: { mode, fromCall } });
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      // The literal stage, not the imported constant (round 2, B4).
      expect(r.trace.refusal).toEqual({
        stage: "harness",
        code: "guest-setup-cleanup",
        stepId,
        detail: HARNESS_FAULT_TEXT,
      });
      expect(r.trace.verified).toEqual(verified);
      expect(r.model.state.messages).toBe(messages);
      // No launch after the failed kill: the failing step never launched Calc.
      const killsAt = r.host.log.flatMap((e, i) => (e[0] === "kill" ? [i] : []));
      const failedKill = killsAt[fromCall - 1] ?? -1;
      expect(failedKill).toBeGreaterThanOrEqual(0);
      expect(r.host.log.slice(failedKill).filter((e) => e[0] === "launch")).toEqual([]);
      expect(r.host.log.filter((e) => e[0] === "launch")).toHaveLength(
        stepId === "edit-qty" ? 0 : 1,
      );
      // Round 3, R2-5: and no working copy is written onto the guest after the failed kill,
      // so nothing is staged while the old Calc may still hold the file.
      expect(r.host.log.slice(failedKill).filter((e) => e[0] === "writeFile")).toEqual([]);
      // Step 1 wrote its working copy and its Calc profile (#1224 c1-live-001-r5).
      expect(r.host.log.filter((e) => e[0] === "writeFile")).toHaveLength(
        stepId === "edit-qty" ? 0 : 2,
      );
      for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr, r.host.logLines.join("\n")])
        expect(text).not.toContain("secret-path");
    },
  );

  // #1333, N2: the shell path (`c1ShellGuest`) with --events. A halt after a verified step:
  // run-ended deep-equals the trace (exit 11, outcome null, stage harness, the verified step
  // kept), the halted step has step-started and no step-decided, and the events file holds no
  // error text. A throwing kill on step 1 and a partial kill on step 2.
  it.each([
    ["throws", 1, "edit-qty", []],
    ["partial", 3, "edit-steps", ["edit-qty"]],
  ] as const)(
    "--events: a guest-setup-cleanup halt (kill %s, from kill call %i) on the shell path: run-ended deep-equals the trace",
    async (mode, fromCall, stepId, verified) => {
      const ws = workspace();
      const host = fakeGuestHost(ws.vmDir, { killFails: { mode, fromCall } });
      const model = canned([...EDIT, ...EDIT]);
      const eventsFile = join(ws.out, "events.jsonl");
      const r = await shellRun(ws, [...liveArgs(ws), "--events", eventsFile], {
        guest: host.guest.connect,
        client: model.client,
      });
      await host.guest.close();
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual({
        stage: "harness",
        code: "guest-setup-cleanup",
        stepId,
        detail: HARNESS_FAULT_TEXT,
      });
      expect(r.trace.verified).toEqual(verified);
      const events = readEventLines(eventsFile);
      expectRunEndedEqualsTrace(events, r.trace);
      expect(events.at(-1)).toMatchObject({
        kind: "run-ended",
        exit: { code: 11, name: "HARNESS_HALT" },
        outcome: null,
        refusal: { stage: "harness", code: "guest-setup-cleanup", stepId },
        verified,
      });
      const ofStep = (kind: string) => events.filter((e) => e.kind === kind && e.stepId === stepId);
      expect(ofStep("step-started")).toHaveLength(1);
      expect(ofStep("step-decided")).toEqual([]);
      for (const done of verified)
        expect(events.filter((e) => e.kind === "step-decided" && e.stepId === done)).toHaveLength(
          1,
        );
      const text = JSON.stringify(events);
      for (const leak of ["Error", "secret-path", ws.evidenceRoot])
        expect(text).not.toContain(leak);
    },
  );
});

// ---------------------------------------------------------------------------
// The entry script fills `guest`, never `desktop` (#1281 round 1 follow-up)
// ---------------------------------------------------------------------------

describe("scripts/myco-plan.ts fills the guest seam and never the desktop seam", () => {
  const entry = readFileSync(join(REPO, "scripts", "myco-plan.ts"), "utf8");

  it("its source passes { guest } from c1ShellGuest, with Node's own process functions, and no desktop", () => {
    // #1354: with the run's agent identity for the trace.
    expect(entry).toContain(
      "planRunProcess(process.argv.slice(2), process, {\n      guest: guest.connect,\n      agentIdentity: guest.agentIdentity,\n    });",
    );
    expect(entry).toContain("const guest = c1ShellGuest({");
    expect(entry).toContain('import { execFileSync, spawn } from "node:child_process";');
    expect(entry).toContain("newTunnel: ({ configFile }) => new SshTunnel({ configFile }),");
    expect(entry).toContain(
      "overTunnel: (tunnel, config) => AgentClient.overTunnel(tunnel as SshTunnel, config),",
    );
    expect(entry).toContain("await guest.close()");
    expect(entry).not.toMatch(/\bdesktop\s*:/);
    expect(entry).not.toMatch(/LiveDesktopFactory|fakeDesktop|client\s*:/);
  });

  /** The entry, spawned as `pnpm myco-plan` runs it, with an ssh and a vssh that leave a marker. */
  function spawnEntry(ws: Workspace, plan: string, extraArgs: string[] = []) {
    const bin = join(ws.work, "bin");
    put(bin, "ssh", `#!/bin/sh\necho ssh >> "${ws.marker}"\nexit 99\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    const traceFile = join(ws.out, `entry-${traces++}.json`);
    const missingSecrets = join(ws.work, "no-secrets", "anthropic.env");
    const args = liveArgs(ws).map((a) => (a === ws.secretsFile ? missingSecrets : a));
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(REPO, "scripts", "myco-plan.ts"),
        "run",
        "--plan",
        plan,
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        ...args,
        ...extraArgs,
        "--approve-all",
        "--trace",
        traceFile,
        "--first-run",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: ws.work },
      },
    );
    return { child, traceFile };
  }

  it("spawned with a VM folder: it gets past the guest-vm and Calc checks to the key read (exit 3), and no ssh or vssh ever ran", () => {
    const ws = workspace();
    const { child, traceFile } = spawnEntry(ws, ws.planFile);
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(PLAN_RUN_EXIT.USAGE);
    expect(child.stderr).toBe(
      `myco plan run: the secrets file could not be read, or holds no ANTHROPIC_API_KEY\n${PLAN_RUN_USAGE}`,
    );
    expect(child.stderr).not.toContain(LIVE_DESKTOP_UNAVAILABLE);
    expect(existsSync(traceFile)).toBe(false);
    // The guest opens only when a step runs, after the key: nothing was started on it.
    expect(existsSync(ws.marker)).toBe(false);
  }, 30_000);

  it("spawned with a non-Calc plan: exit 3 for the C1 guest's Calc-only rule, which only the guest seam applies", () => {
    const ws = workspace();
    const plan = put(
      ws.work,
      "todo-plan.json",
      JSON.stringify({
        schema: PLAN_SCHEMA,
        steps: [
          {
            id: "log-done",
            instruction: "Add the note.",
            dependsOn: [],
            doneCheck: { family: "todo-items", stateFile: "store.json", spec: { items: ["x"] } },
          },
        ],
      }),
    );
    const { child } = spawnEntry(ws, plan);
    expect(child.status).toBe(PLAN_RUN_EXIT.USAGE);
    expect(child.stderr).toContain("--live drives the C1 guest, which runs Calc done-checks only");
    expect(existsSync(ws.marker)).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #1224 runs c1-live-001-r3 and r5: no Save ever wrote the .csv working copy
// ---------------------------------------------------------------------------

/**
 * r5's guest copy was byte-identical to the staged seed after three Save chords, with Calc's
 * lock file present: the Save stopped at Calc's "Keep Current Format" prompt (outer-loop ruling
 * outer-20261213T1018Z-r5-copy, case (a), a set-up defect). The fake Calc (`fake-c1-calc.ts`)
 * models that prompt from the profile Calc is launched with. On main the plan run launched Calc
 * on the guest image's own profile (format warning on), so every test below that expects the
 * working copy written failed there with the copy still equal to the seed.
 */
const PROFILE_DIR = `C:\\myco\\plan-profiles\\${RUN_ID}`;
const PROFILE_XCU = `${PROFILE_DIR}\\user\\registrymodifications.xcu`;
const PROFILE_ARG = `-env:UserInstallation=file:///C:/myco/plan-profiles/${RUN_ID}`;
const SOFFICE = "C:\\Program Files\\LibreOffice\\program\\soffice.exe";
const ONE_STEP = { schema: PLAN_SCHEMA, steps: [QTY_STEP] };
/** r3/r5's operator policy shape: the save budget is a `destructive-limit`. */
const saveBudget = (max: number) => ({
  ...POLICY,
  policies: [
    ...POLICY.policies.filter((p) => p.kind !== "destructive-limit"),
    { id: "save-budget", kind: "destructive-limit", effect: "deny", max },
  ],
});
const clickAt = (p: { x: number; y: number }) =>
  JSON.stringify({ tool: "click", arguments: { x: p.x, y: p.y } });
const TYPED = [reply.click(), reply.type("4242")];
const SAVE = reply.key("ctrl+s");
type Run = Awaited<ReturnType<typeof liveShell>>;
const policyCodes = (r: Run) =>
  r.trace.agent.policy.map((p: { entries: { code: string }[] }) => p.entries.map((e) => e.code));
const guestCopy = (r: Run, rel = QTY_FILE) => r.host.files.get(guestPath(rel));
const allowed = (n: number) => Array.from({ length: n }, () => "POLICY_ALLOWED");

/**
 * The plan run's Calc profile, byte for byte (751 bytes, UTF-8, LF, one trailing newline). Written
 * out here rather than imported, so a change to the source constant fails this file.
 */
/** #1428: Calc's AutoInput off, so a typed prefix of a column entry is not auto-completed. */
const AUTOINPUT_OFF_ITEM =
  '<item oor:path="/org.openoffice.Office.Calc/Input"><prop oor:name="AutoInput" oor:op="fuse"><value>false</value></prop></item>';
const PROFILE_BYTES = Buffer.from(
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    '<item oor:path="/org.openoffice.Setup/Office"><prop oor:name="FirstStartWizardCompleted" oor:op="fuse"><value>true</value></prop></item>',
    '<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="ShowTipOfTheDay" oor:op="fuse"><value>false</value></prop></item>',
    '<item oor:path="/org.openoffice.Office.Common/Save/Document"><prop oor:name="WarnAlienFormat" oor:op="fuse"><value>false</value></prop></item>',
    AUTOINPUT_OFF_ITEM,
    "</oor:items>",
    "",
  ].join("\n"),
  "utf8",
);
/**
 * The fleet desktop's profile with its one comment (and that comment's line break) removed, and
 * C1's one addition, the AutoInput item (#1428), as the last item. The fleet's own profile is
 * pinned upstream (`src/benchmark/upstream/pins.ts`) and is not changed here.
 */
const FLEET_PROFILE_NO_COMMENT_PLUS_AUTOINPUT = Buffer.from(
  readFileSync(
    join(REPO, "src", "benchmark", "upstream", "fleet", "registrymodifications.xcu"),
    "utf8",
  )
    .replace(/<!--[\s\S]*?-->\n/, "")
    .replace("</oor:items>", `${AUTOINPUT_OFF_ITEM}\n</oor:items>`),
  "utf8",
);

/** The (item path, prop, value) triples a `registrymodifications.xcu` sets. */
function xcuProps(xcu: string): [string, string, string][] {
  return [
    ...xcu.matchAll(
      /<item oor:path="([^"]+)"><prop oor:name="([^"]+)" oor:op="fuse"><value>([^<]*)<\/value><\/prop><\/item>/g,
    ),
  ].map((m) => [m[1] as string, m[2] as string, m[3] as string]);
}

/** The subscription route over the same fake guest (headless Claude Code is a fake spawn). */
async function subscriptionShell(
  ws: Workspace,
  replies: readonly string[],
  options: FakeOptions = {},
) {
  const host = fakeGuestHost(ws.vmDir, options);
  const claude = fakeClaude(replies.map((text) => okReply(text)));
  const args = [
    "--agent",
    "real",
    "--agent-kind",
    KIND,
    "--model",
    MODEL,
    "--live",
    "--model-route",
    "subscription",
    "--policy-config",
    ws.policyFile,
    "--guest-vm",
    ws.vmDir,
  ];
  const r = await shellRun(ws, args, {
    guest: host.guest.connect,
    subscription: {
      spawn: claude.spawn,
      command: "claude",
      envNames: ["HOME", "PATH"],
      childEnv: { HOME: ws.work, PATH: "/usr/bin" },
      workdir: {
        make: () => tempDir("myco-plan-c1-guest-sub-cwd-"),
        remove: (dir: string) => rmSync(dir, { recursive: true, force: true }),
      },
      sleep: async () => {},
    },
  });
  await host.guest.close();
  return { ...r, host, claude };
}

// #1428 (#1426 verifier note N1): under C1's all-Text CSV filter, Calc's AutoInput completed a
// typed prefix of a column entry (`60` saved `606`, `2020` saved `2020-0`, `Ada` saved `Ada `;
// local LibreOffice 24.2, typed through VCL, `scripts/c1-autoinput-repro.ts`). The profile each
// step's Calc starts on turns AutoInput off. The bytes are pinned in the r5 block below; this
// pins the one setting in the source constant itself.
describe("#1428: the plan run's Calc profile turns AutoInput off", () => {
  const items = [...C1_PLAN_CALC_PROFILE_XCU.matchAll(/<item\s[\s\S]*?<\/item>/g)].map((m) => m[0]);

  it("exactly one item at Calc/Input, setting AutoInput to false with fuse, and nothing else", () => {
    const calcInput = items.filter((i) => i.includes('"/org.openoffice.Office.Calc/Input"'));
    expect(calcInput).toEqual([AUTOINPUT_OFF_ITEM]);
    expect(xcuProps(C1_PLAN_CALC_PROFILE_XCU)).toContainEqual([
      "/org.openoffice.Office.Calc/Input",
      "AutoInput",
      "false",
    ]);
    // No second AutoInput anywhere (a later `true` would win in LibreOffice's merge).
    expect(C1_PLAN_CALC_PROFILE_XCU.match(/AutoInput/g)).toHaveLength(1);
  });

  it("the item sits inside <oor:items>, after the three settings it shares with the fleet", () => {
    expect(items).toHaveLength(4);
    expect(items[3]).toBe(AUTOINPUT_OFF_ITEM);
    const at = C1_PLAN_CALC_PROFILE_XCU.indexOf(AUTOINPUT_OFF_ITEM);
    expect(at).toBeGreaterThan(C1_PLAN_CALC_PROFILE_XCU.indexOf("<oor:items "));
    expect(at).toBeLessThan(C1_PLAN_CALC_PROFILE_XCU.indexOf("</oor:items>"));
  });

  it("the source constant is the pinned bytes", () => {
    expect(Buffer.from(C1_PLAN_CALC_PROFILE_XCU, "utf8").equals(PROFILE_BYTES)).toBe(true);
  });
});

describe("#1224 c1-live-001-r5: a Save on the .csv working copy writes it (no unanswered Keep Current Format prompt)", () => {
  it("ACCEPTANCE: after a Save in the guest the working copy is no longer the seed (main: byte-identical, as r5)", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [...TYPED, SAVE, reply.done]);
    // r5's fault: the guest copy stayed the staged seed. It must change, to the edit.
    expect(guestCopy(r)).not.toEqual(QTY_PRISTINE);
    expect(guestCopy(r)).toEqual(QTY_DONE);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(r.host.calc.record.answers).toEqual([]);
    expect(r.host.calc.promptOpen).toBe(false);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_DONE);
  });

  it("the same on the subscription route (r3 and r5's route): the Save writes the working copy", async () => {
    const ws = workspace(ONE_STEP);
    const r = await subscriptionShell(ws, [...TYPED, SAVE, reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.claude.calls).toHaveLength(4);
    expect(r.host.files.get(guestPath(QTY_FILE))).toEqual(QTY_DONE);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(r.host.log.filter((e) => e[0] === "launch").map((e) => e[1])).toEqual([
      [
        SOFFICE,
        "--accept=socket,host=127.0.0.1,port=2002;urp;",
        "--norestore",
        "--nologo",
        PROFILE_ARG,
        "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true",
        guestPath(QTY_FILE),
      ],
    ]);
  });

  it("r5 replayed (three Save chords, save budget 2, unchanged): the first Save lands; the third is still denied", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [...TYPED, SAVE, SAVE, SAVE, reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-qty" });
    expect(policyCodes(r)).toEqual([[...allowed(4), "POLICY_DESTRUCTIVE_LIMIT"]]);
    // The third chord never reached Calc; the first two each wrote the copy.
    expect(r.host.mcpActions.map((a) => a.name)).toEqual([
      "click",
      "type_text",
      "press_key",
      "press_key",
    ]);
    expect(r.host.calc.record.saves).toEqual(["written", "written"]);
    expect(guestCopy(r)).toEqual(QTY_DONE);
  });

  it("each step's Calc is launched on its own profile, written and read back before the launch: the exact argv and settings", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const xcu = r.host.files.get(PROFILE_XCU);
    expect(xcu).toBeDefined();
    const text = (xcu as Buffer).toString("utf8");
    // What LibreOffice reads from it: the format warning off, no first-start wizard or tip
    // dialog in front of the document (the profile is new), and AutoInput off (#1428). Nothing
    // else.
    expect(xcuProps(text)).toEqual([
      ["/org.openoffice.Setup/Office", "FirstStartWizardCompleted", "true"],
      ["/org.openoffice.Office.Common/Misc", "ShowTipOfTheDay", "false"],
      ["/org.openoffice.Office.Common/Save/Document", "WarnAlienFormat", "false"],
      ["/org.openoffice.Office.Calc/Input", "AutoInput", "false"],
    ]);
    expect(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<oor:items ')).toBe(true);
    expect(text.trimEnd().endsWith("</oor:items>")).toBe(true);
    // Pinned byte for byte, so a malformed file, a wrong namespace or an extra setting in any
    // whitespace form fails here: the exact bytes, and the fleet desktop's profile minus its
    // comment (the same three settings, written the same way) plus the AutoInput item.
    expect((xcu as Buffer).equals(PROFILE_BYTES)).toBe(true);
    expect((xcu as Buffer).equals(FLEET_PROFILE_NO_COMMENT_PLUS_AUTOINPUT)).toBe(true);
    expect(PROFILE_BYTES).toHaveLength(751);
    // Per step, in order: the working copy staged and read back, the profile written and read
    // back, then Calc launched on both.
    const argv = (rel: string) => [
      SOFFICE,
      "--accept=socket,host=127.0.0.1,port=2002;urp;",
      "--norestore",
      "--nologo",
      PROFILE_ARG,
      "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true",
      guestPath(rel),
    ];
    const staged = r.host.log.filter(
      (e) =>
        e[0] === "writeFile" || e[0] === "launch" || (e[0] === "readFile" && e[1] === PROFILE_XCU),
    );
    expect(staged).toEqual([
      ["writeFile", guestPath(QTY_FILE), sha256(QTY_PRISTINE)],
      ["writeFile", PROFILE_XCU, sha256(xcu as Buffer)],
      ["readFile", PROFILE_XCU],
      ["launch", argv(QTY_FILE)],
      ["writeFile", guestPath(STEPS_FILE), sha256(STEPS_PRISTINE)],
      ["writeFile", PROFILE_XCU, sha256(xcu as Buffer)],
      ["readFile", PROFILE_XCU],
      ["launch", argv(STEPS_FILE)],
    ]);
    // The profile is outside the run folder, so no state file, fixture or Save can name it:
    // checked on the path the source builds, not on this file's own constant.
    expect(c1PlanProfileXcu(RUN_ID)).toBe(PROFILE_XCU);
    expect(c1PlanProfileXcu(RUN_ID).startsWith(c1GuestRunDir(RUN_ID))).toBe(false);
    expect(c1PlanProfileXcu(RUN_ID).startsWith(C1_GUEST_RUN_ROOT)).toBe(false);
    // Each step's first Save wrote its own working copy.
    expect(r.host.calc.record.saves).toEqual(["written", "written"]);
  });

  it("a profile that does not land byte for byte: HARNESS_HALT (guest-setup-stage), Calc never launched", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], { badProfile: true });
    expectSetupHalt(r, "guest-setup-stage");
    expect(r.host.log.filter((e) => e[0] === "launch")).toEqual([]);
    expect(r.host.mcpActions).toEqual([]);
  });

  it("a profile that lands at full length with one byte changed: HARNESS_HALT (guest-setup-stage), Calc never launched", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, ...EDIT], { profileOneByte: true });
    // What landed: the same length as what was written, differing in exactly one byte, so a
    // length check alone would have passed it.
    const landed = r.host.files.get(PROFILE_XCU) as Buffer;
    expect(landed).toHaveLength(PROFILE_BYTES.length);
    expect([...landed].filter((b, i) => b !== PROFILE_BYTES[i])).toHaveLength(1);
    expectSetupHalt(r, "guest-setup-stage");
    expect(r.host.log.filter((e) => e[0] === "launch")).toEqual([]);
    expect(r.host.mcpActions).toEqual([]);
  });

  it.each(["../escape", "a\\b", "a/b", "con", ""])(
    "the profile folder refuses a run id the guest would not keep as written (%j)",
    (id) => {
      expect(() => c1PlanProfileDir(id)).toThrow(RealAgentRefused);
      expect(() => c1PlanProfileXcu(id)).toThrow(RealAgentRefused);
    },
  );

  // Every way the model can save. Each one writes the copy, and the prompt never opens.
  it.each([
    ["the Ctrl+S chord", [SAVE]],
    ["the Meta+S chord", [reply.key("meta+s")]],
    ["File menu, Save by click", [clickAt(CALC_UI.fileMenu), clickAt(CALC_UI.fileMenuSave)]],
    ["File menu, then its s mnemonic", [clickAt(CALC_UI.fileMenu), reply.key("s")]],
    ["the toolbar Save button", [clickAt(CALC_UI.toolbarSave)]],
  ] as const)("%s: the .csv working copy is written, no prompt", async (_name, save) => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [...TYPED, ...save, reply.done]);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(r.host.calc.record.answers).toEqual([]);
    expect(guestCopy(r)).toEqual(QTY_DONE);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("the Alt+F menu chord stays refused by the policy (unchanged): it never reaches Calc", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [...TYPED, reply.key("alt+f"), reply.key("s"), reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(policyCodes(r)).toEqual([[...allowed(2), "POLICY_ACTION_UNRECOGNISED"]]);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
  });

  it("a Save with no edit is written too (the same bytes), no prompt; the gate refutes the step", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [SAVE, reply.done]);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
  });

  it("a later Save in the same step writes again; nothing is left open for a second Save to hit", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [...TYPED, SAVE, SAVE, reply.done]);
    expect(r.host.calc.record.saves).toEqual(["written", "written"]);
    expect(r.host.calc.promptOpen).toBe(false);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });
});

describe("the Keep Current Format prompt, when Calc does show it (a Calc that never read the profile)", () => {
  // `ignoreProfile`: the format warning stays on, as with the guest image's own profile on main.
  const PROMPTED = { ignoreProfile: true } as const;

  // Was (before #1345 round 3): STEP_REFUTED, the agent's. The Save from the cell editor is now
  // judged: it committed the edit (flag true) and wrote nothing, and the prompt rose only after
  // it. The prompt is a set-up defect (outer-loop ruling outer-20261213T1018Z-r5-copy, case
  // (a)), and a Save that raises its own Calc window halts (#1345 round 1, B4).
  it("unanswered after a Save from the cell editor: nothing is written, the copy stays the seed (r5's fault), and the run halts as a set-up fault", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [...TYPED, SAVE, reply.done], PROMPTED);
    expect(r.host.calc.record.saves).toEqual(["prompted"]);
    expect(r.host.calc.promptOpen).toBe(true);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
  });

  // The prompt's own mechanics, on an unedited document: a Save with no edit pending is not
  // judged (Calc rewrites the same bytes), so the agent's later actions reach the prompt.
  it("a second Save while it is open is swallowed; with the third denied this is r5's record (on an unedited document)", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [reply.click(), SAVE, SAVE, SAVE, reply.done], PROMPTED);
    expect(r.host.calc.record.saves).toEqual(["prompted", "swallowed"]);
    expect(policyCodes(r)).toEqual([[...allowed(3), "POLICY_DESTRUCTIVE_LIMIT"]]);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
  });

  it.each([
    ["Enter (its default button)", reply.key("enter"), "keep"],
    ["a click on Use Text CSV Format!", clickAt(CALC_UI.keepFormat), "keep"],
    ["Escape", reply.key("escape"), "cancel"],
    ["a click on Use ODF Format!", clickAt(CALC_UI.useOdf), "odf"],
  ] as const)("answered by %s (on an unedited document)", async (_name, answer, kind) => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [reply.click(), SAVE, answer, reply.done], PROMPTED);
    expect(r.host.calc.record.saves).toEqual(["prompted"]);
    expect(r.host.calc.record.answers).toEqual([kind]);
    expect(r.host.calc.promptOpen).toBe(false);
    // Nothing was typed: a kept format rewrites the seed's own bytes, and the gate refutes.
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
  });
});

describe("one logical Save counts once against destructive-limit, its format confirmation included", () => {
  it("a Save, then Enter, under a budget of 1: both allowed, verified; a second Save chord is the one denied", async () => {
    const ws = workspace(ONE_STEP, saveBudget(1));
    const r = await liveShell(ws, [...TYPED, SAVE, reply.key("enter"), reply.done]);
    expect(policyCodes(r)).toEqual([allowed(4)]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    const ws2 = workspace(ONE_STEP, saveBudget(1));
    const r2 = await liveShell(ws2, [...TYPED, SAVE, SAVE, reply.done]);
    expect(policyCodes(r2)).toEqual([[...allowed(3), "POLICY_DESTRUCTIVE_LIMIT"]]);
  });

  it.each([
    ["Enter", reply.key("enter")],
    ["a click on Use Text CSV Format!", clickAt(CALC_UI.keepFormat)],
  ] as const)(
    // Was (before #1345 round 3): after click and type, verified. A prompted Save from the cell
    // editor now halts (above), so the count is pinned on an unedited document, which the save
    // check does not judge; the gate refutes the unedited copy.
    "with the prompt shown, a Save answered by %s under a budget of 1 counts once (on an unedited document)",
    async (_name, answer) => {
      const ws = workspace(ONE_STEP, saveBudget(1));
      const r = await liveShell(ws, [reply.click(), SAVE, answer, reply.done], {
        ignoreProfile: true,
      });
      expect(r.host.calc.record.saves).toEqual(["prompted"]);
      expect(r.host.calc.record.answers).toEqual(["keep"]);
      expect(policyCodes(r)).toEqual([allowed(3)]);
      expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    },
  );
});

// #1434 (lead ruling, option (c)): r15 to r17 saved the right edit, then pressed Ctrl+S until the
// save budget refused it, and never claimed `done`. The planner route's prompt drops "and close
// it", and the turn after a taken Save carries the closed code SAVE_TAKEN.

/**
 * A scripted model that reads its turn's text: a line that is exactly `SAVE_TAKEN` gets `done`;
 * any other turn gets the next of `script`, then Ctrl+S for ever (r17's turns 6 and 7).
 */
function saveTakenModel(script: readonly string[]) {
  let next = 0;
  const texts: string[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: 1500 });
    const text: string = JSON.parse(String(init?.body)).messages[0].content[1].text;
    texts.push(text);
    let answer = SAVE;
    if (text.split("\n").includes("SAVE_TAKEN")) answer = reply.done;
    else if (next < script.length) answer = script[next++] as string;
    return Response.json({
      content: [{ type: "text", text: answer }],
      usage: { input_tokens: 1500, output_tokens: 100 },
      stop_reason: "end_turn",
    });
  }) as typeof fetch;
  return { texts, request };
}

/**
 * The API route on the fake guest with `saveTakenModel`. `asOnMain`: the client main built
 * (`createPlanner` with the arm's PROMPT, and no codes reach it), for the same model on main.
 */
async function saveTakenShell(ws: Workspace, script: readonly string[], asOnMain = false) {
  const host = fakeGuestHost(ws.vmDir);
  const model = saveTakenModel(script);
  const r = await shellRun(ws, liveArgs(ws), {
    guest: host.guest.connect,
    agentIdentity: host.guest.agentIdentity,
    client: (key: string): ComputerUseModel => {
      if (!asOnMain) return liveModelClient(key, model.request);
      const main = createPlanner(model.request, { ANTHROPIC_API_KEY: key });
      return { act: (instruction, shot) => main.act(instruction, shot) };
    },
  });
  await host.guest.close();
  return { ...r, host, texts: model.texts };
}

type DecisionTurn = { kind: string; actionSeq: number | null; inputCode: string | null };
const decisionTurns = (r: { trace: { agent: { decisions: { turns: DecisionTurn[] }[] } } }) =>
  r.trace.agent.decisions[0]?.turns ?? [];
const guestSaveTaken = (r: {
  trace: { agent: { guest: { actions: { saveTaken: boolean | null }[] }[] } };
}) => r.trace.agent.guest[0]?.actions.map((a) => a.saveTaken);
const carries = (text: string) => text.split("\n").includes("SAVE_TAKEN");
const savePolicyCodes = (r: { trace: { agent: { policy: { entries: { code: string }[] }[] } } }) =>
  r.trace.agent.policy.map((p) => p.entries.map((e) => e.code));

describe("#1434: a correct run can end with done once a taken Save is answered SAVE_TAKEN", () => {
  it("ACCEPTANCE: after one taken Save the model sees SAVE_TAKEN and claims done: ALL_VERIFIED through the real gate", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await saveTakenShell(ws, TYPED.concat(SAVE));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(r.trace.verified).toEqual(["edit-qty"]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_DONE);
    // One Save, judged taken by the guest's save check; the turn after it carried the code.
    expect(guestSaveTaken(r)).toEqual([null, null, true]);
    expect(r.texts.map(carries)).toEqual([false, false, false, true]);
    expect(savePolicyCodes(r)).toEqual([allowed(3)]);
    expect(decisionTurns(r).map((t) => [t.kind, t.actionSeq, t.inputCode])).toEqual([
      ["click", 1, null],
      ["type_text", 2, null],
      ["press_key", 3, null],
      ["done", null, "SAVE_TAKEN"],
    ]);
  });

  it("CONTROL: the same model on main (the arm's PROMPT, no code) re-saves into the save budget: AGENT_FAILED", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await saveTakenShell(ws, TYPED.concat(SAVE), true);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.texts.some(carries)).toBe(false);
    expect(r.texts.every((t) => t.startsWith(`${PROMPT}\nTask: `))).toBe(true);
    // r17's record: Save taken, Save again (nothing left to save, not judged), third Save denied.
    expect(savePolicyCodes(r)).toEqual([[...allowed(4), "POLICY_DESTRUCTIVE_LIMIT"]]);
    expect(guestSaveTaken(r)).toEqual([null, null, true, null]);
    expect(decisionTurns(r).some((t) => t.kind === "done")).toBe(false);
    // The edit was saved all the same; only the claim was missing.
    expect(r.host.files.get(guestPath(QTY_FILE))).toEqual(QTY_DONE);
  });

  it("every turn the API route sends is PLANNER_PROMPT, then Task:, then the code only after the taken Save", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await saveTakenShell(ws, TYPED.concat(SAVE));
    const task = `${PLANNER_PROMPT}\nTask: ${QTY_STEP.instruction}`;
    expect(r.texts).toEqual([task, task, task, `${task}\nSAVE_TAKEN`]);
  });

  it("absent before any Save, and after a Save that was not taken (an unedited document: not judged)", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const failure = JSON.stringify({ claim: "failure" });
    const r = await saveTakenShell(ws, [reply.click(), reply.click(), SAVE, failure]);
    expect(guestSaveTaken(r)).toEqual([null, null, null]);
    expect(r.texts).toHaveLength(4);
    expect(r.texts.some(carries)).toBe(false);
    expect(decisionTurns(r).map((t) => t.inputCode)).toEqual([null, null, null, null]);
  });

  it("the subscription route: the call after the taken Save carries SAVE_TAKEN, the others do not, and it verifies", async () => {
    const ws = workspace(ONE_STEP);
    const r = await subscriptionShell(ws, [...TYPED, SAVE, reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const texts = r.claude.calls.map(
      (c: { stdin: string }) => JSON.parse(c.stdin).message.content[1].text as string,
    );
    const task = `${PLANNER_PROMPT}\nTask: ${QTY_STEP.instruction}`;
    expect(texts).toEqual([task, task, task, `${task}\nSAVE_TAKEN`]);
    expect(decisionTurns(r).map((t) => t.inputCode)).toEqual([null, null, null, "SAVE_TAKEN"]);
  });
});

// #1434 round 1 F2: the code must not tell the agent whether its edit is right.
const QTY_WRONG = utf8(documentCsv(QTY_SEED, [{ ...QTY_EDIT, newValue: "9999" }]));
const WRONG_SAVE: FakeOptions = {
  saved: (doc, typed) => {
    if (doc !== guestPath(QTY_FILE)) throw new Error("no such working copy");
    return typed ? QTY_WRONG : QTY_PRISTINE;
  },
};

async function wrongShell(ws: Workspace, script: readonly string[]) {
  const host = fakeGuestHost(ws.vmDir, WRONG_SAVE);
  const model = saveTakenModel(script);
  const r = await shellRun(ws, liveArgs(ws), {
    guest: host.guest.connect,
    agentIdentity: host.guest.agentIdentity,
    client: (key: string): ComputerUseModel => liveModelClient(key, model.request),
  });
  await host.guest.close();
  return { ...r, host, texts: model.texts };
}

describe("#1434 F2: SAVE_TAKEN does not depend on whether the edit is right", () => {
  it("a WRONG edit, saved, gets SAVE_TAKEN too; the done claim is refuted by the gate", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await wrongShell(ws, [reply.click(), reply.type("9999"), SAVE]);
    expect(guestSaveTaken(r)).toEqual([null, null, true]);
    expect(r.texts.map(carries)).toEqual([false, false, false, true]);
    expect(decisionTurns(r).map((t) => t.inputCode)).toEqual([null, null, null, "SAVE_TAKEN"]);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(onDisk(ws, QTY_FILE)).not.toEqual(QTY_DONE);
  });

  it("every turn text of a wrong run is byte-identical to the right run's", async () => {
    const right = await saveTakenShell(workspace(ONE_STEP, saveBudget(2)), TYPED.concat(SAVE));
    const wrong = await wrongShell(workspace(ONE_STEP, saveBudget(2)), [
      reply.click(),
      reply.type("9999"),
      SAVE,
    ]);
    expect(wrong.texts).toEqual(right.texts);
  });

  it("subscription route, wrong edit: same texts as the right run, STEP_REFUTED", async () => {
    const r = await subscriptionShell(
      workspace(ONE_STEP),
      [reply.click(), reply.type("9999"), SAVE, reply.done],
      WRONG_SAVE,
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    const texts = r.claude.calls.map(
      (c: { stdin: string }) => JSON.parse(c.stdin).message.content[1].text as string,
    );
    const task = `${PLANNER_PROMPT}\nTask: ${QTY_STEP.instruction}`;
    expect(texts).toEqual([task, task, task, `${task}\nSAVE_TAKEN`]);
  });
});

describe("an .xlsx or .ods working copy gets the same profile (the guest connection, driven directly)", () => {
  async function saveOn(ext: "xlsx" | "ods", options: FakeOptions = {}) {
    const ws = workspace();
    const rel = `sheets/qty.${ext}`;
    const seed = utf8(`seed ${ext}`);
    const saved = utf8(`saved ${ext}`);
    put(ws.evidenceRoot, join(RUN_ID, rel), seed);
    const host = fakeGuestHost(ws.vmDir, { ...options, saved: () => saved });
    const conn = await host.guest.connect({
      runId: RUN_ID,
      stepId: "edit-qty",
      guestDir: `C:\\myco\\plan-runs\\${RUN_ID}\\`,
      guestStateFile: guestPath(rel),
      stateFile: rel,
      hostStateFile: join(ws.evidenceRoot, RUN_ID, rel),
      guestVm: ws.vmDir,
    });
    await conn.channel.execute({
      tool: "press_key",
      arguments: { ...CALC_UI.cell, key: "ctrl+s" },
    });
    await host.guest.close();
    const launches = host.log.filter((e) => e[0] === "launch").map((e) => e[1]);
    return { host, launches, copy: host.files.get(guestPath(rel)), seed, saved, rel };
  }

  it.each(["xlsx", "ods"] as const)(
    ".%s: launched on the profile, no CSV filter; the Save writes it",
    async (ext) => {
      const r = await saveOn(ext);
      expect(r.launches).toEqual([
        [
          SOFFICE,
          "--accept=socket,host=127.0.0.1,port=2002;urp;",
          "--norestore",
          "--nologo",
          PROFILE_ARG,
          guestPath(r.rel),
        ],
      ]);
      expect(r.host.calc.record.saves).toEqual(["written"]);
      expect(r.copy).toEqual(r.saved);
    },
  );

  it("without the profile an .xlsx Save would prompt and write nothing; an .ods never prompts", async () => {
    const xlsx = await saveOn("xlsx", { ignoreProfile: true });
    expect(xlsx.host.calc.record.saves).toEqual(["prompted"]);
    expect(xlsx.copy).toEqual(xlsx.seed);
    const ods = await saveOn("ods", { ignoreProfile: true });
    expect(ods.host.calc.record.saves).toEqual(["written"]);
    expect(ods.copy).toEqual(ods.saved);
  });
});

// ---------------------------------------------------------------------------
// #1339 (#1224 runs c1-live-001-r3, r5, r6): a Save the policy counts must be a Save the guest does
// ---------------------------------------------------------------------------

/**
 * r3, r5 and r6 each ended with the third Save chord denied by the save budget (2 per step), and
 * in each the guest working copy was never written: byte-identical to the seed, with the staging
 * mtime, and in r6 with no Keep Current Format prompt on screen. The policy (`chord.ts`) counts
 * Ctrl+S AND Meta+S (Cmd, Super) as a Save and lets both through; on main the C1 desktop sent the
 * key to Cua as the model wrote it. On the Windows guest Meta is the Windows key: Win+S opens
 * Windows Search and Calc saves nothing, while the policy charges a Save. The fake Calc
 * (`fake-c1-calc.ts`) reads the key it is sent the way the Windows guest does.
 */
describe("#1339: a Save chord the policy counts as a Save writes the working copy", () => {
  it.each(["meta+s", "cmd+s", "super+s", "CMD+s", "Super+s"])(
    "ACCEPTANCE: %s is counted as a Save and writes the copy (main: counted, the copy stays the seed)",
    async (chord) => {
      const ws = workspace(ONE_STEP, saveBudget(2));
      const r = await liveShell(ws, [...TYPED, reply.key(chord), reply.done]);
      // The policy counted it as a Save (one destructive operation) and let it through...
      expect(policyCodes(r)).toEqual([allowed(3)]);
      // ...and the guest did one: Calc saved, the Windows shell got nothing.
      expect(r.host.calc.record.windowsKey).toEqual([]);
      expect(r.host.calc.record.saves).toEqual(["written"]);
      expect(guestCopy(r)).not.toEqual(QTY_PRISTINE);
      expect(guestCopy(r)).toEqual(QTY_DONE);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      // What reached Cua is the Windows Save chord, Ctrl+S, as Cua's schema takes it (#1344):
      // `s` with the Ctrl modifier apart, and no point to click first (rule 2).
      expect(
        r.host.mcpActions
          .filter((a) => a.name === "press_key")
          .map(({ args: { key, modifiers, x, y } }) => ({ key, modifiers, x, y })),
      ).toEqual([{ key: "s", modifiers: ["ctrl"], x: undefined, y: undefined }]);
    },
  );

  it("ACCEPTANCE: r6 replayed with Meta+S (three Save chords, save budget 2, unchanged): the first Save writes the copy; the third is still denied", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const meta = reply.key("meta+s");
    const r = await liveShell(ws, [...TYPED, meta, meta, meta, reply.done]);
    // The record r3, r5 and r6 share: every action allowed, then the third Save denied.
    expect(policyCodes(r)).toEqual([[...allowed(4), "POLICY_DESTRUCTIVE_LIMIT"]]);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    // Unlike r6 (and main), each counted Save is a Save the guest did: the copy is written.
    expect(r.host.calc.record.saves).toEqual(["written", "written"]);
    expect(r.host.calc.record.windowsKey).toEqual([]);
    expect(guestCopy(r)).toEqual(QTY_DONE);
  });

  it("the same on the subscription route (r3, r5 and r6's route)", async () => {
    const ws = workspace(ONE_STEP);
    const r = await subscriptionShell(ws, [...TYPED, reply.key("cmd+s"), reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(r.host.files.get(guestPath(QTY_FILE))).toEqual(QTY_DONE);
  });
});

describe("#1339: every way the model can save, with the guest log a live run records", () => {
  type GuestAction = {
    actionSeq: number;
    metaSentAsCtrl: boolean | null;
    copy: string;
    documentModified: boolean | null;
  };
  type PolicyEntry = { actionSeq: number; decision: string; effect: string; destructive: number };
  const guestLog = (r: Run, step = 0): GuestAction[] => r.trace.agent.guest[step].actions;
  const column = <K extends keyof GuestAction>(r: Run, k: K) => guestLog(r).map((a) => a[k]);
  /**
   * Each guest-log entry's class, as a reader gets it: the policy log's (#1334) `effect` at the
   * same `actionSeq`. The guest log does not repeat it.
   */
  const effects = (r: Run, step = 0) => {
    const entries: PolicyEntry[] = r.trace.agent.policy[step].entries;
    return guestLog(r, step).map((a) => entries.find((e) => e.actionSeq === a.actionSeq)?.effect);
  };
  const CLICK = reply.click();
  const TYPE = reply.type("4242");

  // [name, replies, the policy's class of each key, the log's meta column for each key, the
  // modified column]. Calc sets its flag only when the edit is committed: Enter or Tab commits
  // (true), a Ctrl+S on a pending edit commits and writes in one action (false after it).
  it.each([
    ["Ctrl+S", [CLICK, TYPE, SAVE], ["save"], [false], [false, false, false]],
    ["Meta+S", [CLICK, TYPE, reply.key("meta+s")], ["save"], [true], [false, false, false]],
    ["Cmd+S", [CLICK, TYPE, reply.key("cmd+s")], ["save"], [true], [false, false, false]],
    ["Super+S", [CLICK, TYPE, reply.key("super+s")], ["save"], [true], [false, false, false]],
    [
      "type, then Enter, then Ctrl+S",
      [CLICK, TYPE, reply.key("enter"), SAVE],
      ["key", "save"],
      [false, false],
      [false, false, true, false],
    ],
    [
      "type, then Tab, then Ctrl+S",
      [CLICK, TYPE, reply.key("tab"), SAVE],
      ["key", "save"],
      [false, false],
      [false, false, true, false],
    ],
  ] as const)(
    "%s: the copy is written, and the log reads the commit and the write",
    async (_n, replies, keyEffects, metas, modified) => {
      const ws = workspace(ONE_STEP, saveBudget(2));
      const r = await liveShell(ws, [...replies, reply.done]);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.host.calc.record.saves).toEqual(["written"]);
      expect(r.host.calc.record.windowsKey).toEqual([]);
      expect(guestCopy(r)).toEqual(QTY_DONE);
      const n = replies.length;
      expect(column(r, "actionSeq")).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      expect(effects(r)).toEqual(["click", "type", ...keyEffects]);
      expect(column(r, "metaSentAsCtrl")).toEqual([null, null, ...metas]);
      // The read-back after each action: the seed until the Save, then the edit.
      expect(column(r, "copy")).toEqual([...Array(n - 1).fill("seed"), "changed"]);
      // The typing alone never sets the flag: the edit is still in the cell editor.
      expect(column(r, "documentModified")).toEqual(modified);
    },
  );

  it("the fake follows Calc's commit rule: typing leaves the flag false; Enter sets it; Escape drops the edit", async () => {
    const ws = workspace(ONE_STEP);
    const typed = await liveShell(ws, [CLICK, TYPE, reply.key("escape"), SAVE, reply.done]);
    // Escape dropped the pending edit: the Save rewrote the unedited document.
    expect(typed.host.calc.record.saves).toEqual(["written"]);
    expect(guestCopy(typed)).toEqual(QTY_PRISTINE);
    expect(column(typed, "documentModified")).toEqual([false, false, false, false]);
    expect(typed.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
  });

  it("a Save on a pending edit with the format prompt up: the Save committed the edit (true) and wrote nothing (seed), the decisive 'reached Calc, nothing written' reading", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, TYPE, SAVE, reply.done], { ignoreProfile: true });
    expect(r.host.calc.record.saves).toEqual(["prompted"]);
    expect(effects(r)).toEqual(["click", "type", "save"]);
    // false before the save action, true after it, with the copy still the seed.
    expect(column(r, "documentModified")).toEqual([false, false, true]);
    expect(column(r, "copy")).toEqual(["seed", "seed", "seed"]);
  });

  it("the copy column compares every read-back with the staged seed, not the previous read-back: after a write it stays `changed`", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [CLICK, TYPE, SAVE, CLICK, SAVE, reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written", "written"]);
    expect(column(r, "copy")).toEqual(["seed", "seed", "changed", "changed", "changed"]);
  });

  it("the policy log and the guest log agree: every guest entry is an allowed decision at the same actionSeq, its class only in the policy log", async () => {
    const ws = workspace(ONE_STEP, saveBudget(1));
    const meta = reply.key("meta+s");
    const r = await liveShell(ws, [CLICK, TYPE, reply.key("enter"), meta, meta, reply.done]);
    const entries: PolicyEntry[] = r.trace.agent.policy[0].entries;
    // Five decisions; the fifth (a second Save over a budget of 1) is denied and never sent.
    expect(entries.map((e) => [e.actionSeq, e.effect, e.destructive, e.decision])).toEqual([
      [1, "click", 0, "allow"],
      [2, "type", 0, "allow"],
      [3, "key", 0, "allow"],
      [4, "save", 1, "allow"],
      [5, "save", 0, "deny"],
    ]);
    // The guest log holds exactly the allowed ones, by the same numbers.
    expect(column(r, "actionSeq")).toEqual(
      entries.filter((e) => e.decision === "allow").map((e) => e.actionSeq),
    );
    // A key's Meta column is set exactly where the policy's class is a key or a Save.
    expect(guestLog(r).map((a, i) => [effects(r)[i], a.metaSentAsCtrl])).toEqual([
      ["click", null],
      ["type", null],
      ["key", false],
      ["save", true],
    ]);
    // Nothing of the policy log's is repeated in the guest log.
    for (const a of guestLog(r))
      for (const k of ["tool", "chord", "effect", "destructive", "decision"])
        expect(a).not.toHaveProperty(k);
  });

  it.each([
    ["the toolbar Save button", [clickAt(CALC_UI.toolbarSave)]],
    ["File menu, then Save by click", [clickAt(CALC_UI.fileMenu), clickAt(CALC_UI.fileMenuSave)]],
  ] as const)(
    "%s: written; a click is a `click` to the policy and has no Meta column",
    async (_n, save) => {
      const ws = workspace(ONE_STEP);
      const r = await liveShell(ws, [CLICK, TYPE, ...save, reply.done]);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.host.calc.record.saves).toEqual(["written"]);
      expect(effects(r)).toEqual(["click", "type", ...save.map(() => "click")]);
      expect(column(r, "metaSentAsCtrl").every((c) => c === null)).toBe(true);
      expect(column(r, "copy").at(-1)).toBe("changed");
      expect(column(r, "documentModified").at(-1)).toBe(false);
    },
  );

  it("click to select, then Save with no edit: Calc rewrites the unedited document (with the seed's bytes in this fake, so the log cannot see it), the flag is never set, the gate refutes", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, SAVE, reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    // Calc wrote the file (its mtime would move), with the seed's bytes.
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(column(r, "documentModified")).toEqual([false, false]);
    expect(column(r, "copy")).toEqual(["seed", "seed"]);
  });

  // Was (before #1345 round 3): both STEP_REFUTED, the agent's. The Save from the cell editor is
  // now judged, and in both runs a reported-delivered action was lost: both halt as harness
  // faults, which is right whichever one it was.
  it("the pair the log cannot separate: typing lost then a Save that ran, and an edit left pending with the Save chord lost, read the same, and both halt", async () => {
    // Hypothesis 2: the typing never reached Calc; the Save ran and rewrote the unedited copy.
    const ws = workspace(ONE_STEP);
    const lostTyping = await liveShell(ws, [CLICK, TYPE, SAVE, reply.done], { typingLost: true });
    expect(lostTyping.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(lostTyping.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(lostTyping.host.calc.record.saves).toEqual(["written"]);
    // The chord never reached Calc; the edit stayed in the cell editor, nothing was written.
    const ws2 = workspace(ONE_STEP);
    const lostChord = await liveShell(ws2, [CLICK, TYPE, SAVE, reply.done], { keysLost: true });
    expect(lostChord.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(lostChord.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(lostChord.host.calc.record.saves).toEqual([]);
    // What the guest did differs; the log does not. The fake writes the seed's own bytes for an
    // unedited Save, the worst case for the log (LibreOffice 24.2 re-quotes the text cells, so
    // there the first run would read `changed`). Only the file's write time would tell.
    for (const r of [lostTyping, lostChord]) {
      expect(effects(r)).toEqual(["click", "type", "save"]);
      expect(column(r, "documentModified")).toEqual([false, false, false]);
      expect(column(r, "copy")).toEqual(["seed", "seed", "seed"]);
    }
    const strip = (r: Run) => JSON.stringify(r.trace.agent.guest);
    expect(strip(lostTyping)).toEqual(strip(lostChord));
  });

  it("the Meta budget matches what the guest did: Meta+S twice under a budget of 1, one counted, one written, the second denied", async () => {
    const ws = workspace(ONE_STEP, saveBudget(1));
    const meta = reply.key("meta+s");
    const r = await liveShell(ws, [CLICK, TYPE, meta, meta, reply.done]);
    expect(policyCodes(r)).toEqual([[...allowed(3), "POLICY_DESTRUCTIVE_LIMIT"]]);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    // The denied chord never reached the guest, so the log stops at the third action.
    expect(column(r, "actionSeq")).toEqual([1, 2, 3]);
    expect(effects(r)).toEqual(["click", "type", "save"]);
  });

  it("the guest log is closed codes only: no typed text, no key, no coordinate, no path; on both routes", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, TYPE, reply.key("cmd+s"), reply.done]);
    const ws2 = workspace(ONE_STEP);
    const s = await subscriptionShell(ws2, [CLICK, TYPE, reply.key("cmd+s"), reply.done]);
    for (const run of [r, s]) {
      const guest = run.trace.agent.guest;
      expect(guest).toHaveLength(1);
      expect(Object.keys(guest[0]).sort()).toEqual(["actions", "runId", "schema", "stepId"]);
      expect(guest[0]).toMatchObject({
        schema: "myco.planner.c1-guest-log/1",
        runId: RUN_ID,
        stepId: "edit-qty",
      });
      expect(C1_GUEST_LOG_SCHEMA).toBe("myco.planner.c1-guest-log/1");
      for (const a of guest[0].actions)
        expect(Object.keys(a).sort()).toEqual([
          "actionSeq",
          "copy",
          "cua",
          "deliveryMode",
          "documentModified",
          "escalated",
          "foreground",
          "keyTrace",
          "metaSentAsCtrl",
          "outcome",
          "saveTaken",
          "windowsAfter",
          "windowsBefore",
        ]);
      expect(guest[0].actions.map((a: { actionSeq: number }) => a.actionSeq)).toEqual([1, 2, 3]);
      expect(guest[0].actions[2]).toMatchObject({
        outcome: "delivered",
        deliveryMode: "background",
        escalated: false,
      });
      const text = JSON.stringify(guest);
      for (const leak of ["4242", "cmd", "ctrl+", "480", "120", "C:\\\\", "qty.csv"])
        expect(text).not.toContain(leak);
    }
  });

  it("a failing modified-flag read is logged null and never halts or fails the run", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, TYPE, SAVE, reply.done], { unoModifiedFails: true });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(column(r, "documentModified")).toEqual([null, null, null]);
    expect(r.traceText).not.toContain("secret-path");
  });

  it("a non-boolean modified-flag answer is logged null, and its value never reaches the trace", async () => {
    const ws = workspace(ONE_STEP);
    const odd = "uno-answer-not-a-flag-C:\\Users\\operator";
    const r = await liveShell(ws, [CLICK, TYPE, SAVE, reply.done], {
      unoModifiedAnswer: () => ({ call: "is_modified", value: odd }),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(column(r, "documentModified")).toEqual([null, null, null]);
    expect(r.traceText).not.toContain("uno-answer-not-a-flag");
  });

  it("the host's `{is_modified}` answer shape is read as the flag", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, TYPE, reply.key("enter"), SAVE, reply.done], {
      unoModifiedAnswer: (modified) => ({ is_modified: modified }),
    });
    expect(column(r, "documentModified")).toEqual([false, false, true, false]);
  });

  it("two steps: one guest log per step, in step order, each numbered from 1", async () => {
    const ws = workspace();
    const r = await liveShell(ws, [...EDIT, CLICK, TYPE, reply.key("enter"), SAVE, reply.done]);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const guest = r.trace.agent.guest;
    expect(guest.map((g: { stepId: string }) => g.stepId)).toEqual(["edit-qty", "edit-steps"]);
    expect(guestLog(r, 0).map((a) => a.actionSeq)).toEqual([1, 2, 3]);
    expect(guestLog(r, 1).map((a) => a.actionSeq)).toEqual([1, 2, 3, 4]);
    expect(guestLog(r, 1).map((a) => a.documentModified)).toEqual([false, false, true, false]);
    expect(effects(r, 1)).toEqual(["click", "type", "key", "save"]);
  });
});

describe("#1344 (c1-live-001-r7): a Ctrl+S delivered through the foreground escalation must save, or halt", () => {
  type GuestAction = Record<string, unknown> & {
    actionSeq: number;
    copy: string;
    documentModified: boolean | null;
  };
  type PolicyEntry = { actionSeq: number; decision: string; effect: string; destructive: number };
  const guestLog = (r: Run): GuestAction[] => r.trace.agent.guest[0].actions;
  const CLICK = reply.click();
  const TYPE = reply.type("4242");
  const ENTER = reply.key("enter");
  // r7's per-action record (#1224): click, type, a key that committed the edit, click, Save,
  // key, click, Save, click, key, and a third Save the save budget of 2 denied.
  const R7 = [CLICK, TYPE, ENTER, CLICK, SAVE, reply.key("escape"), CLICK, SAVE, CLICK, ENTER];
  const R7_REPLIES = [...R7, SAVE, reply.done];

  it("ACCEPTANCE: r7 replayed: the delivered foreground Ctrl+S leaves Calc modified and the copy the seed; the run halts HARNESS_HALT (guest-save-not-taken) at that Save (main: it goes on to AGENT_FAILED, as r7)", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, R7_REPLIES, { cuaKeys: "drop-mods" });
    // What the guest did, at main and here alike: the edit reached the document, no Save did.
    expect(r.host.calc.record.saves).toEqual([]);
    expect(r.host.calc.modified).toBe(true);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
    // A delivery fault is never an agent outcome (CLAUDE.md section 6): the run halts at the
    // first Save that did not take, with its closed code, before the model acts again.
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    // The host side sent the chord whole: the foreground retry carries the same key, with its
    // modifier (apart, as Cua's schema takes it: #1344), to the same pid and window as the
    // refused background attempt. Here the fake driver drops the modifiers anyway.
    const keys = r.host.mcpActions.filter((a) => a.name === "press_key");
    const saveCalls = keys.filter((a) => a.args.key === "s");
    expect(saveCalls.map((a) => a.args.delivery_mode)).toEqual([undefined, "foreground"]);
    const [bg, fg] = saveCalls.map((a) => a.args);
    expect(fg).toEqual({ ...bg, delivery_mode: "foreground" });
    expect(fg).toMatchObject({ pid: 4242, window_id: 77, key: "s", modifiers: ["ctrl"] });
    expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: HARNESS_FAULT_STAGE,
      code: "guest-save-not-taken",
      stepId: "edit-qty",
      detail: HARNESS_FAULT_TEXT,
    });
    expect(r.model.state.messages).toBe(5);
    // The policy counted the one Save that was really sent, and nothing after it.
    const entries: PolicyEntry[] = r.trace.agent.policy[0].entries;
    expect(entries.map((e) => [e.actionSeq, e.effect, e.destructive, e.decision])).toEqual([
      [1, "click", 0, "allow"],
      [2, "type", 0, "allow"],
      [3, "key", 0, "allow"],
      [4, "click", 0, "allow"],
      [5, "save", 1, "allow"],
    ]);
    // The guest log keeps the Save that did not take, with r7's columns and the verdict.
    const log = guestLog(r);
    expect(log.map((a) => a.actionSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(log.map((a) => a.documentModified)).toEqual([false, false, true, true, true]);
    expect(log.map((a) => a.copy)).toEqual(["seed", "seed", "seed", "seed", "seed"]);
    expect(log[4]).toMatchObject({
      outcome: "delivered",
      deliveryMode: "foreground",
      escalated: true,
      saveTaken: false,
    });
    expect(log.map((a) => a.saveTaken)).toEqual([null, null, null, null, false]);
    // Nothing of the step landed on the host: the evidence copy is the seed.
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it("control: the same run with a foreground key that reaches Calc whole saves at the first Save: ALL_VERIFIED", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [CLICK, TYPE, ENTER, CLICK, SAVE, reply.done], {
      cuaKeys: "faithful",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(guestCopy(r)).toEqual(QTY_DONE);
    const log = guestLog(r);
    expect(log[4]).toMatchObject({
      deliveryMode: "foreground",
      escalated: true,
      copy: "changed",
      documentModified: false,
      saveTaken: true,
    });
  });

  it("the guest log records Cua's response class per attempt and the window list around each key, as closed codes", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, R7_REPLIES, { cuaKeys: "drop-mods" });
    const save = guestLog(r)[4] as GuestAction;
    expect(save.cua).toEqual([
      {
        isError: true,
        code: "background_unavailable",
        effect: "refused",
        path: null,
        eventKind: "key_combo",
        foregroundRestored: null,
        verified: false,
      },
      {
        isError: false,
        code: null,
        effect: "unverifiable",
        path: null,
        eventKind: null,
        foregroundRestored: null,
        verified: false,
      },
    ]);
    const window = {
      targetListed: true,
      otherCalcWindows: 0,
      otherWindows: 1,
      firstListed: "other",
      foreground: "unknown",
    };
    expect(save.windowsBefore).toEqual(window);
    expect(save.windowsAfter).toEqual(window);
    // A click or typed text has no key to read windows around; its Cua class is still kept.
    expect(guestLog(r)[0]).toMatchObject({ windowsBefore: null, windowsAfter: null });
    expect((guestLog(r)[0] as GuestAction).cua).toHaveLength(1);
    const text = JSON.stringify(r.trace.agent.guest);
    for (const leak of ["4242", "ctrl+", "480", "qty.csv", "LibreOffice", "explorer", "SALFRAME"])
      expect(text).not.toContain(leak);
  });

  it("a Save that a Calc dialog already on screen swallowed is not a delivery fault: logged not taken, the run goes on", async () => {
    // The format prompt (a Calc that never read the profile) is up from an unedited first Save
    // (not judged); the typing and the second Save go to the prompt, which swallows them, and
    // the third Save is denied. Was (before #1345 round 3): click, type, then three Saves; the
    // first, from the cell editor, now halts (the prompt test above).
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [CLICK, SAVE, TYPE, SAVE, SAVE, reply.done], {
      ignoreProfile: true,
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.host.calc.record.saves).toEqual(["prompted", "swallowed"]);
    const log = guestLog(r);
    expect(log.map((a) => a.saveTaken)).toEqual([null, null, null, false]);
    expect(log[3]).toMatchObject({ documentModified: false, copy: "seed" });
    expect(log[3]?.windowsBefore).toMatchObject({ otherCalcWindows: 1 });
  });

  it("a Save on an unmodified document is not judged (Calc may rewrite it unchanged): saveTaken null, no save-check halt; with no key trace its modifier is unverified, so it halts guest-chord-unverified (#1361 r1)", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, SAVE, reply.done], { cuaKeys: "drop-mods" });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-chord-unverified");
    expect(guestLog(r).map((a) => a.saveTaken)).toEqual([null, null]);
  });

  it("a Save is given time to land: a write that shows only on a later read is taken (the settle polls use the shell's sleep)", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, TYPE, ENTER, SAVE, reply.done], {
      cuaKeys: "faithful",
      lateWrite: 2,
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(guestLog(r)[3]).toMatchObject({ saveTaken: true, copy: "changed" });
    expect(r.host.log.filter((l) => l[0] === "sleep" && l[1] === 500).length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // #1345 round 3: the verdict's repros (C1, C2), and every Save combination on the shell path
  // ---------------------------------------------------------------------------

  it("C1 repro: click, type, Ctrl+S with the chord's modifier dropped: the Save never reached Calc, HARNESS_HALT (guest-save-not-taken)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, TYPE, SAVE, reply.done], {
      cuaKeys: "drop-mods",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(r.trace.outcome).toBeNull();
    expect(r.host.calc.record.saves).toEqual([]);
    const log = guestLog(r);
    expect(
      log.map((a) => [a.outcome, a.deliveryMode, a.documentModified, a.copy, a.saveTaken]),
    ).toEqual([
      ["delivered", "background", false, "seed", null],
      ["delivered", "background", false, "seed", null],
      ["delivered", "foreground", false, "seed", false],
    ]);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
  });

  it("C1 control: the same replies with the chord delivered whole: ALL_VERIFIED, the Save taken (copy changed)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, TYPE, SAVE, reply.done], {
      cuaKeys: "faithful",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(guestLog(r).at(2)).toMatchObject({
      documentModified: false,
      copy: "changed",
      saveTaken: true,
    });
  });

  it.each(["control+s", "CTRL+s"])("C2: %s not taken halts", async (key) => {
    const r = await liveShell(
      workspace(ONE_STEP),
      [CLICK, TYPE, ENTER, reply.key(key), reply.done],
      {
        cuaKeys: "drop-mods",
      },
    );
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(guestLog(r).at(3)).toMatchObject({ saveTaken: false, documentModified: true });
  });

  it.each(["control+s", "CTRL+s"])("C2 control: %s taken goes on", async (key) => {
    const r = await liveShell(
      workspace(ONE_STEP),
      [CLICK, TYPE, ENTER, reply.key(key), reply.done],
      {
        cuaKeys: "faithful",
      },
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(guestLog(r).at(3)?.saveTaken).toBe(true);
  });

  const HALT = PLAN_RUN_EXIT.HARNESS_HALT;
  const VERIFIED = PLAN_RUN_EXIT.ALL_VERIFIED;
  const REFUTED = PLAN_RUN_EXIT.STEP_REFUTED;
  const PENDING = [CLICK, TYPE];
  const NOT_TAKEN = "guest-save-not-taken";
  // #1361 r1: a foreground Save from an agent without the key trace (the rows with `cuaKeys` and
  // no `keyTrace`) has an unverified modifier, so unless the Save was seen to take it halts:
  // #1348's code when it was seen not to, and `guest-chord-unverified` when it was not judged.
  const UNVERIFIED = "guest-chord-unverified";
  // (edit before the Save) x (chord spelling) x (delivery) -> (exit, saveTaken, refusal code).
  it.each([
    ["pending", PENDING, "ctrl+s", { cuaKeys: "faithful" }, VERIFIED, true, null],
    ["pending", PENDING, "ctrl+s", { cuaKeys: "drop-mods" }, HALT, false, NOT_TAKEN],
    ["pending", PENDING, "control+s", { cuaKeys: "faithful" }, VERIFIED, true, null],
    ["pending", PENDING, "control+s", { cuaKeys: "drop-mods" }, HALT, false, NOT_TAKEN],
    ["pending", PENDING, "CTRL+s", { cuaKeys: "drop-mods" }, HALT, false, NOT_TAKEN],
    ["pending", PENDING, "meta+s", { cuaKeys: "faithful" }, VERIFIED, true, null],
    ["pending", PENDING, "meta+s", { cuaKeys: "drop-mods" }, HALT, false, NOT_TAKEN],
    ["pending", PENDING, "ctrl+s", {}, VERIFIED, true, null],
    ["pending", PENDING, "ctrl+s", { keysLost: true }, HALT, false, NOT_TAKEN],
    ["pending", PENDING, "ctrl+s", { typingLost: true }, HALT, false, NOT_TAKEN],
    ["pending", PENDING, "ctrl+s", { cuaKeys: "faithful", lateWrite: 2 }, VERIFIED, true, null],
    [
      "pending",
      PENDING,
      "ctrl+s",
      { cuaKeys: "faithful", ignoreProfile: true },
      HALT,
      false,
      NOT_TAKEN,
    ],
    [
      "pending",
      PENDING,
      "ctrl+s",
      { cuaKeys: "drop-mods", unoModifiedFails: true },
      HALT,
      null,
      UNVERIFIED,
    ],
    [
      "committed by Enter",
      [CLICK, TYPE, ENTER],
      "ctrl+s",
      { cuaKeys: "faithful" },
      VERIFIED,
      true,
      null,
    ],
    [
      "committed by Enter",
      [CLICK, TYPE, ENTER],
      "ctrl+s",
      { cuaKeys: "drop-mods" },
      HALT,
      false,
      NOT_TAKEN,
    ],
    ["committed by Enter", [CLICK, TYPE, ENTER], "ctrl+s", { keysLost: true }, REFUTED, null, null],
    [
      "committed by Tab",
      [CLICK, TYPE, reply.key("tab")],
      "ctrl+s",
      { cuaKeys: "drop-mods" },
      HALT,
      false,
      NOT_TAKEN,
    ],
    [
      "dropped by Escape",
      [CLICK, TYPE, reply.key("escape")],
      "ctrl+s",
      { cuaKeys: "faithful" },
      HALT,
      null,
      UNVERIFIED,
    ],
    [
      "dropped by Escape",
      [CLICK, TYPE, reply.key("escape")],
      "ctrl+s",
      { cuaKeys: "drop-mods" },
      HALT,
      null,
      UNVERIFIED,
    ],
    ["no edit", [CLICK], "ctrl+s", { cuaKeys: "faithful" }, HALT, null, UNVERIFIED],
    ["no edit", [CLICK], "ctrl+s", { cuaKeys: "drop-mods" }, HALT, null, UNVERIFIED],
    // With the run's own agent (the key trace), a held modifier on an unjudged Save goes on.
    [
      "dropped by Escape",
      [CLICK, TYPE, reply.key("escape")],
      "ctrl+s",
      { cuaKeys: "faithful", keyTrace: "hook" },
      REFUTED,
      null,
      null,
    ],
    ["no edit", [CLICK], "ctrl+s", { cuaKeys: "faithful", keyTrace: "hook" }, REFUTED, null, null],
    ["no edit", [CLICK], "control+s", { keysLost: true }, REFUTED, null, null],
  ] as const)(
    "combination: edit %s, %s, delivery %j -> exit %i, saveTaken %s",
    async (_edit, before, key, options, exit, taken, code) => {
      const r = await liveShell(
        workspace(ONE_STEP),
        [...before, reply.key(key), reply.done],
        options,
      );
      expect(r.code).toBe(exit);
      expect(guestLog(r).at(before.length)?.saveTaken).toBe(taken);
      expect(r.trace.refusal?.code ?? null).toBe(code);
    },
  );
});

describe("#1350 (c1-live-001-r8): a foreground-escalated Ctrl+S reaches Calc's own window", () => {
  type GuestAction = Record<string, unknown> & { saveTaken: boolean | null };
  const guestLog = (r: Run): GuestAction[] => r.trace.agent.guest[0].actions;
  const CLICK = reply.click();
  const TYPE = reply.type("4242");
  const R8 = [CLICK, TYPE, CLICK, SAVE, reply.done];
  const TARGET = { kind: "target", windowClass: "calc-frame" };

  it("REPRO: r8's shape, myco-agent's python.exe console over Calc holding the foreground: Calc is raised by its handle and verified before the chord, and the Save is taken: ALL_VERIFIED (main: HARNESS_HALT guest-save-not-taken, the chord lost to the console)", async () => {
    const r = await liveShell(workspace(ONE_STEP), R8, { cuaKeys: "faithful", cover: "console" });
    expect(r.trace.refusal).toBeNull();
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(guestCopy(r)).toEqual(QTY_DONE);
    // The one foreground key went to Calc's frame (handle 77), not the console (90).
    expect(r.host.foregroundKeys).toEqual([{ key: "ctrl+s", to: 77 }]);
    // The agent was asked to raise exactly the operator-found Calc window, by handle and pid,
    // once, for the escalated key only (clicks and typing are background deliveries).
    const raises = r.host.log.filter((l) => l[0] === "foreground");
    expect(raises).toEqual([
      ["foreground", { hwnd: 77, pid: 4242 }],
      ["foreground", {}],
    ]);
    const save = guestLog(r)[3] as GuestAction;
    expect(save).toMatchObject({
      outcome: "delivered",
      deliveryMode: "foreground",
      escalated: true,
      saveTaken: true,
      copy: "changed",
      foreground: { verified: true, atChord: TARGET, after: TARGET },
    });
    // r8's window list at the Save: the console listed first, over Calc.
    expect(save.windowsBefore).toMatchObject({ firstListed: "other", otherCalcWindows: 0 });
    // Background deliveries never escalate, so they carry no foreground record.
    expect(guestLog(r).map((a) => a.foreground === null)).toEqual([true, true, true, false]);
  });

  it("the same with another app's window over Calc: raised, verified, taken", async () => {
    const r = await liveShell(workspace(ONE_STEP), R8, { cuaKeys: "faithful", cover: "other-app" });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.foregroundKeys).toEqual([{ key: "ctrl+s", to: 77 }]);
    expect(guestLog(r)[3]?.foreground).toEqual({ verified: true, atChord: TARGET, after: TARGET });
  });

  it.each([
    ["stuck", { kind: "other", windowClass: "console" }],
    ["unknown-op", null],
    ["no-window", null],
  ] as const)(
    "a foreground that cannot be verified (the agent's raise %s) is a harness halt with its own code: the chord is never sent, and the identity is logged",
    async (raise, atChord) => {
      const ws = workspace(ONE_STEP);
      const r = await liveShell(ws, R8, {
        cuaKeys: "faithful",
        cover: "console",
        raise,
      });
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual({
        stage: HARNESS_FAULT_STAGE,
        code: "guest-foreground-unverified",
        stepId: "edit-qty",
        detail: HARNESS_FAULT_TEXT,
      });
      // No foreground key was sent: nothing reached the console or Calc.
      expect(r.host.foregroundKeys).toEqual([]);
      const keys = r.host.mcpActions.filter((a) => a.name === "press_key");
      expect(keys.map((a) => a.args.delivery_mode)).toEqual([undefined]);
      expect(r.host.calc.record.saves).toEqual([]);
      const log = guestLog(r);
      expect(log).toHaveLength(4);
      expect(log[3]).toMatchObject({
        outcome: "routing-refused",
        deliveryMode: "background",
        escalated: false,
        copy: "unknown",
        saveTaken: null,
        foreground: { verified: false, atChord, after: null },
      });
      const text = JSON.stringify(r.trace);
      for (const leak of ["secret-path", "UNKNOWN_OP", "ConsoleWindowClass", "python", "5616"])
        expect(text).not.toContain(leak);
      expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it("Calc's own dialog in front of its frame is Calc's (the agent's) state, not a cover: verified, and #1348's dialog rule decides the Save", async () => {
    // The format prompt is up (a Calc that never read the profile) from an unedited first Save;
    // the typing and the second Save go to the prompt. Raising the frame activates the prompt.
    const r = await liveShell(
      workspace(ONE_STEP, saveBudget(2)),
      [CLICK, SAVE, TYPE, SAVE, reply.done],
      {
        cuaKeys: "faithful",
        ignoreProfile: true,
        // #1361 r1: the run's own agent, so the Save's modifier is verified (`held`) and the
        // dialog rule alone decides it; without the trace it halts guest-chord-unverified.
        keyTrace: "hook",
      },
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    const log = guestLog(r);
    expect(log[3]).toMatchObject({
      saveTaken: false,
      foreground: {
        verified: true,
        atChord: { kind: "calc", windowClass: "calc-other" },
      },
    });
    expect(log[3]?.windowsBefore).toMatchObject({ otherCalcWindows: 1 });
  });

  it("#1348's halt holds: Calc raised and verified, but the Save still not taken (the modifier dropped) halts guest-save-not-taken", async () => {
    const r = await liveShell(workspace(ONE_STEP), R8, { cuaKeys: "drop-mods", cover: "console" });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(r.host.foregroundKeys).toEqual([{ key: "s", to: 77 }]);
    expect(guestLog(r)[3]).toMatchObject({
      saveTaken: false,
      foreground: { verified: true, atChord: TARGET },
    });
  });
});

describe("c1GuestKey: what a policy-allowed key is sent to the Windows guest as", () => {
  it.each([
    ["meta+s", "ctrl+s"],
    ["cmd+s", "ctrl+s"],
    ["super+s", "ctrl+s"],
    ["CMD+s", "ctrl+s"],
    ["Meta+s", "ctrl+s"],
    ["meta+c", "ctrl+c"],
    ["cmd+z", "ctrl+z"],
    ["meta+shift+z", "ctrl+shift+z"],
    ["cmd+left", "ctrl+left"],
    ["meta+backspace", "ctrl+backspace"],
    ["meta+meta+s", "ctrl+s"],
  ])("%s is sent as %s", (key, sent) => {
    expect(c1GuestKey(key)).toEqual({ key: sent, metaAsCtrl: true });
  });

  it.each([
    "ctrl+s",
    "Ctrl+s",
    "control+s",
    "enter",
    "tab",
    "s",
    "f2",
    "shift+tab",
    "ctrl+meta+s",
    "meta",
    "win+s",
    "",
  ])("%j is sent exactly as given", (key) => {
    expect(c1GuestKey(key)).toEqual({ key, metaAsCtrl: false });
  });
});

// ---------------------------------------------------------------------------
// #1354 (run c1-live-001-r9): the run uses the myco-agent in its own checkout
// ---------------------------------------------------------------------------

describe("#1354 (c1-live-001-r9): a C1 run uses the myco-agent in its own checkout, or halts", () => {
  /** The manifest hash of `agent/myco_agent/**` in this checkout: the run's agent tree. */
  const AT_COMMIT = testManifestHash(join(AGENT_DIR, "myco_agent"));
  const liveWith = async (options: FakeOptions) => {
    const ws = workspace();
    return { ...(await liveShell(ws, [...EDIT, ...EDIT], options)), ws };
  };

  it("REPRO: an agent whose code differs from the run's checkout is refused: HARNESS_HALT (guest-setup-agent-identity), 0 model calls, both hashes in the trace (main: it runs, ALL_VERIFIED)", async () => {
    const r = await liveWith({ guestAgent: "stale" });
    expectSetupHalt(r, "guest-setup-agent-identity");
    expect(r.trace.rounds).toEqual([]);
    expect(r.trace.agent.guestAgent).toEqual({
      expected: AT_COMMIT,
      reported: STALE_AGENT_MANIFEST,
      match: false,
    });
    // Refused before any step: no Calc, no working copy, no Cua channel.
    expect(r.host.log.filter((e) => e[0] === "launch" || e[0] === "writeFile")).toEqual([]);
    expect(r.host.mcpActions).toEqual([]);
    expect(onDisk(r.ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it("r9 fixed: the snapshot's stale agent is replaced by the per-run deploy in the run's checkout, after the driver check and before the agent start: ALL_VERIFIED, the hashes match in the trace", async () => {
    const r = await liveWith({});
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.guestAgent).toEqual({
      expected: AT_COMMIT,
      reported: AT_COMMIT,
      match: true,
    });
    const deploy = [
      "execFileSync",
      "bash",
      [DEPLOY_SCRIPT, "--agent-only", AGENT_DIR, join(r.ws.vmDir, "ssh_config")],
      { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 },
    ];
    // Once per run (two steps, one deploy), between the driver check and the agent start.
    const deploys = r.host.log.filter((e) => e[1] === "bash");
    expect(deploys).toEqual([deploy]);
    const at = r.host.log.findIndex((e) => e[1] === "bash");
    const driver = r.host.log.findIndex(
      (e) => Array.isArray(e[2]) && e[2][0] === "C:\\myco\\bin\\cua-driver.exe status",
    );
    const start = r.host.log.findIndex(
      (e) => Array.isArray(e[2]) && String(e[2][0]).startsWith("& powershell"),
    );
    expect(driver).toBeGreaterThanOrEqual(0);
    expect(driver).toBeLessThan(at);
    expect(at).toBeLessThan(start);
    // The deploy is handed no token: not in its argv, and no environment of its own.
    expect(JSON.stringify(deploys)).not.toContain(TOKEN);
    expect(JSON.stringify(deploys)).not.toContain("env");
    // The identity is logged as hashes only.
    expect(r.host.logLines).toContain(
      `${C1_PLAN_LOG_LABEL} myco-agent in the run's checkout ${AT_COMMIT}; the guest's agent reports ${AT_COMMIT}`,
    );
  });

  it.each([
    ["no-hash", "an agent that predates the hash (no agent_manifest)"],
    ["garbled", "an agent that answers a value that is not a hash"],
  ] as const)(
    "%s: %s is refused (guest-setup-agent-identity); its answer never reaches the trace or a stream",
    async (guestAgent, _what) => {
      const r = await liveWith({ guestAgent });
      expectSetupHalt(r, "guest-setup-agent-identity");
      expect(r.trace.agent.guestAgent).toEqual({
        expected: AT_COMMIT,
        reported: null,
        match: false,
      });
      for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr, r.host.logLines.join("\n")])
        expect(text).not.toContain("secret-path");
    },
  );

  it("a deploy that fails: HARNESS_HALT (guest-setup-agent-deploy), no agent started, no token read, its error text kept out", async () => {
    const r = await liveWith({ deployFails: true });
    expectSetupHalt(r, "guest-setup-agent-deploy");
    expect(r.trace.agent.guestAgent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
    const commands = r.host.log.map((e) => (Array.isArray(e[2]) ? String(e[2][0]) : ""));
    expect(commands.some((c) => c.startsWith("& powershell"))).toBe(false);
    expect(commands).not.toContain("Get-Content C:\\ProgramData\\Myco\\agent.token");
    expect(r.host.tokens).toEqual([]);
    for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr])
      expect(text).not.toContain("secret-path");
  });

  it("an agent that never answers the ping: HARNESS_HALT (guest-setup-ping), the run's hash recorded, none reported", async () => {
    const r = await liveWith({ failAt: "ping" });
    expectSetupHalt(r, "guest-setup-ping");
    expect(r.trace.agent.guestAgent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
  });

  it("each refusal is a harness halt, never an agent outcome (CLAUDE.md section 6)", async () => {
    for (const options of [
      { guestAgent: "stale" },
      { guestAgent: "no-hash" },
      { deployFails: true },
    ] as const) {
      const r = await liveWith(options);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.code).not.toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(r.trace.outcome).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// #1365 (run c1-live-001-r11): no console window, and exactly one agent on the port
// ---------------------------------------------------------------------------

describe("#1365 (c1-live-001-r11): the run's agent starts with no window, and is the only one", () => {
  const liveWith = async (options: FakeOptions) => {
    const ws = workspace();
    return { ...(await liveShell(ws, [...EDIT, ...EDIT], options)), ws };
  };
  const commands = (r: Awaited<ReturnType<typeof liveWith>>) =>
    r.host.log.map((e) => (Array.isArray(e[2]) ? String(e[2][0]) : ""));

  it("REPRO: the run starts the agent with the no-window command (main: LibreOffice's console python.exe)", async () => {
    const r = await liveWith({});
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const starts = commands(r).filter((c) => c.startsWith("& powershell"));
    expect(starts).toEqual([PINNED_AGENT_START]);
  });

  it("a clean start: the read after the stop shows none, the read after the ping shows one, ALL_VERIFIED", async () => {
    const r = await liveWith({});
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const c = commands(r);
    const reads = c.flatMap((cmd, i) => (cmd === PINNED_AGENT_PROCESS_QUERY ? [i] : []));
    expect(reads).toHaveLength(2);
    const start = c.findIndex((cmd) => cmd.startsWith("& powershell"));
    const ping = r.host.log.findIndex((e) => e[0] === "ping");
    const deploy = r.host.log.findIndex((e) => e[1] === "bash");
    expect(deploy).toBeLessThan(reads[0] as number);
    expect(reads[0]).toBeLessThan(start);
    expect(ping).toBeLessThan(reads[1] as number);
  });

  it.each([
    [1, "REPRO: one stale agent left after the deploy's stop"],
    [2, "two stale agents left after the deploy's stop"],
  ] as const)(
    "%i survivor(s): %s: HARNESS_HALT (guest-setup-agent-stopped), the agent never started, no token read (main: it runs)",
    async (survivors, _what) => {
      const r = await liveWith({ survivors });
      expectSetupHalt(r, "guest-setup-agent-stopped");
      expect(commands(r).some((c) => c.startsWith("& powershell"))).toBe(false);
      expect(r.host.tokens).toEqual([]);
      expect(r.host.mcpActions).toEqual([]);
      expect(onDisk(r.ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it("REPRO: two agents on the port after the start (r11: two trees on 8765): HARNESS_HALT (guest-setup-agent-unique), before the identity check and any step (main: it runs)", async () => {
    const r = await liveWith({ startedAgents: 2 });
    expectSetupHalt(r, "guest-setup-agent-unique");
    // Refused before the identity check: the run's hash is known, none was compared.
    expect(r.trace.agent.guestAgent).toEqual({
      expected: testManifestHash(join(AGENT_DIR, "myco_agent")),
      reported: null,
      match: false,
    });
    expect(r.host.log.filter((e) => e[0] === "launch" || e[0] === "writeFile")).toEqual([]);
    expect(r.host.mcpActions).toEqual([]);
  });

  it.each([
    ["throws", "guest-setup-agent-stopped"],
    ["garbled", "guest-setup-agent-stopped"],
  ] as const)(
    "fail closed: a process read that %s halts (%s); its text never reaches the trace, a stream or the log",
    async (processRead, code) => {
      const r = await liveWith({ processRead });
      expectSetupHalt(r, code);
      for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr, r.host.logLines.join("\n")])
        expect(text).not.toContain("secret-path");
    },
  );

  // #1367 round 1, B1 (mutant M22: a failed read at agent-unique swallowed, the run went on).
  it.each([
    ["throws", "a read after the ping that fails"],
    ["garbled", "a read after the ping that answers something else"],
  ] as const)(
    "fail closed (round 1, B1): only the read after the ping %s: HARNESS_HALT (guest-setup-agent-unique), after the ping, before the identity check and any step; its text never leaks (%s)",
    async (processReadAfterPing, _what) => {
      const r = await liveWith({ processReadAfterPing });
      expectSetupHalt(r, "guest-setup-agent-unique");
      const c = commands(r);
      // The read after the stop answered: the agent was started and pinged.
      expect(c.filter((cmd) => cmd === PINNED_AGENT_PROCESS_QUERY)).toHaveLength(2);
      expect(c.filter((cmd) => cmd.startsWith("& powershell"))).toEqual([PINNED_AGENT_START]);
      expect(r.host.log.some((e) => e[0] === "ping")).toBe(true);
      // Refused before the identity check and before any step.
      expect(r.trace.agent.guestAgent).toEqual({
        expected: testManifestHash(join(AGENT_DIR, "myco_agent")),
        reported: null,
        match: false,
      });
      expect(r.host.log.filter((e) => e[0] === "launch" || e[0] === "writeFile")).toEqual([]);
      expect(r.host.mcpActions).toEqual([]);
      expect(r.trace.outcome).toBeNull();
      expect(r.model.state.messages).toBe(0);
      for (const text of [JSON.stringify(r.trace), r.stdout, r.stderr, r.host.logLines.join("\n")])
        expect(text).not.toContain("secret-path");
    },
  );

  // #1392 (C1 r12): the agent's python-core child quotes every argument (`"-m" "myco_agent"`).
  it("REPRO (#1392): r12's guest, stub 3976 and its quoted child 4152 listening: the run passes agent-unique and runs, ALL_VERIFIED (main: HARNESS_HALT guest-setup-agent-unique)", async () => {
    const r = await liveWith({ r12: true });
    expect(r.trace.refusal).toBeNull();
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.guestAgent).toEqual({
      expected: testManifestHash(join(AGENT_DIR, "myco_agent")),
      reported: testManifestHash(join(AGENT_DIR, "myco_agent")),
      match: true,
    });
    const c = commands(r);
    expect(c.filter((cmd) => isAgentProcessRead(cmd))).toEqual([
      PINNED_AGENT_PROCESS_QUERY,
      PINNED_AGENT_PROCESS_QUERY,
    ]);
  });

  it("no agent left running after the start (it died): HARNESS_HALT (guest-setup-agent-unique)", async () => {
    const r = await liveWith({ startedAgents: 0 });
    expectSetupHalt(r, "guest-setup-agent-unique");
  });

  it("each is a harness halt, never an agent outcome (CLAUDE.md section 6)", async () => {
    for (const options of [
      { survivors: 1 },
      { survivors: 2 },
      { startedAgents: 2 },
      { processRead: "throws" },
      { processReadAfterPing: "throws" },
      { processReadAfterPing: "garbled" },
    ] as const) {
      const r = await liveWith(options);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.code).not.toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(r.trace.outcome).toBeNull();
      expect(r.model.state.messages).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// #1359 (run c1-live-001-r10): a Ctrl+S delivered to a verified Calc frame still doesn't save
// ---------------------------------------------------------------------------

describe("#1359 (c1-live-001-r10): the guest's key trace judges a foreground chord's modifiers", () => {
  type Chord = Record<string, unknown> & { modifier: string };
  type Action = Record<string, unknown> & { keyTrace: Chord | null; saveTaken: boolean | null };
  const actions = (r: Run): Action[] => r.trace.agent.guest[0].actions;
  const CLICK = reply.click();
  const TYPE = reply.type("4242");
  /** r10's actions: click, type, click, Ctrl+S (escalated to a verified foreground). */
  const R10 = [CLICK, TYPE, CLICK, SAVE, reply.done];
  const SHOT = `C:\\myco\\plan-shots\\${RUN_ID}\\edit-qty-k1.png`;
  const VERIFIED = {
    verified: true,
    atChord: { kind: "target", windowClass: "calc-frame" },
    after: { kind: "target", windowClass: "calc-frame" },
  };
  const ev = (key: string, down: boolean) => ({ key, down, injected: true });

  it("REPRO (H4): r10 replayed with the foreground path dropping Ctrl: the trace sees a bare `s`, and the run halts HARNESS_HALT (guest-chord-modifiers-wrong) at the Save (main: guest-save-not-taken, no trace)", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, { cuaKeys: "drop-mods", keyTrace: "hook" });
    // What the guest did: the Save never reached Calc.
    expect(r.host.calc.record.saves).toEqual([]);
    expect(guestCopy(r)).toEqual(QTY_PRISTINE);
    expect(r.host.foregroundKeys).toEqual([{ key: "s", to: 77 }]);
    // A delivery fault is never an agent outcome; its code now says which.
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: HARNESS_FAULT_STAGE,
      code: "guest-chord-modifiers-wrong",
      stepId: "edit-qty",
      detail: HARNESS_FAULT_TEXT,
    });
    const log = actions(r);
    expect(log.map((a) => a.keyTrace)).toEqual([null, null, null, expect.any(Object)]);
    const save = log[3] as Action;
    // #1351's verified foreground and #1348's verdict are both kept beside the trace.
    expect(save).toMatchObject({
      deliveryMode: "foreground",
      escalated: true,
      foreground: VERIFIED,
      saveTaken: false,
    });
    expect(save.keyTrace).toEqual({
      events: [ev("key", true), ev("key", false)],
      overflow: 0,
      modsBefore: [],
      modsAfter: [],
      caretBefore: false,
      caretAfter: false,
      cellBefore: { kind: "text", length: 4 },
      cellAfter: { kind: "text", length: 4 },
      cellSame: true,
      screenshot: SHOT,
      // #1344 rule 3: Calc's flag around the key (the edit still pending: false both times);
      // the bare `s` neither moved the cell nor took the focus out of the cell editor.
      modifiedBefore: false,
      modifiedAfter: false,
      cellMoved: false,
      focusBefore: FOCUS_EDIT,
      focusAfter: FOCUS_EDIT,
      modifier: "dropped",
      arrival: "hook-saw-key",
      // #1410: a Save has no effect rule here (the save check judges it).
      effectSeen: null,
      editPending: true,
    });
    // The agent was asked to watch for `S` (0x53), around the one foreground key.
    const probes = r.host.log.filter((l) => l[0] === "keyTrace" || l[0] === "screenshotTo");
    expect(probes).toEqual([
      ["keyTrace", { phase: "start", vk: 0x53 }],
      ["keyTrace", { phase: "stop" }],
      ["screenshotTo", SHOT],
    ]);
  });

  it("control: the same run with the chord delivered whole: the trace sees Ctrl held at `s`, Calc saves, ALL_VERIFIED", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, { cuaKeys: "faithful", keyTrace: "hook" });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    const save = actions(r)[3] as Action;
    expect(save.saveTaken).toBe(true);
    expect(save.keyTrace).toMatchObject({
      events: [ev("ctrl", true), ev("key", true), ev("key", false), ev("ctrl", false)],
      modifier: "held",
      editPending: true,
    });
  });

  it("the key posted rather than injected (the trace sees nothing): `hook-saw-none`, and #1348's halt still fires on a Save that did not take", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, {
      cuaKeys: "drop-mods",
      keyTrace: "posted",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(actions(r)[3]?.keyTrace).toMatchObject({ events: [], modifier: "hook-saw-none" });
  });

  it("an agent without the probes: the trace is unreadable, nothing else changes (main's halt on a lost Save)", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, { cuaKeys: "drop-mods" });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(actions(r)[3]?.keyTrace).toEqual({
      events: null,
      overflow: null,
      modsBefore: null,
      modsAfter: null,
      caretBefore: null,
      caretAfter: null,
      cellBefore: null,
      cellAfter: null,
      cellSame: null,
      screenshot: null,
      // #1344 rule 3: the flag is read over UNO, which this agent has; nothing changed, but
      // the cell and the hook are unread, so the arrival is unreadable.
      modifiedBefore: false,
      modifiedAfter: false,
      cellMoved: null,
      focusBefore: null,
      focusAfter: null,
      modifier: "unreadable",
      arrival: "unreadable",
      effectSeen: null,
      editPending: true,
    });
    // The key was still sent, once, in the foreground.
    expect(r.host.foregroundKeys).toEqual([{ key: "s", to: 77 }]);
  });

  it("a modifier stuck down beside the chord's own (Ctrl+Alt+S arrives): `extra`, HARNESS_HALT (guest-chord-modifiers-wrong)", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, {
      cuaKeys: "drop-mods",
      keyTrace: "hook",
      stuckMods: ["ctrl", "alt"],
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    expect(actions(r)[3]?.keyTrace).toMatchObject({
      modsBefore: ["ctrl", "alt"],
      modifier: "extra",
    });
  });

  it("a stuck Ctrl with the modifier dropped still reads `held` (Calc sees Ctrl+S): the halt is #1348's, not the chord's", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, {
      cuaKeys: "drop-mods",
      keyTrace: "hook",
      stuckMods: ["ctrl"],
    });
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(actions(r)[3]?.keyTrace).toMatchObject({ modifier: "held" });
  });

  it("a non-Save chord that loses its modifier (Ctrl+Z arrives as `z`) halts too: the harness sent another key", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("ctrl+z"), reply.done], {
      cuaKeys: "drop-mods",
      keyTrace: "hook",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    expect(actions(r)[1]).toMatchObject({ saveTaken: null, keyTrace: { modifier: "dropped" } });
  });

  // #1361 round 1 (B1): a foreground chord whose modifiers the trace cannot confirm is never
  // scored against the agent. V1 and V2 are the verifier's repros; at eebc57c0 both exited 1
  // (STEP_REFUTED) with no refusal.
  const unverified = (r: Run) => {
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: HARNESS_FAULT_STAGE,
      code: "guest-chord-unverified",
      stepId: "edit-qty",
      detail: HARNESS_FAULT_TEXT,
    });
  };

  it("V1 (#1361 r1): Ctrl+Z posted with Ctrl dropped (`hook-saw-none`) halts HARNESS_HALT guest-chord-unverified, the key logged first (eebc57c0: STEP_REFUTED)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("ctrl+z"), reply.done], {
      cuaKeys: "drop-mods",
      keyTrace: "posted",
    });
    unverified(r);
    expect(actions(r)[1]).toMatchObject({
      saveTaken: null,
      keyTrace: { events: [], modifier: "hook-saw-none" },
    });
  });

  it("V2 (#1361 r1): Ctrl+Z from an agent without the probes (`unreadable`) halts HARNESS_HALT guest-chord-unverified (eebc57c0: STEP_REFUTED)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("ctrl+z"), reply.done], {
      cuaKeys: "drop-mods",
    });
    unverified(r);
    expect(actions(r)[1]).toMatchObject({ saveTaken: null, keyTrace: { modifier: "unreadable" } });
  });

  it.each([
    ["hook-saw-none", { keyTrace: "posted" }],
    ["unreadable", {}],
  ] as const)(
    "a non-Save chord delivered whole but `%s` halts too: the effect is not verified, so the modifier must be",
    async (modifier, probes) => {
      const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("ctrl+z"), reply.done], {
        cuaKeys: "faithful",
        ...probes,
      });
      unverified(r);
      expect(actions(r)[1]?.keyTrace).toMatchObject({ modifier });
    },
  );

  // #1410: a non-Save chord the hook cannot see counts when its effect is read. Ctrl+Z after a
  // committed edit reverts the cell, and Calc moves the cursor back to it: the active cell's
  // content and address both change, which the modifier-dropped `z` (it only opens the cell
  // editor) cannot do. At main this halted guest-chord-unverified.
  const UNDO = [CLICK, reply.type("4242"), reply.key("enter"), reply.key("ctrl+z"), reply.done];

  it("REPRO #1410: Ctrl+Z the hook cannot see (`hook-saw-none`), whose undo is read through UNO, is delivered: no halt, the step is judged (main: guest-chord-unverified)", async () => {
    const r = await liveShell(workspace(ONE_STEP), UNDO, {
      cuaKeys: "faithful",
      keyTrace: "posted",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(r.trace.refusal).toBeNull();
    expect(r.host.calc.record.saves).toEqual([]);
    expect(actions(r)[3]).toMatchObject({
      saveTaken: null,
      keyTrace: {
        events: [],
        modifier: "hook-saw-none",
        cellBefore: { kind: "text", length: 4 },
        cellAfter: { kind: "empty", length: 0 },
        cellSame: false,
        cellMoved: true,
        effectSeen: true,
      },
    });
  });

  it("#1410: the same Ctrl+Z with Ctrl dropped (`z` arrives, nothing undone) still halts guest-chord-unverified: no effect, no delivery", async () => {
    const r = await liveShell(workspace(ONE_STEP), UNDO, {
      cuaKeys: "drop-mods",
      keyTrace: "posted",
    });
    unverified(r);
    expect(actions(r)[3]?.keyTrace).toMatchObject({
      modifier: "hook-saw-none",
      cellSame: true,
      cellMoved: false,
      effectSeen: false,
    });
  });

  it("#1410: a Ctrl+Z that lands but has nothing to undo shows no effect, so it still halts guest-chord-unverified", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("ctrl+z"), reply.done], {
      cuaKeys: "faithful",
      keyTrace: "posted",
    });
    unverified(r);
    expect(actions(r)[1]?.keyTrace).toMatchObject({ cellSame: true, effectSeen: false });
  });

  // #1436 round 1 F1: a Shift the guest's own reading shows held makes the Ctrl+Z Calc gets a
  // Ctrl+Shift+Z, a redo, whose cell change the `cell` rule would read as the undo.
  it.each([[["shift"]], [["alt"]], [["ctrl", "shift"]], [["win"]]])(
    "F1 REPRO: Ctrl+Z the hook cannot see, its cell change read, with %j read held before and after the key: halts guest-chord-unverified (1306cebd: STEP_REFUTED, no refusal)",
    async (stuckMods) => {
      const r = await liveShell(workspace(ONE_STEP), UNDO, {
        cuaKeys: "faithful",
        keyTrace: "posted",
        stuckMods,
      });
      unverified(r);
      expect(actions(r)[3]?.keyTrace).toMatchObject({
        modifier: "hook-saw-none",
        modsBefore: stuckMods,
        modsAfter: stuckMods,
        cellSame: false,
        effectSeen: false,
      });
    },
  );

  it("F1: the same Ctrl+Z with only its own Ctrl read held is still delivered", async () => {
    const r = await liveShell(workspace(ONE_STEP), UNDO, {
      cuaKeys: "faithful",
      keyTrace: "posted",
      stuckMods: ["ctrl"],
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(r.trace.refusal).toBeNull();
    expect(actions(r)[3]?.keyTrace).toMatchObject({
      modifier: "hook-saw-none",
      modsBefore: ["ctrl"],
      effectSeen: true,
    });
  });

  it("#1410: with the hook working, Ctrl+Z is judged by the hook alone: its undo is read, but the effect does not count (#1436 round 3)", async () => {
    const r = await liveShell(workspace(ONE_STEP), UNDO, { cuaKeys: "faithful", keyTrace: "hook" });
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    // The hook recorded events, so it was not blind: `effectSeen` is false (round 2: true), and
    // the hook's `held` verdict alone lets the step go on.
    expect(actions(r)[3]?.keyTrace).toMatchObject({
      modifier: "held",
      cellSame: false,
      effectSeen: false,
    });
  });

  it("a non-Save chord whose modifier the trace saw held goes on as the agent's action (`held`)", async () => {
    const r = await liveShell(
      workspace(ONE_STEP),
      [CLICK, TYPE, reply.key("enter"), reply.key("ctrl+z"), reply.done],
      { cuaKeys: "faithful", keyTrace: "hook" },
    );
    expect(r.trace.refusal).toBeNull();
    expect(r.code).not.toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(actions(r)[3]?.keyTrace).toMatchObject({ modifier: "held" });
  });

  it("V4 (r10's shape, posted): a Save seen not to take with no dialog keeps #1348's guest-save-not-taken, ahead of guest-chord-unverified", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, {
      cuaKeys: "drop-mods",
      keyTrace: "posted",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
    expect(actions(r)[3]).toMatchObject({
      saveTaken: false,
      keyTrace: { modifier: "hook-saw-none" },
    });
  });

  it.each([
    ["hook-saw-none", { keyTrace: "posted" }],
    ["unreadable", {}],
  ] as const)(
    "an unjudged Save (`saveTaken: null`: no edit pending, flag false) that is `%s` halts guest-chord-unverified",
    async (modifier, probes) => {
      const r = await liveShell(workspace(ONE_STEP), [CLICK, SAVE, reply.done], {
        cuaKeys: "drop-mods",
        ...probes,
      });
      unverified(r);
      expect(actions(r)[1]).toMatchObject({ saveTaken: null, keyTrace: { modifier } });
    },
  );

  it("an unjudged Save whose modifier the trace saw held goes on (`held`, `saveTaken: null`)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, SAVE, reply.done], {
      cuaKeys: "faithful",
      keyTrace: "hook",
    });
    expect(r.trace.refusal).toBeNull();
    expect(actions(r)[1]).toMatchObject({ saveTaken: null, keyTrace: { modifier: "held" } });
  });

  it.each([
    ["hook-saw-none", { keyTrace: "posted" }],
    ["unreadable", {}],
  ] as const)(
    "a Save that took is verified whatever the trace (`%s`): ALL_VERIFIED, no halt",
    async (modifier, probes) => {
      const r = await liveShell(workspace(ONE_STEP), R10, { cuaKeys: "faithful", ...probes });
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(actions(r)[3]).toMatchObject({ saveTaken: true, keyTrace: { modifier } });
    },
  );

  it("V5 (#1361 r1 note): a plain `s` with Ctrl stuck reaches Calc as Ctrl+S: `extra`, HARNESS_HALT guest-chord-modifiers-wrong (eebc57c0: `none-needed`, STEP_REFUTED)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("s"), reply.done], {
      cuaKeys: "faithful",
      keyTrace: "hook",
      stuckMods: ["ctrl"],
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    expect(actions(r)[1]?.keyTrace).toMatchObject({ modsBefore: ["ctrl"], modifier: "extra" });
  });

  // #1361 round 3 (F1, F2): a capital letter names no modifier, but needs its implied Shift.
  // The trace judges that Shift as it judges a named one: seen missing (`dropped`, round 2's
  // X8) or with another modifier held (`extra`), the key Calc got is not the one the policy
  // judged, and the run halts. It cannot be unverified, though: `hook-saw-none` (round 2's X9)
  // and `unreadable` go on, since only a key that names a modifier halts guest-chord-unverified.
  it.each([
    ["held", { cuaKeys: "faithful", keyTrace: "hook" }, null],
    ["dropped", { cuaKeys: "drop-mods", keyTrace: "hook" }, "guest-chord-modifiers-wrong"],
    [
      "extra",
      { cuaKeys: "faithful", keyTrace: "hook", stuckMods: ["ctrl"] },
      "guest-chord-modifiers-wrong",
    ],
    ["hook-saw-none", { cuaKeys: "faithful", keyTrace: "posted" }, null],
    ["unreadable", { cuaKeys: "faithful" }, null],
  ] as const)(
    "a capital letter (`A`, implied Shift) in the foreground, `%s`: the row's refusal, or it goes on",
    async (modifier, options, code) => {
      const r = await liveShell(workspace(ONE_STEP), [CLICK, reply.key("A"), reply.done], options);
      expect(actions(r)[1]).toMatchObject({
        deliveryMode: "foreground",
        saveTaken: null,
        keyTrace: { modifier },
      });
      if (code === null) {
        expect(r.trace.refusal).toBeNull();
        expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
      } else {
        expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
        expect(r.trace.outcome).toBeNull();
        expect(r.trace.refusal).toEqual({
          stage: HARNESS_FAULT_STAGE,
          code,
          stepId: "edit-qty",
          detail: HARNESS_FAULT_TEXT,
        });
      }
    },
  );

  it("a plain key needs no modifier (Enter): `none-needed`, the edit committed", async () => {
    const r = await liveShell(
      workspace(ONE_STEP),
      [CLICK, TYPE, reply.key("enter"), SAVE, reply.done],
      { cuaKeys: "faithful", keyTrace: "hook" },
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = actions(r);
    expect(log[2]?.keyTrace).toMatchObject({
      events: [ev("key", true), ev("key", false)],
      modifier: "none-needed",
      editPending: true,
      screenshot: SHOT,
    });
    expect(log[3]?.keyTrace).toMatchObject({ modifier: "held", editPending: false });
  });

  it("a key Cua delivers in the background has no trace (`keyTrace: null`)", async () => {
    const r = await liveShell(workspace(ONE_STEP), [CLICK, TYPE, SAVE, reply.done], {
      keyTrace: "hook",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(actions(r).map((a) => a.keyTrace)).toEqual([null, null, null]);
    expect(r.host.log.some((l) => l[0] === "keyTrace")).toBe(false);
  });

  it.each([
    ["ctrl+s", 0x53],
    ["Control+S", 0x53],
    ["meta+z", 0x5a],
    ["ctrl+shift+7", 0x37],
    ["enter", 0x0d],
    ["Return", 0x0d],
    ["escape", 0x1b],
    ["space", 0x20],
    ["f2", 0x71],
    ["F12", 0x7b],
    ["pagedown", 0x22],
    // #1418: the keys proven live, so the trace can see them (VK_BACK, VK_OEM_MINUS).
    ["backspace", 0x08],
    ["-", 0xbd],
    ["ctrl+;", null],
    [".", null],
    ["=", null],
    ["f25", null],
    ["ctrl+", null],
  ] as const)("the key trace watches %s as virtual key %s", (key, vk) => {
    expect(c1KeyVk(key)).toBe(vk);
  });

  it("a shot path is under the shot root, per run and step, and refuses an unsafe step id", () => {
    expect(c1GuestShotPath(RUN_ID, "edit-qty", 2)).toBe(
      `C:\\myco\\plan-shots\\${RUN_ID}\\edit-qty-k2.png`,
    );
    for (const bad of ["..", "a\\b", "a b", ""])
      expect(() => c1GuestShotPath(RUN_ID, bad, 1)).toThrow();
  });

  it("the trace is closed codes and counts only: no typed text, key, digest, handle or path but the shot's", async () => {
    const r = await liveShell(workspace(ONE_STEP), R10, { cuaKeys: "drop-mods", keyTrace: "hook" });
    const text = JSON.stringify(r.trace.agent.guest);
    for (const leak of ["4242", sha256("4242"), "ctrl+", '"s"', "secret-path", "SALFRAME", "csv"])
      expect(text).not.toContain(leak);
    // The one path kept is the shot's, under the shot root.
    expect(text.match(/C:\\\\myco\\\\[a-z-]+/g)).toEqual(["C:\\\\myco\\\\plan-shots"]);
  });
});

describe("#1344 key probe 3 and #1406, end to end on the shell path", () => {
  type Logged = Record<string, unknown> & { cua: Record<string, unknown>[] | null };
  const guestLog = (r: Run): Logged[] => r.trace.agent.guest[0].actions;
  const CLICK = reply.click();
  const TYPE = reply.type("4242");
  const ENTER = reply.key("enter");

  it("REPRO probe 3: Cua posts the keys (the hook sees none); Enter goes as `return` with its point, Ctrl+S as key `s` with modifiers [ctrl] and no point, and the Save takes: ALL_VERIFIED (main: `ctrl+s` in key, a plain `s` typed)", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [CLICK, TYPE, ENTER, SAVE, reply.done], {
      cuaKeys: "faithful",
      keyTrace: "posted",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.host.calc.record.saves).toEqual(["written"]);
    expect(guestCopy(r)).toEqual(QTY_DONE);
    const fg = r.host.mcpActions
      .filter((a) => a.name === "press_key" && a.args.delivery_mode === "foreground")
      .map(({ args }) => ({ key: args.key, modifiers: args.modifiers, x: args.x, y: args.y }));
    expect(fg).toEqual([
      { key: "return", modifiers: undefined, x: 480, y: 120 },
      { key: "s", modifiers: ["ctrl"], x: undefined, y: undefined },
    ]);
    for (const a of r.host.mcpActions.filter((x) => x.name === "press_key"))
      expect(String(a.args.key)).not.toContain("+");
    // The hook saw nothing of either key, and that is not read as "nothing arrived": Enter's
    // commit set Calc's modified flag (effect-seen); the Save that took is verified on its own.
    const [, , enter, save] = guestLog(r);
    // #1408 round 1 B2: Enter's other effects, read end to end through connectC1: it moved the
    // cell (a new address digest) and the focus left the cell editor for the grid.
    expect(enter?.keyTrace).toMatchObject({
      modifier: "none-needed",
      modifiedBefore: false,
      modifiedAfter: true,
      cellMoved: true,
      focusBefore: FOCUS_EDIT,
      focusAfter: FOCUS_CELL,
      arrival: "effect-seen",
    });
    // The Save moved neither the cell nor the focus.
    expect(save?.keyTrace).toMatchObject({
      modifier: "hook-saw-none",
      cellMoved: false,
      focusBefore: FOCUS_CELL,
      focusAfter: FOCUS_CELL,
      arrival: "effect-seen",
    });
    expect(save).toMatchObject({ saveTaken: true, copy: "changed" });
  });

  it.each(["backspace", "-"])(
    "REPRO #1418: a model's %s reaches Cua's press_key bare as itself, foreground, inside the key trace (main: HARNESS_HALT guest-key-unmapped, never sent)",
    async (key) => {
      const ws = workspace(ONE_STEP);
      const r = await liveShell(ws, [CLICK, TYPE, reply.key(key), reply.done], {
        cuaKeys: "faithful",
        keyTrace: "hook",
      });
      expect(r.trace.refusal?.code).not.toBe("guest-key-unmapped");
      const pressed = r.host.mcpActions.filter((a) => a.name === "press_key");
      expect(pressed.map((a) => a.args.key)).toEqual([key, key]);
      expect(pressed.at(-1)?.args).toMatchObject({ delivery_mode: "foreground" });
      for (const a of pressed) expect(a.args).not.toHaveProperty("modifiers");
      // The key trace watched the key's own virtual key (no "no virtual-key code" throw).
      expect(c1KeyVk(key)).not.toBeNull();
    },
  );

  it("a key Cua's press_key cannot name (Insert: hook-only in key probe 4) halts guest-key-unmapped and is never sent; nothing lands", async () => {
    const ws = workspace(ONE_STEP);
    const r = await liveShell(ws, [CLICK, TYPE, reply.key("insert"), reply.done], {
      cuaKeys: "faithful",
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: HARNESS_FAULT_STAGE,
      code: "guest-key-unmapped",
      stepId: "edit-qty",
      detail: HARNESS_FAULT_TEXT,
    });
    expect(r.host.mcpActions.filter((a) => a.name === "press_key")).toEqual([]);
    expect(r.model.state.messages).toBe(3);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it.each([
    ["refused", "routing-refused"],
    ["stalled", "delivered-stalled"],
  ] as const)(
    "REPRO #1406 (%s): a Cua error off the closed list keeps its code and capped text in the run trace's guest log, and neither reaches the model, the rest of the trace or stderr (main: `other` only)",
    async (answer, outcome) => {
      const ws = workspace(ONE_STEP);
      const r = await liveShell(ws, [CLICK, TYPE, ENTER, CLICK, reply.done], {
        cuaKeys: "faithful",
        cuaUnlisted: answer,
      });
      const enter = guestLog(r)[2];
      if (answer === "refused") {
        // Cua refused a valid key: a harness halt, as before, now logged first with its answer.
        expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
        expect(r.trace.refusal?.code).toBe("guest-routing-refused");
        expect(enter).toMatchObject({ outcome, copy: "unknown" });
      } else {
        // A stall goes on: the model is asked again (and again after the next click), so an
        // agent-facing leak would show in a later request body.
        expect(enter).toMatchObject({ outcome });
        expect(r.model.state.messages).toBe(5);
      }
      expect(enter?.cua?.[1]).toMatchObject({
        isError: true,
        code: "other",
        unlistedCode: "modifier_combo_rejected",
        note: "press_key: modifier combo rejected by the foreground injector",
      });
      // The background refusal was a listed code: no copy, and its note is Cua's (none sent).
      expect(enter?.cua?.[0]).not.toHaveProperty("unlistedCode");
      // The trace file (the run trace stdout prints too) holds it, only under the guest log.
      const trace = JSON.parse(r.traceText);
      expect(trace).toEqual(r.trace);
      expect(JSON.stringify(trace.agent.guest)).toContain("modifier_combo_rejected");
      const { agent, ...outside } = trace;
      const { guest: _guest, ...rest } = agent;
      expect(r.model.state.bodies.length).toBeGreaterThan(0);
      for (const leak of ["modifier combo", "Modifier_Combo", "modifier_combo", "injector"]) {
        for (const body of r.model.state.bodies) expect(body).not.toContain(leak);
        expect(r.stderr).not.toContain(leak);
        expect(JSON.stringify(rest)).not.toContain(leak);
        expect(JSON.stringify(outside)).not.toContain(leak);
      }
    },
  );

  it("REPRO #1406 (#1408 round 1 B1): a list_windows Cua refused keeps its code and note beside the missing list in the guest log, and neither reaches the model, the rest of the trace or stderr (round 1: null, no reason)", async () => {
    const ws = workspace(ONE_STEP, saveBudget(2));
    const r = await liveShell(ws, [CLICK, TYPE, ENTER, SAVE, reply.done], {
      cuaKeys: "faithful",
      listWindowsRefused: true,
    });
    // The Save took on its own evidence: a refused list halts nothing.
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const refused = {
      refused: {
        isError: true,
        code: "other",
        effect: null,
        path: null,
        eventKind: null,
        foregroundRestored: null,
        verified: false,
        unlistedCode: "session_enum_denied",
        note: LIST_WINDOWS_REFUSAL_TEXT,
      },
    };
    const log = guestLog(r);
    expect(log.map((a) => a.windowsBefore)).toEqual([null, null, refused, refused]);
    expect(log.map((a) => a.windowsAfter)).toEqual([null, null, refused, refused]);
    const trace = JSON.parse(r.traceText);
    const { agent, ...outside } = trace;
    const { guest: _guest, ...rest } = agent;
    expect(r.model.state.bodies.length).toBeGreaterThan(0);
    for (const leak of ["session_enum", "enumeration denied"]) {
      for (const body of r.model.state.bodies) expect(body).not.toContain(leak);
      expect(r.stderr).not.toContain(leak);
      expect(JSON.stringify(rest)).not.toContain(leak);
      expect(JSON.stringify(outside)).not.toContain(leak);
    }
  });
});

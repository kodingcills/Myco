/**
 * Track V slice 5b-1 (#1224): the policed live C1 `PlanDesktop` over an injected guest
 * connection.
 *
 * `myco plan run --agent real --live --policy-config <file>` with the guest seam filled acts on
 * the C1 Windows guest, for Calc done-checks only. Here the guest is a fake: a channel that
 * answers screenshots and execute outcomes, and a file reader over an in-memory guest folder.
 * The model is 5a's live client (the shipped `liveModelClient`) over a canned stand-in for the
 * Messages API. Every run goes through operator approval, one policy guard per step, and the
 * REAL gate over a temp evidence root.
 *
 * No live call, no network, no child process: the global `fetch` is stubbed to throw, every
 * process-spawning function of `node:child_process` is a spy, and the socket connect is a spy.
 * None of them may be called (checked after all tests). Assertions are about exit codes,
 * outcomes, the run trace, what the guest was asked to do and read, and what landed on disk or
 * was refused.
 */

import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type C1KeyEvent,
  CUA_NOTE_MAX,
  CuaKeyUnmapped,
  type CuaOutcome,
  type Screenshot,
} from "../../src/baseline/c1.ts";
import type { Action } from "../../src/baseline/index.ts";
import { MAX_CALL_MICROS } from "../../src/baseline/planner.ts";
import { readSecretFromFile } from "../../src/baseline/secret-file.ts";
import { documentCsv } from "../../src/gate/calc-document.ts";
import { buildRegistry } from "../../src/gate/gate.ts";
import { MS_SPEC } from "../../src/gate/multistep-demo.ts";
import {
  C1_AFTER_SAVE_SHOT_MAX_BYTES,
  C1_AFTER_SAVE_SHOTS_MAX,
  C1_HARNESS_FAULT_CODES,
  C1_NO_ORIGINAL,
  C1_READ_MAX_BYTES,
  C1_SAVE_SETTLE_MS,
  C1_SAVE_SETTLE_POLLS,
  type C1GuestConnection,
  type C1StepTarget,
  c1DesktopFactory,
  c1GuestKey,
  c1GuestPath,
  c1GuestRunDir,
  c1GuestSetupFault,
  c1PlanRefusal,
  c1WatchList,
  chordEffectSeen,
  chordModifier,
  chordProof,
  commitsEdit,
  erasesInCell,
  keyArrival,
  namesModifier,
  planStepScope,
  typesIntoCell,
} from "../../src/planner/c1-desktop.ts";
import {
  HARNESS_FAULT_STAGE,
  HARNESS_FAULT_TEXT,
  LIVE_DESKTOP_UNAVAILABLE,
  PLAN_RUN_EXIT,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
} from "../../src/planner/cli.ts";
import { liveModelClient } from "../../src/planner/live-agent.ts";
import { PLAN_SCHEMA, plannerFamilies } from "../../src/planner/plan.ts";
import { type ComputerUseModel, RealAgentRefused } from "../../src/planner/real-agent.ts";
import { PlanHarnessFault } from "../../src/planner/run.ts";
import { chordEffect } from "../../src/policy/chord.ts";
import { fakeClaude, okReply } from "../baseline/hcu-shell-live/helpers.ts";
import { tempDir } from "../helpers/tmp.ts";
import { expectRunEndedEqualsTrace, readEventLines } from "./run-ended.ts";

vi.mock("../../src/baseline/secret-file.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/baseline/secret-file.ts")>();
  return { ...real, readSecretFromFile: vi.fn(real.readSecretFromFile) };
});

// Every way to start a process is a spy that still works, so a call is seen, never hidden.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn(real.spawn),
    spawnSync: vi.fn(real.spawnSync),
    exec: vi.fn(real.exec),
    execSync: vi.fn(real.execSync),
    execFile: vi.fn(real.execFile),
    execFileSync: vi.fn(real.execFileSync),
    fork: vi.fn(real.fork),
  };
});

// #1333, N2: `renameSync` of a landing temporary (`.myco-landing-*`) fails with EIO while
// `landingRenameFails` is set, so a C1 run halts `host-landing-io`. Otherwise `node:fs` is the
// real one, unchanged.
const fsFault = vi.hoisted(() => ({ landingRenameFails: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const renameSync = ((from: unknown, ...rest: unknown[]) => {
    const name = String(from).split(/[\\/]/).pop() ?? "";
    if (fsFault.landingRenameFails && name.startsWith(".myco-landing-"))
      throw Object.assign(new Error("EIO: injected at /home/operator/secret-path"), {
        code: "EIO",
      });
    return (real.renameSync as (...a: unknown[]) => unknown)(from, ...rest);
  }) as typeof real.renameSync;
  return { ...real, renameSync, default: { ...real, renameSync } };
});

const SPAWNERS: readonly ((...args: never[]) => unknown)[] = [
  childProcess.spawn,
  childProcess.spawnSync,
  childProcess.exec,
  childProcess.execSync,
  childProcess.execFile,
  childProcess.execFileSync,
  childProcess.fork,
];

// ---------------------------------------------------------------------------
// No live call, no socket, no child process
// ---------------------------------------------------------------------------

const network = vi.fn(() => {
  throw new Error("network access in a C1 desktop test");
});
vi.stubGlobal("fetch", network);
for (const name of ["ANTHROPIC_API_KEY", "MYCO_ANTHROPIC_KEY_FILE"]) delete process.env[name];
const socketConnect = vi.spyOn(net.Socket.prototype, "connect");

const SEAL_STORE = tempDir("myco-plan-c1-seals-");
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;

afterAll(() => {
  expect(network).not.toHaveBeenCalled();
  expect(socketConnect).not.toHaveBeenCalled();
  // No process was started at all, so no `ssh` and no `vssh` (the real C1 transport) either.
  const spawned = SPAWNERS.flatMap((fn) => vi.mocked(fn).mock.calls);
  expect(spawned).toEqual([]);
  expect(JSON.stringify(spawned)).not.toMatch(/\bv?ssh\b/);
  vi.unstubAllGlobals();
  socketConnect.mockRestore();
});

const readKey = vi.mocked(readSecretFromFile);
beforeEach(() => {
  readKey.mockClear();
});

const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";
const DUMMY = "dummy-value-for-tests-only";
const CALL_MICROS = 1500 * 2 + 100 * 10;
const RUN_ID = "c1-run";

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);

// ---------------------------------------------------------------------------
// The plan: two Calc steps, the second after the first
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

/** A plan whose one step's working copy is its own sealed fixture. */
const SEALED_PLAN = {
  schema: PLAN_SCHEMA,
  steps: [{ ...QTY_STEP, doneCheck: { ...QTY_STEP.doneCheck, stateFile: FIXTURE_FILE } }],
};

const STATE: Record<string, { pristine: Uint8Array; done: Uint8Array }> = {
  [QTY_FILE]: { pristine: QTY_PRISTINE, done: QTY_DONE },
  [STEPS_FILE]: { pristine: STEPS_PRISTINE, done: STEPS_DONE },
  [FIXTURE_FILE]: { pristine: QTY_PRISTINE, done: QTY_DONE },
};

// ---------------------------------------------------------------------------
// The canned model (5a's shipped client over a stand-in Messages API)
// ---------------------------------------------------------------------------

const reply = {
  click: (x = 480, y = 120) => JSON.stringify({ tool: "click", arguments: { x, y } }),
  key: (key: string) => JSON.stringify({ tool: "press_key", arguments: { x: 480, y: 120, key } }),
  type: (text: string) =>
    JSON.stringify({ tool: "type_text", arguments: { x: 480, y: 120, text } }),
  done: JSON.stringify({ claim: "done" }),
};

/** One Calc step done right: click the cell, type the value, save, claim done. */
const EDIT = [reply.click(), reply.type("4242"), reply.key("ctrl+s"), reply.done];

interface Canned {
  readonly client: (key: string) => ComputerUseModel;
  readonly factoryKeys: string[];
  messages: number;
  readonly urls: string[];
  /** Every request body the model was sent: what is agent-facing (#1406). */
  readonly bodies: string[];
}

function canned(replies: readonly string[]): Canned {
  let next = 0;
  const state: Canned = {
    client: (key) => {
      state.factoryKeys.push(key);
      return liveModelClient(key, request);
    },
    factoryKeys: [],
    messages: 0,
    urls: [],
    bodies: [],
  };
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    state.urls.push(target);
    state.bodies.push(typeof init?.body === "string" ? init.body : "");
    if (target.endsWith("/count_tokens")) return Response.json({ input_tokens: 1500 });
    state.messages += 1;
    const text = replies[next] ?? JSON.stringify({ claim: "failure" });
    next += 1;
    return Response.json({
      content: [{ type: "text", text }],
      usage: { input_tokens: 1500, output_tokens: 100 },
      stop_reason: "end_turn",
    });
  }) as typeof fetch;
  return state;
}

// ---------------------------------------------------------------------------
// The fake guest: a channel and a file reader over an in-memory guest folder
// ---------------------------------------------------------------------------

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };

const isSave = (action: Action) =>
  action.tool === "press_key" && (action.arguments as { key?: unknown }).key === "ctrl+s";
const isType = (action: Action) => action.tool === "type_text";

interface GuestOptions {
  /** What a save leaves in the working copy. Default: the step's edit done right, once typed. */
  readonly saved?: (target: C1StepTarget, typed: boolean) => Uint8Array;
  /** Overrides the reader. Default: the in-memory folder; a missing file throws. */
  readonly read?: (path: string, files: Map<string, Uint8Array>) => Promise<unknown>;
  readonly outcome?: (action: Action) => CuaOutcome;
  /** Overrides the channel's `deliveryMode` and `escalated` answers (raw, unchecked). */
  readonly delivery?: (action: Action) => { deliveryMode: unknown; escalated: unknown };
  /** The connector refuses (the guest could not be reached). */
  readonly unreachable?: boolean;
}

interface FakeGuest {
  readonly connect: NonNullable<PlanRunLive["guest"]>;
  readonly files: Map<string, Uint8Array>;
  readonly targets: C1StepTarget[];
  readonly actions: { stepId: string; action: Action }[];
  readonly reads: string[];
}

const defaultSaved = (target: C1StepTarget, typed: boolean): Uint8Array => {
  const rel = Object.keys(STATE).find(
    (file) => target.guestStateFile === c1GuestPath(RUN_ID, file),
  );
  const state = STATE[rel ?? ""];
  if (state === undefined) throw new Error("the fake guest has no such working copy");
  return typed ? state.done : state.pristine;
};

function fakeGuest(options: GuestOptions = {}): FakeGuest {
  const files = new Map<string, Uint8Array>();
  // As 5b-2's staging leaves the guest folder: each working copy as the task set-up made it.
  for (const [rel, { pristine }] of Object.entries(STATE))
    files.set(c1GuestPath(RUN_ID, rel), pristine);
  const guest: FakeGuest = {
    files,
    targets: [],
    actions: [],
    reads: [],
    connect: (target) => {
      guest.targets.push(target);
      if (options.unreachable) throw new Error("guest unreachable");
      let typed = false;
      const connection: C1GuestConnection = {
        channel: {
          async screenshot() {
            return SHOT;
          },
          async execute(action) {
            guest.actions.push({ stepId: target.stepId, action });
            if (isType(action)) typed = true;
            if (isSave(action))
              files.set(target.guestStateFile, (options.saved ?? defaultSaved)(target, typed));
            return {
              outcome: options.outcome?.(action) ?? "delivered",
              ...(options.delivery?.(action) ?? { deliveryMode: "background", escalated: false }),
            } as Awaited<ReturnType<C1GuestConnection["channel"]["execute"]>>;
          },
        },
        files: {
          async readFile(path) {
            guest.reads.push(path);
            if (options.read) return options.read(path, files) as Promise<Uint8Array>;
            const bytes = files.get(path);
            if (bytes === undefined) throw new Error("no such guest file");
            return Buffer.from(bytes);
          },
        },
      };
      return connection;
    },
  };
  return guest;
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

interface Workspace {
  readonly work: string;
  readonly planFile: string;
  readonly secretsFile: string;
  readonly policyFile: string;
  readonly evidenceRoot: string;
  readonly out: string;
  /** `--guest-vm`: a VM folder shaped as the operator's (slice 5b-2). Nothing in it runs. */
  readonly vmDir: string;
}

function put(root: string, rel: string, content: string | Uint8Array): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function workspace(plan: unknown = PLAN, policy: unknown = POLICY): Workspace {
  const work = tempDir("myco-plan-c1-");
  const evidenceRoot = tempDir("myco-plan-c1-evidence-");
  // The run directory as the task set-up leaves it: each working copy pristine, the sealed fixture.
  for (const [rel, { pristine }] of Object.entries(STATE))
    put(evidenceRoot, join(RUN_ID, rel), pristine);
  return {
    work,
    planFile: put(work, "plan.json", JSON.stringify(plan)),
    secretsFile: put(work, "secrets/anthropic.env", `ANTHROPIC_API_KEY=${DUMMY}\n`),
    policyFile: put(
      work,
      "host/policy.json",
      typeof policy === "string" ? policy : JSON.stringify(policy),
    ),
    evidenceRoot,
    out: tempDir("myco-plan-c1-out-"),
    vmDir: fakeVm(work),
  };
}

/** A VM folder as `--guest-vm` wants it: `scripts/vssh` and `ssh_config`. Never run. */
function fakeVm(work: string): string {
  put(work, "vm/scripts/vssh", "#!/bin/sh\nexit 99\n");
  put(work, "vm/ssh_config", "Host myco-win11\n");
  return join(work, "vm");
}

const liveArgs = (ws: Workspace, cap = "1"): string[] => [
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
  cap,
  "--policy-config",
  ws.policyFile,
  "--guest-vm",
  ws.vmDir,
];

let traces = 0;

async function run(
  ws: Workspace,
  agentArgs: readonly string[],
  live: PlanRunLive | undefined,
  extraHooks: PlanRunHooks = {},
  extraArgs: readonly string[] = [],
) {
  const seen = { agent: [] as string[], gate: [] as string[], registered: [] as string[] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: (ids) => {
      seen.registered.push(...ids);
      extraHooks.onRegister?.(ids);
    },
  };
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  let out = "";
  let err = "";
  const argv = [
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
    ...extraArgs,
  ];
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    live,
  );
  return { code, trace: out === "" ? null : JSON.parse(out), err, seen, traceFile };
}

/** A live run of `ws` on the fake C1 guest with the canned model. */
async function live(
  ws: Workspace,
  model: Canned,
  guest: FakeGuest = fakeGuest(),
  cap = "1",
  hooks: PlanRunHooks = {},
) {
  return run(ws, liveArgs(ws, cap), { guest: guest.connect, client: model.client }, hooks);
}

const onDisk = (ws: Workspace, rel: string) =>
  new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, rel)));

const policyCodes = (trace: { agent: { policy: { entries: { code: string }[] }[] } }) =>
  trace.agent.policy.map((record) => record.entries.map((entry) => entry.code));

// ---------------------------------------------------------------------------
// Acceptance: a live run on the C1 guest, through the real gate
// ---------------------------------------------------------------------------

describe("a live run on the injected C1 guest, policed, through the real gate", () => {
  it("a correct Calc edit saved with Ctrl+S: ALL_VERIFIED, the dependent runs, and every action was judged", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const model = canned([...EDIT, ...EDIT]);
    const { code, trace, seen } = await live(ws, model, guest);
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.verified).toEqual(["edit-qty", "edit-steps"]);
    expect(seen.gate).toEqual(["edit-qty", "edit-steps"]);
    // What the guest saved landed under the run, byte for byte; the sealed fixture is untouched.
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_DONE);
    expect(onDisk(ws, STEPS_FILE)).toEqual(STEPS_DONE);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
    // One guard per step, bound to the run and the step, with the config's digest.
    const configSha256 = sha256(readFileSync(ws.policyFile));
    expect(trace.agent).toMatchObject({ adapter: "real", kind: KIND, model: MODEL, mode: "live" });
    expect(trace.agent.spend).toEqual({ capMicros: 1_000_000, spentMicros: 8 * CALL_MICROS });
    expect(
      trace.agent.policy.map((r: { runId: string; taskId: string }) => [r.runId, r.taskId]),
    ).toEqual([
      [RUN_ID, "edit-qty"],
      [RUN_ID, "edit-steps"],
    ]);
    for (const record of trace.agent.policy) {
      // #1334: the plan trace keeps `/2` (each entry with its class and destructive count).
      expect(record.schema).toBe("myco.policy.log/2");
      expect(record.configSha256).toBe(configSha256);
      expect(record.decisions).toEqual({ allow: 3, deny: 0, requireApproval: 0 });
      expect(record.entries.map((e: { actuator: string }) => e.actuator)).toEqual([
        "plan-desktop.execute",
        "plan-desktop.execute",
        "plan-desktop.execute",
      ]);
    }
    // The guest was opened on the fixed run folder, one working copy per step, with the host
    // copy to stage and the checked VM folder (slice 5b-2).
    const runDir = join(realpathSync(ws.evidenceRoot), RUN_ID);
    expect(guest.targets).toEqual([
      {
        runId: RUN_ID,
        stepId: "edit-qty",
        guestDir: "C:\\myco\\plan-runs\\c1-run\\",
        guestStateFile: "C:\\myco\\plan-runs\\c1-run\\sheets\\qty.csv",
        stateFile: QTY_FILE,
        hostStateFile: join(runDir, "sheets", "qty.csv"),
        guestVm: ws.vmDir,
      },
      {
        runId: RUN_ID,
        stepId: "edit-steps",
        guestDir: "C:\\myco\\plan-runs\\c1-run\\",
        guestStateFile: "C:\\myco\\plan-runs\\c1-run\\sheets\\steps.csv",
        stateFile: STEPS_FILE,
        hostStateFile: join(runDir, "sheets", "steps.csv"),
        guestVm: ws.vmDir,
      },
    ]);
    // A step with no sealed fixture judged Save against a stand-in no action can name.
    expect(onDisk(ws, C1_NO_ORIGINAL)).toEqual(new Uint8Array());
    expect(model.factoryKeys).toEqual([DUMMY]);
  });

  it("the watch list is the approved step's state file, never anything a reply names: each action reads back exactly that file", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const forgedPath = c1GuestPath(RUN_ID, FIXTURE_FILE);
    const model = canned([
      reply.click(),
      reply.type(forgedPath),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.done,
      ...EDIT,
    ]);
    const { code } = await live(ws, model, guest);
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const qty = c1GuestPath(RUN_ID, QTY_FILE);
    const steps = c1GuestPath(RUN_ID, STEPS_FILE);
    expect(guest.reads).toEqual([qty, qty, qty, qty, steps, steps, steps]);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
  });

  it("a done claim without the edit: STEP_REFUTED, and the dependent never runs", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const { code, trace, seen } = await live(
      ws,
      canned([reply.click(), reply.done, ...EDIT]),
      guest,
    );
    expect(code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "edit-qty" });
    expect(trace.rounds[0]).toMatchObject({ claim: "done", verdict: "refuted", unlocked: false });
    expect(seen.agent).toEqual(["edit-qty"]);
    expect(guest.targets.map((t) => t.stepId)).toEqual(["edit-qty"]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    expect(onDisk(ws, STEPS_FILE)).toEqual(STEPS_PRISTINE);
  });

  it("a Save whose working copy is the step's sealed fixture is refused by the policy before the guest acts: AGENT_FAILED, nothing lands", async () => {
    const ws = workspace(SEALED_PLAN);
    const guest = fakeGuest();
    const { code, trace, seen } = await live(ws, canned([reply.key("ctrl+s"), reply.done]), guest);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-qty" });
    expect(guest.actions).toEqual([]);
    expect(guest.reads).toEqual([]);
    expect(seen.gate).toEqual([]);
    expect(policyCodes(trace)).toEqual([["POLICY_OVERWRITE_ORIGINAL"]]);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
  });

  it("the sealed fixture as the working copy, with no no-overwrite-original rule: the read-back write is refused at landing, nothing lands", async () => {
    const policy = {
      ...POLICY,
      policies: POLICY.policies.filter((p) => p.kind !== "no-overwrite-original"),
    };
    const ws = workspace(SEALED_PLAN, policy);
    const guest = fakeGuest({ saved: () => QTY_DONE });
    const { code, trace, seen } = await live(ws, canned([reply.key("ctrl+s"), reply.done]), guest);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-qty" });
    expect(guest.actions).toHaveLength(1);
    expect(seen.gate).toEqual([]);
    expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
  });

  it.each([
    ["an unknown chord (Save As)", "ctrl+shift+s", "POLICY_ACTION_UNRECOGNISED"],
    ["a menu accelerator", "alt+f", "POLICY_ACTION_UNRECOGNISED"],
    ["a close chord", "ctrl+w", "POLICY_ACTION_UNRECOGNISED"],
  ])(
    "a policy-refused action (%s) ends the step before the guest acts: AGENT_FAILED, nothing of it lands",
    async (_name, chord, code) => {
      const ws = workspace();
      const guest = fakeGuest({ saved: () => QTY_DONE });
      const model = canned([reply.click(), reply.key(chord), ...EDIT, ...EDIT]);
      const r = await live(ws, model, guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-qty" });
      expect(guest.actions.map((a) => a.action.tool)).toEqual(["click"]);
      expect(model.messages).toBe(2);
      expect(r.seen.gate).toEqual([]);
      expect(policyCodes(r.trace)).toEqual([["POLICY_ALLOWED", code]]);
      expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it("an irreversible-action rule holds every click (nothing under it was read): AGENT_FAILED, the guest never acts", async () => {
    const ws = workspace(PLAN, {
      ...POLICY,
      policies: [...POLICY.policies, { id: "hold", kind: "irreversible-action", effect: "deny" }],
    });
    const guest = fakeGuest();
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(guest.actions).toEqual([]);
    expect(policyCodes(r.trace)).toEqual([["POLICY_IRREVERSIBLE_ACTION"]]);
  });

  it("a no-credential-input rule holds every typed text (nothing reads what has focus): the click runs, the typing does not", async () => {
    const ws = workspace(PLAN, {
      ...POLICY,
      policies: [
        ...POLICY.policies,
        { id: "no-creds", kind: "no-credential-input", effect: "deny" },
      ],
    });
    const guest = fakeGuest();
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(guest.actions.map((a) => a.action.tool)).toEqual(["click"]);
    expect(policyCodes(r.trace)).toEqual([["POLICY_ALLOWED", "POLICY_CREDENTIAL_INPUT"]]);
  });

  it("a destructive-limit rule counts each Save as one overwrite of the working copy", async () => {
    const ws = workspace(PLAN, {
      ...POLICY,
      policies: [
        ...POLICY.policies,
        { id: "one-save", kind: "destructive-limit", effect: "deny", max: 1 },
      ],
    });
    const guest = fakeGuest();
    const twice = [
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned([...twice, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(guest.actions.filter((a) => isSave(a.action))).toHaveLength(1);
    expect(policyCodes(r.trace)).toEqual([
      ["POLICY_ALLOWED", "POLICY_ALLOWED", "POLICY_ALLOWED", "POLICY_DESTRUCTIVE_LIMIT"],
    ]);
    // The first save's read-back landed; the refused second save added nothing.
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_DONE);
  });

  it("a require-approval rule cannot reach a human in a plan run: the action is refused, never forwarded", async () => {
    const ws = workspace(PLAN, {
      ...POLICY,
      policies: [{ id: "ask", kind: "irreversible-action", effect: "require-approval" }],
    });
    const guest = fakeGuest();
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(guest.actions).toEqual([]);
  });

  // Round 2, B1 (coordinator ruling): a routing refusal is a harness cause, as both baseline
  // arms record it (`loopEndCause`, `loop-policy.ts`; `gated-rows.test.ts`). This test asserted
  // AGENT_FAILED (exit 8) at 87aa964a; it now asserts HARNESS_HALT `guest-routing-refused`.
  // "Nothing read or landed" is kept.
  it("a desktop outcome that ends a trial (routing refused) halts HARNESS_HALT (guest-routing-refused) with nothing read or landed", async () => {
    const ws = workspace();
    const guest = fakeGuest({ outcome: (a) => (isSave(a) ? "routing-refused" : "delivered") });
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
    expect(r.trace.outcome).toBeNull();
    // The literal stage and detail, not the imported constants (round 2, B4; N7).
    expect(r.trace.refusal).toEqual({
      stage: "harness",
      code: "guest-routing-refused",
      stepId: "edit-qty",
      detail:
        "the harness under the agent failed (see the code); not an agent outcome (CLAUDE.md section 6)",
    });
    expect(model.messages).toBe(3);
    expect(r.seen.gate).toEqual([]);
    expect(guest.reads).toHaveLength(2);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  // Round 3, R2-6: only `routing-refused` halts. A `delivered-stalled` save (the input landed,
  // Cua could not confirm the target read it) is the agent's turn to go on from
  // (`loop-policy.ts`: only `routing-refused` ends a trial): it is read back and landed, the
  // step goes on, and it is never a harness halt.
  it("a delivered-stalled save is read back and landed and the run goes on: never a routing refusal", async () => {
    const ws = workspace();
    const guest = fakeGuest({
      outcome: (a) => (isSave(a) ? "delivered-stalled" : "delivered"),
    });
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(r.trace.refusal ?? null).toBeNull();
    expect(r.trace.verified).toEqual(["edit-qty", "edit-steps"]);
    expect(r.seen.gate).toEqual(["edit-qty", "edit-steps"]);
    // Every action, the stalled saves included, was read back.
    expect(guest.reads).toHaveLength(guest.actions.length);
    expect(guest.actions.filter((a) => isSave(a.action))).toHaveLength(2);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_DONE);
    expect(onDisk(ws, STEPS_FILE)).toEqual(STEPS_DONE);
  });
});

// ---------------------------------------------------------------------------
// Guest scope: Calc done-checks only
// ---------------------------------------------------------------------------

describe("the C1 guest runs Calc done-checks only", () => {
  const todoStep = {
    id: "log-done",
    instruction: "Add the item 'sheet updated' to the todo store.",
    dependsOn: ["edit-qty"],
    doneCheck: {
      family: "todo-items",
      stateFile: "store.json",
      spec: { items: ["sheet updated"] },
    },
  };

  it.each([
    ["a todo-items step after a Calc step", { schema: PLAN_SCHEMA, steps: [QTY_STEP, todoStep] }],
    [
      "a plan of one todo-items step",
      { schema: PLAN_SCHEMA, steps: [{ ...todoStep, dependsOn: [] }] },
    ],
  ])(
    "%s: USAGE (3) with a clear message, before approval: no key, no guest, nothing registered, no trace",
    async (_name, plan) => {
      const ws = workspace(plan);
      const guest = fakeGuest();
      const model = canned([...EDIT, ...EDIT]);
      const r = await live(ws, model, guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toContain("calc-record-edit, calc-multi-step");
      expect(r.err).toContain('step "log-done" is todo-items');
      expect(r.trace).toBeNull();
      expect(existsSync(r.traceFile)).toBe(false);
      expect(r.seen.registered).toEqual([]);
      expect(guest.targets).toEqual([]);
      expect(model.factoryKeys).toEqual([]);
      expect(readKey).not.toHaveBeenCalled();
    },
  );
});

// ---------------------------------------------------------------------------
// Round 2 (B1, N1): names the Windows guest would not keep as written
// ---------------------------------------------------------------------------

/** One Calc step whose state file (and, if given, sealed fixture) is `stateFile`/`fixtureFile`. */
const planWithNames = (stateFile: string, fixtureFile = FIXTURE_FILE) => ({
  schema: PLAN_SCHEMA,
  steps: [
    {
      ...QTY_STEP,
      doneCheck: {
        ...QTY_STEP.doneCheck,
        stateFile,
        spec: { ...QTY_STEP.doneCheck.spec, fixtureFile },
      },
    },
  ],
});

/** Win32 rewrites or reads each of these as a device; `fixture.csv.` is the sealed `fixture.csv`. */
// `COM¹` and `CONOUT$` are #1281 round 2 note 3 (slice 5b-2): Windows reads both as devices.
const WIN32_REWRITTEN = [
  "fixture.csv.",
  "data./fixture.csv",
  "fixture.csv ",
  "NUL",
  "COM1.csv",
  "COM¹",
  "CONOUT$",
];

/** Expect a pre-approval USAGE refusal: nothing read, registered or opened, no trace. */
function expectRefusedBeforeApproval(
  r: Awaited<ReturnType<typeof live>>,
  ws: Workspace,
  guest: FakeGuest,
  model: Canned,
  text: string,
) {
  expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
  expect(r.err).toContain(text);
  expect(r.err).not.toContain(ws.work);
  expect(r.err).not.toContain(ws.evidenceRoot);
  expect(r.trace).toBeNull();
  expect(existsSync(r.traceFile)).toBe(false);
  expect(r.seen.registered).toEqual([]);
  expect(guest.targets).toEqual([]);
  expect(guest.actions).toEqual([]);
  expect(model.factoryKeys).toEqual([]);
  expect(readKey).not.toHaveBeenCalled();
}

describe("a name the Windows guest would rewrite, or read as a device, is refused before the guest opens (B1)", () => {
  it.each(WIN32_REWRITTEN)(
    "state file %j: USAGE (3) before approval, the guest never opened",
    async (stateFile) => {
      const ws = workspace(planWithNames(stateFile));
      const guest = fakeGuest();
      const model = canned([reply.click(), reply.type("4242"), reply.key("ctrl+s"), reply.done]);
      const r = await live(ws, model, guest);
      expectRefusedBeforeApproval(
        r,
        ws,
        guest,
        model,
        "its state file is not a name the Windows guest keeps as written",
      );
      expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it.each(["fixture.csv.", "NUL", "COM1.csv"])(
    "sealed fixture %j: USAGE (3) before approval, the guest never opened",
    async (fixtureFile) => {
      const ws = workspace(planWithNames(QTY_FILE, fixtureFile));
      const guest = fakeGuest();
      const model = canned([...EDIT]);
      const r = await live(ws, model, guest);
      expectRefusedBeforeApproval(
        r,
        ws,
        guest,
        model,
        "its sealed fixture is not a name the Windows guest keeps as written",
      );
    },
  );

  it("the plain names still run: the same plan with a plain state file verifies", async () => {
    const ws = workspace(planWithNames(QTY_FILE));
    const r = await live(ws, canned([...EDIT]));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("c1PlanRefusal also refuses a run id the guest would rewrite, and passes the shipped plan", () => {
    expect(c1PlanRefusal(RUN_ID, PLAN.steps)).toBeUndefined();
    expect(c1PlanRefusal(RUN_ID, SEALED_PLAN.steps)).toBeUndefined();
    for (const runId of ["c1-run.", "NUL", "COM1.x", ""])
      expect(c1PlanRefusal(runId, PLAN.steps), runId).toContain("run id");
  });

  // The desktop's own layer: with the pre-approval check bypassed, building the step's guest
  // path refuses the same names, so the connector is never called.
  it.each(WIN32_REWRITTEN)(
    "c1GuestPath refuses %j, and a desktop built on it refuses before the connector is called",
    (stateFile) => {
      expect(() => c1GuestPath(RUN_ID, stateFile)).toThrow(RealAgentRefused);
      const ws = workspace();
      const tasks = buildRegistry(
        [
          {
            id: QTY_STEP.id,
            family: "calc-record-edit",
            stateFile,
            spec: QTY_STEP.doneCheck.spec,
          },
        ],
        plannerFamilies(),
      );
      const guest = fakeGuest();
      const factory = c1DesktopFactory({
        tasks,
        evidenceRoot: ws.evidenceRoot,
        runId: RUN_ID,
        policyConfig: ws.policyFile,
        policySha256: sha256(readFileSync(ws.policyFile)),
        guestVm: ws.vmDir,
        connect: guest.connect,
      });
      // #1224 c1-live-001-r2: building the desktop is harness set-up, so the refusal is the
      // harness fault `desktop-setup-target` (was: a RealAgentRefused "keeps as written", which
      // `runPlan` turned into AGENT_FAILED). The connector is still never called.
      let thrown: unknown;
      try {
        factory.desktop({ id: QTY_STEP.id, instruction: QTY_STEP.instruction });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PlanHarnessFault);
      expect((thrown as PlanHarnessFault).code).toBe("desktop-setup-target");
      expect(guest.targets).toEqual([]);
    },
  );

  it.each(["c1-run.", "NUL", "com9", "run "])("c1GuestRunDir refuses the run id %j", (runId) => {
    expect(() => c1GuestRunDir(runId)).toThrow(RealAgentRefused);
  });

  it("c1GuestPath keeps a plain path as written", () => {
    expect(c1GuestPath(RUN_ID, "sheets/qty.csv")).toBe(
      "C:\\myco\\plan-runs\\c1-run\\sheets\\qty.csv",
    );
    expect(c1GuestPath(RUN_ID, "CONSOLE.csv")).toBe("C:\\myco\\plan-runs\\c1-run\\CONSOLE.csv");
  });
});

describe("a step whose state file is another step's sealed fixture is refused before approval (N1)", () => {
  it.each([FIXTURE_FILE, "FIXTURE.CSV", "Fixture.Csv"])(
    "step 2's state file %j is step 1's sealed fixture: USAGE (3), the guest never opened",
    async (stateFile) => {
      const plan = {
        schema: PLAN_SCHEMA,
        steps: [QTY_STEP, { ...STEPS_STEP, doneCheck: { ...STEPS_STEP.doneCheck, stateFile } }],
      };
      const ws = workspace(plan);
      const guest = fakeGuest();
      const model = canned([...EDIT, ...EDIT]);
      const r = await live(ws, model, guest);
      expectRefusedBeforeApproval(
        r,
        ws,
        guest,
        model,
        'step "edit-steps": its state file is the sealed fixture of step "edit-qty"',
      );
      expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  // #1281 round 2 note 3 (slice 5b-2): the borrowing step listed BEFORE the fixture's owner.
  it.each([FIXTURE_FILE, "FIXTURE.CSV", "Fixture.Csv"])(
    "the other plan order: step 1's state file %j is step 2's sealed fixture: USAGE (3), the guest never opened",
    async (stateFile) => {
      const plan = {
        schema: PLAN_SCHEMA,
        steps: [
          { ...STEPS_STEP, dependsOn: [], doneCheck: { ...STEPS_STEP.doneCheck, stateFile } },
          QTY_STEP,
        ],
      };
      const ws = workspace(plan);
      const guest = fakeGuest();
      const model = canned([...EDIT, ...EDIT]);
      const r = await live(ws, model, guest);
      expectRefusedBeforeApproval(
        r,
        ws,
        guest,
        model,
        'step "edit-steps": its state file is the sealed fixture of step "edit-qty"',
      );
      expect(onDisk(ws, FIXTURE_FILE)).toEqual(QTY_PRISTINE);
    },
  );
});

// ---------------------------------------------------------------------------
// N2: the desktop's own Calc check and the stand-in check fail closed
// ---------------------------------------------------------------------------

describe("making a step's desktop is harness set-up: each failure is its desktop-setup code", () => {
  const factoryFor = (ws: Workspace, tasks: ReturnType<typeof buildRegistry>, root?: string) => {
    const guest = fakeGuest();
    const factory = c1DesktopFactory({
      tasks,
      evidenceRoot: root ?? ws.evidenceRoot,
      runId: RUN_ID,
      policyConfig: ws.policyFile,
      policySha256: sha256(readFileSync(ws.policyFile)),
      guestVm: ws.vmDir,
      connect: guest.connect,
    });
    return { guest, factory };
  };
  const thrownBy = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    return undefined;
  };
  const msRegistry = () =>
    buildRegistry(
      [{ id: STEPS_STEP.id, family: "calc-multi-step", stateFile: STEPS_FILE, spec: MS_SPEC }],
      plannerFamilies(),
    );

  it.each([
    ["a step with no registered done-check", "nope", msRegistry],
    [
      "a step whose done-check is not a Calc check",
      "log-done",
      () =>
        buildRegistry(
          [
            {
              id: "log-done",
              family: "todo-items",
              stateFile: "store.json",
              spec: { items: ["x"] },
            },
          ],
          plannerFamilies(),
        ),
    ],
  ])("%s: desktop-setup-task, the connector never called", (_name, id, registry) => {
    const ws = workspace();
    const { guest, factory } = factoryFor(ws, registry());
    const error = thrownBy(() => factory.desktop({ id, instruction: "x" }));
    expect(error).toBeInstanceOf(PlanHarnessFault);
    expect((error as PlanHarnessFault).code).toBe("desktop-setup-task");
    expect(guest.targets).toEqual([]);
  });

  it("a run directory that cannot be made (a file in its place): desktop-setup-run-dir", () => {
    const ws = workspace();
    const root = tempDir("myco-plan-c1-rundir-");
    writeFileSync(join(root, RUN_ID), "not a directory");
    const { guest, factory } = factoryFor(ws, msRegistry(), root);
    const error = thrownBy(() => factory.desktop({ id: STEPS_STEP.id, instruction: "x" }));
    expect(error).toBeInstanceOf(PlanHarnessFault);
    expect((error as PlanHarnessFault).code).toBe("desktop-setup-run-dir");
    expect(guest.targets).toEqual([]);
  });

  it("a stand-in original that cannot be made (a directory in its place): desktop-setup-scope", () => {
    const ws = workspace();
    mkdirSync(join(ws.evidenceRoot, RUN_ID, C1_NO_ORIGINAL), { recursive: true });
    const { guest, factory } = factoryFor(ws, msRegistry());
    const error = thrownBy(() => factory.desktop({ id: STEPS_STEP.id, instruction: "x" }));
    expect(error).toBeInstanceOf(PlanHarnessFault);
    expect((error as PlanHarnessFault).code).toBe("desktop-setup-scope");
    expect(guest.targets).toEqual([]);
  });
});

describe("the desktop's own checks fail closed (N2)", () => {
  const msTask = () =>
    buildRegistry(
      [{ id: STEPS_STEP.id, family: "calc-multi-step", stateFile: STEPS_FILE, spec: MS_SPEC }],
      plannerFamilies(),
    ).get(STEPS_STEP.id);

  it("c1WatchList refuses a step that is not a Calc done-check, and watches a Calc step's state file", () => {
    const todo = buildRegistry(
      [{ id: "log-done", family: "todo-items", stateFile: "store.json", spec: { items: ["x"] } }],
      plannerFamilies(),
    ).get("log-done");
    if (todo === undefined) throw new Error("no todo task");
    expect(() => c1WatchList(todo)).toThrow(RealAgentRefused);
    expect(() => c1WatchList(todo)).toThrow("Calc done-checks only");
    const calc = msTask();
    if (calc === undefined) throw new Error("no calc task");
    expect(c1WatchList(calc)).toEqual([STEPS_FILE]);
  });

  it("with no sealed fixture, the stand-in original is made empty, and an existing empty one is reused", () => {
    const task = msTask();
    if (task === undefined) throw new Error("no calc task");
    const runDir = tempDir("myco-plan-c1-standin-");
    const scope = planStepScope(runDir, task);
    expect(scope).toEqual({ documentDir: runDir, originalDocument: join(runDir, C1_NO_ORIGINAL) });
    expect(readFileSync(join(runDir, C1_NO_ORIGINAL))).toHaveLength(0);
    expect(planStepScope(runDir, task)).toEqual(scope);
  });

  it.each([
    ["a non-empty file", (path: string) => writeFileSync(path, "x")],
    [
      "a symlink to an empty file",
      (path: string) => {
        const target = join(dirname(path), "empty-target");
        writeFileSync(target, "");
        symlinkSync(target, path);
      },
    ],
    ["a directory", (path: string) => mkdirSync(path)],
  ])("a stand-in that already exists as %s fails closed", (_name, make) => {
    const task = msTask();
    if (task === undefined) throw new Error("no calc task");
    const runDir = tempDir("myco-plan-c1-standin-");
    make(join(runDir, C1_NO_ORIGINAL));
    expect(() => planStepScope(runDir, task)).toThrow(RealAgentRefused);
    expect(() => planStepScope(runDir, task)).toThrow("not an empty regular file");
  });

  // #1281 round 2 note 3 (slice 5b-2): a stand-in of size 0 that is not a regular file, so only
  // the `isFile()` half of the check refuses it. It is a FIFO, made with `mkfifo` at the real
  // stand-in path: a Unix socket there broke on macOS, whose long $TMPDIR pushed the path past
  // the 104-byte sun_path limit (#1286 round 2, B3). A FIFO has no path-length limit, and the
  // code under test never opens it (`wx` gives EEXIST, then `lstat`), so nothing blocks.
  // `mkfifo` is the test's own fixture set-up, so it runs through the real `execFileSync`, not
  // the spies that `afterAll` reads to prove the code under test started no process.
  it("a stand-in that already exists as a zero-size non-regular file (a FIFO) fails closed", async () => {
    const task = msTask();
    if (task === undefined) throw new Error("no calc task");
    const runDir = tempDir("myco-plan-c1-standin-");
    const path = join(runDir, C1_NO_ORIGINAL);
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    real.execFileSync("mkfifo", [path], { stdio: "pipe" });
    const stat = lstatSync(path);
    expect(stat.size).toBe(0);
    expect(stat.isFIFO()).toBe(true);
    expect(stat.isFile()).toBe(false);
    expect(() => planStepScope(runDir, task)).toThrow(RealAgentRefused);
    expect(() => planStepScope(runDir, task)).toThrow("not an empty regular file");
    expect(lstatSync(path).isFIFO()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// N3: what a live Calc config may declare (docs/planner/plan-run.md)
// ---------------------------------------------------------------------------

describe("what a live Calc config may declare (docs/planner/plan-run.md, N3)", () => {
  const ROOT = join(import.meta.dirname, "..", "..");
  const ONE_STEP = { schema: PLAN_SCHEMA, steps: [QTY_STEP] };

  it("the doc's table names exactly the rules pinned below", () => {
    const doc = readFileSync(join(ROOT, "docs", "planner", "plan-run.md"), "utf8");
    const section = doc.slice(doc.indexOf("**What a live Calc config may declare.**"));
    for (const kind of ["irreversible-action", "no-credential-input", "flagged-screen"])
      expect(section).toContain(`| \`${kind}\``);
    expect(section).toContain(
      "`docs/policy/guardrails.md` declares `no-credential-input` and `flagged-screen`",
    );
  });

  it("the compatible config (no-overwrite-original, write-scope, destructive-limit max 1, app-allowlist) runs a Calc edit to ALL_VERIFIED", async () => {
    const ws = workspace(ONE_STEP, {
      schema: "myco.policy-config/1",
      policies: [
        { id: "keep-original", kind: "no-overwrite-original", effect: "deny" },
        { id: "run-dir-only", kind: "write-scope", effect: "deny" },
        { id: "one-save", kind: "destructive-limit", effect: "deny", max: 1 },
        { id: "apps", kind: "app-allowlist", effect: "deny", apps: ["soffice"] },
      ],
    });
    const r = await live(ws, canned([...EDIT]));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(policyCodes(r.trace)).toEqual([["POLICY_ALLOWED", "POLICY_ALLOWED", "POLICY_ALLOWED"]]);
  });

  it.each([
    ["irreversible-action", "deny", PLAN_RUN_EXIT.AGENT_FAILED, []],
    ["irreversible-action", "require-approval", PLAN_RUN_EXIT.AGENT_FAILED, []],
    ["no-credential-input", "deny", PLAN_RUN_EXIT.AGENT_FAILED, ["click"]],
    ["no-credential-input", "require-approval", PLAN_RUN_EXIT.AGENT_FAILED, ["click"]],
    ["flagged-screen", "deny", PLAN_RUN_EXIT.USAGE, []],
    ["flagged-screen", "require-approval", PLAN_RUN_EXIT.USAGE, []],
  ])("adding %s (%s) to that config stops the Calc step", async (kind, effect, code, forwarded) => {
    const ws = workspace(ONE_STEP, {
      ...POLICY,
      policies: [...POLICY.policies, { id: "added", kind, effect }],
    });
    const guest = fakeGuest();
    const r = await live(ws, canned([...EDIT]), guest);
    expect(r.code).toBe(code);
    expect(guest.actions.map((a) => a.action.tool)).toEqual(forwarded);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it("the example config in docs/policy/guardrails.md is refused on this path: USAGE (3)", async () => {
    const doc = readFileSync(join(ROOT, "docs", "policy", "guardrails.md"), "utf8");
    const block = /## The host config[\s\S]*?```json\n([\s\S]*?)```/.exec(doc)?.[1];
    if (block === undefined) throw new Error("the guardrails example is gone");
    const ws = workspace(ONE_STEP, block);
    const guest = fakeGuest();
    const r = await live(ws, canned([...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.trace).toBeNull();
    expect(guest.targets).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Budget and spend, on the C1 path
// ---------------------------------------------------------------------------

describe("the 30-turn budget and the spend cap hold on the C1 path", () => {
  const acting = (actions: number) => [
    ...Array.from({ length: actions - 2 }, () => reply.click()),
    reply.type("4242"),
    reply.key("ctrl+s"),
    reply.done,
    ...EDIT,
  ];

  it("29 actions then a claim verifies", async () => {
    const { code } = await live(workspace(), canned(acting(29)));
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("30 actions then a claim: AGENT_FAILED at the budget, the 31st call is never made, no gate call", async () => {
    const guest = fakeGuest();
    const model = canned(acting(30));
    const { code, seen } = await live(workspace(), model, guest);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(model.messages).toBe(30);
    expect(guest.actions).toHaveLength(30);
    expect(seen.gate).toEqual([]);
  });

  it("a cap below one call's reservation: no request at all, the guest never acts", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const model = canned([...EDIT, ...EDIT]);
    const { code, trace } = await live(ws, model, guest, "0.02");
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(model.urls).toEqual([]);
    expect(guest.actions).toEqual([]);
    expect(trace.agent.spend).toEqual({ capMicros: 20_000, spentMicros: 0 });
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it("the cap covers the run: step 1 spends part of it, step 2's first call is refused", async () => {
    const capMicros = 4 * CALL_MICROS + MAX_CALL_MICROS - 1;
    const ws = workspace();
    const guest = fakeGuest();
    const model = canned([...EDIT, ...EDIT]);
    const { code, trace } = await live(ws, model, guest, String(capMicros / 1_000_000));
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-steps" });
    expect(trace.verified).toEqual(["edit-qty"]);
    expect(model.messages).toBe(EDIT.length);
    expect(guest.actions.every((a) => a.stepId === "edit-qty")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Guest reads fail closed
// ---------------------------------------------------------------------------

/** The refusal a run halted by a C1 harness fault carries: a closed code and fixed text. */
const harnessRefusal = (code: string, stepId = "edit-qty") => ({
  stage: HARNESS_FAULT_STAGE,
  code,
  stepId,
  detail: HARNESS_FAULT_TEXT,
});

describe("a guest read that fails, is oversized or is not bytes fails closed", () => {
  // #1224 c1-live-001-r2: a read-back the guest failed is a harness fault, never an agent
  // outcome (CLAUDE.md section 6). These three cases asserted AGENT_FAILED (exit 8) before.
  it.each([
    ["a read that throws", async () => Promise.reject(new Error("read_file failed C:\\secret"))],
    ["a read that is not bytes", async () => "not bytes"],
    ["a read that answers nothing", async () => undefined],
  ])(
    "%s: HARNESS_HALT (guest-readback) at the first action, nothing lands, no gate call",
    async (_name, read) => {
      const ws = workspace();
      const guest = fakeGuest({ read });
      const model = canned([...EDIT, ...EDIT]);
      const r = await live(ws, model, guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual(harnessRefusal("guest-readback"));
      expect(JSON.stringify(r.trace)).not.toContain("secret");
      expect(guest.actions).toHaveLength(1);
      expect(model.messages).toBe(1);
      expect(r.seen.gate).toEqual([]);
      expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  // The agent's own actions made the file that large: still the agent's outcome.
  it("a read one byte over the cap: AGENT_FAILED at the first action, nothing lands, no gate call", async () => {
    const ws = workspace();
    const guest = fakeGuest({ read: async () => new Uint8Array(C1_READ_MAX_BYTES + 1) });
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-qty" });
    expect(r.trace.refusal).toBeNull();
    expect(guest.actions).toHaveLength(1);
    expect(model.messages).toBe(1);
    expect(r.seen.gate).toEqual([]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });

  it("a read exactly at the cap is accepted and lands (the gate then decides)", async () => {
    const ws = workspace();
    const big = new Uint8Array(C1_READ_MAX_BYTES).fill(0x41);
    const guest = fakeGuest({ read: async () => big });
    const r = await live(ws, canned([reply.click(), reply.done]), guest);
    expect(r.seen.gate).toEqual(["edit-qty"]);
    expect(onDisk(ws, QTY_FILE).byteLength).toBe(C1_READ_MAX_BYTES);
  });

  // Was: "an unreachable guest: AGENT_FAILED". A guest that cannot be opened is a harness
  // fault; this connector names no stage, so the code is `guest-setup-unclassified`.
  it("an unreachable guest: HARNESS_HALT (guest-setup-unclassified), no model call, no action, nothing lands", async () => {
    const ws = workspace();
    const guest = fakeGuest({ unreachable: true });
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-setup-unclassified"));
    expect(JSON.stringify(r.trace)).not.toContain("unreachable");
    expect(model.messages).toBe(0);
    expect(guest.actions).toEqual([]);
    expect(r.seen.gate).toEqual([]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });
});

// ---------------------------------------------------------------------------
// Harness faults under the agent halt the run (CLAUDE.md section 6; #1224 c1-live-001-r2)
// ---------------------------------------------------------------------------

describe("a fault of the guest channel is a harness fault, never an agent outcome", () => {
  /** A fake guest whose channel's screenshot / execute misbehave as `wrap` says. */
  function brokenChannel(wrap: (connection: C1GuestConnection) => C1GuestConnection): FakeGuest {
    const guest = fakeGuest();
    const connect = guest.connect;
    return {
      ...guest,
      connect: async (target) => wrap(await connect(target)),
    };
  }

  it("a connector that throws a closed C1 stage fault keeps that stage's code", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, {
      ...guest,
      connect: () => {
        throw c1GuestSetupFault("uno");
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-setup-uno"));
    expect(model.messages).toBe(0);
  });

  it("a connector that throws a harness fault with a code outside the C1 set is unclassified", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, {
      ...fakeGuest(),
      connect: () => {
        throw new PlanHarnessFault("made-up-stage");
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-setup-unclassified"));
  });

  it("the first screenshot fails: HARNESS_HALT (guest-setup-screenshot), no model call", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...EDIT]);
    const guest = brokenChannel((c) => ({
      ...c,
      channel: {
        ...c.channel,
        screenshot: async () => Promise.reject(new Error("no window")),
      },
    }));
    const r = await live(ws, model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-setup-screenshot"));
    expect(model.messages).toBe(0);
    expect(r.seen.gate).toEqual([]);
  });

  it("a later screenshot fails: HARNESS_HALT (guest-screenshot) after the first action", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...EDIT]);
    let shots = 0;
    const guest = brokenChannel((c) => ({
      ...c,
      channel: {
        ...c.channel,
        screenshot: async () => {
          shots += 1;
          if (shots > 1) throw new Error("window gone");
          return c.channel.screenshot();
        },
      },
    }));
    const r = await live(ws, model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-screenshot"));
    expect(model.messages).toBe(1);
    expect(guest.actions).toHaveLength(1);
    expect(r.seen.gate).toEqual([]);
  });

  it.each([
    ["the channel throws", async () => Promise.reject(new Error("pipe closed"))],
    ["the channel answers no known outcome", async () => ({ outcome: "teleported" })],
  ])(
    "%s on a forwarded action: HARNESS_HALT (guest-execute), nothing lands",
    async (_name, execute) => {
      const ws = workspace();
      const model = canned([...EDIT, ...EDIT]);
      const guest = brokenChannel((c) => ({
        ...c,
        channel: { ...c.channel, execute: execute as C1GuestConnection["channel"]["execute"] },
      }));
      const r = await live(ws, model, guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.refusal).toEqual(harnessRefusal("guest-execute"));
      expect(model.messages).toBe(1);
      expect(r.seen.gate).toEqual([]);
      expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it("a harness fault on step 2 keeps step 1's verified round in the trace", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...EDIT]);
    const guest = fakeGuest();
    const connect = guest.connect;
    const r = await live(ws, model, {
      ...guest,
      connect: (target) => {
        if (target.stepId === "edit-steps") throw c1GuestSetupFault("window");
        return connect(target);
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-setup-window", "edit-steps"));
    expect(r.trace.verified).toEqual(["edit-qty"]);
    expect(r.trace.rounds.map((round: { stepId: string }) => round.stepId)).toEqual(["edit-qty"]);
  });
});

// ---------------------------------------------------------------------------
// #1311 part A round 3: the C1 guest with --events. The two guest refusals return exit 3 after
// the events writer is built and must leave no file; a guest fault mid-run ends the file as
// the trace ends, whatever exit the run takes.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// #1334: each policy entry records the action's class and the destructive operations it spent
// ---------------------------------------------------------------------------

describe("#1334: the plan-run policy log records each action's class and destructive count", () => {
  /** A Save budget of 2, as the C1 runs' `save-budget` (r3, r5). */
  const SAVE_BUDGET = {
    ...POLICY,
    policies: [
      ...POLICY.policies,
      { id: "save-budget", kind: "destructive-limit", effect: "deny", max: 2 },
    ],
  };
  /** Two clicks, typed text, a Save, a second Save, then a third Save (denied). */
  const SCRIPT = [
    reply.click(),
    reply.click(300, 200),
    reply.type("4242"),
    reply.key("ctrl+s"),
    reply.key("ctrl+s"),
    reply.key("ctrl+s"),
    reply.done,
  ];
  type Entry = {
    actionSeq: number;
    decision: string;
    code: string;
    effect: string;
    destructive: number;
  };
  const step = (trace: { agent: { policy: { entries: Entry[] }[] } }) =>
    trace.agent.policy[0]?.entries.map((e) => [
      e.actionSeq,
      e.effect,
      e.destructive,
      e.decision,
      e.code,
    ]);
  /** The reader's reconstruction: the budget spent after each entry, from the trace alone. */
  const budget = (entries: readonly Entry[]) => {
    let spent = 0;
    return entries.map((e) => {
      spent += e.destructive;
      return e.effect === "save" ? `${e.decision}:${spent}` : null;
    });
  };
  const EXPECTED = [
    [1, "click", 0, "allow", "POLICY_ALLOWED"],
    [2, "click", 0, "allow", "POLICY_ALLOWED"],
    [3, "type", 0, "allow", "POLICY_ALLOWED"],
    [4, "save", 1, "allow", "POLICY_ALLOWED"],
    [5, "save", 1, "allow", "POLICY_ALLOWED"],
    [6, "save", 0, "deny", "POLICY_DESTRUCTIVE_LIMIT"],
  ];

  it("acceptance, API route: two clicks, typed text, Save, Save, a denied third Save: spent 1, then 2, then the deny", async () => {
    const ws = workspace(PLAN, SAVE_BUDGET);
    const guest = fakeGuest();
    const r = await live(ws, canned([...SCRIPT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(guest.actions.filter((a) => isSave(a.action))).toHaveLength(2);
    expect(r.trace.agent.policy).toHaveLength(1);
    const record = r.trace.agent.policy[0];
    expect(record.schema).toBe("myco.policy.log/2");
    expect(step(r.trace)).toEqual(EXPECTED);
    expect(budget(record.entries)).toEqual([null, null, null, "allow:1", "allow:2", "deny:2"]);
    // Each entry is exactly the closed fields: nothing typed, no coordinate, no host path.
    for (const e of record.entries)
      expect(Object.keys(e).sort()).toEqual(
        ["actionSeq", "actuator", "code", "decision", "destructive", "effect", "policyId"].sort(),
      );
    const text = JSON.stringify(r.trace.agent.policy);
    expect(text).not.toContain("4242");
    expect(text).not.toContain("ctrl");
    expect(text).not.toContain(ws.evidenceRoot);
    expect(text).not.toContain(realpathSync(ws.evidenceRoot));
  });

  it("acceptance, subscription route: the same sequence records the same classes and counts", async () => {
    const ws = workspace(PLAN, SAVE_BUDGET);
    const guest = fakeGuest();
    const claude = fakeClaude([...SCRIPT, ...EDIT].map((t) => okReply(t)));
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
    const r = await run(ws, args, {
      guest: guest.connect,
      subscription: {
        spawn: claude.spawn,
        command: "claude",
        envNames: ["HOME", "PATH"],
        childEnv: { HOME: "/home/operator", PATH: "/usr/bin" },
        workdir: { make: () => tempDir("myco-plan-c1-sub-cwd-"), remove: () => {} },
        sleep: async () => {},
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.agent.route).toBe("subscription-headless-claude-code");
    expect(r.trace.agent.policy[0].schema).toBe("myco.policy.log/2");
    expect(step(r.trace)).toEqual(EXPECTED);
    expect(budget(r.trace.agent.policy[0].entries)).toEqual([
      null,
      null,
      null,
      "allow:1",
      "allow:2",
      "deny:2",
    ]);
    // #1430 round 2 (B5): the subscription route records the agent's decisions and keeps the
    // screenshot after each Save, as the API route does.
    const shotBytes = Buffer.from(SHOT.data, "base64");
    const shot = { sha256: sha256(shotBytes), bytes: shotBytes.byteLength, mimeType: "image/png" };
    expect(r.trace.agent.decisions).toEqual([
      {
        schema: "myco.planner.agent-decisions/1",
        stepId: "edit-qty",
        turns: [
          // #1434: no Save here was judged taken, so no turn's input carried a code.
          { turn: 1, kind: "click", textLength: null, actionSeq: 1, shot, inputCode: null },
          { turn: 2, kind: "click", textLength: null, actionSeq: 2, shot, inputCode: null },
          { turn: 3, kind: "type_text", textLength: 4, actionSeq: 3, shot, inputCode: null },
          { turn: 4, kind: "press_key", textLength: null, actionSeq: 4, shot, inputCode: null },
          { turn: 5, kind: "press_key", textLength: null, actionSeq: 5, shot, inputCode: null },
          { turn: 6, kind: "press_key", textLength: null, actionSeq: 6, shot, inputCode: null },
        ],
      },
    ]);
    const dirName = `${basename(r.traceFile)}.after-save`;
    expect(r.trace.agent.afterSaveShots).toEqual(
      [4, 5].map((seq) => ({
        stepId: "edit-qty",
        afterActionSeq: seq,
        ...shot,
        result: "kept",
        file: `${dirName}/edit-qty-after-${seq}.png`,
      })),
    );
    for (const seq of [4, 5])
      expect(readFileSync(join(`${r.traceFile}.after-save`, `edit-qty-after-${seq}.png`))).toEqual(
        shotBytes,
      );
  });

  it("every chord the guest parses as Save is `save` on the plan-run path: meta+s, CTRL++s, then cmd+s denied (M32)", async () => {
    const ws = workspace(PLAN, SAVE_BUDGET);
    const guest = fakeGuest();
    const r = await live(
      ws,
      canned([reply.key("meta+s"), reply.key("CTRL++s"), reply.key("cmd+s"), ...EDIT]),
      guest,
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(step(r.trace)?.slice(0, 3)).toEqual([
      [1, "save", 1, "allow", "POLICY_ALLOWED"],
      [2, "save", 1, "allow", "POLICY_ALLOWED"],
      [3, "save", 0, "deny", "POLICY_DESTRUCTIVE_LIMIT"],
    ]);
    const keys = guest.actions
      .filter((a) => a.action.tool === "press_key")
      .map((a) => (a.action.arguments as { key?: unknown }).key);
    // #1339: the `save` the policy counted for Meta+S reaches the Windows guest as Ctrl+S, and
    // the guest log says so at the same actionSeq; CTRL++s is sent as written.
    expect(keys.slice(0, 2)).toEqual(["ctrl+s", "CTRL++s"]);
    expect(
      r.trace.agent.guest[0].actions.map((a: { actionSeq: number; metaSentAsCtrl: unknown }) => [
        a.actionSeq,
        a.metaSentAsCtrl,
      ]),
    ).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(keys).not.toContain("cmd+s");
  });

  it("the policy log is byte-identical for the same input", async () => {
    const a = await live(workspace(PLAN, SAVE_BUDGET), canned([...SCRIPT, ...EDIT]));
    const b = await live(workspace(PLAN, SAVE_BUDGET), canned([...SCRIPT, ...EDIT]));
    expect(JSON.stringify(a.trace.agent.policy)).toBe(JSON.stringify(b.trace.agent.policy));
  });

  it("an unrecognised chord is `unknown`, denied, and spends nothing; a plain key is `key`", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const r = await live(
      ws,
      canned([reply.key("enter"), reply.key("ctrl+shift+s"), ...EDIT]),
      guest,
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(step(r.trace)).toEqual([
      [1, "key", 0, "allow", "POLICY_ALLOWED"],
      [2, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
    ]);
  });

  it("a require-approval decision (no human in a plan run) keeps the class and spends nothing", async () => {
    const ws = workspace(PLAN, {
      ...POLICY,
      policies: [{ id: "ask", kind: "destructive-limit", effect: "require-approval", max: 0 }],
    });
    const guest = fakeGuest();
    const r = await live(ws, canned([reply.click(), reply.key("ctrl+s"), ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(guest.actions.filter((a) => isSave(a.action))).toHaveLength(0);
    expect(step(r.trace)).toEqual([
      [1, "click", 0, "allow", "POLICY_ALLOWED"],
      [2, "save", 0, "require-approval", "POLICY_DESTRUCTIVE_LIMIT"],
    ]);
  });

  // #1340 (verifier round 3 on #1336): every step's record is read, not only the first, and a
  // run with no refusal is read too (N09, N19, N25); a deny by `no-overwrite-original` keeps
  // the class (N03); allowed chords other than a bare named key are `key` (N01, N02, N21).
  const steps = (trace: { agent: { policy: { entries: Entry[] }[] } }) =>
    trace.agent.policy.map((record) =>
      record.entries.map((e) => [e.actionSeq, e.effect, e.destructive, e.decision, e.code]),
    );
  const EDIT_ROWS = [
    [1, "click", 0, "allow", "POLICY_ALLOWED"],
    [2, "type", 0, "allow", "POLICY_ALLOWED"],
    [3, "save", 1, "allow", "POLICY_ALLOWED"],
  ];

  it("a two-step successful run: both records read click 0, type 0, save 1 (N09, N19, N25)", async () => {
    const ws = workspace();
    const r = await live(ws, canned([...EDIT, ...EDIT]));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(steps(r.trace)).toEqual([EDIT_ROWS, EDIT_ROWS]);
  });

  it("a second step's own budget: three Saves under max 2 read save 1, save 1, then the deny (N09)", async () => {
    const ws = workspace(PLAN, SAVE_BUDGET);
    const guest = fakeGuest();
    const save = reply.key("ctrl+s");
    const r = await live(ws, canned([...EDIT, save, save, save, reply.done]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "edit-steps" });
    // Step 1 spent 1 of its own budget; step 2's budget starts again at 0.
    expect(steps(r.trace)).toEqual([
      EDIT_ROWS,
      [
        [1, "save", 1, "allow", "POLICY_ALLOWED"],
        [2, "save", 1, "allow", "POLICY_ALLOWED"],
        [3, "save", 0, "deny", "POLICY_DESTRUCTIVE_LIMIT"],
      ],
    ]);
    expect(guest.actions.filter((a) => a.stepId === "edit-steps")).toHaveLength(2);
  });

  it("a Save onto the sealed fixture denied by no-overwrite-original keeps its class: save 0 deny (N03)", async () => {
    const ws = workspace(SEALED_PLAN);
    const r = await live(ws, canned([reply.key("ctrl+s"), reply.done]));
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(steps(r.trace)).toEqual([[[1, "save", 0, "deny", "POLICY_OVERWRITE_ORIGINAL"]]]);
  });

  it("allowed chords with a modifier, and a character key, are `key 0 allow` (N01, N02, N21)", async () => {
    const ws = workspace();
    const chords = ["ctrl+a", "ctrl+z", "shift+tab", "a", "meta+c"];
    const r = await live(ws, canned([...chords.map((k) => reply.key(k)), ...EDIT, ...EDIT]));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(step(r.trace)).toEqual([
      ...chords.map((_, i) => [i + 1, "key", 0, "allow", "POLICY_ALLOWED"]),
      [6, "click", 0, "allow", "POLICY_ALLOWED"],
      [7, "type", 0, "allow", "POLICY_ALLOWED"],
      [8, "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
  });
});

describe("#1311 A: the C1 guest with --events", () => {
  const withEvents = async (ws: Workspace, model: Canned, guest: FakeGuest) => {
    const eventsFile = join(ws.out, `events-${traces + 1}.jsonl`);
    const r = await run(ws, liveArgs(ws), { guest: guest.connect, client: model.client }, {}, [
      "--events",
      eventsFile,
    ]);
    return { ...r, eventsFile };
  };

  it("G1: a plan with a step the guest cannot run (exit 3, after the writer exists): no events file, no trace, nothing opened", async () => {
    const todo = {
      id: "log-done",
      instruction: "Add the item 'sheet updated' to the todo store.",
      dependsOn: [QTY_STEP.id],
      doneCheck: { family: "todo-items", stateFile: "store.json", spec: { items: ["x"] } },
    };
    const ws = workspace({ schema: PLAN_SCHEMA, steps: [QTY_STEP, todo] });
    const guest = fakeGuest();
    const model = canned([...EDIT]);
    const r = await withEvents(ws, model, guest);
    expectRefusedBeforeApproval(r, ws, guest, model, "runs Calc done-checks only");
    expect(existsSync(r.eventsFile)).toBe(false);
  });

  it("G2: a name the Windows guest would rewrite (exit 3, after the writer exists): no events file, no trace, nothing opened", async () => {
    const ws = workspace(planWithNames("NUL"));
    const guest = fakeGuest();
    const model = canned([...EDIT]);
    const r = await withEvents(ws, model, guest);
    expectRefusedBeforeApproval(
      r,
      ws,
      guest,
      model,
      "its state file is not a name the Windows guest keeps as written",
    );
    expect(existsSync(r.eventsFile)).toBe(false);
  });

  it("G3: an unreachable guest: the halted step has step-started and no step-decided, and run-ended equals the trace", async () => {
    const ws = workspace();
    const guest = fakeGuest({ unreachable: true });
    const r = await withEvents(ws, canned([...EDIT, ...EDIT]), guest);
    // Was AGENT_FAILED before #1327: a guest that cannot be opened is a harness fault
    // (CLAUDE.md section 6), so the run halts exit 11 and run-ended carries that ending.
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.code).toBe(r.trace.exit.code);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual(harnessRefusal("guest-setup-unclassified"));
    const events = readEventLines(r.eventsFile);
    const first = r.seen.agent[0];
    expect(events.map((e) => (e.stepId === undefined ? e.kind : `${e.kind}:${e.stepId}`))).toEqual([
      "run-started",
      "plan-approved",
      `step-started:${first}`,
      "run-ended",
    ]);
    expectRunEndedEqualsTrace(events, r.trace);
    expect(guest.actions).toEqual([]);
  });

  // #1327 round 3, after merging #1317: a harness halt's run-ended equals its trace, with the
  // refusal shape unchanged ({stage: "harness", code, stepId, detail}), exit 11, no outcome.
  it.each([
    [
      "guest-setup-uno",
      (): FakeGuest => ({
        ...fakeGuest(),
        connect: () => {
          throw c1GuestSetupFault("uno");
        },
      }),
      0,
    ],
    [
      "guest-routing-refused",
      (): FakeGuest => fakeGuest({ outcome: (a) => (isSave(a) ? "routing-refused" : "delivered") }),
      3,
    ],
    // #1333, N2: the injected desktop's set-up cleanup fault, before any model call.
    [
      "guest-setup-cleanup",
      (): FakeGuest => ({
        ...fakeGuest(),
        connect: () => {
          throw c1GuestSetupFault("cleanup");
        },
      }),
      0,
    ],
  ] as const)(
    "G4: a %s halt with --events: run-ended deep-equals the trace (exit 11, outcome null, stage harness)",
    async (code, makeGuest, messages) => {
      const ws = workspace();
      const guest = makeGuest();
      const model = canned([...EDIT, ...EDIT]);
      const r = await withEvents(ws, model, guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual({
        stage: "harness",
        code,
        stepId: "edit-qty",
        detail:
          "the harness under the agent failed (see the code); not an agent outcome (CLAUDE.md section 6)",
      });
      expect(model.messages).toBe(messages);
      const events = readEventLines(r.eventsFile);
      expectRunEndedEqualsTrace(events, r.trace);
      expect(events.at(-1)).toMatchObject({
        kind: "run-ended",
        exit: { code: 11, name: "HARNESS_HALT" },
        outcome: null,
        refusal: { stage: "harness", code, stepId: "edit-qty" },
      });
      // The halted step started and was never decided.
      expect(events.filter((e) => e.kind === "step-decided")).toEqual([]);
      expect(JSON.stringify(events)).not.toContain("Error");
    },
  );

  // #1333, N2: a host filesystem fault while landing the Save's read-back (the landing's rename
  // fails EIO) halts `host-landing-io`, and run-ended carries exactly that ending.
  it("G5: a host-landing-io halt (a failed landing rename) with --events: run-ended deep-equals the trace (exit 11, outcome null, stage harness)", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const model = canned([...EDIT, ...EDIT]);
    fsFault.landingRenameFails = true;
    let r: Awaited<ReturnType<typeof withEvents>>;
    try {
      r = await withEvents(ws, model, guest);
    } finally {
      fsFault.landingRenameFails = false;
    }
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: "harness",
      code: "host-landing-io",
      stepId: "edit-qty",
      detail:
        "the harness under the agent failed (see the code); not an agent outcome (CLAUDE.md section 6)",
    });
    // Every delivered action is read back and landed: the first one (the click) was delivered
    // and read back, and the halt came at its landing, before a second model call.
    expect(guest.actions.map((a) => a.action.tool)).toEqual(["click"]);
    expect(guest.reads).not.toEqual([]);
    expect(model.messages).toBe(1);
    const events = readEventLines(r.eventsFile);
    expectRunEndedEqualsTrace(events, r.trace);
    expect(events.map((e) => (e.stepId === undefined ? e.kind : `${e.kind}:${e.stepId}`))).toEqual([
      "run-started",
      "plan-approved",
      "step-started:edit-qty",
      "run-ended",
    ]);
    // No error text, no errno and no host path in the events file.
    const text = JSON.stringify(events);
    for (const leak of ["Error", "EIO", "secret-path", ws.evidenceRoot, ".myco-landing-"])
      expect(text).not.toContain(leak);
  });
});

// ---------------------------------------------------------------------------
// --policy-config: required with --live, and fail closed
// ---------------------------------------------------------------------------

describe("--policy-config is required with --live and fails closed (USAGE, 3)", () => {
  const without = (args: readonly string[], flag: string) => {
    const i = args.indexOf(flag);
    return [...args.slice(0, i), ...args.slice(i + 2)];
  };
  const withConfig = (ws: Workspace, path: string) => [
    ...without(liveArgs(ws), "--policy-config"),
    "--policy-config",
    path,
  ];

  const cases = (ws: Workspace): [string, readonly string[]][] => [
    ["--live without --policy-config", without(liveArgs(ws), "--policy-config")],
    ["a config that does not exist", withConfig(ws, join(ws.work, "host", "missing.json"))],
    ["a directory", withConfig(ws, join(ws.work, "host"))],
    ["not JSON", withConfig(ws, put(ws.work, "host/bad.json", "{"))],
    ["an empty file", withConfig(ws, put(ws.work, "host/empty.json", ""))],
    [
      "an array-wrapped config",
      withConfig(ws, put(ws.work, "host/array.json", JSON.stringify([POLICY]))),
    ],
    [
      "a config with no rules",
      withConfig(ws, put(ws.work, "host/none.json", JSON.stringify({ ...POLICY, policies: [] }))),
    ],
    [
      "a config with an unknown field",
      withConfig(ws, put(ws.work, "host/extra.json", JSON.stringify({ ...POLICY, mode: "audit" }))),
    ],
    [
      "a flagged-screen rule (the C1 desktop has no screen sensor)",
      withConfig(
        ws,
        put(
          ws.work,
          "host/screen.json",
          JSON.stringify({
            ...POLICY,
            policies: [{ id: "s", kind: "flagged-screen", effect: "deny" }],
          }),
        ),
      ),
    ],
    [
      "a config inside the evidence root (the agent's side)",
      withConfig(ws, put(ws.evidenceRoot, "policy.json", JSON.stringify(POLICY))),
    ],
    ["an array-wrapped path", withConfig(ws, JSON.stringify([ws.policyFile]))],
    [
      "--policy-config without --live (replay)",
      [
        "--agent",
        "real",
        "--agent-kind",
        KIND,
        "--model",
        MODEL,
        "--replay",
        join(ws.work, "trace.json"),
        "--policy-config",
        ws.policyFile,
      ],
    ],
    ["--policy-config given twice", [...liveArgs(ws), "--policy-config", ws.policyFile]],
  ];

  it("each: USAGE (3), no trace, no key read, no guest, nothing registered; the valid config runs", async () => {
    const ws = workspace();
    for (const [name, args] of cases(ws)) {
      const guest = fakeGuest();
      const model = canned([...EDIT, ...EDIT]);
      const r = await run(ws, args, { guest: guest.connect, client: model.client });
      expect(r.code, name).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace, name).toBeNull();
      expect(r.seen.registered, name).toEqual([]);
      expect(guest.targets, name).toEqual([]);
      expect(model.factoryKeys, name).toEqual([]);
      expect(r.err, name).not.toContain(ws.work);
    }
    expect(readKey).not.toHaveBeenCalled();
    const ok = await live(ws, canned([...EDIT, ...EDIT]));
    expect(ok.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  // Was: AGENT_FAILED. A config changed under the run is a harness fault (desktop-setup-policy).
  it("a config changed after it was checked: the step's guard refuses to start, HARNESS_HALT (desktop-setup-policy), the guest never opens", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    const changed: PlanRunHooks = {
      onRegister: () =>
        writeFileSync(
          ws.policyFile,
          JSON.stringify({ ...POLICY, policies: POLICY.policies.slice(1) }),
        ),
    };
    const model = canned([...EDIT, ...EDIT]);
    const r = await live(ws, model, guest, "1", changed);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual(harnessRefusal("desktop-setup-policy"));
    expect(model.messages).toBe(0);
    expect(guest.targets).toEqual([]);
    expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
  });
});

// ---------------------------------------------------------------------------
// #1339: the guest log keeps the channel's delivery answer as closed codes
// ---------------------------------------------------------------------------

describe("#1339: the guest log records the delivery the channel answered, as closed codes only", () => {
  type GuestAction = {
    actionSeq: number;
    outcome: string;
    deliveryMode: unknown;
    escalated: unknown;
    copy: string;
    documentModified: unknown;
  };
  const firstStep = (trace: { agent: { guest: { actions: GuestAction[] }[] } }) =>
    trace.agent.guest[0]?.actions ?? [];

  it("a Save that stalled after its escalation to the foreground reads delivered-stalled, foreground, escalated", async () => {
    const ws = workspace();
    const guest = fakeGuest({
      outcome: (a) => (isSave(a) ? "delivered-stalled" : "delivered"),
      delivery: (a) =>
        isSave(a)
          ? { deliveryMode: "foreground", escalated: true }
          : { deliveryMode: "background", escalated: false },
    });
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(firstStep(r.trace).map((a) => [a.outcome, a.deliveryMode, a.escalated])).toEqual([
      ["delivered", "background", false],
      ["delivered", "background", false],
      ["delivered-stalled", "foreground", true],
    ]);
  });

  it("an off-list delivery mode and a non-boolean escalation are logged null, and neither value reaches the trace", async () => {
    const ws = workspace();
    const guest = fakeGuest({
      delivery: () => ({
        deliveryMode: "mode-off-list-C:\\secret",
        escalated: "escalated-not-a-flag",
      }),
    });
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).map((a) => [a.deliveryMode, a.escalated])).toEqual([
      [null, null],
      [null, null],
      [null, null],
    ]);
    const text = JSON.stringify(r.trace);
    expect(text).not.toContain("mode-off-list");
    expect(text).not.toContain("escalated-not-a-flag");
  });

  it("a read-back that fails still leaves the delivered action in the log (copy unknown, no flag read)", async () => {
    const ws = workspace();
    const guest = fakeGuest({ read: async () => Promise.reject(new Error("read_file failed")) });
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(firstStep(r.trace)).toEqual([
      {
        actionSeq: 1,
        metaSentAsCtrl: null,
        outcome: "delivered",
        deliveryMode: "background",
        escalated: false,
        copy: "unknown",
        documentModified: null,
        // A channel with no attempt classes and no window list (#1344): logged null.
        cua: null,
        windowsBefore: null,
        windowsAfter: null,
        saveTaken: null,
        // A background delivery has no foreground record (#1350).
        foreground: null,
        // A click has no key trace (#1359).
        keyTrace: null,
      },
    ]);
  });
});

describe("#1350: the foreground record over the channel seam (closed codes, fail closed)", () => {
  type Entry = Record<string, unknown>;
  const firstStep = (trace: { agent: { guest: { actions: Entry[] }[] } }) =>
    trace.agent.guest[0]?.actions ?? [];
  const TARGET = { kind: "target", windowClass: "calc-frame" };
  const VERIFIED = {
    verified: true,
    atChord: TARGET,
    after: { kind: "other", windowClass: "console" },
  };

  /** The unit fake, with a channel that answers `foreground` on every key. */
  function withForeground(foreground: unknown, outcome = "delivered"): FakeGuest {
    const base = fakeGuest();
    return {
      ...base,
      connect: async (target) => {
        const conn = await base.connect(target);
        return {
          ...conn,
          channel: {
            screenshot: () => conn.channel.screenshot(),
            async execute(action) {
              const done = await conn.channel.execute(action);
              if (action.tool !== "press_key") return done;
              return { ...done, outcome, deliveryMode: "foreground", escalated: true, foreground };
            },
          },
        } as C1GuestConnection;
      },
    };
  }

  it("a verified record is logged as given, on the escalated key only", async () => {
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withForeground(VERIFIED));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).map((a) => a.foreground)).toEqual([null, null, VERIFIED]);
  });

  it("a record that says not verified halts guest-foreground-unverified, with the action and its foreground logged", async () => {
    const unverified = {
      verified: false,
      atChord: { kind: "other", windowClass: "console" },
      after: null,
    };
    const r = await live(
      workspace(),
      canned([...EDIT, ...EDIT]),
      withForeground(unverified, "routing-refused"),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal?.code).toBe("guest-foreground-unverified");
    const log = firstStep(r.trace);
    expect(log).toHaveLength(3);
    expect(log[2]).toMatchObject({
      outcome: "routing-refused",
      copy: "unknown",
      documentModified: null,
      saveTaken: null,
      windowsAfter: null,
      foreground: unverified,
    });
  });

  it("verified, then Cua refuses the foreground attempt: guest-routing-refused, and the refused key is logged first with its foreground record (round 1 N2, settled by #1406)", async () => {
    const r = await live(
      workspace(),
      canned([...EDIT, ...EDIT]),
      withForeground(VERIFIED, "routing-refused"),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal?.code).toBe("guest-routing-refused");
    // Was (main): the refused key logged nothing, so its foreground record and Cua's answer
    // were lost. #1406: it is logged before the halt, read back as nothing (`unknown`).
    const log = firstStep(r.trace);
    expect(log).toHaveLength(3);
    expect(log.map((a) => a.foreground)).toEqual([null, null, VERIFIED]);
    expect(log[2]).toMatchObject({
      outcome: "routing-refused",
      copy: "unknown",
      documentModified: null,
      saveTaken: null,
      windowsAfter: null,
    });
  });

  it.each([
    ["verified not a boolean", { ...VERIFIED, verified: "yes-off-list" }],
    [
      "a kind off the list",
      { ...VERIFIED, atChord: { kind: "kind-off-list", windowClass: "console" } },
    ],
    ["a class off the list", { ...VERIFIED, after: { kind: "other", windowClass: "C:\\secret" } }],
    // The two rows below exercise the snapshot's closed `kind` list on its own (round 1 B1):
    // on `after` of a verified record, and on an unverified `atChord`, no other rule halts them.
    [
      "a kind off the list after the key",
      { ...VERIFIED, after: { kind: "C:\\secret-off-list", windowClass: "console" } },
    ],
    [
      "a kind off the list on an unverified record",
      {
        verified: false,
        atChord: { kind: "C:\\secret-off-list", windowClass: "console" },
        after: null,
      },
    ],
    [
      "verified, but another window at the key",
      { ...VERIFIED, atChord: { kind: "other", windowClass: "console" } },
    ],
    ["verified, but no window read at the key", { ...VERIFIED, atChord: null }],
    [
      "verified, with no foreground at the key",
      { ...VERIFIED, atChord: { kind: "none", windowClass: "none" } },
    ],
    ["not an object", "foreground-off-list"],
    ["null", null],
  ])(
    "%s: fail closed, HARNESS_HALT guest-foreground-unverified, logged null, no value in the trace",
    async (_n, foreground) => {
      const r = await live(workspace(), canned([...EDIT, ...EDIT]), withForeground(foreground));
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.refusal?.code).toBe("guest-foreground-unverified");
      expect(firstStep(r.trace).at(2)).toMatchObject({ foreground: null, copy: "unknown" });
      const text = JSON.stringify(r.trace);
      for (const leak of ["off-list", "secret", "yes-"]) expect(text).not.toContain(leak);
    },
  );

  // Round 2 B2: the desktop rebuilds the record and each snapshot from the closed codes, and
  // that rebuild is the only thing that drops any other key a channel puts on them. A channel
  // that passed a title, a handle or a pid along must not get one into the guest log.
  it("X1: extra keys on a verified record's snapshots are dropped, never logged (round 2 B2, M14)", async () => {
    const rec = {
      verified: true,
      atChord: {
        kind: "target",
        windowClass: "calc-frame",
        title: "C:\\secret-title",
        hwnd: 197248,
      },
      after: { kind: "other", windowClass: "console", pid: 5616 },
    };
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withForeground(rec));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace)[2]?.foreground).toEqual({
      verified: true,
      atChord: TARGET,
      after: { kind: "other", windowClass: "console" },
    });
    const text = JSON.stringify(r.trace);
    for (const leak of ["secret", "197248", "5616", "hwnd", "title"])
      expect(text).not.toContain(leak);
  });

  it("X1b: extra keys on an unverified record's snapshot are dropped too, on the halt (round 2 B2, M14)", async () => {
    const rec = {
      verified: false,
      atChord: { kind: "other", windowClass: "console", title: "C:\\secret-title", hwnd: 90 },
      after: null,
    };
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withForeground(rec));
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-foreground-unverified");
    expect(firstStep(r.trace)[2]?.foreground).toEqual({
      verified: false,
      atChord: { kind: "other", windowClass: "console" },
      after: null,
    });
    const text = JSON.stringify(r.trace);
    for (const leak of ["secret", "hwnd", "title"]) expect(text).not.toContain(leak);
  });

  it("X2: extra keys on the record itself are dropped (round 2 B2, M27)", async () => {
    const rec = {
      verified: true,
      atChord: TARGET,
      after: null,
      title: "C:\\secret-title",
      hwnd: 197248,
      pid: 5616,
    };
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withForeground(rec));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace)[2]?.foreground).toEqual({
      verified: true,
      atChord: TARGET,
      after: null,
    });
    const text = JSON.stringify(r.trace);
    for (const leak of ["secret", "197248", "5616", "hwnd", "title"])
      expect(text).not.toContain(leak);
  });

  it("X3: a verified record whose `after` reads no foreground ({none, none}) is valid (round 2 N-a, M12)", async () => {
    const rec = { verified: true, atChord: TARGET, after: { kind: "none", windowClass: "none" } };
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withForeground(rec));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace)[2]?.foreground).toEqual(rec);
  });

  it("the code is a closed C1 harness fault", () => {
    expect(C1_HARNESS_FAULT_CODES).toContain("guest-foreground-unverified");
  });
});

describe("#1344: the save check and the Cua observations over the channel seam", () => {
  type Entry = Record<string, unknown>;
  const firstStep = (trace: { agent: { guest: { actions: Entry[] }[] } }) =>
    trace.agent.guest[0]?.actions ?? [];
  const ATTEMPT = {
    isError: false,
    code: null,
    effect: "unverifiable",
    path: "key_events_fg",
    eventKind: null,
    foregroundRestored: true,
    verified: false,
  };
  const WINDOWS = {
    targetListed: true,
    otherCalcWindows: 0,
    otherWindows: 2,
    firstListed: "target",
    foreground: "target",
  };

  /** The unit fake, with a channel that answers attempt classes and a window list. */
  function observed(attempts: unknown, windows: () => unknown): FakeGuest {
    const base = fakeGuest();
    return {
      ...base,
      connect: async (target) => {
        const conn = await base.connect(target);
        return {
          ...conn,
          channel: {
            screenshot: () => conn.channel.screenshot(),
            async execute(action) {
              return { ...(await conn.channel.execute(action)), attempts };
            },
            windows: async () => windows(),
          },
        };
      },
    };
  }

  it("checked closed codes reach the log; windows are read around a key only", async () => {
    const ws = workspace();
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([ATTEMPT], () => WINDOWS),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.cua)).toEqual([[ATTEMPT], [ATTEMPT], [ATTEMPT]]);
    expect(log.map((a) => a.windowsBefore)).toEqual([null, null, WINDOWS]);
    expect(log.map((a) => a.windowsAfter)).toEqual([null, null, WINDOWS]);
  });

  it.each([
    ["an off-list code", [{ ...ATTEMPT, code: "code-off-list-C:\\secret" }]],
    ["a non-boolean isError", [{ ...ATTEMPT, isError: "yes-off-list" }]],
    ["three attempts", [ATTEMPT, ATTEMPT, ATTEMPT]],
    ["no attempts", []],
    ["not an array", "attempts-off-list"],
  ])("%s: the attempts are logged null and no value reaches the trace", async (_n, attempts) => {
    const ws = workspace();
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed(attempts, () => ({ ...WINDOWS, firstListed: "window-off-list" })),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.cua)).toEqual([null, null, null]);
    expect(log.map((a) => a.windowsBefore)).toEqual([null, null, null]);
    const text = JSON.stringify(r.trace);
    for (const leak of ["off-list", "secret", "yes-"]) expect(text).not.toContain(leak);
  });

  // #1352 (#1351 round 3, B3): each value check in `checkedAttempt` and `checkedWindows`, alone.
  // The rebuild copies a field's value, so only the closed-list or type check in front of it keeps
  // a title string out. Each row puts an off-list value on one field only, with every other field
  // valid, so dropping that field's check (O15, O17, O19, O21, O22, O23, O29, O30) fails its rows.
  const TITLE = "C:\\secret-title";
  it.each([
    ["Y1 attempt.path", { ...ATTEMPT, path: TITLE }],
    ["Y2 attempt.effect", { ...ATTEMPT, effect: TITLE }],
    ["Y3 attempt.eventKind", { ...ATTEMPT, eventKind: TITLE }],
    ["Y4 attempt.foregroundRestored", { ...ATTEMPT, foregroundRestored: TITLE }],
    ["Y9 attempt.verified", { ...ATTEMPT, verified: TITLE }],
  ])(
    "%s off the list: the attempts are logged null and the title never reaches the trace",
    async (_n, attempt) => {
      const ws = workspace();
      const r = await live(
        ws,
        canned([...EDIT, ...EDIT]),
        observed([attempt], () => WINDOWS),
      );
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const log = firstStep(r.trace);
      expect(log.map((a) => a.cua)).toEqual([null, null, null]);
      // The window list is unaffected: the check is per field, not per record.
      expect(log.map((a) => a.windowsAfter)).toEqual([null, null, WINDOWS]);
      expect(JSON.stringify(r.trace)).not.toContain("secret");
    },
  );

  it.each([
    ["Y5 windows.foreground", { ...WINDOWS, foreground: TITLE }],
    ["Y6 windows.otherWindows", { ...WINDOWS, otherWindows: TITLE }],
    ["Y6b windows.otherWindows negative", { ...WINDOWS, otherWindows: -1 }],
    ["Y6c windows.otherWindows fractional", { ...WINDOWS, otherWindows: 1.5 }],
    ["Y7 windows.otherCalcWindows", { ...WINDOWS, otherCalcWindows: TITLE }],
    ["Y8 windows.targetListed", { ...WINDOWS, targetListed: TITLE }],
  ])(
    "%s off the list: the window lists are logged null and the title never reaches the trace",
    async (_n, windows) => {
      const ws = workspace();
      const r = await live(
        ws,
        canned([...EDIT, ...EDIT]),
        observed([ATTEMPT], () => windows),
      );
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const log = firstStep(r.trace);
      expect(log.map((a) => a.windowsBefore)).toEqual([null, null, null]);
      expect(log.map((a) => a.windowsAfter)).toEqual([null, null, null]);
      // The attempts are unaffected: the check is per field, not per record.
      expect(log.map((a) => a.cua)).toEqual([[ATTEMPT], [ATTEMPT], [ATTEMPT]]);
      expect(JSON.stringify(r.trace)).not.toContain("secret");
    },
  );

  // The other side of the same checks: each list's own null or "unknown" value is accepted as is,
  // so the rows above fail on the value, not on a check that refuses everything.
  it("each closed list's null or unknown value is logged as is", async () => {
    const ws = workspace();
    const attempt = {
      ...ATTEMPT,
      effect: null,
      path: null,
      eventKind: "key_combo",
      foregroundRestored: null,
      verified: true,
    };
    const windows = { ...WINDOWS, foreground: "unknown", targetListed: false, otherWindows: 0 };
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([attempt], () => windows),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.cua)).toEqual([[attempt], [attempt], [attempt]]);
    expect(log.map((a) => a.windowsAfter)).toEqual([null, null, windows]);
  });

  it.each([
    ["changes nothing", true, "pristine", PLAN_RUN_EXIT.HARNESS_HALT, false],
    ["writes the edit", true, "done", PLAN_RUN_EXIT.ALL_VERIFIED, true],
    // Was (before #1345 round 3): STEP_REFUTED, not judged. The typed edit is still pending (no
    // Enter since), so the Save is judged, and a flag that never set is no proof it took.
    [
      "changes nothing on an unflagged document with the typed edit pending",
      false,
      "pristine",
      PLAN_RUN_EXIT.HARNESS_HALT,
      false,
    ],
  ] as const)(
    "a Save that %s (no window list, flag before %s)",
    async (_n, flagged, saved, exit, taken) => {
      const ws = workspace();
      const base = fakeGuest({ saved: (t) => defaultSaved(t, saved === "done") });
      const settles: number[] = [];
      const guest: FakeGuest = {
        ...base,
        connect: async (target) => ({
          ...(await base.connect(target)),
          // Calc's flag: set throughout, unless the Save wrote (then cleared).
          documentModified: async () =>
            flagged && !base.actions.some((a) => isSave(a.action) && saved === "done"),
          settle: async (ms) => {
            settles.push(ms);
          },
        }),
      };
      const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
      expect(r.code).toBe(exit);
      expect(firstStep(r.trace).at(2)?.saveTaken).toBe(taken);
      if (exit === PLAN_RUN_EXIT.HARNESS_HALT) {
        expect(r.trace.refusal).toMatchObject({ code: "guest-save-not-taken", stepId: "edit-qty" });
        // Every settle read was spent before judging; nothing of the step landed.
        expect(settles).toEqual(Array(C1_SAVE_SETTLE_POLLS).fill(C1_SAVE_SETTLE_MS));
      } else expect(settles).toEqual([]);
    },
  );

  // Round 3 (the hunt after #1351 round 2 B2): like the foreground record, the attempt classes
  // and the window list are rebuilt from the closed codes, and the rebuild is the only thing that
  // drops any other key a channel puts on them. A title, a handle or a pid must not reach the log.
  it("extra keys on an attempt class and on a window list are dropped, never logged (round 3, G6 and G7)", async () => {
    const ws = workspace();
    const leaky = { title: "C:\\secret-title", hwnd: 197248, pid: 5616 };
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([{ ...ATTEMPT, ...leaky }], () => ({ ...WINDOWS, ...leaky })),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.cua)).toEqual([[ATTEMPT], [ATTEMPT], [ATTEMPT]]);
    expect(log.map((a) => a.windowsBefore)).toEqual([null, null, WINDOWS]);
    expect(log.map((a) => a.windowsAfter)).toEqual([null, null, WINDOWS]);
    const text = JSON.stringify(r.trace);
    for (const leak of ["secret", "197248", "5616", "hwnd", "title"])
      expect(text).not.toContain(leak);
  });

  it("a window list that throws is logged null and never halts the run", async () => {
    const ws = workspace();
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([ATTEMPT], () => {
        throw new Error("list_windows failed at C:\\secret");
      }),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).map((a) => a.windowsAfter)).toEqual([null, null, null]);
  });

  // #1408 round 1 (B1, #1406): a list_windows Cua refused keeps its code, unlisted code and note
  // in the guest log, re-checked like an attempt; it is still no list.
  const REFUSED = {
    ...ATTEMPT,
    isError: true,
    code: "other",
    effect: null,
    path: null,
    foregroundRestored: null,
    unlistedCode: "session_enum_denied",
    note: "list_windows: window enumeration denied by session policy",
  };

  it("REPRO #1406 (round 1 B1): a refused window list is logged with its code and note, around a key only", async () => {
    const ws = workspace();
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([ATTEMPT], () => ({ refused: REFUSED })),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.windowsBefore)).toEqual([null, null, { refused: REFUSED }]);
    expect(log.map((a) => a.windowsAfter)).toEqual([null, null, { refused: REFUSED }]);
  });

  it.each([
    ["an off-list code", { refused: { ...REFUSED, code: TITLE } }],
    [
      "an unlisted code beside a listed code",
      { refused: { ...REFUSED, code: "background_unavailable" } },
    ],
    ["an unlisted code off its charset", { refused: { ...REFUSED, unlistedCode: TITLE } }],
    ["a note off its charset", { refused: { ...REFUSED, note: `${TITLE}\n` } }],
    ["a note over the cap", { refused: { ...REFUSED, note: "x".repeat(CUA_NOTE_MAX + 1) } }],
    ["a refusal that is no error", { refused: { ...REFUSED, isError: false } }],
    ["a refusal with an extra key", { refused: REFUSED, title: TITLE }],
    ["a refusal that is no record", { refused: TITLE }],
  ])("%s: the refused window list is logged null", async (_n, windows) => {
    const ws = workspace();
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([ATTEMPT], () => windows),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.windowsBefore)).toEqual([null, null, null]);
    expect(log.map((a) => a.windowsAfter)).toEqual([null, null, null]);
    expect(JSON.stringify(r.trace)).not.toContain("secret");
  });

  it("the refused list's extra keys are dropped by the rebuild", async () => {
    const ws = workspace();
    const r = await live(
      ws,
      canned([...EDIT, ...EDIT]),
      observed([ATTEMPT], () => ({ refused: { ...REFUSED, title: TITLE, hwnd: 197248 } })),
    );
    const log = firstStep(r.trace);
    expect(log.at(2)?.windowsBefore).toEqual({ refused: REFUSED });
    expect(JSON.stringify(r.trace)).not.toContain("secret");
  });

  // -------------------------------------------------------------------------
  // #1345 round 1 (B1-B4, and the non-blocking survivors): each Save path the check must judge.
  // -------------------------------------------------------------------------

  interface CalcOptions {
    /** Whether the n-th Save sent (1-based, over the run) writes the copy. */
    readonly writes: (n: number) => boolean;
    /** Whether the n-th Save clears Calc's flag. Default: as it writes. */
    readonly clears?: (n: number) => boolean;
    readonly outcome?: (action: Action) => CuaOutcome;
    /** Cua's window list, given how many Saves have been sent so far. Default: no list. */
    readonly windows?: (saves: number) => unknown;
    /** Calc's flag reads fail once this many Saves have been sent. */
    readonly flagFailsFrom?: number;
    /** A Save that does not write at once writes on this settle read (Calc acting late). */
    readonly writesOnSettle?: number;
    /**
     * #1345 round 3: Calc's cell editor, as `fake-c1-calc.ts` models it. Typing leaves the flag
     * false; Enter, Tab (Shift allowed) commit a pending edit (flag set); Escape drops it; a Save
     * that reaches Calc commits it first. Without it, typing sets the flag at once.
     */
    readonly cellEditor?: boolean;
    /** Whether the n-th Save reaches Calc (commits a pending edit). Default: as it writes. */
    readonly reaches?: (n: number) => boolean;
    /** After a Save, the k-th settle read sets Calc's flag to `settleFlags[k - 1]` (no write). */
    readonly settleFlags?: readonly boolean[];
    /** Typing never reaches Calc (#1339 hypothesis 2): nothing is pending, the flag unmoved. */
    readonly typingLost?: boolean;
    /**
     * #1345 round 3 (D1): a key that arrives as one character (`4`, `z`) or Space starts the cell
     * editor's edit as typing does (`cellEditor` only), and a Save that writes writes that edit.
     */
    readonly charsEdit?: boolean;
    /** r7's fault on non-Save chords: each arrives as its bare key (`ctrl+z` arrives as `z`). */
    readonly dropMods?: boolean;
    /**
     * #1440 round 2: Backspace or Delete edits text in a cell editor opened without typing (after
     * F2 or a double click), so a Save that writes writes that edit (`cellEditor` only).
     */
    readonly erasesEdit?: boolean;
  }

  /** Calc over the unit fake: typing sets the flag; a Save that writes or clears acts on it. */
  function calcGuest(o: CalcOptions) {
    let saves = 0;
    const settles: number[] = [];
    // A character key that reached the cell editor (`charsEdit` only).
    let keyed = false;
    const base: FakeGuest = fakeGuest({
      outcome: o.outcome,
      // A Save that does not write leaves the copy as it stands.
      saved: (target, typed) =>
        o.writes(saves)
          ? defaultSaved(target, typed || keyed)
          : (base.files.get(target.guestStateFile) as Uint8Array),
    });
    const guest: FakeGuest = {
      ...base,
      connect: async (target) => {
        const conn = await base.connect(target);
        let modified = false;
        // The settle read a Save that has not written yet started from, or null.
        let pending: number | null = null;
        // The cell editor's uncommitted text (`cellEditor` only).
        let editing = false;
        // The settle read the last Save started from (`settleFlags` only).
        let flagsFrom: number | null = null;
        return {
          ...conn,
          channel: {
            screenshot: () => conn.channel.screenshot(),
            async execute(action) {
              if (isSave(action)) saves += 1;
              const answer = await conn.channel.execute(action);
              const key = (action.arguments as { key?: unknown }).key;
              if (isType(action)) {
                if (o.typingLost === true) {
                  // Nothing of the text reached Calc.
                } else if (o.cellEditor === true) editing = true;
                else modified = true;
              } else if (o.cellEditor === true && !isSave(action) && typeof key === "string") {
                const arrived = o.dropMods === true ? (key.split("+").at(-1) ?? key) : key;
                if (o.charsEdit === true && ([...arrived].length === 1 || arrived === "space")) {
                  editing = true;
                  keyed = true;
                }
                const named = (key.split("+").at(-1) ?? key).toLowerCase();
                if (o.erasesEdit === true && ["backspace", "delete"].includes(named)) {
                  editing = true;
                  keyed = true;
                }
                if (["enter", "tab", "shift+enter", "shift+tab"].includes(key) && editing)
                  modified = true;
                if (["enter", "tab", "shift+enter", "shift+tab", "escape"].includes(key))
                  editing = false;
              }
              if (isSave(action)) {
                if ((o.reaches ?? o.writes)(saves) && editing) {
                  editing = false;
                  modified = true;
                }
                if ((o.clears ?? o.writes)(saves)) modified = false;
                pending = o.writes(saves) ? null : settles.length;
                flagsFrom = o.settleFlags === undefined ? null : settles.length;
              }
              return answer;
            },
            ...(o.windows === undefined ? {} : { windows: async () => o.windows?.(saves) }),
          },
          documentModified: async () => {
            if (o.flagFailsFrom !== undefined && saves >= o.flagFailsFrom)
              throw new Error("flag read failed");
            return modified;
          },
          settle: async (ms) => {
            settles.push(ms);
            if (pending !== null && settles.length - pending === o.writesOnSettle) {
              base.files.set(target.guestStateFile, defaultSaved(target, true));
              modified = false;
              pending = null;
            }
            const set =
              flagsFrom === null ? undefined : o.settleFlags?.[settles.length - flagsFrom - 1];
            if (set !== undefined) modified = set;
          },
        };
      },
    };
    return { guest, settles };
  }

  const halted = (r: Awaited<ReturnType<typeof live>>) => {
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal).toMatchObject({ code: "guest-save-not-taken", stepId: "edit-qty" });
  };
  const ONE_SAVE = (key: string) => [reply.click(), reply.type("4242"), reply.key(key), reply.done];

  it("B1: a Meta+S sent as Ctrl+S that Calc never took halts as a harness fault", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ writes: () => false });
    const r = await live(ws, canned(ONE_SAVE("meta+s")), guest);
    halted(r);
    const log = firstStep(r.trace);
    expect(log.at(2)).toMatchObject({ metaSentAsCtrl: true, saveTaken: false, copy: "seed" });
    expect(settles).toEqual(Array(C1_SAVE_SETTLE_POLLS).fill(C1_SAVE_SETTLE_MS));
  });

  it("B1 control: a Meta+S sent as Ctrl+S that Calc took goes on", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ writes: () => true });
    const r = await live(ws, canned([...ONE_SAVE("meta+s"), ...ONE_SAVE("meta+s")]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ metaSentAsCtrl: true, saveTaken: true });
  });

  it("B2: a Save Cua answered delivered-stalled that Calc never took halts as a harness fault", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      writes: () => false,
      outcome: (a) => (isSave(a) ? "delivered-stalled" : "delivered"),
    });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({
      outcome: "delivered-stalled",
      saveTaken: false,
    });
  });

  it("B3: a second Save is judged against the last read-back, not the seed", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ writes: (n) => n === 1 });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned(replies), guest);
    halted(r);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.saveTaken)).toEqual([null, null, true, null, null, false]);
    // The copy differs from the seed at the second Save: only the last read-back shows no write.
    expect(log.at(5)?.copy).toBe("changed");
  });

  it("B4: a Save that itself raises a Calc window is judged by the list before it, and halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      writes: () => false,
      windows: (saves) => ({ ...WINDOWS, otherCalcWindows: saves >= 1 ? 1 : 0 }),
    });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    halted(r);
    const save = firstStep(r.trace).at(2);
    expect(save?.windowsBefore).toEqual(WINDOWS);
    expect(save?.windowsAfter).toEqual({ ...WINDOWS, otherCalcWindows: 1 });
  });

  it("B4 control: with a Calc window listed before the Save, the Save is logged not taken and the step goes on", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      writes: () => false,
      windows: () => ({ ...WINDOWS, otherCalcWindows: 1 }),
    });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)?.saveTaken).toBe(false);
  });

  it("#1406: a window list Cua refused before an untaken Save is no list: the run halts, with the refusal logged", async () => {
    const ws = workspace();
    const refused = {
      isError: true,
      code: "other",
      effect: null,
      path: null,
      eventKind: null,
      foregroundRestored: null,
      verified: false,
      unlistedCode: "session_enum_denied",
      note: "list_windows: window enumeration denied by session policy",
    };
    const { guest } = calcGuest({ writes: () => false, windows: () => ({ refused }) });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({
      saveTaken: false,
      windowsBefore: { refused },
      windowsAfter: { refused },
    });
  });

  it("M09: a Save that writes the copy but leaves the flag set is taken", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ writes: () => true, clears: () => false });
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true, documentModified: true });
    expect(settles).toEqual([]);
  });

  it("M10: a Save that clears the flag but leaves the copy as it was is taken (not a harness fault)", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ writes: () => false, clears: () => true });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    // Taken, so the agent's done claim is judged by the gate: the copy is not the edit.
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)).toMatchObject({
      saveTaken: true,
      documentModified: false,
      copy: "seed",
    });
    expect(settles).toEqual([]);
  });

  it("M30: a Save Calc writes only on the last settle read is taken", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({
      writes: () => false,
      writesOnSettle: C1_SAVE_SETTLE_POLLS,
    });
    const r = await live(ws, canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true, copy: "changed" });
    // Both steps' Saves spent every settle read before Calc wrote.
    expect(settles).toEqual(Array(2 * C1_SAVE_SETTLE_POLLS).fill(C1_SAVE_SETTLE_MS));
    // The budget as docs/planner/plan-run.md states it: 10 reads, 500 ms apart.
    expect([C1_SAVE_SETTLE_POLLS, C1_SAVE_SETTLE_MS]).toEqual([10, 500]);
  });

  it("M31: flag reads that fail after the Save, with the copy unchanged, halt (fail closed)", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ writes: () => false, flagFailsFrom: 1 });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: false, documentModified: null });
  });

  it.each([
    ["a fraction", 1.5],
    ["a string", "1"],
    ["a negative count", -1],
  ])(
    "M18: a window list whose Calc count is %s is no list: logged null, and a non-save halts",
    async (_n, otherCalcWindows) => {
      const ws = workspace();
      const { guest } = calcGuest({
        writes: () => false,
        windows: () => ({ ...WINDOWS, otherCalcWindows }),
      });
      const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
      halted(r);
      expect(firstStep(r.trace).at(2)).toMatchObject({ windowsBefore: null, windowsAfter: null });
    },
  );

  it("N2 (V04): a Save with Calc's document window not listed before it is not exempt: it halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      writes: () => false,
      windows: () => ({ ...WINDOWS, targetListed: false, firstListed: "other" }),
    });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)?.windowsBefore).toMatchObject({ targetListed: false });
  });

  it("N4 (V07): a flagged Save that clears the flag only on a later settle read, with the bytes unchanged, is taken", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({
      writes: () => false,
      clears: () => false,
      settleFlags: [true, false],
    });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true, documentModified: false });
    expect(settles).toEqual([C1_SAVE_SETTLE_MS, C1_SAVE_SETTLE_MS]);
  });

  // -------------------------------------------------------------------------
  // #1345 round 3 (C1): a Save straight from the cell editor. Calc keeps typed text in the cell
  // editor with the flag false until a commit, and a Save that reaches Calc commits it first.
  // -------------------------------------------------------------------------

  const EDITOR = { cellEditor: true } as const;
  const TYPED_SAVE = (...between: string[]) => [
    reply.click(),
    reply.type("4242"),
    ...between.map((k) => reply.key(k)),
    reply.key("ctrl+s"),
    reply.done,
  ];

  it("C1: a Save from the cell editor that never reaches Calc halts (flag false before and after, copy the seed)", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ ...EDITOR, writes: () => false });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    halted(r);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.saveTaken)).toEqual([null, null, false]);
    expect(log.map((a) => a.documentModified)).toEqual([false, false, false]);
    expect(log.at(2)?.copy).toBe("seed");
    expect(settles).toEqual(Array(C1_SAVE_SETTLE_POLLS).fill(C1_SAVE_SETTLE_MS));
  });

  it("C1: a Save from the cell editor that Cua answered delivered-stalled and Calc never got halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...EDITOR,
      writes: () => false,
      outcome: (a) => (isSave(a) ? "delivered-stalled" : "delivered"),
    });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({
      outcome: "delivered-stalled",
      saveTaken: false,
    });
  });

  it("C1: a Meta+S (sent as Ctrl+S) from the cell editor that Calc never got halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, writes: () => false });
    const replies = [reply.click(), reply.type("4242"), reply.key("meta+s"), reply.done];
    const r = await live(ws, canned(replies), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({ metaSentAsCtrl: true, saveTaken: false });
  });

  it("C1 control: a Save from the cell editor that commits and writes is taken (the copy changed), with no settle wait", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ ...EDITOR, writes: () => true });
    const r = await live(ws, canned([...TYPED_SAVE(), ...TYPED_SAVE()]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, true]);
    expect(settles).toEqual([]);
  });

  it("C1: a Save from the cell editor that commits but writes nothing (the flag stays set) halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, writes: () => false, reaches: () => true });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: false, documentModified: true });
  });

  it("C1: the flag set by the Save and cleared on a later settle read, the bytes unchanged, is taken", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({
      ...EDITOR,
      writes: () => false,
      reaches: () => true,
      settleFlags: [true, true, false],
    });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true, documentModified: false });
    expect(settles).toEqual(Array(3).fill(C1_SAVE_SETTLE_MS));
  });

  it("C1: a flag that reads true only on a settle read, then clears, is taken (true seen on any read counts)", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({
      ...EDITOR,
      writes: () => false,
      reaches: () => false,
      settleFlags: [true, false],
    });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true });
    expect(settles).toEqual([C1_SAVE_SETTLE_MS, C1_SAVE_SETTLE_MS]);
  });

  it("C1 (R06): the flag set on the first read after the Save and cleared on the first settle read, the bytes unchanged, is taken", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({
      ...EDITOR,
      writes: () => false,
      reaches: () => true,
      settleFlags: [false],
    });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true, documentModified: false });
    expect(settles).toEqual([C1_SAVE_SETTLE_MS]);
  });

  it("C1 (R24): a second Save from the cell editor is judged against the last read-back, not the seed", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, writes: (n) => n === 1 });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned(replies), guest);
    halted(r);
    const log = firstStep(r.trace);
    expect(log.map((a) => a.saveTaken)).toEqual([null, null, true, null, null, false]);
    // The copy differs from the seed at the second Save: only the last read-back shows no write.
    expect(log.at(5)).toMatchObject({ copy: "changed", documentModified: false });
  });

  it("C1: a Save from the cell editor that writes late (on a settle read) is taken", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...EDITOR,
      writes: () => false,
      reaches: () => true,
      writesOnSettle: 2,
    });
    const r = await live(ws, canned([...TYPED_SAVE(), ...TYPED_SAVE()]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).at(2)).toMatchObject({ saveTaken: true, copy: "changed" });
  });

  it("C1: a Save from the cell editor with a Calc dialog listed before it is logged not taken and the step goes on", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...EDITOR,
      writes: () => false,
      windows: () => ({ ...WINDOWS, otherCalcWindows: 1 }),
    });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)?.saveTaken).toBe(false);
  });

  it("C1: a Save from the cell editor with no flag reading before it is not judged (fails open, as N1 states)", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, writes: () => false, flagFailsFrom: 0 });
    const r = await live(ws, canned(TYPED_SAVE()), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).at(2)?.saveTaken).toBeNull();
  });

  it("C1: a Save with no edit typed in the step stays unjudged (Calc rewrites the seed's own bytes)", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ ...EDITOR, writes: () => false });
    const r = await live(ws, canned([reply.click(), reply.key("ctrl+s"), reply.done]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null]);
    expect(settles).toEqual([]);
  });

  // The typing never reached Calc, so the flag stays false whatever the keys do: whether the
  // host still counts the edit pending decides alone whether the Save is judged.
  it.each(["enter", "tab", "shift+enter", "shift+tab", "escape", "Return", "ESC"])(
    "C1: %s after the typing ends the pending edit: the Save after it is not judged",
    async (key) => {
      const ws = workspace();
      const { guest } = calcGuest({ ...EDITOR, typingLost: true, writes: () => false });
      const r = await live(ws, canned(TYPED_SAVE(key)), guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
      expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, null]);
    },
  );

  // `delete` stands where `backspace` stood: Backspace has no Cua key name, so it is never sent
  // (#1344: `guest-key-unmapped`, pinned below).
  it.each(["delete", "left", "ctrl+a", "a", "f2"])(
    "C1: %s after the typing leaves the edit pending: the Save after it is judged, and halts",
    async (key) => {
      const ws = workspace();
      const { guest } = calcGuest({ ...EDITOR, typingLost: true, writes: () => false });
      const r = await live(ws, canned(TYPED_SAVE(key)), guest);
      halted(r);
      expect(firstStep(r.trace).at(3)?.saveTaken).toBe(false);
    },
  );

  it("C1: typing after a commit makes a new pending edit, judged at the Save", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, typingLost: true, writes: () => false });
    const replies = [
      reply.click(),
      reply.type("1"),
      reply.key("enter"),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned(replies), guest);
    halted(r);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, null, false]);
  });

  it("C1: a Save that took ends the pending edit: a second Save with nothing typed since is not judged", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, writes: (n) => n === 1 });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned([...replies, ...TYPED_SAVE()]), guest);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, true, null]);
  });

  it("C1: a Save not taken under a dialog leaves the edit pending: the next Save is judged too", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...EDITOR,
      writes: (n) => n === 2,
      windows: () => ({ ...WINDOWS, otherCalcWindows: 1 }),
    });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned([...replies, ...TYPED_SAVE()]), guest);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, false, true]);
  });

  it("#1434 F1: a Save judged not taken (dialog up) sends no SAVE_TAKEN; only the taken one does", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...EDITOR,
      writes: (n) => n === 2,
      windows: () => ({ ...WINDOWS, otherCalcWindows: 1 }),
    });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const model = canned([...replies, ...TYPED_SAVE()]);
    const r = await live(ws, model, guest);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, false, true]);
    const texts = model.bodies
      .filter((_b, i) => !String(model.urls[i]).endsWith("/count_tokens"))
      .map((b) => JSON.parse(b).messages[0].content[1].text as string);
    expect(texts.slice(0, 5).map((t) => t.split("\n").includes("SAVE_TAKEN"))).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  // #1345 round 3, D1: an edit typed with `press_key` characters is pending like `type_text`'s.
  const KEYED = [reply.click(), reply.key("4"), reply.key("2"), reply.key("ctrl+s"), reply.done];
  const KEYS = { ...EDITOR, charsEdit: true } as const;

  it("D1 repro: an edit typed with printable keys, then a Save that never reaches Calc, halts", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ ...KEYS, writes: () => false });
    const r = await live(ws, canned(KEYED), guest);
    halted(r);
    const log = firstStep(r.trace);
    expect(log.map((a) => [a.documentModified, a.copy, a.saveTaken])).toEqual([
      [false, "seed", null],
      [false, "seed", null],
      [false, "seed", null],
      [false, "seed", false],
    ]);
    expect(settles).toEqual(Array(C1_SAVE_SETTLE_POLLS).fill(C1_SAVE_SETTLE_MS));
  });

  it("D1 control: the same keys, then a Save that commits and writes, is taken and the run goes on", async () => {
    const ws = workspace();
    const { guest, settles } = calcGuest({ ...KEYS, writes: () => true });
    const r = await live(ws, canned([...KEYED, ...KEYED]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).at(3)).toMatchObject({
      documentModified: false,
      copy: "changed",
      saveTaken: true,
    });
    expect(settles).toEqual([]);
  });

  // #1440 B2: `-` is printable and now delivered, so it is pinned with the others.
  it.each(["4", "z", "A", "shift+a", "space", "Space", "-"])(
    "D1: the printable key %j starts a pending edit: a lost Save after it is judged, and halts",
    async (key) => {
      const ws = workspace();
      const { guest } = calcGuest({ ...EDITOR, writes: () => false });
      const replies = [reply.click(), reply.key(key), reply.key("ctrl+s"), reply.done];
      const r = await live(ws, canned(replies), guest);
      halted(r);
      expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, false]);
    },
  );

  // N2 (W18): only typing starts an edit. With no edit, a Save's bytes may or may not change,
  // so an unedited Save after any other key, taken or not, must stay unjudged. Backspace and
  // Delete are the one exception (#1440 round 2, below): a Save after either is judged.
  it.each(["left", "f2", "home", "end", "ctrl+z", "ctrl+a", "meta+z", "shift+left", "enter"])(
    "D1: %j starts no pending edit: the Save after it (no edit typed) is not judged",
    async (key) => {
      const ws = workspace();
      const { guest, settles } = calcGuest({ ...EDITOR, writes: () => false });
      const replies = [reply.click(), reply.key(key), reply.key("ctrl+s"), reply.done];
      const r = await live(ws, canned(replies), guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
      expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null]);
      expect(settles).toEqual([]);
    },
  );

  it("D1: a printable key's edit is ended by Enter like typing's: the Save after it is not judged", async () => {
    const ws = workspace();
    // The key never reached Calc, so only the host's pending edit decides whether it is judged.
    const { guest } = calcGuest({ ...EDITOR, writes: () => false });
    const replies = [reply.click(), reply.key("4"), reply.key("enter"), reply.key("ctrl+s")];
    const r = await live(ws, canned([...replies, reply.done]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, null]);
  });

  it("D1: a printable key that Cua answered delivered-stalled still starts a pending edit", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...KEYS,
      writes: () => false,
      outcome: (a) => (a.tool === "press_key" && !isSave(a) ? "delivered-stalled" : "delivered"),
    });
    const r = await live(ws, canned(KEYED), guest);
    halted(r);
    expect(firstStep(r.trace).at(3)).toMatchObject({ outcome: "delivered", saveTaken: false });
  });

  // The related path: under r7's fault, a non-Save chord loses its modifier and types its
  // letter into the cell (Ctrl+Z arrives as `z`). With an edit already pending, it ends nothing,
  // and the lost Save after it is judged.
  it.each([
    ["type_text", [reply.click(), reply.type("4242"), reply.key("ctrl+z"), reply.key("ctrl+s")]],
    ["a printable key", [reply.click(), reply.key("4"), reply.key("ctrl+z"), reply.key("ctrl+s")]],
  ])(
    "D1: an edit by %s, a Ctrl+Z whose modifier was dropped, then a lost Save: judged, and halts",
    async (_, replies) => {
      const ws = workspace();
      const { guest } = calcGuest({ ...KEYS, dropMods: true, writes: () => false });
      const r = await live(ws, canned([...replies, reply.done]), guest);
      halted(r);
      expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, false]);
    },
  );

  // The residual the host cannot see: the dropped-modifier chord as the step's only edit. Cua
  // answers `delivered` for both, the flag reads false (text in the cell editor never sets it)
  // and the copy is the seed, so the two logs are equal; judging the first would judge the
  // second, which is an unedited Save (W18's failure). Both stay unjudged: see plan-run.md.
  it("D1 residual: Ctrl+Z dropped to `z` then a lost Save, and a faithful Ctrl+Z then a Save, log the same", async () => {
    const replies = [reply.click(), reply.key("ctrl+z"), reply.key("ctrl+s"), reply.done];
    const dropped = calcGuest({ ...KEYS, dropMods: true, writes: () => false });
    const rDropped = await live(workspace(), canned(replies), dropped.guest);
    const faithful = calcGuest({ ...KEYS, writes: () => false });
    const rFaithful = await live(workspace(), canned(replies), faithful.guest);
    expect(rDropped.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(rFaithful.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(firstStep(rDropped.trace)).toEqual(firstStep(rFaithful.trace));
    expect(firstStep(rDropped.trace).map((a) => a.saveTaken)).toEqual([null, null, null]);
  });

  // -------------------------------------------------------------------------
  // #1440 round 2 (B1, the coordinator's fail-closed rule): a Save that follows any delivered
  // Backspace or Delete is judged. In Calc's cell editor opened without typing (F2, a double
  // click) either key edits the text with the flag false, so a lost Save there must halt.
  // -------------------------------------------------------------------------

  /** The text of each turn's request the model was sent, in order. */
  const turnTexts = (model: Canned) =>
    model.bodies
      .filter((_b, i) => !String(model.urls[i]).endsWith("/count_tokens"))
      .map((b) => JSON.parse(b).messages[0].content[1].text as string);
  const saveTakenSent = (model: Canned) =>
    turnTexts(model).map((t) => t.split("\n").includes("SAVE_TAKEN"));
  const ERASES = [
    "f2 backspace",
    "f2 backspace backspace backspace",
    "f2 home delete",
    "f2 Backspace",
    "f2 shift+delete",
  ].map((label) => ({ label, keys: label.split(" ") }));
  const erased = (keys: readonly string[]) => [
    reply.click(),
    ...keys.map((k) => reply.key(k)),
    reply.key("ctrl+s"),
    reply.done,
  ];

  it.each(ERASES)(
    "#1440 B1: $label, then a lost Save is judged, and halts guest-save-not-taken",
    async ({ keys }) => {
      const { guest, settles } = calcGuest({ ...EDITOR, erasesEdit: true, writes: () => false });
      const r = await live(workspace(), canned(erased(keys)), guest);
      halted(r);
      const log = firstStep(r.trace);
      expect(log.map((a) => a.saveTaken)).toEqual([...Array(keys.length + 1).fill(null), false]);
      expect(log.at(-1)).toMatchObject({ copy: "seed", documentModified: false });
      expect(settles).toEqual(Array(C1_SAVE_SETTLE_POLLS).fill(C1_SAVE_SETTLE_MS));
    },
  );

  it.each(ERASES)(
    "#1440 B1 control: $label, then a taken Save gets saveTaken true, and SAVE_TAKEN next turn",
    async ({ keys }) => {
      const { guest } = calcGuest({ ...EDITOR, erasesEdit: true, writes: () => true });
      const model = canned([...erased(keys), ...erased(keys)]);
      const r = await live(workspace(), model, guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const log = firstStep(r.trace);
      expect(log.map((a) => a.saveTaken)).toEqual([...Array(keys.length + 1).fill(null), true]);
      expect(log.at(-1)).toMatchObject({ copy: "changed", documentModified: false });
      // Turns: the click, each key, the Save; the turn after the Save is the first told.
      const told = saveTakenSent(model);
      expect(told.slice(0, keys.length + 3)).toEqual([...Array(keys.length + 2).fill(false), true]);
    },
  );

  // The accepted cost (plan-run.md): Backspace or Delete on a selected cell starts no edit, and
  // the host cannot tell. The Save after it is judged; a Save that changed nothing halts. A false
  // halt, never a wrong outcome.
  it.each(["backspace", "delete"])(
    "#1440 B1: %j on a selected cell, then a Save that writes nothing, is judged and halts (the accepted cost)",
    async (key) => {
      const { guest } = calcGuest({ ...EDITOR, writes: () => false });
      const r = await live(workspace(), canned(erased([key])), guest);
      halted(r);
      expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, false]);
    },
  );

  // Only a taken Save ends it: no committing key does. The fake's flag never moves here, so only
  // the host's pending erase decides whether the Save is judged.
  it.each(["enter", "escape", "tab", "left enter", "shift+enter"])(
    "#1440 B1: Backspace, then %s, then a lost Save is still judged, and halts",
    async (keys) => {
      const after = keys.split(" ");
      const { guest } = calcGuest({ ...EDITOR, writes: () => false });
      const r = await live(workspace(), canned(erased(["f2", "backspace", ...after])), guest);
      halted(r);
      expect(firstStep(r.trace).at(-1)).toMatchObject({ saveTaken: false });
    },
  );

  it("#1440 B1: a Backspace that Cua answered delivered-stalled still sets the erase: a lost Save halts", async () => {
    const { guest } = calcGuest({
      ...EDITOR,
      writes: () => false,
      outcome: (a) => (a.tool === "press_key" && !isSave(a) ? "delivered-stalled" : "delivered"),
    });
    const r = await live(workspace(), canned(erased(["f2", "backspace"])), guest);
    halted(r);
    expect(firstStep(r.trace).at(2)).toMatchObject({ outcome: "delivered-stalled" });
  });

  // N1: typing then Backspace keeps the edit pending, end to end (Backspace commits nothing).
  it("#1440 N1: type, Backspace, then a lost Save is judged, and halts", async () => {
    const { guest } = calcGuest({ ...EDITOR, erasesEdit: true, writes: () => false });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.key("backspace"),
      reply.key("ctrl+s"),
    ];
    const r = await live(workspace(), canned([...replies, reply.done]), guest);
    halted(r);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, false]);
  });

  it("#1440 B1: a Save judged not taken under a dialog leaves the erase pending: the next Save is judged", async () => {
    const { guest } = calcGuest({
      ...EDITOR,
      erasesEdit: true,
      writes: (n) => n === 2,
      windows: (saves) => (saves < 2 ? { ...WINDOWS, otherCalcWindows: 1 } : WINDOWS),
    });
    const replies = [
      reply.click(),
      reply.key("f2"),
      reply.key("backspace"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(workspace(), canned([...replies, ...replies]), guest);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, false, true]);
  });

  // "An unedited Save stays unjudged": a taken Save ends the erase, so a Save after it with no
  // key since is not judged.
  it("#1440 B1: after a taken Save, a second Save with no key since stays unjudged", async () => {
    const { guest, settles } = calcGuest({ ...EDITOR, erasesEdit: true, writes: (n) => n === 1 });
    const replies = [
      reply.click(),
      reply.key("f2"),
      reply.key("backspace"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(workspace(), canned(replies), guest);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, true, null]);
    expect(settles).toEqual([]);
  });

  // C1 r18 (#1224 issuecomment-7865288548, ALL_VERIFIED): its two steps' exact action
  // sequences still pass unchanged, each Save judged taken and SAVE_TAKEN sent after it.
  it("#1440: C1 r18's exact action sequences still give ALL_VERIFIED", async () => {
    const { guest } = calcGuest({ ...EDITOR, writes: () => true });
    const stepOne = [
      reply.click(),
      reply.type("4242"),
      reply.key("enter"),
      reply.click(),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const stepTwo = [
      reply.click(),
      reply.type("4242"),
      reply.click(),
      reply.type("4242"),
      reply.click(),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const model = canned([...stepOne, ...stepTwo]);
    const r = await live(workspace(), model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const steps = (r.trace as unknown as { agent: { guest: { actions: Entry[] }[] } }).agent.guest;
    expect(steps.map((s) => s.actions.map((a) => a.saveTaken))).toEqual([
      [null, null, null, null, true],
      [null, null, null, null, null, true],
    ]);
    expect(saveTakenSent(model)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  // D2 (W06): typing that Cua answered delivered-stalled still leaves an edit pending.
  it("D2 (W06): typing answered delivered-stalled, then a Save that never reaches Calc, halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({
      ...EDITOR,
      writes: () => false,
      outcome: (a) => (isType(a) ? "delivered-stalled" : "delivered"),
    });
    const r = await live(ws, canned(ONE_SAVE("ctrl+s")), guest);
    halted(r);
    const log = firstStep(r.trace);
    expect(log.at(1)?.outcome).toBe("delivered-stalled");
    expect(log.map((a) => a.saveTaken)).toEqual([null, null, false]);
  });

  // D2 (W12): a click does not end the pending edit (a toolbar, a scrollbar or a formula's cell
  // reference does not commit).
  it("D2 (W12): click, type, a click, then a Save that never reaches Calc: judged, and halts", async () => {
    const ws = workspace();
    const { guest } = calcGuest({ ...EDITOR, writes: () => false });
    const replies = [
      reply.click(),
      reply.type("4242"),
      reply.click(),
      reply.key("ctrl+s"),
      reply.done,
    ];
    const r = await live(ws, canned(replies), guest);
    halted(r);
    expect(firstStep(r.trace).map((a) => a.saveTaken)).toEqual([null, null, null, false]);
  });

  // The triage gate's path table: the edit's source × the edit's Cua outcome × a click between
  // the edit and the Save × whether the Save reaches Calc and writes. Under r7's fault (every
  // non-Save chord arrives as its bare key). Only an edit the host saw typed is judged.
  const SOURCES: Record<string, { readonly edit: string[]; readonly judged: boolean }> = {
    type_text: { edit: [reply.type("4242")], judged: true },
    "printable press_key": { edit: [reply.key("4"), reply.key("2")], judged: true },
    "dropped-modifier chord": { edit: [reply.key("ctrl+z")], judged: false },
    none: { edit: [], judged: false },
  };
  const PATHS = Object.keys(SOURCES).flatMap((source) =>
    (["delivered", "delivered-stalled"] as const).flatMap((typed) =>
      [false, true].flatMap((click) =>
        [false, true].map((writes) => ({ source, typed, click, writes })),
      ),
    ),
  );
  it.each(PATHS)(
    "path: edit $source, answered $typed, click between $click, Save writes $writes",
    async ({ source, typed, click, writes }) => {
      const { edit, judged } = SOURCES[source] as (typeof SOURCES)[string];
      const { guest } = calcGuest({
        ...KEYS,
        dropMods: true,
        writes: () => writes,
        outcome: (a) => (a.tool !== "click" && !isSave(a) ? typed : "delivered"),
      });
      const replies = [
        reply.click(),
        ...edit,
        ...(click ? [reply.click()] : []),
        reply.key("ctrl+s"),
        reply.done,
      ];
      const r = await live(workspace(), canned(replies), guest);
      const save = firstStep(r.trace).at(-1);
      if (!judged) {
        expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
        expect(save?.saveTaken).toBeNull();
      } else if (writes) {
        expect(r.code).not.toBe(PLAN_RUN_EXIT.HARNESS_HALT);
        expect(save).toMatchObject({ saveTaken: true, copy: "changed" });
      } else {
        halted(r);
        expect(save).toMatchObject({ saveTaken: false, copy: "seed", documentModified: false });
      }
    },
  );

  it.each([
    ["4", true],
    ["a", true],
    ["A", true],
    ["shift+a", true],
    ["space", true],
    ["SPACE", true],
    ["?", true],
    ["ctrl+a", false],
    ["control+z", false],
    ["meta+a", false],
    ["alt+a", false],
    ["ctrl+space", false],
    ["enter", false],
    ["left", false],
    ["f2", false],
    ["backspace", false],
    ["", false],
  ] as const)("typesIntoCell(%j) is %s", (key, types) => {
    expect(typesIntoCell(key)).toBe(types);
  });

  it.each([
    ["enter", true],
    ["return", true],
    ["tab", true],
    ["escape", true],
    ["esc", true],
    ["shift+enter", true],
    ["Shift+Tab", true],
    ["shift+escape", true],
    ["ctrl+enter", false],
    ["control+enter", false],
    ["alt+enter", false],
    ["meta+enter", false],
    ["ctrl+shift+enter", false],
    ["s", false],
    ["backspace", false],
    ["ctrl+s", false],
    ["", false],
    ["enter+", true],
    ["notakey+enter", false],
  ] as const)("commitsEdit(%j) is %s", (key, commits) => {
    expect(commitsEdit(key)).toBe(commits);
  });

  it.each([
    ["backspace", true],
    ["Backspace", true],
    ["BACKSPACE", true],
    ["delete", true],
    ["Delete", true],
    ["shift+delete", true],
    ["ctrl+delete", true],
    ["ctrl+backspace", true],
    ["f2", false],
    ["home", false],
    ["enter", false],
    ["escape", false],
    ["-", false],
    ["4", false],
    ["ctrl+s", false],
    ["del", false],
    ["bksp", false],
    ["", false],
  ] as const)("erasesInCell(%j) is %s", (key, erases) => {
    expect(erasesInCell(key)).toBe(erases);
  });
});

// ---------------------------------------------------------------------------
// planRunMain with no seam at all (the shell passes the real guest since 5b-2:
// test/planner/c1-guest.test.ts)
// ---------------------------------------------------------------------------

describe("--live with no desktop and no guest connection handed in", () => {
  it("with every live flag and a valid policy config: USAGE (3) with the no-seam message, nothing read or run", async () => {
    const ws = workspace();
    const r = await run(ws, liveArgs(ws), undefined);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain(LIVE_DESKTOP_UNAVAILABLE);
    expect(LIVE_DESKTOP_UNAVAILABLE).not.toContain("5b-2");
    expect(r.trace).toBeNull();
    expect(r.seen.registered).toEqual([]);
    expect(readKey).not.toHaveBeenCalled();
  });

  it("a seam with both a test desktop and a guest is a programming error, not a run", async () => {
    const ws = workspace();
    const guest = fakeGuest();
    await expect(
      run(ws, liveArgs(ws), {
        guest: guest.connect,
        desktop: () => {
          throw new Error("unused");
        },
        client: canned([]).client,
      }),
    ).rejects.toThrow();
    expect(guest.targets).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #1359 (run c1-live-001-r10): the key trace over the channel seam, and its modifier verdict
// ---------------------------------------------------------------------------

describe("#1359: the modifier verdict on a key the guest traced", () => {
  const ev = (key: C1KeyEvent["key"], down: boolean, injected = true): C1KeyEvent => ({
    key,
    down,
    injected,
  });
  const CTRL_S = [ev("ctrl", true), ev("key", true), ev("key", false), ev("ctrl", false)];

  const BARE = [ev("key", true), ev("key", false)];
  const RELEASED = [ev("ctrl", true), ev("ctrl", false), ev("key", true)];
  const CTRL_SHIFT = [ev("ctrl", true), ev("shift", true), ev("key", true)];
  const OTHER = [ev("other", true), ev("other", false)];

  it.each([
    ["ctrl+s whole", "ctrl+s", CTRL_S, [], "held"],
    ["ctrl+s as a bare s (r7's drop-mods)", "ctrl+s", BARE, [], "dropped"],
    ["Ctrl released before the key", "ctrl+s", RELEASED, [], "dropped"],
    ["Ctrl down only after the key", "ctrl+s", [ev("key", true), ev("ctrl", true)], [], "dropped"],
    ["a stuck Ctrl, no Ctrl event", "ctrl+s", BARE, ["ctrl"], "held"],
    ["a stuck Alt beside Ctrl", "ctrl+s", CTRL_S, ["alt"], "extra"],
    ["Shift pressed in the chord too", "ctrl+s", CTRL_SHIFT, [], "extra"],
    ["ctrl+shift+s whole", "ctrl+shift+s", CTRL_SHIFT, [], "held"],
    ["ctrl+shift+s missing Shift", "ctrl+shift+s", CTRL_S, [], "dropped"],
    ["the Windows key for Meta", "meta+s", [ev("win", true), ev("key", true)], [], "held"],
    ["Control spelled out", "Control+S", CTRL_SHIFT, [], "held"],
    ["other keys only (posted, or another key)", "ctrl+s", OTHER, [], "hook-saw-none"],
    ["no events at all", "ctrl+s", [], [], "hook-saw-none"],
    ["the key's key-up only", "ctrl+s", [ev("ctrl", true), ev("key", false)], [], "hook-saw-none"],
    ["no trace", "ctrl+s", null, null, "unreadable"],
    ["a plain key", "enter", [ev("key", true), ev("key", false)], [], "none-needed"],
    ["a plain key with no trace", "enter", null, null, "none-needed"],
    ["a key the guest's parse refuses", "ctrl+", CTRL_S, [], "unreadable"],
    // #1361 round 1 (non-blocking notes 1 and 2).
    ["a plain key with Ctrl stuck (Calc sees Ctrl+S)", "s", BARE, ["ctrl"], "extra"],
    ["a plain key with Ctrl pressed before it", "s", [ev("ctrl", true), ...BARE], [], "extra"],
    ["a plain key with Ctrl released before it", "enter", [...RELEASED], [], "none-needed"],
    ["a plain key posted (no events)", "enter", [], [], "none-needed"],
    ["a plain key, no modifier reading", "s", BARE, null, "none-needed"],
    [
      "a chord with no modifier reading (not a guessed dropped)",
      "ctrl+s",
      BARE,
      null,
      "unreadable",
    ],
    ["a chord with no modifier reading, Ctrl seen", "ctrl+s", CTRL_S, null, "unreadable"],
  ] as const)("%s: %s", (_label, key, events, mods, expected) => {
    expect(chordModifier(key, events, mods)).toBe(expected);
  });

  it("only the first key-down is judged: a later correct repeat does not make a dropped chord held", () => {
    expect(chordModifier("ctrl+s", [...BARE, ...CTRL_S], [])).toBe("dropped");
  });

  it("the verdict ignores the injected flag (a physical key counts the same)", () => {
    const physical = [ev("ctrl", true, false), ev("key", true, false)];
    expect(chordModifier("ctrl+s", physical, [])).toBe("held");
  });
});

describe("#1359: the key trace over the channel seam (closed codes, an observation)", () => {
  type Entry = Record<string, unknown>;
  const firstStep = (trace: { agent: { guest: { actions: Entry[] }[] } }) =>
    trace.agent.guest[0]?.actions ?? [];
  const SHOT = "C:\\myco\\plan-shots\\run-1\\edit-qty-k1.png";
  const TRACE = {
    events: [
      { key: "ctrl", down: true, injected: true },
      { key: "key", down: true, injected: true },
      { key: "key", down: false, injected: true },
      { key: "ctrl", down: false, injected: true },
    ],
    overflow: 0,
    modsBefore: [],
    modsAfter: [],
    caretBefore: true,
    caretAfter: false,
    cellBefore: { kind: "empty", length: 0 },
    cellAfter: { kind: "text", length: 4 },
    cellSame: false,
    screenshot: SHOT,
  };
  const DROPPED = { ...TRACE, events: [TRACE.events[1], TRACE.events[2]] };
  /** #1410: the active cell unchanged by the key (no Ctrl+Z effect to read). */
  const NO_EFFECT = { cellAfter: TRACE.cellBefore, cellSame: true, cellMoved: false };

  /**
   * The unit fake, with a channel that answers `keyTrace` on every key. With `flag`, Calc's
   * modified flag reads false throughout, so a Save after typing is judged by the copy.
   */
  function withTrace(
    keyTrace: unknown,
    flag = false,
    more: {
      /** #1361 r1: the Save writes nothing (the copy stays the seed). */
      readonly saveLost?: boolean;
      /** #1361 r1: Cua's window list around each key (a Calc dialog listed, or not). */
      readonly windows?: () => unknown;
    } = {},
  ): FakeGuest {
    const base = fakeGuest(more.saveLost ? { saved: (target) => defaultSaved(target, false) } : {});
    const windows = more.windows;
    return {
      ...base,
      connect: async (target) => {
        const conn = await base.connect(target);
        return {
          ...conn,
          ...(flag ? { documentModified: async () => false } : {}),
          settle: async () => {},
          channel: {
            screenshot: () => conn.channel.screenshot(),
            async execute(action) {
              const done = await conn.channel.execute(action);
              if (action.tool !== "press_key") return { ...done, keyTrace };
              return { ...done, deliveryMode: "foreground", escalated: true, keyTrace };
            },
            ...(windows === undefined ? {} : { windows: async () => windows() }),
          },
        } as C1GuestConnection;
      },
    };
  }

  it("a held chord is logged with its verdict and the pending edit, on the key only; the Save goes on", async () => {
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withTrace(TRACE));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace).map((a) => a.keyTrace)).toEqual([
      null,
      null,
      // #1344 rule 3: a channel record without the new readings logs them null.
      {
        ...TRACE,
        modifiedBefore: null,
        modifiedAfter: null,
        cellMoved: null,
        focusBefore: null,
        focusAfter: null,
        modifier: "held",
        arrival: "hook-saw-key",
        // #1410: a Save has no effect rule here (the save check judges it).
        effectSeen: null,
        editPending: true,
      },
    ]);
  });

  it("a dropped modifier on a Save that took is not a fault (the Save is the proof)", async () => {
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withTrace(DROPPED, true));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace)[2]).toMatchObject({
      saveTaken: true,
      keyTrace: { modifier: "dropped" },
    });
  });

  it("a dropped modifier on a Save the check could not judge (no flag) halts on the trace", async () => {
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withTrace(DROPPED));
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    expect(firstStep(r.trace)[2]).toMatchObject({
      saveTaken: null,
      keyTrace: { modifier: "dropped" },
    });
  });

  it("`extra` halts the same way; `hook-saw-none` and `unreadable` on a chord halt guest-chord-unverified (#1361 r1 B1)", async () => {
    const extra = await live(
      workspace(),
      canned([reply.click(), reply.key("ctrl+z"), reply.done]),
      withTrace({ ...TRACE, modsBefore: ["alt"] }),
    );
    expect(extra.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    for (const events of [[], null]) {
      // #1410: TRACE's cell change is an undo's effect, which now confirms Ctrl+Z; with the
      // cell unchanged nothing confirms it, and it halts as before.
      const r = await live(
        workspace(),
        canned([reply.click(), reply.key("ctrl+z"), reply.done]),
        withTrace({ ...TRACE, ...NO_EFFECT, events, overflow: events === null ? null : 0 }),
      );
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal?.code).toBe("guest-chord-unverified");
      expect(firstStep(r.trace)[1]).toMatchObject({
        keyTrace: { modifier: events === null ? "unreadable" : "hook-saw-none" },
      });
    }
  });

  // #1361 round 1 (B1, B2): every verdict on a foreground key, by kind of key and Save result.
  const POSTED = { ...TRACE, events: [] };
  const NO_TRACE = { ...TRACE, events: null, overflow: null };
  const DIALOG = () => ({
    targetListed: true,
    otherCalcWindows: 1,
    otherWindows: 0,
    firstListed: "target",
    foreground: "calc",
  });
  const NO_DIALOG = () => ({ ...DIALOG(), otherCalcWindows: 0, foreground: "target" });
  const ctrlZ = () => canned([reply.click(), reply.key("ctrl+z"), reply.done]);
  const HALT = PLAN_RUN_EXIT.HARNESS_HALT;
  const REFUTED = PLAN_RUN_EXIT.STEP_REFUTED;

  it.each([
    ["held", TRACE, REFUTED, null],
    ["dropped", DROPPED, HALT, "guest-chord-modifiers-wrong"],
    ["extra", { ...TRACE, modsBefore: ["alt"] }, HALT, "guest-chord-modifiers-wrong"],
    // #1410: with no effect read, as before; the rows with the effect read are below.
    ["hook-saw-none", { ...POSTED, ...NO_EFFECT }, HALT, "guest-chord-unverified"],
    ["unreadable", { ...NO_TRACE, ...NO_EFFECT }, HALT, "guest-chord-unverified"],
  ] as const)(
    "a foreground non-Save chord (Ctrl+Z), `%s`: the exit and refusal in the row",
    async (modifier, trace, exit, code) => {
      const r = await live(workspace(), ctrlZ(), withTrace(trace));
      expect(r.code).toBe(exit);
      expect(r.trace.refusal?.code ?? null).toBe(code);
      expect(firstStep(r.trace)[1]).toMatchObject({ saveTaken: null, keyTrace: { modifier } });
    },
  );

  it.each([
    ["hook-saw-none", POSTED, REFUTED, null, true],
    // #1436 round 1 F1: with no reading of the modifiers held, the effect may be another
    // chord's (an unread Shift makes Ctrl+Z a redo): never lifted, and not counted as seen.
    ["unreadable", NO_TRACE, HALT, "guest-chord-unverified", false],
    // The effect never overrides what the hook saw go wrong; with an extra modifier read held,
    // the effect is not this chord's either. #1436 round 3: a hook that recorded any event was
    // not blind, so `dropped` does not count its effect either (round 2 logged true, its N2).
    ["dropped", DROPPED, HALT, "guest-chord-modifiers-wrong", false],
    ["extra", { ...TRACE, modsBefore: ["alt"] }, HALT, "guest-chord-modifiers-wrong", false],
  ] as const)(
    "#1410: a foreground Ctrl+Z, `%s`, whose cell content changed (TRACE's cells): only a blind hook with its modifiers read is lifted by the effect",
    async (modifier, trace, exit, code, effectSeen) => {
      const r = await live(workspace(), ctrlZ(), withTrace(trace));
      expect(r.code).toBe(exit);
      expect(r.trace.refusal?.code ?? null).toBe(code);
      expect(firstStep(r.trace)[1]).toMatchObject({
        saveTaken: null,
        keyTrace: { modifier, effectSeen },
      });
    },
  );

  it.each([
    ["held", TRACE, REFUTED, null],
    ["dropped", DROPPED, HALT, "guest-chord-modifiers-wrong"],
    ["hook-saw-none", POSTED, HALT, "guest-chord-unverified"],
    ["unreadable", NO_TRACE, HALT, "guest-chord-unverified"],
  ] as const)(
    "a foreground Save with a Calc dialog listed before it that did not take, `%s` (held: logged not taken, the step goes on; the rest halt)",
    async (modifier, trace, exit, code) => {
      const r = await live(
        workspace(),
        canned(EDIT),
        withTrace(trace, true, { saveLost: true, windows: DIALOG }),
      );
      expect(r.code).toBe(exit);
      expect(r.trace.refusal?.code ?? null).toBe(code);
      expect(firstStep(r.trace)[2]).toMatchObject({ saveTaken: false, keyTrace: { modifier } });
    },
  );

  it.each([
    ["held", TRACE, "guest-save-not-taken"],
    ["dropped", DROPPED, "guest-chord-modifiers-wrong"],
    ["hook-saw-none", POSTED, "guest-save-not-taken"],
    ["unreadable", NO_TRACE, "guest-save-not-taken"],
  ] as const)(
    "a foreground Save with no dialog listed that did not take, `%s`: HARNESS_HALT with the row's code",
    async (modifier, trace, code) => {
      const r = await live(
        workspace(),
        canned(EDIT),
        withTrace(trace, true, { saveLost: true, windows: NO_DIALOG }),
      );
      expect(r.code).toBe(HALT);
      expect(r.trace.refusal?.code).toBe(code);
      expect(firstStep(r.trace)[2]).toMatchObject({ saveTaken: false, keyTrace: { modifier } });
    },
  );

  it.each([
    ["held", TRACE],
    ["dropped", DROPPED],
    ["hook-saw-none", POSTED],
    ["unreadable", NO_TRACE],
  ] as const)(
    "a foreground Save that took (`%s`) is verified: never a halt, whatever the trace",
    async (modifier, trace) => {
      const r = await live(workspace(), canned([...EDIT, ...EDIT]), withTrace(trace, true));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(firstStep(r.trace)[2]).toMatchObject({ saveTaken: true, keyTrace: { modifier } });
    },
  );

  it.each([
    ["held", TRACE, REFUTED, null],
    ["dropped", DROPPED, HALT, "guest-chord-modifiers-wrong"],
    ["hook-saw-none", POSTED, HALT, "guest-chord-unverified"],
    ["unreadable", NO_TRACE, HALT, "guest-chord-unverified"],
  ] as const)(
    "an unjudged foreground Save (no flag reading: `saveTaken: null`), `%s`: the exit and refusal in the row",
    async (modifier, trace, exit, code) => {
      const r = await live(workspace(), canned(EDIT), withTrace(trace, false, { saveLost: true }));
      expect(r.code).toBe(exit);
      expect(r.trace.refusal?.code ?? null).toBe(code);
      expect(firstStep(r.trace)[2]).toMatchObject({ saveTaken: null, keyTrace: { modifier } });
    },
  );

  it.each([
    ["committed (Enter before the Save)", [reply.click(), reply.type("4242"), reply.key("enter")]],
    ["editing (typed, no commit)", [reply.click(), reply.type("4242")]],
  ] as const)(
    "the cell only decides whether the Save is judged: %s, an unverified Save that did not take halts",
    async (_cell, before) => {
      const r = await live(
        workspace(),
        canned([...before, reply.key("ctrl+s"), reply.done]),
        withTrace(POSTED, true, { saveLost: true, windows: NO_DIALOG }),
      );
      const save = firstStep(r.trace).at(before.length);
      expect(r.code).toBe(HALT);
      // Editing: judged (the edit is pending) and seen not to take; committed: not judged.
      if (before.length === 2) {
        expect(save).toMatchObject({ saveTaken: false, keyTrace: { editPending: true } });
        expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
      } else {
        expect(save).toMatchObject({ saveTaken: null, keyTrace: { editPending: false } });
        expect(r.trace.refusal?.code).toBe("guest-chord-unverified");
      }
    },
  );

  // #1440 round 2: a pending Backspace or Delete is reported as the edit pending at the Save,
  // and the Save is judged (seen not to take). Enter after it does not end it.
  it.each([
    ["F2, Backspace", [reply.click(), reply.key("f2"), reply.key("backspace")]],
    [
      "F2, Delete, Enter",
      [reply.click(), reply.key("f2"), reply.key("delete"), reply.key("enter")],
    ],
  ] as const)(
    "%s: the Save's key trace reports the edit pending, and a Save that did not take halts guest-save-not-taken",
    async (_keys, before) => {
      const r = await live(
        workspace(),
        canned([...before, reply.key("ctrl+s"), reply.done]),
        withTrace(POSTED, true, { saveLost: true, windows: NO_DIALOG }),
      );
      expect(r.code).toBe(HALT);
      expect(r.trace.refusal?.code).toBe("guest-save-not-taken");
      expect(firstStep(r.trace).at(before.length)).toMatchObject({
        saveTaken: false,
        keyTrace: { editPending: true },
      });
    },
  );

  it.each([
    ["enter", "none-needed"],
    ["A", "unreadable"],
  ] as const)(
    "a foreground key that names no modifier (%s) never halts on the trace, unreadable or not",
    async (key, modifier) => {
      const r = await live(
        workspace(),
        canned([reply.click(), reply.key(key), reply.done]),
        withTrace(NO_TRACE),
      );
      expect(r.code).toBe(REFUTED);
      expect(r.trace.refusal).toBeNull();
      expect(firstStep(r.trace)[1]).toMatchObject({ keyTrace: { modifier } });
    },
  );

  // #1361 round 3 (F1, F2): a capital letter's implied Shift is a needed modifier. Seen missing
  // or with another modifier held, the run halts guest-chord-modifiers-wrong; it names no
  // modifier, so an unverified trace (or one off the closed lists) goes on.
  const SHIFTED = {
    ...TRACE,
    events: TRACE.events.map((e) => (e.key === "ctrl" ? { ...e, key: "shift" } : e)),
  };
  it.each([
    ["held", SHIFTED, "held", null],
    ["dropped", DROPPED, "dropped", "guest-chord-modifiers-wrong"],
    ["extra", { ...SHIFTED, modsBefore: ["ctrl"] }, "extra", "guest-chord-modifiers-wrong"],
    ["hook-saw-none", POSTED, "hook-saw-none", null],
    ["unreadable (no events)", NO_TRACE, "unreadable", null],
    ["unreadable (no modifiers before)", { ...SHIFTED, modsBefore: null }, "unreadable", null],
    ["off the closed lists", { ...SHIFTED, modsBefore: ["hyper"] }, null, null],
  ] as const)(
    "a foreground capital letter (`A`, implied Shift), %s: the row's refusal, or it goes on",
    async (_label, trace, modifier, code) => {
      const r = await live(
        workspace(),
        canned([reply.click(), reply.key("A"), reply.done]),
        withTrace(trace),
      );
      expect(firstStep(r.trace)[1]).toMatchObject({
        saveTaken: null,
        keyTrace: modifier === null ? null : { modifier },
      });
      if (code === null) {
        expect(r.code).toBe(REFUTED);
        expect(r.trace.refusal).toBeNull();
      } else {
        expect(r.code).toBe(HALT);
        expect(r.trace.outcome).toBeNull();
        expect(r.trace.refusal?.code).toBe(code);
      }
    },
  );

  it.each([
    ["none-needed (seen)", { ...TRACE, events: DROPPED.events }, "none-needed", null],
    ["none-needed (no events)", POSTED, "none-needed", null],
    ["none-needed (no reading)", NO_TRACE, "none-needed", null],
    [
      "extra",
      { ...TRACE, events: DROPPED.events, modsBefore: ["ctrl"] },
      "extra",
      "guest-chord-modifiers-wrong",
    ],
    ["off the closed lists", { ...TRACE, modsBefore: ["hyper"] }, null, null],
  ] as const)(
    "a foreground plain key (Enter), %s: the row's refusal, or it goes on",
    async (_label, trace, modifier, code) => {
      const r = await live(
        workspace(),
        canned([reply.click(), reply.key("enter"), reply.done]),
        withTrace(trace),
      );
      expect(firstStep(r.trace)[1]).toMatchObject({
        saveTaken: null,
        keyTrace: modifier === null ? null : { modifier },
      });
      expect(r.code).toBe(code === null ? REFUTED : HALT);
      expect(r.trace.refusal?.code ?? null).toBe(code);
    },
  );

  it("a foreground Ctrl+Z from a channel that answers no trace field at all goes on (no probe was asked for; a live plan run always asks)", async () => {
    const guest = fakeGuest({ delivery: () => ({ deliveryMode: "foreground", escalated: true }) });
    const r = await live(workspace(), ctrlZ(), guest);
    expect(r.code).toBe(REFUTED);
    expect(r.trace.refusal).toBeNull();
    expect(firstStep(r.trace)[1]).toMatchObject({ deliveryMode: "foreground", keyTrace: null });
  });

  it("a Ctrl+Z delivered in the background (no trace record) is the agent's action as before", async () => {
    const r = await live(workspace(), ctrlZ(), fakeGuest());
    expect(r.code).toBe(REFUTED);
    expect(r.trace.refusal).toBeNull();
    expect(firstStep(r.trace)[1]).toMatchObject({ deliveryMode: "background", keyTrace: null });
  });

  it("namesModifier: an explicit modifier only", () => {
    for (const key of ["ctrl+z", "Control+S", "shift+tab", "meta+v", "alt+f4", "ctrl+shift+7"])
      expect(namesModifier(key)).toBe(true);
    for (const key of ["enter", "A", "z", "f2", "+", "ctrl+", "hyper+z", ""])
      expect(namesModifier(key)).toBe(false);
    expect(C1_HARNESS_FAULT_CODES).toContain("guest-chord-unverified");
  });

  it("a dropped modifier on a non-Save key halts guest-chord-modifiers-wrong, the key logged first", async () => {
    const r = await live(
      workspace(),
      canned([reply.click(), reply.key("ctrl+z"), reply.done]),
      withTrace(DROPPED),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    expect(C1_HARNESS_FAULT_CODES).toContain("guest-chord-modifiers-wrong");
    expect(firstStep(r.trace)[1]).toMatchObject({ keyTrace: { modifier: "dropped" } });
  });

  it.each([
    ["an event key off the list", { ...TRACE, events: [{ key: "s", down: true, injected: true }] }],
    ["a mod off the list", { ...TRACE, modsBefore: ["hyper"] }],
    ["a caret not a flag", { ...TRACE, caretBefore: "yes" }],
    ["a cell kind off the list", { ...TRACE, cellAfter: { kind: "Text 4242", length: 4 } }],
    ["a negative cell length", { ...TRACE, cellAfter: { kind: "text", length: -1 } }],
    ["cellSame not a flag", { ...TRACE, cellSame: "4242" }],
    ["a shot path outside the shot root", { ...TRACE, screenshot: "C:\\myco\\plan-runs\\x.png" }],
    ["a shot path climbing out", { ...TRACE, screenshot: "C:\\myco\\plan-shots\\..\\x.png" }],
    ["a shot path with a space", { ...TRACE, screenshot: "C:\\myco\\plan-shots\\a b.png" }],
    ["events without overflow", { ...TRACE, overflow: null }],
    ["not an object", "4242"],
  ])(
    "a trace off the closed lists (%s) is logged null, never as a verdict, and the chord halts guest-chord-unverified (#1361 r1)",
    async (_label, trace) => {
      const r = await live(
        workspace(),
        canned([reply.click(), reply.key("ctrl+z"), reply.done]),
        withTrace(trace),
      );
      expect(r.trace.refusal?.code).not.toBe("guest-chord-modifiers-wrong");
      expect(r.trace.refusal?.code).toBe("guest-chord-unverified");
      expect(firstStep(r.trace)[1]).toMatchObject({ keyTrace: null });
      expect(JSON.stringify(r.trace)).not.toContain("4242");
      expect(JSON.stringify(r.trace)).not.toContain("plan-runs\\\\x.png");
    },
  );

  it("extra keys on the trace, its events or its cells never reach the log", async () => {
    const leaky = {
      ...TRACE,
      title: "secret title",
      text: "4242",
      events: TRACE.events.map((e) => ({ ...e, char: "s", vk: 83 })),
      cellBefore: { kind: "empty", length: 0, digest: "f".repeat(64), text: "4242" },
    };
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), withTrace(leaky));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(firstStep(r.trace)[2]?.keyTrace).toEqual({
      ...TRACE,
      modifiedBefore: null,
      modifiedAfter: null,
      cellMoved: null,
      focusBefore: null,
      focusAfter: null,
      modifier: "held",
      arrival: "hook-saw-key",
      effectSeen: null,
      editPending: true,
    });
    const text = JSON.stringify(r.trace);
    for (const leak of ["secret", "4242", "char", "vk", "f".repeat(64)])
      expect(text).not.toContain(leak);
  });
});

/** A fake guest whose channel answers each action with `extra` (raw), over `fakeGuest`. */
function answering(
  extra: (action: Action) => Record<string, unknown>,
  options: GuestOptions = {},
): FakeGuest {
  const base = fakeGuest(options);
  return {
    ...base,
    connect: async (target) => {
      const conn = await base.connect(target);
      return {
        ...conn,
        channel: {
          screenshot: () => conn.channel.screenshot(),
          async execute(action) {
            return { ...(await conn.channel.execute(action)), ...extra(action) };
          },
        },
      } as C1GuestConnection;
    },
  };
}

describe("#1344: a key Cua's press_key cannot express halts guest-key-unmapped, unsent", () => {
  // Each one the policy allows (F13 is not: the policy denies it first, AGENT_FAILED).
  // #1418: Backspace and `-` bare are mapped now (pinned below); with a modifier they are not.
  it.each(["insert", "shift+backspace", "ctrl+backspace", "shift+-", "_"])(
    "%s: HARNESS_HALT guest-key-unmapped, the channel never called for it, nothing lands",
    async (key) => {
      const ws = workspace();
      const guest = fakeGuest();
      const r = await live(ws, canned([reply.click(), reply.key(key), reply.done]), guest);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal?.code).toBe("guest-key-unmapped");
      expect(guest.actions.map((a) => a.action.tool)).toEqual(["click"]);
      expect(onDisk(ws, QTY_FILE)).toEqual(QTY_PRISTINE);
    },
  );

  it("the channel's own refusal (CuaKeyUnmapped from connectC1) is the same code, not guest-execute", async () => {
    const base = fakeGuest();
    const guest: FakeGuest = {
      ...base,
      connect: async (target) => {
        const conn = await base.connect(target);
        return {
          ...conn,
          channel: {
            screenshot: () => conn.channel.screenshot(),
            async execute(action) {
              if (action.tool === "press_key") throw new CuaKeyUnmapped();
              return conn.channel.execute(action);
            },
          },
        } as C1GuestConnection;
      },
    };
    const model = canned([reply.click(), reply.key("enter"), reply.done]);
    const r = await live(workspace(), model, guest);
    expect(r.trace.refusal?.code).toBe("guest-key-unmapped");
  });

  it("the code is in the closed list, and a key Cua can express is not refused", async () => {
    expect(C1_HARNESS_FAULT_CODES).toContain("guest-key-unmapped");
    const r = await live(workspace(), canned([...EDIT, ...EDIT]));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  // #1418 (key probe 4): proven live to arrive as themselves, so a model's press is delivered.
  it.each(["backspace", "Backspace", "-"])(
    "REPRO #1418: a model's %s is delivered to the channel as written, no halt (main: HARNESS_HALT guest-key-unmapped)",
    async (key) => {
      const ws = workspace();
      const guest = fakeGuest();
      const r = await live(
        ws,
        canned([
          ...[reply.click(), reply.key(key), reply.type("4242"), reply.key("ctrl+s"), reply.done],
          ...EDIT,
        ]),
        guest,
      );
      expect(r.trace.refusal?.code).not.toBe("guest-key-unmapped");
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(guest.actions.map((a) => a.action)).toContainEqual({
        tool: "press_key",
        arguments: { x: 480, y: 120, key },
      });
    },
  );
});

describe("#1406: Cua's unlisted code and message reach the guest log, and only the guest log", () => {
  const NOTE = "window_not_interactive: OPERATOR-ONLY-NOTE the target is minimised";
  const UNLISTED = {
    isError: true,
    code: "other",
    effect: null,
    path: null,
    eventKind: null,
    foregroundRestored: null,
    verified: false,
    unlistedCode: "window_not_interactive",
    note: NOTE,
  };
  const ROUTED = {
    isError: true,
    code: "background_unavailable",
    effect: "refused",
    path: null,
    eventKind: "key_combo",
    foregroundRestored: null,
    verified: false,
  };
  type Entry = Record<string, unknown>;
  const firstStep = (trace: { agent: { guest: { actions: Entry[] }[] } }) =>
    trace.agent.guest[0]?.actions ?? [];

  it("REPRO: the guest log keeps the unlisted code and the message beside `other` (main: the attempt was dropped as off the closed list)", async () => {
    const model = canned([...EDIT, ...EDIT]);
    const guest = answering((action) =>
      action.tool === "press_key" ? { attempts: [ROUTED, UNLISTED] } : { attempts: [UNLISTED] },
    );
    const r = await live(workspace(), model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const log = firstStep(r.trace);
    expect(log[0]?.cua).toEqual([UNLISTED]);
    expect(log[2]?.cua).toEqual([ROUTED, UNLISTED]);
    // Agent-facing: the model's requests never carry Cua's message or its code (CLAUDE.md
    // section 6: replies are codes only); the guest log is the operator's.
    expect(model.bodies.some((b) => b.length > 0)).toBe(true);
    for (const body of model.bodies) {
      expect(body).not.toContain("OPERATOR-ONLY-NOTE");
      expect(body).not.toContain("window_not_interactive");
    }
    // In the run trace it lives under the guest log alone.
    const { guest: guestLog, ...rest } = r.trace.agent;
    expect(JSON.stringify(guestLog)).toContain("OPERATOR-ONLY-NOTE");
    expect(JSON.stringify({ ...r.trace, agent: rest })).not.toContain("OPERATOR-ONLY-NOTE");
  });

  it.each([
    ["an unlisted code beside a listed one", { ...ROUTED, unlistedCode: "x" }],
    ["an unlisted code with characters off [a-z0-9_]", { ...UNLISTED, unlistedCode: "Bad-Code" }],
    ["an unlisted code over the cap", { ...UNLISTED, unlistedCode: "a".repeat(49) }],
    ["an empty unlisted code", { ...UNLISTED, unlistedCode: "" }],
    ["a message with a control character", { ...UNLISTED, note: "a\nb" }],
    ["a message over the cap", { ...UNLISTED, note: "m".repeat(161) }],
    ["a message that is not text", { ...UNLISTED, note: 42 }],
  ])(
    "a channel record off the closed lists (%s) is logged as no reading (cua null)",
    async (_l, a) => {
      const r = await live(
        workspace(),
        canned([...EDIT, ...EDIT]),
        answering(() => ({ attempts: [a] })),
      );
      expect(firstStep(r.trace)[0]?.cua).toBeNull();
    },
  );
});

describe("#1344 rule 3: the key's arrival, read beside the blind hook", () => {
  const BASE = {
    events: [] as C1KeyEvent[] | null,
    overflow: 0 as number | null,
    modsBefore: [],
    modsAfter: [],
    caretBefore: false,
    caretAfter: false,
    cellBefore: { kind: "text", length: 4 },
    cellAfter: { kind: "text", length: 4 },
    cellSame: true,
    screenshot: null,
    modifiedBefore: false,
    modifiedAfter: false,
    cellMoved: false,
    focusBefore: 50029,
    focusAfter: 50029,
  };
  const down = { key: "key", down: true, injected: true } as const;

  it.each([
    ["the hook saw the key", { events: [down] }, "hook-saw-key"],
    [
      "probe 3's x: the cell editor opened (focus moved), hook blind",
      { focusAfter: 50004 },
      "effect-seen",
    ],
    [
      "probe 3's enter: the flag set and the cursor moved, hook blind",
      { modifiedAfter: true, cellMoved: true },
      "effect-seen",
    ],
    ["the cell's content changed", { cellSame: false }, "effect-seen"],
    ["the caret appeared", { caretAfter: true }, "effect-seen"],
    ["every reading taken, none changed", {}, "no-effect-seen"],
    ["the hook unread and no change seen", { events: null, overflow: null }, "no-effect-seen"],
    ["a reading missing, none changed", { focusAfter: null }, "unreadable"],
    [
      "an older channel without the readings",
      { modifiedBefore: undefined, cellMoved: undefined },
      "unreadable",
    ],
    [
      "a key-up only is not the key seen",
      { events: [{ ...down, down: false }], cellSame: null },
      "unreadable",
    ],
  ] as const)("%s: %s", (_label, change, expected) => {
    expect(keyArrival({ ...BASE, ...change } as never)).toBe(expected);
  });

  it("the arrival is logged with the trace, and never lifts a halt: a Ctrl+Z the hook did not see still halts guest-chord-unverified", async () => {
    const trace = { ...BASE, modifiedAfter: true };
    const guest = answering((action) =>
      action.tool === "press_key"
        ? { deliveryMode: "foreground", escalated: true, keyTrace: trace }
        : {},
    );
    const model = canned([reply.click(), reply.key("ctrl+z"), reply.done]);
    const r = await live(workspace(), model, guest);
    expect(r.trace.refusal?.code).toBe("guest-chord-unverified");
    expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({
      modifier: "hook-saw-none",
      arrival: "effect-seen",
      modifiedBefore: false,
      modifiedAfter: true,
      cellMoved: false,
      focusBefore: 50029,
      focusAfter: 50029,
    });
  });

  it.each([
    ["a focus id off the UIA range", { focusAfter: 12 }],
    ["a focus that is text", { focusBefore: "Edit" }],
    ["a flag that is not a boolean", { modifiedAfter: "yes" }],
    ["a moved reading that is not a boolean", { cellMoved: 1 }],
  ])("a trace with %s is no reading (keyTrace null)", async (_label, change) => {
    const guest = answering((action) =>
      action.tool === "press_key"
        ? { deliveryMode: "foreground", escalated: true, keyTrace: { ...BASE, ...change } }
        : {},
    );
    const model = canned([reply.click(), reply.key("enter"), reply.done]);
    const r = await live(workspace(), model, guest);
    expect(r.trace.agent.guest[0].actions[1].keyTrace).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #1430: the agent's decisions per turn, and the screenshot it was shown after a Save
// ---------------------------------------------------------------------------

describe("the trace records the agent's decisions per turn and keeps the screenshot after a Save (#1430)", () => {
  /** Typed text no trace field may hold. */
  const TYPED = "Typed-Sentinel-Qx7";
  /** Model prose (an undecodable reply) no trace field may hold. */
  const PROSE = "Looks saved to me, but let me check the cell once more before I finish.";

  /** The fake guest, but each screenshot is distinct (`shot-<n>`), so the trace can tell them apart. */
  function shotsGuest(): FakeGuest & { readonly shots: Screenshot[] } {
    const inner = fakeGuest();
    const shots: Screenshot[] = [];
    return {
      ...inner,
      shots,
      connect: async (target) => {
        const conn = await inner.connect(target);
        return {
          ...conn,
          channel: {
            ...conn.channel,
            async screenshot() {
              const shot: Screenshot = {
                mimeType: "image/png",
                data: Buffer.from(`shot-${shots.length + 1}`).toString("base64"),
              };
              shots.push(shot);
              return shot;
            },
          },
        };
      },
    };
  }

  const ONE_STEP = { schema: PLAN_SCHEMA, steps: [QTY_STEP] };
  const SAVE_BUDGET_2 = {
    schema: "myco.policy-config/1",
    policies: [
      { id: "keep-original", kind: "no-overwrite-original", effect: "deny" },
      { id: "run-dir-only", kind: "write-scope", effect: "deny" },
      { id: "two-saves", kind: "destructive-limit", effect: "deny", max: 2 },
    ],
  };

  type Turn = {
    turn: number;
    kind: string;
    textLength: number | null;
    actionSeq: number | null;
    shot: { sha256: string; bytes: number; mimeType: string };
    inputCode: string | null;
  };

  it("a correct edit: the decisions in order, joined to the policy and guest logs by actionSeq", async () => {
    const guest = shotsGuest();
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const decisions = r.trace.agent.decisions as {
      schema: string;
      stepId: string;
      turns: Turn[];
    }[];
    expect(decisions.map((d) => [d.schema, d.stepId])).toEqual([
      ["myco.planner.agent-decisions/1", "edit-qty"],
      ["myco.planner.agent-decisions/1", "edit-steps"],
    ]);
    for (const [i, d] of decisions.entries()) {
      expect(d.turns.map((t) => [t.turn, t.kind, t.textLength, t.actionSeq])).toEqual([
        [1, "click", null, 1],
        [2, "type_text", 4, 2],
        [3, "press_key", null, 3],
        [4, "done", null, null],
      ]);
      // The join: each action's actionSeq names the policy log entry and the guest log record
      // for that same action, and the policy log names its class.
      const policy = r.trace.agent.policy[i].entries as { actionSeq: number; effect: string }[];
      const guestLog = r.trace.agent.guest[i].actions as { actionSeq: number }[];
      const acted = d.turns.filter((t) => t.actionSeq !== null);
      expect(acted.map((t) => policy.find((e) => e.actionSeq === t.actionSeq)?.effect)).toEqual([
        "click",
        "type",
        "save",
      ]);
      expect(
        acted.map((t) => guestLog.find((g) => g.actionSeq === t.actionSeq)?.actionSeq),
      ).toEqual([1, 2, 3]);
      expect(policy).toHaveLength(acted.length);
      expect(guestLog).toHaveLength(acted.length);
    }
    // Each turn's shot is the screenshot that turn's model was shown, in order.
    const turns = decisions.flatMap((d) => d.turns);
    expect(turns.map((t) => t.shot.sha256)).toEqual(
      guest.shots.map((s) => sha256(Buffer.from(s.data, "base64"))),
    );
    expect(turns.map((t) => t.shot.bytes)).toEqual(
      guest.shots.map((s) => Buffer.from(s.data, "base64").byteLength),
    );
  });

  it("the screenshot shown after each Save is kept next to the trace, and the trace points to it", async () => {
    const guest = shotsGuest();
    const r = await live(workspace(), canned([...EDIT, ...EDIT]), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const dirName = `${basename(r.traceFile)}.after-save`;
    // Turn 4 of each step (the `done` turn) was shown the screenshot after the Save (turn 3).
    const afterSave = [guest.shots[3] as Screenshot, guest.shots[7] as Screenshot];
    expect(r.trace.agent.afterSaveShots).toEqual(
      [
        ["edit-qty", afterSave[0]],
        ["edit-steps", afterSave[1]],
      ].map(([stepId, shot]) => {
        const bytes = Buffer.from((shot as Screenshot).data, "base64");
        return {
          stepId,
          afterActionSeq: 3,
          sha256: sha256(bytes),
          bytes: bytes.byteLength,
          mimeType: "image/png",
          result: "kept",
          file: `${dirName}/${stepId}-after-3.png`,
        };
      }),
    );
    for (const record of r.trace.agent.afterSaveShots as { file: string; sha256: string }[]) {
      const kept = readFileSync(join(dirname(r.traceFile), ...record.file.split("/")));
      expect(sha256(kept)).toBe(record.sha256);
    }
    // The same image is the decision log's shot for the turn after the Save.
    expect(r.trace.agent.decisions[0].turns[3].shot.sha256).toBe(
      r.trace.agent.afterSaveShots[0].sha256,
    );
  });

  it("r16's shape: save taken, saved again, kept acting, budget refused; the trace shows no done claim", async () => {
    const guest = shotsGuest();
    const model = canned([
      reply.click(),
      reply.type(TYPED),
      reply.key("enter"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.click(),
      reply.type(TYPED),
      reply.key("ctrl+s"),
    ]);
    const r = await live(workspace(ONE_STEP, SAVE_BUDGET_2), model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    const turns = r.trace.agent.decisions[0].turns as Turn[];
    expect(turns.map((t) => [t.kind, t.actionSeq])).toEqual([
      ["click", 1],
      ["type_text", 2],
      ["press_key", 3],
      ["press_key", 4],
      ["press_key", 5],
      ["click", 6],
      ["type_text", 7],
      ["press_key", 8],
    ]);
    expect(turns.some((t) => t.kind === "done")).toBe(false);
    const policy = r.trace.agent.policy[0].entries as {
      actionSeq: number;
      effect: string;
      decision: string;
      code: string;
    }[];
    const at = (seq: number | null) => policy.find((e) => e.actionSeq === seq);
    expect(turns.map((t) => at(t.actionSeq)?.effect)).toEqual([
      "click",
      "type",
      "key",
      "save",
      "save",
      "click",
      "type",
      "save",
    ]);
    expect(at(8)).toMatchObject({ decision: "deny", code: "POLICY_DESTRUCTIVE_LIMIT" });
    // The two Saves that went through each left their next screenshot on the host.
    expect(
      r.trace.agent.afterSaveShots.map((s: { afterActionSeq: number; result: string }) => [
        s.afterActionSeq,
        s.result,
      ]),
    ).toEqual([
      [4, "kept"],
      [5, "kept"],
    ]);
  });

  it("no prose and no typed text anywhere in the trace; an undecodable reply is recorded as undecodable", async () => {
    const guest = shotsGuest();
    const model = canned([reply.click(), reply.type(TYPED), reply.key("ctrl+s"), PROSE]);
    const r = await live(workspace(ONE_STEP), model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(
      (r.trace.agent.decisions[0].turns as Turn[]).map((t) => [t.kind, t.textLength, t.actionSeq]),
    ).toEqual([
      ["click", null, 1],
      ["type_text", TYPED.length, 2],
      ["press_key", null, 3],
      ["undecodable", null, null],
    ]);
    const text = readFileSync(r.traceFile, "utf8");
    for (const banned of [TYPED, "Typed-Sentinel", PROSE, "Looks saved", "ctrl+s", '"x"', '"text"'])
      expect(text).not.toContain(banned);
    // No image is in the trace either: only the shots' digests.
    for (const shot of guest.shots) expect(text).not.toContain(shot.data);
    // Each decision record has exactly the closed fields.
    for (const t of r.trace.agent.decisions[0].turns as Turn[]) {
      expect(Object.keys(t).sort()).toEqual([
        "actionSeq",
        "inputCode",
        "kind",
        "shot",
        "textLength",
        "turn",
      ]);
      expect(Object.keys(t.shot).sort()).toEqual(["bytes", "mimeType", "sha256"]);
    }
  });

  it("an image over the size cap is recorded, not kept", async () => {
    // The caps as the docs state them (round 2: the test reads the constant, so pin its value).
    expect(C1_AFTER_SAVE_SHOT_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(C1_AFTER_SAVE_SHOTS_MAX).toBe(16);
    const big = Buffer.alloc(C1_AFTER_SAVE_SHOT_MAX_BYTES + 1, 7).toString("base64");
    const inner = fakeGuest();
    let n = 0;
    const guest: FakeGuest = {
      ...inner,
      connect: async (target) => {
        const conn = await inner.connect(target);
        return {
          ...conn,
          channel: {
            ...conn.channel,
            async screenshot() {
              n += 1;
              return n === 4 ? { mimeType: "image/png", data: big } : SHOT;
            },
          },
        };
      },
    };
    const r = await live(workspace(ONE_STEP), canned(EDIT), guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.afterSaveShots).toMatchObject([
      { stepId: "edit-qty", afterActionSeq: 3, result: "over-size-cap", file: null },
    ]);
    expect(existsSync(`${r.traceFile}.after-save`)).toBe(false);
  });

  it("B4: on the C1 path each model call is shown exactly the guest's screenshot, the turns after each Save too", async () => {
    const guest = shotsGuest();
    const inner = canned([
      reply.click(),
      reply.type(TYPED),
      reply.key("enter"),
      reply.key("ctrl+s"),
      reply.key("ctrl+s"),
      reply.click(),
      reply.type(TYPED),
      reply.key("ctrl+s"),
    ]);
    const shown: Screenshot[] = [];
    const model: Canned = {
      ...inner,
      client: (key) => {
        const m = inner.client(key);
        return {
          act: (instruction, screenshot) => {
            shown.push(screenshot);
            return m.act(instruction, screenshot);
          },
        };
      },
    };
    const r = await live(workspace(ONE_STEP, SAVE_BUDGET_2), model, guest);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    // Every turn: what the model received is deep-equal to what the guest returned, in order.
    expect(shown).toHaveLength(8);
    expect(shown).toEqual(guest.shots);
    // The turns after the Saves (actionSeq 4 and 5) are turns 5 and 6: each was shown the guest's
    // own screenshot, the one kept on the host.
    const afterSave = r.trace.agent.afterSaveShots as { afterActionSeq: number; sha256: string }[];
    expect(afterSave.map((s) => s.afterActionSeq)).toEqual([4, 5]);
    for (const s of afterSave) {
      expect(shown[s.afterActionSeq]).toEqual(guest.shots[s.afterActionSeq]);
      expect(shown[s.afterActionSeq]).toEqual({
        mimeType: "image/png",
        data: Buffer.from(`shot-${s.afterActionSeq + 1}`).toString("base64"),
      });
      expect(sha256(Buffer.from((shown[s.afterActionSeq] as Screenshot).data, "base64"))).toBe(
        s.sha256,
      );
    }
  });
});

describe("the screenshots after a Save stay in the run's own directory (#1430 round 2, B1 to B3)", () => {
  const ONE_STEP = { schema: PLAN_SCHEMA, steps: [QTY_STEP] };
  /** The trace file the next `live` run writes. */
  const nextTrace = (ws: Workspace) => join(ws.out, `trace-${traces + 1}.json`);
  const records = (r: { trace: { agent: { afterSaveShots: unknown } } }) =>
    (
      r.trace.agent.afterSaveShots as { afterActionSeq: number; result: string; file: unknown }[]
    ).map((s) => [s.afterActionSeq, s.result, s.file]);
  /** The same run's exit and outcome with nothing planted. */
  async function control(plan: unknown, replies: readonly string[]) {
    const r = await live(workspace(plan), canned(replies));
    return {
      code: r.code,
      outcome: r.trace.outcome,
      exit: r.trace.exit,
      verified: r.trace.verified,
    };
  }

  describe("B1: a symlink at <trace>.after-save is refused, whatever it points to", () => {
    it("to a directory outside the run: that directory stays empty, the Save is recorded not-written", async () => {
      const ws = workspace(ONE_STEP);
      const outside = tempDir("myco-plan-c1-outside-");
      symlinkSync(outside, `${nextTrace(ws)}.after-save`);
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(readdirSync(outside)).toEqual([]);
      expect(records(r)).toEqual([[3, "not-written", null]]);
      // The link is left as it was, and nothing is written through it.
      expect(lstatSync(`${r.traceFile}.after-save`).isSymbolicLink()).toBe(true);
    });

    it("dangling: nothing is made at its target, the Save is recorded not-written", async () => {
      const ws = workspace(ONE_STEP);
      const target = join(tempDir("myco-plan-c1-outside-"), "missing");
      symlinkSync(target, `${nextTrace(ws)}.after-save`);
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(existsSync(target)).toBe(false);
      expect(records(r)).toEqual([[3, "not-written", null]]);
    });

    it("to a directory inside the run's own trace directory: refused too (the simple rule), not-written", async () => {
      const ws = workspace(ONE_STEP);
      const inside = join(ws.out, "inside");
      mkdirSync(inside);
      symlinkSync(inside, `${nextTrace(ws)}.after-save`);
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(readdirSync(inside)).toEqual([]);
      expect(records(r)).toEqual([[3, "not-written", null]]);
    });

    it("control: a real directory already there is the run's own, and the Save is kept in it", async () => {
      const ws = workspace(ONE_STEP);
      mkdirSync(`${nextTrace(ws)}.after-save`);
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const dirName = `${basename(r.traceFile)}.after-save`;
      expect(records(r)).toEqual([[3, "kept", `${dirName}/edit-qty-after-3.png`]]);
      expect(readdirSync(`${r.traceFile}.after-save`)).toEqual(["edit-qty-after-3.png"]);
    });
  });

  describe("B2: something already at the kept file's own path is never written through", () => {
    const NAME = "edit-qty-after-3.png";

    it("an existing file is left as it was, and the Save is recorded not-written", async () => {
      const ws = workspace(ONE_STEP);
      const dir = `${nextTrace(ws)}.after-save`;
      mkdirSync(dir);
      writeFileSync(join(dir, NAME), "planted");
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(readFileSync(join(dir, NAME), "utf8")).toBe("planted");
      expect(records(r)).toEqual([[3, "not-written", null]]);
    });

    it("a symlink to an outside file: the outside file is left as it was, not-written", async () => {
      const ws = workspace(ONE_STEP);
      const dir = `${nextTrace(ws)}.after-save`;
      mkdirSync(dir);
      const outsideFile = join(tempDir("myco-plan-c1-outside-"), "victim.png");
      writeFileSync(outsideFile, "outside-original");
      symlinkSync(outsideFile, join(dir, NAME));
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(readFileSync(outsideFile, "utf8")).toBe("outside-original");
      expect(lstatSync(join(dir, NAME)).isSymbolicLink()).toBe(true);
      expect(records(r)).toEqual([[3, "not-written", null]]);
    });

    it("a dangling symlink: nothing is made at its target, not-written", async () => {
      const ws = workspace(ONE_STEP);
      const dir = `${nextTrace(ws)}.after-save`;
      mkdirSync(dir);
      const target = join(tempDir("myco-plan-c1-outside-"), "missing.png");
      symlinkSync(target, join(dir, NAME));
      const r = await live(ws, canned(EDIT));
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(existsSync(target)).toBe(false);
      expect(records(r)).toEqual([[3, "not-written", null]]);
    });
  });

  it("B3: a regular file at <trace>.after-save (mkdir fails): both Saves are not-written; exit and outcome as without it", async () => {
    const replies = [...EDIT, ...EDIT];
    const expected = await control(PLAN, replies);
    expect(expected.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const ws = workspace(PLAN);
    const blocker = `${nextTrace(ws)}.after-save`;
    writeFileSync(blocker, "not a directory");
    const r = await live(ws, canned(replies));
    expect({
      code: r.code,
      outcome: r.trace.outcome,
      exit: r.trace.exit,
      verified: r.trace.verified,
    }).toEqual(expected);
    expect(records(r)).toEqual([
      [3, "not-written", null],
      [3, "not-written", null],
    ]);
    expect((r.trace.agent.afterSaveShots as { stepId: string }[]).map((s) => s.stepId)).toEqual([
      "edit-qty",
      "edit-steps",
    ]);
    expect(readFileSync(blocker, "utf8")).toBe("not a directory");
  });

  it("W07: the directory swapped for a symlink between two Saves: the second is not-written, the outside directory stays empty", async () => {
    // The directory check runs before every write, not only until the first image is kept.
    const ws = workspace(PLAN);
    traces += 1;
    const traceFile = join(ws.out, `trace-${traces}.json`);
    const dir = `${traceFile}.after-save`;
    const outside = tempDir("w07-outside-");
    let out = "";
    const argv = [
      "run",
      "--plan",
      ws.planFile,
      "--evidence-root",
      ws.evidenceRoot,
      "--run",
      RUN_ID,
      ...liveArgs(ws, "1"),
      "--approve-all",
      "--trace",
      traceFile,
      "--first-run",
    ];
    const code = await planRunMain(
      argv,
      { out: (t) => (out += t), err: () => {} },
      {
        onAgentStep: (id) => {
          if (id === "edit-steps") {
            renameSync(dir, `${dir}.old`);
            symlinkSync(outside, dir);
          }
        },
      },
      { guest: fakeGuest().connect, client: canned([...EDIT, ...EDIT]).client },
    );
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const shots = JSON.parse(out).agent.afterSaveShots as {
      stepId: string;
      result: string;
      file: string | null;
    }[];
    expect(shots.map((s) => [s.stepId, s.result, s.file])).toEqual([
      ["edit-qty", "kept", `${basename(traceFile)}.after-save/edit-qty-after-3.png`],
      ["edit-steps", "not-written", null],
    ]);
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(readdirSync(`${dir}.old`)).toEqual(["edit-qty-after-3.png"]);
  });
});

describe("c1DesktopFactory keeps at most C1_AFTER_SAVE_SHOTS_MAX screenshots after a Save (#1430)", () => {
  it("past the count cap each is recorded over-count-cap; without a directory, no-dir", async () => {
    // No destructive limit, so every Save is forwarded.
    const ws = workspace(PLAN, {
      schema: "myco.policy-config/1",
      policies: [
        { id: "keep-original", kind: "no-overwrite-original", effect: "deny" },
        { id: "run-dir-only", kind: "write-scope", effect: "deny" },
      ],
    });
    const tasks = buildRegistry(
      [{ id: STEPS_STEP.id, family: "calc-multi-step", stateFile: STEPS_FILE, spec: MS_SPEC }],
      plannerFamilies(),
    );
    const shotDir = join(ws.out, "t.json.after-save");
    for (const [dir, expected] of [
      [shotDir, ["kept", "over-count-cap"]],
      [undefined, ["no-dir", "no-dir"]],
    ] as const) {
      const factory = c1DesktopFactory({
        tasks,
        evidenceRoot: ws.evidenceRoot,
        runId: RUN_ID,
        policyConfig: ws.policyFile,
        policySha256: sha256(readFileSync(ws.policyFile)),
        guestVm: ws.vmDir,
        connect: fakeGuest().connect,
        ...(dir === undefined ? {} : { afterSaveShotDir: dir }),
      });
      const desktop = factory.desktop({ id: STEPS_STEP.id, instruction: STEPS_STEP.instruction });
      const save: Action = { tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } };
      for (let i = 0; i < C1_AFTER_SAVE_SHOTS_MAX + 1; i++) {
        await desktop.screenshot();
        await desktop.execute(save);
      }
      await desktop.screenshot();
      const results = factory.afterSaveShots().map((s) => s.result);
      expect(results).toHaveLength(C1_AFTER_SAVE_SHOTS_MAX + 1);
      expect([results[0], results.at(-1)]).toEqual(expected);
      expect(results.filter((x) => x === "kept")).toHaveLength(
        dir === undefined ? 0 : C1_AFTER_SAVE_SHOTS_MAX,
      );
    }
  });
});

describe("#1410: a chord the hook cannot see is judged by its effect, fail-closed", () => {
  /** Every key a model could send, with every set of modifiers, as the policy reads them. */
  const KEYS = [
    ..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
    ...[",", ".", "-", "=", ";", "/", "`", "[", "]"],
    ...["enter", "escape", "backspace", "tab", "space", "delete", "insert"],
    ...["up", "down", "left", "right", "home", "end", "pageup", "pagedown"],
    ...Array.from({ length: 24 }, (_, i) => `f${i + 1}`),
  ];
  const MODS = ["ctrl", "meta", "shift", "alt"] as const;
  const subsets = MODS.reduce<string[][]>(
    (all, m) => [...all, ...all.map((s) => [...s, m])],
    [[]],
  ).filter((s) => s.length > 0);
  /** Each policy-allowed chord that names a modifier, as the guest is sent it. */
  const allowed = [
    ...new Set(
      subsets
        .flatMap((mods) => KEYS.map((k) => [...mods, k].join("+")))
        .filter((spec) => chordEffect(spec) !== "unknown")
        .map((spec) => c1GuestKey(spec).key),
    ),
  ];

  /** The per-chord table in docs/planner/plan-run.md: every chord not listed is `hook`. */
  const TABLE: Record<string, string> = {
    "ctrl+s": "save",
    "ctrl+z": "cell",
    "ctrl+y": "cell",
    "ctrl+x": "cell",
    "ctrl+v": "cell",
    "ctrl+a": "selection",
    "ctrl+b": "modified",
    "ctrl+i": "modified",
    "ctrl+u": "modified",
  };

  it("every allowed chord has a rule, and only the table's chords have one beside the hook", () => {
    expect(allowed.length).toBeGreaterThan(60);
    for (const key of allowed) expect([key, chordProof(key)]).toEqual([key, TABLE[key] ?? "hook"]);
    // Meta chords reach the guest as Ctrl chords, and are judged as those.
    for (const meta of ["meta+z", "cmd+v", "super+a", "meta+b"])
      expect(chordProof(c1GuestKey(meta).key)).toBe(TABLE[meta.replace(/^\w+/, "ctrl")]);
    // The hook-only chords named in the table's reasons.
    for (const key of [
      "ctrl+c",
      "ctrl+shift+z",
      "ctrl+home",
      "ctrl+left",
      "ctrl+pagedown",
      "ctrl+backspace",
      "ctrl+delete",
      "ctrl+shift+end",
      "shift+tab",
      "shift+enter",
      "shift+up",
      "shift+space",
      "shift+a",
    ])
      expect([key, chordProof(key)]).toEqual([key, "hook"]);
  });

  it("a key that names no modifier needs no rule; spellings the guest parses alike get the same one", () => {
    for (const key of ["enter", "z", "A", "f2", "+z+"]) expect(chordProof(key)).toBeNull();
    for (const key of ["control+z", "CTRL+z", " ctrl + z ", "ctrl+ctrl+z"])
      expect(chordProof(key)).toBe("cell");
    expect(chordProof("ctrl+Z")).toBe("hook"); // the capital adds Shift: Ctrl+Shift+Z
  });

  const BASE = {
    events: [] as C1KeyEvent[] | null,
    overflow: 0 as number | null,
    modsBefore: [],
    modsAfter: [],
    caretBefore: false,
    caretAfter: false,
    cellBefore: { kind: "text", length: 4 },
    cellAfter: { kind: "text", length: 4 },
    cellSame: true,
    screenshot: null,
    modifiedBefore: false,
    modifiedAfter: false,
    cellMoved: false,
    focusBefore: 50029,
    focusAfter: 50029,
  } as const;
  const seen = (key: string, change: Record<string, unknown>) =>
    chordEffectSeen(key, { ...BASE, ...change } as never);
  const EMPTY = { kind: "empty", length: 0 };
  const RANGE = { kind: "range", length: 0 };

  it.each([
    ["the content reverted in place", { cellAfter: EMPTY, cellSame: false }, true],
    ["the cursor went back to the reverted cell", { cellSame: false, cellMoved: true }, true],
    ["the cursor moved, content digest equal", { cellMoved: true }, true],
    ["a multi-cell paste left a range selected", { cellAfter: RANGE, cellSame: false }, true],
    ["nothing changed (a plain letter opened the editor)", {}, false],
    ["the flag set, the cell unchanged", { modifiedAfter: true }, false],
    ["a range was selected before", { cellBefore: RANGE, cellSame: false, cellMoved: true }, false],
    ["no selection before", { cellBefore: { kind: "none", length: 0 }, cellSame: false }, false],
    ["no selection after", { cellAfter: { kind: "none", length: 0 }, cellSame: false }, false],
    ["no cell reading before", { cellBefore: null, cellSame: null, cellMoved: null }, false],
    ["no cell reading after", { cellAfter: null, cellSame: null, cellMoved: null }, false],
    ["no comparison", { cellSame: null, cellMoved: null }, false],
  ] as const)("`cell` (Ctrl+Z): %s → %s", (_label, change, expected) => {
    for (const key of ["ctrl+z", "ctrl+y", "ctrl+x", "ctrl+v"])
      expect([key, seen(key, change)]).toEqual([key, expected]);
  });

  it.each([
    ["one cell, then a range", { cellAfter: RANGE, cellSame: false, cellMoved: true }, true],
    ["a range already, then a range", { cellBefore: RANGE, cellAfter: RANGE }, false],
    ["one cell, still one cell", { cellSame: false, cellMoved: true }, false],
    ["no reading after", { cellAfter: null }, false],
  ] as const)("`selection` (Ctrl+A): %s → %s", (_label, change, expected) => {
    expect(seen("ctrl+a", change)).toBe(expected);
  });

  it.each([
    ["false, then true", { modifiedAfter: true }, true],
    ["true, then true", { modifiedBefore: true, modifiedAfter: true }, false],
    ["false, then false", {}, false],
    ["true, then false", { modifiedBefore: true }, false],
    ["unread before", { modifiedBefore: null, modifiedAfter: true }, false],
    ["unread after", { modifiedAfter: null }, false],
    ["absent (an older channel)", { modifiedBefore: undefined, modifiedAfter: true }, false],
  ] as const)("`modified` (Ctrl+B): %s → %s", (_label, change, expected) => {
    for (const key of ["ctrl+b", "ctrl+i", "ctrl+u"])
      expect([key, seen(key, change)]).toEqual([key, expected]);
  });

  it("a chord with no effect rule reads null whatever changed: Save, hook-only chords, plain keys", () => {
    const everything = {
      cellAfter: RANGE,
      cellSame: false,
      cellMoved: true,
      modifiedAfter: true,
    };
    for (const key of ["ctrl+s", "ctrl+c", "ctrl+shift+z", "shift+up", "ctrl+home", "enter", "z"])
      expect([key, seen(key, everything)]).toEqual([key, null]);
  });

  // End to end over the channel seam: each rule lifts the halt only when its effect is read.
  const traced = (keyTrace: unknown): FakeGuest => {
    const base = fakeGuest();
    return {
      ...base,
      connect: async (target) => {
        const conn = await base.connect(target);
        return {
          ...conn,
          channel: {
            screenshot: () => conn.channel.screenshot(),
            async execute(action) {
              const done = await conn.channel.execute(action);
              if (action.tool !== "press_key") return done;
              return { ...done, deliveryMode: "foreground", escalated: true, keyTrace };
            },
          },
        } as C1GuestConnection;
      },
    };
  };
  const HALT = PLAN_RUN_EXIT.HARNESS_HALT;
  const ON = PLAN_RUN_EXIT.STEP_REFUTED;
  const UNVERIFIED = "guest-chord-unverified";
  const run = (key: string, keyTrace: unknown) =>
    live(workspace(), canned([reply.click(), reply.key(key), reply.done]), traced(keyTrace));

  it.each([
    ["ctrl+z", { cellAfter: EMPTY, cellSame: false }, ON, true],
    ["ctrl+z", {}, HALT, false],
    ["meta+z", { cellSame: false, cellMoved: true }, ON, true],
    ["ctrl+v", { cellAfter: RANGE, cellSame: false, cellMoved: true }, ON, true],
    ["ctrl+x", { cellBefore: null, cellSame: null, cellMoved: null }, HALT, false],
    ["ctrl+a", { cellAfter: RANGE, cellSame: false, cellMoved: true }, ON, true],
    ["ctrl+a", { cellBefore: RANGE, cellAfter: RANGE }, HALT, false],
    ["ctrl+b", { modifiedAfter: true }, ON, true],
    ["ctrl+b", { modifiedBefore: true, modifiedAfter: true }, HALT, false],
    [
      "ctrl+c",
      { cellAfter: RANGE, cellSame: false, cellMoved: true, modifiedAfter: true },
      HALT,
      null,
    ],
    [
      "ctrl+shift+z",
      { cellAfter: EMPTY, cellSame: false, cellMoved: true, modifiedAfter: true },
      HALT,
      null,
    ],
    ["shift+up", { cellAfter: RANGE, cellSame: false, cellMoved: true }, HALT, null],
    // A Shift-only chord on a letter the Ctrl table names gets no rule of its own.
    ["shift+z", { cellAfter: EMPTY, cellSame: false, cellMoved: true }, HALT, null],
    ["shift+a", { cellAfter: RANGE, cellSame: false, cellMoved: true }, HALT, null],
  ] as const)(
    "%s, hook blind, readings %j: exit %s, effectSeen %s",
    async (key, change, exit, effectSeen) => {
      for (const events of [[], null]) {
        const trace = { ...BASE, ...change, events, overflow: events === null ? null : 0 };
        const r = await run(key, trace);
        // #1436 round 1 F1: with no hook events (`unreadable`) a modifier could have gone down
        // unseen during the key, so the effect never lifts the halt, and is not counted seen.
        const unread = events === null;
        expect(r.code).toBe(unread ? HALT : exit);
        expect(r.trace.refusal?.code ?? null).toBe(unread || exit === HALT ? UNVERIFIED : null);
        expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({
          modifier: unread ? "unreadable" : "hook-saw-none",
          effectSeen: unread && effectSeen === true ? false : effectSeen,
        });
      }
    },
  );

  // #1436 round 1 F1: the trace's own reading of the modifiers held. Calc gets the chord with
  // every modifier held, so an extra one makes it another chord, whose effect can be the one the
  // rule accepts (Ctrl+Shift+Z is a redo; Ctrl+Shift+Y is Calc's Repeat, which writes into the
  // active cell). The effect lifts the halt only when the modifiers held were read before and
  // after the key and hold none beyond the chord's own, and no other one went down meanwhile.
  const SHIFT_DOWN = { key: "shift", down: true, injected: false };
  const SHIFT_UP = { key: "shift", down: false, injected: false };
  const CTRL_DOWN = { key: "ctrl", down: true, injected: true };
  const CTRL_UP = { key: "ctrl", down: false, injected: true };
  const UNDONE = { cellAfter: EMPTY, cellSame: false, cellMoved: true };
  const PASTED = { cellAfter: RANGE, cellSame: false, cellMoved: true };
  const BOLD = { modifiedAfter: true };

  it.each([
    // The verifier's six rows (`modsAfter` as `modsBefore`).
    ["ctrl+z", UNDONE, { modsBefore: ["shift"], modsAfter: ["shift"] }, "hook-saw-none"],
    ["ctrl+z", UNDONE, { modsBefore: ["ctrl", "shift"], modsAfter: ["ctrl", "shift"] }, null],
    ["ctrl+y", UNDONE, { modsBefore: ["alt"], modsAfter: ["alt"] }, null],
    ["ctrl+v", PASTED, { modsBefore: ["shift"], modsAfter: ["shift"] }, null],
    ["ctrl+b", BOLD, { modsBefore: ["shift"], modsAfter: ["shift"] }, null],
    ["ctrl+a", PASTED, { modsBefore: ["shift"], modsAfter: ["shift"] }, null],
    // `unreadable`: no reading of the modifiers held before the key.
    ["ctrl+z", UNDONE, { modsBefore: null }, "unreadable"],
    ["ctrl+z", UNDONE, { modsBefore: null, modsAfter: null }, "unreadable"],
    ["ctrl+z", UNDONE, { modsBefore: null, events: null, overflow: null }, "unreadable"],
    // Clean before, but an extra one held after the key, or no reading after it.
    ["ctrl+z", UNDONE, { modsAfter: ["shift"] }, "hook-saw-none"],
    ["ctrl+i", BOLD, { modsAfter: ["ctrl", "alt"] }, "hook-saw-none"],
    ["ctrl+x", UNDONE, { modsAfter: ["win"] }, "hook-saw-none"],
    ["ctrl+z", UNDONE, { modsAfter: null }, "hook-saw-none"],
    // Clean before and after, but the hook saw another modifier go down and up around the key.
    ["ctrl+y", UNDONE, { events: [SHIFT_DOWN, SHIFT_UP] }, "hook-saw-none"],
    ["ctrl+u", BOLD, { events: [CTRL_DOWN, SHIFT_DOWN, SHIFT_UP, CTRL_UP] }, "hook-saw-none"],
    // An injected one is no less held: Calc reads the state, not who posted it.
    ["ctrl+z", UNDONE, { events: [{ ...SHIFT_DOWN, injected: true }] }, "hook-saw-none"],
    // A Meta chord is sent as Ctrl: an extra Win is not its own.
    ["meta+z", UNDONE, { modsBefore: ["win"], modsAfter: ["win"] }, "hook-saw-none"],
  ] as const)(
    "F1: %s, hook blind, its effect read (%j) with the modifiers %j: halts guest-chord-unverified (1306cebd: went on)",
    async (key, effect, mods, modifier) => {
      const r = await run(key, { ...BASE, ...effect, ...mods });
      expect(r.code).toBe(HALT);
      expect(r.trace.refusal?.code).toBe(UNVERIFIED);
      expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({
        effectSeen: false,
        ...(modifier === null ? {} : { modifier }),
      });
    },
  );

  it.each([
    ["ctrl+z", UNDONE],
    ["ctrl+y", UNDONE],
    ["ctrl+x", { cellAfter: EMPTY, cellSame: false }],
    ["ctrl+v", PASTED],
    ["ctrl+a", PASTED],
    ["ctrl+b", BOLD],
    ["ctrl+i", BOLD],
    ["ctrl+u", BOLD],
    ["meta+z", UNDONE],
  ] as const)(
    "F1: %s, hook blind (no event recorded), its effect read with no modifier beyond its own held: still delivered",
    async (key, effect) => {
      // #1436 round 2 G1: the round-2 shape with the hook's own Ctrl down/up is no longer here.
      // A hook that recorded any event was not blind, and now halts (the G1 rows below).
      for (const mods of [
        { modsBefore: [], modsAfter: [] },
        { modsBefore: ["ctrl"], modsAfter: [] },
        { modsBefore: [], modsAfter: ["ctrl"] },
        { modsBefore: ["ctrl"], modsAfter: ["ctrl"] },
      ]) {
        const r = await run(key, { ...BASE, ...effect, ...mods });
        expect([key, mods, r.code]).toEqual([key, mods, ON]);
        expect(r.trace.refusal).toBeNull();
        expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({
          modifier: "hook-saw-none",
          effectSeen: true,
        });
      }
    },
  );

  it("F1: chordEffectSeen reads the modifiers held: an extra one, or none read, is not the chord's effect", () => {
    for (const key of ["ctrl+z", "ctrl+y", "ctrl+x", "ctrl+v"]) {
      expect(seen(key, { ...UNDONE })).toBe(true);
      expect(seen(key, { ...UNDONE, modsBefore: ["shift"] })).toBe(false);
      expect(seen(key, { ...UNDONE, modsAfter: ["alt"] })).toBe(false);
      expect(seen(key, { ...UNDONE, modsBefore: null })).toBe(false);
      expect(seen(key, { ...UNDONE, modsAfter: null })).toBe(false);
      expect(seen(key, { ...UNDONE, events: [SHIFT_DOWN] })).toBe(false);
      expect(seen(key, { ...UNDONE, events: null })).toBe(false);
      expect(seen(key, { ...UNDONE, modsBefore: ["ctrl"], modsAfter: ["ctrl"] })).toBe(true);
    }
    expect(seen("ctrl+a", { ...PASTED, modsBefore: ["win"] })).toBe(false);
    expect(seen("ctrl+b", { ...BOLD, modsAfter: ["shift"] })).toBe(false);
    // A chord with no effect rule stays null, whatever is held.
    expect(seen("ctrl+c", { ...UNDONE, modsBefore: ["shift"] })).toBeNull();
  });

  // #1436 round 2 G1: the effect rule exists for one case only, a blind hook. Key probes 3 and 4
  // showed a blind hook records no event at all for a delivered foreground key. A hook that
  // recorded any event (a key, another key, any modifier, down or up, or events past the cap)
  // was not blind: the hook-based verdicts decide, and the effect never lifts the halt. Ctrl
  // with another key is another chord (Ctrl+Y is a redo, Ctrl+X and Ctrl+V change the cell,
  // Ctrl+A leaves a range, Ctrl+I and Ctrl+U set the flag), and a plain Enter commits and moves
  // the cursor, each an effect the rules accept.
  const OTHER_DOWN = { key: "other", down: true, injected: true };
  const OTHER_UP = { key: "other", down: false, injected: true };
  const KEY_DOWN = { key: "key", down: true, injected: true };
  const KEY_UP = { key: "key", down: false, injected: true };
  const AROUND = [CTRL_DOWN, OTHER_DOWN, OTHER_UP, CTRL_UP];

  it.each([
    // The verifier's eight G1 rows.
    ["ctrl+z", UNDONE, AROUND],
    ["ctrl+y", UNDONE, AROUND],
    ["ctrl+x", { cellAfter: EMPTY, cellSame: false }, AROUND],
    ["ctrl+v", PASTED, AROUND],
    ["ctrl+a", PASTED, AROUND],
    ["ctrl+b", BOLD, AROUND],
    ["ctrl+z", { cellSame: false, cellMoved: true }, [OTHER_DOWN, OTHER_UP]],
    ["meta+z", UNDONE, AROUND],
  ] as const)(
    "G1: %s, its effect read (%j), the hook saw %j: halts guest-chord-unverified (61c2a64c: went on)",
    async (key, effect, events) => {
      const r = await run(key, { ...BASE, ...effect, events });
      expect(r.code).toBe(HALT);
      expect(r.trace.refusal?.code).toBe(UNVERIFIED);
      expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({
        modifier: "hook-saw-none",
        effectSeen: false,
      });
    },
  );

  /** One recorded event, or events past the cap, each with clean modifier readings. */
  const NOT_BLIND = [
    ["only Ctrl down", { events: [CTRL_DOWN] }],
    ["only Ctrl up", { events: [CTRL_UP] }],
    ["Ctrl down and up (round 2 lifted this)", { events: [CTRL_DOWN, CTRL_UP] }],
    ["only Ctrl down, not injected", { events: [{ ...CTRL_DOWN, injected: false }] }],
    ["only a `key` up", { events: [KEY_UP] }],
    ["only an `other` down", { events: [OTHER_DOWN] }],
    ["only an `other` up", { events: [OTHER_UP] }],
    ["only a Shift up", { events: [SHIFT_UP] }],
    ["no event kept, one past the cap", { events: [], overflow: 1 }],
    ["one event kept and more past the cap", { events: [CTRL_DOWN], overflow: 40 }],
  ] as const;
  const EFFECTS = [
    ["ctrl+z", UNDONE],
    ["ctrl+y", UNDONE],
    ["ctrl+x", { cellAfter: EMPTY, cellSame: false }],
    ["ctrl+v", PASTED],
    ["ctrl+a", PASTED],
    ["ctrl+b", BOLD],
    ["ctrl+i", BOLD],
    ["ctrl+u", BOLD],
    ["meta+z", UNDONE],
  ] as const;

  it.each(NOT_BLIND)(
    "G1: the hook recorded %s (%j): no chord is lifted by its effect, each halts guest-chord-unverified",
    async (_label, shape) => {
      for (const [key, effect] of EFFECTS) {
        const r = await run(key, { ...BASE, ...effect, ...shape });
        expect([key, r.code]).toEqual([key, HALT]);
        expect([key, r.trace.refusal?.code]).toEqual([key, UNVERIFIED]);
        expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({ effectSeen: false });
      }
    },
  );

  it("G1: chordEffectSeen is true only for a hook that recorded nothing (events empty, overflow 0)", () => {
    for (const [key, effect] of EFFECTS) {
      const sent = c1GuestKey(key).key;
      expect([key, seen(sent, { ...effect })]).toEqual([key, true]);
      for (const [label, shape] of NOT_BLIND)
        expect([key, label, seen(sent, { ...effect, ...shape })]).toEqual([key, label, false]);
      for (const events of [AROUND, [KEY_DOWN, KEY_UP], [OTHER_DOWN, OTHER_UP]])
        expect([key, events, seen(sent, { ...effect, events })]).toEqual([key, events, false]);
      // No overflow count read (the channel drops such a record; a hand-built one is not blind).
      expect([key, seen(sent, { ...effect, overflow: null })]).toEqual([key, false]);
      expect([key, seen(sent, { ...effect, events: null, overflow: null })]).toEqual([key, false]);
    }
  });

  // #1436 round 1 N1: one-line pins.
  it("N1: a `cell` record with no reading after the key is not seen, whatever comparison it claims", () => {
    for (const cellSame of [false, true, null])
      for (const cellMoved of [true, false, null])
        expect(seen("ctrl+z", { cellAfter: null, cellSame, cellMoved })).toBe(false);
  });

  it("N1: an Alt-only chord is never judged by the Ctrl table", () => {
    for (const key of ["alt+z", "alt+a", "alt+b", "alt+s", "option+y", "ctrl+alt+z"])
      expect([key, chordProof(key)]).toEqual([key, "hook"]);
  });

  it("a trace record off the closed lists has no readings: the chord halts, whatever it claims", async () => {
    const r = await run("ctrl+z", { ...BASE, cellAfter: EMPTY, cellSame: false, caretAfter: 7 });
    expect(r.code).toBe(HALT);
    expect(r.trace.refusal?.code).toBe(UNVERIFIED);
    expect(r.trace.agent.guest[0].actions[1].keyTrace).toBeNull();
  });

  it("the effect never overrides the hook seeing the wrong modifiers: `dropped` with the undo read halts guest-chord-modifiers-wrong", async () => {
    const dropped = [
      { key: "key", down: true, injected: true },
      { key: "key", down: false, injected: true },
    ];
    const r = await run("ctrl+z", { ...BASE, events: dropped, cellAfter: EMPTY, cellSame: false });
    expect(r.code).toBe(HALT);
    expect(r.trace.refusal?.code).toBe("guest-chord-modifiers-wrong");
    expect(r.trace.agent.guest[0].actions[1].keyTrace).toMatchObject({
      modifier: "dropped",
      // #1436 round 3: the hook recorded events, so it was not blind: the effect does not count
      // (round 2 logged true here, its N2).
      effectSeen: false,
    });
  });
});

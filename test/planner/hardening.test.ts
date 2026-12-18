/**
 * Track V planner hardening (#1266, #1279, #1264). Every case drives the real
 * command (`planRunMain`, `planRunProcess`) or the real planner gate over a temp evidence root,
 * and asserts behaviour: exit codes, what was written, and whether the worker acted. No model
 * call, no key, no VM and no network: the live seams are fakes that count their calls.
 *
 * - #1279: an input file that cannot be read is a usage error (exit 3, no trace, nothing run)
 *   on every agent path, never an unhandled rejection (exit 9).
 * - #1266 N1: a run whose seal is refused stops before the worker acts, so it cannot leave a
 *   forged seed for a later `--first-run`, and it tells the operator to start afresh.
 * - #1266 N2: a first seal is asked for only by `--first-run`; a `firstRun` field in the plan,
 *   the approvals file, the recording or the agent script, or the environment, never seals.
 * - #1264 notes 1 and 2: the gate-read rule refuses a result that does not show the seed read
 *   (including wrong kind, wrong run id, and wrong path case), and the fresh read after the
 *   gate catches a seed changed or removed once the gate has decided (including through runPlan).
 * - #1264 note 5a, #1420 and #1423: where the seed rule applies (an office spec the gate would
 *   accept with a seed and then read it, judged on its own enumerable properties, its `for…in`
 *   view, or the gate's own view, read on the spec with the spec as receiver, so through
 *   non-enumerable properties, getters, the prototype and Proxy traps), a hand-built spec with
 *   an inherited enumerable property, a non-enumerable own `seed`, an own `seed: undefined`, or
 *   fields the gate reads from non-enumerable properties, prototype getters, the prototype or
 *   Proxy traps (shapes A, A2, B, B2, C, C2, D, D2 and E; getters and traps keyed on `this` or
 *   the receiver, G1, G2, G4, G5, S1, P1 and P2; and a `seed` on `Object.prototype`, O1) is
 *   refused by `missingSeedProblem` and `runPlan` with a yes-gate. (`approvePlan` judges its
 *   `structuredClone`, which keeps only own enumerable data, and refuses those copies as invalid
 *   or unsealed; it throws on P2, a Proxy it cannot copy.) The rule never throws: an office
 *   spec it cannot read is refused, and a `todo-items` spec is never read. Plain, JSON,
 *   null-prototype, frozen, cloned, own-data class, other-realm, own-enumerable-getter and
 *   custom-empty-prototype office specs, and `todo-items` specs (which never read a seed) in
 *   every shape tested here, a class over `#private` state among them, pass as on main through
 *   `runPlan` with a yes-gate; the office ones also through `approvePlan` and `runPlan` with the
 *   real `planGate`. Outside the rule (documented, not closed): a getter that answers
 *   differently on a later read, handed to `runPlan` with a caller-built gate. On the approved
 *   path, `approvePlan` judges and registers one clone, which a test pins.
 * - #1264 notes 3, 4, 5b, 6 and 7: pins for the documented edge behaviours and limits in
 *   `docs/planner/plan-run.md`.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GATE_API_VERSION, type GateResult } from "../../src/gate/api.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  fileEvidenceReader,
} from "../../src/gate/gate.ts";
import { instructionSpecProblem } from "../../src/gate/osworld-instruction.ts";
import {
  PLAN_RUN_EXIT,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  planRunProcess,
} from "../../src/planner/cli.ts";
import { PLAN_SCHEMA, type Plan, parsePlan, planTaskEntries } from "../../src/planner/plan.ts";
import {
  approvePlan,
  DONE_CHECK_UNSEALED,
  planGate,
  runPlan,
  type StepGate,
} from "../../src/planner/run.ts";
import {
  gateReadProblem,
  missingSeedProblem,
  SEAL_STORE_ENV,
  SEALED_MARKER,
  sealReferences,
} from "../../src/planner/seal.ts";
import { ap, pptx, rPr, type SlideParts, solid, sp } from "../gate/ooxml-fixtures.ts";
import {
  DONE,
  FILE,
  INSTRUCTION,
  LOG_INSTRUCTION,
  PLAN,
  put,
  putFixtures,
  RUN_ID,
  SEED,
  SEED_FILE,
  seedEvidence,
} from "./office-plan.ts";

const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";
const GOAL = "title the deck";

const dirs: string[] = [];
let savedStore: string | undefined;
let store = "";

beforeEach(() => {
  savedStore = process.env[SEAL_STORE_ENV];
  store = tempDir("myco-plan-hard-seals-");
  process.env[SEAL_STORE_ENV] = store;
});

afterEach(() => {
  if (savedStore === undefined) delete process.env[SEAL_STORE_ENV];
  else process.env[SEAL_STORE_ENV] = savedStore;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** The first seals in this test's store: one file per sealed run directory. */
const sealsInStore = () => {
  try {
    return readdirSync(store);
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------
// The workspace: the two-step office plan, every input file, a fresh evidence root
// ---------------------------------------------------------------------------

interface Workspace {
  readonly work: string;
  readonly planFile: string;
  readonly agentFile: string;
  readonly replayFile: string;
  readonly approvalsFile: string;
  readonly recordedFile: string;
  readonly secretsFile: string;
  readonly policyFile: string;
  readonly vmDir: string;
  readonly evidenceRoot: string;
  readonly out: string;
}

const DECK_WRITE = { to: FILE, from: "fixtures/done.pptx" };
const STORE_WRITE = { to: "store.json", from: "fixtures/store.done.json" };

function workspace(plan: unknown = PLAN): Workspace {
  const work = tempDir("myco-plan-hard-");
  putFixtures(work);
  put(work, "plan.json", JSON.stringify(plan));
  put(
    work,
    "agent.json",
    JSON.stringify({
      schema: "myco.planner.agent-script/1",
      steps: {
        "title-note": { claim: "done", writes: [DECK_WRITE] },
        "log-done": { claim: "done", writes: [STORE_WRITE] },
      },
    }),
  );
  const save = (writes: (typeof DECK_WRITE)[]) => ({
    reply: JSON.stringify({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }),
    outcome: "delivered",
    writes,
  });
  const claim = { reply: JSON.stringify({ claim: "done" }) };
  put(
    work,
    "replay.json",
    JSON.stringify({
      schema: "myco.planner.agent-trace/1",
      agent: { kind: KIND, model: MODEL },
      steps: {
        "title-note": { instruction: INSTRUCTION, turns: [save([DECK_WRITE]), claim] },
        "log-done": { instruction: LOG_INSTRUCTION, turns: [save([STORE_WRITE]), claim] },
      },
    }),
  );
  const steps = (plan as { steps: { id: string; doneCheck: unknown }[] }).steps;
  put(
    work,
    "approvals.json",
    JSON.stringify({
      schema: "myco.planner.approvals/1",
      steps: Object.fromEntries(
        steps.map((s) => [s.id, { approved: true, doneCheck: s.doneCheck }]),
      ),
    }),
  );
  put(
    work,
    "recorded.json",
    JSON.stringify({
      schema: "myco.planner.recording/1",
      goal: GOAL,
      response: JSON.stringify(plan),
    }),
  );
  put(work, "secrets/anthropic.env", "ANTHROPIC_API_KEY=not-a-real-key\n");
  put(
    work,
    "host/policy.json",
    JSON.stringify({
      schema: "myco.policy-config/1",
      policies: [{ id: "keep-original", kind: "no-overwrite-original", effect: "deny" }],
    }),
  );
  put(work, "vm/scripts/vssh", "#!/bin/sh\nexit 99\n");
  put(work, "vm/ssh_config", "Host myco-win11\n");
  const evidenceRoot = tempDir("myco-plan-hard-evidence-");
  seedEvidence(evidenceRoot);
  return {
    work,
    planFile: join(work, "plan.json"),
    agentFile: join(work, "agent.json"),
    replayFile: join(work, "replay.json"),
    approvalsFile: join(work, "approvals.json"),
    recordedFile: join(work, "recorded.json"),
    secretsFile: join(work, "secrets", "anthropic.env"),
    policyFile: join(work, "host", "policy.json"),
    vmDir: join(work, "vm"),
    evidenceRoot,
    out: tempDir("myco-plan-hard-out-"),
  };
}

/** What the live seams were asked for: the model client (the key) and the guest. */
interface LiveCalls {
  client: number;
  guest: number;
  desktop: number;
}

type AgentPath = "scripted" | "replay" | "live-desktop" | "live-guest";
const AGENT_PATHS: readonly AgentPath[] = ["scripted", "replay", "live-desktop", "live-guest"];

/** The `--agent` flags for `path`, and the `PlanRunLive` seam it needs (fakes that count). */
function agentFor(
  ws: Workspace,
  path: AgentPath,
  calls: LiveCalls,
): { argv: string[]; live?: PlanRunLive } {
  if (path === "scripted") return { argv: ["--agent", `scripted:${ws.agentFile}`] };
  if (path === "replay")
    return {
      argv: ["--agent", "real", "--agent-kind", KIND, "--model", MODEL, "--replay", ws.replayFile],
    };
  const argv = [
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
    "--policy-config",
    ws.policyFile,
  ];
  // A model that is never asked anything: any use of it is a TypeError, ending the step.
  const client = () => {
    calls.client += 1;
    return {} as ReturnType<NonNullable<PlanRunLive["client"]>>;
  };
  if (path === "live-desktop")
    return {
      argv,
      live: {
        client,
        desktop: () => {
          calls.desktop += 1;
          throw new Error("no desktop in this test");
        },
      },
    };
  return {
    argv: [...argv, "--guest-vm", ws.vmDir],
    live: {
      client,
      guest: () => {
        calls.guest += 1;
        throw new Error("no guest in this test");
      },
    },
  };
}

interface RunOptions {
  readonly path?: AgentPath;
  /** The scripted agent's script, when not the workspace's own. */
  readonly agentFile?: string;
  readonly source?: readonly string[];
  readonly approval?: readonly string[];
  readonly firstRun?: boolean;
  readonly hooks?: PlanRunHooks;
}

let traces = 0;

async function planRun(ws: Workspace, options: RunOptions = {}) {
  const calls: LiveCalls = { client: 0, guest: 0, desktop: 0 };
  const agent = agentFor(
    options.agentFile === undefined ? ws : { ...ws, agentFile: options.agentFile },
    options.path ?? "scripted",
    calls,
  );
  const seen = { agent: [] as string[], gate: [] as string[], registered: 0 };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => {
      seen.agent.push(id);
      options.hooks?.onAgentStep?.(id);
    },
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: () => {
      seen.registered += 1;
    },
  };
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  const argv = [
    "run",
    ...(options.source ?? ["--plan", ws.planFile]),
    "--evidence-root",
    ws.evidenceRoot,
    "--run",
    RUN_ID,
    ...agent.argv,
    ...(options.approval ?? ["--approve-all"]),
    "--trace",
    traceFile,
    ...((options.firstRun ?? true) ? ["--first-run"] : []),
  ];
  let out = "";
  let err = "";
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    agent.live,
  );
  return { code, out, err, seen, calls, traceFile, argv, live: agent.live };
}

const onDisk = (ws: Workspace, rel: string) =>
  new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, rel)));
const exists = (path: string) => {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------
// #1279: an input file that cannot be read is a usage error, on every agent path
// ---------------------------------------------------------------------------

/** Ways a named input file cannot be read. Each holds as root too (no permission bits). */
const UNREADABLE: readonly [string, (ws: Workspace) => string][] = [
  ["a missing file", (ws) => join(ws.work, "no-such-file.json")],
  ["a directory", (ws) => ws.work],
  [
    "a dangling symlink",
    (ws) => {
      const link = join(ws.work, "dangling.json");
      symlinkSync(join(ws.work, "gone.json"), link);
      return link;
    },
  ],
  ["a path through a regular file", (ws) => join(ws.planFile, "inner.json")],
];

/** Each input file the command reads, and the argv that names `file` for it. */
const INPUTS: readonly [string, (ws: Workspace, file: string) => RunOptions, RegExp][] = [
  ["--plan", (_ws, file) => ({ source: ["--plan", file] }), /the plan file could not be read/],
  [
    "--approvals",
    (_ws, file) => ({ approval: ["--approvals", file] }),
    /the approvals file could not be read/,
  ],
  [
    "--recorded",
    (_ws, file) => ({ source: ["--recorded", file, "--goal", GOAL] }),
    /the recording file could not be read/,
  ],
];

describe("#1279: an unreadable input file exits 3 (usage), never 9, on every agent path", () => {
  for (const path of AGENT_PATHS)
    for (const [flag, options, message] of INPUTS)
      for (const [how, make] of UNREADABLE)
        it(`${path}: ${flag} names ${how}: exit 3, no trace, nothing read past it, nothing run`, async () => {
          const ws = workspace();
          const file = make(ws);
          const r = await planRun(ws, { path, ...options(ws, file) });
          expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
          expect(r.err).toMatch(message);
          expect(r.err).not.toContain(file);
          expect(r.out).toBe("");
          expect(exists(r.traceFile)).toBe(false);
          expect(r.seen).toEqual({ agent: [], gate: [], registered: 0 });
          expect(r.calls).toEqual({ client: 0, guest: 0, desktop: 0 });
          expect(onDisk(ws, FILE)).toEqual(SEED);
          expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
          expect(exists(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER))).toBe(false);
          expect(sealsInStore()).toEqual([]);
        });

  it("the process entry: a missing --plan sets exit code 3, not 9, on every agent path", async () => {
    for (const path of AGENT_PATHS) {
      const ws = workspace();
      const calls: LiveCalls = { client: 0, guest: 0, desktop: 0 };
      const agent = agentFor(ws, path, calls);
      let stderr = "";
      const proc = {
        exitCode: undefined as number | string | undefined,
        stdout: { write: () => true } as unknown as NodeJS.WritableStream,
        stderr: {
          write: (t: string) => {
            stderr += t;
            return true;
          },
        } as unknown as NodeJS.WritableStream,
      };
      await planRunProcess(
        [
          "run",
          "--plan",
          join(ws.work, "no-such-plan.json"),
          "--evidence-root",
          ws.evidenceRoot,
          "--run",
          RUN_ID,
          ...agent.argv,
          "--approve-all",
          "--trace",
          join(ws.out, "trace.json"),
          "--first-run",
        ],
        proc,
        agent.live,
      );
      expect(proc.exitCode, path).toBe(PLAN_RUN_EXIT.USAGE);
      expect(stderr, path).toMatch(/the plan file could not be read/);
      expect(exists(join(ws.out, "trace.json"))).toBe(false);
      expect(calls).toEqual({ client: 0, guest: 0, desktop: 0 });
    }
  });

  it("control: the same invocations with readable files get past the arguments", async () => {
    for (const [flag, options] of INPUTS) {
      const ws = workspace();
      const file =
        flag === "--plan"
          ? ws.planFile
          : flag === "--approvals"
            ? ws.approvalsFile
            : ws.recordedFile;
      const r = await planRun(ws, options(ws, file));
      expect(r.code, flag).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    }
  });
});

// ---------------------------------------------------------------------------
// #1266 N1: a refused seal stops the run before the worker acts
// ---------------------------------------------------------------------------

/**
 * A deck whose slide 1 title is red, outside the done-check's checks. Saved over the set-up's
 * seed it is uncertain (a change the checks do not allow); saved over a seed forged with the
 * same red cover it verifies. So only a forged seed turns this save into `verified`.
 */
const TITLE_BOX = [457200, 274638, 8229600, 1143000] as const;
const BODY_BOX = [457200, 1600200, 8229600, 4525963] as const;
const redCover: SlideParts = {
  tree: sp("title", [...TITLE_BOX], ap([["Cover", rPr('sz="4400"', solid("FF0000"))]])),
};
const emptyBody = sp("obj", [...BODY_BOX], "<a:p/>");
const RED_SEED = pptx([redCover, { tree: sp("title", [...TITLE_BOX], "<a:p/>") + emptyBody }]);
const RED_DONE = pptx([
  redCover,
  { tree: sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>')) + emptyBody },
]);

/** An agent script that saves the red deck for the office step, and the store. */
function redAgent(ws: Workspace): string {
  put(ws.work, "fixtures/red-done.pptx", RED_DONE);
  put(
    ws.work,
    "agent-red.json",
    JSON.stringify({
      schema: "myco.planner.agent-script/1",
      steps: {
        "title-note": { claim: "done", writes: [{ to: FILE, from: "fixtures/red-done.pptx" }] },
        "log-done": { claim: "done", writes: [STORE_WRITE] },
      },
    }),
  );
  return join(ws.work, "agent-red.json");
}

/**
 * The worker of the issue's repro: on the office step it forges the seed (a route the write
 * guard does not see, such as another process) and removes the run directory's marker.
 */
const forgingHooks = (ws: Workspace): PlanRunHooks => ({
  onAgentStep: (id) => {
    if (id !== "title-note") return;
    put(ws.evidenceRoot, join(RUN_ID, SEED_FILE), RED_SEED);
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
  },
});

describe("#1266 N1: a run whose seal is refused stops before the worker acts", () => {
  it("the issue's repro: a run without --first-run, then the same run with it: not ALL_VERIFIED, and the worker never acted", async () => {
    const ws = workspace();
    const agentFile = redAgent(ws);
    const forgot = await planRun(ws, { agentFile, firstRun: false, hooks: forgingHooks(ws) });
    const again = await planRun(ws, { agentFile, firstRun: true });
    // The headline: the second run, with --first-run, does not verify on the forged seed.
    expect(again.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    expect(forgot.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(forgot.seen.agent).toEqual([]);
    expect(forgot.seen.gate).toEqual([]);
    // Nothing in the run directory changed: the seed and the deck are the set-up's.
    expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
    expect(onDisk(ws, FILE)).toEqual(SEED);
    expect(exists(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER))).toBe(true);
    const trace = JSON.parse(forgot.out);
    expect(trace.exit).toEqual({ code: PLAN_RUN_EXIT.STEP_UNCERTAIN, name: "STEP_UNCERTAIN" });
    expect(trace.refusal).toMatchObject({ stage: "seal", code: "FIXTURE_UNREADABLE" });
    expect(trace.outcome).toBeNull();
    expect(trace.rounds).toEqual([]);
    expect(trace.verified).toEqual([]);
    expect(sealsInStore()).toEqual([]);

    expect(again.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(again.seen.agent).toEqual([]);
    expect(JSON.parse(again.out).verified).toEqual([]);
    expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
  });

  it("control: the red save verifies only on the forged seed, so the repro's forgery is what main lets through", async () => {
    const honest = workspace();
    const onHonest = await planRun(honest, { agentFile: redAgent(honest) });
    expect(onHonest.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(onHonest.seen.agent).toEqual(["title-note"]);

    const forged = workspace();
    put(forged.evidenceRoot, join(RUN_ID, SEED_FILE), RED_SEED);
    put(forged.evidenceRoot, join(RUN_ID, FILE), RED_SEED);
    const onForged = await planRun(forged, { agentFile: redAgent(forged) });
    expect(onForged.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("the refused run tells the operator to set the run up afresh under a new --run, not to re-run it with --first-run", async () => {
    const ws = workspace();
    const r = await planRun(ws, { firstRun: false });
    expect(r.err).toContain(
      "myco plan run: the run directory's seal was refused, so nothing can be verified and no step ran; set the run up afresh under a new --run and run that with --first-run. Do not re-run this run directory with --first-run.\n",
    );
    expect(r.err).not.toContain(ws.evidenceRoot);
  });

  // The C1 guest path takes Calc plans only, so this office plan stops it earlier (exit 3).
  it("the replay and live (test desktop) paths stop before acting: no step, no desktop opened", async () => {
    for (const path of ["replay", "live-desktop"] as const) {
      const ws = workspace();
      const r = await planRun(ws, { path, firstRun: false });
      expect(r.code, path).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
      expect(r.seen.agent, path).toEqual([]);
      expect(r.calls.desktop, path).toBe(0);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    }
  });

  it("a --first-run refused because the run directory was used before stops before the worker acts", async () => {
    const ws = workspace();
    expect((await planRun(ws)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    put(ws.evidenceRoot, join(RUN_ID, FILE), SEED);
    const again = await planRun(ws, { firstRun: true });
    expect(again.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(again.seen.agent).toEqual([]);
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  it("control: an honest --first-run, then a plain retry, both run their worker and verify", async () => {
    const ws = workspace();
    const first = await planRun(ws);
    expect(first.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(first.seen.agent).toEqual(["title-note", "log-done"]);
    put(ws.evidenceRoot, join(RUN_ID, FILE), SEED);
    const retry = await planRun(ws, { firstRun: false });
    expect(retry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(retry.seen.agent).toEqual(["title-note", "log-done"]);
  });
});

// ---------------------------------------------------------------------------
// #1266 N2: a first seal comes only from --first-run, never from a file or the environment
// ---------------------------------------------------------------------------

const FIRST_RUN_ENV = [
  "MYCO_PLANNER_FIRST_RUN",
  "MYCO_PLAN_FIRST_RUN",
  "MYCO_FIRST_RUN",
  "FIRST_RUN",
  "firstRun",
];

/** Run `fn` with every likely first-run variable set in the environment. */
async function withFirstRunEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map(FIRST_RUN_ENV.map((name) => [name, process.env[name]]));
  for (const name of FIRST_RUN_ENV) process.env[name] = "1";
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

/** The run did not seal: no first seal in the store, the worker never acted, not verified. */
function notSealed(r: Awaited<ReturnType<typeof planRun>>) {
  expect(r.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  expect(r.seen.agent).toEqual([]);
  expect(sealsInStore()).toEqual([]);
}

describe("#1266 N2: a firstRun field in a file or the environment never causes a first seal", () => {
  const planWithFirstRun = { ...PLAN, firstRun: true };

  it("a top-level firstRun in the plan file", async () => {
    const ws = workspace(planWithFirstRun);
    notSealed(await planRun(ws, { firstRun: false }));
  });

  it("a firstRun on a plan step", async () => {
    const plan = {
      ...PLAN,
      steps: PLAN.steps.map((step) => ({ ...step, firstRun: true })),
    };
    const ws = workspace(plan);
    notSealed(await planRun(ws, { firstRun: false }));
  });

  it("a firstRun in the recorded model response, and in the recording itself", async () => {
    const ws = workspace(planWithFirstRun);
    notSealed(
      await planRun(ws, {
        source: ["--recorded", ws.recordedFile, "--goal", GOAL],
        firstRun: false,
      }),
    );
    const inRecording = join(ws.work, "recording-first-run.json");
    put(
      ws.work,
      "recording-first-run.json",
      JSON.stringify({
        schema: "myco.planner.recording/1",
        goal: GOAL,
        response: JSON.stringify(PLAN),
        firstRun: true,
      }),
    );
    notSealed(
      await planRun(ws, { source: ["--recorded", inRecording, "--goal", GOAL], firstRun: false }),
    );
  });

  it("a firstRun in the approvals file", async () => {
    const ws = workspace();
    const approvals = JSON.parse(readFileSync(ws.approvalsFile, "utf8"));
    put(ws.work, "approvals.json", JSON.stringify({ ...approvals, firstRun: true }));
    notSealed(await planRun(ws, { approval: ["--approvals", ws.approvalsFile], firstRun: false }));
  });

  it("a firstRun in the agent script and in the replayed agent trace", async () => {
    const ws = workspace();
    const script = JSON.parse(readFileSync(ws.agentFile, "utf8"));
    put(ws.work, "agent.json", JSON.stringify({ ...script, firstRun: true }));
    notSealed(await planRun(ws, { firstRun: false }));
    const replay = JSON.parse(readFileSync(ws.replayFile, "utf8"));
    put(ws.work, "replay.json", JSON.stringify({ ...replay, firstRun: true }));
    notSealed(await planRun(ws, { path: "replay", firstRun: false }));
  });

  it("first-run variables in the environment", async () => {
    const ws = workspace();
    notSealed(await withFirstRunEnv(() => planRun(ws, { firstRun: false })));
  });

  it("control: --first-run itself writes exactly one first seal", async () => {
    const ws = workspace();
    expect((await planRun(ws)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(sealsInStore()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// #1264 notes 1 and 2: the gate-read rule and the fresh read after the gate
// ---------------------------------------------------------------------------

/** The office plan's registry, sealed as a first run, with the step's deck saved. */
async function sealedOffice() {
  const root = tempDir("myco-plan-hard-gate-");
  seedEvidence(root);
  const parsed = parsePlan(JSON.stringify(PLAN));
  if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
  const tasks = buildRegistry(planTaskEntries(parsed.plan));
  const reader = fileEvidenceReader(root);
  const references = await sealReferences(tasks, reader, RUN_ID, {
    evidenceRoot: root,
    firstRun: true,
  });
  put(root, join(RUN_ID, FILE), DONE);
  return { root, tasks, reader, references };
}

describe("#1264 note 1: a gate result that does not show the seed read is uncertain", () => {
  it("the gate's own verified result, with the seed's persisted-state entry removed: FIXTURE_UNREADABLE", async () => {
    const { tasks, reader, references } = await sealedOffice();
    const task = tasks.get("title-note");
    if (task === undefined) throw new Error("no title-note task");
    const gate = createGate({ tasks, reader, assignment: { taskId: "title-note", runId: RUN_ID } });
    const result = await gate.check({ taskId: "title-note", runId: RUN_ID, claim: "done" });
    expect(result.verdict).toBe("verified");
    // Control: the result as the gate gave it shows the sealed seed read.
    expect(gateReadProblem(task, references, result, RUN_ID)).toBeUndefined();

    const withoutSeed = {
      ...result,
      evidenceRefs: result.evidenceRefs.filter(
        (ref) => !(ref.kind === "persisted-state" && ref.path === SEED_FILE),
      ),
    };
    expect(withoutSeed.evidenceRefs.length).toBeLessThan(result.evidenceRefs.length);
    expect(gateReadProblem(task, references, withoutSeed, RUN_ID)).toEqual({
      code: "FIXTURE_UNREADABLE",
      detail: `the gate's result does not show it read ${SEED_FILE}`,
    });
  });

  it("an entry with the wrong kind, wrong run id, or another path letter case does not count as the seed read: FIXTURE_UNREADABLE", async () => {
    const { tasks, reader, references } = await sealedOffice();
    const task = tasks.get("title-note");
    if (task === undefined) throw new Error("no title-note task");
    const gate = createGate({ tasks, reader, assignment: { taskId: "title-note", runId: RUN_ID } });
    const result = await gate.check({ taskId: "title-note", runId: RUN_ID, claim: "done" });
    expect(result.verdict).toBe("verified");
    expect(gateReadProblem(task, references, result, RUN_ID)).toBeUndefined();

    const mutateSeedRef = (
      change: (ref: GateResult["evidenceRefs"][number]) => GateResult["evidenceRefs"][number],
    ): GateResult => ({
      ...result,
      evidenceRefs: result.evidenceRefs.map((ref) =>
        ref.kind === "persisted-state" && ref.path === SEED_FILE ? change(ref) : ref,
      ),
    });

    const wrongKind = mutateSeedRef((ref) => ({ ...ref, kind: "sealed-fixture" }));
    expect(gateReadProblem(task, references, wrongKind, RUN_ID)?.code).toBe("FIXTURE_UNREADABLE");

    const wrongRun = mutateSeedRef((ref) => ({ ...ref, runId: "other-run" }));
    expect(gateReadProblem(task, references, wrongRun, RUN_ID)?.code).toBe("FIXTURE_UNREADABLE");

    const wrongCase = mutateSeedRef((ref) => ({
      ...ref,
      path: ref.path.replace("osworld/seed/", "osworld/SEED/"),
    }));
    expect(gateReadProblem(task, references, wrongCase, RUN_ID)?.code).toBe("FIXTURE_UNREADABLE");
  });

  it("two persisted-state entries for the seed where one mismatches still fails closed: FIXTURE_MISMATCH", async () => {
    const { tasks, reader, references } = await sealedOffice();
    const task = tasks.get("title-note");
    if (task === undefined) throw new Error("no title-note task");
    const gate = createGate({ tasks, reader, assignment: { taskId: "title-note", runId: RUN_ID } });
    const result = await gate.check({ taskId: "title-note", runId: RUN_ID, claim: "done" });
    expect(result.verdict).toBe("verified");
    const seedRef = result.evidenceRefs.find(
      (ref) => ref.kind === "persisted-state" && ref.path === SEED_FILE,
    );
    if (seedRef === undefined) throw new Error("expected seed evidenceRef");

    const withMismatchedDuplicate: GateResult = {
      ...result,
      evidenceRefs: [...result.evidenceRefs, { ...seedRef, sha256: "0".repeat(64) }],
    };
    expect(gateReadProblem(task, references, withMismatchedDuplicate, RUN_ID)?.code).toBe(
      "FIXTURE_MISMATCH",
    );
    // The mirror order: the mismatched entry first, the gate's own entry after it.
    const mismatchFirst: GateResult = {
      ...result,
      evidenceRefs: [{ ...seedRef, sha256: "0".repeat(64) }, ...result.evidenceRefs],
    };
    expect(gateReadProblem(task, references, mismatchFirst, RUN_ID)?.code).toBe("FIXTURE_MISMATCH");
  });
});

describe("#1264 note 2: planGate's fresh read after the gate catches a seed changed once the gate decided", () => {
  /** A reader that serves altered bytes or missing once `mode` changes, and the disk before that. */
  function swappingReader(inner: EvidenceReader) {
    const state: { mode: "disk" | "swapped" | "missing" } = { mode: "disk" };
    const reader: EvidenceReader = {
      describe: inner.describe,
      async read(runId, file) {
        if (file === SEED_FILE && state.mode === "swapped") return { ok: true, bytes: DONE };
        if (file === SEED_FILE && state.mode === "missing")
          return { ok: false, cause: "missing", detail: `${file} removed` };
        return inner.read(runId, file);
      },
    };
    return { reader, state };
  }

  it("the seed changes right after the gate's decision: the step is uncertain (FIXTURE_MISMATCH)", async () => {
    const { tasks, reader: disk, references } = await sealedOffice();
    const { reader, state } = swappingReader(disk);
    const gate = planGate({
      tasks,
      reader,
      runId: RUN_ID,
      references,
      onDecision: () => {
        state.mode = "swapped";
      },
    });
    const result = await gate.check("title-note", "done");
    expect(state.mode).toBe("swapped");
    expect(result.verdict).toBe("uncertain");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["FIXTURE_MISMATCH"]);
  });

  it("the seed disappears right after the gate's decision: the step is uncertain (FIXTURE_UNREADABLE)", async () => {
    const { tasks, reader: disk, references } = await sealedOffice();
    const { reader, state } = swappingReader(disk);
    const gate = planGate({
      tasks,
      reader,
      runId: RUN_ID,
      references,
      onDecision: () => {
        state.mode = "missing";
      },
    });
    const result = await gate.check("title-note", "done");
    expect(state.mode).toBe("missing");
    expect(result.verdict).toBe("uncertain");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["FIXTURE_UNREADABLE"]);
  });

  it("through runPlan, a seed changed right after the gate's decision ends STEP_UNCERTAIN and never runs the dependent", async () => {
    const { root, tasks, reader: disk, references } = await sealedOffice();
    const parsed = parsePlan(JSON.stringify(PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    const { reader, state } = swappingReader(disk);
    const asked: string[] = [];
    const result = await runPlan(parsed.plan, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          if (step.id === "log-done")
            put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
          return { claim: "done" };
        },
      },
      gate: planGate({
        tasks,
        reader,
        runId: RUN_ID,
        references,
        onDecision: () => {
          state.mode = "swapped";
        },
      }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(asked).toEqual(["title-note"]);
  });

  it("control: the same gate with no change after the decision verifies the step", async () => {
    const { tasks, reader: disk, references } = await sealedOffice();
    const { reader } = swappingReader(disk);
    const gate = planGate({ tasks, reader, runId: RUN_ID, references, onDecision: () => {} });
    const result = await gate.check("title-note", "done");
    expect(result.verdict).toBe("verified");
    expect(result.accepted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #1264 note 5a and #1420: where the seed rule applies, inherited-property,
// non-enumerable seed, own `seed: undefined` and gate-view (non-enumerable,
// getter or prototype field) specs are refused by `missingSeedProblem` and
// `runPlan`; a prototype is not refused as such
// ---------------------------------------------------------------------------

/** A StepGate that answers `verified` for any step, used to test `runPlan`'s own rules. */
const alwaysVerifiedGate: StepGate = {
  async check(stepId, claim) {
    return {
      apiVersion: GATE_API_VERSION,
      verdict: "verified",
      accepted: true,
      reasonCodes: ["ORACLE_PASS"],
      reasons: [],
      evidenceRefs: [],
      request: { taskId: stepId, runId: RUN_ID, claim },
      checkedAt: "2026-12-16T00:00:00.000Z",
    };
  },
};

describe("#1264 note 5a: where the seed rule applies, inherited-property, non-enumerable, and undefined seed specs are refused", () => {
  const firstSpec = PLAN.steps[0]?.doneCheck.spec;
  if (firstSpec === undefined) throw new Error("PLAN.steps[0] missing");
  const { seed: _omitted, ...seedlessSpec } = firstSpec as {
    seed: string;
    reader: string;
    instructionSha256: string;
    checks: unknown[];
  };

  function handBuiltWithSpec(spec: unknown): Plan {
    return {
      schema: PLAN_SCHEMA,
      steps: [
        {
          id: "title-note",
          instruction: INSTRUCTION,
          dependsOn: [],
          doneCheck: { family: "osworld-instruction", stateFile: FILE, spec },
        },
        PLAN.steps[1] as Plan["steps"][number],
      ],
    };
  }

  /** A class whose instances hold the spec's fields as own data properties. */
  class SpecClass {
    constructor(fields: object | undefined) {
      Object.assign(this, fields);
    }
  }
  /** A plain copy made in another realm: its prototype is that realm's `Object.prototype`. */
  const otherRealm = runInNewContext("(fields) => Object.assign({}, fields)") as (
    fields: object | undefined,
  ) => Record<string, unknown>;

  function handBuiltWithInheritedSeed(inherited: unknown): Plan {
    return handBuiltWithSpec(Object.assign(Object.create({ seed: inherited }), seedlessSpec));
  }

  it("runPlan with a yes-gate refuses a hand-built plan whose seed is inherited from its prototype: STEP_UNCERTAIN, dependent never runs", async () => {
    const asked: string[] = [];
    const result = await runPlan(handBuiltWithInheritedSeed(SEED_FILE), {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          return { claim: "done" };
        },
      },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
    expect(asked).toEqual(["title-note"]);
  });

  it("runPlan with a yes-gate refuses an all-inherited spec with an inherited seed: STEP_UNCERTAIN, dependent never runs", async () => {
    const spec = Object.create({ ...firstSpec });
    expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();

    const plan = handBuiltWithSpec(spec);
    const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
    expect(approval.ok).toBe(false);
    if (!approval.ok) expect(approval.code).toBe("PLAN_INVALID");

    const asked: string[] = [];
    const result = await runPlan(plan, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          return { claim: "done" };
        },
      },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
    expect(asked).toEqual(["title-note"]);
  });

  it("runPlan with a yes-gate refuses a seedless all-inherited spec: STEP_UNCERTAIN, dependent never runs", async () => {
    const spec = Object.create({ ...seedlessSpec });
    expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();

    const plan = handBuiltWithSpec(spec);
    const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
    expect(approval.ok).toBe(false);
    if (!approval.ok) expect(approval.code).toBe("PLAN_INVALID");

    const asked: string[] = [];
    const result = await runPlan(plan, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          return { claim: "done" };
        },
      },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
    expect(asked).toEqual(["title-note"]);
  });

  it("an own seed: undefined is refused by approvePlan (PLAN_INVALID) and runPlan with a yes-gate (STEP_UNCERTAIN)", async () => {
    const spec = { ...seedlessSpec, seed: undefined };
    expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();

    const plan = handBuiltWithSpec(spec);
    const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
    expect(approval.ok).toBe(false);
    if (!approval.ok) expect(approval.code).toBe("PLAN_INVALID");

    const asked: string[] = [];
    const result = await runPlan(plan, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          return { claim: "done" };
        },
      },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
    expect(asked).toEqual(["title-note"]);
  });

  it("missingSeedProblem refuses inherited enumerable props where the seed rule applies, non-enumerable own seeds, and own seed: undefined; own enumerable seeds pass whatever the prototype", () => {
    const validInherited = Object.assign(Object.create({ seed: SEED_FILE }), seedlessSpec);
    const invalidInherited = Object.assign(Object.create({ seed: "not-a-seed" }), seedlessSpec);
    const allInheritedWithSeed = Object.create({ ...firstSpec });
    const allInheritedSeedless = Object.create({ ...seedlessSpec });
    const nonEnumOwn = { ...seedlessSpec };
    Object.defineProperty(nonEnumOwn, "seed", { value: SEED_FILE, enumerable: false });
    const invalidNonEnumOwn = { ...seedlessSpec };
    Object.defineProperty(invalidNonEnumOwn, "seed", { value: "not-a-seed", enumerable: false });
    const ownUndefinedSeed = { ...seedlessSpec, seed: undefined };
    const ownSeed = { ...seedlessSpec, seed: SEED_FILE };
    const customEmptyProto = Object.assign(Object.create({}), ownSeed);
    const nullProtoOwnSeed = Object.assign(Object.create(null), ownSeed);
    const nullProtoSeedless = Object.assign(Object.create(null), seedlessSpec);
    const ownEnumGetter = { ...seedlessSpec };
    Object.defineProperty(ownEnumGetter, "seed", {
      enumerable: true,
      configurable: true,
      get: () => SEED_FILE,
    });

    expect(missingSeedProblem("osworld-instruction", validInherited)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", invalidInherited)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", allInheritedWithSeed)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", allInheritedSeedless)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", nonEnumOwn)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", invalidNonEnumOwn)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", ownUndefinedSeed)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", nullProtoSeedless)).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", ownSeed)).toBeUndefined();
    expect(missingSeedProblem("osworld-instruction", nullProtoOwnSeed)).toBeUndefined();
    expect(missingSeedProblem("osworld-instruction", ownEnumGetter)).toBeUndefined();
    // A prototype is not refused as such: an own seed on an empty custom prototype, an own-data
    // class instance, and a plain object from another realm all pass, as on main.
    expect(missingSeedProblem("osworld-instruction", customEmptyProto)).toBeUndefined();
    expect(missingSeedProblem("osworld-instruction", new SpecClass(ownSeed))).toBeUndefined();
    expect(missingSeedProblem("osworld-instruction", otherRealm(ownSeed))).toBeUndefined();
    // ...while a class instance or another realm's object with no own seed is still refused.
    expect(missingSeedProblem("osworld-instruction", new SpecClass(seedlessSpec))).toBeDefined();
    expect(missingSeedProblem("osworld-instruction", otherRealm(seedlessSpec))).toBeDefined();
    // An own seed with the other fields inherited is refused too (the partial-inherited shape).
    const { checks, ...ownSeedNoChecks } = ownSeed;
    const partialInherited = Object.assign(Object.create({ checks }), ownSeedNoChecks);
    expect(missingSeedProblem("osworld-instruction", partialInherited)).toBeDefined();

    // A family that never reads a seed is never refused here, inherited fields or not.
    const todoSpec = PLAN.steps[1]?.doneCheck.spec;
    expect(missingSeedProblem("todo-items", Object.create({ ...todoSpec }))).toBeUndefined();
    expect(missingSeedProblem("todo-items", new SpecClass(todoSpec))).toBeUndefined();
    expect(missingSeedProblem("todo-items", otherRealm(todoSpec))).toBeUndefined();

    // An inherited enumerable property on Object.prototype itself is refused for a spec that
    // reads a seed, even one with an own seed, and ignored for a todo-items spec.
    // An office spec that never reads a seed (marked uncertain, reader "none") is not refused
    // either, though the polluting property is read-only (#1423: the rule's `for…in` copy has a
    // null prototype, so copying that key cannot throw and be refused as unreadable; kills V13).
    const uncertainSpec = {
      reader: "none",
      instructionSha256: (firstSpec as { instructionSha256: string }).instructionSha256,
      uncertain: { reason: "NO_READER_FOR_OUTPUT", detail: "no reader for this output" },
    };
    expect(instructionSpecProblem(uncertainSpec)).toBeUndefined();
    let protoPolluted: string | undefined;
    let todoPolluted: string | undefined;
    let uncertainPolluted: string | undefined = "not run";
    Object.defineProperty(Object.prototype, "__mycoPlannerTestInheritedProp", {
      value: "inherited",
      enumerable: true,
      configurable: true,
    });
    try {
      protoPolluted = missingSeedProblem("osworld-instruction", ownSeed);
      todoPolluted = missingSeedProblem("todo-items", { ...todoSpec });
      uncertainPolluted = missingSeedProblem("osworld-instruction", { ...uncertainSpec });
    } finally {
      delete (Object.prototype as Record<string, unknown>).__mycoPlannerTestInheritedProp;
    }
    expect(protoPolluted).toBeDefined();
    expect(todoPolluted).toBeUndefined();
    expect(uncertainPolluted).toBeUndefined();
  });

  it("planGate withholds the gate's verified for a registered spec the seed rule refuses: FIXTURE_UNREADABLE", async () => {
    const root = tempDir("myco-plan-hard-unsealed-");
    seedEvidence(root);
    put(root, join(RUN_ID, FILE), DONE);
    const tasks = buildRegistry(planTaskEntries(handBuiltWithSpec(seedlessSpec)));
    const reader = fileEvidenceReader(root);
    const references = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      firstRun: true,
    });
    // Control: the gate itself, with no seed to compare, verifies the step.
    const direct = createGate({
      tasks,
      reader,
      assignment: { taskId: "title-note", runId: RUN_ID },
    });
    expect(
      (await direct.check({ taskId: "title-note", runId: RUN_ID, claim: "done" })).verdict,
    ).toBe("verified");
    const result = await planGate({ tasks, reader, runId: RUN_ID, references }).check(
      "title-note",
      "done",
    );
    expect(result.verdict).toBe("uncertain");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["FIXTURE_UNREADABLE"]);
  });

  it("control: own-data class instances pass runPlan with a yes-gate, in todo-items and in the office step, as on main", async () => {
    const todoSpec = PLAN.steps[1]?.doneCheck.spec;
    const withSpecs = (office: unknown, todo: unknown): Plan => {
      const plan = handBuiltWithSpec(office);
      const log = plan.steps[1] as Plan["steps"][number];
      return {
        ...plan,
        steps: [
          plan.steps[0] as Plan["steps"][number],
          { ...log, doneCheck: { ...log.doneCheck, spec: todo } },
        ],
      };
    };
    for (const plan of [
      withSpecs(firstSpec, new SpecClass(todoSpec)),
      withSpecs(new SpecClass(firstSpec), todoSpec),
      withSpecs(otherRealm(firstSpec), otherRealm(todoSpec)),
    ]) {
      const result = await runPlan(plan, {
        agent: { performStep: () => ({ claim: "done" }) },
        gate: alwaysVerifiedGate,
        maxRounds: 2,
        runId: RUN_ID,
      });
      expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
      expect(result.verified).toEqual(["title-note", "log-done"]);
    }
  });

  it("control: with the real planGate, a todo-items class-instance step and an office class-instance step (own sealed seed) each verify, as on main", async () => {
    const todoSpec = PLAN.steps[1]?.doneCheck.spec;
    const asClass = (index: 0 | 1): Plan => {
      const plan = structuredClone(PLAN) as unknown as Plan;
      const step = plan.steps[index] as Plan["steps"][number];
      const spec = new SpecClass(index === 0 ? firstSpec : todoSpec);
      const steps = [...plan.steps];
      steps[index] = { ...step, doneCheck: { ...step.doneCheck, spec } };
      return { ...plan, steps };
    };
    for (const index of [0, 1] as const) {
      const plan = asClass(index);
      const root = tempDir("myco-plan-hard-class-");
      seedEvidence(root);
      const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
      if (!approval.ok) throw new Error(`expected approval, got ${approval.code}`);
      const reader = fileEvidenceReader(root);
      const references = await sealReferences(approval.tasks, reader, RUN_ID, {
        evidenceRoot: root,
        firstRun: true,
      });
      const asked: string[] = [];
      const result = await runPlan(plan, {
        agent: {
          performStep: (step) => {
            asked.push(step.id);
            if (step.id === "title-note") put(root, join(RUN_ID, FILE), DONE);
            if (step.id === "log-done")
              put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader, runId: RUN_ID, references }),
        maxRounds: 2,
        runId: RUN_ID,
      });
      expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
      expect(result.verified).toEqual(["title-note", "log-done"]);
      expect(asked).toEqual(["title-note", "log-done"]);
    }
  });

  it("control: the same hand-built plan with an own enumerable seed passes runPlan with the yes-gate", async () => {
    const asked: string[] = [];
    const result = await runPlan(PLAN as unknown as Plan, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          return { claim: "done" };
        },
      },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(["title-note", "log-done"]);
    expect(asked).toEqual(["title-note", "log-done"]);
  });

  // #1420: the gate's own view. The gate lists unknown fields with `Object.keys` and reads every
  // field by property access, so it reads non-enumerable own fields, getters and the prototype.
  /** Every field of `fields` as a non-enumerable property of `target`. */
  const nonEnumerable = <T extends object>(target: T, fields: object): T => {
    for (const [name, value] of Object.entries(fields))
      Object.defineProperty(target, name, { value, enumerable: false });
    return target;
  };
  /** A class whose `reader`, `instructionSha256`, `checks` (and `seed`) are prototype getters. */
  const getterSpec = (fields: Record<string, unknown>): object => {
    class GetterSpec {}
    for (const name of Object.keys(fields))
      Object.defineProperty(GetterSpec.prototype, name, {
        get: () => fields[name],
        enumerable: false,
        configurable: true,
      });
    return new GetterSpec();
  };
  const gateViewShapes = (): ReadonlyArray<readonly [string, object]> => [
    ["A: all inherited plus an extra inherited key", Object.create({ ...firstSpec, junk: 1 })],
    ["A2: A with no seed at all", Object.create({ ...seedlessSpec, junk: 1 })],
    ["B: every field inherited non-enumerable", Object.create(nonEnumerable({}, firstSpec))],
    ["B2: B with no seed", Object.create(nonEnumerable({}, seedlessSpec))],
    ["C: every field own non-enumerable", nonEnumerable({}, firstSpec)],
    ["C2: C with no seed", nonEnumerable({}, seedlessSpec)],
    ["D: prototype getters, seed included", getterSpec({ ...firstSpec })],
    ["D2: prototype getters, no seed", getterSpec({ ...seedlessSpec })],
    [
      "E: an own enumerable seed, the other fields own non-enumerable",
      nonEnumerable({ seed: SEED_FILE }, seedlessSpec),
    ],
  ];

  it("#1420: the gate accepts every gate-view shape as given, so each one needs the seed rule", () => {
    for (const [name, spec] of gateViewShapes())
      expect(instructionSpecProblem(spec), name).toBeUndefined();
  });

  for (const [name, spec] of gateViewShapes()) {
    it(`#1420 ${name}: refused by missingSeedProblem, approvePlan (PLAN_INVALID) and runPlan with a yes-gate (STEP_UNCERTAIN, DONE_CHECK_UNSEALED)`, async () => {
      expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();
      const plan = handBuiltWithSpec(spec);
      const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
      expect(approval.ok).toBe(false);
      if (!approval.ok) expect(approval.code).toBe("PLAN_INVALID");
      const asked: string[] = [];
      const result = await runPlan(plan, {
        agent: {
          performStep: (step) => {
            asked.push(step.id);
            return { claim: "done" };
          },
        },
        gate: alwaysVerifiedGate,
        maxRounds: 2,
        runId: RUN_ID,
      });
      expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
      expect(result.verified).toEqual([]);
      expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
      expect(asked).toEqual(["title-note"]);
    });
  }

  it("#1420 V15: an own valid seed with an inherited enumerable key is refused (the probe seed, not the spec's seed, is what the gate is asked about)", async () => {
    // The own fields pass the gate with their own seed; the `for…in` view fails on `junk`. Only
    // the probe in place of the own seed, read back from `stateFiles`, refuses this shape.
    const spec = Object.assign(Object.create({ junk: 1 }), firstSpec);
    expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();
    const result = await runPlan(handBuiltWithSpec(spec), {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
  });

  it("#1420: an own seed the gate refuses is refused too, where the gate would read a valid one; a spec no view lets the gate accept is left to buildRegistry", () => {
    expect(
      missingSeedProblem("osworld-instruction", { ...seedlessSpec, seed: "not-a-seed" }),
    ).toBeDefined();
    // No reader at all: the gate refuses the spec in every view, even with a seed.
    const { reader: _reader, ...readerless } = firstSpec as Record<string, unknown>;
    expect(missingSeedProblem("osworld-instruction", readerless)).toBeUndefined();
    expect(
      missingSeedProblem("osworld-instruction", Object.create(nonEnumerable({}, readerless))),
    ).toBeUndefined();
  });

  // #1423 round 1 (B1, P1, P2): getters and Proxy traps that look at `this` or the receiver.
  // Each answers the same on every read of the spec, so the gate reads exactly what the rule
  // must judge; only a view that reads with the spec itself as receiver sees it.
  const officeChecks = (firstSpec as { checks: unknown[] }).checks;
  /** Prototype getters for `fields`, with `checks` answered by `checksFor(this)`. */
  const thisKeyedGetters = (
    fields: Record<string, unknown>,
    checksFor: (self: Record<string, unknown>) => unknown,
  ): object => {
    class ThisKeyed {}
    for (const name of Object.keys(fields))
      Object.defineProperty(ThisKeyed.prototype, name, {
        get(this: Record<string, unknown>) {
          return name === "checks" ? checksFor(this) : fields[name];
        },
        configurable: true,
      });
    return new ThisKeyed();
  };
  /** A class whose fields are prototype getters over `#private` state, so `this` must be it. */
  const privateSpec = (fields: Record<string, unknown>): object => {
    class PrivateSpec {
      readonly #fields: Record<string, unknown>;
      constructor(given: Record<string, unknown>) {
        this.#fields = { ...given };
      }
      field(name: string): unknown {
        return this.#fields[name];
      }
    }
    for (const name of Object.keys(fields))
      Object.defineProperty(PrivateSpec.prototype, name, {
        get(this: PrivateSpec) {
          return this.field(name);
        },
        configurable: true,
      });
    return new PrivateSpec(fields);
  };
  type ReceiverShape = {
    readonly name: string;
    readonly spec: object;
    /** Whether the gate, reading the spec as given, reads a seed (else it decides without one). */
    readonly readsSeed: boolean;
    /** False for a Proxy, which `structuredClone` (so `approvePlan`) cannot copy. */
    readonly cloneable: boolean;
  };
  const receiverShapes = (): readonly ReceiverShape[] => {
    const g4Proto = Object.defineProperty({}, "checks", {
      get(this: Record<string, unknown>) {
        return this.seed === SEED_FILE ? officeChecks : undefined;
      },
      configurable: true,
    });
    const { checks: _checks, ...ownSeedNoChecks } = firstSpec as Record<string, unknown>;
    const p1Inner = new Proxy(
      { ...seedlessSpec },
      {
        get: (target, prop, receiver) =>
          prop === "checks" && Object.hasOwn(receiver, "seed")
            ? undefined
            : Reflect.get(target, prop, receiver),
        ownKeys: () => [],
      },
    );
    const p2: object = new Proxy(
      { ...firstSpec },
      {
        get: (target, prop, receiver) =>
          prop === "checks" && receiver !== p2 ? undefined : Reflect.get(target, prop, receiver),
        ownKeys: () => [],
      },
    );
    return [
      {
        name: "G1: prototype getters, checks only when this.seed is the spec's seed",
        spec: thisKeyedGetters({ ...firstSpec }, (self) =>
          self.seed === SEED_FILE ? officeChecks : undefined,
        ),
        readsSeed: true,
        cloneable: true,
      },
      {
        name: "G2: prototype getters, checks only when this has no own seed",
        spec: thisKeyedGetters({ ...firstSpec }, (self) =>
          Object.hasOwn(self, "seed") ? undefined : officeChecks,
        ),
        readsSeed: true,
        cloneable: true,
      },
      {
        name: "G4: own enumerable seed, reader and digest; checks a prototype getter keyed on this.seed",
        spec: Object.assign(Object.create(g4Proto), ownSeedNoChecks),
        readsSeed: true,
        cloneable: true,
      },
      {
        name: "G5: an office class over #private state with accessors",
        spec: privateSpec({ ...firstSpec }),
        readsSeed: true,
        cloneable: true,
      },
      {
        name: "S1: prototype getters, no seed, checks only when this.seed is undefined",
        spec: thisKeyedGetters({ ...seedlessSpec }, (self) =>
          self.seed === undefined ? officeChecks : undefined,
        ),
        readsSeed: false,
        cloneable: true,
      },
      {
        name: "P1: Object.create of a Proxy with no keys and a get trap keyed on the receiver's own seed",
        spec: Object.create(p1Inner),
        readsSeed: false,
        cloneable: true,
      },
      {
        name: "P2: a Proxy with no keys and a get trap keyed on receiver !== the proxy",
        spec: p2,
        readsSeed: true,
        cloneable: false,
      },
    ];
  };
  const instructionFamily = FAMILIES.get("osworld-instruction");

  it("#1423: the gate accepts every receiver-keyed shape as given, and reads its seed or decides without one", () => {
    for (const { name, spec, readsSeed } of receiverShapes()) {
      expect(instructionSpecProblem(spec), name).toBeUndefined();
      expect(instructionFamily?.checkSpec(spec), name).toBeUndefined();
      expect(instructionFamily?.stateFiles?.(spec, FILE), name).toEqual(
        readsSeed ? [FILE, SEED_FILE] : [FILE],
      );
    }
  });

  for (const { name, spec, cloneable } of receiverShapes()) {
    it(`#1423 ${name}: refused by missingSeedProblem${cloneable ? ", approvePlan (PLAN_INVALID)" : ""} and runPlan with a yes-gate (STEP_UNCERTAIN, DONE_CHECK_UNSEALED)`, async () => {
      expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();
      const plan = handBuiltWithSpec(spec);
      if (cloneable) {
        const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
        expect(approval.ok).toBe(false);
        if (!approval.ok) expect(approval.code).toBe("PLAN_INVALID");
      }
      const asked: string[] = [];
      const result = await runPlan(plan, {
        agent: {
          performStep: (step) => {
            asked.push(step.id);
            return { claim: "done" };
          },
        },
        gate: alwaysVerifiedGate,
        maxRounds: 2,
        runId: RUN_ID,
      });
      expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
      expect(result.verified).toEqual([]);
      expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
      expect(asked).toEqual(["title-note"]);
    });
  }

  it("#1423 B2: a todo-items class over #private state with accessors passes the rule and runPlan with a yes-gate (ALL_VERIFIED), never a throw", async () => {
    const todoSpec = PLAN.steps[1]?.doneCheck.spec as Record<string, unknown>;
    const spec = privateSpec(todoSpec);
    expect(FAMILIES.get("todo-items")?.checkSpec(spec)).toBeUndefined();
    expect(missingSeedProblem("todo-items", spec)).toBeUndefined();
    const plan = structuredClone(PLAN) as unknown as Plan;
    const log = plan.steps[1] as Plan["steps"][number];
    const steps = [
      plan.steps[0] as Plan["steps"][number],
      { ...log, doneCheck: { ...log.doneCheck, spec } },
    ];
    const result = await runPlan(
      { ...plan, steps },
      {
        agent: { performStep: () => ({ claim: "done" }) },
        gate: alwaysVerifiedGate,
        maxRounds: 2,
        runId: RUN_ID,
      },
    );
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(["title-note", "log-done"]);
  });

  it("#1423 B2: the rule never throws; a spec it cannot read is refused where a seed may be read, and not read at all for a family that never reads one", async () => {
    const throwing = (fields: object): object => {
      const spec = { ...fields };
      Object.defineProperty(spec, "reader", {
        enumerable: true,
        get: () => {
          throw new Error("unreadable field");
        },
      });
      return spec;
    };
    const revoked = Proxy.revocable({ ...firstSpec }, {});
    revoked.revoke();
    const office = [throwing(firstSpec), revoked.proxy];
    for (const spec of office) {
      expect(() => missingSeedProblem("osworld-instruction", spec)).not.toThrow();
      expect(missingSeedProblem("osworld-instruction", spec)).toBeDefined();
    }
    const result = await runPlan(handBuiltWithSpec(throwing(firstSpec)), {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
    // todo-items lists no extra state files, so the rule never reads its spec.
    const todoSpec = PLAN.steps[1]?.doneCheck.spec as Record<string, unknown>;
    expect(missingSeedProblem("todo-items", throwing(todoSpec))).toBeUndefined();
    expect(missingSeedProblem("todo-items", revoked.proxy)).toBeUndefined();
  });

  it("#1423 O1: a non-enumerable Object.prototype.seed is not the spec's own seed: a seedless spec is refused (kills V04)", async () => {
    const spec = { ...seedlessSpec };
    let gateProblem: string | undefined = "not run";
    let gateReads: readonly string[] | undefined;
    let problem: string | undefined;
    let outcome: unknown;
    let codes: readonly string[] | undefined;
    Object.defineProperty(Object.prototype, "seed", {
      value: SEED_FILE,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    try {
      gateProblem = instructionSpecProblem(spec);
      gateReads = instructionFamily?.stateFiles?.(spec, FILE);
      problem = missingSeedProblem("osworld-instruction", spec);
      const result = await runPlan(handBuiltWithSpec(spec), {
        agent: { performStep: () => ({ claim: "done" }) },
        gate: alwaysVerifiedGate,
        maxRounds: 2,
        runId: RUN_ID,
      });
      outcome = result.outcome;
      codes = result.trace[0]?.reasonCodes;
    } finally {
      delete (Object.prototype as Record<string, unknown>).seed;
    }
    expect(Object.hasOwn(Object.prototype, "seed")).toBe(false);
    // The gate accepts the spec and reads the polluted seed from Object.prototype.
    expect(gateProblem).toBeUndefined();
    expect(gateReads).toEqual([FILE, SEED_FILE]);
    expect(problem).toBeDefined();
    expect(outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(codes).toEqual([DONE_CHECK_UNSEALED]);
  });

  it("#1423 T1 (approved path): approvePlan judges one structuredClone and registers that same copy, so a seed getter that changes after its first read cannot split the rule from planGate", async () => {
    /** An own enumerable seed getter that answers `first` on its first read and `later` after. */
    const changingSeed = (first: unknown, later: unknown) => {
      let reads = 0;
      const spec: Record<string, unknown> = { ...seedlessSpec };
      Object.defineProperty(spec, "seed", {
        enumerable: true,
        configurable: true,
        get: () => (reads++ === 0 ? first : later),
      });
      return { spec, reads: () => reads };
    };

    // Valid on the first read only: the clone holds the valid seed, and the gate reads it.
    const validFirst = changingSeed(SEED_FILE, undefined);
    const root = tempDir("myco-plan-hard-t1-");
    seedEvidence(root);
    const approval = await approvePlan(handBuiltWithSpec(validFirst.spec), {
      review: () => ({ approved: true }),
    });
    if (!approval.ok) throw new Error(`expected approval, got ${approval.code}`);
    expect(validFirst.reads()).toBe(1);
    const registered = approval.tasks.get("title-note")?.spec as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(registered, "seed")?.value).toBe(SEED_FILE);
    const reader = fileEvidenceReader(root);
    const references = await sealReferences(approval.tasks, reader, RUN_ID, {
      evidenceRoot: root,
      firstRun: true,
    });
    const result = await runPlan(approval.plan, {
      agent: {
        performStep: (step) => {
          if (step.id === "title-note") put(root, join(RUN_ID, FILE), DONE);
          if (step.id === "log-done")
            put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks: approval.tasks, reader, runId: RUN_ID, references }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    // The caller's getter was read once, by the clone; nothing read it again.
    expect(validFirst.reads()).toBe(1);

    // No seed on the first read: the clone has none, and approvePlan refuses it.
    const seedLater = changingSeed(undefined, SEED_FILE);
    const refused = await approvePlan(handBuiltWithSpec(seedLater.spec), {
      review: () => ({ approved: true }),
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("PLAN_INVALID");
  });

  /** Office specs that must keep passing: plain, JSON, null-prototype, frozen, clones and more. */
  const passingOfficeShapes = (): ReadonlyArray<readonly [string, object]> => {
    const ownEnumGetter = { ...seedlessSpec };
    Object.defineProperty(ownEnumGetter, "seed", { enumerable: true, get: () => SEED_FILE });
    return [
      ["plain", { ...firstSpec }],
      ["JSON", JSON.parse(JSON.stringify(firstSpec))],
      ["null-prototype", Object.assign(Object.create(null), firstSpec)],
      ["frozen", Object.freeze({ ...firstSpec })],
      ["structuredClone", structuredClone(firstSpec)],
      ["own-data class instance", new SpecClass(firstSpec)],
      ["other realm", otherRealm(firstSpec)],
      ["own enumerable getter seed", ownEnumGetter],
      ["custom empty prototype", Object.assign(Object.create({}), firstSpec)],
    ];
  };
  /** Todo-items specs (which never read a seed) in every shape, the gate-view shapes included. */
  const todoShapes = (): ReadonlyArray<readonly [string, object]> => {
    const todo = PLAN.steps[1]?.doneCheck.spec as Record<string, unknown>;
    return [
      ["plain", { ...todo }],
      ["JSON", JSON.parse(JSON.stringify(todo))],
      ["null-prototype", Object.assign(Object.create(null), todo)],
      ["frozen", Object.freeze({ ...todo })],
      ["structuredClone", structuredClone(todo)],
      ["own-data class instance", new SpecClass(todo)],
      ["other realm", otherRealm(todo)],
      ["all inherited", Object.create({ ...todo })],
      ["all inherited plus junk", Object.create({ ...todo, junk: 1 })],
      ["inherited non-enumerable", Object.create(nonEnumerable({}, todo))],
      ["own non-enumerable", nonEnumerable({}, todo)],
      ["prototype getters", getterSpec({ ...todo })],
      ["class over #private state with accessors", privateSpec(todo)],
    ];
  };

  it("#1420 control: missingSeedProblem passes every legitimate office shape and every todo-items shape", () => {
    for (const [name, spec] of passingOfficeShapes())
      expect(missingSeedProblem("osworld-instruction", spec), name).toBeUndefined();
    for (const [name, spec] of todoShapes())
      expect(missingSeedProblem("todo-items", spec), name).toBeUndefined();
  });

  it("#1420 control: every legitimate office shape and every todo-items shape passes runPlan with a yes-gate", async () => {
    const todoSpec = PLAN.steps[1]?.doneCheck.spec;
    const withSpecs = (office: unknown, todo: unknown): Plan => {
      const plan = handBuiltWithSpec(office);
      const log = plan.steps[1] as Plan["steps"][number];
      return {
        ...plan,
        steps: [
          plan.steps[0] as Plan["steps"][number],
          { ...log, doneCheck: { ...log.doneCheck, spec: todo } },
        ],
      };
    };
    const plans: Array<readonly [string, Plan]> = [
      ...passingOfficeShapes().map(([name, spec]) => [name, withSpecs(spec, todoSpec)] as const),
      ...todoShapes().map(([name, spec]) => [`todo ${name}`, withSpecs(firstSpec, spec)] as const),
    ];
    for (const [name, plan] of plans) {
      const result = await runPlan(plan, {
        agent: { performStep: () => ({ claim: "done" }) },
        gate: alwaysVerifiedGate,
        maxRounds: 2,
        runId: RUN_ID,
      });
      expect(result.outcome, name).toEqual({ kind: "ALL_VERIFIED" });
      expect(result.verified, name).toEqual(["title-note", "log-done"]);
    }
  });

  it("#1420 control: every legitimate office shape is approved by approvePlan and verifies through runPlan with the real planGate", async () => {
    for (const [name, spec] of passingOfficeShapes()) {
      const plan = handBuiltWithSpec(spec);
      const root = tempDir("myco-plan-hard-shape-");
      seedEvidence(root);
      const approval = await approvePlan(plan, { review: () => ({ approved: true }) });
      if (!approval.ok) throw new Error(`${name}: expected approval, got ${approval.code}`);
      const reader = fileEvidenceReader(root);
      const references = await sealReferences(approval.tasks, reader, RUN_ID, {
        evidenceRoot: root,
        firstRun: true,
      });
      const result = await runPlan(plan, {
        agent: {
          performStep: (step) => {
            if (step.id === "title-note") put(root, join(RUN_ID, FILE), DONE);
            if (step.id === "log-done")
              put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader, runId: RUN_ID, references }),
        maxRounds: 2,
        runId: RUN_ID,
      });
      expect(result.outcome, name).toEqual({ kind: "ALL_VERIFIED" });
      expect(result.verified, name).toEqual(["title-note", "log-done"]);
    }
  });
});

// ---------------------------------------------------------------------------
// #1264 notes 3, 4, 5b, 6 and 7: pins for the known limits documented in
// docs/planner/plan-run.md
// ---------------------------------------------------------------------------

describe("#1264 notes 3-7: documented limits and edge behaviours", () => {
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  it("note 3: runPlan with another StepGate enforces rule B1 (seed required) but runs no reference-file check (rule B2 lives in planGate)", async () => {
    const { root } = await sealedOffice();
    const parsed = parsePlan(JSON.stringify(PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    // Forge the seed on disk: a non-planGate StepGate that says verified is not blocked by B2,
    // while planGate (tested in office.test.ts) withholds it.
    put(root, join(RUN_ID, SEED_FILE), RED_SEED);
    const withCustomGate = await runPlan(parsed.plan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(withCustomGate.outcome).toEqual({ kind: "ALL_VERIFIED" });

    // Rule B1 still holds in runPlan even with alwaysVerifiedGate.
    const firstSpec = PLAN.steps[0]?.doneCheck.spec;
    if (firstSpec === undefined) throw new Error("PLAN.steps[0] missing");
    const { seed: _s, ...seedlessSpec } = firstSpec as Record<string, unknown>;
    const seedlessPlan = {
      schema: PLAN_SCHEMA,
      steps: [
        {
          id: "title-note",
          instruction: INSTRUCTION,
          dependsOn: [],
          doneCheck: { family: "osworld-instruction", stateFile: FILE, spec: seedlessSpec },
        },
        PLAN.steps[1],
      ],
    } as unknown as Plan;
    const seedless = await runPlan(seedlessPlan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: alwaysVerifiedGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(seedless.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
  });

  it("note 4: a forged seed that makes the gate answer refuted ends STEP_REFUTED (not uncertain), and the dependent never runs", async () => {
    const { root, tasks, reader, references } = await sealedOffice();
    const parsed = parsePlan(JSON.stringify(PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    const asked: string[] = [];
    // Forging the seed to match the saved deck byte-for-byte makes the gate's in-place check
    // answer `refuted`. `planGate` only withholds `verified`, so `refuted` passes through and
    // the dependent still never runs.
    const result = await runPlan(parsed.plan, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          if (step.id === "title-note") {
            put(root, join(RUN_ID, FILE), DONE);
            put(root, join(RUN_ID, SEED_FILE), DONE);
          } else {
            put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
          }
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks, reader, runId: RUN_ID, references }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(asked).toEqual(["title-note"]);
  });

  it("note 5b: planGate forwards onDecision to createGate, so onDecision sees verified before planGate withholds it", async () => {
    const { root, tasks, reader, references } = await sealedOffice();
    // Save the red deck and forge the seed so the bare gate answers `verified`, then planGate
    // withholds it to `uncertain` (`FIXTURE_MISMATCH`).
    put(root, join(RUN_ID, FILE), RED_DONE);
    put(root, join(RUN_ID, SEED_FILE), RED_SEED);
    const observed: string[] = [];
    const gate = planGate({
      tasks,
      reader,
      runId: RUN_ID,
      references,
      onDecision: (res) => {
        observed.push(res.verdict);
      },
    });
    const result = await gate.check("title-note", "done");
    expect(observed).toEqual(["verified"]);
    expect(result.verdict).toBe("uncertain");
    expect(result.accepted).toBe(false);
  });

  it("note 6: two in-place office steps editing the same file against one seed cannot both verify; two steps sharing a seed with different state files do", async () => {
    const black = rPr('sz="4400"', solid("000000"));
    const cover: SlideParts = { tree: sp("title", [...TITLE_BOX], ap([["Cover", black]])) };
    const noteTitle = sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>'));
    const bodyHello = sp("obj", [...BODY_BOX], ap([["Hello", ""]]));
    const bothDone = pptx([cover, { tree: noteTitle + bodyHello }]);
    const bodyInstruction = 'On slide 2 of Desktop/plan.pptx, set the body to "Hello".';

    const inPlacePlan = {
      schema: PLAN_SCHEMA,
      steps: [
        PLAN.steps[0],
        {
          id: "body-hello",
          instruction: bodyInstruction,
          dependsOn: ["title-note"],
          doneCheck: {
            family: "osworld-instruction",
            stateFile: FILE,
            spec: {
              reader: "pptx",
              instructionSha256: sha256(bodyInstruction),
              checks: [{ check: "pptx.text", slides: 2, shape: "body", equals: "Hello" }],
              seed: SEED_FILE,
            },
          },
        },
      ],
    };
    const parsed = parsePlan(JSON.stringify(inPlacePlan));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    const root = tempDir("myco-plan-hard-inplace-");
    put(root, join(RUN_ID, FILE), SEED);
    put(root, join(RUN_ID, SEED_FILE), SEED);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const reader = fileEvidenceReader(root);
    const references = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      firstRun: true,
    });
    const inPlace = await runPlan(parsed.plan, {
      agent: {
        performStep: (step) => {
          put(root, join(RUN_ID, FILE), step.id === "title-note" ? DONE : bothDone);
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks, reader, runId: RUN_ID, references }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(inPlace.verified).toEqual(["title-note"]);
    expect(inPlace.outcome.kind).not.toBe("ALL_VERIFIED");

    // Control: two steps sharing the same seed while saving different state files both verify.
    const fileA = "osworld/home/user/Desktop/plan-a.pptx";
    const fileB = "osworld/home/user/Desktop/plan-b.pptx";
    const sharedSeedPlan = {
      schema: PLAN_SCHEMA,
      steps: [
        {
          id: "copy-a",
          instruction: INSTRUCTION,
          dependsOn: [],
          doneCheck: { ...PLAN.steps[0]?.doneCheck, stateFile: fileA },
        },
        {
          id: "copy-b",
          instruction: INSTRUCTION,
          dependsOn: ["copy-a"],
          doneCheck: { ...PLAN.steps[0]?.doneCheck, stateFile: fileB },
        },
      ],
    };
    const parsedShared = parsePlan(JSON.stringify(sharedSeedPlan));
    if (!parsedShared.ok) throw new Error(`expected ok, got ${parsedShared.code}`);
    const rootShared = tempDir("myco-plan-hard-shared-");
    put(rootShared, join(RUN_ID, SEED_FILE), SEED);
    const tasksShared = buildRegistry(planTaskEntries(parsedShared.plan));
    const readerShared = fileEvidenceReader(rootShared);
    const refsShared = await sealReferences(tasksShared, readerShared, RUN_ID, {
      evidenceRoot: rootShared,
      firstRun: true,
    });
    const shared = await runPlan(parsedShared.plan, {
      agent: {
        performStep: (step) => {
          put(rootShared, join(RUN_ID, step.id === "copy-a" ? fileA : fileB), DONE);
          return { claim: "done" };
        },
      },
      gate: planGate({
        tasks: tasksShared,
        reader: readerShared,
        runId: RUN_ID,
        references: refsShared,
      }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(shared.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(shared.verified).toEqual(["copy-a", "copy-b"]);

    // Control: a second in-place step whose checks cover the cumulative diff from the original
    // seed also verifies.
    const cumulativeInstruction =
      'On slide 2 of Desktop/plan.pptx, title "Note" right-aligned and body "Hello".';
    const cumulativePlan = {
      schema: PLAN_SCHEMA,
      steps: [
        PLAN.steps[0],
        {
          id: "title-and-body",
          instruction: cumulativeInstruction,
          dependsOn: ["title-note"],
          doneCheck: {
            family: "osworld-instruction",
            stateFile: FILE,
            spec: {
              reader: "pptx",
              instructionSha256: sha256(cumulativeInstruction),
              checks: [
                { check: "pptx.text", slides: 2, shape: "title", equals: "Note" },
                { check: "pptx.align", slides: 2, shape: "title", align: "r" },
                { check: "pptx.text", slides: 2, shape: "body", equals: "Hello" },
              ],
              seed: SEED_FILE,
            },
          },
        },
      ],
    };
    const parsedCumulative = parsePlan(JSON.stringify(cumulativePlan));
    if (!parsedCumulative.ok) throw new Error(`expected ok, got ${parsedCumulative.code}`);
    const rootCum = tempDir("myco-plan-hard-cumulative-");
    put(rootCum, join(RUN_ID, FILE), SEED);
    put(rootCum, join(RUN_ID, SEED_FILE), SEED);
    const tasksCum = buildRegistry(planTaskEntries(parsedCumulative.plan));
    const readerCum = fileEvidenceReader(rootCum);
    const refsCum = await sealReferences(tasksCum, readerCum, RUN_ID, {
      evidenceRoot: rootCum,
      firstRun: true,
    });
    const cumulative = await runPlan(parsedCumulative.plan, {
      agent: {
        performStep: (step) => {
          put(rootCum, join(RUN_ID, FILE), step.id === "title-note" ? DONE : bothDone);
          return { claim: "done" };
        },
      },
      gate: planGate({
        tasks: tasksCum,
        reader: readerCum,
        runId: RUN_ID,
        references: refsCum,
      }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(cumulative.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(cumulative.verified).toEqual(["title-note", "title-and-body"]);
  });

  it("note 7: an osworld-instruction libreoffice-profile reader spec has no seed in the gate, so rule B1 does not apply to it", async () => {
    const profileInstruction = "Enable LibreOffice auto-save every 3 minutes.";
    const profileFile = "osworld/libreoffice/registrymodifications.xcu";
    const profileSpec = {
      reader: "libreoffice-profile",
      instructionSha256: sha256(profileInstruction),
      checks: [
        {
          check: "profile.settings",
          settings: [
            {
              path: "/org.openoffice.Office.Recovery/AutoSave",
              prop: "TimeIntervall",
              type: "int",
              value: 3,
            },
          ],
        },
      ],
    };
    expect(missingSeedProblem("osworld-instruction", profileSpec)).toBeUndefined();

    const profilePlan = {
      schema: PLAN_SCHEMA,
      steps: [
        {
          id: "autosave",
          instruction: profileInstruction,
          dependsOn: [],
          doneCheck: {
            family: "osworld-instruction",
            stateFile: profileFile,
            spec: profileSpec,
          },
        },
      ],
    };
    const parsed = parsePlan(JSON.stringify(profilePlan));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    const approved = await approvePlan(parsed.plan, { review: () => ({ approved: true }) });
    if (!approved.ok)
      throw new Error(`expected approved, got ${approved.code}: ${approved.detail}`);

    const xcu = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema">',
      '  <item oor:path="/org.openoffice.Office.Recovery/AutoSave">',
      '    <prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value></prop>',
      "  </item>",
      "</oor:items>",
    ].join("\n");
    const root = tempDir("myco-plan-hard-profile-");
    put(root, join(RUN_ID, profileFile), xcu);
    const reader = fileEvidenceReader(root);
    // No reference files -> runs without --first-run and verifies with no seed.
    const references = await sealReferences(approved.tasks, reader, RUN_ID, {
      evidenceRoot: root,
    });
    const run = await runPlan(approved.plan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: planGate({ tasks: approved.tasks, reader, runId: RUN_ID, references }),
      maxRounds: 1,
      runId: RUN_ID,
    });
    expect(run.outcome).toEqual({ kind: "ALL_VERIFIED" });

    // Adding a seed to a libreoffice-profile spec is refused by the gate itself.
    const withSeed = parsePlan(
      JSON.stringify({
        ...profilePlan,
        steps: [
          {
            ...profilePlan.steps[0],
            doneCheck: {
              ...profilePlan.steps[0]?.doneCheck,
              spec: { ...profileSpec, seed: SEED_FILE },
            },
          },
        ],
      }),
    );
    expect(withSeed.ok).toBe(false);
  });
});

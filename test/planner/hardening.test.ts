/**
 * Track V planner hardening (#1266, #1279, #1264 notes 1 and 2). Every case drives the real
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
 * - #1264 notes 1 and 2: the gate-read rule refuses a result that does not show the seed read,
 *   and the fresh read after the gate catches a seed changed once the gate has decided.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  fileEvidenceReader,
} from "../../src/gate/gate.ts";
import {
  PLAN_RUN_EXIT,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  planRunProcess,
} from "../../src/planner/cli.ts";
import { parsePlan, planTaskEntries } from "../../src/planner/plan.ts";
import { planGate } from "../../src/planner/run.ts";
import {
  gateReadProblem,
  SEAL_STORE_ENV,
  SEALED_MARKER,
  sealReferences,
  sealRefusal,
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
    return readdirSync(store).filter((name) => !name.endsWith(".used.json"));
  } catch {
    return [];
  }
};

/** The used-run records in this test's store: one file per used run directory. */
const usedInStore = () => {
  try {
    return readdirSync(store).filter((name) => name.endsWith(".used.json"));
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
          expect(usedInStore()).toEqual([]);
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
    expect(usedInStore()).toHaveLength(1);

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
    expect(usedInStore()).toHaveLength(1);
  });

  it("control: --first-run itself writes exactly one first seal", async () => {
    const ws = workspace();
    expect((await planRun(ws)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(sealsInStore()).toHaveLength(1);
    expect(usedInStore()).toHaveLength(1);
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
});

describe("#1264 note 2: planGate's fresh read after the gate catches a seed changed once the gate decided", () => {
  /** A reader that serves the forged seed once `swapped` is set, and the disk before that. */
  function swappingReader(inner: EvidenceReader) {
    const state = { swapped: false };
    const reader: EvidenceReader = {
      describe: inner.describe,
      async read(runId, file) {
        if (state.swapped && file === SEED_FILE) return { ok: true, bytes: DONE };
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
        state.swapped = true;
      },
    });
    const result = await gate.check("title-note", "done");
    expect(state.swapped).toBe(true);
    expect(result.verdict).toBe("uncertain");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["FIXTURE_MISMATCH"]);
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
// #1292 (#1266 option 2): the seal store records every run directory as used
// ---------------------------------------------------------------------------

describe("#1292: the seal store records every run directory as used", () => {
  it("repro (sealReferences): a refused seal, marker removed by hand, then firstRun: true on the same directory is refused", async () => {
    const root = tempDir("myco-plan-1292-seal-");
    seedEvidence(root);
    const parsed = parsePlan(JSON.stringify(PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const reader = fileEvidenceReader(root);

    const first = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      store,
      firstRun: false,
    });
    expect(sealRefusal(first)).toMatchObject({ code: "FIXTURE_UNREADABLE" });

    // Remove the run-directory marker by hand; the seal store itself must still refuse firstRun.
    rmSync(join(root, RUN_ID, SEALED_MARKER), { force: true });

    const second = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      store,
      firstRun: true,
    });
    expect(sealRefusal(second)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    expect(sealsInStore().filter((name) => !name.endsWith(".used.json"))).toEqual([]);
  });

  it("repro (myco plan run): a refused seal, marker removed by hand, then --first-run on the same directory is refused before acting", async () => {
    const ws = workspace();
    const agentFile = redAgent(ws);
    const first = await planRun(ws, { agentFile, firstRun: false });
    expect(first.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(first.seen.agent).toEqual([]);

    // Remove the marker by hand and forge the seed/deck to verify the second guard stops it.
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
    put(ws.evidenceRoot, join(RUN_ID, SEED_FILE), RED_SEED);
    put(ws.evidenceRoot, join(RUN_ID, FILE), RED_SEED);

    const second = await planRun(ws, { agentFile, firstRun: true });
    expect(second.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(second.seen.agent).toEqual([]);
    const trace = JSON.parse(second.out);
    expect(trace.refusal).toMatchObject({ stage: "seal", code: "FIXTURE_UNREADABLE" });
    expect(trace.verified).toEqual([]);
    expect(sealsInStore()).toEqual([]);
    expect(usedInStore()).toHaveLength(1);
  });

  function officeTasks() {
    const parsed = parsePlan(JSON.stringify(PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    return buildRegistry(planTaskEntries(parsed.plan));
  }

  function noRefPlan() {
    return {
      schema: PLAN.schema,
      steps: [{ ...PLAN.steps[1], dependsOn: [] }],
    };
  }

  function noRefTasks() {
    const parsed = parsePlan(JSON.stringify(noRefPlan()));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
    return buildRegistry(planTaskEntries(parsed.plan));
  }

  it("a directory with a valid first seal, marker removed by hand, then --first-run is refused; a plain retry still verifies", async () => {
    const ws = workspace();
    const first = await planRun(ws, { firstRun: true });
    expect(first.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    // Reset deck to seed and delete the run-directory marker by hand.
    put(ws.evidenceRoot, join(RUN_ID, FILE), SEED);
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });

    const secondFirstRun = await planRun(ws, { firstRun: true });
    expect(secondFirstRun.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(secondFirstRun.seen.agent).toEqual([]);
    expect(secondFirstRun.err).not.toContain(ws.evidenceRoot);
    expect(secondFirstRun.err).not.toContain(store);

    // Normal retry without --first-run still verifies against the stored first seal.
    const retry = await planRun(ws, { firstRun: false });
    expect(retry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(retry.seen.agent).toEqual(["title-note", "log-done"]);
  });

  it("a directory with a refused --first-run (hard-linked seed, or symlink into store), marker and link removed, then --first-run is refused", async () => {
    // Case A: refused by checkReachable (hard-linked seed).
    const ws = workspace();
    const hardTarget = join(ws.evidenceRoot, RUN_ID, "osworld/home/user/Desktop/hard.pptx");
    put(ws.evidenceRoot, join(RUN_ID, "osworld/home/user/Desktop/hard.pptx"), SEED);
    const seedPath = join(ws.evidenceRoot, RUN_ID, SEED_FILE);
    rmSync(seedPath);
    linkSync(hardTarget, seedPath);

    const refusedHard = await planRun(ws, { firstRun: true });
    expect(refusedHard.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(refusedHard.seen.agent).toEqual([]);

    // Clean up the hard link and delete the marker, then retry --first-run.
    rmSync(hardTarget);
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
    const afterHard = await planRun(ws, { firstRun: true });
    expect(afterHard.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(afterHard.seen.agent).toEqual([]);

    // Case B: refused by linksIntoStore (symlink into store), via sealReferences.
    const linkStore = tempDir("myco-plan-1292-link-store-dir-");
    const root = tempDir("myco-plan-1292-link-store-");
    seedEvidence(root);
    const tasks = officeTasks();
    const reader = fileEvidenceReader(root);
    const linkInRun = join(root, RUN_ID, "osworld/home/user/link-to-store");
    symlinkSync(linkStore, linkInRun);

    const refusedLink = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      store: linkStore,
      firstRun: true,
    });
    expect(sealRefusal(refusedLink)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    expect(readdirSync(linkStore).filter((name) => !name.endsWith(".used.json"))).toEqual([]);

    // Remove both the symlink and the marker; a later firstRun: true is still refused.
    unlinkSync(linkInRun);
    rmSync(join(root, RUN_ID, SEALED_MARKER), { force: true });
    const afterLink = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      store: linkStore,
      firstRun: true,
    });
    expect(sealRefusal(afterLink)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    expect(readdirSync(linkStore).filter((name) => !name.endsWith(".used.json"))).toEqual([]);
  });

  it("a no-reference-file run records used in the store: marker deleted and seed forged, later --first-run is refused, while a plain no-ref retry still verifies", async () => {
    // End-to-end myco plan run: run 1 uses a no-reference plan, then worker forges seed and deletes marker.
    const ws = workspace(noRefPlan());
    put(
      ws.work,
      "agent-noref.json",
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: { "log-done": { claim: "done", writes: [STORE_WRITE] } },
      }),
    );
    const noRefAgent = join(ws.work, "agent-noref.json");
    const first = await planRun(ws, { agentFile: noRefAgent, firstRun: false });
    expect(first.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(sealsInStore()).toEqual([]);
    expect(usedInStore()).toHaveLength(1);

    // Control: a plain retry of the no-reference plan still verifies.
    put(ws.evidenceRoot, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
    const plainRetry = await planRun(ws, { agentFile: noRefAgent, firstRun: false });
    expect(plainRetry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    // Now forge the seed, delete the marker, and try --first-run with the office plan: refused!
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
    put(ws.evidenceRoot, join(RUN_ID, SEED_FILE), RED_SEED);
    put(ws.evidenceRoot, join(RUN_ID, FILE), RED_SEED);
    const forgedOffice = await planRun(ws, { agentFile: redAgent(ws), firstRun: true });
    expect(forgedOffice.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(forgedOffice.seen.agent).toEqual([]);
    expect(sealsInStore()).toEqual([]);

    // Direct sealReferences check for no-reference-file plan too.
    const root = tempDir("myco-plan-1292-noref-api-");
    seedEvidence(root);
    const reader = fileEvidenceReader(root);
    const apiFirst = await sealReferences(noRefTasks(), reader, RUN_ID, {
      evidenceRoot: root,
      store,
      firstRun: false,
    });
    expect(sealRefusal(apiFirst)).toBeUndefined();
    rmSync(join(root, RUN_ID, SEALED_MARKER), { force: true });
    const apiSecond = await sealReferences(officeTasks(), reader, RUN_ID, {
      evidenceRoot: root,
      store,
      firstRun: true,
    });
    expect(sealRefusal(apiSecond)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
  });

  it("marker never written (read-only runDir) or marker replaced still records used and refuses later --first-run", async () => {
    const root = tempDir("myco-plan-1292-nomarker-");
    seedEvidence(root);
    const runDir = join(root, RUN_ID);
    const tasks = officeTasks();
    const reader = fileEvidenceReader(root);

    // Make runDir read-only so SEALED_MARKER cannot be written on the first call.
    chmodSync(runDir, 0o555);
    try {
      const first = await sealReferences(tasks, reader, RUN_ID, {
        evidenceRoot: root,
        store,
        firstRun: true,
      });
      expect(sealRefusal(first)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    } finally {
      chmodSync(runDir, 0o755);
    }
    expect(exists(join(runDir, SEALED_MARKER))).toBe(false);

    // Now runDir is writable and has no marker; firstRun: true must still be refused via store.
    const second = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      store,
      firstRun: true,
    });
    expect(sealRefusal(second)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    expect(sealsInStore()).toEqual([]);

    // Replace the marker with an arbitrary file; still refused.
    writeFileSync(join(runDir, SEALED_MARKER), "forged marker\n");
    const third = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      store,
      firstRun: true,
    });
    expect(sealRefusal(third)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
  });

  it("symlink or alternate spelling pointing to the same real directory is refused via the same canonical key", async () => {
    const ws = workspace();
    const first = await planRun(ws, { firstRun: false });
    expect(first.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);

    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });

    // Alternate spelling of evidenceRoot (../<basename>) in myco plan run --first-run.
    const sub = join(ws.evidenceRoot, "sub");
    mkdirSync(sub);
    const altRoot = join(sub, "..");
    const altWs: Workspace = { ...ws, evidenceRoot: altRoot };
    const altRun = await planRun(altWs, { firstRun: true });
    expect(altRun.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(altRun.seen.agent).toEqual([]);

    // Symlinked evidenceRoot in myco plan run --first-run.
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
    const rootLink = join(ws.work, "evidence-link");
    symlinkSync(ws.evidenceRoot, rootLink);
    const linkedWs: Workspace = { ...ws, evidenceRoot: rootLink };
    const linkedRun = await planRun(linkedWs, { firstRun: true });
    expect(linkedRun.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(linkedRun.seen.agent).toEqual([]);

    // Symlinked run directory under another evidenceRoot via sealReferences.
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
    const otherRoot = tempDir("myco-plan-1292-symlink-root-");
    symlinkSync(join(ws.evidenceRoot, RUN_ID), join(otherRoot, RUN_ID));
    const symlinked = await sealReferences(officeTasks(), fileEvidenceReader(otherRoot), RUN_ID, {
      evidenceRoot: otherRoot,
      store,
      firstRun: true,
    });
    expect(sealRefusal(symlinked)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    expect(sealsInStore()).toEqual([]);
  });

  it("retry (without --first-run) on a directory that previously had only a refused seal stays refused", async () => {
    const ws = workspace();
    const first = await planRun(ws, { firstRun: false });
    expect(first.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);

    // Retry with marker kept.
    const retry1 = await planRun(ws, { firstRun: false });
    expect(retry1.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(retry1.seen.agent).toEqual([]);

    // Retry with marker removed.
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
    const retry2 = await planRun(ws, { firstRun: false });
    expect(retry2.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(retry2.seen.agent).toEqual([]);
    expect(sealsInStore()).toEqual([]);
  });

  it("store write/read failure or corrupt used record fails closed without leaking host paths", async () => {
    const tasks = officeTasks();

    // 1. Unwritable store (path traverses a regular file -> mkdirSync fails even as root).
    const blocker = join(tempDir("myco-plan-1292-badstore-"), "file");
    writeFileSync(blocker, "not a dir");
    const badStore = join(blocker, "seals");
    const root1 = tempDir("myco-plan-1292-unwritable-");
    seedEvidence(root1);
    const unwritable = await sealReferences(tasks, fileEvidenceReader(root1), RUN_ID, {
      evidenceRoot: root1,
      store: badStore,
      firstRun: true,
    });
    const unwritableRefusal = sealRefusal(unwritable);
    expect(unwritableRefusal).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    expect(unwritableRefusal?.detail).not.toContain(root1);
    expect(unwritableRefusal?.detail).not.toContain(badStore);

    // 2. Read-only store directory fails closed when a used record cannot be written,
    // including for a no-reference-file run (firstRun: false, now.size === 0).
    const roStore = tempDir("myco-plan-1292-rostore-");
    const root2 = tempDir("myco-plan-1292-ro-");
    seedEvidence(root2);
    chmodSync(roStore, 0o555);
    try {
      const roSeal = await sealReferences(tasks, fileEvidenceReader(root2), RUN_ID, {
        evidenceRoot: root2,
        store: roStore,
        firstRun: true,
      });
      const roRefusal = sealRefusal(roSeal);
      expect(roRefusal).toMatchObject({ code: "FIXTURE_UNREADABLE" });
      expect(roRefusal?.detail).not.toContain(root2);
      expect(roRefusal?.detail).not.toContain(roStore);

      const roNoRef = await sealReferences(noRefTasks(), fileEvidenceReader(root2), RUN_ID, {
        evidenceRoot: root2,
        store: roStore,
        firstRun: false,
      });
      expect(sealRefusal(roNoRef)).toMatchObject({ code: "FIXTURE_UNREADABLE" });
    } finally {
      chmodSync(roStore, 0o755);
    }

    // 3. Corrupt, wrong-runDir, directory, and symlinked used records fail closed on both
    // firstRun and retry (including on a directory that already has a valid first seal).
    const makeUsedPath = (root: string) => {
      const key = createHash("sha256")
        .update(realpathSync(join(root, RUN_ID)))
        .digest("hex");
      return join(store, `${key}.used.json`);
    };

    const cases: Array<[string, (usedPath: string, realRunDir: string) => void]> = [
      ["corrupt JSON", (p) => writeFileSync(p, "{not json")],
      [
        "wrong runDir",
        (p) =>
          writeFileSync(
            p,
            JSON.stringify({ schema: "myco.planner.used-run/1", runDir: "/elsewhere" }),
          ),
      ],
      [
        "wrong schema",
        (p) =>
          writeFileSync(
            p,
            JSON.stringify({ schema: "myco.planner.used-run/99", runDir: "/whatever" }),
          ),
      ],
      ["directory", (p) => mkdirSync(p)],
      [
        "symlink to valid used JSON",
        (p, realRunDir) => {
          const target = join(tempDir("myco-plan-1292-symtarget-"), "used.json");
          writeFileSync(
            target,
            JSON.stringify({ schema: "myco.planner.used-run/1", runDir: realRunDir }),
          );
          symlinkSync(target, p);
        },
      ],
    ];

    for (const [label, corrupt] of cases) {
      const root = tempDir("myco-plan-1292-corrupt-");
      seedEvidence(root);
      const reader = fileEvidenceReader(root);
      // Seal validly first so retry (firstRun: false) would otherwise succeed.
      const valid = await sealReferences(tasks, reader, RUN_ID, {
        evidenceRoot: root,
        store,
        firstRun: true,
      });
      expect(sealRefusal(valid), label).toBeUndefined();

      const usedPath = makeUsedPath(root);
      rmSync(usedPath, { recursive: true, force: true });
      corrupt(usedPath, realpathSync(join(root, RUN_ID)));

      for (const firstRun of [true, false]) {
        rmSync(join(root, RUN_ID, SEALED_MARKER), { force: true });
        const seal = await sealReferences(tasks, reader, RUN_ID, {
          evidenceRoot: root,
          store,
          firstRun,
        });
        const refusal = sealRefusal(seal);
        expect(refusal, `${label} firstRun=${firstRun}`).toMatchObject({
          code: "FIXTURE_UNREADABLE",
        });
        expect(refusal?.detail).not.toContain(root);
        expect(refusal?.detail).not.toContain(store);
      }
    }
  });
});

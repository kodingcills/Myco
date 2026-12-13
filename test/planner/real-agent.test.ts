/**
 * Track V (#1224): `myco plan run --agent real`, the real-agent adapter, driven ONLY by replayed
 * agent traces (`myco.planner.agent-trace/1`). Each trace is a recording of a computer-use
 * agent's turns: its raw model replies, and for each action the desktop's outcome and the files
 * it saved. The runs go through operator approval and the REAL gate over a temp evidence root,
 * as the scripted-agent office tests do. No model call, no network, no key.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Action } from "../../src/baseline/index.ts";
import { landWrites, scriptedAgent } from "../../src/planner/agents.ts";
import { PLAN_RUN_EXIT, type PlanRunHooks, planRunMain } from "../../src/planner/cli.ts";
import {
  decisionFromReply,
  parseAgentTrace,
  REAL_AGENT_STEP_BUDGET,
  REPLAY_SCREENSHOT,
  RealAgentRefused,
  realAgent,
  replayBackend,
} from "../../src/planner/real-agent.ts";
import {
  DONE,
  FILE,
  INSTRUCTION,
  LOG_INSTRUCTION,
  PLAN,
  put,
  putFixtures,
  RUN_ID,
  SCRIPTED_SCENARIOS,
  SEED,
  SEED_FILE,
  scriptedRunTrace,
  seedEvidence,
} from "./office-plan.ts";

// ---------------------------------------------------------------------------
// No live call: any network request from this file's runs is recorded and refused.
// ---------------------------------------------------------------------------

const network = vi.fn(() => {
  throw new Error("network access in a replay test");
});
vi.stubGlobal("fetch", network);
for (const name of ["ANTHROPIC_API_KEY", "MYCO_ANTHROPIC_KEY_FILE"]) delete process.env[name];

const SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-real-seals-"));
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;

afterAll(() => {
  rmSync(SEAL_STORE, { recursive: true, force: true });
  // Every replayed run in this file, passing or failing, made no request.
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// The office plan (title slide 2 "Note", then log it) lives in `office-plan.ts`.

// ---------------------------------------------------------------------------
// Recorded turns, as a computer-use agent's model replied and the desktop answered
// ---------------------------------------------------------------------------

interface Turn {
  reply: string;
  outcome?: string;
  writes?: { to: string; from: string }[];
}

const act = (tool: string, args: Record<string, unknown>, writes: Turn["writes"] = []): Turn => ({
  reply: JSON.stringify({ tool, arguments: args }),
  outcome: "delivered",
  writes,
});
const claim = (what: "done" | "failure"): Turn => ({ reply: JSON.stringify({ claim: what }) });

/** Click the title, type "Note", right-align it, save: the save lands the deck. */
const EDIT_TURNS: Turn[] = [
  act("click", { x: 480, y: 120 }),
  act("type_text", { x: 480, y: 120, text: "Note" }),
  act("press_key", { x: 480, y: 120, key: "ctrl+r" }),
  act("press_key", { x: 480, y: 120, key: "ctrl+s" }, [{ to: FILE, from: "fixtures/done.pptx" }]),
];
const LOG_TURNS: Turn[] = [
  act("press_key", { x: 10, y: 10, key: "ctrl+s" }, [
    { to: "store.json", from: "fixtures/store.done.json" },
  ]),
  claim("done"),
];

interface Workspace {
  readonly planFile: string;
  readonly traceFile: string;
  /** The agent script, when `workspace` was given one. */
  readonly scriptFile: string;
  readonly evidenceRoot: string;
  readonly out: string;
}

/** A recorded agent trace for the plan, with its fixtures, and a fresh evidence root. */
function workspace(
  titleTurns: readonly Turn[],
  over: {
    agent?: unknown;
    titleInstruction?: string;
    raw?: string;
    /** Replaces the trace's whole `steps` object. */
    steps?: unknown;
    /** Writes `agent.json`, a valid agent script with these writes per step. */
    script?: Record<string, { to: string; from: string }[]>;
  } = {},
): Workspace {
  const work = tempDir("myco-plan-real-");
  put(work, "plan.json", JSON.stringify(PLAN));
  putFixtures(work);
  put(work, "fixtures/seed.pptx", SEED);
  put(
    work,
    "trace.json",
    over.raw ??
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: over.agent ?? { kind: KIND, model: MODEL },
        steps: over.steps ?? {
          "title-note": { instruction: over.titleInstruction ?? INSTRUCTION, turns: titleTurns },
          "log-done": { instruction: LOG_INSTRUCTION, turns: LOG_TURNS },
        },
      }),
  );
  if (over.script !== undefined)
    put(
      work,
      "agent.json",
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: Object.fromEntries(
          Object.entries(over.script).map(([id, writes]) => [id, { claim: "done", writes }]),
        ),
      }),
    );
  const evidenceRoot = tempDir("myco-plan-real-evidence-");
  seedEvidence(evidenceRoot);
  return {
    planFile: join(work, "plan.json"),
    traceFile: join(work, "trace.json"),
    scriptFile: join(work, "agent.json"),
    evidenceRoot,
    out: tempDir("myco-plan-real-out-"),
  };
}

let traces = 0;

/** `myco plan run --agent real` on `ws`, replaying its trace. */
async function replay(
  ws: Workspace,
  {
    firstRun = true,
    agentArgs = [
      "--agent",
      "real",
      "--agent-kind",
      KIND,
      "--model",
      MODEL,
      "--replay",
      ws.traceFile,
    ],
  }: { firstRun?: boolean; agentArgs?: readonly string[] } = {},
) {
  const seen = { agent: [] as string[], gate: [] as string[], registered: [] as string[] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: (ids) => seen.registered.push(...ids),
  };
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  let out = "";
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
    ...(firstRun ? ["--first-run"] : []),
  ];
  const code = await planRunMain(argv, { out: (t) => (out += t), err: () => {} }, hooks);
  return { code, trace: out === "" ? null : JSON.parse(out), seen, traceFile };
}

const onDisk = (ws: Workspace, rel: string) =>
  new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, rel)));

// ---------------------------------------------------------------------------

describe("a replayed real-agent trace through the real gate", () => {
  it("a correct office edit: ALL_VERIFIED, the dependent runs, and the trace names the replayed agent", async () => {
    const ws = workspace([...EDIT_TURNS, claim("done")]);
    const { code, trace, seen } = await replay(ws);
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.verified).toEqual(["title-note", "log-done"]);
    expect(trace.rounds.map((r: { claim: string }) => r.claim)).toEqual(["done", "done"]);
    expect(trace.agent).toEqual({ adapter: "real", kind: KIND, model: MODEL, mode: "replay" });
    expect(seen.agent).toEqual(["title-note", "log-done"]);
    expect(seen.gate).toEqual(["title-note", "log-done"]);
    expect(onDisk(ws, FILE)).toEqual(DONE);
    expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
  });

  it("the same trace on the same starting state gives a byte-identical run trace", async () => {
    const a = await replay(workspace([...EDIT_TURNS, claim("done")]));
    const b = await replay(workspace([...EDIT_TURNS, claim("done")]));
    expect(a.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readFileSync(a.traceFile).equals(readFileSync(b.traceFile))).toBe(true);
  });

  it("the agent claims done without the edit: STEP_REFUTED, and the dependent never runs", async () => {
    const ws = workspace([act("click", { x: 480, y: 120 }), claim("done")]);
    const { code, trace, seen } = await replay(ws);
    expect(code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "title-note" });
    expect(trace.rounds).toHaveLength(1);
    expect(trace.rounds[0]).toMatchObject({ claim: "done", verdict: "refuted", unlocked: false });
    expect(trace.verified).toEqual([]);
    expect(seen.agent).toEqual(["title-note"]);
  });

  it("the claim decides nothing either way: the edit made and a failure claimed is still verified", async () => {
    const { code, trace } = await replay(workspace([...EDIT_TURNS, claim("failure")]));
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.rounds[0]).toMatchObject({ claim: "failure", verdict: "verified" });
  });
});

describe("the adapter's writes stay under slice 4's write guard", () => {
  const forbidden: [string, string][] = [
    ["the sealed seed", SEED_FILE],
    ["the sealed seed, in other letter case", SEED_FILE.toUpperCase()],
    ["another step's registered file", "store.json"],
  ];

  it.each(forbidden)(
    "a save that also writes %s is refused: not verified, nothing of that save lands, no gate call, no dependent",
    async (_name, to) => {
      const ws = workspace([
        act("click", { x: 480, y: 120 }),
        act("press_key", { x: 480, y: 120, key: "ctrl+s" }, [
          { to: FILE, from: "fixtures/done.pptx" },
          { to, from: "fixtures/done.pptx" },
        ]),
        claim("done"),
      ]);
      const { code, trace, seen } = await replay(ws);
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(trace.verified).toEqual([]);
      expect(trace.rounds).toEqual([]);
      expect(seen.agent).toEqual(["title-note"]);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      expect(JSON.parse(readFileSync(join(ws.evidenceRoot, RUN_ID, "store.json"), "utf8"))).toEqual(
        {
          items: [],
        },
      );
    },
  );

  it("a retry after a refused seed write, on the same run directory, verifies against the first seal", async () => {
    const forging = workspace([
      act("press_key", { x: 480, y: 120, key: "ctrl+s" }, [
        { to: SEED_FILE, from: "fixtures/done.pptx" },
      ]),
      claim("done"),
    ]);
    expect((await replay(forging)).code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    const honest = workspace([...EDIT_TURNS, claim("done")]);
    const retry = await replay(
      { ...honest, evidenceRoot: forging.evidenceRoot },
      { firstRun: false },
    );
    expect(retry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });
});

describe("a trace the agent did not finish ends the run AGENT_FAILED, before the gate", () => {
  const cases: [string, Turn[], { titleInstruction?: string }][] = [
    [
      "a reply that is no decision",
      [act("click", { x: 1, y: 1 }), { reply: "I think I am done" }],
      {},
    ],
    ["a trace that runs out of turns", [act("click", { x: 1, y: 1 })], {}],
    [
      "an action the desktop refused",
      [{ ...act("click", { x: 1, y: 1 }), outcome: "routing-refused" }, claim("done")],
      {},
    ],
    [
      "a turn budget spent without a claim",
      Array.from({ length: 31 }, () => act("click", { x: 1, y: 1 })),
      {},
    ],
    [
      "a trace recorded for another instruction",
      [claim("done")],
      { titleInstruction: "Something else." },
    ],
  ];

  it.each(cases)("%s", async (_name, turns, over) => {
    const { code, trace, seen } = await replay(workspace(turns, over));
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(seen.gate).toEqual([]);
  });
});

describe("--agent real is explicit, and its trace is checked before anything runs", () => {
  const bad = (ws: Workspace): [string, readonly string[]][] => [
    ["no --replay", ["--agent", "real", "--agent-kind", KIND, "--model", MODEL]],
    ["no --model", ["--agent", "real", "--agent-kind", KIND, "--replay", ws.traceFile]],
    ["no --agent-kind", ["--agent", "real", "--model", MODEL, "--replay", ws.traceFile]],
    [
      "an unknown agent kind",
      ["--agent", "real", "--agent-kind", "hcu", "--model", MODEL, "--replay", ws.traceFile],
    ],
    [
      "a model other than the recorded one",
      ["--agent", "real", "--agent-kind", KIND, "--model", "other-model", "--replay", ws.traceFile],
    ],
    [
      "real with a colon",
      ["--agent", "real:x", "--agent-kind", KIND, "--model", MODEL, "--replay", ws.traceFile],
    ],
    [
      "--replay with the scripted agent",
      ["--agent", `scripted:${ws.traceFile}`, "--replay", ws.traceFile],
    ],
    [
      "the real flags with no --agent",
      ["--agent-kind", KIND, "--model", MODEL, "--replay", ws.traceFile],
    ],
  ];

  it("a bad invocation exits USAGE (3): nothing performed, no trace written", async () => {
    const ws = workspace([...EDIT_TURNS, claim("done")]);
    for (const [name, agentArgs] of bad(ws)) {
      const r = await replay(ws, { agentArgs });
      expect(r.code, name).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace, name).toBeNull();
      expect(r.seen.agent, name).toEqual([]);
    }
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  const traces: [string, Partial<Parameters<typeof workspace>[1]>, Turn[]][] = [
    [
      "another schema",
      { raw: '{"schema":"myco.planner.agent-trace/2","agent":{},"steps":{}}' },
      [],
    ],
    ["a repeated key", { raw: '{"schema":"myco.planner.agent-trace/1","schema":"x"}' }, []],
    [
      "an agent kind that is not a real agent kind",
      { agent: { kind: "scripted", model: MODEL } },
      [],
    ],
    [
      "a write outside the run",
      {},
      [act("click", { x: 1, y: 1 }, [{ to: "../x", from: "fixtures/done.pptx" }])],
    ],
    [
      "a missing fixture",
      {},
      [act("click", { x: 1, y: 1 }, [{ to: FILE, from: "fixtures/nope" }])],
    ],
    ["a claim that carries writes", {}, [{ ...claim("done"), outcome: "delivered", writes: [] }]],
    ["an action without its outcome", {}, [{ reply: act("click", { x: 1, y: 1 }).reply }]],
    ["a turn after the claim", {}, [claim("done"), act("click", { x: 1, y: 1 })]],
  ];

  it.each(traces)(
    "a trace with %s is refused at load: USAGE, nothing performed",
    async (_n, over, turns) => {
      const ws = workspace(turns.length > 0 ? turns : [claim("done")], over);
      const r = await replay(ws);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.seen.agent).toEqual([]);
    },
  );

  // Round 2, blocker 4: every level of the trace is strict.
  const withField = (level: "top" | "agent" | "step" | "turn" | "write") => {
    const write: Record<string, unknown> = { to: FILE, from: "fixtures/done.pptx" };
    const turn: Record<string, unknown> = {
      ...act("press_key", { x: 1, y: 1, key: "ctrl+s" }),
      writes: [write],
    };
    const step: Record<string, unknown> = {
      instruction: INSTRUCTION,
      turns: [turn, claim("done")],
    };
    const agent: Record<string, unknown> = { kind: KIND, model: MODEL };
    const top: Record<string, unknown> = {
      schema: "myco.planner.agent-trace/1",
      agent,
      steps: { "title-note": step, "log-done": { instruction: LOG_INSTRUCTION, turns: LOG_TURNS } },
    };
    ({ top, agent, step, turn, write })[level].extra = 1;
    return JSON.stringify(top);
  };

  it.each(["top", "agent", "step", "turn", "write"] as const)(
    "a trace with an unknown field at the %s level is refused at load: USAGE, nothing performed",
    async (level) => {
      // The same trace without the field replays to ALL_VERIFIED, so the field is the only reason.
      const control = workspace([], { raw: withField(level).replace(',"extra":1', "") });
      expect((await replay(control)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const ws = workspace([], { raw: withField(level) });
      const r = await replay(ws);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace).toBeNull();
      expect(r.seen.agent).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    },
  );

  // Round 2, blocker 2: the stray real flags beside a VALID script, so the flag is the only reason.
  it.each([
    ["--replay", (ws: Workspace) => ["--replay", ws.traceFile]],
    ["--model", () => ["--model", MODEL]],
    ["--agent-kind", () => ["--agent-kind", KIND]],
  ] as const)(
    "%s beside a valid scripted agent is USAGE (3): nothing performed, no trace",
    async (_flag, stray) => {
      const ws = workspace([], { script: SCRIPTED_SCENARIOS.verified });
      const scripted = ["--agent", `scripted:${ws.scriptFile}`];
      const r = await replay(ws, { agentArgs: [...scripted, ...stray(ws)] });
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace).toBeNull();
      expect(r.seen.agent).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      // Control: the same script without the stray flag runs and verifies.
      const ok = await replay(ws, { agentArgs: scripted });
      expect(ok.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(ok.trace.agent).toBeUndefined();
    },
  );

  // Round 2, blocker 7: a trace recorded for another plan.
  it("a trace that names a step the plan does not have is USAGE (3): nothing registered or performed, no trace", async () => {
    const steps = {
      "title-note": { instruction: INSTRUCTION, turns: [...EDIT_TURNS, claim("done")] },
      "log-done": { instruction: LOG_INSTRUCTION, turns: LOG_TURNS },
      "not-in-plan": { instruction: "Something else.", turns: [claim("done")] },
    };
    const ws = workspace([], { steps });
    const r = await replay(ws);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.trace).toBeNull();
    expect(existsSync(r.traceFile)).toBe(false);
    expect(r.seen.agent).toEqual([]);
    expect(r.seen.gate).toEqual([]);
    expect(r.seen.registered).toEqual([]);
    expect(onDisk(ws, FILE)).toEqual(SEED);
    // Control: the same trace without the extra step verifies.
    const { "not-in-plan": _extra, ...planSteps } = steps;
    expect((await replay(workspace([], { steps: planSteps }))).code).toBe(
      PLAN_RUN_EXIT.ALL_VERIFIED,
    );
  });

  it("array-wrapped or empty trace steps fail closed", async () => {
    // An array is refused at load; an empty object holds no plan step, so the first step fails.
    const arrayed = await replay(workspace([], { steps: [] }));
    expect(arrayed.code).toBe(PLAN_RUN_EXIT.USAGE);
    const empty = await replay(workspace([], { steps: {} }));
    expect(empty.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(empty.seen.gate).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 2
// ---------------------------------------------------------------------------

describe("the trace has no entry for the step (blocker 5)", () => {
  it("no entry for the first step: AGENT_FAILED at it, no gate call, nothing written", async () => {
    const ws = workspace([], {
      steps: { "log-done": { instruction: LOG_INSTRUCTION, turns: LOG_TURNS } },
    });
    const { code, trace, seen } = await replay(ws);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(seen.agent).toEqual(["title-note"]);
    expect(seen.gate).toEqual([]);
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  it("no entry for the dependent step: the first verifies, then AGENT_FAILED at the dependent before the gate", async () => {
    const ws = workspace([], {
      steps: { "title-note": { instruction: INSTRUCTION, turns: [...EDIT_TURNS, claim("done")] } },
    });
    const { code, trace, seen } = await replay(ws);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "log-done" });
    expect(trace.verified).toEqual(["title-note"]);
    expect(seen.gate).toEqual(["title-note"]);
  });
});

describe("the turn budget is exactly 30 acting turns (blocker 3)", () => {
  /** `actions` acting turns, the last of which saves the edited deck, then a claim. */
  const turns = (actions: number): Turn[] => [
    ...Array.from({ length: actions - 1 }, () => act("click", { x: 480, y: 120 })),
    act("press_key", { x: 480, y: 120, key: "ctrl+s" }, [{ to: FILE, from: "fixtures/done.pptx" }]),
    claim("done"),
  ];

  it("the budget is the C1 budget, 30", () => {
    expect(REAL_AGENT_STEP_BUDGET).toBe(30);
  });

  it("29 actions then a claim (30 turns) reaches the gate and verifies", async () => {
    const { code, seen } = await replay(workspace(turns(29)));
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(seen.gate).toEqual(["title-note", "log-done"]);
  });

  it("30 actions then a claim (31 turns) is AGENT_FAILED at the budget: the claim is never read, no gate call", async () => {
    const { code, trace, seen } = await replay(workspace(turns(30)));
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(seen.gate).toEqual([]);
  });

  it("the reason is the turn budget, not a trace that ran out", async () => {
    const trace = parseAgentTrace(
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: { kind: KIND, model: MODEL },
        steps: { "title-note": { instruction: INSTRUCTION, turns: turns(30) } },
      }),
      () => DONE,
    );
    const evidenceRoot = tempDir("myco-plan-real-budget-");
    const agent = realAgent(replayBackend(trace), evidenceRoot, RUN_ID);
    const run = Promise.resolve(agent.performStep({ id: "title-note", instruction: INSTRUCTION }));
    await expect(run).rejects.toThrow(RealAgentRefused);
    await expect(run).rejects.toThrow("the step spent its turn budget without a claim");
  });
});

describe("a scripted run's trace is unchanged from main (blocker 6)", () => {
  const pinned: {
    scenarios: Record<string, { exit: number; bytes: number; sha256: string; stderr: string }>;
  } = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "scripted-run-trace.json"), "utf8"),
  );

  it("the pinned scenarios are the scenarios this file runs", () => {
    expect(Object.keys(pinned.scenarios).sort()).toEqual(Object.keys(SCRIPTED_SCENARIOS).sort());
  });

  it.each(Object.keys(SCRIPTED_SCENARIOS))(
    "%s: exit code, trace bytes and stderr equal the run recorded from origin/main",
    async (name) => {
      const want = pinned.scenarios[name];
      const got = await scriptedRunTrace(planRunMain, name);
      expect(got.code).toBe(want?.exit);
      expect(got.trace.length).toBe(want?.bytes);
      expect(sha256(got.trace)).toBe(want?.sha256);
      expect(got.out).toBe(got.trace.toString("utf8"));
      expect(got.err).toBe(want?.stderr);
      expect(JSON.parse(got.out).agent).toBeUndefined();
    },
  );
});

// ---------------------------------------------------------------------------
// Blocker 1: a write through a symbolic link in the run directory
// ---------------------------------------------------------------------------

type StepWrites = Record<string, { to: string; from: string }[]>;
type AgentName = "real" | "scripted";

/**
 * A workspace whose recorded real agent and agent script both perform `writes` (one save per
 * step, then `done`), after `setup` has altered the run directory; then a run with `agent`.
 */
async function runWith(agent: AgentName, writes: StepWrites, setup: (runDir: string) => void) {
  const trace = Object.fromEntries(
    Object.entries(writes).map(([id, w]) => [
      id,
      {
        instruction: id === "title-note" ? INSTRUCTION : LOG_INSTRUCTION,
        turns: [act("press_key", { x: 480, y: 120, key: "ctrl+s" }, w), claim("done")],
      },
    ]),
  );
  const ws = workspace([], { steps: trace, script: writes });
  setup(join(ws.evidenceRoot, RUN_ID));
  const agentArgs =
    agent === "scripted"
      ? ["--agent", `scripted:${ws.scriptFile}`]
      : ["--agent", "real", "--agent-kind", KIND, "--model", MODEL, "--replay", ws.traceFile];
  return { ws, ...(await replay(ws, { agentArgs })) };
}

const DECK_SAVE = { to: FILE, from: "fixtures/done.pptx" };
const STORE_SAVE = { to: "store.json", from: "fixtures/store.done.json" };
const aliasRun = (runDir: string) => symlinkSync(".", join(runDir, "alias"));
const storeOnDisk = (ws: Workspace) =>
  JSON.parse(readFileSync(join(ws.evidenceRoot, RUN_ID, "store.json"), "utf8"));

describe.each(["real", "scripted"] as const)(
  "the %s agent's writes land only where their path says, all or nothing: no write through a symbolic link in the run directory",
  (agent) => {
    it("the verifier's case 1: log-done saves store.json and alias/<the deck> with seed bytes: refused, the verified deck stays, nothing of that save lands", async () => {
      const { ws, code, trace, seen } = await runWith(
        agent,
        {
          "title-note": [DECK_SAVE],
          "log-done": [STORE_SAVE, { to: `alias/${FILE}`, from: "fixtures/seed.pptx" }],
        },
        aliasRun,
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "log-done" });
      expect(trace.verified).toEqual(["title-note"]);
      expect(seen.gate).toEqual(["title-note"]);
      expect(onDisk(ws, FILE)).toEqual(DONE);
      expect(storeOnDisk(ws)).toEqual({ items: [] });
    });

    it("the verifier's case 2: title-note saves the deck and alias/store.json (another step's file): refused, nothing lands", async () => {
      const { ws, code, trace, seen } = await runWith(
        agent,
        {
          "title-note": [DECK_SAVE, { to: "alias/store.json", from: "fixtures/store.done.json" }],
          "log-done": [],
        },
        aliasRun,
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      expect(storeOnDisk(ws)).toEqual({ items: [] });
    });

    it("the verifier's case 3: title-note saves the deck and alias/<the seed>: refused, the sealed seed is untouched, nothing lands", async () => {
      const { ws, code, trace, seen } = await runWith(
        agent,
        {
          "title-note": [DECK_SAVE, { to: `alias/${SEED_FILE}`, from: "fixtures/done.pptx" }],
          "log-done": [STORE_SAVE],
        },
        aliasRun,
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    });

    it("a symlinked intermediate directory (desk -> the seed's folder): refused, the seed is untouched", async () => {
      const { ws, code, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE, { to: "desk/plan.pptx", from: "fixtures/done.pptx" }] },
        (runDir) =>
          symlinkSync(join("osworld", "seed", "home", "user", "Desktop"), join(runDir, "desk")),
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    });

    it("the step's own file is itself a link to the seed: an honest save is refused, the seed is untouched", async () => {
      const { ws, code, seen } = await runWith(agent, { "title-note": [DECK_SAVE] }, (runDir) => {
        rmSync(join(runDir, FILE));
        symlinkSync(join(runDir, SEED_FILE), join(runDir, FILE));
      });
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
    });

    it("a dangling link pointing outside the run: refused, nothing is created outside", async () => {
      const outside = join(tempDir("myco-plan-real-outside-"), "planted.txt");
      const { code, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE, { to: "notes.txt", from: "fixtures/done.pptx" }] },
        (runDir) => symlinkSync(outside, join(runDir, "notes.txt")),
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(seen.gate).toEqual([]);
      expect(existsSync(outside)).toBe(false);
    });

    it("another step's file hard-linked to the deck: each save replaces its own entry, so log-done's save does not revert the verified deck", async () => {
      const { ws, code } = await runWith(
        agent,
        { "title-note": [DECK_SAVE], "log-done": [STORE_SAVE] },
        (runDir) => {
          rmSync(join(runDir, "store.json"));
          linkSync(join(runDir, FILE), join(runDir, "store.json"));
        },
      );
      expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(onDisk(ws, FILE)).toEqual(DONE);
      expect(storeOnDisk(ws)).toEqual({ items: ["deck updated"] });
    });

    // Since #1266 N1 a refused seal stops the run before the worker acts, so nothing is saved
    // at all. Landing a save over a hard-linked file (replaced, never written through) is
    // covered by the case above, where the link is between two of the run's own files.
    it("the step file hard-linked to the seed: the seal refuses the run (uncertain) before the worker acts, and nothing writes through to the seed", async () => {
      const { ws, code, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE], "log-done": [STORE_SAVE] },
        (runDir) => {
          rmSync(join(runDir, FILE));
          linkSync(join(runDir, SEED_FILE), join(runDir, FILE));
        },
      );
      expect(code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
      expect(seen.agent).toEqual([]);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
    });

    it("without any link, the same saves verify (control)", async () => {
      const { code } = await runWith(
        agent,
        { "title-note": [DECK_SAVE], "log-done": [STORE_SAVE] },
        () => {},
      );
      expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    });

    // Root ignores the folder's mode, so the staging would not fail there.
    // #1327 round 3, R2-1: was `expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED)`. The read-only
    // folder makes the host refuse the staging write (EACCES): a host filesystem error, so a
    // harness fault (`host-landing-io`, exit 11, no outcome), never an agent outcome (CLAUDE.md
    // section 6). "Nothing lands and nothing staged is left" is kept unchanged.
    it.skipIf(process.getuid?.() === 0)(
      "an I/O failure while staging (a read-only folder): HARNESS_HALT (host-landing-io), nothing lands and nothing staged is left",
      async () => {
        let readOnly = "";
        try {
          const { ws, code, trace, seen } = await runWith(
            agent,
            { "title-note": [DECK_SAVE, { to: "logs/new.txt", from: "fixtures/done.pptx" }] },
            (runDir) => {
              put(runDir, "logs/today.txt", "kept");
              readOnly = join(runDir, "logs");
              chmodSync(readOnly, 0o500);
            },
          );
          expect(code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
          expect(trace.outcome).toBeNull();
          expect(trace.refusal).toMatchObject({
            stage: "harness",
            code: "host-landing-io",
            stepId: "title-note",
          });
          expect(seen.gate).toEqual([]);
          expect(onDisk(ws, FILE)).toEqual(SEED);
          const desktop = join(ws.evidenceRoot, RUN_ID, "osworld", "home", "user", "Desktop");
          expect(readdirSync(desktop)).toEqual(["plan.pptx"]);
        } finally {
          if (readOnly !== "") chmodSync(readOnly, 0o700);
        }
      },
    );

    it("a save whose path runs through a file (store.json/x) is refused: nothing lands and nothing staged is left", async () => {
      const { ws, code, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE, { to: "store.json/x", from: "fixtures/done.pptx" }] },
        () => {},
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      const desktop = join(ws.evidenceRoot, RUN_ID, "osworld", "home", "user", "Desktop");
      expect(readdirSync(desktop)).toEqual(["plan.pptx"]);
    });

    it("a save whose target is an existing directory: refused before anything lands", async () => {
      const { ws, code, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE, { to: "logs", from: "fixtures/done.pptx" }] },
        (runDir) => put(runDir, "logs/today.txt", "kept"),
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    });

    it("one write inside another write of the same save (notes, notes/x): refused, nothing lands", async () => {
      const { ws, code, seen } = await runWith(
        agent,
        {
          "title-note": [
            DECK_SAVE,
            { to: "notes", from: "fixtures/done.pptx" },
            { to: "notes/x", from: "fixtures/done.pptx" },
          ],
        },
        () => {},
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      expect(existsSync(join(ws.evidenceRoot, RUN_ID, "notes"))).toBe(false);
    });
  },
);

it("a routing-refused action ends the step before its writes land", async () => {
  const ws = workspace([
    {
      ...act("press_key", { x: 480, y: 120, key: "ctrl+s" }, [DECK_SAVE]),
      outcome: "routing-refused",
    },
    claim("done"),
  ]);
  const { code, seen } = await replay(ws);
  expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
  expect(seen.gate).toEqual([]);
  expect(onDisk(ws, FILE)).toEqual(SEED);
});

// ---------------------------------------------------------------------------
// Round 2 blockers: each check in `landWrites` that is stated as a guarantee is pinned
// ---------------------------------------------------------------------------

/** The staging entries (`.myco-landing-<pid>-<n>`) left in each folder `rels` under the run. */
const stagingLeft = (runDir: string, rels: readonly string[]) =>
  rels.flatMap((rel) =>
    existsSync(join(runDir, rel))
      ? readdirSync(join(runDir, rel)).filter((name) => name.startsWith(".myco-landing-"))
      : [],
  );

/**
 * The staging name is `.myco-landing-<pid>-<n>`, `n` counted from 1 in each process. This
 * plants an entry at every name up to `STAGING_NAMES`, so whatever `n` this file's earlier
 * landings have reached (about 60 when written), the next landing in `dir` meets a planted
 * entry. If `n` ever passed
 * the range, the save would land and the test would fail on its refusal: it fails closed.
 */
const STAGING_NAMES = 1024;
function plantAtStagingNames(dir: string, plant: (path: string) => void): string[] {
  const paths: string[] = [];
  for (let n = 1; n <= STAGING_NAMES; n += 1) {
    const path = join(dir, `.myco-landing-${process.pid}-${n}`);
    plant(path);
    paths.push(path);
  }
  return paths;
}

const DESKTOP = "osworld/home/user/Desktop";

// #1327 round 2, B3: a planted staging name makes the exclusive create fail, a host
// filesystem error, so it is a harness fault (`host-landing-io`, exit 11, no outcome), not an
// agent outcome. These three tests asserted AGENT_FAILED (exit 8) at 87aa964a; each now
// asserts HARNESS_HALT `host-landing-io`. Every "never a write through it" assertion is kept.
const landingHalt = (stepId: string) => ({ stage: "harness", code: "host-landing-io", stepId });

describe.each(["real", "scripted"] as const)(
  "the %s agent stages each write in a fresh entry: a planted staging name halts the run (host-landing-io), never a write through it (round 2 blocker 1, agents.ts `wx`)",
  (agent) => {
    it("links at the staging names beside the deck, pointing at the sealed seed: title-note's save halts, the seed and the deck keep their bytes", async () => {
      let planted: string[] = [];
      const { ws, code, trace, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE], "log-done": [STORE_SAVE] },
        (runDir) => {
          planted = plantAtStagingNames(join(runDir, DESKTOP), (path) =>
            symlinkSync(join(runDir, SEED_FILE), path),
          );
        },
      );
      expect(code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(trace.outcome).toBeNull();
      expect(trace.refusal).toMatchObject(landingHalt("title-note"));
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      expect(lstatSync(join(ws.evidenceRoot, RUN_ID, FILE)).isFile()).toBe(true);
      const runDir = join(ws.evidenceRoot, RUN_ID);
      for (const path of planted) expect(readlinkSync(path)).toBe(join(runDir, SEED_FILE));
    });

    it("links at the staging names in the run root, pointing at the deck: log-done's save halts, step 1's verified deck keeps its bytes", async () => {
      const { ws, code, trace, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE], "log-done": [STORE_SAVE] },
        (runDir) => {
          plantAtStagingNames(runDir, (path) => symlinkSync(join(runDir, FILE), path));
        },
      );
      expect(code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(trace.outcome).toBeNull();
      expect(trace.refusal).toMatchObject(landingHalt("log-done"));
      expect(trace.verified).toEqual(["title-note"]);
      expect(seen.gate).toEqual(["title-note"]);
      expect(onDisk(ws, FILE)).toEqual(DONE);
      expect(lstatSync(join(ws.evidenceRoot, RUN_ID, FILE)).isFile()).toBe(true);
      expect(storeOnDisk(ws)).toEqual({ items: [] });
    });

    it("regular files at the staging names beside the deck: title-note's save halts, the deck and the planted files keep their bytes", async () => {
      let planted: string[] = [];
      const { ws, code, trace, seen } = await runWith(
        agent,
        { "title-note": [DECK_SAVE], "log-done": [STORE_SAVE] },
        (runDir) => {
          planted = plantAtStagingNames(join(runDir, DESKTOP), (path) => put(path, "", "planted"));
        },
      );
      expect(code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(trace.outcome).toBeNull();
      expect(trace.refusal).toMatchObject(landingHalt("title-note"));
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      for (const path of planted) expect(readFileSync(path, "utf8")).toBe("planted");
    });
  },
);

describe.each(["real", "scripted"] as const)(
  "the %s agent's nested-write check ignores letter case (round 2 blocker 4)",
  (agent) => {
    it.each([
      ["NOTES/x, the deck, notes", ["NOTES/x", FILE, "notes"]],
      ["notes, the deck, NOTES/x", ["notes", FILE, "NOTES/x"]],
    ])("%s, nothing planted: refused whole, none of the three writes lands", async (_, tos) => {
      const { ws, code, trace, seen } = await runWith(
        agent,
        { "title-note": tos.map((to) => ({ to, from: "fixtures/done.pptx" })) },
        () => {},
      );
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      const runDir = join(ws.evidenceRoot, RUN_ID);
      expect(existsSync(join(runDir, "notes"))).toBe(false);
      expect(existsSync(join(runDir, "NOTES"))).toBe(false);
      expect(stagingLeft(runDir, [".", DESKTOP])).toEqual([]);
    });
  },
);

/** A run directory holding only the deck, under a fresh temp folder. */
function bareRun(): { evidenceRoot: string; runDir: string } {
  const evidenceRoot = tempDir("myco-plan-real-api-");
  seedEvidence(evidenceRoot);
  return { evidenceRoot, runDir: join(evidenceRoot, RUN_ID) };
}

const refuse = (detail: string) => new Error(`refused: ${detail}`);
const BYTES = new TextEncoder().encode("escaped");
const CLICK = decisionFromReply(JSON.stringify({ tool: "click", arguments: { x: 1, y: 1 } }));

/** A backend that is not the replay: its desktop reports `writes` for its one action. */
function reportingBackend(writes: { to: string; bytes: Uint8Array }[]) {
  return {
    kind: KIND,
    model: MODEL,
    open() {
      let acted = false;
      return {
        model: {
          async act() {
            const decision = acted ? "done" : CLICK;
            acted = true;
            return { calls: [], decision };
          },
        },
        desktop: {
          async screenshot() {
            return { mimeType: "image/png", data: "" };
          },
          async execute() {
            return { outcome: "delivered" as const, writes };
          },
        },
      };
    },
  } as Parameters<typeof realAgent>[0];
}

const STEP = { id: "title-note", instruction: INSTRUCTION };

describe("the landing's own safe-path check: no reported path lands outside the run (round 2 blocker 2)", () => {
  it.each(["../escaped.txt", "a/../../escaped.txt"])(
    "landWrites refuses %s, with no guard: nothing lands beside the run directory",
    (to) => {
      const { evidenceRoot, runDir } = bareRun();
      expect(() =>
        landWrites(runDir, "title-note", [{ to, bytes: BYTES }], undefined, refuse),
      ).toThrow("refused: a write's target is not a safe relative path");
      expect(readdirSync(evidenceRoot)).toEqual([RUN_ID]);
    },
  );

  it("landWrites refuses an absolute path, with no guard: nothing lands there or under the run", () => {
    const { runDir } = bareRun();
    const outside = tempDir("myco-plan-real-outside-");
    const before = readdirSync(runDir, { recursive: true });
    expect(() =>
      landWrites(
        runDir,
        "title-note",
        [{ to: join(outside, "abs.txt"), bytes: BYTES }],
        undefined,
        refuse,
      ),
    ).toThrow("refused: a write's target is not a safe relative path");
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(runDir, { recursive: true })).toEqual(before);
  });

  it("a backend other than the replay reporting ../escaped.txt: the real agent refuses the step, nothing lands outside", async () => {
    const { evidenceRoot } = bareRun();
    const agent = realAgent(
      reportingBackend([{ to: "../escaped.txt", bytes: BYTES }]),
      evidenceRoot,
      RUN_ID,
    );
    await expect(agent.performStep(STEP)).rejects.toThrow(RealAgentRefused);
    expect(readdirSync(evidenceRoot)).toEqual([RUN_ID]);
  });
});

describe("the disk check runs when no text guard is given (round 2 blocker 3)", () => {
  /** A run directory with `alias` linked to an empty folder outside it. */
  function linkedRun() {
    const run = bareRun();
    const outside = tempDir("myco-plan-real-outside-");
    symlinkSync(outside, join(run.runDir, "alias"));
    return { ...run, outside };
  }

  it("landWrites with no guard: a write through a link is refused, nothing lands outside", () => {
    const { runDir, outside } = linkedRun();
    expect(() =>
      landWrites(runDir, "title-note", [{ to: "alias/x.txt", bytes: BYTES }], undefined, refuse),
    ).toThrow("refused: the worker may not write through a symbolic link in the run directory");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("scriptedAgent built with no guard: the step throws, nothing lands outside", () => {
    const { evidenceRoot, outside } = linkedRun();
    const steps = new Map([
      ["title-note", { claim: "done", writes: [{ to: "alias/x.txt", bytes: BYTES }] }],
    ]);
    const agent = scriptedAgent(steps, evidenceRoot, RUN_ID);
    expect(() => agent.performStep(STEP)).toThrow(
      "the worker may not write through a symbolic link in the run directory",
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it("realAgent built with no guard: the step is refused, nothing lands outside", async () => {
    const { evidenceRoot, outside } = linkedRun();
    const agent = realAgent(
      reportingBackend([{ to: "alias/x.txt", bytes: BYTES }]),
      evidenceRoot,
      RUN_ID,
    );
    await expect(agent.performStep(STEP)).rejects.toThrow(
      "the worker may not write through a symbolic link in the run directory",
    );
    expect(readdirSync(outside)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #1271: each trace-format rule pinned on its own. Every faulty trace below is valid in every
// respect except the one rule under test, and each test first replays its control (the same
// trace without that one fault) to ALL_VERIFIED (exit 0), so that rule is the only reason the
// faulty trace is refused.
// ---------------------------------------------------------------------------

/** The title-note turn whose save lands the edited deck. */
const SAVE_TURN = EDIT_TURNS[EDIT_TURNS.length - 1] as Turn;

/** The verifying trace, as an object; `saveTurn` replaces title-note's save turn. */
function validTrace(saveTurn: Record<string, unknown> = { ...SAVE_TURN }): Record<string, unknown> {
  return {
    schema: "myco.planner.agent-trace/1",
    agent: { kind: KIND, model: MODEL },
    steps: {
      "title-note": {
        instruction: INSTRUCTION,
        turns: [...EDIT_TURNS.slice(0, -1), saveTurn, claim("done")],
      },
      "log-done": { instruction: LOG_INSTRUCTION, turns: LOG_TURNS },
    },
  };
}

const rawTrace = (text: string) => workspace([], { raw: text });

async function expectVerified(ws: Workspace) {
  const r = await replay(ws);
  expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  expect(r.trace.verified).toEqual(["title-note", "log-done"]);
  expect(onDisk(ws, FILE)).toEqual(DONE);
}

/** Refused at load: USAGE (3), no run trace, nothing registered, run or gated, nothing landed. */
async function expectRefusedAtLoad(ws: Workspace) {
  const r = await replay(ws);
  expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
  expect(r.trace).toBeNull();
  expect(existsSync(r.traceFile)).toBe(false);
  expect(r.seen.registered).toEqual([]);
  expect(r.seen.agent).toEqual([]);
  expect(r.seen.gate).toEqual([]);
  expect(onDisk(ws, FILE)).toEqual(SEED);
  expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
  expect(storeOnDisk(ws)).toEqual({ items: [] });
}

describe("a trace that repeats a key is refused, though JSON.parse alone would keep the last (#1271 item 1)", () => {
  const control = JSON.stringify(validTrace());
  const title = (validTrace().steps as { "title-note": { turns: unknown } })["title-note"];
  /** `control` with its first `fragment` (one whole `"key":value` pair) given twice. */
  const repeated = (fragment: string) => {
    const at = control.indexOf(fragment);
    expect(at).toBeGreaterThan(-1);
    return `${control.slice(0, at)}${fragment},${control.slice(at)}`;
  };

  it.each([
    ["a step id (title-note twice)", `"title-note":${JSON.stringify(title)}`],
    ["a step's turns", `"turns":${JSON.stringify(title.turns)}`],
    ["an action turn's outcome", `"outcome":"delivered"`],
    ["the agent's model", `"model":"${MODEL}"`],
    ["the schema", `"schema":"myco.planner.agent-trace/1"`],
  ])("%s given twice with the same value: USAGE, nothing run, nothing landed", async (_n, pair) => {
    await expectVerified(rawTrace(control));
    const text = repeated(pair);
    // The repeat is the only difference: parsed, it is the control.
    expect(text).not.toBe(control);
    expect(JSON.parse(text)).toEqual(JSON.parse(control));
    await expectRefusedAtLoad(rawTrace(text));
  });
});

describe("a trace without the agent-trace/1 schema is refused (#1271 item 2)", () => {
  it.each([
    ["schema myco.planner.agent-trace/2", (t) => (t.schema = "myco.planner.agent-trace/2")],
    ["no schema field", (t) => delete t.schema],
    ["an empty schema", (t) => (t.schema = "")],
    ["the schema array-wrapped", (t) => (t.schema = ["myco.planner.agent-trace/1"])],
    ["the agent-script schema", (t) => (t.schema = "myco.planner.agent-script/1")],
  ] as [string, (t: Record<string, unknown>) => unknown][])(
    "%s, otherwise valid: USAGE, nothing run, nothing landed",
    async (_n, fault) => {
      await expectVerified(rawTrace(JSON.stringify(validTrace())));
      const trace = validTrace();
      fault(trace);
      await expectRefusedAtLoad(rawTrace(JSON.stringify(trace)));
    },
  );
});

describe("an action turn must carry a desktop outcome and its writes, each on its own (#1271 item 3)", () => {
  const { outcome: _outcome, ...noOutcome } = SAVE_TURN;
  const { writes: _writes, ...noWrites } = SAVE_TURN;

  it.each([
    ["no outcome", noOutcome],
    ['the outcome "bogus"', { ...SAVE_TURN, outcome: "bogus" }],
    ["an empty outcome", { ...SAVE_TURN, outcome: "" }],
    ["the outcome array-wrapped", { ...SAVE_TURN, outcome: ["delivered"] }],
  ] as [string, Record<string, unknown>][])(
    "the save turn with %s, its writes intact: USAGE, nothing run, the save never lands",
    async (_n, turn) => {
      await expectVerified(rawTrace(JSON.stringify(validTrace())));
      await expectRefusedAtLoad(rawTrace(JSON.stringify(validTrace(turn))));
    },
  );

  it.each([
    ["no writes", noWrites],
    ["its one write not wrapped in an array", { ...SAVE_TURN, writes: SAVE_TURN.writes?.[0] }],
    ["null writes", { ...SAVE_TURN, writes: null }],
  ] as [string, Record<string, unknown>][])(
    "the save turn with %s, its outcome delivered: USAGE, nothing run, nothing landed",
    async (_n, turn) => {
      await expectVerified(rawTrace(JSON.stringify(validTrace())));
      await expectRefusedAtLoad(rawTrace(JSON.stringify(validTrace(turn))));
    },
  );
});

describe("the replayed desktop performs only the action the trace recorded (#1271 item 4)", () => {
  // `myco plan run` cannot reach this refusal: its replayed model and desktop read the same
  // recorded turn. A caller of the exported `replayBackend` can, so it is pinned at the API.
  const SAVE = JSON.parse(SAVE_TURN.reply) as Action;
  const session = () =>
    replayBackend(
      parseAgentTrace(
        JSON.stringify({
          schema: "myco.planner.agent-trace/1",
          agent: { kind: KIND, model: MODEL },
          steps: { "title-note": { instruction: INSTRUCTION, turns: [SAVE_TURN, claim("done")] } },
        }),
        () => DONE,
      ),
    ).open({ id: "title-note", instruction: INSTRUCTION });

  it("control: asked for the recorded action, it returns the recorded effect, writes included", async () => {
    const { model, desktop } = session();
    expect((await model.act(INSTRUCTION, REPLAY_SCREENSHOT)).decision).toEqual(SAVE);
    await expect(desktop.execute(SAVE)).resolves.toEqual({
      outcome: "delivered",
      writes: [{ to: FILE, bytes: DONE }],
    });
  });

  it.each([
    ["another key", { tool: "press_key", arguments: { x: 480, y: 120, key: "ctrl+q" } }],
    ["another point", { tool: "press_key", arguments: { x: 481, y: 120, key: "ctrl+s" } }],
    ["another tool", { tool: "click", arguments: { x: 480, y: 120 } }],
  ] as [string, Action][])(
    "asked for %s than the recorded action: refused, and no effect or write is returned",
    async (_n, other) => {
      const { model, desktop } = session();
      await model.act(INSTRUCTION, REPLAY_SCREENSHOT);
      await expect(desktop.execute(other)).rejects.toThrow(RealAgentRefused);
    },
  );

  it("asked for an action before the model chose one, or after it chose a claim: refused", async () => {
    const { model, desktop } = session();
    await expect(desktop.execute(SAVE)).rejects.toThrow(RealAgentRefused);
    await model.act(INSTRUCTION, REPLAY_SCREENSHOT);
    await desktop.execute(SAVE);
    expect((await model.act(INSTRUCTION, REPLAY_SCREENSHOT)).decision).toBe("done");
    await expect(desktop.execute(SAVE)).rejects.toThrow(RealAgentRefused);
  });
});

describe("a write's from may not name a file above the trace's directory (#1271 item 5)", () => {
  /**
   * The trace in `<work>/nested/`, with its own copy of the fixtures, and `<work>/fixtures/`
   * (the workspace's fixtures, one directory up) holding a host file with the same bytes.
   */
  function nested(from: unknown): Workspace {
    const ws = workspace([]);
    const work = dirname(ws.traceFile);
    putFixtures(join(work, "nested"));
    put(
      work,
      "nested/trace.json",
      JSON.stringify(validTrace({ ...SAVE_TURN, writes: [{ to: FILE, from }] })),
    );
    expect(readFileSync(join(work, "fixtures/done.pptx"))).toEqual(Buffer.from(DONE));
    return { ...ws, traceFile: join(work, "nested", "trace.json") };
  }

  // With the rule removed, the `..` cases read the host file, and the `.` and absolute cases the
  // trace's own copy, and each run verifies (exit 0). The empty and array-wrapped `from` values
  // must fail closed too.
  it.each([
    ["../fixtures/done.pptx"],
    ["fixtures/../../fixtures/done.pptx"],
    ["./fixtures/done.pptx"],
    ["/fixtures/done.pptx"],
    [""],
    [["fixtures/done.pptx"]],
  ] as [unknown][])(
    "from %j: USAGE, nothing run, the host file's bytes never land",
    async (from) => {
      await expectVerified(nested("fixtures/done.pptx"));
      await expectRefusedAtLoad(nested(from));
    },
  );
});

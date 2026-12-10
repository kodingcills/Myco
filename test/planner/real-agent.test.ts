/**
 * Track V (#1224): `myco plan run --agent real`, the real-agent adapter, driven ONLY by replayed
 * agent traces (`myco.planner.agent-trace/1`). Each trace is a recording of a computer-use
 * agent's turns: its raw model replies, and for each action the desktop's outcome and the files
 * it saved. The runs go through operator approval and the REAL gate over a temp evidence root,
 * as the scripted-agent office tests do. No model call, no network, no key.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { PLAN_RUN_EXIT, type PlanRunHooks, planRunMain } from "../../src/planner/cli.ts";
import { PLAN_SCHEMA } from "../../src/planner/plan.ts";
import { ap, pptx, rPr, type SlideParts, solid, sp } from "../gate/ooxml-fixtures.ts";

// ---------------------------------------------------------------------------
// No live call: any network request from this file's runs is recorded and refused.
// ---------------------------------------------------------------------------

const network = vi.fn(() => {
  throw new Error("network access in a replay test");
});
vi.stubGlobal("fetch", network);
for (const name of ["ANTHROPIC_API_KEY", "MYCO_ANTHROPIC_KEY_FILE"]) delete process.env[name];

afterAll(() => {
  // Every replayed run in this file, passing or failing, made no request.
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const RUN_ID = "real-run";
const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";

process.env.MYCO_PLANNER_SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-real-seals-"));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function put(root: string, rel: string, content: string | Uint8Array): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// ---------------------------------------------------------------------------
// The office task: title slide 2 "Note", right aligned (the slice 4 office fixtures)
// ---------------------------------------------------------------------------

const TITLE_BOX = [457200, 274638, 8229600, 1143000] as const;
const BODY_BOX = [457200, 1600200, 8229600, 4525963] as const;
const black = rPr('sz="4400"', solid("000000"));
const cover: SlideParts = { tree: sp("title", [...TITLE_BOX], ap([["Cover", black]])) };
const emptyTitle = sp("title", [...TITLE_BOX], "<a:p/>");
const emptyBody = sp("obj", [...BODY_BOX], "<a:p/>");
const noteTitle = sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>'));
const SEED = pptx([cover, { tree: emptyTitle + emptyBody }]);
const DONE = pptx([cover, { tree: noteTitle + emptyBody }]);

const INSTRUCTION =
  'On slide 2 of Desktop/plan.pptx, set the title to "Note", right aligned, and save in place.';
const LOG_INSTRUCTION = "Add the item 'deck updated' to the todo store.";
const FILE = "osworld/home/user/Desktop/plan.pptx";
const SEED_FILE = "osworld/seed/home/user/Desktop/plan.pptx";

const PLAN = {
  schema: PLAN_SCHEMA,
  steps: [
    {
      id: "title-note",
      instruction: INSTRUCTION,
      dependsOn: [],
      doneCheck: {
        family: "osworld-instruction",
        stateFile: FILE,
        spec: {
          reader: "pptx",
          instructionSha256: sha256(INSTRUCTION),
          checks: [
            { check: "pptx.text", slides: 2, shape: "title", equals: "Note" },
            { check: "pptx.align", slides: 2, shape: "title", align: "r" },
          ],
          seed: SEED_FILE,
        },
      },
    },
    {
      id: "log-done",
      instruction: LOG_INSTRUCTION,
      dependsOn: ["title-note"],
      doneCheck: {
        family: "todo-items",
        stateFile: "store.json",
        spec: { items: ["deck updated"] },
      },
    },
  ],
};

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
  readonly evidenceRoot: string;
  readonly out: string;
}

/** A recorded agent trace for the plan, with its fixtures, and a fresh evidence root. */
function workspace(
  titleTurns: readonly Turn[],
  over: { agent?: unknown; titleInstruction?: string; raw?: string } = {},
): Workspace {
  const work = tempDir("myco-plan-real-");
  put(work, "plan.json", JSON.stringify(PLAN));
  put(work, "fixtures/done.pptx", DONE);
  put(work, "fixtures/store.done.json", JSON.stringify({ items: ["deck updated"] }));
  put(
    work,
    "trace.json",
    over.raw ??
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: over.agent ?? { kind: KIND, model: MODEL },
        steps: {
          "title-note": { instruction: over.titleInstruction ?? INSTRUCTION, turns: titleTurns },
          "log-done": { instruction: LOG_INSTRUCTION, turns: LOG_TURNS },
        },
      }),
  );
  const evidenceRoot = tempDir("myco-plan-real-evidence-");
  put(evidenceRoot, join(RUN_ID, FILE), SEED);
  put(evidenceRoot, join(RUN_ID, SEED_FILE), SEED);
  put(evidenceRoot, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
  return {
    planFile: join(work, "plan.json"),
    traceFile: join(work, "trace.json"),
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
  const seen = { agent: [] as string[], gate: [] as string[] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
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
});

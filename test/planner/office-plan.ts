/**
 * The two-step office plan the real-agent tests use (`real-agent.test.ts`), and the scripted
 * runs whose run-trace bytes are pinned (`fixtures/scripted-run-trace.json`), and the replayed
 * real-agent runs pinned the same way (`fixtures/replay-run-trace.json`).
 *
 * Step `title-note`: on slide 2 of the deck, title "Note", right aligned (an
 * `osworld-instruction` check with a sealed seed). Step `log-done`, after it: a todo-store item.
 *
 * `scriptedRunTrace` takes `planRunMain` as an argument so the same scenario can be run by
 * another checkout's command: the pinned traces were recorded by running these scenarios with
 * origin/main's `planRunMain` (eac1cd28), before the real-agent adapter existed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PLAN_SCHEMA } from "../../src/planner/plan.ts";
import { ap, pptx, rPr, type SlideParts, solid, sp } from "../gate/ooxml-fixtures.ts";

export const RUN_ID = "real-run";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const TITLE_BOX = [457200, 274638, 8229600, 1143000] as const;
const BODY_BOX = [457200, 1600200, 8229600, 4525963] as const;
const black = rPr('sz="4400"', solid("000000"));
const cover: SlideParts = { tree: sp("title", [...TITLE_BOX], ap([["Cover", black]])) };
const emptyTitle = sp("title", [...TITLE_BOX], "<a:p/>");
const emptyBody = sp("obj", [...BODY_BOX], "<a:p/>");
const noteTitle = sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>'));
export const SEED = pptx([cover, { tree: emptyTitle + emptyBody }]);
export const DONE = pptx([cover, { tree: noteTitle + emptyBody }]);

export const INSTRUCTION =
  'On slide 2 of Desktop/plan.pptx, set the title to "Note", right aligned, and save in place.';
export const LOG_INSTRUCTION = "Add the item 'deck updated' to the todo store.";
export const FILE = "osworld/home/user/Desktop/plan.pptx";
export const SEED_FILE = "osworld/seed/home/user/Desktop/plan.pptx";

export const PLAN = {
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

export function put(root: string, rel: string, content: string | Uint8Array): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The evidence root as the task set-up leaves it: the deck as opened, its seed, an empty store. */
export function seedEvidence(evidenceRoot: string): void {
  put(evidenceRoot, join(RUN_ID, FILE), SEED);
  put(evidenceRoot, join(RUN_ID, SEED_FILE), SEED);
  put(evidenceRoot, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
}

/** The fixtures every agent script and trace may copy from. */
export function putFixtures(work: string): void {
  put(work, "fixtures/done.pptx", DONE);
  put(work, "fixtures/store.done.json", JSON.stringify({ items: ["deck updated"] }));
}

type ScriptWrite = { to: string; from: string };
const DECK: ScriptWrite = { to: FILE, from: "fixtures/done.pptx" };
const STORE: ScriptWrite = { to: "store.json", from: "fixtures/store.done.json" };

/** Per step, what the scripted agent writes; each step claims `done`. */
export const SCRIPTED_SCENARIOS: Readonly<Record<string, Record<string, ScriptWrite[]>>> = {
  verified: { "title-note": [DECK], "log-done": [STORE] },
  "title-refuted": { "title-note": [], "log-done": [STORE] },
  "seed-write-refused": {
    "title-note": [DECK, { to: SEED_FILE, from: "fixtures/done.pptx" }],
    "log-done": [STORE],
  },
  "dependent-refuted": { "title-note": [DECK], "log-done": [] },
};

type Main = (
  argv: readonly string[],
  io: { out(text: string): void; err(text: string): void },
) => Promise<number>;

/**
 * Run one scripted scenario with `main` (a `planRunMain`) on a fresh workspace, evidence root
 * and seal store, all removed afterwards. Returns the exit code, the trace file's bytes, and
 * what was printed.
 */
export async function scriptedRunTrace(
  main: Main,
  scenario: string,
): Promise<{ code: number; trace: Buffer; out: string; err: string }> {
  const steps = SCRIPTED_SCENARIOS[scenario];
  if (steps === undefined) throw new Error(`no scenario ${scenario}`);
  const work = mkdtempSync(join(tmpdir(), "myco-plan-scripted-pin-"));
  const before = process.env.MYCO_PLANNER_SEAL_STORE;
  try {
    process.env.MYCO_PLANNER_SEAL_STORE = join(work, "seals");
    put(work, "plan.json", JSON.stringify(PLAN));
    putFixtures(work);
    put(
      work,
      "agent.json",
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: Object.fromEntries(
          Object.entries(steps).map(([id, writes]) => [id, { claim: "done", writes }]),
        ),
      }),
    );
    seedEvidence(join(work, "evidence"));
    const traceFile = join(work, "out", "trace.json");
    mkdirSync(dirname(traceFile), { recursive: true });
    let out = "";
    let err = "";
    const code = await main(
      [
        "run",
        "--plan",
        join(work, "plan.json"),
        "--evidence-root",
        join(work, "evidence"),
        "--run",
        RUN_ID,
        "--agent",
        `scripted:${join(work, "agent.json")}`,
        "--approve-all",
        "--trace",
        traceFile,
        "--first-run",
      ],
      { out: (t) => (out += t), err: (t) => (err += t) },
    );
    return { code, trace: readFileSync(traceFile), out, err };
  } finally {
    if (before === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
    else process.env.MYCO_PLANNER_SEAL_STORE = before;
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Replayed real-agent runs whose run-trace bytes are pinned (`fixtures/replay-run-trace.json`,
// #1224 slice 5a). Recorded with origin/main's `planRunMain` (7df00508), before the live backend.
// ---------------------------------------------------------------------------

type TraceTurn = { reply: string; outcome?: string; writes?: ScriptWrite[] };

const turn = (tool: string, args: Record<string, unknown>, writes: ScriptWrite[] = []) => ({
  reply: JSON.stringify({ tool, arguments: args }),
  outcome: "delivered",
  writes,
});
const claimTurn = (what: "done" | "failure"): TraceTurn => ({
  reply: JSON.stringify({ claim: what }),
});
const SAVE_DECK = turn("press_key", { x: 480, y: 120, key: "ctrl+s" }, [DECK]);
export const LOG_STEP = {
  instruction: LOG_INSTRUCTION,
  turns: [turn("press_key", { x: 10, y: 10, key: "ctrl+s" }, [STORE]), claimTurn("done")],
};

/** Per scenario, the recorded turns of each step (`log-done` always saves the store). */
export const REPLAY_SCENARIOS: Readonly<Record<string, Record<string, TraceTurn[]>>> = {
  verified: { "title-note": [turn("click", { x: 480, y: 120 }), SAVE_DECK, claimTurn("done")] },
  "title-refuted": { "title-note": [turn("click", { x: 480, y: 120 }), claimTurn("done")] },
  "seed-write-refused": {
    "title-note": [
      turn("press_key", { x: 480, y: 120, key: "ctrl+s" }, [
        DECK,
        { to: SEED_FILE, from: "fixtures/done.pptx" },
      ]),
      claimTurn("done"),
    ],
  },
  "action-refused": {
    "title-note": [{ ...turn("click", { x: 1, y: 1 }), outcome: "routing-refused" }],
  },
};

/** As `scriptedRunTrace`, for one replayed real-agent scenario (`--agent real --replay`). */
export async function replayRunTrace(
  main: Main,
  scenario: string,
): Promise<{ code: number; trace: Buffer; out: string; err: string }> {
  const steps = REPLAY_SCENARIOS[scenario];
  if (steps === undefined) throw new Error(`no scenario ${scenario}`);
  const work = mkdtempSync(join(tmpdir(), "myco-plan-replay-pin-"));
  const before = process.env.MYCO_PLANNER_SEAL_STORE;
  try {
    process.env.MYCO_PLANNER_SEAL_STORE = join(work, "seals");
    put(work, "plan.json", JSON.stringify(PLAN));
    putFixtures(work);
    put(
      work,
      "trace.json",
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: { kind: "computer-use", model: "claude-sonnet-5-5" },
        steps: {
          "title-note": { instruction: INSTRUCTION, turns: steps["title-note"] },
          "log-done": LOG_STEP,
        },
      }),
    );
    seedEvidence(join(work, "evidence"));
    const traceFile = join(work, "out", "trace.json");
    mkdirSync(dirname(traceFile), { recursive: true });
    let out = "";
    let err = "";
    const code = await main(
      [
        "run",
        "--plan",
        join(work, "plan.json"),
        "--evidence-root",
        join(work, "evidence"),
        "--run",
        RUN_ID,
        "--agent",
        "real",
        "--agent-kind",
        "computer-use",
        "--model",
        "claude-sonnet-5-5",
        "--replay",
        join(work, "trace.json"),
        "--approve-all",
        "--trace",
        traceFile,
        "--first-run",
      ],
      { out: (t) => (out += t), err: (t) => (err += t) },
    );
    return { code, trace: readFileSync(traceFile), out, err };
  } finally {
    if (before === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
    else process.env.MYCO_PLANNER_SEAL_STORE = before;
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Track V planner slice 4 (#1224): plans whose steps are gated on the OSWorld-instruction
 * done-check family (and the cross-app family), decided by the REAL gate under the fail-closed
 * decision (version 3, #1256). Office documents are hand-built with the gate tests' OOXML
 * builders and written to a temp evidence root; the CLI runs them through operator approval,
 * `createGate` and `fileEvidenceReader`. No model call and no measurement.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_API_VERSION } from "../../src/gate/api.ts";
import { crossAppTaskEntry } from "../../src/gate/cross-app-demo.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  fileEvidenceReader,
} from "../../src/gate/gate.ts";
import { decideInstruction, type InstructionSpec } from "../../src/gate/osworld-instruction.ts";
import { PLAN_RUN_EXIT, type PlanRunHooks, planRunMain } from "../../src/planner/cli.ts";
import {
  PLAN_SCHEMA,
  type Plan,
  parsePlan,
  planTaskEntries,
  validatePlan,
} from "../../src/planner/plan.ts";
import { approvePlan, planGate, runPlan, type StepGate } from "../../src/planner/run.ts";
import { sealReferences } from "../../src/planner/seal.ts";
import {
  crossAppSpecFor,
  END_DIR,
  noticePdf,
  REPORT_FILE,
  reportAt,
  SHEET_FILE,
  SOURCE_FILE,
  sheetAt,
  sourceLines,
  stepDir,
} from "../../src/tasks/cross-app.ts";
import { ap, bgSolid, pptx, rPr, type SlideParts, solid, sp } from "../gate/ooxml-fixtures.ts";

const RUN_ID = "office-run";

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
// Decks (the shapes the gate's own fail-closed tests use)
// ---------------------------------------------------------------------------

const TITLE_BOX = [457200, 274638, 8229600, 1143000] as const;
const BODY_BOX = [457200, 1600200, 8229600, 4525963] as const;
const black = rPr('sz="4400"', solid("000000"));
const cover: SlideParts = { tree: sp("title", [...TITLE_BOX], ap([["Cover", black]])) };
const emptyTitle = sp("title", [...TITLE_BOX], "<a:p/>");
const emptyBody = sp("obj", [...BODY_BOX], "<a:p/>");
const noteTitle = sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>'));

/** Slide 2 has an empty title; the instruction is to title it "Note", right aligned. */
const TITLE_SEED = pptx([cover, { tree: emptyTitle + emptyBody }]);
const TITLE_DONE = pptx([cover, { tree: noteTitle + emptyBody }]);

/** One slide; the instruction names a colour word ("purple"), not an exact value. */
const appsTitle = sp("title", [...TITLE_BOX], ap([["Apps", black]]));
const COLOUR_SEED = pptx([{ tree: appsTitle }]);
const COLOUR_DONE = pptx([{ tree: appsTitle, bg: bgSolid("55308D"), notes: ap([["APP", ""]]) }]);

const TITLE_INSTRUCTION =
  'On slide 2 of Desktop/plan.pptx, set the title to "Note", right aligned, and save in place.';
const COLOUR_INSTRUCTION =
  'In Desktop/colour.pptx, add the note "APP" to the slide, make its background purple, and save in place.';

const TITLE_FILE = "osworld/home/user/Desktop/plan.pptx";
const TITLE_SEED_FILE = "osworld/seed/home/user/Desktop/plan.pptx";
const COLOUR_FILE = "osworld/home/user/Desktop/colour.pptx";
const COLOUR_SEED_FILE = "osworld/seed/home/user/Desktop/colour.pptx";

const titleDoneCheck = {
  family: "osworld-instruction",
  stateFile: TITLE_FILE,
  spec: {
    reader: "pptx",
    instructionSha256: sha256(TITLE_INSTRUCTION),
    checks: [
      { check: "pptx.text", slides: 2, shape: "title", equals: "Note" },
      { check: "pptx.align", slides: 2, shape: "title", align: "r" },
    ],
    seed: TITLE_SEED_FILE,
  },
};

const colourDoneCheck = {
  family: "osworld-instruction",
  stateFile: COLOUR_FILE,
  spec: {
    reader: "pptx",
    instructionSha256: sha256(COLOUR_INSTRUCTION),
    checks: [
      { check: "pptx.notes", slides: "only", equals: "APP" },
      { check: "pptx.background", slides: "only", color: "purple" },
    ],
    seed: COLOUR_SEED_FILE,
  },
};

/** An office step, then a store step that may only run once the office step is verified. */
function officePlan(office: { id: string; instruction: string; doneCheck: unknown }) {
  return {
    schema: PLAN_SCHEMA,
    steps: [
      { ...office, dependsOn: [] },
      {
        id: "log-done",
        instruction: "Add the item 'deck updated' to the todo store.",
        dependsOn: [office.id],
        doneCheck: {
          family: "todo-items",
          stateFile: "store.json",
          spec: { items: ["deck updated"] },
        },
      },
    ],
  };
}

const TITLE_PLAN = officePlan({
  id: "title-note",
  instruction: TITLE_INSTRUCTION,
  doneCheck: titleDoneCheck,
});
const COLOUR_PLAN = officePlan({
  id: "colour-bg",
  instruction: COLOUR_INSTRUCTION,
  doneCheck: colourDoneCheck,
});

// ---------------------------------------------------------------------------
// The workspace: plan, agent script and fixtures; an evidence root holding the sealed seed
// ---------------------------------------------------------------------------

interface Workspace {
  readonly planFile: string;
  readonly agentFile: string;
  readonly evidenceRoot: string;
  readonly traceFile: string;
}

/**
 * `officeSave` is what the scripted agent saves for the office step. The evidence root starts
 * as the task setup leaves it: the document as opened, and its seed sealed before the agent acts.
 */
function workspace(
  plan: unknown,
  office: { id: string; file: string; seedFile: string; seed: Uint8Array },
  officeSave: Uint8Array,
  /** More files the office step's agent writes, after the saved document. */
  extraWrites: readonly { readonly to: string; readonly bytes: Uint8Array }[] = [],
): Workspace {
  const work = tempDir("myco-plan-office-");
  put(work, "plan.json", JSON.stringify(plan));
  put(work, "fixtures/office.saved", officeSave);
  put(work, "fixtures/store.done.json", JSON.stringify({ items: ["deck updated"] }));
  for (const [i, w] of extraWrites.entries()) put(work, `fixtures/extra-${i}`, w.bytes);
  put(
    work,
    "agent.json",
    JSON.stringify({
      schema: "myco.planner.agent-script/1",
      steps: {
        [office.id]: {
          claim: "done",
          writes: [
            { to: office.file, from: "fixtures/office.saved" },
            ...extraWrites.map((w, i) => ({ to: w.to, from: `fixtures/extra-${i}` })),
          ],
        },
        "log-done": {
          claim: "done",
          writes: [{ to: "store.json", from: "fixtures/store.done.json" }],
        },
      },
    }),
  );
  const evidenceRoot = tempDir("myco-plan-office-evidence-");
  put(evidenceRoot, join(RUN_ID, office.file), office.seed);
  put(evidenceRoot, join(RUN_ID, office.seedFile), office.seed);
  put(evidenceRoot, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
  return {
    planFile: join(work, "plan.json"),
    agentFile: join(work, "agent.json"),
    evidenceRoot,
    traceFile: join(tempDir("myco-plan-office-out-"), "trace.json"),
  };
}

const TITLE_TASK = {
  id: "title-note",
  file: TITLE_FILE,
  seedFile: TITLE_SEED_FILE,
  seed: TITLE_SEED,
};
const COLOUR_TASK = {
  id: "colour-bg",
  file: COLOUR_FILE,
  seedFile: COLOUR_SEED_FILE,
  seed: COLOUR_SEED,
};

/** A recording (`myco.planner.recording/1`) whose model reply is `response`, for `--goal "title it"`. */
function recordedResponse(response: string): string {
  return JSON.stringify({ schema: "myco.planner.recording/1", goal: "title it", response });
}

async function planRun(
  ws: Workspace,
  source: readonly string[] = ["--plan", ws.planFile],
  approval: readonly string[] = ["--approve-all"],
) {
  const seen = { agent: [] as string[], gate: [] as string[], registered: 0 };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: () => {
      seen.registered += 1;
    },
  };
  let out = "";
  const argv = [
    "run",
    ...source,
    "--evidence-root",
    ws.evidenceRoot,
    "--run",
    RUN_ID,
    "--agent",
    `scripted:${ws.agentFile}`,
    ...approval,
    "--trace",
    ws.traceFile,
  ];
  const code = await planRunMain(argv, { out: (t) => (out += t), err: () => {} }, hooks);
  return { code, trace: JSON.parse(out), seen };
}

// ---------------------------------------------------------------------------

describe("an osworld-instruction step parses and is registered as the gate's live family", () => {
  it("parses, validates and builds into the gate registry as osworld-instruction", () => {
    const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    expect(validatePlan(parsed.plan)).toEqual({ ok: true, order: ["title-note", "log-done"] });
    const registry = buildRegistry(planTaskEntries(parsed.plan));
    expect(registry.get("title-note")?.family).toBe(FAMILIES.get("osworld-instruction"));
    expect(registry.get("title-note")?.stateFiles).toEqual([TITLE_FILE, TITLE_SEED_FILE]);
  });
});

describe("myco plan run gates an office step with the real fail-closed gate", () => {
  it("a correct edit is verified, the dependent runs, and the run is ALL_VERIFIED", async () => {
    const { code, trace, seen } = await planRun(workspace(TITLE_PLAN, TITLE_TASK, TITLE_DONE));
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.verified).toEqual(["title-note", "log-done"]);
    expect(trace.rounds.map((r: { verdict: string }) => r.verdict)).toEqual([
      "verified",
      "verified",
    ]);
    expect(seen.agent).toEqual(["title-note", "log-done"]);
  });

  it("the saved file left unchanged is refuted: STEP_REFUTED, and the dependent never runs", async () => {
    const { code, trace, seen } = await planRun(workspace(TITLE_PLAN, TITLE_TASK, TITLE_SEED));
    expect(code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "title-note" });
    expect(trace.verified).toEqual([]);
    expect(seen.agent).toEqual(["title-note"]);
    expect(seen.gate).toEqual(["title-note"]);
  });

  it("a colour-class instruction the v3 gate answers uncertain: STEP_UNCERTAIN, and the dependent never runs", async () => {
    // Control: the same bytes satisfy every check, so only the fail-closed audit withholds them.
    const v2 = decideInstruction(COLOUR_DONE, colourDoneCheck.spec as InstructionSpec, {
      bytes: COLOUR_SEED,
      inPlace: true,
    });
    expect(v2.status).toBe("verified");

    const { code, trace, seen } = await planRun(workspace(COLOUR_PLAN, COLOUR_TASK, COLOUR_DONE));
    expect(code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(trace.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "colour-bg" });
    expect(trace.rounds).toHaveLength(1);
    expect(trace.rounds[0]).toMatchObject({
      verdict: "uncertain",
      accepted: false,
      unlocked: false,
    });
    expect(trace.verified).toEqual([]);
    expect(seen.agent).toEqual(["colour-bg"]);
  });

  it("a spec the gate marks uncertain parses, and its step never unlocks a dependent", async () => {
    const marked = {
      ...titleDoneCheck,
      spec: {
        reader: "pptx",
        instructionSha256: sha256(TITLE_INSTRUCTION),
        uncertain: { reason: "VISUAL_JUDGEMENT", detail: "judged by eye" },
      },
    };
    const plan = officePlan({
      id: "title-note",
      instruction: TITLE_INSTRUCTION,
      doneCheck: marked,
    });
    const { code, seen } = await planRun(workspace(plan, TITLE_TASK, TITLE_DONE));
    expect(code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(seen.agent).toEqual(["title-note"]);
  });
});

describe("an undecidable osworld-instruction spec is refused before any gate call", () => {
  const spec = titleDoneCheck.spec;
  const cases: [string, unknown][] = [
    [
      "an unknown check kind",
      { ...titleDoneCheck, spec: { ...spec, checks: [{ check: "pptx.looksRight" }] } },
    ],
    [
      "a check for another reader",
      {
        ...titleDoneCheck,
        spec: { ...spec, checks: [{ check: "docx.containsText", text: "Note" }] },
      },
    ],
    ["no instruction digest", { ...titleDoneCheck, spec: { ...spec, instructionSha256: "abc" } }],
    [
      "both checks and uncertain",
      {
        ...titleDoneCheck,
        spec: { ...spec, uncertain: { reason: "VISUAL_JUDGEMENT", detail: "x" } },
      },
    ],
    [
      "a seed outside the seal folder",
      { ...titleDoneCheck, spec: { ...spec, seed: "osworld/home/user/seed.pptx" } },
    ],
    [
      "a state file the reader does not read",
      { ...titleDoneCheck, stateFile: "osworld/home/user/Desktop/plan.docx" },
    ],
    ["a state file outside the captured home", { ...titleDoneCheck, stateFile: "plan.pptx" }],
    ["an unknown spec field", { ...titleDoneCheck, spec: { ...spec, verdict: "verified" } }],
  ];

  it.each(cases)("parsePlan refuses %s as DONE_CHECK_UNDECIDABLE", (_name, doneCheck) => {
    const plan = officePlan({ id: "title-note", instruction: TITLE_INSTRUCTION, doneCheck });
    const parsed = parsePlan(JSON.stringify(plan));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.code).toBe("DONE_CHECK_UNDECIDABLE");
      expect(parsed.at).toMatch(/^steps\[0\]\.doneCheck/);
    }
  });

  it("the CLI exits PLAN_INVALID with nothing registered, no agent call and no gate call", async () => {
    const bad = { ...titleDoneCheck, spec: { ...spec, checks: [{ check: "pptx.looksRight" }] } };
    const plan = officePlan({ id: "title-note", instruction: TITLE_INSTRUCTION, doneCheck: bad });
    const { code, trace, seen } = await planRun(workspace(plan, TITLE_TASK, TITLE_DONE));
    expect(code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
    expect(trace.refusal).toMatchObject({ stage: "parse", code: "DONE_CHECK_UNDECIDABLE" });
    expect(seen).toEqual({ agent: [], gate: [], registered: 0 });
  });
});

describe("a cross-app step is decided by the gate from its snapshot files", () => {
  const SPEC = crossAppSpecFor("planner-office-xa");
  const entry = crossAppTaskEntry("xa", SPEC);
  const plan = {
    schema: PLAN_SCHEMA,
    steps: [
      {
        id: "xa",
        instruction: "Apply the correction notice to the sheet, then report it.",
        dependsOn: [],
        doneCheck: { family: entry.family, stateFile: entry.stateFile, spec: SPEC },
      },
    ],
  };

  function evidence(endSheet: string): string {
    const root = tempDir("myco-plan-xa-evidence-");
    const n = SPEC.steps.length;
    for (let k = 1; k <= n; k++) {
      put(root, join(RUN_ID, stepDir(k), SHEET_FILE), sheetAt(SPEC, k));
      put(root, join(RUN_ID, stepDir(k), REPORT_FILE), reportAt(SPEC, k));
    }
    put(root, join(RUN_ID, END_DIR, SHEET_FILE), endSheet);
    put(root, join(RUN_ID, END_DIR, REPORT_FILE), reportAt(SPEC, n));
    put(root, join(RUN_ID, SOURCE_FILE), noticePdf(sourceLines(SPEC)));
    return root;
  }

  async function runIt(endSheet: string) {
    const parsed = parsePlan(JSON.stringify(plan));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    expect(tasks.get("xa")?.family).toBe(FAMILIES.get("cross-app-steps"));
    return runPlan(parsed.plan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: planGate({ tasks, reader: fileEvidenceReader(evidence(endSheet)), runId: RUN_ID }),
      maxRounds: 1,
      runId: RUN_ID,
    });
  }

  it("every snapshot as expected: verified", async () => {
    const result = await runIt(sheetAt(SPEC, SPEC.steps.length));
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });

  it("the end sheet missing the last edit: refuted", async () => {
    const result = await runIt(sheetAt(SPEC, 0));
    expect(result.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "xa" });
  });
});

// ---------------------------------------------------------------------------
// Round 2 (verifier round 1, B1 and B2): an office step the v3 gate would answer uncertain
// must never end verified, and its dependent must never run.
// ---------------------------------------------------------------------------

/** The checked edit, plus one change outside the checks: slide 1's title turns red. */
const red = rPr('sz="4400"', solid("FF0000"));
const redCover: SlideParts = { tree: sp("title", [...TITLE_BOX], ap([["Cover", red]])) };
const RED_DONE = pptx([redCover, { tree: noteTitle + emptyBody }]);
/** The seed as an agent would forge it: the untouched deck, already with the red title. */
const RED_SEED = pptx([redCover, { tree: emptyTitle + emptyBody }]);

const { seed: _seed, ...seedlessSpec } = titleDoneCheck.spec;
const seedlessDoneCheck = { ...titleDoneCheck, spec: seedlessSpec };
const SEEDLESS_PLAN = officePlan({
  id: "title-note",
  instruction: TITLE_INSTRUCTION,
  doneCheck: seedlessDoneCheck,
});

/** A hand-built plan object (no parsePlan), as a direct API caller could pass one. */
const SEEDLESS_PLAN_OBJECT = SEEDLESS_PLAN as unknown as Plan;

/** A step gate that says verified to everything, about the step it was asked about. */
const yesGate: StepGate = {
  async check(stepId, claim) {
    return {
      apiVersion: GATE_API_VERSION,
      verdict: "verified",
      accepted: true,
      reasonCodes: ["ORACLE_PASS"],
      reasons: [],
      evidenceRefs: [],
      request: { taskId: stepId, runId: RUN_ID, claim },
      checkedAt: "2026-12-10T00:00:00.000Z",
    };
  },
};

function notVerified(trace: { verified: string[]; exit: { name: string } }) {
  expect(trace.verified).not.toContain("title-note");
  expect(trace.exit.name).not.toBe("ALL_VERIFIED");
}

describe("B1: an office done-check with document checks and no seed never ends verified", () => {
  it("with the seed: the red title outside the checks is uncertain, and the dependent never runs", async () => {
    const { code, trace, seen } = await planRun(workspace(TITLE_PLAN, TITLE_TASK, RED_DONE));
    expect(code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(trace.rounds[0]).toMatchObject({ stepId: "title-note", verdict: "uncertain" });
    expect(trace.verified).toEqual([]);
    expect(seen.agent).toEqual(["title-note"]);
  });

  it("the same deck with the seed removed from the spec: not verified, and the dependent never runs", async () => {
    const { trace, seen } = await planRun(workspace(SEEDLESS_PLAN, TITLE_TASK, RED_DONE));
    notVerified(trace);
    expect(seen.agent).not.toContain("log-done");
    expect(seen.gate).not.toContain("log-done");
  });

  it("parsePlan refuses it", () => {
    const parsed = parsePlan(JSON.stringify(SEEDLESS_PLAN));
    expect(parsed.ok).toBe(false);
  });

  it("through --recorded: refused, the dependent never runs", async () => {
    const ws = workspace(SEEDLESS_PLAN, TITLE_TASK, RED_DONE);
    const recorded = join(tempDir("myco-plan-office-rec-"), "recorded.json");
    put(dirname(recorded), "recorded.json", recordedResponse(JSON.stringify(SEEDLESS_PLAN)));
    const { trace, seen } = await planRun(ws, ["--recorded", recorded, "--goal", "title it"]);
    notVerified(trace);
    expect(seen.agent).not.toContain("log-done");
  });

  it("through an approvals file that approves the seedless done-check: refused, the dependent never runs", async () => {
    const ws = workspace(SEEDLESS_PLAN, TITLE_TASK, RED_DONE);
    const approvals = join(tempDir("myco-plan-office-appr-"), "approvals.json");
    put(
      dirname(approvals),
      "approvals.json",
      JSON.stringify({
        schema: "myco.planner.approvals/1",
        steps: {
          "title-note": { approved: true, doneCheck: seedlessDoneCheck },
          "log-done": { approved: true, doneCheck: SEEDLESS_PLAN.steps[1]?.doneCheck },
        },
      }),
    );
    const { trace, seen } = await planRun(ws, undefined, ["--approvals", approvals]);
    notVerified(trace);
    expect(seen.agent).not.toContain("log-done");
  });

  it("approvePlan refuses a hand-built plan that skipped parsePlan, and registers nothing", async () => {
    const result = await approvePlan(SEEDLESS_PLAN_OBJECT, { review: () => ({ approved: true }) });
    expect(result.ok).toBe(false);
    expect("tasks" in result).toBe(false);
  });

  it("runPlan on a hand-built plan, with a gate that says verified: not verified, the dependent never runs", async () => {
    const asked: string[] = [];
    const result = await runPlan(SEEDLESS_PLAN_OBJECT, {
      agent: {
        performStep: (step) => {
          asked.push(step.id);
          return { claim: "done" };
        },
      },
      gate: yesGate,
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.verified).toEqual([]);
    expect(result.outcome.kind).not.toBe("ALL_VERIFIED");
    expect(asked).not.toContain("log-done");
  });

  it("planGate over a registry built straight from the seedless entry: not verified", async () => {
    const tasks = buildRegistry([{ id: "title-note", ...seedlessDoneCheck }]);
    const root = tempDir("myco-plan-office-direct-");
    put(root, join(RUN_ID, TITLE_FILE), RED_DONE);
    // Control: the gate alone verifies these bytes when the spec names no seed.
    const bare = await createGate({
      tasks,
      reader: fileEvidenceReader(root),
      assignment: { taskId: "title-note", runId: RUN_ID },
    }).check({ taskId: "title-note", runId: RUN_ID, claim: "done" });
    expect(bare.verdict).toBe("verified");

    const gate = planGate({ tasks, reader: fileEvidenceReader(root), runId: RUN_ID });
    const result = await gate.check("title-note", "done");
    expect(result.verdict).not.toBe("verified");
    expect(result.accepted).toBe(false);
  });
});

describe("B2: the agent cannot overwrite the sealed seed to turn uncertain into verified", () => {
  const forgedSeed = [{ to: TITLE_SEED_FILE, bytes: RED_SEED }];

  it("an agent write to the seed that copies the red title is not verified, and the dependent never runs", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, RED_DONE, forgedSeed);
    const { trace, seen } = await planRun(ws);
    notVerified(trace);
    expect(seen.agent).not.toContain("log-done");
    expect(new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, TITLE_SEED_FILE)))).toEqual(
      new Uint8Array(TITLE_SEED),
    );
  });

  it("the write is refused: the run ends AGENT_FAILED with no gate call", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, RED_DONE, forgedSeed);
    const { code, seen } = await planRun(ws);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(seen.gate).toEqual([]);
  });

  it("the seed named in another letter case is refused too", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, RED_DONE, [
      { to: "osworld/SEED/home/user/Desktop/plan.pptx", bytes: RED_SEED },
    ]);
    const { code, seen } = await planRun(ws);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(seen.gate).toEqual([]);
  });

  it("a write to another step's state file is refused", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, TITLE_DONE, [
      { to: "store.json", bytes: new TextEncoder().encode('{"items":["deck updated"]}') },
    ]);
    const { code, seen } = await planRun(ws);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(seen.gate).toEqual([]);
  });

  it("a seed overwritten on disk after registration and left changed (no adapter sees the write) is uncertain", async () => {
    const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const root = tempDir("myco-plan-office-swap-");
    put(root, join(RUN_ID, TITLE_FILE), TITLE_SEED);
    put(root, join(RUN_ID, TITLE_SEED_FILE), TITLE_SEED);
    put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
    const reader = fileEvidenceReader(root);
    const references = await sealReferences(tasks, reader, RUN_ID);
    // The agent bypasses every adapter: it saves the red deck and forges the seed on disk.
    const agent = {
      performStep: (step: { id: string }) => {
        if (step.id === "title-note") {
          put(root, join(RUN_ID, TITLE_FILE), RED_DONE);
          put(root, join(RUN_ID, TITLE_SEED_FILE), RED_SEED);
        } else put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
        return { claim: "done" };
      },
    };
    // Control: on the forged seed the gate alone verifies the step.
    const bare = await createGate({
      tasks,
      reader,
      assignment: { taskId: "title-note", runId: RUN_ID },
    });
    agent.performStep({ id: "title-note" });
    expect((await bare.check({ taskId: "title-note", runId: RUN_ID, claim: "done" })).verdict).toBe(
      "verified",
    );

    const result = await runPlan(parsed.plan, {
      agent,
      gate: planGate({ tasks, reader, runId: RUN_ID, references }),
      maxRounds: 2,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
  });

  it("planGate without a seal fails closed for a step with a seed", async () => {
    const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const root = tempDir("myco-plan-office-noseal-");
    put(root, join(RUN_ID, TITLE_FILE), TITLE_DONE);
    put(root, join(RUN_ID, TITLE_SEED_FILE), TITLE_SEED);
    const result = await planGate({ tasks, reader: fileEvidenceReader(root), runId: RUN_ID }).check(
      "title-note",
      "done",
    );
    expect(result.verdict).toBe("uncertain");
  });

  it("with the seal and nothing changed, a correct edit is still verified", async () => {
    const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const root = tempDir("myco-plan-office-sealed-");
    put(root, join(RUN_ID, TITLE_FILE), TITLE_DONE);
    put(root, join(RUN_ID, TITLE_SEED_FILE), TITLE_SEED);
    const reader = fileEvidenceReader(root);
    const references = await sealReferences(tasks, reader, RUN_ID);
    const result = await planGate({ tasks, reader, runId: RUN_ID, references }).check(
      "title-note",
      "done",
    );
    expect(result.verdict).toBe("verified");
  });
});

// ---------------------------------------------------------------------------
// Round 3 (verifier round 2, B2-R2): the seed is forged for the gate's read and put back
// right after it, so any later read of the seed matches the seal. The decision must rest on
// the bytes the gate decided on.
// ---------------------------------------------------------------------------

describe("B2-R2: a seed forged for the gate's read and restored right after it is never verified", () => {
  /**
   * The run's files, the registry and the seal, plus a reader that stands in for a helper
   * process the worker left behind: once armed, it puts the original seed back on disk right
   * after the next read of the seed returns (as an inotify watch on close would), so the
   * swap-and-restore is deterministic rather than timing-based.
   */
  async function swapAndRestore(forge: boolean) {
    const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const root = tempDir("myco-plan-office-toctou-");
    put(root, join(RUN_ID, TITLE_FILE), TITLE_SEED);
    put(root, join(RUN_ID, TITLE_SEED_FILE), TITLE_SEED);
    put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
    const inner = fileEvidenceReader(root);
    let armed = false;
    let restores = 0;
    const reader: EvidenceReader = {
      describe: inner.describe,
      async read(runId, file) {
        const got = await inner.read(runId, file);
        if (armed && file === TITLE_SEED_FILE) {
          armed = false;
          restores += 1;
          put(root, join(RUN_ID, TITLE_SEED_FILE), TITLE_SEED);
        }
        return got;
      },
    };
    const references = await sealReferences(tasks, reader, RUN_ID);
    const asked: string[] = [];
    const agent = {
      performStep: (step: { id: string }) => {
        asked.push(step.id);
        if (step.id === "title-note") {
          put(root, join(RUN_ID, TITLE_FILE), forge ? RED_DONE : TITLE_DONE);
          if (forge) put(root, join(RUN_ID, TITLE_SEED_FILE), RED_SEED);
          armed = true;
        } else put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
        return { claim: "done" };
      },
    };
    const gate = planGate({ tasks, reader, runId: RUN_ID, references });
    const result = await runPlan(parsed.plan, { agent, gate, maxRounds: 3, runId: RUN_ID });
    const seedNow = new Uint8Array(readFileSync(join(root, RUN_ID, TITLE_SEED_FILE)));
    return { result, asked, restores, seedNow };
  }

  it("the forged seed is put back after the gate's read: not verified, and the dependent never runs", async () => {
    const { result, asked, restores, seedNow } = await swapAndRestore(true);
    // The helper did run, and the seed on disk is the original again.
    expect(restores).toBe(1);
    expect(seedNow).toEqual(new Uint8Array(TITLE_SEED));
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "title-note" });
    expect(result.verified).toEqual([]);
    expect(asked).toEqual(["title-note"]);
  });

  it("control: the same helper with a correct edit and the seed untouched is still verified", async () => {
    const { result, asked } = await swapAndRestore(false);
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(["title-note", "log-done"]);
    expect(asked).toEqual(["title-note", "log-done"]);
  });
});

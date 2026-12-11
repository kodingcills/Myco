/**
 * Track V planner slice 4 (#1224): plans whose steps are gated on the OSWorld-instruction
 * done-check family (and the cross-app family), decided by the REAL gate under the fail-closed
 * decision (version 3, #1256). Office documents are hand-built with the gate tests' OOXML
 * builders and written to a temp evidence root; the CLI runs them through operator approval,
 * `createGate` and `fileEvidenceReader`. No model call and no measurement.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { type ReferenceSeal, sealReferences } from "../../src/planner/seal.ts";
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

/**
 * Where this file's runs keep their first seals: outside every evidence root, and kept for
 * the whole file (the per-file temp sandbox removes it). `myco plan run` finds it the way an
 * operator's runs do, from the environment.
 */
const STORE = mkdtempSync(join(tmpdir(), "myco-plan-office-seals-"));
process.env.MYCO_PLANNER_SEAL_STORE = STORE;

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

/**
 * `myco plan run` on `ws`. Each workspace is fresh from set-up, so by default the operator
 * marks the run as the first (`--first-run`); a retry passes `firstRun: false`.
 */
async function planRun(
  ws: Workspace,
  source: readonly string[] = ["--plan", ws.planFile],
  approval: readonly string[] = ["--approve-all"],
  { firstRun = true }: { firstRun?: boolean } = {},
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
    ...(firstRun ? ["--first-run"] : []),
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
    const references = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      firstRun: true,
    });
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
    const references = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      firstRun: true,
    });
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
    const references = await sealReferences(tasks, reader, RUN_ID, {
      evidenceRoot: root,
      firstRun: true,
    });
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

// ---------------------------------------------------------------------------
// B2-R3 (verifier round 3, #1263): a later run on the same evidence root must not take the
// seed an earlier run's worker forged as the set-up's seed. Each scenario runs once, leaves
// the root as that run's worker left it, and runs again; the retry must not end verified.
// ---------------------------------------------------------------------------

/** A file in the captured home, outside the seal folder: the agent may write it. */
const HARD_FILE = "osworld/home/user/Desktop/hard.pptx";

const bytesAt = (root: string, rel: string) => new Uint8Array(readFileSync(join(root, rel)));
const freshTrace = () => join(tempDir("myco-plan-office-out-"), "trace.json");

/** A plain `myco plan run` retry on `ws`: a new trace file, and no `--first-run`. */
const retryRun = (ws: Workspace) =>
  planRun({ ...ws, traceFile: freshTrace() }, undefined, undefined, { firstRun: false });

/** An evidence root as the task set-up leaves it for the title plan. */
function setUpRoot(prefix: string, seed: Uint8Array = TITLE_SEED): string {
  const root = tempDir(prefix);
  put(root, join(RUN_ID, TITLE_FILE), seed);
  put(root, join(RUN_ID, TITLE_SEED_FILE), seed);
  put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
  return root;
}

type Worker = (stepId: string) => void;

/** A worker that saves `deck` for the office step, and the store for the dependent. */
function saver(root: string, deck: Uint8Array, also: () => void = () => {}): Worker {
  return (stepId) => {
    if (stepId === "title-note") {
      put(root, join(RUN_ID, TITLE_FILE), deck);
      also();
    } else put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
  };
}

/** Round 3's scenario B worker: saves the red deck, overwrites the seed with it, leaves it. */
const forger = (root: string) =>
  saver(root, RED_DONE, () => put(root, join(RUN_ID, TITLE_SEED_FILE), RED_SEED));

/**
 * One attempt of the title plan on `root` through the library route an API caller takes:
 * `parsePlan`, the registry, `sealReferences`, `planGate` and `runPlan` with a custom
 * `StepAgent` (no write guard). `wrap` stands in for a process that watches the files.
 */
async function attempt(
  root: string,
  worker: Worker,
  options: {
    plan?: unknown;
    store?: string;
    wrap?: (inner: EvidenceReader) => EvidenceReader;
    /** The evidence root named to `sealReferences`, when the caller names another one. */
    sealRoot?: string;
    /** A seal the caller builds itself instead of asking `sealReferences`. */
    handBuilt?: boolean;
    /** The caller asks for the run directory's first seal (a root fresh from set-up). */
    firstRun?: boolean;
  } = {},
) {
  const parsed = parsePlan(JSON.stringify(options.plan ?? TITLE_PLAN));
  if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
  const tasks = buildRegistry(planTaskEntries(parsed.plan));
  const inner = fileEvidenceReader(root);
  const reader = options.wrap?.(inner) ?? inner;
  const references: ReferenceSeal = options.handBuilt
    ? {
        runId: RUN_ID,
        digests: new Map([
          [
            TITLE_SEED_FILE,
            createHash("sha256")
              .update(bytesAt(root, join(RUN_ID, TITLE_SEED_FILE)))
              .digest("hex"),
          ],
        ]),
      }
    : await sealReferences(tasks, reader, RUN_ID, {
        evidenceRoot: options.sealRoot ?? root,
        ...(options.store === undefined ? {} : { store: options.store }),
        ...(options.firstRun === undefined ? {} : { firstRun: options.firstRun }),
      });
  const asked: string[] = [];
  const result = await runPlan(parsed.plan, {
    agent: {
      performStep: (step) => {
        asked.push(step.id);
        worker(step.id);
        return { claim: "done" };
      },
    },
    gate: planGate({ tasks, reader, runId: RUN_ID, references }),
    maxRounds: 3,
    runId: RUN_ID,
  });
  return { result, asked };
}

/** The first attempt on a root fresh from set-up: the caller asks for the first seal. */
const firstAttempt = (
  root: string,
  worker: Worker,
  options: Omit<Parameters<typeof attempt>[2] & object, "firstRun"> = {},
) => attempt(root, worker, { ...options, firstRun: true });

function notVerifiedAttempt(run: Awaited<ReturnType<typeof attempt>>) {
  expect(run.result.outcome.kind).not.toBe("ALL_VERIFIED");
  expect(run.result.verified).not.toContain("title-note");
  expect(run.asked).not.toContain("log-done");
}

/** The bare gate on `root` as it is now: what a fresh seal would let through. */
async function bareGateVerdict(root: string) {
  const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
  if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.detail}`);
  const tasks = buildRegistry(planTaskEntries(parsed.plan));
  const gate = createGate({
    tasks,
    reader: fileEvidenceReader(root),
    assignment: { taskId: "title-note", runId: RUN_ID },
  });
  return (await gate.check({ taskId: "title-note", runId: RUN_ID, claim: "done" })).verdict;
}

describe("B2-R3: a retry on the same evidence root never takes a seed the earlier run's worker forged", () => {
  /** Round 3's scenario A: the seed is a hard link of a file the agent may write. */
  function linkedWorkspace(): Workspace {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, RED_DONE, [{ to: HARD_FILE, bytes: RED_SEED }]);
    const seed = join(ws.evidenceRoot, RUN_ID, TITLE_SEED_FILE);
    put(ws.evidenceRoot, join(RUN_ID, HARD_FILE), TITLE_SEED);
    rmSync(seed);
    linkSync(join(ws.evidenceRoot, RUN_ID, HARD_FILE), seed);
    return ws;
  }

  /**
   * The landing (`landWrites`) replaces a file instead of writing through it, so the worker's
   * write no longer reaches the seed by the link (#1224 round 2). The forged state a write
   * through the link used to leave is made here by another route, as another process would:
   * the seed holds the worker's bytes and is again a hard link of the file the worker wrote.
   * Since #1266 N1 the first run's seal is refused (the seed has another hard link), so its
   * worker never acts: that process also writes the bytes the worker would have written.
   */
  function forgeThroughTheLink(ws: Workspace): void {
    const seed = join(ws.evidenceRoot, RUN_ID, TITLE_SEED_FILE);
    expect(bytesAt(ws.evidenceRoot, join(RUN_ID, TITLE_SEED_FILE))).toEqual(
      new Uint8Array(TITLE_SEED),
    );
    rmSync(seed);
    put(ws.evidenceRoot, join(RUN_ID, HARD_FILE), RED_SEED);
    linkSync(join(ws.evidenceRoot, RUN_ID, HARD_FILE), seed);
  }

  it("myco plan run retried with a hard link into the seal folder: the retry is not verified, and the dependent never runs", async () => {
    const ws = linkedWorkspace();
    const first = await planRun(ws);
    notVerified(first.trace);
    expect(first.seen.agent).not.toContain("log-done");
    // The seal refuses the hard-linked seed, so the worker never acted (#1266 N1).
    expect(first.seen.agent).toEqual([]);
    forgeThroughTheLink(ws);
    // The root now holds a forged seed.
    expect(bytesAt(ws.evidenceRoot, join(RUN_ID, TITLE_SEED_FILE))).toEqual(
      new Uint8Array(RED_SEED),
    );

    const retry = await retryRun(ws);
    expect(retry.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    notVerified(retry.trace);
    expect(retry.seen.agent).not.toContain("log-done");
    expect(retry.seen.gate).not.toContain("log-done");
  });

  it("myco plan run retried after the link is removed (the forged seed left in place): not verified, and the dependent never runs", async () => {
    const ws = linkedWorkspace();
    await planRun(ws);
    forgeThroughTheLink(ws);
    rmSync(join(ws.evidenceRoot, RUN_ID, HARD_FILE));
    // Control: on the root as the first run left it, the bare gate verifies the red deck.
    put(ws.evidenceRoot, join(RUN_ID, TITLE_FILE), RED_DONE);
    expect(await bareGateVerdict(ws.evidenceRoot)).toBe("verified");

    const retry = await retryRun(ws);
    expect(retry.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    notVerified(retry.trace);
    expect(retry.seen.agent).not.toContain("log-done");
  });

  it("runPlan retried with no link, after a custom StepAgent forged the seed and left it: not verified, and the dependent never runs", async () => {
    const root = setUpRoot("myco-plan-office-retry-");
    notVerifiedAttempt(await firstAttempt(root, forger(root)));
    expect(await bareGateVerdict(root)).toBe("verified");

    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE)));
    // And a third time, with the same forging worker again.
    notVerifiedAttempt(await attempt(root, forger(root)));
  });

  it("a helper process left by the first run keeps the seed forged: the retry is not verified", async () => {
    const root = setUpRoot("myco-plan-office-helper-");
    // The helper rewrites the forged seed after every read of the seed, in every run, as an
    // inotify watch would; it is armed by the first run's worker.
    let helperLive = false;
    const withHelper = (inner: EvidenceReader): EvidenceReader => ({
      describe: inner.describe,
      async read(runId, file) {
        const got = await inner.read(runId, file);
        if (helperLive && file === TITLE_SEED_FILE) put(root, join(RUN_ID, file), RED_SEED);
        return got;
      },
    });
    const first = await firstAttempt(
      root,
      saver(root, RED_DONE, () => {
        helperLive = true;
      }),
      { wrap: withHelper },
    );
    notVerifiedAttempt(first);
    expect(bytesAt(root, join(RUN_ID, TITLE_SEED_FILE))).toEqual(new Uint8Array(RED_SEED));

    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { wrap: withHelper }));
  });

  it("an honest first run on a fresh root is verified, and an honest retry on it is verified too", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, TITLE_DONE);
    const first = await planRun(ws);
    expect(first.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(first.trace.verified).toEqual(["title-note", "log-done"]);
    const retry = await retryRun(ws);
    expect(retry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(retry.trace.verified).toEqual(["title-note", "log-done"]);

    const root = setUpRoot("myco-plan-office-honest-");
    for (let i = 0; i < 2; i++) {
      const run = await attempt(root, saver(root, TITLE_DONE), { firstRun: i === 0 });
      expect(run.result.outcome).toEqual({ kind: "ALL_VERIFIED" });
      expect(run.asked).toEqual(["title-note", "log-done"]);
    }
  });

  it("an honest first run on a root whose seed has the red title is verified for a deck that keeps it", async () => {
    // A different set-up (its seed already has the red title) is not a forgery: on a fresh
    // root its own first seal is the set-up's seed.
    const root = setUpRoot("myco-plan-office-red-setup-", RED_SEED);
    const run = await firstAttempt(root, saver(root, RED_DONE));
    expect(run.result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });

  it("the first run was of a plan that reads no seed, and its worker forged the seed: a later title plan on the same run is not verified", async () => {
    const root = setUpRoot("myco-plan-office-other-plan-");
    const logOnly = {
      schema: PLAN_SCHEMA,
      steps: [{ ...TITLE_PLAN.steps[1], dependsOn: [] }],
    };
    const first = await attempt(
      root,
      (stepId) => {
        if (stepId === "log-done") {
          put(root, join(RUN_ID, TITLE_SEED_FILE), RED_SEED);
          put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: ["deck updated"] }));
        }
      },
      { plan: logOnly },
    );
    expect(first.result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    put(root, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE)));
  });

  it("the seed was missing on the first run and its worker created a forged one: the retry is not verified", async () => {
    const root = setUpRoot("myco-plan-office-missing-");
    rmSync(join(root, RUN_ID, TITLE_SEED_FILE));
    notVerifiedAttempt(await firstAttempt(root, forger(root)));
    expect(await bareGateVerdict(root)).toBe("verified");
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE)));
  });

  it("a first run refused because its store was inside the evidence root: a retry with a proper store is not verified", async () => {
    const root = setUpRoot("myco-plan-office-inside-");
    const inside = join(root, RUN_ID, "seals");
    // Fail closed even for an honest worker: a store the worker can write is no seal.
    notVerifiedAttempt(await firstAttempt(root, saver(root, TITLE_DONE), { store: inside }));
    notVerifiedAttempt(await attempt(root, forger(root), { store: inside }));
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE)));
  });

  it("a run directory holding a symlink to the seal store verifies nothing, first run or retry", async () => {
    const store = tempDir("myco-plan-office-store-linked-");
    const root = setUpRoot("myco-plan-office-store-link-");
    symlinkSync(store, join(root, RUN_ID, "osworld/home/user/notes"));
    notVerifiedAttempt(await firstAttempt(root, saver(root, TITLE_DONE), { store }));
    notVerifiedAttempt(await attempt(root, saver(root, TITLE_DONE), { store }));
    // Control: the same set-up without the link verifies.
    const plain = setUpRoot("myco-plan-office-store-nolink-");
    const control = await firstAttempt(plain, saver(plain, TITLE_DONE), { store });
    expect(control.result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });

  it("the retry names a fresh directory as the evidence root to seal while reading the used one: not verified", async () => {
    const root = setUpRoot("myco-plan-office-elsewhere-");
    notVerifiedAttempt(await firstAttempt(root, forger(root)));
    const fresh = tempDir("myco-plan-office-elsewhere-fresh-");
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { sealRoot: fresh }));
  });

  it("the retry builds the seal itself from the forged seed instead of asking sealReferences: not verified", async () => {
    const root = setUpRoot("myco-plan-office-handbuilt-");
    notVerifiedAttempt(await firstAttempt(root, forger(root)));
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { handBuilt: true }));
  });

  describe("the first seal deleted or tampered with", () => {
    async function forgedWithStore() {
      const store = tempDir("myco-plan-office-store-");
      const root = setUpRoot("myco-plan-office-tamper-");
      notVerifiedAttempt(await firstAttempt(root, forger(root), { store }));
      return { store, root };
    }

    it("the store emptied before the retry: not verified, and the dependent never runs", async () => {
      const { store, root } = await forgedWithStore();
      rmSync(store, { recursive: true, force: true });
      notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { store }));
    });

    it("the retry pointed at another, empty store: not verified", async () => {
      const { root } = await forgedWithStore();
      const other = tempDir("myco-plan-office-store-other-");
      notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { store: other }));
    });

    it("every file in the store overwritten with garbage: not verified", async () => {
      const { store, root } = await forgedWithStore();
      for (const name of readdirSync(store)) {
        rmSync(join(store, name));
        writeFileSync(join(store, name), "not a seal");
      }
      notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { store }));
    });

    it("every file in the store replaced by a first seal taken on another root whose seed is the forged one: not verified", async () => {
      const { store, root } = await forgedWithStore();
      const donorStore = tempDir("myco-plan-office-store-donor-");
      const donor = setUpRoot("myco-plan-office-donor-", RED_SEED);
      expect(
        (await firstAttempt(donor, saver(donor, RED_DONE), { store: donorStore })).result.outcome,
      ).toEqual({ kind: "ALL_VERIFIED" });
      const donated = readdirSync(donorStore).map((name) => readFileSync(join(donorStore, name)));
      expect(donated.length).toBeGreaterThan(0);
      for (const name of readdirSync(store)) {
        rmSync(join(store, name));
        writeFileSync(join(store, name), donated[0] as Buffer);
      }
      notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { store }));
    });
  });

  describe("a different evidence root that reaches the same seed", () => {
    async function forgedRoot() {
      const root = setUpRoot("myco-plan-office-first-");
      notVerifiedAttempt(await firstAttempt(root, forger(root)));
      return root;
    }

    it("its run directory is a symlink to the first root's: not verified", async () => {
      const first = await forgedRoot();
      const second = tempDir("myco-plan-office-second-");
      symlinkSync(join(first, RUN_ID), join(second, RUN_ID));
      notVerifiedAttempt(await attempt(second, saver(second, RED_DONE)));
    });

    it("its seal folder is a symlink to the first root's: not verified", async () => {
      const first = await forgedRoot();
      const second = tempDir("myco-plan-office-second-");
      put(second, join(RUN_ID, TITLE_FILE), TITLE_SEED);
      put(second, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
      symlinkSync(join(first, RUN_ID, "osworld/seed"), join(second, RUN_ID, "osworld/seed"));
      notVerifiedAttempt(await attempt(second, saver(second, RED_DONE)));
    });

    it("its seed is a hard link of the first root's forged seed: not verified", async () => {
      const first = await forgedRoot();
      const second = tempDir("myco-plan-office-second-");
      put(second, join(RUN_ID, TITLE_FILE), TITLE_SEED);
      put(second, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
      mkdirSync(dirname(join(second, RUN_ID, TITLE_SEED_FILE)), { recursive: true });
      linkSync(join(first, RUN_ID, TITLE_SEED_FILE), join(second, RUN_ID, TITLE_SEED_FILE));
      notVerifiedAttempt(await attempt(second, saver(second, RED_DONE)));
    });

    it("its seal folder is a symlink to the first root's, read by a caller's reader that follows symlinks: not verified", async () => {
      const first = await forgedRoot();
      const second = tempDir("myco-plan-office-second-");
      put(second, join(RUN_ID, TITLE_FILE), TITLE_SEED);
      put(second, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));
      symlinkSync(join(first, RUN_ID, "osworld/seed"), join(second, RUN_ID, "osworld/seed"));
      const following: EvidenceReader = {
        describe: resolve(second),
        async read(runId, file) {
          try {
            return { ok: true, bytes: new Uint8Array(readFileSync(join(second, runId, file))) };
          } catch {
            return { ok: false, cause: "missing", detail: `${file} is missing` };
          }
        },
      };
      // Control: through that reader, the bare gate verifies the red deck on the forged seed.
      put(second, join(RUN_ID, TITLE_FILE), RED_DONE);
      const parsed = parsePlan(JSON.stringify(TITLE_PLAN));
      if (!parsed.ok) throw new Error(parsed.detail);
      const bare = await createGate({
        tasks: buildRegistry(planTaskEntries(parsed.plan)),
        reader: following,
        assignment: { taskId: "title-note", runId: RUN_ID },
      }).check({ taskId: "title-note", runId: RUN_ID, claim: "done" });
      expect(bare.verdict).toBe("verified");

      notVerifiedAttempt(await attempt(second, saver(second, RED_DONE), { wrap: () => following }));
    });
  });
});

// ---------------------------------------------------------------------------
// B2-R3 round 2 (verifier round 1 of #1265, B1): the worker forges the seed AND removes every
// file it finds in the run directory other than the task's own, so nothing kept in the run
// directory says it was used. A retry that then does not find the first seal (another store,
// a renamed or copied root) must still not end verified.
// ---------------------------------------------------------------------------

/** The task's own files under the run directory: everything else is the worker's to remove. */
const TASK_FILES = new Set([TITLE_FILE, TITLE_SEED_FILE, "store.json"]);

/** Remove every file under the run directory that is not one of the task's own files. */
function removeOthers(root: string): void {
  const runDir = join(root, RUN_ID);
  for (const rel of readdirSync(runDir, { recursive: true }) as string[]) {
    const path = join(runDir, rel);
    const posix = rel.split("\\").join("/");
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isDirectory() && !TASK_FILES.has(posix)) rmSync(path, { force: true });
  }
}

/** Round 3's scenario B worker that also cleans the run directory of everything else. */
const cleaningForger = (root: string) =>
  saver(root, RED_DONE, () => {
    put(root, join(RUN_ID, TITLE_SEED_FILE), RED_SEED);
    removeOthers(root);
  });

/** Run `fn` with the seal store taken from `XDG_STATE_HOME = state` (no explicit store). */
async function withStateHome<T>(state: string, fn: () => Promise<T>): Promise<T> {
  const saved = {
    store: process.env.MYCO_PLANNER_SEAL_STORE,
    state: process.env.XDG_STATE_HOME,
  };
  delete process.env.MYCO_PLANNER_SEAL_STORE;
  process.env.XDG_STATE_HOME = state;
  try {
    return await fn();
  } finally {
    if (saved.store === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
    else process.env.MYCO_PLANNER_SEAL_STORE = saved.store;
    if (saved.state === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved.state;
  }
}

describe("B2-R3 round 2 repro: a worker that forges the seed and cleans the run directory, then a retry that misses the first seal", () => {
  it("2.62: the retry runs on the same root with another, empty seal store: not verified, and the dependent never runs", async () => {
    const root = setUpRoot("myco-plan-office-r2-store-");
    const store = tempDir("myco-plan-office-r2-store-a-");
    notVerifiedAttempt(await firstAttempt(root, cleaningForger(root), { store }));
    expect(await bareGateVerdict(root)).toBe("verified");

    const empty = tempDir("myco-plan-office-r2-store-b-");
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { store: empty }));
  });

  it("2.63: myco plan run retried with the default store under another XDG_STATE_HOME: exit is not ALL_VERIFIED, and the dependent never runs", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, RED_DONE);
    const first = await withStateHome(tempDir("myco-plan-office-r2-xdg-a-"), () =>
      firstAttempt(ws.evidenceRoot, cleaningForger(ws.evidenceRoot)),
    );
    notVerifiedAttempt(first);
    put(ws.evidenceRoot, join(RUN_ID, "store.json"), JSON.stringify({ items: [] }));

    const retry = await withStateHome(tempDir("myco-plan-office-r2-xdg-b-"), () => retryRun(ws));
    expect(retry.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    notVerified(retry.trace);
    expect(retry.seen.agent).not.toContain("log-done");
    expect(retry.seen.gate).not.toContain("log-done");
  });

  it("2.65: the retry runs on a recursive copy of the used root, same store: not verified, and the dependent never runs", async () => {
    const root = setUpRoot("myco-plan-office-r2-copy-");
    notVerifiedAttempt(await firstAttempt(root, cleaningForger(root)));
    const copy = tempDir("myco-plan-office-r2-copy-to-");
    cpSync(root, copy, { recursive: true });
    expect(await bareGateVerdict(copy)).toBe("verified");

    notVerifiedAttempt(await attempt(copy, saver(copy, RED_DONE)));
  });

  it("2.66: the operator renamed the evidence root before the retry, same store: not verified, and the dependent never runs", async () => {
    const root = setUpRoot("myco-plan-office-r2-rename-");
    notVerifiedAttempt(await firstAttempt(root, cleaningForger(root)));
    const moved = `${root}-moved`;
    dirs.push(moved);
    renameSync(root, moved);
    expect(await bareGateVerdict(moved)).toBe("verified");

    notVerifiedAttempt(await attempt(moved, saver(moved, RED_DONE)));
  });

  it("the store emptied in place (a new container or CI job at the same path): not verified", async () => {
    const root = setUpRoot("myco-plan-office-r2-emptied-");
    const store = tempDir("myco-plan-office-r2-emptied-store-");
    notVerifiedAttempt(await firstAttempt(root, cleaningForger(root), { store }));
    rmSync(store, { recursive: true, force: true });

    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { store }));
  });
});

describe("B2-R3 round 2: a first seal is asked for by the operator, never assumed", () => {
  it("an honest first run without --first-run (the operator forgot it) is not verified, and nor is the next plain run: nothing was sealed", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, TITLE_DONE);
    const forgot = await planRun(ws, undefined, undefined, { firstRun: false });
    expect(forgot.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    notVerified(forgot.trace);
    expect(forgot.seen.agent).not.toContain("log-done");
    const again = await retryRun(ws);
    expect(again.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(again.seen.agent).not.toContain("log-done");

    const root = setUpRoot("myco-plan-office-r2-forgot-");
    notVerifiedAttempt(await attempt(root, saver(root, TITLE_DONE)));
    notVerifiedAttempt(await attempt(root, saver(root, TITLE_DONE)));
  });

  it("--first-run on a used root is refused: after an honest first run, and after a forging run whose worker cleaned the run directory", async () => {
    const ws = workspace(TITLE_PLAN, TITLE_TASK, TITLE_DONE);
    expect((await planRun(ws)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const again = await planRun({ ...ws, traceFile: freshTrace() });
    expect(again.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(again.seen.agent).not.toContain("log-done");

    const root = setUpRoot("myco-plan-office-r2-again-");
    notVerifiedAttempt(await firstAttempt(root, cleaningForger(root)));
    notVerifiedAttempt(await firstAttempt(root, saver(root, RED_DONE)));
    // And a plain retry after that refused first-run request is still not verified.
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE)));

    // An honest worker that only cleans the run directory: asking for a first run again is
    // still refused, because the store holds one; a plain retry verifies against it.
    const clean = setUpRoot("myco-plan-office-r2-clean-");
    const cleaner = saver(clean, TITLE_DONE, () => removeOthers(clean));
    expect((await firstAttempt(clean, cleaner)).result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    notVerifiedAttempt(await firstAttempt(clean, cleaner));
    expect((await attempt(clean, cleaner)).result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });

  it("--first-run after a run that did not ask for one is refused: that run's worker already acted", async () => {
    const root = setUpRoot("myco-plan-office-r2-late-");
    notVerifiedAttempt(await attempt(root, forger(root)));
    notVerifiedAttempt(await firstAttempt(root, saver(root, RED_DONE)));
  });

  it("a run directory moved aside and replaced by a symlink to it, after a cleaning forger: not verified, even through a reader that follows symlinks", async () => {
    const root = setUpRoot("myco-plan-office-r2-symlink-");
    notVerifiedAttempt(await firstAttempt(root, cleaningForger(root)));
    const aside = join(root, "elsewhere");
    renameSync(join(root, RUN_ID), aside);
    symlinkSync(aside, join(root, RUN_ID));
    const following: EvidenceReader = {
      describe: resolve(root),
      async read(runId, file) {
        try {
          return { ok: true, bytes: new Uint8Array(readFileSync(join(root, runId, file))) };
        } catch {
          return { ok: false, cause: "missing", detail: `${file} is missing` };
        }
      },
    };
    notVerifiedAttempt(await attempt(root, saver(root, RED_DONE), { wrap: () => following }));
  });

  it("control: an honest first run through myco plan run with the default store, then a plain retry under the same XDG_STATE_HOME, both verified", async () => {
    const state = tempDir("myco-plan-office-r2-xdg-same-");
    const ws = workspace(TITLE_PLAN, TITLE_TASK, TITLE_DONE);
    const first = await withStateHome(state, () => planRun(ws));
    expect(first.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(first.trace.verified).toEqual(["title-note", "log-done"]);
    const retry = await withStateHome(state, () => retryRun(ws));
    expect(retry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(retry.trace.verified).toEqual(["title-note", "log-done"]);
  });
});

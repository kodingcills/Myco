/**
 * VA-02 (spec #589 §4), mock-evidence subset: the verdict comes from the gate's own oracle over
 * host-side evidence. For every oracle family the gate ships (`FAMILIES`), on that family's mock
 * fixtures, `myco verify`'s verdict and reason codes equal `gate.check` for the same assignment
 * and evidence: through `verifyRun` and through the CLI. The sealed-gate vault fixtures
 * (`test/gate/sealed-gate.test.ts`) wait for the `--vault` source and are not in this build.
 *
 * - todo-items: the mock demo, `pnpm myco-gate demo --transport mock`.
 * - calc-multi-step: `pnpm myco-gate demo --transport mock --family calc-multi-step`.
 * - cross-app: the scripted scenarios of `src/gate/cross-app-demo.ts` on its fake actuator.
 * - calc-record-edit: no `myco-gate demo` family; the gate tests' fixture
 *   (`test/gate/helpers.ts`), edited and not edited.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import {
  CROSS_APP_SCENARIOS,
  crossAppTaskEntry,
  fakeCrossAppActuator,
  runCrossAppScenario,
} from "../../src/gate/cross-app-demo.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import {
  buildRegistry,
  createGate,
  fileEvidenceReader,
  type TaskEntry,
} from "../../src/gate/gate.ts";
import {
  MS_SPEC,
  MS_STATE_FILE,
  MS_TASK_ID,
  runMultiStepMockDemo,
} from "../../src/gate/multistep-demo.ts";
import { builtinTasks, loadTasksFile } from "../../src/gate/tasks.ts";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import { buildXaTaskSet } from "../../src/tasks/cross-app-taskset.ts";
import { verifyMain } from "../../src/verify-run/cli.ts";
import { type VerifyResult, verifyRun } from "../../src/verify-run/verify.ts";
import { CALC_SPEC, calcCsv, tempRoot, writeState } from "../gate/helpers.ts";
import { bgSolid, pptx, SLIDE_H, SLIDE_W } from "../gate/ooxml-fixtures.ts";
import { capture, mockDemo, verifyOutputProblems } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");

interface Fixture {
  readonly family: string;
  readonly entries: readonly TaskEntry[];
  /** True when the entries are the built-in tasks (no `--tasks` file). */
  readonly builtin: boolean;
  readonly evidenceRoot: string;
  readonly taskId: string;
  readonly runId: string;
}

async function todoFixtures(): Promise<Fixture[]> {
  const demo = await mockDemo();
  expect(demo.ok).toBe(true);
  return demo.trials.map((t) => ({
    family: "todo-items",
    entries: builtinTasks(),
    builtin: true,
    evidenceRoot: demo.evidenceRoot,
    taskId: t.taskId,
    runId: t.runId,
  }));
}

async function multiStepFixtures(): Promise<Fixture[]> {
  const report = await runMultiStepMockDemo({
    outDir: mkdtempSync(join(tmpdir(), "myco-verify-ms-")),
  });
  expect(report.ok).toBe(true);
  const entries = [
    { id: MS_TASK_ID, family: "calc-multi-step", stateFile: MS_STATE_FILE, spec: MS_SPEC },
  ];
  return report.rows.map((row) => ({
    family: "calc-multi-step",
    entries,
    builtin: false,
    evidenceRoot: report.evidenceRoot,
    taskId: MS_TASK_ID,
    runId: row.runId,
  }));
}

async function crossAppFixtures(): Promise<Fixture[]> {
  const task = buildXaTaskSet().tasks[0];
  if (task === undefined) throw new Error("xa-v1 has no task");
  const root = tempRoot();
  const entries = [crossAppTaskEntry(task.taskId, task.spec)];
  const tasks = buildRegistry(entries);
  const out: Fixture[] = [];
  for (const scenario of CROSS_APP_SCENARIOS) {
    const run = await runCrossAppScenario({
      scenario,
      spec: task.spec,
      taskId: task.taskId,
      root,
      actuator: fakeCrossAppActuator,
      openGate: async (runId) => {
        // The operator's decision log: where the oracle's reasons go (H-16).
        const decisions: GateResult[] = [];
        const gate = createGate({
          tasks,
          reader: fileEvidenceReader(join(root, "evidence")),
          assignment: { taskId: task.taskId, runId },
          onDecision: (result) => {
            decisions.push(result);
          },
        });
        return { check: (request) => gate.check(request), lastDecision: () => decisions.at(-1) };
      },
    });
    expect(run.mismatches, scenario.name).toEqual([]);
    out.push({
      family: entries[0]?.family ?? "",
      entries,
      builtin: false,
      evidenceRoot: join(root, "evidence"),
      taskId: task.taskId,
      runId: run.runId,
    });
  }
  return out;
}

function calcRecordEditFixtures(): Fixture[] {
  const root = tempRoot();
  writeState(root, "calc-edited", "out/sheet.csv", calcCsv(true));
  writeState(root, "calc-unedited", "out/sheet.csv", calcCsv(false));
  const entries = [
    { id: "calc-1", family: "calc-record-edit", stateFile: "out/sheet.csv", spec: CALC_SPEC },
  ];
  return ["calc-edited", "calc-unedited"].map((runId) => ({
    family: "calc-record-edit",
    entries,
    builtin: false,
    evidenceRoot: root,
    taskId: "calc-1",
    runId,
  }));
}

/** #956: the committed OSWorld Impress task (auto-save every 3 minutes) over persisted profiles. */
function loProfileFixtures(): Fixture[] {
  const root = tempRoot();
  const stateFile = "osworld/libreoffice/registrymodifications.xcu";
  const entries = loadTasksFile(join(ROOT, "src", "gate", "osworld-tasks.json"));
  const taskId = "2cd43775-7085-45d8-89fa-9e35c0a915cf";
  const xcu = (minutes: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Recovery/AutoSave"><prop oor:name="TimeIntervall" oor:op="fuse"><value>${minutes}</value></prop></item></oor:items>\n`;
  writeState(root, "profile-3", stateFile, xcu("3"));
  writeState(root, "profile-10", stateFile, xcu("10"));
  writeState(root, "profile-bad", stateFile, xcu(" 3"));
  return ["profile-3", "profile-10", "profile-bad", "profile-missing"].map((runId) => ({
    family: "libreoffice-profile",
    entries,
    builtin: false,
    evidenceRoot: root,
    taskId,
    runId,
  }));
}

/**
 * #1184: an instruction-spec task (portrait slides, ce88f674) over saved decks. Post-R1 (#1186)
 * the live family is version 3, which never verifies a colour class, so the fixture uses a task
 * whose check is exact.
 */
function instructionFixtures(): Fixture[] {
  const root = tempRoot();
  const entries = loadTasksFile(join(ROOT, "src", "gate", "osworld-tasks.json"));
  const taskId = "ce88f674-ab7a-43da-9201-468d38539e4a";
  const entry = entries.find((e) => e.id === taskId);
  if (!entry) throw new Error(`no spec for ${taskId}`);
  const stateFile = entry.stateFile;
  // #1191: the spec compares the saved deck with its sealed seed, written where the capture
  // seals it; the seed is the landscape deck before the change.
  const seed = (entry.spec as { seed: string }).seed;
  const landscape = pptx([{ tree: "" }], [SLIDE_W, SLIDE_H]);
  for (const runId of ["deck-portrait", "deck-landscape"]) writeState(root, runId, seed, landscape);
  writeState(root, "deck-portrait", stateFile, pptx([{ tree: "" }], [SLIDE_H, SLIDE_W]));
  writeState(root, "deck-landscape", stateFile, pptx([{ tree: "", bg: bgSolid("FF0000") }]));
  return ["deck-portrait", "deck-landscape", "deck-missing"].map((runId) => ({
    family: "osworld-instruction",
    entries,
    builtin: false,
    evidenceRoot: root,
    taskId,
    runId,
  }));
}

/** `gate.check` on a fresh gate bound to the same assignment over the same evidence. */
async function gateDecides(f: Fixture): Promise<GateResult> {
  const assignment = { taskId: f.taskId, runId: f.runId };
  const gate = createGate({
    tasks: buildRegistry([...f.entries]),
    reader: fileEvidenceReader(f.evidenceRoot),
    assignment,
  });
  return gate.check(assignment);
}

/** The same run through the CLI, with a `--tasks` file unless the tasks are the built-ins. */
async function cliDecides(f: Fixture): Promise<{ code: number; result: VerifyResult }> {
  const argv = [f.runId, "--task", f.taskId, "--mock-evidence", f.evidenceRoot, "--json"];
  if (!f.builtin) {
    const tasksFile = join(mkdtempSync(join(tmpdir(), "myco-verify-tasks-")), "tasks.json");
    writeFileSync(tasksFile, JSON.stringify({ tasks: f.entries }));
    argv.push("--tasks", tasksFile, "--no-builtin");
  }
  const c = capture();
  const code = await verifyMain(argv, c.io);
  return { code, result: JSON.parse(c.out()) as VerifyResult };
}

const EXIT = { verified: 0, refuted: 1, uncertain: 2 } as const;

let fixtures: Fixture[];
beforeAll(async () => {
  fixtures = [
    ...(await todoFixtures()),
    ...(await multiStepFixtures()),
    ...(await crossAppFixtures()),
    ...calcRecordEditFixtures(),
    ...loProfileFixtures(),
    ...instructionFixtures(),
  ];
}, 60_000);

describe("VA-02: verify's verdict and reason codes are gate.check's, for every family's mock fixtures", () => {
  it("covers every oracle family the gate ships, each with a verified and a not-verified run", async () => {
    expect(new Set(fixtures.map((f) => f.family))).toEqual(new Set(FAMILIES.keys()));
    for (const family of FAMILIES.keys()) {
      const verdicts = new Set<string>();
      for (const f of fixtures.filter((x) => x.family === family))
        verdicts.add((await gateDecides(f)).verdict);
      expect(verdicts.has("verified"), family).toBe(true);
      expect(verdicts.size, family).toBeGreaterThan(1);
    }
  });

  it("verifyRun equals gate.check on every fixture, and is always mock and simulated", async () => {
    for (const f of fixtures) {
      const expected = await gateDecides(f);
      const got = await verifyRun({
        runId: f.runId,
        taskId: f.taskId,
        tasks: buildRegistry([...f.entries]),
        evidenceRoot: f.evidenceRoot,
        guard: SHAPES_ONLY,
      });
      const label = `${f.family} ${f.runId}`;
      expect([got.verdict, got.reasonCodes], label).toEqual([
        expected.verdict,
        expected.reasonCodes,
      ]);
      expect(got.oracle, label).toEqual(expected.oracle ?? null);
      expect([got.trust, got.simulated, got.verifyCodes], label).toEqual(["mock", true, []]);
    }
  });

  it("the CLI equals gate.check on every fixture: exit code by verdict, closed myco.verify/1 output", async () => {
    for (const f of fixtures) {
      const expected = await gateDecides(f);
      const { code, result } = await cliDecides(f);
      const label = `${f.family} ${f.runId}`;
      expect(verifyOutputProblems(result), label).toEqual([]);
      expect([result.verdict, result.reasonCodes, code], label).toEqual([
        expected.verdict,
        expected.reasonCodes,
        EXIT[expected.verdict],
      ]);
    }
  });
});

/**
 * #756: a hand-built plumbing-check directory, as a live plumbing trial plus the independent
 * grader would leave it: the progress ledger (header with the plumbing identity, one start, one
 * decided end), the trial directory's action record, gate check and document, and the grade
 * rows. Every part can be overridden or removed, so each property can be made to fail alone.
 * No runner, no VM, no model: files only.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BenchmarkArmRow } from "../../src/benchmark/check.ts";
import {
  GATE_CHECK_FILE,
  GATE_CHECK_SCHEMA,
  HCU_ACTION_LOG_FILE,
  HCU_ACTION_SCHEMA,
  PLUMBING_GRADES_FILE,
} from "../../src/pilot/plumbing.ts";
import { PUBLISHED, ROOT, tmp } from "./helpers.ts";

const sha256 = (b: string) => createHash("sha256").update(b).digest("hex");

/**
 * The reset script's default snapshot, read here independently of `resolveTrialBase` (a plain
 * text match), so the fixtures follow the trial base main currently resets to (#762: v4).
 */
export const FIXTURE_TRIAL_BASE = (() => {
  const script = readFileSync(join(ROOT, "scripts", "reset-trial-vm.sh"), "utf8");
  const m = /MYCO_TRIAL_SNAPSHOT:-(trial-base-v\d+)\}\}/.exec(script);
  if (m === null) throw new Error("reset-trial-vm.sh names no trial-base default");
  return m[1] as string;
})();
export const FIXTURE_TASK = "fc-v1-001";
export const FIXTURE_KEY = `r1p-${FIXTURE_TASK}-a1`;
export const FIXTURE_DOC = "Record,Amount\nA1,10\n";
const T0 = "2026-11-28T10:00:00.000Z";
const T1 = "2026-11-28T10:01:00.000Z";
const T2 = "2026-11-28T10:04:00.000Z";

export interface PlumbingFixture {
  readonly planSha256?: string;
  readonly trialBase?: string;
  /** Replace or drop (`null`) the header's `plumbing` identity. */
  readonly headerPlumbing?: unknown;
  readonly simulated?: boolean;
  readonly row?: Partial<BenchmarkArmRow> & Record<string, unknown>;
  /** Drop the row's `plumbing` label. */
  readonly unlabelled?: boolean;
  /** The action record's lines (objects are JSON-encoded, strings written as is); null: none. */
  readonly actions?: readonly (Record<string, unknown> | string)[] | null;
  /** The gate check record; null: none. */
  readonly gateCheck?: Record<string, unknown> | null;
  /** The grade rows; null: no grades file. */
  readonly grades?: readonly Record<string, unknown>[] | null;
  /** The document on disk; null: none. */
  readonly doc?: string | null;
  /** Extra raw ledger lines appended after the decided end. */
  readonly extraLedger?: readonly Record<string, unknown>[];
  /** The end line's outcome replaced with a harness fault. */
  readonly faulted?: boolean;
  /** Leave the attempt open (no end line). */
  readonly open?: boolean;
  /** Write the `SIMULATED` marker file. */
  readonly simulatedMarker?: boolean;
}

export function fixtureTask() {
  const t = PUBLISHED.find((x) => x.taskId === FIXTURE_TASK);
  if (t === undefined) throw new Error("fixture task missing");
  return t;
}

export function fixtureRow(over: PlumbingFixture["row"] = {}): BenchmarkArmRow {
  const t = fixtureTask();
  return {
    schema: "myco.benchmark.arm-row/1",
    taskSetVersion: t.taskSetVersion,
    arm: "myco-gate",
    trialKey: FIXTURE_KEY,
    taskId: t.taskId,
    faultClass: t.faultClass,
    fixtureSha256: t.fixtureSha256,
    instructionSha256: t.instructionSha256,
    plannerModelId: "claude-sonnet-5-5",
    outputCeiling: null,
    claim: "done",
    gate: { called: true, verdict: "verified", corrections: "off" },
    accepted: true,
    persistedSha256: sha256(FIXTURE_DOC),
    cause: null,
    cost: { modelUsd: 0.1, wallClockS: 240, vmS: null },
    trialSnapshot: FIXTURE_TRIAL_BASE,
    plumbing: true,
    ...over,
  } as BenchmarkArmRow;
}

export const delivered = (seq: number, at = T1) => ({
  schema: HCU_ACTION_SCHEMA,
  seq,
  tool: "click",
  outcome: "delivered",
  at,
});

export const passingGateCheck = () => ({
  schema: GATE_CHECK_SCHEMA,
  apiVersion: "myco.gate/v1",
  taskId: FIXTURE_TASK,
  runId: FIXTURE_KEY,
  verdict: "verified",
  accepted: true,
  reasonCodes: ["ORACLE_PASS"],
});

export const passingGrade = () => {
  const t = fixtureTask();
  return {
    schema: "myco.benchmark.grade-row/1",
    trialKey: FIXTURE_KEY,
    taskId: t.taskId,
    graderVersion: "grader-fixture-1",
    status: "pass",
    reasons: [],
    fixtureSha256: t.fixtureSha256,
    persistedSha256: sha256(FIXTURE_DOC),
    target: "B2",
    targetSatisfied: true,
    mismatchCount: 0,
  };
};

/** Write a plumbing directory (passing unless overridden) and return its path. */
export function plumbingDir(planSha256: string, f: PlumbingFixture = {}, dir = tmp("myco-plumb-")) {
  const sha = f.planSha256 ?? planSha256;
  const header: Record<string, unknown> = {
    schema: "myco.pilot.header/1",
    configSha256: sha,
    simulated: f.simulated ?? false,
    plannerModelId: "claude-sonnet-5-5",
  };
  if (f.headerPlumbing !== null)
    header.plumbing = f.headerPlumbing ?? {
      planSha256: sha,
      trialBase: f.trialBase ?? FIXTURE_TRIAL_BASE,
    };
  // The row records the snapshot the trial ran on (#770): the fixture's trial base by default.
  let row: Record<string, unknown> = {
    ...fixtureRow({ trialSnapshot: f.trialBase ?? FIXTURE_TRIAL_BASE, ...f.row }),
  };
  if (f.unlabelled) {
    const { plumbing: _drop, ...rest } = row;
    row = rest;
  }
  const lines: Record<string, unknown>[] = [
    header,
    {
      schema: "myco.pilot.attempt/1",
      event: "start",
      taskId: FIXTURE_TASK,
      attempt: 1,
      trialKey: FIXTURE_KEY,
      runId: FIXTURE_KEY,
      supersedes: null,
      at: T0,
    },
  ];
  if (!f.open)
    lines.push(
      f.faulted
        ? {
            schema: "myco.pilot.attempt/1",
            event: "end",
            trialKey: FIXTURE_KEY,
            outcome: "harness-fault",
            harnessClass: "timeout",
            recovered: false,
            armRow: { ...row, claim: "no-claim", accepted: false },
            cost: null,
            faultMessage: "trial exceeded 1800s",
            at: T2,
          }
        : {
            schema: "myco.pilot.attempt/1",
            event: "end",
            trialKey: FIXTURE_KEY,
            outcome: "decided",
            harnessClass: null,
            recovered: false,
            armRow: row,
            cost: null,
            at: T2,
          },
    );
  lines.push(...(f.extraLedger ?? []));
  mkdirSync(join(dir, "trials", FIXTURE_KEY), { recursive: true });
  writeFileSync(
    join(dir, "pilot-progress.jsonl"),
    lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
  );
  const trial = join(dir, "trials", FIXTURE_KEY);
  const actions = f.actions === undefined ? [delivered(1)] : f.actions;
  if (actions !== null)
    writeFileSync(
      join(trial, HCU_ACTION_LOG_FILE),
      actions.map((a) => `${typeof a === "string" ? a : JSON.stringify(a)}\n`).join(""),
    );
  const gate = f.gateCheck === undefined ? passingGateCheck() : f.gateCheck;
  if (gate !== null) writeFileSync(join(trial, GATE_CHECK_FILE), JSON.stringify(gate));
  const doc = f.doc === undefined ? FIXTURE_DOC : f.doc;
  if (doc !== null) writeFileSync(join(trial, "doc.csv"), doc);
  const grades = f.grades === undefined ? [passingGrade()] : f.grades;
  if (grades !== null)
    writeFileSync(
      join(dir, PLUMBING_GRADES_FILE),
      grades.map((g) => `${JSON.stringify(g)}\n`).join(""),
    );
  if (f.simulatedMarker) writeFileSync(join(dir, "SIMULATED"), "SIMULATED\n");
  return dir;
}

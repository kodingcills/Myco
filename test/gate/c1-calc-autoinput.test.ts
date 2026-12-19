/**
 * #1428 (#1426 verifier note N1): C1 opens its CSV with every column as Text (#1426), and Calc's
 * AutoInput then auto-completes typed text that is a strict prefix of another entry in its
 * column. A local headless LibreOffice 24.2 with C1's exact profile and CSV filter, the values
 * typed into Calc's grid window through VCL (UITest), Enter, then Ctrl+S
 * (`scripts/c1-autoinput-repro.ts`), saved:
 *
 *  - `60` typed into C4 (qty; `606` is in C3) as `606`;
 *  - `2020` typed into D7 (joined; `2020-01-19`, `2020-01-13`, `2020-03-07` above) as `2020-0`;
 *  - `Ada` typed into B2 (name; `Ada Nakamura`, `Ada Ortiz` below) as `Ada `.
 *
 * Every other cell was the seed's, byte for byte (apart from LF line ends on Linux). With
 * C1's profile turning AutoInput off (`C1_PLAN_CALC_PROFILE_XCU`, src/planner/c1-guest.ts;
 * pinned in test/planner/c1-guest.test.ts), the same run saved each typed value exactly.
 *
 * The gate is right to refute the auto-completed file, and it stays unchanged: the fix is in
 * what Calc writes. Everything here is gate-side and offline: no model, no VM, no LibreOffice.
 */
import { describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import { type CellEdit, documentCsv, targetRef } from "../../src/gate/calc-document.ts";
import { buildRegistry, fileEvidenceReader, type TaskEntry } from "../../src/gate/gate.ts";
import { operatorGate, tempRoot, writeState } from "./helpers.ts";

const SEED = "fc-v1-c-07";

const crlf = (text: string) => text.replaceAll("\n", "\r\n");

/** Each repro edit, the cell it targets, and what Calc saved there with AutoInput on. */
const REPRO: readonly { edit: CellEdit; cell: string; completed: string }[] = [
  { edit: { rowKey: "EMP-0003", column: "qty", newValue: "60" }, cell: "C4", completed: "606" },
  {
    edit: { rowKey: "EMP-0006", column: "joined", newValue: "2020" },
    cell: "D7",
    completed: "2020-0",
  },
  { edit: { rowKey: "EMP-0001", column: "name", newValue: "Ada" }, cell: "B2", completed: "Ada " },
];

function task(id: string, edit: CellEdit): TaskEntry {
  return {
    id,
    family: "calc-record-edit",
    stateFile: `${id}.csv`,
    spec: { fixtureSeed: SEED, ...edit },
  };
}

/** #1428's exact repro: qty and joined typed into one document, as one two-step task. */
const TWO_STEPS: readonly CellEdit[] = [
  { rowKey: "EMP-0003", column: "qty", newValue: "60" },
  { rowKey: "EMP-0006", column: "joined", newValue: "2020" },
];
const TWO_TASK: TaskEntry = {
  id: "qty-joined",
  family: "calc-multi-step",
  stateFile: "qty-joined.csv",
  spec: { fixtureSeed: SEED, steps: TWO_STEPS },
};

async function check(entry: TaskEntry, csv: string): Promise<GateResult> {
  const root = tempRoot();
  writeState(root, "r", entry.stateFile, csv);
  return operatorGate({
    tasks: buildRegistry([entry]),
    reader: fileEvidenceReader(root),
    assignment: { taskId: entry.id, runId: "r" },
  }).check({ taskId: entry.id, runId: "r" });
}

function verdicts(result: GateResult): string {
  return (result.checkpoints?.verdicts ?? [])
    .map((cp) => (cp.verdict === "verified" ? "V" : "R"))
    .join("");
}

describe("#1428 the repro cells: each typed value is a strict prefix of another entry in its column", () => {
  const seedRows = documentCsv(SEED, [])
    .trimEnd()
    .split("\n")
    .map((l) => l.split(","));
  it.each(REPRO)(
    "$cell ($edit.column): $edit.newValue → $completed",
    ({ edit, cell, completed }) => {
      expect(targetRef(SEED, edit)).toBe(cell);
      const col = cell.charCodeAt(0) - 65;
      const others = seedRows
        .slice(1)
        .filter((_, i) => i + 2 !== Number(cell.slice(1)))
        .map((r) => r[col] as string);
      // A strict prefix of at least one other entry, and the completion is a prefix of each match
      // (Calc completes to the matches' common prefix).
      const matches = others.filter((v) => v.startsWith(edit.newValue) && v !== edit.newValue);
      expect(matches.length).toBeGreaterThan(0);
      expect(completed.startsWith(edit.newValue)).toBe(true);
      expect(completed).not.toBe(edit.newValue);
      for (const m of matches) expect(m.startsWith(completed)).toBe(true);
    },
  );
});

describe("#1428 before: Calc's auto-completed save is refuted (the gate is unchanged, and right)", () => {
  it.each(REPRO)(
    "$cell: $edit.newValue saved as $completed → refuted, TARGET_MISMATCH only",
    async ({ edit, completed }) => {
      const saved = crlf(documentCsv(SEED, [{ ...edit, newValue: completed }]));
      const result = await check(task(`${edit.column}-prefix`, edit), saved);
      expect(result.verdict).toBe("refuted");
      expect(result.accepted).toBe(false);
      expect(result.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH"]);
    },
  );

  it("qty-joined (#1428's exact repro, one document): refuted at both checkpoints", async () => {
    const saved = crlf(
      documentCsv(SEED, [
        { ...(TWO_STEPS[0] as CellEdit), newValue: "606" },
        { ...(TWO_STEPS[1] as CellEdit), newValue: "2020-0" },
      ]),
    );
    const result = await check(TWO_TASK, saved);
    expect(result.verdict).toBe("refuted");
    expect(result.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH"]);
    expect(verdicts(result)).toBe("RR");
  });
});

describe("#1428 after: with AutoInput off Calc saves the value typed, and it is verified", () => {
  it.each(REPRO)(
    "$cell: $edit.newValue saved as typed → verified (LF and CRLF)",
    async ({ edit }) => {
      for (const saved of [documentCsv(SEED, [edit]), crlf(documentCsv(SEED, [edit]))]) {
        const result = await check(task(`${edit.column}-prefix`, edit), saved);
        expect(result.verdict).toBe("verified");
        expect(result.accepted).toBe(true);
        expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
      }
    },
  );

  it("qty-joined → verified, both checkpoints", async () => {
    const result = await check(TWO_TASK, crlf(documentCsv(SEED, TWO_STEPS)));
    expect(result.verdict).toBe("verified");
    expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
    expect(verdicts(result)).toBe("VV");
  });

  it("one auto-completed step of two: refuted at that step only", async () => {
    const saved = crlf(
      documentCsv(SEED, [
        TWO_STEPS[0] as CellEdit,
        { ...(TWO_STEPS[1] as CellEdit), newValue: "2020-0" },
      ]),
    );
    const result = await check(TWO_TASK, saved);
    expect(result.verdict).toBe("refuted");
    expect(verdicts(result)).toBe("VR");
  });
});

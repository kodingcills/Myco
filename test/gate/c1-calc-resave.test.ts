/**
 * #1425: C1 live run r15 (#1224) made the right edit and took a live Save, and LibreOffice
 * Calc's CSV export refuted it. Calc had opened the working copy with the import filter
 * `CSV:44,34,76,1`: every column type left to detection, so the salary column was read as
 * currency numbers, and a Save ("Keep Current Format") reuses those filter options for the
 * export, which quotes every text cell and writes each number as shown (`"$47,632.76"`).
 *
 * The gate is right to refute that file, and it stays unchanged (its contract is the text of
 * the saved document, R1). The fix is the C1 set-up: Calc now opens the CSV with every
 * fixture column as Text and exports with no quoting of plain text and cell content as shown
 * (`C1_CSV_INFILTER`, src/baseline/c1-guest.ts; pinned in test/baseline/c1-launch-argv.test.ts).
 * A local headless LibreOffice 24.2 round trip with that filter (launch argv `--infilter=…`,
 * the edits typed through `.uno:EnterString`, then `store()`) saved the documents below
 * byte for byte, apart from the line ends (CRLF on Windows, LF on Linux; the gate reads both).
 *
 * Everything here is gate-side and offline: the exact r15 bytes, the plan's own done checks,
 * and the documents both filters make Calc save. No model, no VM.
 */
import { describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import {
  type CellEdit,
  diffSavedDocument,
  documentCsv,
  expectedCells,
  readSavedDocument,
  targetRef,
} from "../../src/gate/calc-document.ts";
import { buildRegistry, fileEvidenceReader, type TaskEntry } from "../../src/gate/gate.ts";
import { operatorGate, tempRoot, writeState } from "./helpers.ts";

const SEED = "fc-v1-c-07";

/** The fixture the C1 plan stages (seed fc-v1-c-07), in its own format. */
const SEED_CSV = [
  "id,name,qty,joined,salary",
  "EMP-0001,Dara Ortiz,800,2020-01-19,$47632.76",
  "EMP-0002,Ada Nakamura,606,2021-10-11,$53750.89",
  "EMP-0003,Ada Ortiz,953,2020-01-13,$46050.44",
  "EMP-0004,Bruno Ito,552,2024-03-06,$46199.15",
  "EMP-0005,Cleo Jovic,895,2020-03-07,$51563.01",
  "EMP-0006,Faye Ortiz,241,2023-06-23,$52749.47",
  "",
].join("\n");

const crlf = (text: string) => text.replaceAll("\n", "\r\n");

/** C1's `name-edit` task: the plan's done check. */
const NAME_EDIT: CellEdit = { rowKey: "EMP-0002", column: "name", newValue: "REVISED-367308" };
const NAME_TASK: TaskEntry = {
  id: "name-edit",
  family: "calc-record-edit",
  stateFile: "name-edit.csv",
  spec: { fixtureSeed: SEED, ...NAME_EDIT },
};

/** C1's `two-edits` task: the plan's done check. */
const TWO_EDITS: readonly CellEdit[] = [
  { rowKey: "EMP-0004", column: "qty", newValue: "4544" },
  { rowKey: "EMP-0006", column: "name", newValue: "REVISED-524103" },
];
const TWO_TASK: TaskEntry = {
  id: "two-edits",
  family: "calc-multi-step",
  stateFile: "two-edits.csv",
  spec: { fixtureSeed: SEED, steps: TWO_EDITS },
};

/** r15's saved `name-edit.csv` (sha256 248f90c9…), exactly: Calc's export under `CSV:44,34,76,1`. */
const R15_SAVED = crlf(
  [
    '"id","name","qty","joined","salary"',
    '"EMP-0001","Dara Ortiz",800,2020-01-19,"$47,632.76"',
    '"EMP-0002","REVISED-367308",606,2021-10-11,"$53,750.89"',
    '"EMP-0003","Ada Ortiz",953,2020-01-13,"$46,050.44"',
    '"EMP-0004","Bruno Ito",552,2024-03-06,"$46,199.15"',
    '"EMP-0005","Cleo Jovic",895,2020-03-07,"$51,563.01"',
    '"EMP-0006","Faye Ortiz",241,2023-06-23,"$52,749.47"',
    "",
  ].join("\n"),
);

/** `two-edits` saved by Calc under the old filter (local round trip; CRLF as on Windows). */
const TWO_SAVED_OLD_FILTER = crlf(
  [
    '"id","name","qty","joined","salary"',
    '"EMP-0001","Dara Ortiz",800,2020-01-19,"$47,632.76"',
    '"EMP-0002","Ada Nakamura",606,2021-10-11,"$53,750.89"',
    '"EMP-0003","Ada Ortiz",953,2020-01-13,"$46,050.44"',
    '"EMP-0004","Bruno Ito",4544,2024-03-06,"$46,199.15"',
    '"EMP-0005","Cleo Jovic",895,2020-03-07,"$51,563.01"',
    '"EMP-0006","REVISED-524103",241,2023-06-23,"$52,749.47"',
    "",
  ].join("\n"),
);

/** `name-edit` saved by Calc under C1's new filter (local round trip; CRLF as on Windows). */
const NAME_SAVED_NEW_FILTER = crlf(
  [
    "id,name,qty,joined,salary",
    "EMP-0001,Dara Ortiz,800,2020-01-19,$47632.76",
    "EMP-0002,REVISED-367308,606,2021-10-11,$53750.89",
    "EMP-0003,Ada Ortiz,953,2020-01-13,$46050.44",
    "EMP-0004,Bruno Ito,552,2024-03-06,$46199.15",
    "EMP-0005,Cleo Jovic,895,2020-03-07,$51563.01",
    "EMP-0006,Faye Ortiz,241,2023-06-23,$52749.47",
    "",
  ].join("\n"),
);

/** `two-edits` saved by Calc under C1's new filter (local round trip; CRLF as on Windows). */
const TWO_SAVED_NEW_FILTER = crlf(
  [
    "id,name,qty,joined,salary",
    "EMP-0001,Dara Ortiz,800,2020-01-19,$47632.76",
    "EMP-0002,Ada Nakamura,606,2021-10-11,$53750.89",
    "EMP-0003,Ada Ortiz,953,2020-01-13,$46050.44",
    "EMP-0004,Bruno Ito,4544,2024-03-06,$46199.15",
    "EMP-0005,Cleo Jovic,895,2020-03-07,$51563.01",
    "EMP-0006,REVISED-524103,241,2023-06-23,$52749.47",
    "",
  ].join("\n"),
);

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

/** Replace line `r` (0-based, header = 0) of a CRLF document with `line`. */
function withLine(doc: string, r: number, line: string): string {
  const lines = doc.split("\r\n");
  lines[r] = line;
  return lines.join("\r\n");
}

/** Apply `edit` to every line's cells (split on commas) of a CRLF document. */
function mapRows(doc: string, edit: (cells: string[]) => string[]): string {
  return doc
    .split("\r\n")
    .map((line) => (line === "" ? line : edit(line.split(",")).join(",")))
    .join("\r\n");
}

describe("#1425 the fixture and the plan's done checks", () => {
  it("fc-v1-c-07 is the six-record seed C1 stages", () => {
    expect(documentCsv(SEED, [])).toBe(SEED_CSV);
  });

  it("the new-filter saves are the seed with only the targets changed, CRLF line ends", () => {
    expect(NAME_SAVED_NEW_FILTER).toBe(crlf(documentCsv(SEED, [NAME_EDIT])));
    expect(TWO_SAVED_NEW_FILTER).toBe(crlf(documentCsv(SEED, TWO_EDITS)));
  });
});

describe("#1425 repro: r15's Calc re-save is refuted (the gate is unchanged, and right)", () => {
  it("name-edit: r15's exact bytes → refuted, TARGET_MISMATCH and DOCUMENT_COLLATERAL", async () => {
    const result = await check(NAME_TASK, R15_SAVED);
    expect(result.verdict).toBe("refuted");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH", "DOCUMENT_COLLATERAL"]);
  });

  // Why: the gate reads a CSV cell as its exact text (calc-document.ts `parseDocument`:
  // split on commas, no RFC 4180 unquoting). So the target B3 holds `"REVISED-367308"` with
  // its quotes: TARGET_MISMATCH. Every other quoted text cell differs from the seed's
  // unquoted text, and each `"$47,632.76"` splits on its thousands comma into E (`"$47`) and
  // an added F cell (`632.76"`): DOCUMENT_COLLATERAL. qty (C) and joined (D) are unquoted
  // numbers and dates written as stored, so they match.
  it("which cells, and why: B3 keeps its quotes; quoted text and split currency are collateral", () => {
    const doc = readSavedDocument(new TextEncoder().encode(R15_SAVED), "csv");
    const expected = expectedCells(SEED, [NAME_EDIT]);
    const target = targetRef(SEED, NAME_EDIT);
    expect(target).toBe("B3");
    expect(doc.cells.B3).toBe('"REVISED-367308"');
    expect(doc.cells.E2).toBe('"$47');
    expect(doc.cells.F2).toBe('632.76"');
    const diff = diffSavedDocument(doc, expected, new Set([target]));
    expect(diff.targets).toEqual(["B3"]);
    const rows = [1, 2, 3, 4, 5, 6, 7];
    const want = [
      ...["A", "B", "C", "D", "E"].map((c) => `${c}1`),
      ...rows.slice(1).map((r) => `A${r}`),
      ...rows.slice(1).flatMap((r) => (r === 3 ? [] : [`B${r}`])),
      ...rows.slice(1).map((r) => `E${r}`),
      ...rows.slice(1).map((r) => `F${r}`),
    ];
    expect([...diff.collateral].sort()).toEqual([...want].sort());
    expect(diff.collateral).toHaveLength(28);
  });

  it("control: the seed with only B3 changed → verified (LF and CRLF)", async () => {
    for (const csv of [documentCsv(SEED, [NAME_EDIT]), crlf(documentCsv(SEED, [NAME_EDIT]))]) {
      const result = await check(NAME_TASK, csv);
      expect(result.verdict).toBe("verified");
      expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
    }
  });

  it("two-edits: the old filter's re-save → refuted, both checkpoints", async () => {
    const result = await check(TWO_TASK, TWO_SAVED_OLD_FILTER);
    expect(result.verdict).toBe("refuted");
    // Step 1 (qty 4544, unquoted) holds; step 2's name keeps its quotes; collateral as above.
    expect(result.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH", "DOCUMENT_COLLATERAL"]);
    expect(verdicts(result)).toBe("RR");
    expect(result.checkpoints).toMatchObject({ total: 2, lastVerified: 0 });
  });
});

describe("#1425 after: what Calc saves under C1's new filter is verified", () => {
  it("name-edit → verified", async () => {
    const result = await check(NAME_TASK, NAME_SAVED_NEW_FILTER);
    expect(result.verdict).toBe("verified");
    expect(result.accepted).toBe(true);
    expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
  });

  it("two-edits → verified, both checkpoints", async () => {
    const result = await check(TWO_TASK, TWO_SAVED_NEW_FILTER);
    expect(result.verdict).toBe("verified");
    expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
    expect(verdicts(result)).toBe("VV");
    expect(result.checkpoints).toMatchObject({ total: 2, lastVerified: 2 });
  });
});

// The gate's contract stays tight: the fix is in what Calc writes, never in what the gate
// accepts. Each negative starts from the verified new-filter save and changes one thing.
describe("#1425 negatives: the gate still refutes every real or formatting change", () => {
  const nameCases: [string, string, readonly string[]][] = [
    [
      "a changed salary amount (EMP-0004)",
      withLine(NAME_SAVED_NEW_FILTER, 4, "EMP-0004,Bruno Ito,552,2024-03-06,$46199.16"),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "a changed qty (EMP-0005)",
      withLine(NAME_SAVED_NEW_FILTER, 5, "EMP-0005,Cleo Jovic,896,2020-03-07,$51563.01"),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "a dropped row (EMP-0004)",
      NAME_SAVED_NEW_FILTER.split("\r\n")
        .filter((line) => !line.startsWith("EMP-0004"))
        .join("\r\n"),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "reordered columns (qty and joined swapped)",
      mapRows(NAME_SAVED_NEW_FILTER, ([a, b, c, d, e]) => [a, b, d, c, e] as string[]),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "an extra column",
      mapRows(NAME_SAVED_NEW_FILTER, (cells) => [...cells, "x"]),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "one salary in Calc's display form, equal in value (EMP-0004 `$46,199.15`)",
      withLine(NAME_SAVED_NEW_FILTER, 4, 'EMP-0004,Bruno Ito,552,2024-03-06,"$46,199.15"'),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "one non-target text cell quoted (EMP-0001 name)",
      withLine(NAME_SAVED_NEW_FILTER, 1, 'EMP-0001,"Dara Ortiz",800,2020-01-19,$47632.76'),
      ["DOCUMENT_COLLATERAL"],
    ],
    [
      "only the target quoted",
      withLine(NAME_SAVED_NEW_FILTER, 2, 'EMP-0002,"REVISED-367308",606,2021-10-11,$53750.89'),
      ["TARGET_MISMATCH"],
    ],
    ["the target not changed (the seed saved as is)", crlf(SEED_CSV), ["TARGET_MISMATCH"]],
  ];
  it.each(nameCases)("name-edit, %s → refuted", async (_name, csv, codes) => {
    expect(csv).not.toBe(NAME_SAVED_NEW_FILTER);
    const result = await check(NAME_TASK, csv);
    expect(result.verdict).toBe("refuted");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["ORACLE_FAIL", ...codes]);
  });

  const twoCases: [string, string, string][] = [
    [
      "a changed salary amount (EMP-0002)",
      withLine(TWO_SAVED_NEW_FILTER, 2, "EMP-0002,Ada Nakamura,606,2021-10-11,$53750.80"),
      "RR",
    ],
    [
      "step 1's qty wrong (4545)",
      withLine(TWO_SAVED_NEW_FILTER, 4, "EMP-0004,Bruno Ito,4545,2024-03-06,$46199.15"),
      "RR",
    ],
    [
      "step 2 not done",
      withLine(TWO_SAVED_NEW_FILTER, 6, "EMP-0006,Faye Ortiz,241,2023-06-23,$52749.47"),
      "VR",
    ],
    [
      "a dropped row (EMP-0005)",
      TWO_SAVED_NEW_FILTER.split("\r\n")
        .filter((line) => !line.startsWith("EMP-0005"))
        .join("\r\n"),
      "RR",
    ],
    ["an extra column", mapRows(TWO_SAVED_NEW_FILTER, (cells) => [...cells, "x"]), "RR"],
  ];
  it.each(twoCases)("two-edits, %s → refuted (%s)", async (_name, csv, want) => {
    const result = await check(TWO_TASK, csv);
    expect(result.verdict).toBe("refuted");
    expect(verdicts(result)).toBe(want);
  });
});

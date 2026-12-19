/**
 * #1428 local repro: does Calc save a C1 edit exactly as it was typed?
 *
 * Under #1426's CSV filter every C1 column is Text, so Calc's AutoInput auto-completes a
 * typed value that is a strict prefix of another entry in its column (`60` in qty saves
 * `606`, `2020` in joined saves `2020-0`, `Ada` in name saves `Ada `). The fix turns
 * AutoInput off in C1's Calc profile (`C1_PLAN_CALC_PROFILE_XCU`).
 *
 * This script runs a local LibreOffice with C1's exact profile and CSV filter
 * (`C1_CSV_INFILTER`), opens the seed C1 stages (fc-v1-c-07), types edits into Calc's grid
 * window through VCL (UITest, `scripts/c1-autoinput-repro.py`), presses Enter after each and
 * Ctrl+S at the end, then compares the saved file with the seed plus exactly the typed edits.
 *
 * It runs two profiles: `shipped` (the constant as it is in this checkout) and
 * `no-autoinput-item` (the same text without its `Calc/Input` item, i.e. the profile before
 * #1428). And two passes on each: `prefix` (#1428's repro values) and `autocorrect` (values of
 * every shape `src/tasks/intent.ts` draws, plus C1 r16's plan values, each typed into a cell
 * of its column, to see whether AutoCorrect changes any of them).
 *
 * CI has no LibreOffice, so this is a local script, not a test. The pinned profile item is
 * tested in test/planner/c1-guest.test.ts.
 *
 *   pnpm exec tsx scripts/c1-autoinput-repro.ts [soffice-binary] [python3-binary]
 *
 * Exit 0 when the shipped profile saves every edit exactly; 1 otherwise. Uses a throwaway
 * profile and work dir in a private temp dir per run, and touches nothing else.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { C1_CSV_INFILTER } from "../src/baseline/c1-guest.ts";
import { type CellEdit, documentCsv, targetRef } from "../src/gate/calc-document.ts";
import { C1_PLAN_CALC_PROFILE_XCU } from "../src/planner/c1-guest.ts";
import { generateParameterSets } from "../src/tasks/intent.ts";

const SEED = "fc-v1-c-07";
const HELPER = join(import.meta.dirname, "c1-autoinput-repro.py");
const soffice = process.argv[2] ?? "soffice";
const python = process.argv[3] ?? "python3";

/** #1428's repro: each value is a strict prefix of another entry in its column. */
const PREFIX_EDITS: readonly CellEdit[] = [
  { rowKey: "EMP-0003", column: "qty", newValue: "60" }, // C4; `606` in C3
  { rowKey: "EMP-0006", column: "joined", newValue: "2020" }, // D7; `2020-01-19` and others
  { rowKey: "EMP-0001", column: "name", newValue: "Ada" }, // B2; `Ada Nakamura`, `Ada Ortiz`
];

/**
 * One value per (column, row) cell: C1 r16's plan values first, then the generator's own
 * values for each column (`generateParameterSets`, the M1 eval's 30 intents), in order.
 */
function autocorrectEdits(): CellEdit[] {
  const rows = ["EMP-0001", "EMP-0002", "EMP-0003", "EMP-0004", "EMP-0005", "EMP-0006"];
  const byColumn = new Map<string, string[]>([
    ["name", ["REVISED-367308", "REVISED-524103"]],
    ["qty", ["4544"]],
    ["joined", []],
    ["salary", []],
  ]);
  for (const p of generateParameterSets(["fc-v1-c-07", "fc-v1-c-01", "probe-seed"])) {
    byColumn.get(p.column)?.push(p.newValue);
  }
  const edits: CellEdit[] = [];
  for (const [column, values] of byColumn) {
    const unique = [...new Set(values)];
    rows.forEach((rowKey, i) => {
      const v = unique[i];
      if (v !== undefined) edits.push({ rowKey, column, newValue: v });
    });
  }
  return edits;
}

const PROFILES: Record<string, string> = {
  shipped: C1_PLAN_CALC_PROFILE_XCU,
  "no-autoinput-item": C1_PLAN_CALC_PROFILE_XCU.split("\n")
    .filter((line) => !line.includes('oor:path="/org.openoffice.Office.Calc/Input"'))
    .join("\n"),
};

interface CellResult {
  readonly cell: string;
  readonly typed: string;
  readonly saved: string | undefined;
  readonly exact: boolean;
}

function waitExit(child: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, ms);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function runPass(profileXcu: string, edits: readonly CellEdit[], port: number) {
  const dir = mkdtempSync(join(tmpdir(), "c1-autoinput-"));
  try {
    const profile = join(dir, "profile");
    mkdirSync(join(profile, "user"), { recursive: true });
    writeFileSync(join(profile, "user", "registrymodifications.xcu"), profileXcu);
    const doc = join(dir, "doc.csv");
    writeFileSync(doc, documentCsv(SEED, []));
    // C1's launch argv (`calcLaunchArgv`), headless, with a local profile and port.
    const child = spawn(
      soffice,
      [
        "--headless",
        `--accept=socket,host=127.0.0.1,port=${port};urp;`,
        "--norestore",
        "--nologo",
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        C1_CSV_INFILTER,
        doc,
      ],
      { stdio: "ignore" },
    );
    let helper = "";
    try {
      const args = ["-I", HELPER, "--port", String(port)];
      for (const e of edits) args.push("--edit", `${targetRef(SEED, e)}=${e.newValue}`);
      helper = execFileSync(python, args, { encoding: "utf8", timeout: 120_000 }).trim();
    } finally {
      child.kill("SIGTERM");
      await waitExit(child, 10_000);
    }
    const saved = readFileSync(doc, "utf8").replaceAll("\r\n", "\n");
    const want = documentCsv(SEED, edits);
    const savedRows = saved.split("\n").map((l) => l.split(","));
    const cells: CellResult[] = edits.map((e) => {
      const ref = targetRef(SEED, e);
      const col = ref.charCodeAt(0) - 65;
      const row = Number(ref.slice(1)) - 1;
      const got = savedRows[row]?.[col];
      return { cell: ref, typed: e.newValue, saved: got, exact: got === e.newValue };
    });
    // The seed with each target set to what Calc saved there: equal to the saved file when
    // Calc changed nothing but the typed cells.
    const asSaved = documentCsv(
      SEED,
      edits.map((e, i) => ({ ...e, newValue: cells[i]?.saved ?? "" })),
    );
    return {
      saveSent: (JSON.parse(helper) as { saved: boolean }).saved,
      documentExact: saved === want,
      onlyTargetsChanged: saved === asSaved,
      exactCells: `${cells.filter((c) => c.exact).length}/${cells.length}`,
      changed: cells.filter((c) => !c.exact),
      typed: cells.map((c) => `${c.cell}=${c.typed}`).join(" "),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let port = 2102;
const report: Record<string, unknown> = {
  soffice: execFileSync(soffice, ["--version"], { encoding: "utf8" }).trim(),
  filter: C1_CSV_INFILTER,
};
let shippedExact = true;
for (const [name, xcu] of Object.entries(PROFILES)) {
  const passes: Record<string, unknown> = {};
  for (const [pass, edits] of [
    ["prefix", PREFIX_EDITS],
    ["autocorrect", autocorrectEdits()],
  ] as const) {
    const r = await runPass(xcu, edits, port++);
    passes[pass] = r;
    if (name === "shipped" && !r.documentExact) shippedExact = false;
  }
  report[name] = passes;
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(shippedExact ? 0 : 1);

/**
 * Track R task set `fr-v2` (#869, with the freeze rules of #870 and #871 folded in): DRAFT.
 * It replaces fr-v1's four one-cell "families", which the independent value verdict cut
 * (`docs/benchmark/fr-v1-value-verdict-2026-11-29.md` §5.2), with two demonstration families
 * that are routines of several dependent steps, of a kind a person repeats:
 *
 *  - **`slip-entry`.** Read a staff change slip (a PDF) and enter each of its lines into the
 *    staff sheet, then save. The values are on the slip, never in the instruction.
 *  - **`rule-update`.** Find every record of the staff sheet that matches a condition, set the
 *    rule's column(s) on each of them, then save. The rule is in a policy memo (a PDF) or in
 *    the instruction; the rows are found in the sheet.
 *
 * Both stay inside what the compiler and the independent multi-step grader reach today: keyed
 * cell edits of existing records on a CSV sheet (`src/recording/compile.ts` refuses inserted
 * rows; `src/benchmark/grade/multi-step.ts` grades 1-32 keyed edits). So "enter a line" sets
 * the fields of a record the sheet already has; appending rows waits for compiler and grader
 * support.
 *
 * **Strata (#870).** A compiled workflow replays one step per demonstrated cell, each keyed by
 * a bound record and a fixed column. A task that ONE call of its family's workflow can produce
 * under some binding is in the `repeat` control stratum, reported apart and never a bar
 * component; every other task is `primary` (`oneCallBindable`). The binding is judged the way
 * the compiler and the replay accept it: two record parameters may name one record, and every
 * step must change its cell. So an equal edit shape (per record, the set of columns edited; as
 * a multiset over records) is repeat, and so is a task whose cells are the workflow's steps
 * with two demonstrated records merged into one. Differences a keyed workflow ignores
 * (the order of the slip's lines, the rows' positions, the rule's condition) never make a task
 * primary on their own.
 *
 * Seeds: every task fixture seed listed in the manifest is used by exactly one task (fr-v1's
 * builder comment claimed list `b` filled a gap while no task used it, verdict §2; fr-v2 lists
 * only seeds it uses, and a test pins that).
 *
 * Lives outside `src/recording/` on purpose, like fr-v1: the recorder, compiler and derived
 * oracle never see the task definition (`test/recording-eval/boundary.test.ts`).
 *
 * DRAFT: not frozen. Before any demonstration is recorded or any trial runs, fr-v2 needs its
 * own independent #671 value verdict (#869) and the r-v2 freeze (see
 * `docs/product/capability-prereg/r-v2/README.md`). Myco-authored sets never run live without
 * a keep (#675).
 */
import { noticePdf } from "../tasks/cross-app.ts";
import { FIXTURE_COLUMNS, type Fixture, generateFixture, hash32 } from "../tasks/fixture.ts";
import { canonicalSha256, sha256Hex } from "./canonical.ts";

export const FR_V2_VERSION = "fr-v2";
export const FR_V2_SCHEMA = "myco.capability.r-taskset/2";
export const FR_V2_STATUS = "draft";
/** The independent grader entry that grades every fr-v2 task (several keyed edits). */
export const FR_V2_GRADER = "multi-step-grader/1";
/** A task or demonstration fixture needs at least this many data rows. */
export const FR_V2_MIN_ROWS = 20;
export const SHEET_FILE = "sheet.csv";
export const SLIP_FILE = "slip.pdf";
export const MEMO_FILE = "memo.pdf";

export type FrV2Column = "name" | "qty" | "joined" | "salary";
export type FrV2ColumnType = "key" | "text" | "integer" | "date" | "currency";
export type FrV2Family = "slip-entry" | "rule-update";
export type FrV2Stratum = "primary" | "repeat";

export interface FrV2Edit {
  readonly rowKey: string;
  readonly column: FrV2Column;
  readonly newValue: string;
}

/** A slip: one line per record, each line the columns it changes; and the lines' order. */
export interface SlipSpec {
  readonly kind: "slip";
  readonly lines: readonly (readonly FrV2Column[])[];
  readonly order: "sheet" | "shuffled";
}

export type RuleCondition =
  | { readonly column: "joined"; readonly op: "before" | "on-or-after" }
  | { readonly column: "qty"; readonly op: "below" | "at-least" };

/** A rule: records matching the condition (exactly `matches` of them) get the targets set. */
export interface RuleSpec {
  readonly kind: "rule";
  readonly condition: RuleCondition;
  readonly targets: readonly FrV2Column[];
  readonly matches: number;
  readonly ruleIn: "document" | "instruction";
}

export type TaskSpec = SlipSpec | RuleSpec;

/** How a task differs from its demonstration. Only the first four change the edit shape. */
export type StructureDifference =
  | "edit-count"
  | "new-column"
  | "fields-per-record"
  | "column-mix"
  | "order"
  | "condition";

export const SHAPE_DIFFERENCES: readonly StructureDifference[] = [
  "edit-count",
  "new-column",
  "fields-per-record",
  "column-mix",
];

export interface FrV2Source {
  readonly file: string;
  /** The document's text, one entry per line, exactly as the PDF shows it. */
  readonly lines: readonly string[];
  readonly sha256: string;
}

export interface FrV2DemonstrationFamily {
  readonly family: FrV2Family;
  readonly procedure: string;
  readonly spec: TaskSpec;
  /** Fixture the operator demonstrates on; never a task fixture. */
  readonly fixtureSeed: string;
  readonly fixtureSha256: string;
  readonly instruction: string;
  readonly source: FrV2Source | null;
  /** The edits the demonstration makes, in the order the operator makes them. */
  readonly edits: readonly FrV2Edit[];
  readonly shape: string;
}

export interface FrV2Task {
  readonly taskId: string;
  readonly demonstrationFamily: FrV2Family;
  readonly stratum: FrV2Stratum;
  readonly spec: TaskSpec;
  readonly structure: {
    readonly shape: string;
    readonly differsFromDemonstration: readonly StructureDifference[];
  };
  /** `document`: every new value is in the source document and none is in the instruction. */
  readonly valuesFrom: "document" | "instruction";
  readonly fixtureSeed: string;
  readonly fixtureSha256: string;
  readonly source: FrV2Source | null;
  /** The intent the grader takes: the slip's line order, or ascending record key for a rule. */
  readonly edits: readonly FrV2Edit[];
  readonly columnTypes: Readonly<Record<string, FrV2ColumnType>>;
  readonly instruction: string;
  readonly instructionSha256: string;
  readonly persistedFormat: "csv";
  readonly grader: typeof FR_V2_GRADER;
}

export interface FrV2Manifest {
  readonly schema: typeof FR_V2_SCHEMA;
  readonly taskSetVersion: typeof FR_V2_VERSION;
  readonly status: typeof FR_V2_STATUS;
  readonly track: "R";
  readonly appFamily: "calc-procedure";
  readonly nativeFormat: { readonly target: "xlsx"; readonly status: string };
  readonly strata: Readonly<Record<FrV2Stratum, string>>;
  readonly taskSeeds: readonly string[];
  readonly taskSeedRule: string;
  readonly demonstrationFamilies: readonly FrV2DemonstrationFamily[];
  readonly tasks: readonly FrV2Task[];
}

const COLUMN_TYPES: Readonly<Record<string, FrV2ColumnType>> = Object.fromEntries(
  FIXTURE_COLUMNS.map((c) => [c.name, c.type]),
);
const COLUMN_INDEX: Readonly<Record<FrV2Column, number>> = {
  name: FIXTURE_COLUMNS.findIndex((c) => c.name === "name"),
  qty: FIXTURE_COLUMNS.findIndex((c) => c.name === "qty"),
  joined: FIXTURE_COLUMNS.findIndex((c) => c.name === "joined"),
  salary: FIXTURE_COLUMNS.findIndex((c) => c.name === "salary"),
};
const LAST_NAMES = ["Ito", "Jovic", "Kaur", "Larsen", "Mora", "Nakamura", "Ortiz", "Petrov"];

// ---------------------------------------------------------------------------
// The families: the demonstration and the task specs
// ---------------------------------------------------------------------------

const DEMO_SPECS: Readonly<Record<FrV2Family, TaskSpec>> = {
  "slip-entry": { kind: "slip", lines: [["qty"], ["joined"], ["qty"]], order: "sheet" },
  "rule-update": {
    kind: "rule",
    condition: { column: "joined", op: "before" },
    targets: ["qty"],
    matches: 3,
    ruleIn: "document",
  },
};

const PROCEDURES: Readonly<Record<FrV2Family, string>> = {
  "slip-entry":
    "read a staff change slip (PDF) and enter each of its lines into the staff sheet, then save",
  "rule-update":
    "find every record of the staff sheet that matches the rule's condition, set the rule's column(s) on each, then save",
};

const S = (lines: FrV2Column[][], order: SlipSpec["order"]): SlipSpec => ({
  kind: "slip",
  lines,
  order,
});
const R = (
  condition: RuleCondition,
  targets: FrV2Column[],
  matches: number,
  ruleIn: RuleSpec["ruleIn"],
): RuleSpec => ({ kind: "rule", condition, targets, matches, ruleIn });
const JB: RuleCondition = { column: "joined", op: "before" };
const JA: RuleCondition = { column: "joined", op: "on-or-after" };
const QB: RuleCondition = { column: "qty", op: "below" };
const QA: RuleCondition = { column: "qty", op: "at-least" };

/** The task specs, per family, in task-id order. The stratum is computed, never declared. */
export const FR_V2_TASK_SPECS: Readonly<Record<FrV2Family, readonly TaskSpec[]>> = {
  "slip-entry": [
    S([["qty"], ["joined"]], "sheet"),
    S([["qty"], ["joined"], ["qty"]], "sheet"),
    S([["joined"], ["qty"], ["qty"], ["joined"], ["qty"]], "shuffled"),
    S([["qty"], ["joined"], ["salary"]], "sheet"),
    S([["joined", "qty"], ["qty"]], "sheet"),
    S([["joined"], ["qty"], ["qty"]], "shuffled"),
    S([["name"], ["qty"], ["joined"]], "shuffled"),
    S([["qty"], ["joined"], ["qty"], ["joined"], ["qty"]], "sheet"),
    S([["salary"], ["salary"], ["qty"], ["joined"]], "shuffled"),
    S([["qty", "salary"], ["joined"], ["qty"]], "shuffled"),
    S([["qty"], ["qty"], ["joined"]], "shuffled"),
    S([["joined"], ["qty"]], "shuffled"),
    S([["qty"], ["joined"], ["qty"], ["name"], ["salary"], ["joined"]], "shuffled"),
    S([["joined"], ["joined"], ["joined"], ["joined"]], "sheet"),
    S([["qty"], ["joined"], ["qty"]], "shuffled"),
    S([["name", "joined"], ["qty"], ["qty"], ["salary"]], "shuffled"),
    S([["qty"], ["qty"], ["joined"], ["qty"], ["joined"], ["qty"], ["joined"]], "shuffled"),
    S([["salary"], ["name"]], "sheet"),
    S([["qty"], ["qty"], ["qty"], ["qty"], ["qty"], ["qty"], ["qty"], ["qty"]], "shuffled"),
    S([["joined", "qty", "salary"], ["qty"], ["joined"]], "shuffled"),
    // Same count, the demonstration's columns, one field per record, but two `joined` lines
    // where the workflow has one `joined` step: a column-mix difference no one call covers.
    S([["joined"], ["qty"], ["joined"]], "sheet"),
  ],
  "rule-update": [
    R(JB, ["qty"], 2, "document"),
    R(JB, ["qty"], 3, "document"),
    R(JB, ["qty"], 5, "instruction"),
    R(JA, ["qty"], 6, "document"),
    R(JA, ["qty"], 3, "document"),
    R(JB, ["salary"], 3, "instruction"),
    R(JB, ["qty", "salary"], 3, "document"),
    R(QB, ["joined"], 4, "instruction"),
    R(JB, ["qty"], 3, "instruction"),
    R(QA, ["salary"], 3, "document"),
    R(JA, ["qty"], 8, "instruction"),
    R(QB, ["salary", "joined"], 2, "document"),
    R(JA, ["qty"], 3, "instruction"),
    R(QA, ["joined"], 5, "instruction"),
    R(JB, ["qty"], 4, "document"),
    R(JA, ["salary", "qty"], 4, "instruction"),
    R(QB, ["salary"], 6, "document"),
    R(JB, ["qty"], 7, "instruction"),
  ],
};

// ---------------------------------------------------------------------------
// Shape and structure
// ---------------------------------------------------------------------------

/**
 * The edit shape: for each record, its edited columns sorted and joined by `+`; the records'
 * entries sorted and joined by `,`. It DESCRIBES a task's structure; it does not decide the
 * stratum. Equal shapes imply a one-call binding, but a one-call binding also exists for some
 * other shapes (see `oneCallBindable`), so the stratum is computed by that function.
 */
export function shapeOf(edits: readonly Pick<FrV2Edit, "rowKey" | "column">[]): string {
  const byRecord = new Map<string, string[]>();
  for (const e of edits) byRecord.set(e.rowKey, [...(byRecord.get(e.rowKey) ?? []), e.column]);
  return [...byRecord.values()]
    .map((cols) => [...cols].sort().join("+"))
    .sort()
    .join(",");
}

/**
 * Whether ONE call of the workflow compiled from `demo` can leave the sheet exactly as `task`
 * asks, judged the way the compiler binds and the grader grades, not the way the builder
 * groups edits. The compiled workflow has one step per demonstrated cell, a record parameter
 * per demonstrated record (shared by that record's steps) and a value parameter per step.
 * `bindWorkflow` (`src/recording/compile.ts`) lets two record parameters name ONE record
 * whenever their columns differ and refuses only two steps on one cell. Every step must
 * change its cell: a step bound to write a cell's own value back is refused by the replay's
 * R5 self-test (`derivedSelfTestCases`: its "edit missing" corruption equals the correct
 * document, so the derived oracle cannot tell them apart and the replay is SELFTEST_FAILED).
 * So a binding exists iff the demo's record groups can be bound to the task's records such
 * that the steps land on exactly the task's cells, one step per cell.
 */
export function oneCallBindable(
  demo: readonly Pick<FrV2Edit, "rowKey" | "column">[],
  task: readonly Pick<FrV2Edit, "rowKey" | "column">[],
): boolean {
  const groups = [...new Set(demo.map((e) => e.rowKey))].map((rowKey) =>
    demo.filter((e) => e.rowKey === rowKey).map((e) => e.column as string),
  );
  const taskRecords = [...new Set(task.map((e) => e.rowKey))];
  const taskCells = new Set(task.map((e) => `${e.rowKey}|${e.column}`));
  if (demo.length !== taskCells.size) return false;
  const bound: string[] = [];
  const search = (gi: number): boolean => {
    if (gi === groups.length) {
      const cells = groups.flatMap((cols, i) => cols.map((c) => `${bound[i]}|${c}`));
      return new Set(cells).size === cells.length && cells.every((c) => taskCells.has(c));
    }
    for (const r of taskRecords) {
      bound[gi] = r;
      if (search(gi + 1)) return true;
    }
    return false;
  };
  return search(0);
}

function maxFieldsPerRecord(edits: readonly FrV2Edit[]): number {
  const n = new Map<string, number>();
  for (const e of edits) n.set(e.rowKey, (n.get(e.rowKey) ?? 0) + 1);
  return Math.max(0, ...n.values());
}

function differences(
  task: { spec: TaskSpec; edits: readonly FrV2Edit[] },
  demo: { spec: TaskSpec; edits: readonly FrV2Edit[] },
): StructureDifference[] {
  const out: StructureDifference[] = [];
  const demoColumns = new Set(demo.edits.map((e) => e.column));
  if (task.edits.length !== demo.edits.length) out.push("edit-count");
  if (task.edits.some((e) => !demoColumns.has(e.column))) out.push("new-column");
  if (maxFieldsPerRecord(task.edits) !== maxFieldsPerRecord(demo.edits))
    out.push("fields-per-record");
  if (out.length === 0 && shapeOf(task.edits) !== shapeOf(demo.edits)) out.push("column-mix");
  if (task.spec.kind === "slip" && demo.spec.kind === "slip" && task.spec.order !== demo.spec.order)
    out.push("order");
  if (task.spec.kind === "rule" && demo.spec.kind === "rule") {
    const c = task.spec.condition;
    const d = demo.spec.condition;
    if (c.column !== d.column || c.op !== d.op) out.push("condition");
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deterministic values
// ---------------------------------------------------------------------------

function seeded(tag: string): () => number {
  let a = hash32(tag) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const isoDate = (days: number) =>
  new Date(Date.UTC(2020, 0, 1) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * A value that fits its column, in the fixture's own ranges and forms: a real-looking name
 * (the record's first name with another last name), a quantity 1-999, an ISO date in
 * 2020-2025, a salary $30000.00-$79999.99. Never equal to any value in `avoid`.
 */
function valueFor(
  column: FrV2Column,
  tag: string,
  avoid: readonly string[],
  firstName: string,
): string {
  for (let attempt = 0; attempt < 64; attempt++) {
    const r = seeded(`fr-v2:value:${tag}:${attempt}`);
    let v: string;
    switch (column) {
      case "name": {
        const last = LAST_NAMES[Math.floor(r() * LAST_NAMES.length)] as string;
        v = `${firstName} ${last}`;
        break;
      }
      case "qty":
        v = String(1 + Math.floor(r() * 999));
        break;
      case "joined":
        v = isoDate(Math.floor(r() * 2000));
        break;
      case "salary":
        v = `$${30000 + Math.floor(r() * 50000)}.${String(Math.floor(r() * 100)).padStart(2, "0")}`;
        break;
    }
    if (!avoid.includes(v)) return v;
  }
  throw new Error(`fr-v2: no fresh ${column} value for ${tag}`);
}

const cell = (fx: Fixture, rowKey: string, column: FrV2Column): string => {
  const row = fx.rows.find((r) => r[0] === rowKey);
  if (row === undefined) throw new Error(`fr-v2: ${rowKey} not in ${fx.seed}`);
  return row[COLUMN_INDEX[column]] ?? "";
};
const firstNameOf = (fx: Fixture, rowKey: string) =>
  (cell(fx, rowKey, "name").split(" ")[0] as string) || "Alex";

/** A seeded permutation of 0..n-1 (Fisher-Yates). */
function permutation(n: number, tag: string): number[] {
  const r = seeded(tag);
  const p = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [p[i], p[j]] = [p[j] as number, p[i] as number];
  }
  return p;
}

// ---------------------------------------------------------------------------
// Building one task (or demonstration) on a fixture
// ---------------------------------------------------------------------------

interface Built {
  readonly edits: FrV2Edit[];
  readonly source: FrV2Source | null;
  readonly instruction: string;
}

const source = (file: string, lines: string[]): FrV2Source => ({
  file,
  lines,
  sha256: sha256Hex(noticePdf(lines)),
});

function buildSlip(spec: SlipSpec, fx: Fixture, tag: string): Built | null {
  if (spec.lines.length > fx.rows.length) return null;
  // Distinct records, then sheet order (ascending key) or a seeded non-ascending order.
  const picks = permutation(fx.rows.length, `fr-v2:records:${tag}`)
    .slice(0, spec.lines.length)
    .sort((a, b) => a - b);
  let order = picks.map((_, i) => i);
  if (spec.order === "shuffled" && spec.lines.length > 1) {
    order = permutation(spec.lines.length, `fr-v2:order:${tag}`);
    if (order.every((v, i) => v === i)) order = [...order.slice(1), order[0] as number];
  }
  const edits: FrV2Edit[] = [];
  const slipLines: string[] = [];
  spec.lines.forEach((cols, lineNo) => {
    const rowIdx = picks[order[lineNo] as number] as number;
    const rowKey = fx.rows[rowIdx]?.[0] as string;
    const parts: string[] = [];
    for (const column of cols) {
      const pristine = cell(fx, rowKey, column);
      const newValue = valueFor(
        column,
        `${tag}:${rowKey}:${column}`,
        [pristine],
        firstNameOf(fx, rowKey),
      );
      edits.push({ rowKey, column, newValue });
      parts.push(`${column} ${newValue}`);
    }
    slipLines.push(`${rowKey}: ${parts.join("; ")}`);
  });
  const src = source(SLIP_FILE, [
    "Staff change slip",
    "Enter these changes in the staff sheet:",
    ...slipLines,
  ]);
  const instruction = `The staff change slip ${SLIP_FILE} (PDF) lists changes to records of the staff sheet ${SHEET_FILE}. Open the sheet in LibreOffice Calc, enter every change on the slip, and save the sheet in its current format. Change nothing else.\n`;
  return { edits, source: src, instruction };
}

function conditionText(c: RuleCondition, threshold: string): string {
  switch (c.op) {
    case "before":
      return `whose joined date is before ${threshold}`;
    case "on-or-after":
      return `whose joined date is on or after ${threshold}`;
    case "below":
      return `whose qty is below ${threshold}`;
    case "at-least":
      return `whose qty is at least ${threshold}`;
  }
}

const compareBy = (column: "joined" | "qty") => (a: string, b: string) =>
  column === "qty" ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0;

function buildRule(spec: RuleSpec, fx: Fixture, tag: string): Built | null {
  const { column, op } = spec.condition;
  if (spec.targets.includes(column)) throw new Error("fr-v2: a rule may not target its condition");
  if (spec.targets.includes("name")) throw new Error("fr-v2: a rule never sets a name");
  const values = fx.rows.map((r) => r[COLUMN_INDEX[column]] as string);
  const asc = [...values].sort(compareBy(column));
  const k = spec.matches;
  if (k < 1 || k >= asc.length) return null;
  // Exactly k records match: the k lowest (before / below) or the k highest (on-or-after /
  // at-least). A tie at the boundary makes the count ambiguous: this fixture is skipped.
  const low = op === "before" || op === "below";
  const cmp = compareBy(column);
  let threshold: string;
  if (low) {
    if (cmp(asc[k - 1] as string, asc[k] as string) >= 0) return null;
    threshold = asc[k] as string;
  } else {
    const desc = [...asc].reverse();
    if (cmp(desc[k - 1] as string, desc[k] as string) <= 0) return null;
    threshold = desc[k - 1] as string;
  }
  const matches = (v: string) => (low ? cmp(v, threshold) < 0 : cmp(v, threshold) >= 0);
  const matched = fx.rows.filter((r) => matches(r[COLUMN_INDEX[column]] as string));
  if (matched.length !== k) throw new Error(`fr-v2: rule matched ${matched.length}, not ${k}`);
  // One new value per target column, different from every matched record's value there.
  const newValues = spec.targets.map((t) =>
    valueFor(
      t,
      `${tag}:rule:${t}`,
      matched.map((r) => r[COLUMN_INDEX[t]] as string),
      "Alex",
    ),
  );
  const edits: FrV2Edit[] = matched.flatMap((r) =>
    spec.targets.map((t, i) => ({
      rowKey: r[0] as string,
      column: t,
      newValue: newValues[i] as string,
    })),
  );
  const sets = spec.targets.map((t, i) => `${t} to ${newValues[i]}`).join(" and ");
  const rule = `For every record ${conditionText(spec.condition, threshold)}, set ${sets}.`;
  if (spec.ruleIn === "document") {
    const src = source(MEMO_FILE, ["Policy memo", "Rule for the staff sheet:", rule]);
    const instruction = `The policy memo ${MEMO_FILE} (PDF) states a rule for the staff sheet ${SHEET_FILE}. Open the sheet in LibreOffice Calc, apply the rule to every record it covers, and save the sheet in its current format. Change nothing else.\n`;
    return { edits, source: src, instruction };
  }
  const instruction = `Open the staff sheet ${SHEET_FILE} in LibreOffice Calc. ${rule} Save the sheet in its current format. Change nothing else.\n`;
  return { edits, source: null, instruction };
}

const buildOn = (spec: TaskSpec, fx: Fixture, tag: string): Built | null =>
  spec.kind === "slip" ? buildSlip(spec, fx, tag) : buildRule(spec, fx, tag);

const SEED_PREFIX: Readonly<Record<FrV2Family, string>> = {
  "slip-entry": "fr-v2-slip",
  "rule-update": "fr-v2-rule",
};

/** The first candidate seed (`<prefix>-NN`, NN from `start`) with enough rows that builds. */
function firstFit(
  prefix: string,
  start: number,
  spec: TaskSpec,
): { seed: string; next: number; fx: Fixture; built: Built } {
  for (let n = start; n < start + 500; n++) {
    const seed = `${prefix}-${String(n).padStart(2, "0")}`;
    const fx = generateFixture(seed);
    if (fx.dataRows < FR_V2_MIN_ROWS) continue;
    const built = buildOn(spec, fx, seed);
    if (built !== null) return { seed, next: n + 1, fx, built };
  }
  throw new Error(`fr-v2: no fixture fits ${prefix} from ${start}`);
}

const FAMILIES: readonly FrV2Family[] = ["slip-entry", "rule-update"];

/** Build the fr-v2 manifest. Deterministic: same code, same bytes. */
export function buildFrV2(): FrV2Manifest {
  const demonstrationFamilies = FAMILIES.map((family): FrV2DemonstrationFamily => {
    const spec = DEMO_SPECS[family];
    const { seed, fx, built } = firstFit(`fr-v2-demo-${family}`, 1, spec);
    return {
      family,
      procedure: PROCEDURES[family],
      spec,
      fixtureSeed: seed,
      fixtureSha256: sha256Hex(fx.csv),
      instruction: built.instruction,
      source: built.source,
      edits: built.edits,
      shape: shapeOf(built.edits),
    };
  });
  const tasks: FrV2Task[] = [];
  const taskSeeds: string[] = [];
  for (const family of FAMILIES) {
    const demo = demonstrationFamilies.find((d) => d.family === family);
    if (demo === undefined) throw new Error("fr-v2: missing demonstration");
    let next = 1;
    for (const spec of FR_V2_TASK_SPECS[family]) {
      const fit = firstFit(SEED_PREFIX[family], next, spec);
      next = fit.next;
      taskSeeds.push(fit.seed);
      const { edits, source: src, instruction } = fit.built;
      const shape = shapeOf(edits);
      const valuesInInstruction = edits.some((e) => instruction.includes(e.newValue));
      tasks.push({
        taskId: `${FR_V2_VERSION}-${String(tasks.length + 1).padStart(3, "0")}`,
        demonstrationFamily: family,
        stratum: oneCallBindable(demo.edits, edits) ? "repeat" : "primary",
        spec,
        structure: { shape, differsFromDemonstration: differences({ spec, edits }, demo) },
        valuesFrom: src !== null && !valuesInInstruction ? "document" : "instruction",
        fixtureSeed: fit.seed,
        fixtureSha256: sha256Hex(fit.fx.csv),
        source: src,
        edits,
        columnTypes: COLUMN_TYPES,
        instruction,
        instructionSha256: sha256Hex(instruction),
        persistedFormat: "csv",
        grader: FR_V2_GRADER,
      });
    }
  }
  return {
    schema: FR_V2_SCHEMA,
    taskSetVersion: FR_V2_VERSION,
    status: FR_V2_STATUS,
    track: "R",
    appFamily: "calc-procedure",
    nativeFormat: {
      target: "xlsx",
      status:
        "pending (#871): the recorder and the derived family are CSV-only (docs/product/task-recording.md, 'Not in this change'). If they support xlsx before the freeze, fr-v2's tasks persist xlsx graded by the multi-step grader's xlsx path; until then every task persists CSV",
    },
    strata: {
      primary:
        "tasks for which no binding of one call of the demonstration's workflow leaves the sheet as the task asks (record parameters may share a record; every step must change its cell). The r-v2 bar is computed on these only",
      repeat:
        "tasks that one call of the demonstration's workflow can produce under some binding: the demonstration with other bindings, or with two of its records merged into one (#870). A separately reported control, never a bar component, never counted toward the primary",
    },
    taskSeeds,
    taskSeedRule:
      "per family, in task order: the first seed <fr-v2-slip|fr-v2-rule>-NN (NN counting up from the previous task's seed + 1) whose fixture has at least 20 data rows and fits the task spec (a rule needs no tie at its match boundary); every listed seed is used by exactly one task",
    demonstrationFamilies,
    tasks,
  };
}

/** The manifest's SHA-256 over canonical JSON: the value the r-v2 pre-registration will pin. */
export const frV2ManifestSha256 = (manifest: FrV2Manifest): string => canonicalSha256(manifest);

/** The committed manifest file's text (pretty JSON; its hash is over canonical JSON). */
export const frV2ManifestText = (manifest: FrV2Manifest): string =>
  `${JSON.stringify(manifest, null, 2)}\n`;

// ---------------------------------------------------------------------------
// Strata for the analysis (#870)
// ---------------------------------------------------------------------------

export const FR_V2_STRATUM_ERRORS = [
  "UNKNOWN_TASK",
  "DUPLICATE_TASK",
  "REPEAT_STRATUM_IN_PRIMARY",
] as const;
export type FrV2StratumErrorCode = (typeof FR_V2_STRATUM_ERRORS)[number];

export class FrV2StratumError extends Error {
  override readonly name = "FrV2StratumError";
  constructor(
    readonly code: FrV2StratumErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

/**
 * Split task ids into the primary and the repeat stratum, by the manifest's labels. An id the
 * manifest does not have, or one listed twice, is refused: a row cannot be filed under no
 * stratum or counted twice.
 */
export function partitionByStratum(
  manifest: Pick<FrV2Manifest, "tasks">,
  taskIds: readonly string[],
): { readonly primary: string[]; readonly repeat: string[] } {
  const stratum = new Map(manifest.tasks.map((t) => [t.taskId, t.stratum]));
  const seen = new Set<string>();
  const primary: string[] = [];
  const repeat: string[] = [];
  for (const id of taskIds) {
    const s = stratum.get(id);
    if (s === undefined) throw new FrV2StratumError("UNKNOWN_TASK", `${id} is not an fr-v2 task`);
    if (seen.has(id)) throw new FrV2StratumError("DUPLICATE_TASK", `${id} is listed twice`);
    seen.add(id);
    (s === "primary" ? primary : repeat).push(id);
  }
  return { primary, repeat };
}

/**
 * The r-v2 analysis calls this on the task ids it is about to count toward the primary bar.
 * Any repeat-stratum id is refused: a replay that merely works can never read as the primary.
 */
export function assertPrimaryOnly(
  manifest: Pick<FrV2Manifest, "tasks">,
  taskIds: readonly string[],
): void {
  const { repeat } = partitionByStratum(manifest, taskIds);
  if (repeat.length > 0)
    throw new FrV2StratumError(
      "REPEAT_STRATUM_IN_PRIMARY",
      `${repeat.length} repeat-stratum task(s) offered to the primary: ${repeat.join(", ")}`,
    );
}

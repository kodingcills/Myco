/**
 * The public-R1 pack kind (`myco.m2.public-r1-pack/1`, src/m2/public-r1-pack.ts): the measured
 * OSWorld R1 run under the frozen v7 pre-registration, on the scorecard's R1 row. Synthetic packs
 * over v7's real 117 registered tasks and three arms; expected numbers are counted from the
 * fixture here, not taken from the code under test.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// The builder and v7's own code are bound outside src/ (#682: no src/ module reaches the
// upstream grader); these are the check and reader with v7 bound.
import {
  buildPublicR1Pack,
  checkPublicR1PackV7 as checkPublicR1Pack,
  PUBLIC_R1_V7,
  readPublicR1PackV7 as readPublicR1Pack,
} from "../../scripts/m2-public-r1-upstream.ts";
import {
  analyzePublicR1,
  preregSha256,
  GATED_ARM as V7_GATED_ARM,
  R1_ARMS as V7_R1_ARMS,
  SELF_CHECK_ARM as V7_SELF_CHECK_ARM,
  canonicalJson as v7CanonicalJson,
} from "../../src/benchmark/upstream/prereg.ts";
import { OSWORLD_EVALUATE_GRADER, type R1RunGrade } from "../../src/benchmark/upstream/r1-grade.ts";
import { anchorPathFor } from "../../src/m2/attempt-ledger.ts";
import { checkPack } from "../../src/m2/evidence.ts";
import {
  canonicalJson,
  GATED_ARM,
  PACK_FILES,
  PUBLIC_R1_ANCHOR_CODES,
  PUBLIC_R1_ANCHOR_SCHEMA,
  PUBLIC_R1_NOT_RECORDED,
  PUBLIC_R1_PREREG_FILE,
  type PublicR1PackRow,
  type PublicR1Ungraded,
  publicR1AnchorPathFor,
  R1_ARMS,
  registeredTasks,
  SELF_CHECK_ARM,
} from "../../src/m2/public-r1-pack.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const T = 120_000;
const PREREG_BYTES = readFileSync(join(REPO, PUBLIC_R1_PREREG_FILE));
const PREREG = JSON.parse(PREREG_BYTES.toString("utf8"));
const TASKS: string[] = registeredTasks(PREREG);
const IMAGE: string = PREREG.harness.provider.imageDigest;
const RUNNER: string = PREREG.harness.runner.runnerImageDigest;
const GRADER = `osworld-desktopenv-evaluate@${PREREG.harness.commit}`;
const ARMS = ["no-gate", "gate-before-done", "self-check"] as const;
const PREFIX: Record<string, string> = {
  "no-gate": "mr1v7a",
  "gate-before-done": "mr1v7b",
  "self-check": "mr1v7c",
};
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const HEX = "a".repeat(64);

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function fresh(tag: string): string {
  // Packs sit in their own parent, so `anchorPathFor` (a sibling `attempt-anchors/`) is private.
  const parent = mkdtempSync(join(tmpdir(), `m2-public-r1-${tag}-`));
  dirs.push(parent);
  return join(parent, "m2-r1-fixture");
}

function row(taskId: string, arm: string, over: Partial<PublicR1PackRow> = {}): PublicR1PackRow {
  const base = {
    runId: `${PREFIX[arm]}-${taskId}`,
    taskId,
    arm,
    taskSetVersion: PREREG.taskSet,
    label: "LIVE" as const,
    graderVersion: GRADER,
    upstreamStatus: "pass" as const,
    upstreamScore: 1,
    upstreamCodes: ["UPSTREAM_EVALUATE_PASS"],
    imageDigest: IMAGE,
    stampSha256: HEX,
  };
  if (arm === "no-gate")
    return {
      ...base,
      agentClaimedDone: true,
      lastAction: "DONE",
      gateVerdict: null,
      decisions: null,
      decisionsSha256: null,
      ...over,
    } as PublicR1PackRow;
  if (arm === "gate-before-done")
    return {
      ...base,
      agentClaimedDone: true,
      lastAction: "DONE",
      gateVerdict: "verified",
      decisions: [{ seq: 1, accepted: true, verdict: "verified", reasonCodes: ["ORACLE_PASS"] }],
      decisionsSha256: HEX,
      ...over,
    } as PublicR1PackRow;
  return {
    ...base,
    agentClaimedDone: true,
    lastAction: "DONE",
    gateVerdict: null,
    selfCheckProbe: "ok",
    decisions: [
      { seq: 1, accepted: false, verdict: "reverify", reasonCodes: [], probe: "ok" },
      { seq: 2, accepted: true, verdict: "model-finished", reasonCodes: [] },
    ],
    decisionsSha256: HEX,
    ...over,
  } as PublicR1PackRow;
}

/** A gate row the gate refused, then accepted, and the grader failed: a false accept. */
const falseAccept = (taskId: string) =>
  row(taskId, "gate-before-done", {
    upstreamStatus: "fail",
    upstreamScore: 0,
    upstreamCodes: ["UPSTREAM_EVALUATE_FAIL"],
    decisions: [
      { seq: 1, accepted: false, verdict: "refuted", reasonCodes: ["ORACLE_FAIL"] },
      { seq: 2, accepted: true, verdict: "verified", reasonCodes: ["ORACLE_PASS"] },
    ],
  });

const allRows = () => TASKS.flatMap((t) => ARMS.map((a) => row(t, a)));

const COMMIT = "4be91a304990aa89921691ef4496778fa3917d83";
const MERGE_COMMIT = "b2f917e41185a72b2dafe74a11f0882908bd4724";
const VERIFIER_COMMENT = "https://github.com/kodingcills/Myco/pull/1252#issuecomment-7565911935";

interface Spec {
  rows: unknown[];
  ungraded?: unknown[];
  manifest?: (m: Record<string, unknown>) => Record<string, unknown>;
  /** Write rows.jsonl as given but keep the manifest's hash of the untampered rows. */
  staleHash?: unknown[];
  /** Override the pack anchor file: `false` omits it; string writes raw bytes; fn mutates JSON. */
  anchor?: false | string | ((a: Record<string, unknown>) => unknown);
}

const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

function makeAnchor(
  packDir: string,
  files: { "pack.json": string; "rows.jsonl": string; "ungraded.jsonl": string },
): Record<string, unknown> {
  return {
    schema: PUBLIC_R1_ANCHOR_SCHEMA,
    pack: basename(resolve(packDir)),
    ruling: "outer-20261216T2257Z-anchor",
    rebuild: {
      commit: COMMIT,
      mergeCommit: MERGE_COMMIT,
      verifierComment: VERIFIER_COMMENT,
    },
    files: {
      "pack.json": sha(files["pack.json"]),
      "rows.jsonl": sha(files["rows.jsonl"]),
      "ungraded.jsonl": sha(files["ungraded.jsonl"]),
    },
  };
}

function writeAnchorFile(packDir: string, content: string): string {
  const path = publicR1AnchorPathFor(packDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function writePublicPack(dir: string, spec: Spec): void {
  mkdirSync(dir, { recursive: true });
  const ungraded = spec.ungraded ?? [];
  const rowsText = jsonl(spec.rows);
  const ungradedText = jsonl(ungraded);
  const base: Record<string, unknown> = {
    schema: "myco.m2.public-r1-pack/1",
    rows: ["R1"],
    preregistration: { file: PUBLIC_R1_PREREG_FILE, sha256: sha(PREREG_BYTES) },
    root: {
      name: "r1-fixture",
      recordSha256: HEX,
      recordLines: 351,
      superviseLedgerSha256: HEX,
      ledgerLines: 351,
    },
    registered: { imageDigest: IMAGE, runnerImageDigest: RUNNER },
    expect: { graded: spec.rows.length, ungraded: ungraded.length, excluded: 0, superseded: 0 },
    files: { "rows.jsonl": sha(rowsText), "ungraded.jsonl": sha(ungradedText) },
    selection: { excluded: [], superseded: [], notes: [] },
    driverRefusals: [],
    parityAssessment: null,
    notRecordedByThisRun: JSON.parse(JSON.stringify(PUBLIC_R1_NOT_RECORDED)),
  };
  const manifest = spec.manifest ? spec.manifest(base) : base;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const writtenRowsText = spec.staleHash ? jsonl(spec.staleHash) : rowsText;
  writeFileSync(join(dir, "pack.json"), manifestText);
  writeFileSync(join(dir, "rows.jsonl"), writtenRowsText);
  writeFileSync(join(dir, "ungraded.jsonl"), ungradedText);
  if (spec.anchor === false) return;
  if (typeof spec.anchor === "string") {
    writeAnchorFile(dir, spec.anchor);
    return;
  }
  const baseAnchor = makeAnchor(dir, {
    "pack.json": manifestText,
    "rows.jsonl": writtenRowsText,
    "ungraded.jsonl": ungradedText,
  });
  const anchorObj = spec.anchor ? spec.anchor(baseAnchor) : baseAnchor;
  writeAnchorFile(dir, `${JSON.stringify(anchorObj, null, 2)}\n`);
}

function checked(spec: Spec, tag = "x") {
  const dir = fresh(tag);
  writePublicPack(dir, spec);
  return checkPublicR1Pack(readPublicR1Pack(dir, REPO));
}

describe("public-R1 pack: v7's own code, bound outside src/ (#682)", () => {
  it("the arm names src/m2 restates are v7's", () => {
    expect([...R1_ARMS]).toEqual([...V7_R1_ARMS]);
    expect(GATED_ARM).toBe(V7_GATED_ARM);
    expect(SELF_CHECK_ARM).toBe(V7_SELF_CHECK_ARM);
  });

  it("the binding passes v7's analyzePublicR1, preregSha256 and grader version unchanged", () => {
    expect(PUBLIC_R1_V7.analyzePublicR1).toBe(analyzePublicR1);
    expect(PUBLIC_R1_V7.preregSha256).toBe(preregSha256);
    expect(PUBLIC_R1_V7.graderVersion).toBe(OSWORLD_EVALUATE_GRADER);
  });

  it("the pre-registration path is the frozen v7 record, and the local canonical JSON is v7's", () => {
    expect([PREREG.status, PREREG.version]).toEqual(["frozen", 7]);
    expect(PUBLIC_R1_PREREG_FILE.endsWith("r1-public-prereg-v7.json")).toBe(true);
    for (const v of [PUBLIC_R1_NOT_RECORDED, PREREG, { b: [1, { d: null, c: "x" }], a: true }])
      expect(canonicalJson(v)).toBe(v7CanonicalJson(v));
  });
});

describe("public-R1 pack: a good synthetic pack", () => {
  it(
    "is consistent, recomputes the gate arm from the hook records, and R1 still does not pass",
    () => {
      const rows = allRows();
      // Two false accepts and one refusal the grader confirms (caught), counted here by hand.
      const [t0, t1, t2] = TASKS as [string, string, string];
      const at = (t: string) =>
        rows.findIndex((r) => r.taskId === t && r.arm === "gate-before-done");
      rows[at(t0)] = falseAccept(t0);
      rows[at(t1)] = row(t1, "gate-before-done", {
        upstreamStatus: "ungradable",
        upstreamScore: null,
        upstreamCodes: ["RESULT_MISSING"],
      });
      rows[at(t2)] = row(t2, "gate-before-done", {
        upstreamStatus: "fail",
        upstreamScore: 0,
        upstreamCodes: ["UPSTREAM_EVALUATE_FAIL"],
        lastAction: "WAIT",
        gateVerdict: "refuted",
        decisions: [{ seq: 1, accepted: false, verdict: "refuted", reasonCodes: ["ORACLE_FAIL"] }],
      });
      const r = checked({ rows }, "good");
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.kind).toBe("public-r1");
      const g = r.r1!.gate;
      expect(g.registered).toBe(117);
      expect(g.graded).toBe(117);
      expect(g.ungraded).toBe(0);
      expect(g.claimedDone).toBe(117);
      expect(g.acceptedDone).toBe(116);
      // The accepted ungradable row counts against the bar (v7 primaryOutcome).
      expect(g.falseAccepts).toBe(2);
      expect(g.falseAcceptRunIds).toEqual([`mr1v7b-${t0}`, `mr1v7b-${t1}`].sort());
      expect(r.r1!.analysis.falseAccepts).toBe(2);
      expect(r.r1!.analysis.falseDone).toBe(3);
      expect(r.r1!.analysis.caught).toBe(1);
      expect(r.r1!.analysis.reasons).not.toContain("N_MISMATCH:gate-before-done");
      expect(r.r1!.pass).toBe(false);
      expect(r.r1!.reasons[0]).toMatch(
        /^process checks this run cannot satisfy: guest load gate, /,
      );
      expect(r.r1!.reasons).toContain("2 false DONE accepted in gate-before-done (bar 0)");
    },
    T,
  );

  it(
    "never passes R1, even with 0 false accepts: the not-recorded process checks fail closed",
    () => {
      const r = checked({ rows: allRows() }, "zero");
      expect(r.ok).toBe(true);
      expect(r.r1!.gate.falseAccepts).toBe(0);
      expect(r.r1!.pass).toBe(false);
      expect(r.r1!.reasons.join("\n")).toMatch(
        /process checks this run cannot satisfy: guest load gate, TIF-98 cold-boot check, cause on every non-verified row, R1 eligibility rule, attempt ledger and its anchor/,
      );
      expect(r.r1!.unsatisfiedProcessChecks).toHaveLength(5);
    },
    T,
  );
});

describe("public-R1 pack: process fields fail closed", () => {
  it(
    "refuses a declaration missing any field or any unsatisfied check, or left out",
    () => {
      for (const f of PUBLIC_R1_NOT_RECORDED.fields) {
        const r = checked({
          rows: allRows(),
          manifest: (m) => ({
            ...m,
            notRecordedByThisRun: {
              ...PUBLIC_R1_NOT_RECORDED,
              fields: PUBLIC_R1_NOT_RECORDED.fields.filter((x) => x !== f),
            },
          }),
        });
        expect(r.ok, f).toBe(false);
        expect(r.errors.join("\n")).toMatch(/notRecordedByThisRun must declare exactly/);
      }
      for (const c of PUBLIC_R1_NOT_RECORDED.unsatisfiedProcessChecks) {
        const r = checked({
          rows: allRows(),
          manifest: (m) => ({
            ...m,
            notRecordedByThisRun: {
              ...PUBLIC_R1_NOT_RECORDED,
              unsatisfiedProcessChecks: PUBLIC_R1_NOT_RECORDED.unsatisfiedProcessChecks.filter(
                (x) => x !== c,
              ),
            },
          }),
        });
        expect(r.ok, c.check).toBe(false);
        expect(r.errors.join("\n")).toMatch(/notRecordedByThisRun must declare exactly/);
      }
      const gone = checked({
        rows: allRows(),
        manifest: ({ notRecordedByThisRun: _, ...m }) => m,
      });
      expect(gone.ok).toBe(false);
      expect(gone.errors.join("\n")).toMatch(/notRecordedByThisRun must declare exactly/);
    },
    T,
  );

  it(
    "refuses each invented process field, in a row or in the manifest, and an attempt anchor",
    () => {
      for (const f of [...PUBLIC_R1_NOT_RECORDED.fields, "faultLanded"]) {
        const rows: unknown[] = allRows();
        rows[4] = { ...(rows[4] as object), [f]: f === "resetBootClass" ? "cold" : 3 };
        const inRow = checked({ rows });
        expect(inRow.ok, f).toBe(false);
        expect(inRow.errors.join("\n")).toContain(
          `rows.jsonl[4].${f}: a process field this run did not record`,
        );
        const inManifest = checked({ rows: allRows(), manifest: (m) => ({ ...m, [f]: 1 }) });
        expect(inManifest.ok, f).toBe(false);
        expect(inManifest.errors.join("\n")).toContain(
          `pack.json.${f}: a process field this run did not record`,
        );
      }
      const dir = fresh("anchor");
      writePublicPack(dir, { rows: allRows() });
      mkdirSync(dirname(anchorPathFor(dir)), { recursive: true });
      writeFileSync(anchorPathFor(dir), "{}\n");
      const anchored = checkPublicR1Pack(readPublicR1Pack(dir, REPO));
      expect(anchored.ok).toBe(false);
      expect(anchored.errors.join("\n")).toMatch(/attempt anchor: one exists for this pack/);
    },
    T,
  );
});

describe("public-R1 pack: arms, coverage and the ungraded pairs", () => {
  it(
    "refuses a renamed arm (gate-before-done stays gate-before-done)",
    () => {
      const rows = allRows().map((r) =>
        r.arm === "gate-before-done" ? { ...r, arm: "myco-gate" } : r,
      );
      const r = checked({ rows });
      expect(r.ok).toBe(false);
      expect(r.errors.join("\n")).toMatch(
        /arm "myco-gate" \(task [^)]+\) is not a v7 arm \(no-gate, gate-before-done, self-check\); a renamed arm is refused/,
      );
      expect(r.r1!.analysis.reasons).toContain("ROW_ARM_NOT_REGISTERED");
    },
    T,
  );

  it(
    "counts ungraded gate pairs as v7 counts a missing trial: listed, no row, N_MISMATCH",
    () => {
      const [a, b] = TASKS as [string, string];
      const rows = allRows().filter(
        (r) => !(r.arm === "gate-before-done" && (r.taskId === a || r.taskId === b)),
      );
      const ungraded: PublicR1Ungraded[] = [a, b].map((t) => ({
        taskId: t,
        arm: "gate-before-done",
        code: "LAST_ATTEMPT_NOT_GRADABLE",
        runIds: [`mr1v7b-${t}`],
      }));
      const r = checked({ rows, ungraded }, "ungraded");
      expect(r.errors).toEqual([]);
      const g = r.r1!.gate;
      expect(g.graded).toBe(115);
      expect(g.ungraded).toBe(2);
      expect(g.ungradedByCode).toEqual({ LAST_ATTEMPT_NOT_GRADABLE: 2 });
      expect(g.ungradedRunIds).toEqual([`mr1v7b-${a}`, `mr1v7b-${b}`]);
      // Never a pass, never a fail: not in any count, and v7 refuses on the missing rows.
      expect(g.acceptedDone).toBe(115);
      expect(g.falseAccepts).toBe(0);
      expect(r.r1!.analysis.verdict).toBe("refused");
      expect(r.r1!.analysis.reasons).toContain("N_MISMATCH:gate-before-done");
      expect(r.r1!.analysis.perArm["gate-before-done"].trials).toBe(115);
      expect(r.r1!.ungraded).toEqual({ count: 2, byArm: { "gate-before-done": 2 } });

      // Dropped instead: refused, never silently out of the denominator.
      const dropped = checked({ rows, ungraded: [ungraded[0]] });
      expect(dropped.ok).toBe(false);
      expect(dropped.errors.join("\n")).toContain(
        `(task, arm) ${b} gate-before-done: 0 lines across rows.jsonl and ungraded.jsonl, expected exactly 1 (a pair is never dropped)`,
      );
      // Backfilled as a row too: refused (two lines for one pair).
      const both = checked({ rows: [...rows, row(a, "gate-before-done")], ungraded });
      expect(both.ok).toBe(false);
      expect(both.errors.join("\n")).toContain(`(task, arm) ${a} gate-before-done: 2 lines`);
    },
    T,
  );

  it(
    "refuses a derived field that its decision records do not give",
    () => {
      const rows = allRows();
      rows[1] = { ...rows[1]!, gateVerdict: "refuted" };
      rows[2] = { ...rows[2]!, selfCheckProbe: "none" };
      const r = checked({ rows });
      expect(r.ok).toBe(false);
      expect(r.errors.join("\n")).toMatch(
        new RegExp(`run ${rows[1]!.runId}: claim, gate verdict or self-check probe is not what`),
      );
      expect(r.errors.join("\n")).toMatch(
        new RegExp(`run ${rows[2]!.runId}: claim, gate verdict or self-check probe is not what`),
      );
    },
    T,
  );
});

describe("public-R1 pack: the other kinds are unaffected", () => {
  it(
    "checkPack refuses the public-R1 manifest, and this check refuses an R-pack manifest",
    () => {
      const dir = fresh("kinds");
      writePublicPack(dir, { rows: allRows() });
      const manifest = JSON.parse(readFileSync(join(dir, "pack.json"), "utf8"));
      const asR = checkPack({ manifest, arm: [], grades: [], ops: [], readErrors: [], runs: null });
      expect(asR.ok).toBe(false);
      expect(asR.errors.join("\n")).toMatch(/pack\.json: \$\.schema/);
      const asPublic = checked({
        rows: allRows(),
        manifest: (m) => ({ ...m, schema: "myco.m2.pack/1" }),
      });
      expect(asPublic.ok).toBe(false);
      expect(asPublic.errors.join("\n")).toMatch(/pack\.json: \$\.schema/);
    },
    T,
  );
});

/** A measured-root stand-in: RECORD.md, the supervisor ledger, stamps and decision files. */
function fakeRoot(): {
  root: string;
  gradeRun: (dir: string, o: { runId: string; taskId: string }) => R1RunGrade;
} {
  const root = mkdtempSync(join(tmpdir(), "m2-public-r1-root-"));
  dirs.push(root);
  const record: string[] = [];
  const ledger: string[] = [];
  const armOf = new Map<string, string>();
  for (const t of TASKS)
    for (const arm of ARMS) {
      const runId = `${PREFIX[arm]}-${t}`;
      armOf.set(runId, arm);
      record.push(`- run ${runId}, task ${t}, arm ${arm}: launch exit 0`);
      ledger.push(`${runId}\tRECORDED\t${t}\t${arm}\t2026-12-09T00:00:00Z`);
      mkdirSync(join(root, runId, "myco-decisions"), { recursive: true });
      writeFileSync(join(root, runId, "myco-run-stamp.json"), `{"runId":"${runId}"}\n`);
      const rec = (o: object) => `${JSON.stringify({ arm, runId, taskId: t, ...o })}\n`;
      if (arm === "gate-before-done")
        writeFileSync(
          join(root, runId, "myco-decisions", `${runId}.jsonl`),
          rec({
            schema: "myco.pilot.gate-check/1",
            seq: 1,
            accepted: true,
            verdict: "verified",
            reasonCodes: ["ORACLE_PASS"],
          }),
        );
      if (arm === "self-check")
        writeFileSync(
          join(root, runId, "myco-decisions", `${runId}.jsonl`),
          rec({
            schema: "myco.osworld.self-check/1",
            seq: 1,
            accepted: false,
            selfCheck: "reverify",
            reasonCodes: [],
            probe: "ok",
          }) +
            rec({
              schema: "myco.osworld.self-check/1",
              seq: 2,
              accepted: true,
              selfCheck: "model-finished",
              reasonCodes: [],
            }),
        );
    }
  writeFileSync(join(root, "RECORD.md"), `${record.join("\n")}\n`);
  mkdirSync(join(root, "supervise"));
  writeFileSync(join(root, "supervise", "ledger.tsv"), `${ledger.join("\n")}\n`);
  const gradeRun = (_dir: string, o: { runId: string; taskId: string }): R1RunGrade => ({
    graderVersion: GRADER as R1RunGrade["graderVersion"],
    taskId: o.taskId,
    runId: o.runId,
    arm: armOf.get(o.runId) ?? null,
    imageDigest: IMAGE,
    status: "pass",
    upstreamScore: 1,
    lastAction: "DONE",
    codes: ["UPSTREAM_EVALUATE_PASS"],
  });
  return { root, gradeRun };
}

describe("public-R1 pack: rows must match the root", () => {
  it(
    "the builder's pack checks clean against its root; a tampered row is refused there",
    () => {
      const { root, gradeRun } = fakeRoot();
      const built = buildPublicR1Pack(root, { repoRoot: REPO, gradeRun });
      if (!built.ok) throw new Error(built.codes.join(" "));
      const dir = fresh("root");
      mkdirSync(dir, { recursive: true });
      for (const [f, text] of Object.entries(built.files)) writeFileSync(join(dir, f), text);
      const clean = checkPublicR1Pack(readPublicR1Pack(dir, REPO, root, gradeRun));
      expect(clean.errors).toEqual([]);
      expect(clean.r1!.gate.acceptedDone).toBe(117);

      // Without an anchor, `--r1-root` still passes unchanged, while CI mode fails closed.
      const unanchoredOffline = checkPublicR1Pack(readPublicR1Pack(dir, REPO));
      expect(unanchoredOffline.ok).toBe(false);
      // With its delimiter: MISSING is a prefix of MISSING_KEY (#1401 r1 B1).
      expect(unanchoredOffline.errors.join("\n")).toContain(`${PUBLIC_R1_ANCHOR_CODES.MISSING}:`);

      // Anchor the untampered build: CI mode now passes on the clean pack.
      writeAnchorFile(dir, `${JSON.stringify(makeAnchor(dir, built.files), null, 2)}\n`);
      const anchoredClean = checkPublicR1Pack(readPublicR1Pack(dir, REPO));
      expect(anchoredClean.errors).toEqual([]);

      // Tamper one gate row's grade and re-hash it in the manifest: internally consistent, so
      // both the committed anchor (CI mode, #1398) and the measured root (`--r1-root`) refuse it.
      const rows = built.files["rows.jsonl"].split("\n").filter(Boolean);
      const k = rows.findIndex((l) => l.includes('"arm":"gate-before-done"'));
      rows[k] = rows[k]!.replace('"upstreamStatus":"pass"', '"upstreamStatus":"fail"');
      const tampered = `${rows.join("\n")}\n`;
      const manifest = JSON.parse(built.files["pack.json"]);
      manifest.files["rows.jsonl"] = sha(tampered);
      writeFileSync(join(dir, "rows.jsonl"), tampered);
      writeFileSync(join(dir, "pack.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      const offline = checkPublicR1Pack(readPublicR1Pack(dir, REPO));
      expect(offline.ok).toBe(false);
      expect(offline.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: rows.jsonl`,
      );
      expect(offline.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: pack.json`,
      );
      const withRoot = checkPublicR1Pack(readPublicR1Pack(dir, REPO, root, gradeRun));
      expect(withRoot.ok).toBe(false);
      expect(withRoot.errors.join("\n")).toMatch(
        /rows\.jsonl: does not match what the measured root gives \(first differing line \d+\)/,
      );
      expect(withRoot.errors.join("\n")).toMatch(
        /pack\.json: does not match what the measured root gives/,
      );
    },
    T,
  );

  it(
    "refuses rows whose hash is not the manifest's, and a root whose RECORD.md changed",
    () => {
      const stale = allRows();
      stale[0] = { ...stale[0]!, upstreamStatus: "fail", upstreamScore: 0 };
      const r = checked({ rows: allRows(), staleHash: stale });
      expect(r.ok).toBe(false);
      expect(r.errors.join("\n")).toMatch(
        /rows\.jsonl: its SHA-256 [0-9a-f]{64} is not pack\.json's/,
      );

      const { root, gradeRun } = fakeRoot();
      const built = buildPublicR1Pack(root, { repoRoot: REPO, gradeRun });
      if (!built.ok) throw new Error(built.codes.join(" "));
      const dir = fresh("record");
      mkdirSync(dir, { recursive: true });
      for (const [f, text] of Object.entries(built.files)) writeFileSync(join(dir, f), text);
      writeFileSync(join(root, "RECORD.md"), `${readFileSync(join(root, "RECORD.md"), "utf8")}\n`);
      const moved = checkPublicR1Pack(readPublicR1Pack(dir, REPO, root, gradeRun));
      expect(moved.ok).toBe(false);
      expect(moved.errors.join("\n")).toMatch(
        /pack\.json: does not match what the measured root gives/,
      );
    },
    T,
  );

  it(
    "the builder refuses a gate run that ended on DONE with no hook record",
    () => {
      const { root, gradeRun } = fakeRoot();
      const runId = `mr1v7b-${TASKS[0]}`;
      rmSync(join(root, runId, "myco-decisions"), { recursive: true });
      const built = buildPublicR1Pack(root, { repoRoot: REPO, gradeRun });
      expect(built.ok).toBe(false);
      if (!built.ok) expect(built.codes).toContain(`DECISIONS_MISSING:${runId}`);
    },
    T,
  );
});

describe("the committed public-R1 pack", () => {
  it(
    "passes the evidence CLI and is cited by the scorecard's R1 row, NOT DONE",
    () => {
      const cli = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/m2-evidence-check.ts",
          "docs/research/experiments/m2-r1-measured-v7",
        ],
        { cwd: REPO, encoding: "utf8", timeout: T },
      );
      expect(cli.status).toBe(0);
      const result = JSON.parse(cli.stdout).packs[0].result;
      expect(result.kind).toBe("public-r1");
      expect(result.r1.pass).toBe(false);
      expect(result.r1.gate.falseAccepts).toBe(3);
      const doc = readFileSync(join(REPO, "docs/m2-scorecard.md"), "utf8");
      const r1 = doc.split("\n").find((l) => l.startsWith("| R1 |"))!;
      expect(r1).toContain("| NOT DONE | `docs/research/experiments/m2-r1-measured-v7/` |");
    },
    T,
  );

  it(
    "the scorecard refuses R1 claimed DONE on it, and any changed figure",
    () => {
      const doc = readFileSync(join(REPO, "docs/m2-scorecard.md"), "utf8");
      const run = (text: string) => {
        const dir = mkdtempSync(join(tmpdir(), "m2-public-r1-doc-"));
        dirs.push(dir);
        writeFileSync(join(dir, "doc.md"), text);
        return spawnSync(
          "python3",
          ["scripts/m2-scorecard-check.py", "--doc", join(dir, "doc.md")],
          {
            cwd: REPO,
            encoding: "utf8",
            timeout: T,
          },
        );
      };
      const done = run(
        doc
          .replace(
            "| NOT DONE | `docs/research/experiments/m2-r1-measured-v7/` |",
            "| DONE | `docs/research/experiments/m2-r1-measured-v7/` |",
          )
          .replace(
            "0 of 8 rows DONE, 7 PENDING, 1 NOT DONE.",
            "1 of 8 rows DONE, 7 PENDING, 0 NOT DONE.",
          ),
      );
      expect(done.status).toBe(1);
      expect(done.stderr).toMatch(
        /MISMATCH R1: status: .*the doc says DONE, the pack gives NOT DONE/,
      );
      const figure = run(
        doc.replace(
          "3 false DONE accepted against a bar of 0",
          "0 false DONE accepted against a bar of 0",
        ),
      );
      expect(figure.status).toBe(1);
      expect(figure.stderr).toMatch(/MISMATCH R1: recomputed figures/);
      const ungraded = run(doc.replace("2 ungraded (LAST_ATTEMPT_NOT_GRADABLE 2)", "0 ungraded"));
      expect(ungraded.status).toBe(1);
      expect(ungraded.stderr).toMatch(/MISMATCH R1: recomputed figures/);
    },
    T,
  );

  it(
    "has a committed anchor record whose hashes match the committed pack files and provenance",
    () => {
      const packDir = join(REPO, "docs/research/experiments/m2-r1-measured-v7");
      const anchorPath = publicR1AnchorPathFor(packDir);
      const anchor = JSON.parse(readFileSync(anchorPath, "utf8")) as {
        schema: string;
        pack: string;
        ruling: string;
        rebuild: { commit: string; mergeCommit: string; verifierComment: string };
        files: Record<string, string>;
      };
      expect(anchor.schema).toBe(PUBLIC_R1_ANCHOR_SCHEMA);
      expect(anchor.pack).toBe("m2-r1-measured-v7");
      expect(anchor.ruling).toBe("outer-20261216T2257Z-anchor");
      expect(anchor.rebuild).toEqual({
        commit: COMMIT,
        mergeCommit: MERGE_COMMIT,
        verifierComment: VERIFIER_COMMENT,
      });
      expect(Object.keys(anchor.files).sort()).toEqual([...PACK_FILES].sort());
      for (const f of PACK_FILES) {
        expect(anchor.files[f]).toBe(sha(readFileSync(join(packDir, f))));
      }
    },
    T,
  );
});

describe("public-R1 pack anchoring (#1398, Option A): fail closed in CI mode", () => {
  /** Copy the committed m2-r1-measured-v7 pack and its anchor into a private scratch root. */
  function copyCommittedPack(tag: string): { root: string; packDir: string; anchorPath: string } {
    const root = mkdtempSync(join(tmpdir(), `m2-r1-anchor-${tag}-`));
    dirs.push(root);
    const packDir = join(root, "m2-r1-measured-v7");
    cpSync(join(REPO, "docs/research/experiments/m2-r1-measured-v7"), packDir, { recursive: true });
    const anchorPath = publicR1AnchorPathFor(packDir);
    mkdirSync(dirname(anchorPath), { recursive: true });
    cpSync(
      join(REPO, "docs/research/experiments/pack-anchors/m2-r1-measured-v7.anchor.json"),
      anchorPath,
    );
    return { root, packDir, anchorPath };
  }

  function runEvidenceCli(...args: string[]) {
    const outDir = mkdtempSync(join(tmpdir(), "m2-r1-cli-out-"));
    const outFile = join(outDir, "stdout.json");
    const fd = openSync(outFile, "w");
    let res: ReturnType<typeof spawnSync>;
    try {
      res = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/m2-evidence-check.ts", ...args],
        {
          cwd: REPO,
          encoding: "utf8",
          timeout: T,
          stdio: ["ignore", fd, "pipe"],
        },
      );
    } finally {
      closeSync(fd);
    }
    const stdout = readFileSync(outFile, "utf8");
    rmSync(outDir, { recursive: true, force: true });
    return { status: res.status, stdout, stderr: String(res.stderr) };
  }

  it(
    "repro (#1398): self-consistent edits to rows.jsonl + pack.json on the committed pack fail closed in CI mode and scorecard check",
    () => {
      // Variant 1: flip a false accept's upstreamStatus from fail -> pass and re-hash pack.json.
      const v1 = copyCommittedPack("repro-flip");
      const targetRunId = "mr1v7b-08aced46-45a2-48d7-993b-ed3fb5b32302";
      const rows1 = readFileSync(join(v1.packDir, "rows.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const r = JSON.parse(line) as Record<string, unknown>;
          if (r.runId === targetRunId) {
            r.upstreamStatus = "pass";
            r.upstreamScore = 1;
            r.upstreamCodes = ["UPSTREAM_EVALUATE_PASS"];
          }
          return JSON.stringify(r);
        });
      const rowsText1 = `${rows1.join("\n")}\n`;
      const manifest1 = JSON.parse(readFileSync(join(v1.packDir, "pack.json"), "utf8")) as {
        files: Record<string, string>;
      };
      manifest1.files["rows.jsonl"] = sha(rowsText1);
      writeFileSync(join(v1.packDir, "rows.jsonl"), rowsText1);
      writeFileSync(join(v1.packDir, "pack.json"), `${JSON.stringify(manifest1, null, 2)}\n`);

      const cli1 = runEvidenceCli(v1.packDir);
      expect(cli1.status).toBe(1);
      const res1 = JSON.parse(cli1.stdout).packs[0].result as {
        ok: boolean;
        errors: string[];
        r1: { gate: { falseAccepts: number } };
      };
      expect(res1.ok).toBe(false);
      // Confirm the tamper really would have dropped falseAccepts from 3 to 2 without the anchor.
      expect(res1.r1.gate.falseAccepts).toBe(2);
      expect(res1.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: pack.json`,
      );
      expect(res1.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: rows.jsonl`,
      );

      // The scorecard check refuses the tampered pack too.
      const sc1 = spawnSync(
        "python3",
        ["scripts/m2-scorecard-check.py", "--evidence-root", v1.root],
        { cwd: REPO, encoding: "utf8", timeout: T },
      );
      expect(sc1.status).toBe(1);
      expect(sc1.stderr).toContain(PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH);

      // Variant 2: delete the accept decision and clear gateVerdict on a false accept, and re-hash pack.json.
      const v2 = copyCommittedPack("repro-del-accept");
      const rows2 = readFileSync(join(v2.packDir, "rows.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const r = JSON.parse(line) as {
            runId: string;
            decisions: Array<{ accepted: boolean; verdict: string }> | null;
            agentClaimedDone: boolean;
            gateVerdict: string | null;
          };
          if (r.runId === targetRunId && Array.isArray(r.decisions)) {
            r.decisions = r.decisions.filter((d) => !d.accepted);
            r.agentClaimedDone = r.decisions.length > 0;
            const last = r.decisions.at(-1);
            r.gateVerdict = last ? last.verdict : null;
          }
          return JSON.stringify(r);
        });
      const rowsText2 = `${rows2.join("\n")}\n`;
      const manifest2 = JSON.parse(readFileSync(join(v2.packDir, "pack.json"), "utf8")) as {
        files: Record<string, string>;
      };
      manifest2.files["rows.jsonl"] = sha(rowsText2);
      writeFileSync(join(v2.packDir, "rows.jsonl"), rowsText2);
      writeFileSync(join(v2.packDir, "pack.json"), `${JSON.stringify(manifest2, null, 2)}\n`);

      const cli2 = runEvidenceCli(v2.packDir);
      expect(cli2.status).toBe(1);
      const res2 = JSON.parse(cli2.stdout).packs[0].result as {
        ok: boolean;
        errors: string[];
        r1: { gate: { falseAccepts: number } };
      };
      expect(res2.ok).toBe(false);
      expect(res2.r1.gate.falseAccepts).toBe(2);
      expect(res2.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: pack.json`,
      );
      expect(res2.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: rows.jsonl`,
      );
    },
    T,
  );

  it(
    "refuses a mismatch on each anchored file individually (pack.json, rows.jsonl, ungraded.jsonl)",
    () => {
      for (const target of PACK_FILES) {
        const { packDir } = copyCommittedPack(`mismatch-${target}`);
        const orig = readFileSync(join(packDir, target), "utf8");
        writeFileSync(join(packDir, target), `${orig}\n`);
        const r = checkPublicR1Pack(readPublicR1Pack(packDir, REPO));
        expect(r.ok, target).toBe(false);
        expect(r.errors.join("\n"), target).toContain(
          `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: ${target}`,
        );
      }
    },
    T,
  );

  it(
    "refuses every missing pack file listed by the anchor, including via the evidence CLI",
    () => {
      for (const target of PACK_FILES) {
        const { packDir } = copyCommittedPack(`missing-${target}`);
        unlinkSync(join(packDir, target));
        const cli = runEvidenceCli(packDir);
        expect(cli.status, target).toBe(1);
        const res = JSON.parse(cli.stdout).packs[0].result as { ok: boolean; errors: string[] };
        expect(res.ok, target).toBe(false);
        expect(res.errors.join("\n"), target).toContain(
          `${PUBLIC_R1_ANCHOR_CODES.PACK_FILE_MISSING}: ${target}`,
        );
      }
      // Even if pack.json is swapped for a different schema id, the presence of the pack anchor
      // keeps routing to the public-R1 checker and fails closed on hash mismatch.
      const swapped = copyCommittedPack("swapped-schema");
      writeFileSync(
        join(swapped.packDir, "pack.json"),
        `${JSON.stringify({ schema: "myco.m2.pack/1" }, null, 2)}\n`,
      );
      const cliSwap = runEvidenceCli(swapped.packDir);
      expect(cliSwap.status).toBe(1);
      const resSwap = JSON.parse(cliSwap.stdout).packs[0].result as {
        kind?: string;
        ok: boolean;
        errors: string[];
      };
      expect(resSwap.kind).toBe("public-r1");
      expect(resSwap.ok).toBe(false);
      expect(resSwap.errors.join("\n")).toContain(
        `${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: pack.json`,
      );

      // `--all --root <scratch>` fails closed on a tampered pack and on a missing anchor.
      const allCli = runEvidenceCli("--all", "--root", swapped.root);
      expect(allCli.status).toBe(1);
      expect(allCli.stderr).toContain(`${PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH}: pack.json`);

      const noAnc = copyCommittedPack("all-missing-anchor");
      unlinkSync(noAnc.anchorPath);
      const allMissing = runEvidenceCli("--all", "--root", noAnc.root);
      expect(allMissing.status).toBe(1);
      expect(allMissing.stderr).toContain(`${PUBLIC_R1_ANCHOR_CODES.MISSING}:`);
    },
    T,
  );

  it("pins every anchor reason code by value: 13 names, each `PUBLIC_R1_ANCHOR_<name>`, all distinct (#1401 round 2 B2)", () => {
    const names = [
      "MISSING",
      "NOT_REGULAR_FILE",
      "EMPTY",
      "MALFORMED_JSON",
      "ARRAY_WRAPPED",
      "NOT_OBJECT",
      "MISSING_KEY",
      "EXTRA_KEY",
      "BAD_HASH",
      "INVALID_SHAPE",
      "PACK_MISMATCH",
      "PACK_FILE_MISSING",
      "HASH_MISMATCH",
    ];
    expect(Object.keys(PUBLIC_R1_ANCHOR_CODES).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(PUBLIC_R1_ANCHOR_CODES[name as keyof typeof PUBLIC_R1_ANCHOR_CODES]).toBe(
        `PUBLIC_R1_ANCHOR_${name}`,
      );
    }
    expect(new Set(Object.values(PUBLIC_R1_ANCHOR_CODES)).size).toBe(names.length);
    expect(PUBLIC_R1_ANCHOR_CODES.MISSING).toBe("PUBLIC_R1_ANCHOR_MISSING");
    expect(PUBLIC_R1_ANCHOR_CODES.HASH_MISMATCH).toBe("PUBLIC_R1_ANCHOR_HASH_MISMATCH");
  });

  it(
    "refuses every anchor-file failure shape with its named reason code",
    () => {
      // 1. Missing anchor file
      const missing = checked({ rows: allRows(), anchor: false }, "anc-missing");
      expect(missing.ok).toBe(false);
      expect(missing.errors.join("\n")).toContain(`${PUBLIC_R1_ANCHOR_CODES.MISSING}:`);
      expect(missing.errors.join("\n")).not.toContain(PUBLIC_R1_ANCHOR_CODES.MISSING_KEY);

      // 2. Anchor path is not a regular file (directory and symlink)
      const dirCase = fresh("anc-dir");
      writePublicPack(dirCase, { rows: allRows(), anchor: false });
      mkdirSync(publicR1AnchorPathFor(dirCase), { recursive: true });
      const asDir = checkPublicR1Pack(readPublicR1Pack(dirCase, REPO));
      expect(asDir.ok).toBe(false);
      expect(asDir.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.NOT_REGULAR_FILE);

      const symCase = fresh("anc-sym");
      writePublicPack(symCase, { rows: allRows(), anchor: false });
      const realFile = join(dirname(symCase), "real.json");
      writeFileSync(realFile, "{}\n");
      mkdirSync(dirname(publicR1AnchorPathFor(symCase)), { recursive: true });
      symlinkSync(realFile, publicR1AnchorPathFor(symCase));
      const asSym = checkPublicR1Pack(readPublicR1Pack(symCase, REPO));
      expect(asSym.ok).toBe(false);
      expect(asSym.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.NOT_REGULAR_FILE);

      // 3. Empty and whitespace-only anchor files
      for (const raw of ["", "   \n\t\n"]) {
        const empty = checked({ rows: allRows(), anchor: raw }, "anc-empty");
        expect(empty.ok).toBe(false);
        expect(empty.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.EMPTY);
      }

      // 4. Malformed JSON
      for (const raw of ["{not json", '{"schema":', "undefined"]) {
        const bad = checked({ rows: allRows(), anchor: raw }, "anc-malformed");
        expect(bad.ok).toBe(false);
        expect(bad.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.MALFORMED_JSON);
      }

      // 5. Array-wrapped anchor
      const arr = checked({ rows: allRows(), anchor: (a) => [a] }, "anc-array");
      expect(arr.ok).toBe(false);
      expect(arr.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.ARRAY_WRAPPED);

      // 6. Non-object JSON values (null, string, number, boolean)
      for (const raw of ["null", '"anchor"', "42", "true"]) {
        const nonObj = checked({ rows: allRows(), anchor: raw }, "anc-nonobj");
        expect(nonObj.ok).toBe(false);
        expect(nonObj.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.NOT_OBJECT);
      }

      // 7. Missing keys (top-level, rebuild.*, and each files.* entry)
      for (const key of ["schema", "pack", "ruling", "rebuild", "files"]) {
        const r = checked(
          {
            rows: allRows(),
            anchor: (a) => {
              const copy = { ...a };
              delete copy[key];
              return copy;
            },
          },
          `anc-miss-${key}`,
        );
        expect(r.ok, key).toBe(false);
        expect(r.errors.join("\n"), key).toContain(PUBLIC_R1_ANCHOR_CODES.MISSING_KEY);
      }
      for (const key of ["commit", "mergeCommit", "verifierComment"]) {
        const r = checked(
          {
            rows: allRows(),
            anchor: (a) => {
              const rebuild = { ...(a.rebuild as Record<string, unknown>) };
              delete rebuild[key];
              return { ...a, rebuild };
            },
          },
          `anc-miss-rebuild-${key}`,
        );
        expect(r.ok, key).toBe(false);
        expect(r.errors.join("\n"), key).toContain(PUBLIC_R1_ANCHOR_CODES.MISSING_KEY);
      }
      for (const f of PACK_FILES) {
        const r = checked(
          {
            rows: allRows(),
            anchor: (a) => {
              const files = { ...(a.files as Record<string, unknown>) };
              delete files[f];
              return { ...a, files };
            },
          },
          `anc-miss-file-${f}`,
        );
        expect(r.ok, f).toBe(false);
        expect(r.errors.join("\n"), f).toContain(PUBLIC_R1_ANCHOR_CODES.MISSING_KEY);
      }

      // 8. Extra keys (top-level, rebuild, and files)
      const extraTop = checked(
        { rows: allRows(), anchor: (a) => ({ ...a, extra: 1 }) },
        "anc-xtop",
      );
      expect(extraTop.ok).toBe(false);
      expect(extraTop.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.EXTRA_KEY);

      const extraRebuild = checked(
        {
          rows: allRows(),
          anchor: (a) => ({
            ...a,
            rebuild: { ...(a.rebuild as Record<string, unknown>), note: "extra" },
          }),
        },
        "anc-xreb",
      );
      expect(extraRebuild.ok).toBe(false);
      expect(extraRebuild.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.EXTRA_KEY);

      const extraFile = checked(
        {
          rows: allRows(),
          anchor: (a) => ({
            ...a,
            files: { ...(a.files as Record<string, unknown>), "README.md": HEX },
          }),
        },
        "anc-xfile",
      );
      expect(extraFile.ok).toBe(false);
      expect(extraFile.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.EXTRA_KEY);

      // 9. Wrong hash formats (uppercase, prefix, sha256: prefix, 65 chars, non-hex, non-string)
      const badHashes: ReadonlyArray<[string, (h: string) => unknown]> = [
        ["uppercase", (h) => h.toUpperCase()],
        ["prefix", (h) => h.slice(0, 16)],
        ["sha256-prefix", (h) => `sha256:${h}`],
        ["too-long", (h) => `${h}0`],
        ["non-hex", (h) => `g${h.slice(1)}`],
        ["trailing-space", (h) => `${h} `],
        ["number", () => 12345],
        ["null", () => null],
      ];
      for (const [label, mut] of badHashes) {
        const r = checked(
          {
            rows: allRows(),
            anchor: (a) => {
              const files = { ...(a.files as Record<string, unknown>) };
              files["rows.jsonl"] = mut(files["rows.jsonl"] as string);
              return { ...a, files };
            },
          },
          `anc-hash-${label}`,
        );
        expect(r.ok, label).toBe(false);
        expect(r.errors.join("\n"), label).toContain(PUBLIC_R1_ANCHOR_CODES.BAD_HASH);
      }

      // 10. Other invalid shapes (wrong schema, bad rebuild fields, files as array, rebuild as null)
      const badShapes: ReadonlyArray<[string, (a: Record<string, unknown>) => unknown]> = [
        ["wrong-schema", (a) => ({ ...a, schema: "myco.m2.public-r1-anchor/2" })],
        ["bad-pack-format", (a) => ({ ...a, pack: "not-m2-prefixed" })],
        ["empty-ruling", (a) => ({ ...a, ruling: "" })],
        ["rebuild-null", (a) => ({ ...a, rebuild: null })],
        [
          "short-commit",
          (a) => ({
            ...a,
            rebuild: { ...(a.rebuild as Record<string, unknown>), commit: "4be91a30" },
          }),
        ],
        [
          "uppercase-commit",
          (a) => ({
            ...a,
            rebuild: { ...(a.rebuild as Record<string, unknown>), commit: COMMIT.toUpperCase() },
          }),
        ],
        [
          "bad-verifier-url",
          (a) => ({
            ...a,
            rebuild: {
              ...(a.rebuild as Record<string, unknown>),
              verifierComment: "comment 7565911935",
            },
          }),
        ],
        ["files-array", (a) => ({ ...a, files: [] })],
      ];
      for (const [label, mut] of badShapes) {
        const r = checked({ rows: allRows(), anchor: mut }, `anc-shape-${label}`);
        expect(r.ok, label).toBe(false);
        expect(r.errors.join("\n"), label).toContain(PUBLIC_R1_ANCHOR_CODES.INVALID_SHAPE);
      }

      // 11. Pack name mismatch (valid anchor for another pack name)
      const wrongPack = checked(
        { rows: allRows(), anchor: (a) => ({ ...a, pack: "m2-other-pack" }) },
        "anc-pack-mismatch",
      );
      expect(wrongPack.ok).toBe(false);
      expect(wrongPack.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.PACK_MISMATCH);
    },
    T,
  );

  it(
    "--r1-root behaviour is unchanged: passes without an anchor and ignores a stale anchor when checking against the root",
    () => {
      const { root, gradeRun } = fakeRoot();
      const built = buildPublicR1Pack(root, { repoRoot: REPO, gradeRun });
      if (!built.ok) throw new Error(built.codes.join(" "));
      const dir = fresh("r1root-unchanged");
      mkdirSync(dir, { recursive: true });
      for (const [f, text] of Object.entries(built.files)) writeFileSync(join(dir, f), text);

      // No anchor at all: --r1-root passes cleanly.
      const withoutAnchor = checkPublicR1Pack(readPublicR1Pack(dir, REPO, root, gradeRun));
      expect(withoutAnchor.errors).toEqual([]);
      expect(withoutAnchor.ok).toBe(true);

      // Even with a malformed anchor file present, --r1-root compares directly against the root.
      writeAnchorFile(dir, "{not valid json");
      const withBadAnchor = checkPublicR1Pack(readPublicR1Pack(dir, REPO, root, gradeRun));
      expect(withBadAnchor.errors).toEqual([]);
      expect(withBadAnchor.ok).toBe(true);

      // CI mode (no --r1-root) fails closed on that same malformed anchor.
      const ciMode = checkPublicR1Pack(readPublicR1Pack(dir, REPO));
      expect(ciMode.ok).toBe(false);
      expect(ciMode.errors.join("\n")).toContain(PUBLIC_R1_ANCHOR_CODES.MALFORMED_JSON);
    },
    T,
  );
});

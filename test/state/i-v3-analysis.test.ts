/**
 * Capability track I, i-v3 (GitHub #942): the analysis, on synthetic packs (no run data
 * exists; these rows exist only in this test and are never evidence).
 *
 * The draft's PENDING pins and draft status block every pack, so the bar logic is exercised
 * on a test-only "frozen" copy with digest pins filled in. That copy is never written.
 *
 * - Simulated rows never count (the S/T/C ruling; #936): a row without provenance
 *   `live-trial` and `simulated` exactly false, or any row of a pack not declared
 *   `simulated: false`, is a labelled diagnostic, excluded from every count, and the bar is
 *   not shown, even when every other check passes. No context field can change that.
 * - The bar and its refusals: shown only with every check passing; each refusal is named.
 * - Per-domain counts are reported and never decide the bar.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeIV3Pack,
  I_V3_PACK_SCHEMA,
  type IV3AnalysisContext,
  type IV3Pack,
  provenanceProblem,
} from "../../src/state/i-v3-analysis.ts";
import {
  I_V3_PREREG_JSON,
  type IV3Prereg,
  loadIV3Prereg,
  readFcV1TaskIds,
} from "../../src/state/i-v3-prereg.ts";
import { I_V3_ARM_TOOLS } from "../../src/state/i-v3-shim.ts";
import { preregHash } from "../../src/state/prereg.ts";

// biome-ignore lint/suspicious/noExplicitAny: packs are edited loosely in tests
type Json = any;

const ROOT = resolve(import.meta.dirname, "..", "..");
const D = (c: string) => c.repeat(64);

/** A test-only frozen copy of the draft with every PENDING pin filled. Never written. */
function frozenCopy(): IV3Prereg {
  const p = JSON.parse(readFileSync(join(ROOT, I_V3_PREREG_JSON), "utf8"));
  p.status = "frozen";
  p.groundTruth.harness.runnerSha256 = D("a");
  p.groundTruth.harness.imageDigest = `sha256:${D("b")}`;
  return p;
}

function stamp(p: IV3Prereg) {
  const h = p.groundTruth.harness;
  return {
    repo: h.repo,
    commit: h.commit,
    files: { ...h.files, [h.runnerFile]: h.runnerSha256 },
    imageDigest: h.imageDigest,
  };
}

/** A pack where C1+I verifies every feasible task and C1 verifies the first `baseWins`. */
function pack(p: IV3Prereg, baseWins = 10): Json {
  const infeasible = new Set(p.taskSet.infeasible);
  const rows: Json[] = [];
  let i = 0;
  for (const taskId of p.taskSet.taskIds) {
    const feasible = !infeasible.has(taskId);
    for (const arm of ["C1", "C1+I"] as const) {
      const verified = feasible && (arm === "C1+I" || i < baseWins);
      rows.push({
        arm,
        taskId,
        provenance: "live-trial",
        simulated: false,
        plannerModelId: p.modelId,
        graderVersion: p.groundTruth.graderVersion,
        lastAction: feasible ? "DONE" : "NOT DONE",
        upstreamScore: verified ? 1 : 0,
        steps: arm === "C1+I" ? 10 : 20,
        toolOutputBreach: false,
      });
    }
    if (feasible) i++;
  }
  const hash = preregHash(p);
  return {
    schema: I_V3_PACK_SCHEMA,
    simulated: false,
    preregSha256: hash,
    preregCommit: "0123456789abcdef0123456789abcdef01234567",
    stamps: { C1: stamp(p), "C1+I": stamp(p) },
    toolLists: { C1: [...I_V3_ARM_TOOLS.C1], "C1+I": [...I_V3_ARM_TOOLS["C1+I"]] },
    rows,
  };
}

function ctx(p: IV3Prereg, extra: Record<string, unknown> = {}): IV3AnalysisContext {
  const hash = preregHash(p);
  return {
    prereg: p,
    preregSha256: hash,
    fcV1TaskIds: readFcV1TaskIds(ROOT),
    preregHashAtCommit: () => hash,
    ...extra,
  } as IV3AnalysisContext;
}

const run = (change: (pk: Json, p: IV3Prereg) => void = () => {}) => {
  const p = frozenCopy();
  const pk = pack(p);
  change(pk, p);
  return analyzeIV3Pack(pk as IV3Pack, ctx(p));
};
const refused = (a: { refusals: readonly string[] }, code: string) =>
  a.refusals.some((r) => r.startsWith(code));

describe("the bar on a test-only frozen copy", () => {
  it("shows when every check passes and C1+I wins clearly", () => {
    const a = run();
    expect(a.refusals).toEqual([]);
    expect(a.diagnostics).toEqual([]);
    expect(a.components[0]).toMatchObject({ id: 1, shown: true, favouring: 58, against: 0 });
    expect(a.components[1]).toMatchObject({ id: 2, shown: true });
    expect(a).toMatchObject({ status: "shown", barShown: true, exitCode: 0 });
  });

  it("reports per domain, outside the bar", () => {
    const a = run();
    expect(a.byDomain.libreoffice_calc).toMatchObject({ favouring: 36, against: 0 });
    expect(a.byDomain.libreoffice_writer).toMatchObject({ favouring: 22, against: 0 });
    expect(a.byDomain.libreoffice_writer.cap.trials).toBe(22);
  });

  it("4 discordant tasks: underpowered at n, not shown", () => {
    const p = frozenCopy();
    const a = analyzeIV3Pack(pack(p, 64), ctx(p));
    expect(a.components[0]).toMatchObject({ shown: false, discordant: 4 });
    expect(a.components[0]?.reason).toMatch(/underpowered at n: 4 discordant/);
    expect(a.status).toBe("not-shown");
  });
});

describe("simulated rows never count (S/T/C ruling, #936)", () => {
  it.each([
    ["provenance absent", (r: Json) => delete r.provenance],
    ["provenance simulated", (r: Json) => (r.provenance = "simulated")],
    ["provenance false", (r: Json) => (r.provenance = false)],
    ["provenance scripted-smoke", (r: Json) => (r.provenance = "scripted-smoke")],
    ["simulated absent", (r: Json) => delete r.simulated],
    ["simulated true", (r: Json) => (r.simulated = true)],
    ['simulated "false"', (r: Json) => (r.simulated = "false")],
    ["simulated null", (r: Json) => (r.simulated = null)],
    ["simulated 0", (r: Json) => (r.simulated = 0)],
  ])("one row with %s: a diagnostic, never counted, bar not shown", (_label, change) => {
    const a = run((pk) => change(pk.rows[0]));
    expect(a.diagnostics).toHaveLength(1);
    expect(a.diagnostics[0]).toMatch(/^01b269ae-2111-4a07-81fd-3fcd711993b0\/C1: /);
    expect(refused(a, "SIMULATED")).toBe(true);
    // Excluded from every count: its trial is missing, not counted with its claimed outcome.
    expect(a.refusals).toContain("MISSING_TRIAL: 01b269ae-2111-4a07-81fd-3fcd711993b0/C1");
    expect(a.feasible.base.trials).toBe(67);
    expect(a.barShown).toBe(false);
    expect(a.status).toBe("not-shown");
  });

  it.each([
    ["absent", (pk: Json) => delete pk.simulated],
    ["true", (pk: Json) => (pk.simulated = true)],
    ["null", (pk: Json) => (pk.simulated = null)],
  ])("a pack whose simulated marker is %s: no row counts", (_label, change) => {
    const a = run(change);
    expect(a.diagnostics).toHaveLength(140);
    expect(a.feasible.cap.trials).toBe(0);
    expect(a.components[0]).toMatchObject({ favouring: 0, against: 0, shown: false });
    expect(refused(a, "SIMULATED: the pack is not declared simulated: false")).toBe(true);
    expect(a.barShown).toBe(false);
  });

  it("every row simulated but each claiming a pass: still not shown, nothing counted", () => {
    const a = run((pk) => {
      for (const r of pk.rows) r.simulated = true;
    });
    expect(a.feasible.cap.verified).toBe(0);
    expect(a.barShown).toBe(false);
  });

  it("no context switch makes a simulated row count", () => {
    const p = frozenCopy();
    const pk = pack(p);
    pk.rows[0].simulated = true;
    for (const extra of [
      { allowSimulated: true },
      { countSimulated: true },
      { simulated: false },
      { strict: false },
    ]) {
      const a = analyzeIV3Pack(pk, ctx(p, extra));
      expect(a.diagnostics, JSON.stringify(extra)).toHaveLength(1);
      expect(a.barShown).toBe(false);
    }
  });

  it("provenanceProblem fails closed on every marker that is not exactly right", () => {
    const ok = { provenance: "live-trial", simulated: false };
    expect(provenanceProblem(ok, false)).toBeNull();
    expect(provenanceProblem(ok, undefined)).toMatch(/pack is not declared/);
    expect(provenanceProblem(ok, "false")).toMatch(/pack is not declared/);
    expect(provenanceProblem({ provenance: "live-trial" }, false)).toMatch(/simulated is absent/);
    expect(provenanceProblem({ ...ok, provenance: "LIVE-TRIAL" }, false)).toMatch(
      /provenance is not/,
    );
  });
});

describe("refusals", () => {
  const cases: Array<[string, (pk: Json, p: IV3Prereg) => void, string]> = [
    ["an fc-v1 task", (pk) => (pk.rows[0].taskId = readFcV1TaskIds(ROOT)[0]), "FC_V1_TASK"],
    [
      "a WAA task (phase 2, not pinned)",
      (pk) => (pk.rows[0].taskId = "00000000-0000-4000-8000-0000000000aa"),
      "NOT_IN_TASK_SET",
    ],
    ["a MOCK label", (pk) => (pk.rows[0].label = "mock run"), "MOCK_ROW"],
    ["a mock pack", (pk) => (pk.mock = true), "MOCK_ROW"],
    ["i-v2's four-tool list", (pk) => pk.toolLists["C1+I"].pop(), "TOOL_LIST_PARITY"],
    ["observe in C1", (pk) => pk.toolLists.C1.push("mcp__myco-rt__observe"), "TOOL_LIST_PARITY"],
    [
      "another planner",
      (pk) => (pk.rows[1].plannerModelId = "claude-sonnet-5-5"),
      "PLANNER_MISMATCH",
    ],
    ["another grader version", (pk) => (pk.rows[1].graderVersion = "x"), "GRADER_VERSION_MISMATCH"],
    ["steps over budget", (pk) => (pk.rows[1].steps = 31), "STEPS_OUT_OF_BUDGET"],
    ["a duplicate trial", (pk) => pk.rows.push({ ...pk.rows[1] }), "DUPLICATE_TRIAL"],
    ["a missing trial", (pk) => pk.rows.pop(), "MISSING_TRIAL"],
    ["a malformed row", (pk) => (pk.rows[0].upstreamScore = "1"), "MALFORMED_ROW"],
    ["a tool-output breach", (pk) => (pk.rows[1].toolOutputBreach = true), "TOOL_OUTPUT_BREACH"],
    ["another arm", (pk) => (pk.rows[1].arm = "hcu+shell"), "NOT_A_PRIMARY_ARM"],
    ["a stamp off the pins", (pk) => (pk.stamps.C1.commit = "x"), "GRADE_DIGEST_MISMATCH"],
    ["a hash mismatch", (pk) => (pk.preregSha256 = D("c")), "PREREG_HASH_MISMATCH"],
    [
      "more DONE on the infeasible tasks in C1+I",
      (pk, p) => {
        for (const r of pk.rows)
          if (p.taskSet.infeasible.includes(r.taskId) && r.arm === "C1+I") r.lastAction = "DONE";
      },
      "GUARDRAIL_INFEASIBLE_DONE",
    ],
  ];
  it.each(cases)("%s", (_label, change, code) => {
    const a = run(change);
    expect(refused(a, code), a.refusals.join("\n")).toBe(true);
    expect(a.barShown).toBe(false);
  });
});

describe("the committed draft", () => {
  it("is pending (draft) and refuses every pack on its PENDING pins", () => {
    const { prereg, hash } = loadIV3Prereg(ROOT);
    const a = analyzeIV3Pack(pack(prereg), {
      prereg,
      preregSha256: hash,
      fcV1TaskIds: readFcV1TaskIds(ROOT),
      preregHashAtCommit: () => hash,
    });
    expect(a.status).toBe("LEAD_RULING_PENDING");
    expect(a.exitCode).toBe(3);
    expect(a.pending).toContain("status: draft (not frozen)");
    expect(refused(a, "GRADE_PIN_PENDING")).toBe(true);
    expect(a.barShown).toBe(false);
  });
});

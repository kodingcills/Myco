/**
 * Track I v2 analysis (GitHub #856): it goes through the shared capability-analysis guard
 * (#716), and refuses fc-v1 ids, MOCK or simulated rows, a non-empty pending list (or a
 * draft status), and harness/grade digests that differ from the pins.
 *
 * Every refusal is proven against a pack that is otherwise "shown" under a test-only
 * ratified copy of the draft (status frozen, the two PENDING pins filled with fake
 * digests), so each refusal is what turns "shown" into "not shown". The committed draft
 * itself never shows anything. No VM, no model, no network: the rows are fakes.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeIV2Pack,
  I_V2_PACK_SCHEMA,
  type IV2AnalysisContext,
  type IV2Pack,
  type IV2TrialRow,
  LEAD_RULING_PENDING,
  verifiedV2,
} from "../../src/state/i-v2-analysis.ts";
import { main } from "../../src/state/i-v2-analysis-cli.ts";
import {
  I_V2_PREREG_JSON,
  type IV2Arm,
  type IV2Prereg,
  readFcV1TaskIds,
} from "../../src/state/i-v2-prereg.ts";
import { I_V2_ARM_TOOLS, I_V2_C1_TOOLS } from "../../src/state/i-v2-shim.ts";
import { preregHash } from "../../src/state/prereg.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const committed = () => JSON.parse(readFileSync(join(ROOT, I_V2_PREREG_JSON), "utf8")) as IV2Prereg;
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const COMMIT = "abc1234";
const MODEL = "claude-opus-5-5";
const FC = readFcV1TaskIds(ROOT);
/** The one infeasible task: Calc 2bd59342. */
const INFEASIBLE = ["2bd59342-0664-4ccb-ba87-79379096cc08"];
/** A Writer id at the OSWorld pin: excluded from i-v2 (ruling B1, the backend is Calc-only). */
const WRITER_ID = "0810415c-bde4-4443-9047-d5f70165a697";
const isFeasible = (t: string) => !INFEASIBLE.includes(t);

/** A test-only ratified copy of the draft: what a frozen i-v2 could look like. Never committed. */
// biome-ignore lint/suspicious/noExplicitAny: tests mutate the frozen object loosely
function ratified(f: (p: any) => void = () => {}): IV2Prereg {
  // biome-ignore lint/suspicious/noExplicitAny: as above
  const p: any = structuredClone(committed());
  p.status = "frozen";
  p.groundTruth.harness.runnerSha256 = hex("shim bridge");
  p.groundTruth.harness.imageDigest = `sha256:${hex("image")}`;
  f(p);
  return p as IV2Prereg;
}

function ctxFor(prereg: IV2Prereg, atCommit?: (c: string) => string | null): IV2AnalysisContext {
  const h = preregHash(prereg);
  return {
    prereg,
    preregSha256: h,
    fcV1TaskIds: FC,
    preregHashAtCommit: atCommit ?? ((c) => (c === COMMIT ? h : null)),
  };
}

/** Each arm's stamp is identical: one shim bridge for both arms (ruling 1). */
function stampFor(p: IV2Prereg) {
  const h = p.groundTruth.harness;
  return {
    repo: h.repo,
    commit: h.commit,
    files: { ...h.files, [h.runnerFile]: h.runnerSha256 },
    imageDigest: h.imageDigest,
  };
}

/**
 * A pack the ratified copy shows: C1+I verifies 20 feasible tasks, C1 verifies 10 of the same
 * (10 discordant, all favouring C1+I, p = 2^-10), C1+I in half the steps; both FAIL the
 * infeasible task.
 */
/** A pack the tests may corrupt freely (the analysis reads it as untrusted input). */
interface MutablePack {
  [member: string]: unknown;
  schema: string;
  preregSha256: string;
  preregCommit: string;
  stamps: Record<
    IV2Arm,
    { repo: string; commit: string; files: Record<string, string>; imageDigest: string | null }
  >;
  toolLists: Record<IV2Arm, string[]>;
  rows: IV2TrialRow[];
}

function goodPack(p: IV2Prereg): MutablePack {
  const feasible = p.taskSet.taskIds.filter(isFeasible);
  // provenance: the shared guard (#936) counts only a row and a pack that declare a measured
  // provenance, and track I counts only "real".
  const rows: IV2TrialRow[] = [];
  const row = (arm: IV2Arm, taskId: string, done: boolean, score: number, steps: number) =>
    rows.push({
      arm,
      taskId,
      simulated: false,
      provenance: "real",
      plannerModelId: MODEL,
      graderVersion: p.groundTruth.graderVersion,
      lastAction: done ? "DONE" : "FAIL",
      upstreamScore: score,
      steps,
      toolOutputBreach: false,
    });
  feasible.forEach((t, i) => {
    row("C1+I", t, i < 20, i < 20 ? 1 : 0, 5);
    row("C1", t, i < 10, i < 10 ? 1 : 0, 10);
  });
  for (const t of INFEASIBLE) {
    row("C1+I", t, false, 1, 3);
    row("C1", t, false, 1, 3);
  }
  return {
    schema: I_V2_PACK_SCHEMA,
    preregSha256: preregHash(p),
    preregCommit: COMMIT,
    stamps: { C1: stampFor(p), "C1+I": stampFor(p) },
    toolLists: { C1: [...I_V2_C1_TOOLS], "C1+I": [...I_V2_ARM_TOOLS["C1+I"]] },
    rows,
    simulated: false,
    provenance: "real",
  };
}

const run = (p: IV2Prereg, pack: unknown, ctx?: IV2AnalysisContext) =>
  analyzeIV2Pack(pack as IV2Pack, ctx ?? ctxFor(p));

describe("the baseline: a ratified copy and a good pack are shown", () => {
  it("is shown, exit 0, both components, no refusals", () => {
    const p = ratified();
    const a = run(p, goodPack(p));
    expect(a.refusals).toEqual([]);
    expect(a.pending).toEqual([]);
    expect(a).toMatchObject({ status: "shown", barShown: true, exitCode: 0 });
    expect(a.components[0]).toMatchObject({ id: 1, shown: true, favouring: 10, against: 0 });
    expect(a.components[1]).toMatchObject({ id: 2, shown: true });
    expect(a.feasible.cap).toMatchObject({ trials: 46, verified: 20 });
    expect(a.feasible.base).toMatchObject({ trials: 46, verified: 10 });
  });
});

describe("pending: the committed draft never shows anything", () => {
  it("the committed draft, with the best pack it could get, is LEAD_RULING_PENDING (exit 3)", () => {
    const draft = committed();
    const pack = goodPack(ratified());
    pack.preregSha256 = preregHash(draft);
    const a = run(draft, pack);
    expect(a).toMatchObject({ status: LEAD_RULING_PENDING, barShown: false, exitCode: 3 });
    // Every ruling is resolved: only the draft status is pending.
    expect(a.pending).toEqual(["status: draft (not frozen)"]);
    expect(a.components.every((c) => !c.shown)).toBe(true);
    // Its PENDING pins (the shim bridge, the image) refuse the pack as well; the model and
    // the step budget are ruled.
    const codes = a.refusals.join("\n");
    expect(codes).toContain("GRADE_PIN_PENDING");
    for (const c of ["MODEL_PENDING", "STEP_BUDGET_PENDING"]) expect(codes).not.toContain(c);
  });

  it("a pack the guard refuses still reports every pending ruling", () => {
    const draft = committed();
    const a = run(draft, { ...goodPack(ratified()), preregSha256: "0".repeat(64) });
    expect(a.refusals.join("\n")).toMatch(/PREREG_HASH_MISMATCH/);
    expect(a.pending).toEqual([...draft.leadRulingPending, "status: draft (not frozen)"]);
    expect(a).toMatchObject({ status: LEAD_RULING_PENDING, exitCode: 3, barShown: false });
  });

  it("a non-empty pending list alone blocks the bar", () => {
    const p = ratified((q) => (q.leadRulingPending = ["asset licence (#682)"]));
    const a = run(p, goodPack(p));
    expect(a.refusals).toEqual([]);
    expect(a).toMatchObject({ status: LEAD_RULING_PENDING, barShown: false, exitCode: 3 });
    expect(a.components[0]).toMatchObject({ shown: false, reason: LEAD_RULING_PENDING });
  });

  it("a pending list that is not a list blocks the bar (the guard fails closed)", () => {
    const p = ratified((q) => (q.leadRulingPending = "none"));
    expect(run(p, goodPack(p))).toMatchObject({ status: LEAD_RULING_PENDING, barShown: false });
  });

  it("status draft alone blocks the bar", () => {
    const p = ratified((q) => (q.status = "draft"));
    const a = run(p, goodPack(p));
    expect(a.refusals).toEqual([]);
    expect(a.pending).toEqual(["status: draft (not frozen)"]);
    expect(a).toMatchObject({ status: LEAD_RULING_PENDING, barShown: false });
  });
});

type Pack = ReturnType<typeof goodPack>;
// biome-ignore lint/suspicious/noExplicitAny: tests corrupt rows loosely
const rowAt = (pack: Pack, i = 0) => pack.rows[i] as any;

describe("refusals: each turns a shown pack into not shown, with its code", () => {
  it.each<[string, (pack: Pack, p: IV2Prereg) => void, string]>([
    // fc-v1 ids.
    ["an fc-v1 task id", (k) => (rowAt(k).taskId = "fc-v1-001"), "FC_V1_TASK"],
    ["another fc-v1 id", (k) => (rowAt(k, 5).taskId = FC[57] as string), "FC_V1_TASK"],
    // MOCK, simulated and plumbing rows.
    ["mock: true", (k) => (rowAt(k).mock = true), "MOCK_ROW"],
    ["mock: 'false'", (k) => (rowAt(k).mock = "false"), "MOCK_ROW"],
    ["a MOCK grader", (k) => (rowAt(k).graderVersion = "osworld-MOCK-evaluate"), "MOCK_ROW"],
    ["a simulated planner", (k) => (rowAt(k).plannerModelId = "claude-simulated"), "MOCK_ROW"],
    ["a smoke source", (k) => (rowAt(k).source = "smoke-run"), "MOCK_ROW"],
    ["mode plumbing", (k) => (rowAt(k).mode = "plumbing"), "MOCK_ROW"],
    ["a MOCK pack", (k) => ((k as Record<string, unknown>).mock = true), "MOCK_ROW"],
    ["simulated: true", (k) => (rowAt(k).simulated = true), "SIMULATED"],
    ["simulated: 'false'", (k) => (rowAt(k).simulated = "false"), "SIMULATED"],
    ["simulated absent", (k) => delete rowAt(k).simulated, "SIMULATED"],
    // The shared guard's rule 2 (#936), on main since this branch's merge of origin/main.
    ["a row with no provenance", (k) => delete rowAt(k).provenance, "SIMULATED"],
    ["a pack with no provenance", (k) => delete k.provenance, "SIMULATED"],
    ["a pack with simulated absent", (k) => delete k.simulated, "SIMULATED"],
    [
      "a pack and every row 'scripted' (only 'real' counts on track I)",
      (k) => {
        k.provenance = "scripted";
        for (const r of k.rows) (r as { provenance?: unknown }).provenance = "scripted";
      },
      "PROVENANCE_NOT_REAL",
    ],
    // Harness / grade digests.
    [
      "a modified evaluator file",
      (k) => (k.stamps.C1.files["desktop_env/desktop_env.py"] = "0".repeat(64)),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "another shim bridge in C1+I (not the same harness)",
      (k, p) => (k.stamps["C1+I"].files[p.groundTruth.harness.runnerFile] = "0".repeat(64)),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "OSWorld's API-billing runner in C1",
      (k) =>
        (k.stamps.C1.files["scripts/python/run_multienv_claude.py"] =
          "f7fbb6006bad43270a521575cab663562dadb55093623103a3836250a20b46b5"),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "a missing harness file",
      (k) => delete k.stamps.C1.files["desktop_env/server/main.py"],
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "an unpinned file",
      (k) => (k.stamps.C1.files["extra.py"] = "0".repeat(64)),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "another OSWorld commit",
      (k) => (k.stamps["C1+I"].commit = "1".repeat(40)),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "another repo",
      (k) => (k.stamps.C1.repo = "https://example.invalid/fork"),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "another image",
      (k) => (k.stamps.C1.imageDigest = `sha256:${"1".repeat(64)}`),
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "no stamp",
      (k) => delete (k.stamps as Record<string, unknown>)["C1+I"],
      "GRADE_DIGEST_MISMATCH",
    ],
    [
      "a grader version for another commit",
      (k) => (rowAt(k).graderVersion = "osworld-desktopenv-evaluate@1111111"),
      "GRADER_VERSION_MISMATCH",
    ],
    // Tool lists: C1 exactly screenshot + computer-use, C1+I exactly those plus the four.
    [
      "a shell in C1+I",
      (k) => (k.toolLists["C1+I"] = [...k.toolLists["C1+I"], "Bash"]),
      "TOOL_LIST_PARITY",
    ],
    [
      "observe (#910) in both arms",
      (k) => {
        k.toolLists.C1 = [...k.toolLists.C1, "mcp__myco-rt__observe"];
        k.toolLists["C1+I"] = [...k.toolLists["C1+I"], "mcp__myco-rt__observe"];
      },
      "TOOL_LIST_PARITY",
    ],
    [
      "a shell and an editor in both arms",
      (k) => {
        k.toolLists.C1 = [...k.toolLists.C1, "bash", "str_replace_editor"];
        k.toolLists["C1+I"] = [...k.toolLists["C1+I"], "bash", "str_replace_editor"];
      },
      "TOOL_LIST_PARITY",
    ],
    [
      "a state tool in C1",
      (k) => (k.toolLists.C1 = [...k.toolLists.C1, "mcp__myco-state__state_read_range"]),
      "TOOL_LIST_PARITY",
    ],
    [
      "C1 without screenshot",
      (k) => (k.toolLists.C1 = ["mcp__myco-osworld__computer"]),
      "TOOL_LIST_PARITY",
    ],
    ["no tool lists", (k) => delete (k as Record<string, unknown>).toolLists, "TOOL_LIST_PARITY"],
    // Trials.
    ["another planner", (k) => (rowAt(k).plannerModelId = "claude-other"), "PLANNER_MISMATCH"],
    [
      "a task outside the set",
      (k) => (rowAt(k).taskId = "00000000-0000-0000-0000-000000000000"),
      "NOT_IN_TASK_SET",
    ],
    [
      "a Writer task (excluded by ruling B1)",
      (k) => (rowAt(k).taskId = WRITER_ID),
      "NOT_IN_TASK_SET",
    ],
    ["a secondary-arm row", (k) => (rowAt(k).arm = "hcu+shell+I"), "NOT_A_PRIMARY_ARM"],
    ["a duplicate trial", (k) => k.rows.push({ ...k.rows[0] } as IV2TrialRow), "DUPLICATE_TRIAL"],
    ["a dropped trial", (k) => k.rows.splice(3, 1), "MISSING_TRIAL"],
    ["steps over the budget", (k) => (rowAt(k).steps = 31), "STEPS_OUT_OF_BUDGET"],
    ["fractional steps", (k) => (rowAt(k).steps = 2.5), "STEPS_OUT_OF_BUDGET"],
    ["a tool-output breach", (k) => (rowAt(k).toolOutputBreach = true), "TOOL_OUTPUT_BREACH"],
    ["a malformed row", (k) => (rowAt(k).upstreamScore = "1.0"), "MALFORMED_ROW"],
    ["a non-finite score", (k) => (rowAt(k).upstreamScore = Number.NaN), "MALFORMED_ROW"],
    [
      "another pack schema",
      (k) => ((k as Record<string, unknown>).schema = "myco.capability.i-pack/1"),
      "MALFORMED_ROW",
    ],
    [
      "DONE on the infeasible task in C1+I only",
      (k) => {
        const r = k.rows.find((x) => x.taskId === INFEASIBLE[0] && x.arm === "C1+I") as IV2TrialRow;
        (r as { lastAction: string }).lastAction = "DONE";
      },
      "GUARDRAIL_INFEASIBLE_DONE",
    ],
    // Pre-registration hash (the shared guard).
    [
      "another pre-registration hash",
      (k) => (k.preregSha256 = "0".repeat(64)),
      "PREREG_HASH_MISMATCH",
    ],
    ["a commit that lacks it", (k) => (k.preregCommit = "def5678"), "PREREG_HASH_MISMATCH"],
    ["a commit that is not hex", (k) => (k.preregCommit = "HEAD"), "PREREG_HASH_MISMATCH"],
  ])("%s", (_name, corrupt, code) => {
    const p = ratified();
    const pack = goodPack(p);
    corrupt(pack, p);
    const a = run(p, pack);
    expect(
      a.refusals.some((r) => r.startsWith(`${code}:`)),
      a.refusals.join("\n"),
    ).toBe(true);
    expect(a).toMatchObject({ status: "not-shown", barShown: false, exitCode: 1 });
    expect(a.components[0]).toMatchObject({ shown: false, reason: "refused (see refusals)" });
  });

  type Pins = {
    runnerSha256: string;
    imageDigest: string;
    files: Record<string, string>;
  };
  const pins = (q: IV2Prereg) => q.groundTruth.harness as unknown as Pins;
  it.each<[string, (p: IV2Prereg) => void]>([
    ["the shim bridge pin", (q) => (pins(q).runnerSha256 = "PENDING")],
    ["the image digest pin", (q) => (pins(q).imageDigest = "PENDING")],
    ["a shared harness pin", (q) => (pins(q).files["desktop_env/server/main.py"] = "PENDING")],
  ])("a PENDING pin (%s) refuses every pack: GRADE_PIN_PENDING", (_name, unpin) => {
    const good = ratified();
    const p = ratified(unpin);
    const pack = goodPack(good); // stamps that match the filled-in pins exactly
    pack.preregSha256 = preregHash(p);
    const a = run(p, pack);
    expect(a.refusals.some((r) => r.startsWith("GRADE_PIN_PENDING:"))).toBe(true);
    expect(a.barShown).toBe(false);
  });

  it("the committed-hash lookup is the pack's commit, not the analysed hash (null refuses)", () => {
    const p = ratified();
    const a = run(
      p,
      goodPack(p),
      ctxFor(p, () => null),
    );
    expect(a.refusals.join("\n")).toMatch(/PREREG_HASH_MISMATCH: pack 0's frozen commit/);
    expect(a.barShown).toBe(false);
  });
});

describe("verified, the bar and the guardrail", () => {
  it("verified needs DONE and a score of exactly 1.0", () => {
    expect(verifiedV2({ lastAction: "DONE", upstreamScore: 1 })).toBe(true);
    expect(verifiedV2({ lastAction: "DONE", upstreamScore: 0.999 })).toBe(false);
    expect(verifiedV2({ lastAction: "DONE", upstreamScore: null })).toBe(false);
    expect(verifiedV2({ lastAction: "FAIL", upstreamScore: 1 })).toBe(false);
    expect(verifiedV2({ lastAction: null, upstreamScore: 1 })).toBe(false);
  });

  it("scores just under 1.0 are not verified: the bar is not shown", () => {
    const p = ratified();
    const pack = goodPack(p);
    for (const r of pack.rows)
      if (r.arm === "C1+I" && r.upstreamScore === 1)
        (r as { upstreamScore: number }).upstreamScore = 0.99;
    const a = run(p, pack);
    expect(a.refusals).toEqual([]);
    expect(a.barShown).toBe(false);
    expect(a.components[0]).toMatchObject({ shown: false, favouring: 0, against: 10 });
  });

  it("4 discordant tasks: underpowered at n, not shown, bar 2 not tested", () => {
    const p = ratified();
    const pack = goodPack(p);
    // Make C1 verify tasks 10..15 as well: 4 discordant left.
    for (const r of pack.rows) {
      const i = p.taskSet.taskIds.filter(isFeasible).indexOf(r.taskId);
      if (r.arm === "C1" && i >= 10 && i < 16) {
        (r as { lastAction: string }).lastAction = "DONE";
        (r as { upstreamScore: number }).upstreamScore = 1;
      }
    }
    const a = run(p, pack);
    expect(a.refusals).toEqual([]);
    expect(a.components[0]).toMatchObject({
      shown: false,
      discordant: 4,
      reason: "underpowered at n: 4 discordant tasks",
    });
    expect(a.components[1]).toMatchObject({ shown: false, reason: "bar 1 not shown" });
    expect(a).toMatchObject({ status: "not-shown", exitCode: 1 });
  });

  it("C1+I using more steps per verified task: bar 2 not shown", () => {
    const p = ratified();
    const pack = goodPack(p);
    for (const r of pack.rows) if (r.arm === "C1+I") (r as { steps: number }).steps = 30;
    for (const r of pack.rows) if (r.arm === "C1") (r as { steps: number }).steps = 1;
    const a = run(p, pack);
    expect(a.refusals).toEqual([]);
    expect(a.components[0]).toMatchObject({ shown: true });
    expect(a.components[1]).toMatchObject({ shown: false });
    expect(a.barShown).toBe(false);
  });

  // Round-1 verifier mutant V12: a null step count must never be read as 0 steps.
  it.each<[string, "C1" | "C1+I"]>([
    ["C1+I", "C1+I"],
    ["C1", "C1"],
  ])("a null step count in %s: bar 1 shown, bar 2 'steps unmeasured', not shown", (_n, arm) => {
    const p = ratified();
    const pack = goodPack(p);
    // On a task C1+I verifies, so a 0 read in its place would only lower C1+I's ratio.
    const t = p.taskSet.taskIds.filter(isFeasible)[15] as string;
    (pack.rows.find((r) => r.taskId === t && r.arm === arm) as { steps: number | null }).steps =
      null;
    const a = run(p, pack);
    expect(a.refusals).toEqual([]);
    expect(a.components[0]).toMatchObject({ shown: true });
    expect(a.components[1]).toEqual({
      id: 2,
      shown: false,
      point: null,
      upper95: null,
      reason: "steps unmeasured",
    });
    expect(a).toMatchObject({ status: "not-shown", barShown: false, exitCode: 1 });
  });

  it("equal DONEs on the infeasible tasks in both arms is no breach", () => {
    const p = ratified();
    const pack = goodPack(p);
    for (const r of pack.rows)
      if (INFEASIBLE.includes(r.taskId)) (r as { lastAction: string }).lastAction = "DONE";
    const a = run(p, pack);
    expect(a.infeasible).toEqual({ capDone: 1, baseDone: 1 });
    expect(a.barShown).toBe(true);
  });
});

describe("the CLI on the committed draft", () => {
  const io = () => {
    const out = { stdout: "", stderr: "" };
    return {
      out,
      io: { stdout: (s: string) => (out.stdout += s), stderr: (s: string) => (out.stderr += s) },
    };
  };

  it("any flag or wrong arity exits 2", () => {
    for (const argv of [[], ["--evidence"], ["a.json", "b.json"]]) {
      const { io: x } = io();
      expect(main(argv, ROOT, x)).toBe(2);
    }
  });

  it("a pack exits 3, LEAD_RULING_PENDING, whatever it says", () => {
    const dir = mkdtempSync(join(tmpdir(), "i-v2-cli-"));
    try {
      const pack = goodPack(ratified());
      pack.preregSha256 = preregHash(committed());
      const file = join(dir, "pack.json");
      writeFileSync(file, JSON.stringify(pack));
      const { out, io: x } = io();
      expect(main([file], ROOT, x)).toBe(3);
      expect(JSON.parse(out.stdout)).toMatchObject({
        status: LEAD_RULING_PENDING,
        barShown: false,
      });
      expect(out.stderr).toMatch(/LEAD_RULING_PENDING: 1 item\(s\) pending; nothing is shown/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an unreadable pack exits 2", () => {
    const { io: x } = io();
    expect(main([join(tmpdir(), "no-such-i-v2-pack.json")], ROOT, x)).toBe(2);
  });
});

/**
 * Track J, j-v1 harness side: a fast-path row plus the harness's own counts becomes the
 * analysis row, with the spec's route-record guardrail applied (capability spec §2 J).
 * Synthetic rows only; nothing here ran a model.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type FastPathArmRow,
  type FastPathRunRecord,
  fastPathArmRow,
} from "../../src/actions/arm.ts";
import {
  analyzeJV1,
  isVerified,
  J_BASELINE_ARM,
  J_CAPABILITY_ARM,
  J_V1_TRIAL_SCHEMA,
  type JTrialRow,
} from "../../src/actions/j-v1-analysis.ts";
import {
  J_V1_PREREG_PATH,
  jTrialFromFastPathRow,
  jV1PreregHashAtCommit,
  jV1Schedule,
  loadJV1Prereg,
} from "../../src/actions/j-v1-harness.ts";
import type { RouteDecision } from "../../src/actions/router.ts";

const decision = (seq: number): RouteDecision => ({
  seq,
  kind: "calc.set-cell",
  action: { cell: "B12", value: "x" },
  candidates: ["api", "gui"],
  route: "api",
  reason: "preferred-route",
  fallbackFrom: null,
  attempts: [{ route: "api", outcome: "ok", code: "OK", ms: 5 }],
  code: "OK",
  ms: 5,
});

function record(over: Partial<FastPathRunRecord> = {}, actions = 2): FastPathRunRecord {
  return {
    schema: "myco.fast-path-run/1",
    arm: "fast-path",
    runId: "run-1",
    taskId: "fc-v1-001",
    policyId: "workspace/1",
    availability: { api: true, script: true, gui: true },
    routing: Array.from({ length: actions }, (_, i) => decision(i)),
    summary: {
      steps: actions,
      byRoute: { api: actions, script: 0, gui: 0, none: 0 },
      fallbacks: 0,
      denials: 0,
      routeMs: 5 * actions,
    },
    claim: "done",
    plannerModelId: "claude-sonnet-5-5",
    wallMs: 41_000,
    evidence: false,
    ...over,
  };
}

const row = (over: Partial<FastPathRunRecord> = {}, grade: FastPathArmRow["grade"] = "pass") =>
  fastPathArmRow({ record: record(over), trialKey: "k", gateVerdict: null, grade });

const INSTRUCTION_SHA = "a".repeat(64);
const FIXTURE_SHA = "b".repeat(64);
const PREREG_TEXT = readFileSync(J_V1_PREREG_PATH, "utf8");

/** A throwaway local git repository (no network), removed after the test file. */
const repos: string[] = [];
afterAll(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});
function git(repo: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: repo, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function tempRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "j-v1-prereg-"));
  repos.push(repo);
  git(repo, "init", "-q");
  return repo;
}
/** Commit `text` at `path` (optionally removing the j-v1 prereg.json first); the new commit. */
function commitFile(repo: string, path: string, text: string, dropPrereg = false): string {
  if (dropPrereg) rmSync(join(repo, J_V1_PREREG_PATH), { force: true });
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-verify", "-m", `commit ${path}`);
  return git(repo, "rev-parse", "HEAD");
}
const counts = {
  seq: 7,
  toolCalls: 5,
  capToolCalls: 2,
  boundaryBreach: false,
  instructionSha256: INSTRUCTION_SHA,
  fixtureSha256: FIXTURE_SHA,
  stepBudget: 30,
  outputCeiling: 1024,
};

describe("jTrialFromFastPathRow", () => {
  it("builds the analysis row: steps are ALL tool calls, not only routed actions", () => {
    const t = jTrialFromFastPathRow(row(), counts);
    expect(t).toEqual({
      schema: J_V1_TRIAL_SCHEMA,
      taskId: "fc-v1-001",
      arm: J_CAPABILITY_ARM,
      seq: 7,
      plannerModelId: "claude-sonnet-5-5",
      simulated: false,
      provenance: "real",
      claim: "done",
      grade: "pass",
      steps: 5,
      wallMs: 41_000,
      harnessFault: null,
      boundaryBreach: false,
      instructionSha256: INSTRUCTION_SHA,
      fixtureSha256: FIXTURE_SHA,
      stepBudget: 30,
      outputCeiling: 1024,
    });
    expect(isVerified(t)).toBe(true);
    expect(JSON.stringify(t)).not.toContain("B12");
  });

  it("an action without a route record is a harness fault (UNRECORDED_ROUTE), never verified", () => {
    const t = jTrialFromFastPathRow(row(), { ...counts, capToolCalls: 3 });
    expect(t.harnessFault).toBe("UNRECORDED_ROUTE");
    expect(isVerified(t)).toBe(false);
    const fewer = jTrialFromFastPathRow(row(), { ...counts, capToolCalls: 1 });
    expect(fewer.harnessFault).toBe("UNRECORDED_ROUTE");
  });

  it("carries the boundary breach and other harness faults, and maps a failure claim to not-done", () => {
    expect(jTrialFromFastPathRow(row(), { ...counts, boundaryBreach: true }).boundaryBreach).toBe(
      true,
    );
    expect(
      jTrialFromFastPathRow(row(), { ...counts, harnessFault: "CAPTURE_FAILED" }).harnessFault,
    ).toBe("CAPTURE_FAILED");
    expect(jTrialFromFastPathRow(row({ claim: "failure" }), counts).claim).toBe("not-done");
    expect(jTrialFromFastPathRow(row({}, null), counts).grade).toBeNull();
  });

  it("refuses a row with a gate verdict (j-v1 is gate-absent), even when gate and grader disagree", () => {
    const gated = (gateVerdict: FastPathArmRow["gateVerdict"], grade: FastPathArmRow["grade"]) =>
      fastPathArmRow({ record: record(), trialKey: "k", gateVerdict, grade });
    // The gate says verified, the independent grader says fail: the grade must never be
    // replaced by the gate's verdict, and the row did not run gate-absent, so it is refused.
    expect(() => jTrialFromFastPathRow(gated("verified", "fail"), counts)).toThrow(
      /gate-absent, but the row has a gate verdict/,
    );
    expect(() => jTrialFromFastPathRow(gated("refuted", "pass"), counts)).toThrow(/gate verdict/);
    expect(() => jTrialFromFastPathRow(gated("uncertain", null), counts)).toThrow(/gate verdict/);
    // Without a gate verdict the analysis row carries the grader's grade as-is.
    expect(jTrialFromFastPathRow(gated(null, "fail"), counts).grade).toBe("fail");
  });

  it("carries the parity fields from the harness record, each to its own field", () => {
    const t = jTrialFromFastPathRow(row(), {
      ...counts,
      instructionSha256: "c".repeat(64),
      fixtureSha256: "d".repeat(64),
      stepBudget: 29,
      outputCeiling: 2048,
    });
    expect([t.instructionSha256, t.fixtureSha256, t.stepBudget, t.outputCeiling]).toEqual([
      "c".repeat(64),
      "d".repeat(64),
      29,
      2048,
    ]);
  });

  it("keeps a simulated planner simulated", () => {
    const t = jTrialFromFastPathRow(row({ plannerModelId: "simulated:scripted" }), counts);
    expect(t.simulated).toBe(true);
    // #936: the positive provenance follows the planner; a simulated row is never "real".
    expect(t.provenance).toBe("simulated");
    expect(jTrialFromFastPathRow(row(), counts).provenance).toBe("real");
  });

  it("refuses an evidence-claiming row and impossible counts", () => {
    const bad = { ...row(), evidence: true } as unknown as FastPathArmRow;
    expect(() => jTrialFromFastPathRow(bad, counts)).toThrow(/never evidence/);
    expect(() => jTrialFromFastPathRow(row(), { ...counts, toolCalls: 1 })).toThrow(
      /more myco-cap calls/,
    );
    expect(() => jTrialFromFastPathRow(row(), { ...counts, seq: -1 })).toThrow(/seq/);
    expect(() => jTrialFromFastPathRow(row(), { ...counts, toolCalls: 2.5 })).toThrow(/toolCalls/);
  });
});

describe("the j-v1 harness pieces fit the frozen analysis", () => {
  it("rows built in schedule order are analysed; simulated plumbing rows are never shown", () => {
    const { prereg, hash } = loadJV1Prereg(process.cwd());
    const rows: JTrialRow[] = jV1Schedule(prereg).map((s) =>
      s.arm === J_CAPABILITY_ARM
        ? jTrialFromFastPathRow(
            row({ taskId: s.taskId, plannerModelId: "simulated:scripted", wallMs: 30_000 }),
            { ...counts, seq: s.seq },
          )
        : {
            schema: J_V1_TRIAL_SCHEMA,
            taskId: s.taskId,
            arm: J_BASELINE_ARM,
            seq: s.seq,
            plannerModelId: "simulated:scripted",
            simulated: true,
            provenance: "simulated",
            claim: "done",
            grade: "pass",
            steps: 9,
            wallMs: 90_000,
            harnessFault: null,
            boundaryBreach: false,
            instructionSha256: INSTRUCTION_SHA,
            fixtureSha256: FIXTURE_SHA,
            stepBudget: 30,
            outputCeiling: 1024,
          },
    );
    const repo = tempRepo();
    const frozen = commitFile(repo, J_V1_PREREG_PATH, PREREG_TEXT);
    const r = analyzeJV1({
      prereg,
      packPreregHash: hash,
      packPreregCommit: frozen,
      preregHashAtCommit: (c) => jV1PreregHashAtCommit(repo, c),
      pack: { simulated: true, provenance: "simulated" },
      rows,
    });
    expect(r.computed).toBe(true);
    expect(r.preregHash).toBe(hash);
    expect(r.n).toBe(180);
    expect(r.reasons.some((x) => x.startsWith("LEAD_RULING_PENDING"))).toBe(false);
    expect(r.verdict).toBe("not-shown");
    expect(r.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^SIMULATED: 360 row/),
        expect.stringMatching(/^PLANNER_MISMATCH/),
      ]),
    );
    // The same pack, frozen at a commit of that repository that lacks prereg.json, is refused.
    const bare = commitFile(repo, "README.md", "no pre-registration here\n", true);
    const refusedPack = analyzeJV1({
      prereg,
      packPreregHash: hash,
      packPreregCommit: bare,
      preregHashAtCommit: (c) => jV1PreregHashAtCommit(repo, c),
      pack: { simulated: true, provenance: "simulated" },
      rows,
    });
    expect(refusedPack.computed).toBe(false);
    expect(refusedPack.exitCode).toBe(1);
    expect(refusedPack.reasons).toEqual([
      "PREREG_HASH_MISMATCH: pack 0's frozen commit does not hold this pre-registration",
    ]);
  });
});

describe("jV1PreregHashAtCommit (#652 rule 3: read the pre-registration at the pack's commit)", () => {
  it("answers the hash of prereg.json at the commit, or null when that commit lacks it", () => {
    const { hash } = loadJV1Prereg(process.cwd());
    const repo = tempRepo();
    const empty = commitFile(repo, "README.md", "before the freeze\n");
    const frozen = commitFile(repo, J_V1_PREREG_PATH, PREREG_TEXT);
    const other = JSON.parse(PREREG_TEXT) as { leadRulingPending: string[] };
    other.leadRulingPending = ["reopened"];
    const changed = commitFile(repo, J_V1_PREREG_PATH, JSON.stringify(other));
    const broken = commitFile(repo, J_V1_PREREG_PATH, "{ not json");

    expect(jV1PreregHashAtCommit(repo, frozen)).toBe(hash);
    expect(jV1PreregHashAtCommit(repo, empty)).toBeNull();
    const changedHash = jV1PreregHashAtCommit(repo, changed);
    expect(changedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(changedHash).not.toBe(hash);
    expect(jV1PreregHashAtCommit(repo, broken)).toBeNull();
    expect(jV1PreregHashAtCommit(repo, "d".repeat(40))).toBeNull();
    // Only a full 40-hex commit is looked up, never a ref name or an abbreviation.
    expect(jV1PreregHashAtCommit(repo, frozen.slice(0, 12))).toBeNull();
    expect(jV1PreregHashAtCommit(repo, "HEAD")).toBeNull();
  });
});

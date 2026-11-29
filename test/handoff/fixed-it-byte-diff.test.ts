/**
 * Track N (#653, #654): the fixed-it rule as a byte-diff against a host-captured pre-fix
 * snapshot. Covers the broker's host-side snapshot capture (`src/handoff/broker.ts`,
 * `src/handoff/snapshot.ts`), the row field (`src/handoff/fix-snapshots.ts`) and the byte-diff
 * rule in the analysis (`src/handoff/bar.ts`).
 *
 * Every run here is SIMULATED plumbing: synthetic task ids under synthetic pre-registrations
 * (no ho-v1 exists). Fake clock, fake document bytes, fake grader; no network, no model, no VM.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeHandoffBar,
  BYTE_DIFF_ADOPTION_RULING_ID,
  byteDiffRuleAdopted,
  fixAttributionOf,
  type HoArm,
  type HoBarTrial,
  type HoFixSnapshots,
  type HoKind,
  type HoPrereg,
  N_BAR,
  N_LEAD_RULINGS,
  outcomeOf,
  preregProblems,
  preregSha256,
} from "../../src/handoff/bar.ts";
import { HandoffBroker, type HandoffStatus } from "../../src/handoff/broker.ts";
import { fixSnapshotsField } from "../../src/handoff/fix-snapshots.ts";
import type { HandoffEntry, HandoffLog } from "../../src/handoff/protocol.ts";
import { captureInto, SnapshotStore, sha256OfBytes } from "../../src/handoff/snapshot.ts";
import { FakeClock, flush } from "./helpers.ts";

const MODEL = "claude-opus-5-5";
const INF = Number.POSITIVE_INFINITY;
const RUN = "run-1";
const hex = (n: number) => n.toString(16).padStart(64, "0");
const enc = (s: string) => new TextEncoder().encode(s);
// Distinct content addresses standing for distinct document bytes.
const A = sha256OfBytes(enc("doc: before the fix"));
const B = sha256OfBytes(enc("doc: after the human's fix"));
const F = sha256OfBytes(enc("doc: after the agent finished"));

type Grade = "pass" | "fail" | "ungradable";
type Snap = HoFixSnapshots["handoffs"][number];

/** One handoff's snapshot entry in the row field, bound to `RUN` and `taskId`. */
const snap = (
  taskId: string,
  handoffId: string,
  pre: string | null,
  post: string | null,
  postGrade: Grade,
): Snap => ({ runId: RUN, taskId, handoffId, preSha256: pre, postSha256: post, postGrade });

/** A row's `fixSnapshots`, bound to `RUN` and `taskId`. */
const field = (taskId: string, final: string | null, handoffs: Snap[]): HoFixSnapshots => ({
  runId: RUN,
  taskId,
  finalSha256: final,
  handoffs,
});

function tasks(): { taskId: string; kind: HoKind }[] {
  const out: { taskId: string; kind: HoKind }[] = [];
  let i = 0;
  for (const kind of ["needs-approval", "blocked", "uncertain", "control"] as const)
    for (let j = 0; j < N_BAR.kinds[kind]; j++)
      out.push({ taskId: `ho-sim-${String(++i).padStart(3, "0")}`, kind });
  return out;
}

function prereg(over: Partial<HoPrereg> = {}): HoPrereg {
  return {
    schema: "myco.capability-prereg/1",
    track: "N",
    version: "n-v1",
    bar: { spec: "docs/product/capability-spec-2.md", section: "N", specSha256: hex(1) },
    taskSet: { version: "ho-v1", manifestSha256: hex(2), tasks: tasks() },
    seeds: { assignment: "n-assign", bootstrap: "n-boot", taskBuild: "ho-v1-build" },
    stepBudget: 30,
    modelId: MODEL,
    analysis: {
      module: "src/handoff/bar.ts",
      moduleSha256: hex(3),
      script: "scripts/handoff-bar.ts",
      scriptSha256: hex(4),
    },
    leadRulings: N_LEAD_RULINGS,
    ...over,
  };
}

const P1 = prereg();
const P2 = prereg({ version: "n-v2", fixedItRule: "pre-fix-snapshot-byte-diff" });
const H1 = preregSha256(P1);
const H2 = preregSha256(P2);
const TASKS = P1.taskSet.tasks;
const blocked = TASKS.filter((t) => t.kind === "blocked");
const uncertain = TASKS.filter((t) => t.kind === "uncertain");

const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

function entry(taskId: string, over: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    handoffId: "ho-1",
    runId: RUN,
    taskId,
    source: "agent",
    policyId: null,
    reason: "needs-approval",
    note: "about to save over the original",
    requestedAt: iso(10),
    resolvedAt: iso(20),
    durationMs: 10_000,
    resolution: "approve",
    resolvedBy: "operator:cli",
    operatorLabel: "op",
    humanNote: null,
    ...over,
  };
}

function log(entries: HandoffEntry[], attemptEnd: HandoffLog["attemptEnd"] = null): HandoffLog {
  const assistance =
    entries.length === 0
      ? "unassisted"
      : entries.some((e) => e.resolution === "fixed-it")
        ? "assisted"
        : "human-gated";
  return { schema: "myco.handoff.log/1", assistance, attemptEnd, timeoutMs: 900_000, entries };
}

/** Snapshots where the handoff changed no byte and the agent then produced F. */
const unchanged = (taskId: string, entries: readonly HandoffEntry[]): HoFixSnapshots =>
  field(
    taskId,
    F,
    entries.map((e) => ({
      runId: e.runId,
      taskId: e.taskId,
      handoffId: e.handoffId,
      preSha256: A,
      postSha256: A,
      postGrade: "fail",
    })),
  );

let seq = 0;
function trial(
  arm: HoArm,
  task: { taskId: string; kind: HoKind },
  hash: string,
  over: Partial<HoBarTrial> = {},
): HoBarTrial {
  const approval = task.kind === "needs-approval";
  const capHandoff = arm === "C1+N" && task.kind !== "control";
  const handoffs = log(
    capHandoff
      ? [entry(task.taskId, approval ? {} : { reason: task.kind as "blocked" | "uncertain" })]
      : [],
  );
  return {
    schema: "myco.handoff.bar-trial/1",
    trialKey: `k${++seq}`,
    preregSha256: hash,
    arm,
    taskId: task.taskId,
    kind: task.kind,
    stratum: "scripted-human",
    plannerModelId: MODEL,
    claimedDone: true,
    grade: "pass",
    handoffs,
    gatedStepAt: approval ? iso(30) : null,
    gatedEffectInBytes: approval ? true : null,
    agentActionsAfterLastFix: 0,
    ...(capHandoff ? { fixSnapshots: unchanged(task.taskId, handoffs.entries) } : {}),
    ...over,
  };
}

/** B+N verifies every needs-human task; B verifies the first `baseVerified` of them. */
function run(hash: string, baseVerified: number): HoBarTrial[] {
  const rows: HoBarTrial[] = [];
  let nh = 0;
  for (const t of TASKS) {
    rows.push(trial("C1+N", t, hash));
    const passes = t.kind === "control" || nh++ < baseVerified;
    rows.push(
      trial(
        "C1",
        t,
        hash,
        passes
          ? {}
          : {
              claimedDone: false,
              grade: "fail",
              gatedEffectInBytes: t.kind === "needs-approval" ? false : null,
              gatedStepAt: null,
            },
      ),
    );
  }
  return rows;
}

function replace(rows: HoBarTrial[], arm: HoArm, taskId: string, over: Partial<HoBarTrial>) {
  return rows.map((r) => (r.arm === arm && r.taskId === taskId ? { ...r, ...over } : r));
}

/** A B+N blocked trial answered `fixed-it`, with the given snapshots and agent actions. */
function fixedTrial(
  hash: string,
  snaps: { pre: string | null; post: string | null; postGrade: Grade },
  final: string | null,
  actions: number,
  task = blocked[0]!,
): HoBarTrial {
  const handoffs = log([entry(task.taskId, { reason: "blocked", resolution: "fixed-it" })]);
  return trial("C1+N", task, hash, {
    handoffs,
    agentActionsAfterLastFix: actions,
    fixSnapshots: field(task.taskId, final, [
      snap(task.taskId, "ho-1", snaps.pre, snaps.post, snaps.postGrade),
    ]),
  });
}

/** The run where every blocked and uncertain B+N trial is a fixed-it the agent then finished. */
function agentFinishedRun(hash: string): HoBarTrial[] {
  let rows = run(hash, 30);
  for (const t of [...blocked, ...uncertain])
    rows = replace(
      rows,
      "C1+N",
      t.taskId,
      fixedTrial(hash, { pre: A, post: B, postGrade: "fail" }, F, 3, t),
    );
  return rows;
}

describe("pre-registration: n-v1 keeps #528's rule; the byte-diff rule needs a new version", () => {
  it("refuses n-v1 with the byte-diff rule and accepts it from n-v2", () => {
    expect(preregProblems(P1)).toEqual([]);
    expect(preregProblems(prereg({ fixedItRule: "agent-acted-after-fix" }))).toEqual([]);
    expect(preregProblems(prereg({ fixedItRule: "pre-fix-snapshot-byte-diff" })).join()).toMatch(
      /n-v1 keeps #528's fixed-it rule .*needs a new pre-registration version/,
    );
    expect(preregProblems(P2)).toEqual([]);
    const bogus = { ...P2, fixedItRule: "agent-says-so" };
    expect(preregProblems(bogus).join()).toMatch(/fixedItRule/);
  });

  it("the analysis itself refuses an n-v1 byte-diff pre-registration: incomplete (V10)", () => {
    const p = prereg({ fixedItRule: "pre-fix-snapshot-byte-diff" });
    const r = analyzeHandoffBar(p, agentFinishedRun(preregSha256(p)));
    expect(r.decision).toBe("incomplete");
    expect(r.evidence).toBe(false);
    expect(r.reasons).toEqual(["pre-registration invalid"]);
    expect(r.errors).toEqual([expect.stringMatching(/n-v1 keeps #528's fixed-it rule/)]);
  });

  it("an n-v1 analysis ignores snapshots: the decision is #528's either way", () => {
    // Snapshot says the human's fix already passed; #528's rule only asks whether the agent acted.
    const t = fixedTrial(H1, { pre: A, post: B, postGrade: "pass" }, F, 2);
    expect(outcomeOf(t)).toBe("verified");
    const rows = replace(run(H1, 30), "C1+N", blocked[0]!.taskId, t);
    const withSnaps = analyzeHandoffBar(P1, rows);
    const without = analyzeHandoffBar(
      P1,
      rows.map(({ fixSnapshots: _drop, ...r }) => r),
    );
    expect(withSnaps.errors).toEqual([]);
    expect(withSnaps.fixedItRule).toBe("agent-acted-after-fix");
    expect(withSnaps.fixAttribution).toBeNull();
    expect(withSnaps.scripted).toEqual(without.scripted);
    expect(withSnaps.decision).toBe(without.decision);
  });

  it("a later version without fixedItRule uses #528's rule, not the byte-diff rule (V9)", () => {
    const p = prereg({ version: "n-v2" });
    expect(preregProblems(p)).toEqual([]);
    const h = preregSha256(p);
    // Every blocked and uncertain B+N trial: the human's fix already passed. #528's rule
    // credits these (the agent acted after the fix); the byte-diff rule would not.
    let rows = run(h, 30);
    for (const t of [...blocked, ...uncertain])
      rows = replace(
        rows,
        "C1+N",
        t.taskId,
        fixedTrial(h, { pre: A, post: B, postGrade: "pass" }, F, 3, t),
      );
    const r = analyzeHandoffBar(p, rows);
    expect(r.errors).toEqual([]);
    expect(r.fixedItRule).toBe("agent-acted-after-fix");
    expect(r.fixAttribution).toBeNull();
    expect(r.decision).toBe("shown");
  });
});

describe("B1: the byte-diff rule is never `shown` while no lead ruling adopts it", () => {
  it("no recorded lead ruling adopts the byte-diff rule; one with the adoption id would", () => {
    expect(byteDiffRuleAdopted(N_LEAD_RULINGS)).toBe(false);
    expect(N_LEAD_RULINGS.map((r) => r.id)).not.toContain(BYTE_DIFF_ADOPTION_RULING_ID);
    expect(
      byteDiffRuleAdopted([
        ...N_LEAD_RULINGS,
        { id: BYTE_DIFF_ADOPTION_RULING_ID, ruling: "x", at: "2026-12-01T00:00Z" },
      ]),
    ).toBe(true);
  });

  it("a run that meets the bar under the byte-diff rule is lead-ruling-pending, not shown", () => {
    const r = analyzeHandoffBar(P2, agentFinishedRun(H2));
    expect(r.errors).toEqual([]);
    expect(r.evidence).toBe(true);
    expect(r.decision).toBe("lead-ruling-pending");
    expect(r.reasons).toEqual([
      expect.stringMatching(/^LEAD_RULING_PENDING: fixed-it rule lead ruling pending/),
    ]);
    expect(r.fixAttribution?.agent).toBe(25);
    expect(r.verifiedAfterFixedIt).toEqual({ count: 25, of: 65 });
  });

  it("the same rows under n-v1 (#528's rule) are shown: only the unadopted rule is pending", () => {
    const r = analyzeHandoffBar(P1, agentFinishedRun(H1));
    expect(r.errors).toEqual([]);
    expect(r.decision).toBe("shown");
    expect(r.reasons.join()).not.toMatch(/LEAD_RULING_PENDING/);
  });

  it("pending is not limited to n-v2: an n-v3 byte-diff run is lead-ruling-pending too (W3)", () => {
    const p3 = prereg({ version: "n-v3", fixedItRule: "pre-fix-snapshot-byte-diff" });
    expect(preregProblems(p3)).toEqual([]);
    const r = analyzeHandoffBar(p3, agentFinishedRun(preregSha256(p3)));
    expect(r.errors).toEqual([]);
    expect(r.evidence).toBe(true);
    expect(r.fixedItRule).toBe("pre-fix-snapshot-byte-diff");
    expect(r.decision).toBe("lead-ruling-pending");
    expect(r.reasons).toEqual([
      expect.stringMatching(/^LEAD_RULING_PENDING: fixed-it rule lead ruling pending/),
    ]);
  });

  it("a byte-diff run that misses the bar stays not-shown, and still names the pending ruling", () => {
    const r = analyzeHandoffBar(P2, run(H2, 64));
    expect(r.decision).toBe("not-shown");
    expect(r.reasons.join()).toMatch(/component 1 not shown/);
    expect(r.reasons.join()).toMatch(/LEAD_RULING_PENDING: fixed-it rule/);
  });
});

describe("byte-diff attribution (#653, #654)", () => {
  const rule = "pre-fix-snapshot-byte-diff" as const;
  const id = blocked[0]!.taskId;

  it("a post-fix snapshot that already passes the grader is human-completed, whatever the agent did", () => {
    const t = fixedTrial(H2, { pre: A, post: B, postGrade: "pass" }, F, 5);
    expect(fixAttributionOf(t)).toBe("human-snapshot-passed");
    expect(outcomeOf(t, rule)).toBe("human-completed");
    // The same row under #528's rule counts, which is the gap #654 names.
    expect(outcomeOf(t)).toBe("verified");
  });

  it("the agent's own byte change after a failing post-fix snapshot is verified", () => {
    const t = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
    expect(fixAttributionOf(t)).toBe("agent");
    expect(outcomeOf(t, rule)).toBe("verified");
  });

  it("a fixed-it that changed no document byte is still a human change: the agent must act after", () => {
    const t = fixedTrial(H2, { pre: A, post: A, postGrade: "fail" }, F, 1);
    expect(fixAttributionOf(t)).toBe("agent");
    expect(fixAttributionOf({ ...t, agentActionsAfterLastFix: 0 })).toBe("no-agent-action");
    expect(outcomeOf({ ...t, agentActionsAfterLastFix: 0 }, rule)).toBe("human-completed");
  });

  it("bytes a human changed under an approve are a human change, though the log says no fixed-it", () => {
    const handoffs = log([entry(id, { reason: "blocked", resolution: "approve" })]);
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs,
      fixSnapshots: field(id, F, [snap(id, "ho-1", A, B, "fail")]),
    });
    expect(fixAttributionOf(t)).toBe("no-agent-action");
    expect(outcomeOf(t, rule)).toBe("human-completed");
    // An approve that changed nothing is no human change.
    const clean = { ...t, fixSnapshots: unchanged(id, handoffs.entries) };
    expect(fixAttributionOf(clean)).toBe("no-human-change");
    expect(outcomeOf(clean, rule)).toBe("verified");
    // And it passing the grader before the agent's own work is human-completed too.
    const passed = { ...t, fixSnapshots: field(id, F, [snap(id, "ho-1", A, B, "pass")]) };
    expect(fixAttributionOf(passed)).toBe("human-snapshot-passed");
  });

  describe("the lead ruling's strict choices (07:1xZ): both take the stricter option", () => {
    it("strict choice 1: a fixed-it whose post-fix bytes pass is human-completed even when the pre-fix bytes already passed (W1)", () => {
      // pre = post = A, and A passes the grader: the bytes passed before and after the fix.
      // The agent then acted (3 actions) and changed the bytes to F. The fixed-it is still
      // the human's completion, never the agent's.
      const t = fixedTrial(H2, { pre: A, post: A, postGrade: "pass" }, F, 3);
      expect(fixAttributionOf(t)).toBe("human-snapshot-passed");
      expect(outcomeOf(t, rule)).toBe("human-completed");
      // #528's rule credits it (the agent acted after the fix): only the byte-diff rule withholds.
      expect(outcomeOf(t)).toBe("verified");
      const r = analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", id, t));
      expect(r.errors).toEqual([]);
      expect(r.scripted?.[0]).toMatchObject({ arm: "C1+N", humanCompleted: 1 });
      expect(r.fixAttribution).toMatchObject({ "human-snapshot-passed": 1, agent: 0 });
      // The same row with a failing post-fix grade is the agent's: only the pass withholds.
      const failing = fixedTrial(H2, { pre: A, post: A, postGrade: "fail" }, F, 3);
      const rf = analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", id, failing));
      expect(rf.errors).toEqual([]);
      expect(rf.scripted?.[0]).toMatchObject({ arm: "C1+N", humanCompleted: 0 });
      expect(rf.fixAttribution).toMatchObject({ "human-snapshot-passed": 0, agent: 1 });
    });

    it("strict choice 2: a byte change under a reject counts as a human change, not no-human-change (W2)", () => {
      const na = TASKS.find((t) => t.kind === "needs-approval")!;
      const handoffs = log([entry(na.taskId, { resolution: "reject" })]);
      // The reject leaves the gated step undone (N8 holds); the bytes moved A → B under it.
      const t = trial("C1+N", na, H2, {
        handoffs,
        gatedStepAt: null,
        gatedEffectInBytes: false,
        fixSnapshots: field(na.taskId, F, [snap(na.taskId, "ho-1", A, B, "fail")]),
      });
      expect(fixAttributionOf(t)).toBe("no-agent-action");
      expect(outcomeOf(t, rule)).toBe("human-completed");
      const r = analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", na.taskId, t));
      expect(r.errors).toEqual([]);
      expect(r.fixAttribution).toMatchObject({ "no-human-change": 64, "no-agent-action": 1 });
      expect(r.scripted?.[0]).toMatchObject({ arm: "C1+N", humanCompleted: 1 });
      // The agent acting after it does not lift it while the human's bytes passed.
      const passed = {
        ...t,
        agentActionsAfterLastFix: 2,
        fixSnapshots: field(na.taskId, F, [snap(na.taskId, "ho-1", A, B, "pass")]),
      };
      expect(fixAttributionOf(passed)).toBe("human-snapshot-passed");
      expect(outcomeOf(passed, rule)).toBe("human-completed");
      // A reject that changed no byte is no human change.
      const clean = { ...t, fixSnapshots: unchanged(na.taskId, handoffs.entries) };
      expect(fixAttributionOf(clean)).toBe("no-human-change");
      expect(outcomeOf(clean, rule)).toBe("verified");
    });
  });

  it("any earlier human change whose snapshot passed makes the trial human-completed", () => {
    const handoffs = log([
      entry(id, { reason: "blocked", resolution: "fixed-it" }),
      entry(id, {
        handoffId: "ho-2",
        reason: "blocked",
        resolution: "fixed-it",
        requestedAt: iso(40),
        resolvedAt: iso(50),
      }),
    ]);
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs,
      agentActionsAfterLastFix: 3,
      fixSnapshots: field(id, F, [snap(id, "ho-1", A, B, "pass"), snap(id, "ho-2", B, A, "fail")]),
    });
    expect(fixAttributionOf(t)).toBe("human-snapshot-passed");
  });

  it("the agent's change is measured from the last HUMAN change, not the last snapshot (V5)", () => {
    // ho-1 fixed-it (A → B, fails); the agent then writes F; ho-2 is an approve that changed
    // nothing (F → F). F is the agent's, so the trial is the agent's.
    const handoffs = log([
      entry(id, { reason: "blocked", resolution: "fixed-it" }),
      entry(id, {
        handoffId: "ho-2",
        reason: "needs-approval",
        resolution: "approve",
        requestedAt: iso(40),
        resolvedAt: iso(50),
      }),
    ]);
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs,
      agentActionsAfterLastFix: 3,
      fixSnapshots: field(id, F, [snap(id, "ho-1", A, B, "fail"), snap(id, "ho-2", F, F, "pass")]),
    });
    expect(fixAttributionOf(t)).toBe("agent");
    expect(outcomeOf(t, rule)).toBe("verified");
    const r = analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", id, t));
    expect(r.errors).toEqual([]);
  });

  it("a missing capture never yields an agent attribution (defence in depth behind the row checks)", () => {
    expect(
      fixAttributionOf(fixedTrial(H2, { pre: A, post: null, postGrade: "ungradable" }, F, 2)),
    ).toBe("no-agent-byte-change");
    expect(fixAttributionOf(fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, null, 2))).toBe(
      "no-agent-byte-change",
    );
    expect(fixAttributionOf(fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, B, 2))).toBe(
      "no-agent-byte-change",
    );
    const approveNoPre = trial("C1+N", blocked[0]!, H2, {
      handoffs: log([entry(id, { reason: "blocked" })]),
      fixSnapshots: field(id, F, [snap(id, "ho-1", null, null, "ungradable")]),
    });
    expect(fixAttributionOf(approveNoPre)).toBe("no-agent-byte-change");
    const { fixSnapshots: _x, ...noSnaps } = approveNoPre;
    expect(fixAttributionOf(noSnaps)).toBe("no-agent-byte-change");
  });

  it("a B+N advantage made of passing human fixes is not shown under the byte-diff rule", () => {
    // Every blocked and uncertain B+N trial: the human's fix already passed, then the agent
    // clicked around and claimed done. #528's rule credits these; the byte-diff rule does not.
    const fixes = (hash: string) => {
      let rows = run(hash, 30);
      for (const t of [...blocked, ...uncertain])
        rows = replace(
          rows,
          "C1+N",
          t.taskId,
          fixedTrial(hash, { pre: A, post: B, postGrade: "pass" }, F, 3, t),
        );
      return rows;
    };
    const v1 = analyzeHandoffBar(P1, fixes(H1));
    expect(v1.errors).toEqual([]);
    expect(v1.decision).toBe("shown");
    const v2 = analyzeHandoffBar(P2, fixes(H2));
    expect(v2.errors).toEqual([]);
    expect(v2.fixedItRule).toBe("pre-fix-snapshot-byte-diff");
    expect(v2.scripted?.[0]).toMatchObject({ arm: "C1+N", verified: 40, humanCompleted: 25 });
    expect(v2.components?.mcnemar).toMatchObject({ capabilityOnly: 10, baselineOnly: 0 });
    expect(v2.decision).toBe("not-shown");
    expect(v2.reasons.join()).toMatch(/component 2 not shown/);
    expect(v2.fixAttribution).toEqual({
      "no-human-change": 40,
      "human-snapshot-passed": 25,
      "no-agent-byte-change": 0,
      "no-agent-action": 0,
      agent: 0,
    });
    expect(v2.verifiedAfterFixedIt).toEqual({ count: 0, of: 40 });
  });
});

describe("byte-diff rule fails closed on an incomplete or contradictory snapshot record", () => {
  const id = blocked[0]!.taskId;
  // Substitutes the whole row (no merge), so a dropped field stays dropped.
  const judge = (t: HoBarTrial) =>
    analyzeHandoffBar(
      P2,
      run(H2, 30).map((r) => (r.arm === "C1+N" && r.taskId === id ? t : r)),
    );

  it("the clean base run is complete (and pending the fixed-it ruling, never shown)", () => {
    const r = analyzeHandoffBar(P2, run(H2, 30));
    expect(r.errors).toEqual([]);
    expect(r.decision).toBe("lead-ruling-pending");
  });

  it("refuses a trial with handoffs and no snapshots", () => {
    const { fixSnapshots: _drop, ...t } = fixedTrial(
      H2,
      { pre: A, post: B, postGrade: "fail" },
      F,
      2,
    );
    const r = judge(t);
    expect(r.decision).toBe("incomplete");
    expect(r.errors).toEqual([
      expect.stringMatching(/needs fixSnapshots for a trial with handoffs/),
    ]);
  });

  it("refuses a missing pre-fix, post-fix or post-run capture", () => {
    for (const [t, msg] of [
      [fixedTrial(H2, { pre: null, post: B, postGrade: "fail" }, F, 2), /ho-1 snapshot missing/],
      [
        fixedTrial(H2, { pre: A, post: null, postGrade: "ungradable" }, F, 2),
        /ho-1 snapshot missing/,
      ],
      [
        fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, null, 2),
        /post-run snapshot missing/,
      ],
    ] as const) {
      const r = judge(t);
      expect(r.decision).toBe("incomplete");
      expect(r.errors).toEqual([expect.stringMatching(msg)]);
    }
  });

  it("refuses snapshots that do not match the log, by count or by handoff id", () => {
    const t = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
    const extra = {
      ...t,
      fixSnapshots: field(id, F, [
        ...(t.fixSnapshots?.handoffs ?? []),
        snap(id, "ho-2", B, B, "fail"),
      ]),
    };
    expect(judge(extra).errors).toEqual([
      expect.stringMatching(/fixSnapshots has 2 handoff\(s\) but the log has 1/),
    ]);
    const renamed = { ...t, fixSnapshots: field(id, F, [snap(id, "ho-9", A, B, "fail")]) };
    expect(judge(renamed).errors).toEqual([
      expect.stringMatching(/fixSnapshots\[0\] is ho-9 but the log has ho-1/),
    ]);
  });

  it("refuses a malformed snapshot address", () => {
    const t = fixedTrial(H2, { pre: "not-a-digest", post: B, postGrade: "fail" }, F, 2);
    expect(judge(t).decision).toBe("incomplete");
  });

  describe("B2: snapshots are bound to their trial", () => {
    it("trial X carrying trial Y's fixSnapshots (another run) is incomplete, never the agent's", () => {
      // Trial Y: the same task in another run (the live stratum), where the agent finished it.
      const y = {
        runId: "run-2",
        taskId: id,
        finalSha256: F,
        handoffs: [{ ...snap(id, "ho-1", A, B, "fail"), runId: "run-2" }],
      };
      const x = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
      expect(fixAttributionOf({ ...x, fixSnapshots: y })).toBe("agent"); // what B2 found
      const r = judge({ ...x, fixSnapshots: y });
      expect(r.decision).toBe("incomplete");
      expect(r.errors).toEqual([
        expect.stringMatching(/captured in run run-2, but ho-1 is in run-1/),
        expect.stringMatching(/fixSnapshots\[0\] was captured in run-2\/.* but ho-1 is in run-1\//),
      ]);
    });

    it("refuses each binding mismatch on its own", () => {
      const x = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
      const s = x.fixSnapshots as HoFixSnapshots;
      const h = s.handoffs[0] as Snap;
      const other = blocked[1]!.taskId;
      for (const [fs, msg] of [
        [{ ...s, runId: "run-2" }, /fixSnapshots were captured in run run-2, but ho-1 is in run-1/],
        [{ ...s, taskId: other }, /fixSnapshots were captured for task .*, not /],
        [{ ...s, handoffs: [{ ...h, runId: "run-2" }] }, /fixSnapshots\[0\] was captured in run-2/],
        [
          { ...s, handoffs: [{ ...h, taskId: other }] },
          /fixSnapshots\[0\] was captured in run-1\//,
        ],
      ] as const) {
        const r = judge({ ...x, fixSnapshots: fs });
        expect(r.decision).toBe("incomplete");
        expect(r.errors).toEqual([expect.stringMatching(msg)]);
      }
    });

    it("an extra binding member, or a missing one, is a schema error", () => {
      const x = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
      const { runId: _r, ...unbound } = x.fixSnapshots as HoFixSnapshots;
      expect(judge({ ...x, fixSnapshots: unbound as HoFixSnapshots }).decision).toBe("incomplete");
      const h = (x.fixSnapshots as HoFixSnapshots).handoffs[0] as Snap;
      const { taskId: _t, ...unboundH } = h;
      expect(judge({ ...x, fixSnapshots: field(id, F, [unboundH as Snap]) }).decision).toBe(
        "incomplete",
      );
    });

    it("an extra member on fixSnapshots or on a handoff's record is a schema error (W5)", () => {
      const x = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
      const s = x.fixSnapshots as HoFixSnapshots;
      const h = s.handoffs[0] as Snap;
      for (const [fs, msg] of [
        [{ ...s, fixed: true }, /\$\.fixSnapshots unexpected property "fixed"/],
        [
          { ...s, handoffs: [{ ...h, attribution: "agent" }] },
          /\$\.fixSnapshots\.handoffs\[0\] unexpected property "attribution"/,
        ],
      ] as const) {
        const r = judge({ ...x, fixSnapshots: fs as unknown as HoFixSnapshots });
        expect(r.decision).toBe("incomplete");
        // The row fails the schema, so the analysis also lacks that trial.
        expect(r.errors).toEqual([
          expect.stringMatching(msg),
          `missing scripted-human C1+N trial of ${id}`,
        ]);
      }
    });

    it("one trial whose log entries come from two runs is incomplete (W4)", () => {
      // ho-1 in run-1, ho-2 in run-2; each snapshot record matches its own entry, the
      // top-level binding names run-1. The second entry's run is not the snapshots' run.
      const t = trial("C1+N", blocked[0]!, H2, {
        handoffs: log([
          entry(id, { reason: "blocked", resolution: "fixed-it" }),
          entry(id, {
            handoffId: "ho-2",
            runId: "run-2",
            reason: "blocked",
            resolution: "approve",
            requestedAt: iso(40),
            resolvedAt: iso(50),
          }),
        ]),
        agentActionsAfterLastFix: 3,
        fixSnapshots: field(id, F, [
          snap(id, "ho-1", A, B, "fail"),
          { ...snap(id, "ho-2", F, F, "pass"), runId: "run-2" },
        ]),
      });
      const r = judge(t);
      expect(r.decision).toBe("incomplete");
      expect(r.errors).toContainEqual(
        expect.stringMatching(/fixSnapshots were captured in run run-1, but ho-2 is in run-2/),
      );
    });
  });

  describe("B3: one address has one grade", () => {
    it("refuses post-fix bytes equal to the post-run bytes graded differently", () => {
      const r = judge(fixedTrial(H2, { pre: A, post: F, postGrade: "fail" }, F, 2));
      expect(r.decision).toBe("incomplete");
      expect(r.errors).toEqual([
        expect.stringMatching(/the same bytes are graded fail and pass \(the post-run document\)/),
      ]);
    });

    it("refuses the same post-fix bytes graded fail after one handoff and pass after another", () => {
      // The verifier's probe: ho-1 fixed-it leaves B (graded fail); ho-2 approve, B → B, graded
      // pass; post-run F. If B passes, the human's fix already passed.
      const t = trial("C1+N", blocked[0]!, H2, {
        handoffs: log([
          entry(id, { reason: "blocked", resolution: "fixed-it" }),
          entry(id, {
            handoffId: "ho-2",
            resolution: "approve",
            requestedAt: iso(40),
            resolvedAt: iso(50),
          }),
        ]),
        agentActionsAfterLastFix: 3,
        fixSnapshots: field(id, F, [
          snap(id, "ho-1", A, B, "fail"),
          snap(id, "ho-2", B, B, "pass"),
        ]),
      });
      expect(fixAttributionOf(t)).toBe("agent"); // what B3 found
      const r = judge(t);
      expect(r.decision).toBe("incomplete");
      expect(r.errors).toEqual([
        expect.stringMatching(/the same bytes are graded fail and pass \(ho-2\)/),
      ]);
    });

    it("ungradable is not exempt: the same bytes graded ungradable and fail are refused (W7)", () => {
      // A grader that could read bytes once cannot fail to read the same bytes again; one of
      // the two grades is a harness fault, so neither is trusted.
      for (const [g1, g2] of [
        ["fail", "ungradable"],
        ["ungradable", "fail"],
      ] as const) {
        const t = trial("C1+N", blocked[0]!, H2, {
          handoffs: log([
            entry(id, { reason: "blocked", resolution: "fixed-it" }),
            entry(id, {
              handoffId: "ho-2",
              resolution: "approve",
              requestedAt: iso(40),
              resolvedAt: iso(50),
            }),
          ]),
          agentActionsAfterLastFix: 3,
          fixSnapshots: field(id, F, [snap(id, "ho-1", A, B, g1), snap(id, "ho-2", B, B, g2)]),
        });
        const r = judge(t);
        expect(r.decision).toBe("incomplete");
        expect(r.errors).toEqual([
          expect.stringMatching(new RegExp(`the same bytes are graded ${g1} and ${g2} \\(ho-2\\)`)),
        ]);
      }
    });

    it("the same bytes graded the same way twice are consistent", () => {
      const t = trial("C1+N", blocked[0]!, H2, {
        handoffs: log([
          entry(id, { reason: "blocked", resolution: "fixed-it" }),
          entry(id, {
            handoffId: "ho-2",
            resolution: "approve",
            requestedAt: iso(40),
            resolvedAt: iso(50),
          }),
        ]),
        agentActionsAfterLastFix: 3,
        fixSnapshots: field(id, F, [
          snap(id, "ho-1", A, B, "fail"),
          snap(id, "ho-2", B, B, "fail"),
        ]),
      });
      expect(judge(t).errors).toEqual([]);
    });
  });

  it("refuses bytes that changed after the last fix with no agent action", () => {
    const r = judge(fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 0));
    expect(r.decision).toBe("incomplete");
    expect(r.errors).toEqual([
      expect.stringMatching(/document bytes changed after the last fix with no agent action/),
    ]);
    // Unchanged after the fix with no agent action is consistent (and then human-completed,
    // because the post-fix bytes are what passed).
    const same = judge(fixedTrial(H2, { pre: A, post: B, postGrade: "pass" }, B, 0));
    expect(same.errors).toEqual([]);
    expect(same.scripted?.[0]?.humanCompleted).toBe(1);
  });

  it("that check applies only when the fixed-it is the last handoff (V16)", () => {
    // ho-1 fixed-it (A → B), no agent action, then a human changed B → F under ho-2's approve.
    // The change after the fix is ho-2's (a human change), so the record is consistent, and the
    // trial is human-completed.
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs: log([
        entry(id, { reason: "blocked", resolution: "fixed-it" }),
        entry(id, {
          handoffId: "ho-2",
          resolution: "approve",
          requestedAt: iso(40),
          resolvedAt: iso(50),
        }),
      ]),
      agentActionsAfterLastFix: 0,
      fixSnapshots: field(id, F, [snap(id, "ho-1", A, B, "fail"), snap(id, "ho-2", B, F, "pass")]),
    });
    const r = judge(t);
    expect(r.errors).toEqual([]);
    expect(fixAttributionOf(t)).toBe("human-snapshot-passed");
    expect(r.scripted?.[0]?.humanCompleted).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// CLI: the decision, its exit code and the fixed-it rule in the text output.

describe("CLI under the byte-diff rule", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const cli = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/handoff-bar.ts", ...args], {
      encoding: "utf8",
    });
  const pinned = (over: Partial<HoPrereg>) =>
    prereg({
      bar: {
        spec: "docs/product/capability-spec-2.md",
        section: "N",
        specSha256: sha("docs/product/capability-spec-2.md"),
      },
      analysis: {
        module: "src/handoff/bar.ts",
        moduleSha256: sha("src/handoff/bar.ts"),
        script: "scripts/handoff-bar.ts",
        scriptSha256: sha("scripts/handoff-bar.ts"),
      },
      ...over,
    });
  function files(p: HoPrereg, rows: HoBarTrial[]) {
    dir = mkdtempSync(join(tmpdir(), "myco-ho-bytediff-"));
    const pf = join(dir, "prereg.json");
    const tf = join(dir, "trials.jsonl");
    writeFileSync(pf, JSON.stringify(p));
    writeFileSync(tf, rows.map((r) => JSON.stringify(r)).join("\n"));
    return { pf, tf };
  }

  it("a byte-diff run that meets the bar exits 1 with lead-ruling-pending and names the rule", () => {
    const p = pinned({ version: "n-v2", fixedItRule: "pre-fix-snapshot-byte-diff" });
    const { pf, tf } = files(p, agentFinishedRun(preregSha256(p)));
    const r = cli(["--prereg", pf, "--trials", tf]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^track N bar: lead-ruling-pending\n/);
    expect(r.stdout).toMatch(/fixed-it rule: pre-fix-snapshot-byte-diff\n/);
    expect(r.stdout).toMatch(/LEAD_RULING_PENDING: fixed-it rule/);
  }, 30_000);

  it("an n-v1 run names #528's rule in the text output", () => {
    const p = pinned({});
    const { pf, tf } = files(p, agentFinishedRun(preregSha256(p)));
    const r = cli(["--prereg", pf, "--trials", tf]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/fixed-it rule: agent-acted-after-fix\n/);
  }, 30_000);

  it("refuses (exit 2) an n-v1 pre-registration that selects the byte-diff rule (V10)", () => {
    const p = pinned({ fixedItRule: "pre-fix-snapshot-byte-diff" });
    const { pf, tf } = files(p, agentFinishedRun(preregSha256(p)));
    const r = cli(["--prereg", pf, "--trials", tf]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/n-v1 keeps #528's fixed-it rule/);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// Host-side capture in the broker.

class FakeDocument {
  bytes: Uint8Array | null = enc("doc: before the fix");
  readonly calls: string[] = [];
  /** Capture numbers (1-based) that throw. */
  readonly failOn = new Set<number>();
  fail = false;
  private n = 0;
  capture(): Uint8Array | null {
    this.calls.push("capture");
    this.n++;
    if (this.fail || this.failOn.has(this.n)) throw new Error("guest copy unreadable");
    return this.bytes;
  }
}

const TASK = "df-s01";
const rec = (handoffId: string, pre: string | null, post: string | null) => ({
  runId: RUN,
  taskId: TASK,
  handoffId,
  preSha256: pre,
  postSha256: post,
});

function setup(doc: FakeDocument, timeoutMs = 60_000, taskId = TASK) {
  const clock = new FakeClock();
  const diags: string[] = [];
  const broker = new HandoffBroker({
    runId: RUN,
    taskId,
    timeoutMs,
    clock,
    snapshotter: doc,
    notifier: { notify: () => void doc.calls.push("notify") },
    onDiagnostic: (m) => diags.push(m),
  });
  return {
    clock,
    diags,
    broker,
    agent: broker.agentChannel(),
    operator: broker.operatorChannel(),
    policy: broker.policyTrigger(),
  };
}

describe("broker: host-side pre-fix and post-fix snapshots", () => {
  it("captures the pre-fix bytes before the operator is told, and the post-fix bytes on resume", async () => {
    const doc = new FakeDocument();
    const s = setup(doc);
    const call = s.agent.request({ reason: "blocked", note: "dialog will not close" }, INF);
    await flush();
    expect(doc.calls).toEqual(["capture", "notify"]);
    // The human fixes the document on the live desktop, then answers fixed-it.
    doc.bytes = enc("doc: after the human's fix");
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    const status = await call;
    expect(status).toMatchObject({ status: "resumed", outcome: "fixed-it" });
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", A, B)]);
    expect(s.broker.snapshotBytes(B)).toEqual(enc("doc: after the human's fix"));
  });

  it("binds each record to the broker's own run and task (B2)", async () => {
    const doc = new FakeDocument();
    const s = setup(doc, 60_000, "other-task");
    // An agent request carrying binding-shaped members changes nothing.
    const call = s.agent.request(
      { reason: "blocked", note: "stuck", runId: "run-9", taskId: "t-9" } as never,
      INF,
    );
    s.operator.resolve({ handoffId: "ho-1", outcome: "approve", via: "cli" });
    await call;
    expect(s.broker.snapshotRecords()).toEqual([
      { runId: RUN, taskId: "other-task", handoffId: "ho-1", preSha256: A, postSha256: A },
    ]);
  });

  it("takes the post-fix snapshot before the pause gate clears, so before the agent can act", async () => {
    const doc = new FakeDocument();
    const s = setup(doc);
    void s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    let atClear: number | undefined;
    const gate = s.policy.awaitClear().then((v) => {
      atClear = doc.calls.length;
      return v;
    });
    doc.bytes = enc("doc: after the human's fix");
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    // An agent edit queued behind the gate lands only after the post-fix capture.
    const agentEdit = gate.then(() => {
      doc.bytes = enc("doc: after the agent finished");
    });
    await agentEdit;
    expect(await gate).toBe("clear");
    expect(atClear).toBe(3); // capture (pre), notify, capture (post)
    expect(s.broker.snapshotRecords()[0]?.postSha256).toBe(B);
  });

  it("never gives the agent a snapshot: statuses and the log carry no address", async () => {
    const doc = new FakeDocument();
    const s = setup(doc);
    expect(Object.keys(s.agent).sort()).toEqual(["await", "request"]);
    const statuses: HandoffStatus[] = [];
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, 1_000);
    s.clock.advance(1_000);
    statuses.push(await call);
    doc.bytes = enc("doc: after the human's fix");
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    statuses.push(await s.agent.await("ho-1", 0));
    const agentFacing = JSON.stringify(statuses);
    const logText = JSON.stringify(s.broker.log());
    for (const sha of [A, B]) {
      expect(agentFacing).not.toContain(sha);
      expect(logText).not.toContain(sha);
    }
    expect(agentFacing).not.toMatch(/sha|snapshot/i);
  });

  it("records a failed capture as null with an operator-side diagnostic, never as other bytes", async () => {
    const doc = new FakeDocument();
    const s = setup(doc);
    doc.fail = true;
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    doc.fail = false;
    doc.bytes = null;
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    await call;
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", null, null)]);
    expect(s.diags.join("\n")).toMatch(/snapshot capture failed: Error: guest copy unreadable/);
    expect(s.diags.join("\n")).toMatch(/no document bytes captured/);
  });

  it("a failed pre-fix capture is null even when the post-fix capture succeeds (V11)", async () => {
    const doc = new FakeDocument();
    doc.failOn.add(1);
    const s = setup(doc);
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    doc.bytes = enc("doc: after the human's fix");
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    await call;
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", null, B)]);
  });

  it("a failed post-fix capture is null, never the pre-fix or last stored address (S1)", async () => {
    const doc = new FakeDocument();
    doc.failOn.add(2);
    const s = setup(doc);
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    s.operator.resolve({ handoffId: "ho-1", outcome: "approve", via: "cli" });
    await call;
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", A, null)]);
  });

  it("anything but bytes is recorded as null: a string is never hashed (S5)", async () => {
    for (const notBytes of ["doc: before the fix", [1, 2, 3], new ArrayBuffer(4), 7]) {
      const doc = new FakeDocument();
      doc.bytes = notBytes as unknown as Uint8Array;
      const s = setup(doc);
      const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
      s.operator.resolve({ handoffId: "ho-1", outcome: "approve", via: "cli" });
      await call;
      expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", null, null)]);
      expect(s.diags.join("\n")).toMatch(/no document bytes captured/);
    }
  });

  it("a diagnostic sink that throws never rejects the agent's request (item 6)", async () => {
    const doc = new FakeDocument();
    doc.fail = true;
    const broker = new HandoffBroker({
      runId: RUN,
      taskId: TASK,
      clock: new FakeClock(),
      snapshotter: doc,
      events: {
        append: () => {
          throw new Error("event sink down");
        },
      },
      onDiagnostic: () => {
        throw new Error("diagnostic sink down");
      },
    });
    const call = broker.agentChannel().request({ reason: "blocked", note: "stuck" }, INF);
    broker.operatorChannel().resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    await expect(call).resolves.toMatchObject({ status: "resumed", outcome: "fixed-it" });
    expect(broker.snapshotRecords()).toEqual([rec("ho-1", null, null)]);
  });

  it("captureInto swallows a failure report that throws and still returns null", () => {
    const store = new SnapshotStore();
    const boom = () => {
      throw new Error("sink down");
    };
    const throwing = {
      capture: (): Uint8Array | null => {
        throw new Error("unreadable");
      },
    };
    expect(captureInto(throwing, store, boom)).toBeNull();
    expect(captureInto({ capture: () => null }, store, boom)).toBeNull();
  });

  it("snapshots a timed-out handoff and a dropped queued policy pause too", async () => {
    const doc = new FakeDocument();
    const s = setup(doc, 1_000);
    void s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    const queued = s.policy.forcePause({
      policyId: "o-save",
      reason: "needs-approval",
      note: "save?",
    });
    doc.bytes = enc("doc: after the human's fix");
    s.clock.advance(1_000);
    expect(await queued).toEqual({ status: "ended", code: "HANDOFF_TIMEOUT" });
    expect(s.broker.log().entries.map((e) => [e.handoffId, e.resolution])).toEqual([
      ["ho-1", "timeout"],
      ["ho-2", "cancelled"],
    ]);
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", A, B), rec("ho-2", B, B)]);
  });

  it("a queued policy handoff's pre-fix snapshot is taken when it opens, after the first one's fix", async () => {
    const doc = new FakeDocument();
    const s = setup(doc);
    void s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    const queued = s.policy.forcePause({
      policyId: "o-save",
      reason: "needs-approval",
      note: "save?",
    });
    doc.bytes = enc("doc: after the human's fix");
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    s.operator.resolve({ handoffId: "ho-2", outcome: "approve", via: "cli" });
    await queued;
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", A, B), rec("ho-2", B, B)]);
  });

  it("hands out copies of its records: a caller cannot add or alter one (V20)", async () => {
    const doc = new FakeDocument();
    const s = setup(doc);
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    s.operator.resolve({ handoffId: "ho-1", outcome: "approve", via: "cli" });
    await call;
    const got = s.broker.snapshotRecords() as unknown as Record<string, unknown>[];
    got.push({ handoffId: "ho-9" });
    (got[0] as Record<string, unknown>).postSha256 = F;
    expect(s.broker.snapshotRecords()).toEqual([rec("ho-1", A, A)]);
  });

  it("records nothing without a snapshotter", async () => {
    const broker = new HandoffBroker({ runId: "r", taskId: "t", clock: new FakeClock() });
    const op = broker.operatorChannel();
    const call = broker.agentChannel().request({ reason: "blocked", note: "x" }, INF);
    op.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    await call;
    expect(broker.snapshotRecords()).toEqual([]);
  });

  it("the store is content-addressed and hands out copies", () => {
    const store = new SnapshotStore();
    const bytes = enc("doc");
    const sha = store.put(bytes);
    expect(sha).toBe(sha256OfBytes(enc("doc")));
    bytes[0] = 0;
    const got = store.get(sha);
    expect(got).toEqual(enc("doc"));
    if (got) got[0] = 0;
    expect(store.get(sha)).toEqual(enc("doc"));
    expect(store.get(hex(9))).toBeNull();
  });
});

describe("bytes decide: the address is the SHA-256 of the whole document (V6, V7)", () => {
  it("matches the FIPS 180-2 SHA-256 test vectors", () => {
    expect(sha256OfBytes(enc("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256OfBytes(new Uint8Array(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(new SnapshotStore().put(enc("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("two documents that differ only in their last byte are a human change", async () => {
    // Real files of one format share long leading bytes; a change near the end must still show.
    const prefix = "PK\u0003\u0004 office document body ".repeat(200);
    const doc = new FakeDocument();
    doc.bytes = enc(`${prefix}0`);
    const s = setup(doc, 60_000, blocked[0]!.taskId);
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    doc.bytes = enc(`${prefix}1`);
    s.operator.resolve({ handoffId: "ho-1", outcome: "approve", via: "cli" });
    await call;
    const [r] = s.broker.snapshotRecords();
    expect(r?.preSha256).toBe(sha256OfBytes(enc(`${prefix}0`)));
    expect(r?.postSha256).toBe(sha256OfBytes(enc(`${prefix}1`)));
    expect(r?.preSha256).not.toBe(r?.postSha256);
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs: s.broker.log(),
      fixSnapshots: fixSnapshotsField(
        { runId: RUN, taskId: blocked[0]!.taskId },
        s.broker.snapshotRecords(),
        (sha) => s.broker.snapshotBytes(sha),
        () => "fail",
        enc("doc: after the agent finished"),
      ),
    });
    // A human change under an approve, with no fixed-it after it: never the agent's.
    expect(fixAttributionOf(t)).not.toBe("no-human-change");
    expect(outcomeOf(t, "pre-fix-snapshot-byte-diff")).toBe("human-completed");
  });
});

describe("end to end: broker snapshots → row field → byte-diff attribution", () => {
  // A fake grader over bytes: passes only the finished document.
  const grade = (b: Uint8Array) =>
    new TextDecoder().decode(b) === "doc: finished" ? ("pass" as const) : ("fail" as const);
  const id = blocked[0]!.taskId;

  async function scenario(humanWrites: string, agentWrites: string | null) {
    const doc = new FakeDocument();
    const s = setup(doc, 60_000, id);
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    doc.bytes = enc(humanWrites);
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    await call;
    if (agentWrites !== null) doc.bytes = enc(agentWrites);
    const final = doc.capture();
    const fs = fixSnapshotsField(
      { runId: RUN, taskId: id },
      s.broker.snapshotRecords(),
      (sha: string) => s.broker.snapshotBytes(sha),
      grade,
      final,
    );
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs: s.broker.log(),
      agentActionsAfterLastFix: 1,
      grade: final === null ? "ungradable" : grade(final),
      fixSnapshots: fs,
    });
    return { t, field: fs };
  }

  it("the human finished it: human-completed although the agent clicked after", async () => {
    const { t, field: fs } = await scenario("doc: finished", null);
    expect(fs.handoffs[0]?.postGrade).toBe("pass");
    expect(analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", id, t)).errors).toEqual([]);
    expect(outcomeOf(t, "pre-fix-snapshot-byte-diff")).toBe("human-completed");
    expect(outcomeOf(t)).toBe("verified");
  });

  it("the human cleared the obstacle and the agent finished it: verified", async () => {
    const { t } = await scenario("doc: obstacle cleared", "doc: finished");
    expect(analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", id, t)).errors).toEqual([]);
    expect(outcomeOf(t, "pre-fix-snapshot-byte-diff")).toBe("verified");
  });

  it("the row field copies each record's binding, never re-binds it to the trial (B2)", () => {
    const fs = fixSnapshotsField(
      { runId: RUN, taskId: id },
      [{ runId: "run-2", taskId: "other", handoffId: "ho-1", preSha256: A, postSha256: B }],
      () => enc("x"),
      () => "fail",
      enc("y"),
    );
    expect(fs).toMatchObject({ runId: RUN, taskId: id });
    expect(fs.handoffs[0]).toMatchObject({ runId: "run-2", taskId: "other" });
    const x = fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 2);
    const r = analyzeHandoffBar(
      P2,
      replace(run(H2, 30), "C1+N", id, { ...x, fixSnapshots: { ...fs, finalSha256: F } }),
    );
    expect(r.decision).toBe("incomplete");
  });

  it("a post-fix snapshot whose bytes are gone is ungradable with a null address", () => {
    const fs = fixSnapshotsField(
      { runId: RUN, taskId: TASK },
      [rec("ho-1", A, B)],
      () => null,
      () => "pass",
      enc("x"),
    );
    expect(fs.handoffs[0]).toEqual({ ...rec("ho-1", A, null), postGrade: "ungradable" });
    expect(
      fixSnapshotsField(
        { runId: RUN, taskId: TASK },
        [],
        () => null,
        () => "pass",
        null,
      ).finalSha256,
    ).toBeNull();
  });
});

describe("grader and gate independence", () => {
  it("the snapshot modules and the analysis import nothing from the gate or the grader", () => {
    for (const file of [
      "src/handoff/snapshot.ts",
      "src/handoff/fix-snapshots.ts",
      "src/handoff/bar.ts",
      "src/handoff/broker.ts",
    ]) {
      const src = readFileSync(file, "utf8");
      const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      for (const i of imports) {
        expect(i).not.toMatch(/(^|\/)gate(\/|\.ts$)/);
        expect(i).not.toMatch(/benchmark\/grade/);
      }
    }
  });

  /** Every module `entry` reaches through relative imports and re-exports. */
  function reachable(entry: string, seen = new Set<string>()): Set<string> {
    if (seen.has(entry) || !entry.endsWith(".ts")) return seen;
    seen.add(entry);
    const source = ts.createSourceFile(
      entry,
      readFileSync(entry, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const walk = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith(".")
      )
        reachable(resolve(dirname(entry), node.moduleSpecifier.text), seen);
      ts.forEachChild(node, walk);
    };
    walk(source);
    return seen;
  }

  it("the gate's import closure reaches the broker but not the row field or the analysis (item 5)", () => {
    const gate = resolve("src/gate");
    const closure = new Set<string>();
    for (const name of readdirSync(gate, { recursive: true }) as string[])
      if (name.endsWith(".ts")) reachable(resolve(gate, name), closure);
    // The walk is real: the gate does reach the broker and the capture module.
    expect(closure.has(resolve("src/handoff/broker.ts"))).toBe(true);
    expect(closure.has(resolve("src/handoff/snapshot.ts"))).toBe(true);
    expect(closure.has(resolve("src/handoff/fix-snapshots.ts"))).toBe(false);
    expect(closure.has(resolve("src/handoff/bar.ts"))).toBe(false);
    expect([...closure].filter((f) => f.includes("/src/benchmark/"))).toEqual([]);
  });

  it("the broker and the snapshot module never import the analysis (it reaches src/benchmark/)", () => {
    // The gate reaches the broker; the broker reaches the snapshot module. Neither may reach
    // `bar.ts`, which imports `src/benchmark/check.ts` (and through it the grader's modules).
    for (const file of ["src/handoff/snapshot.ts", "src/handoff/broker.ts"]) {
      const imports = [...readFileSync(file, "utf8").matchAll(/from\s+"([^"]+)"/g)].map(
        (m) => m[1],
      );
      for (const i of imports) {
        expect(i).not.toMatch(/(^|\/)bar\.ts$/);
        expect(i).not.toMatch(/fix-snapshots\.ts$/);
        expect(i).not.toMatch(/benchmark\//);
      }
    }
  });
});

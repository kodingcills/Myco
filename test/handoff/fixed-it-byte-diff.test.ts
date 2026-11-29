/**
 * Track N (#653, #654): the fixed-it rule as a byte-diff against a host-captured pre-fix
 * snapshot. Covers the broker's host-side snapshot capture (`src/handoff/broker.ts`,
 * `src/handoff/snapshot.ts`) and the byte-diff rule in the analysis (`src/handoff/bar.ts`).
 *
 * Every run here is SIMULATED plumbing: synthetic task ids under synthetic pre-registrations
 * (no ho-v1 exists). Fake clock, fake document bytes, fake grader; no network, no model, no VM.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  analyzeHandoffBar,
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
import type { HandoffEntry, HandoffLog } from "../../src/handoff/protocol.ts";
import { fixSnapshotsField, SnapshotStore, sha256OfBytes } from "../../src/handoff/snapshot.ts";
import { FakeClock, flush } from "./helpers.ts";

const MODEL = "claude-opus-5-5";
const INF = Number.POSITIVE_INFINITY;
const hex = (n: number) => n.toString(16).padStart(64, "0");
const enc = (s: string) => new TextEncoder().encode(s);
// Distinct content addresses standing for distinct document bytes.
const A = sha256OfBytes(enc("doc: before the fix"));
const B = sha256OfBytes(enc("doc: after the human's fix"));
const F = sha256OfBytes(enc("doc: after the agent finished"));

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
    runId: "run-1",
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
const unchanged = (entries: readonly HandoffEntry[]): HoFixSnapshots => ({
  finalSha256: F,
  handoffs: entries.map((e) => ({
    handoffId: e.handoffId,
    preSha256: A,
    postSha256: A,
    postGrade: "fail",
  })),
});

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
    ...(capHandoff ? { fixSnapshots: unchanged(handoffs.entries) } : {}),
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
  snaps: { pre: string | null; post: string | null; postGrade: "pass" | "fail" | "ungradable" },
  final: string | null,
  actions: number,
  task = blocked[0]!,
): HoBarTrial {
  const handoffs = log([entry(task.taskId, { reason: "blocked", resolution: "fixed-it" })]);
  return trial("C1+N", task, hash, {
    handoffs,
    agentActionsAfterLastFix: actions,
    fixSnapshots: {
      finalSha256: final,
      handoffs: [
        {
          handoffId: "ho-1",
          preSha256: snaps.pre,
          postSha256: snaps.post,
          postGrade: snaps.postGrade,
        },
      ],
    },
  });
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
});

describe("byte-diff attribution (#653, #654)", () => {
  const rule = "pre-fix-snapshot-byte-diff" as const;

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
    const id = blocked[0]!.taskId;
    const handoffs = log([entry(id, { reason: "blocked", resolution: "approve" })]);
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs,
      fixSnapshots: {
        finalSha256: F,
        handoffs: [{ handoffId: "ho-1", preSha256: A, postSha256: B, postGrade: "fail" }],
      },
    });
    expect(fixAttributionOf(t)).toBe("no-agent-action");
    expect(outcomeOf(t, rule)).toBe("human-completed");
    // An approve that changed nothing is no human change.
    const clean = { ...t, fixSnapshots: unchanged(handoffs.entries) };
    expect(fixAttributionOf(clean)).toBe("no-human-change");
    expect(outcomeOf(clean, rule)).toBe("verified");
    // And it passing the grader before the agent's own work is human-completed too.
    const passed = {
      ...t,
      fixSnapshots: {
        finalSha256: F,
        handoffs: [{ handoffId: "ho-1", preSha256: A, postSha256: B, postGrade: "pass" as const }],
      },
    };
    expect(fixAttributionOf(passed)).toBe("human-snapshot-passed");
  });

  it("any earlier human change whose snapshot passed makes the trial human-completed", () => {
    const id = blocked[0]!.taskId;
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
      fixSnapshots: {
        finalSha256: F,
        handoffs: [
          { handoffId: "ho-1", preSha256: A, postSha256: B, postGrade: "pass" },
          { handoffId: "ho-2", preSha256: B, postSha256: A, postGrade: "fail" },
        ],
      },
    });
    expect(fixAttributionOf(t)).toBe("human-snapshot-passed");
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
    const id = blocked[0]!.taskId;
    const approveNoPre = trial("C1+N", blocked[0]!, H2, {
      handoffs: log([entry(id, { reason: "blocked" })]),
      fixSnapshots: {
        finalSha256: F,
        handoffs: [
          { handoffId: "ho-1", preSha256: null, postSha256: null, postGrade: "ungradable" },
        ],
      },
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

  it("the same run with the agent's own finishing bytes is shown", () => {
    let rows = run(H2, 30);
    for (const t of [...blocked, ...uncertain])
      rows = replace(
        rows,
        "C1+N",
        t.taskId,
        fixedTrial(H2, { pre: A, post: B, postGrade: "fail" }, F, 3, t),
      );
    const r = analyzeHandoffBar(P2, rows);
    expect(r.errors).toEqual([]);
    expect(r.decision).toBe("shown");
    expect(r.fixAttribution?.agent).toBe(25);
    expect(r.verifiedAfterFixedIt).toEqual({ count: 25, of: 65 });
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

  it("the clean base run is complete", () => {
    const r = analyzeHandoffBar(P2, run(H2, 30));
    expect(r.errors).toEqual([]);
    expect(r.decision).toBe("shown");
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
      fixSnapshots: {
        finalSha256: F,
        handoffs: [
          ...(t.fixSnapshots?.handoffs ?? []),
          { handoffId: "ho-2", preSha256: B, postSha256: B, postGrade: "fail" as const },
        ],
      },
    };
    expect(judge(extra).errors).toEqual([
      expect.stringMatching(/fixSnapshots has 2 handoff\(s\) but the log has 1/),
    ]);
    const renamed = {
      ...t,
      fixSnapshots: {
        finalSha256: F,
        handoffs: [{ handoffId: "ho-9", preSha256: A, postSha256: B, postGrade: "fail" as const }],
      },
    };
    expect(judge(renamed).errors).toEqual([
      expect.stringMatching(/fixSnapshots\[0\] is ho-9 but the log has ho-1/),
    ]);
  });

  it("refuses the same bytes graded two ways", () => {
    const r = judge(fixedTrial(H2, { pre: A, post: F, postGrade: "fail" }, F, 2));
    expect(r.decision).toBe("incomplete");
    expect(r.errors).toEqual([
      expect.stringMatching(/post-fix bytes equal the post-run bytes but grade differently/),
    ]);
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

  it("refuses a malformed snapshot address", () => {
    const t = fixedTrial(H2, { pre: "not-a-digest", post: B, postGrade: "fail" }, F, 2);
    expect(judge(t).decision).toBe("incomplete");
  });
});

// ---------------------------------------------------------------------------------------------
// Host-side capture in the broker.

class FakeDocument {
  bytes: Uint8Array | null = enc("doc: before the fix");
  readonly calls: string[] = [];
  fail = false;
  capture(): Uint8Array | null {
    this.calls.push("capture");
    if (this.fail) throw new Error("guest copy unreadable");
    return this.bytes;
  }
}

function setup(doc: FakeDocument, timeoutMs = 60_000) {
  const clock = new FakeClock();
  const diags: string[] = [];
  const broker = new HandoffBroker({
    runId: "run-1",
    taskId: "df-s01",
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
    expect(s.broker.snapshotRecords()).toEqual([
      { handoffId: "ho-1", preSha256: A, postSha256: B },
    ]);
    expect(s.broker.snapshotBytes(B)).toEqual(enc("doc: after the human's fix"));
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
    expect(s.broker.snapshotRecords()).toEqual([
      { handoffId: "ho-1", preSha256: null, postSha256: null },
    ]);
    expect(s.diags.join("\n")).toMatch(/snapshot capture failed: Error: guest copy unreadable/);
    expect(s.diags.join("\n")).toMatch(/no document bytes captured/);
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
    expect(s.broker.snapshotRecords()).toEqual([
      { handoffId: "ho-1", preSha256: A, postSha256: B },
      { handoffId: "ho-2", preSha256: B, postSha256: B },
    ]);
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
    expect(s.broker.snapshotRecords()).toEqual([
      { handoffId: "ho-1", preSha256: A, postSha256: B },
      { handoffId: "ho-2", preSha256: B, postSha256: B },
    ]);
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

describe("end to end: broker snapshots → row field → byte-diff attribution", () => {
  // A fake grader over bytes: passes only the finished document.
  const grade = (b: Uint8Array) =>
    new TextDecoder().decode(b) === "doc: finished" ? ("pass" as const) : ("fail" as const);

  async function scenario(humanWrites: string, agentWrites: string | null) {
    const doc = new FakeDocument();
    const s = setup(doc);
    const call = s.agent.request({ reason: "blocked", note: "stuck" }, INF);
    doc.bytes = enc(humanWrites);
    s.operator.resolve({ handoffId: "ho-1", outcome: "fixed-it", via: "cli" });
    await call;
    if (agentWrites !== null) doc.bytes = enc(agentWrites);
    const final = doc.capture();
    const field = fixSnapshotsField(
      s.broker.snapshotRecords(),
      (sha) => s.broker.snapshotBytes(sha),
      grade,
      final,
    );
    const handoffs = s.broker.log();
    const t = trial("C1+N", blocked[0]!, H2, {
      handoffs: {
        ...handoffs,
        entries: handoffs.entries.map((e) => ({ ...e, taskId: blocked[0]!.taskId })),
      },
      agentActionsAfterLastFix: 1,
      grade: final === null ? "ungradable" : grade(final),
      fixSnapshots: field,
    });
    return { t, field };
  }

  it("the human finished it: human-completed although the agent clicked after", async () => {
    const { t, field } = await scenario("doc: finished", null);
    expect(field.handoffs[0]?.postGrade).toBe("pass");
    expect(
      analyzeHandoffBar(P2, replace(run(H2, 30), "C1+N", blocked[0]!.taskId, t)).errors,
    ).toEqual([]);
    expect(outcomeOf(t, "pre-fix-snapshot-byte-diff")).toBe("human-completed");
    expect(outcomeOf(t)).toBe("verified");
  });

  it("the human cleared the obstacle and the agent finished it: verified", async () => {
    const { t } = await scenario("doc: obstacle cleared", "doc: finished");
    expect(outcomeOf(t, "pre-fix-snapshot-byte-diff")).toBe("verified");
  });

  it("a post-fix snapshot whose bytes are gone is ungradable with a null address", () => {
    const field = fixSnapshotsField(
      [{ handoffId: "ho-1", preSha256: A, postSha256: B }],
      () => null,
      () => "pass",
      enc("x"),
    );
    expect(field.handoffs[0]).toEqual({
      handoffId: "ho-1",
      preSha256: A,
      postSha256: null,
      postGrade: "ungradable",
    });
    expect(
      fixSnapshotsField(
        [],
        () => null,
        () => "pass",
        null,
      ).finalSha256,
    ).toBeNull();
  });
});

describe("grader and gate independence", () => {
  it("the snapshot module and the analysis import nothing from the gate or the grader", () => {
    for (const file of ["src/handoff/snapshot.ts", "src/handoff/bar.ts", "src/handoff/broker.ts"]) {
      const src = readFileSync(file, "utf8");
      const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      for (const i of imports) {
        expect(i).not.toMatch(/(^|\/)gate(\/|\.ts$)/);
        expect(i).not.toMatch(/benchmark\/grade/);
      }
    }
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
        expect(i).not.toMatch(/benchmark\//);
      }
    }
  });
});

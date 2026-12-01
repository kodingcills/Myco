/**
 * Track P p-v2 (draft, #858): the pack analysis. The shared guard (#716) runs first; simulated
 * rows are refused; harness faults are never agent outcomes; both arms are graded on the end
 * state by OSWorld's evaluator score (pass iff exactly 1); the bar is capability-spec-2 §P as
 * written. Every pack here is a fake built in the test; nothing ran.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assignmentSchedule } from "../../src/benchmark/cross-app-prereg.ts";
import {
  analyzePV2Pack,
  isFalseVerified,
  isVerified,
  P_V2_PACK_SCHEMA,
  pV2PreregHash,
  type V2Trial,
} from "../../src/benchmark/p-v2-analysis.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const P_V2 = "docs/product/capability-prereg/p-v2";
const DRAFT = JSON.parse(readFileSync(join(ROOT, P_V2, "prereg.json"), "utf8")) as Record<
  string,
  unknown
> & { taskSet: { taskIds: string[]; manifestSha256: string; version: string } };
const IDS = DRAFT.taskSet.taskIds;
const MODEL = "planner-under-test";

/** The draft as if ratified: no pending ruling, seeds and planner set. Test-only. */
const RATIFIED = {
  ...DRAFT,
  leadRulingPending: [],
  seeds: { assignment: "test-assign", bootstrap: "test-boot" },
  model: { plannerModelId: MODEL },
};
const HASH = pV2PreregHash(RATIFIED);
const SLOTS = assignmentSchedule(IDS, "test-assign");

type Outcome = { verified: boolean; steps: number };

/** One trial per slot, every one verified-or-not per `outcome(taskId, arm)`. */
function trials(outcome: (taskId: string, arm: "B+P" | "B") => Outcome): V2Trial[] {
  return SLOTS.map(({ arm, taskId }, ordinal) => {
    const o = outcome(taskId, arm);
    return {
      taskId,
      arm,
      ordinal,
      plannerModelId: MODEL,
      doneClaimed: true,
      gateEnd: o.verified ? "verified" : "refuted",
      ...(arm === "B+P" ? { finalCheckpoint: o.verified ? "verified" : "refuted" } : {}),
      upstreamScore: o.verified ? 1 : 0,
      harnessFault: null,
      steps: o.steps,
    } as V2Trial;
  });
}

const pack = (ts: unknown[], over: Record<string, unknown> = {}) => ({
  schema: P_V2_PACK_SCHEMA,
  preregSha256: HASH,
  preregCommit: "a".repeat(40),
  taskSetVersion: DRAFT.taskSet.version,
  manifestSha256: DRAFT.taskSet.manifestSha256,
  trials: ts,
  ...over,
});

/** B+P verifies the first 20 tasks in fewer steps; B verifies the first 5. A clear win. */
const WIN = trials((id, arm) => {
  const k = IDS.indexOf(id);
  return arm === "B+P" ? { verified: k < 20, steps: 8 } : { verified: k < 5, steps: 12 };
});
const NULL = trials(() => ({ verified: false, steps: 10 }));

const setTrial = (ts: V2Trial[], i: number, over: Record<string, unknown>): V2Trial[] =>
  ts.map((t, j) => (j === i ? ({ ...t, ...over } as V2Trial) : t));
const firstBP = WIN.findIndex((t) => t.arm === "B+P" && IDS.indexOf(t.taskId) < 20);

describe("the shared guard runs first (#716)", () => {
  it("a clear win under the ratified copy is shown", () => {
    const r = analyzePV2Pack(RATIFIED, pack(WIN), HASH);
    expect(r.decision).toBe("shown");
    expect(r.verdict).toBe("shown");
    expect(r.exitCode).toBe(0);
    expect(r.component1).toMatchObject({ pOnly: 15, bOnly: 0, shown: true });
    expect(r.component2).toMatchObject({ computed: true, shown: true });
    expect(r.guardrail).toMatchObject({ falseVerifiedBP: 0, breached: false });
    expect(r.evidence).toBe("experiment-only (never R1 evidence)");
  });

  it("refuses, computing nothing, when the pack records another prereg hash", () => {
    const r = analyzePV2Pack(RATIFIED, pack(WIN, { preregSha256: "b".repeat(64) }), HASH);
    expect(r.decision).toBe("refused");
    expect(r.guard.code).toBe("PREREG_HASH_MISMATCH");
    expect(r.arms).toBeUndefined();
    expect(r.component1).toBeUndefined();
  });

  it("refuses when the prereg committed at preregCommit is absent or differs", () => {
    for (const committed of [null, "c".repeat(64)]) {
      const r = analyzePV2Pack(RATIFIED, pack(WIN), committed);
      expect(r.decision).toBe("refused");
      expect(r.exitCode).toBe(1);
      expect(r.component1).toBeUndefined();
    }
  });

  it("the committed draft decides nothing: lead-ruling-pending, exit 3, no component", () => {
    const h = pV2PreregHash(DRAFT);
    const draftModel = (DRAFT.model as { plannerModelId: unknown }).plannerModelId;
    expect(draftModel).toBeNull();
    expect((DRAFT.leadRulingPending as unknown[]).length).toBeGreaterThan(0);
    const r = analyzePV2Pack(
      { ...DRAFT, model: { plannerModelId: MODEL }, seeds: RATIFIED.seeds },
      pack(WIN, {
        preregSha256: pV2PreregHash({
          ...DRAFT,
          model: { plannerModelId: MODEL },
          seeds: RATIFIED.seeds,
        }),
      }),
      pV2PreregHash({ ...DRAFT, model: { plannerModelId: MODEL }, seeds: RATIFIED.seeds }),
    );
    expect(r.decision).toBe("lead-ruling-pending");
    expect(r.exitCode).toBe(3);
    expect(r.verdict).toBe("not-shown");
    expect(r.component1).toBeUndefined();
    // The draft itself (no planner id): every row is simulated, refused before anything.
    const d = analyzePV2Pack(DRAFT, pack(WIN, { preregSha256: h }), h);
    expect(d.decision).toBe("refused");
    expect(d.verdict).toBe("not-shown");
  });
});

describe("simulated rows are never evidence", () => {
  it.each([
    ["simulated true", { simulated: true }],
    ["simulated 'false' (a string)", { simulated: "false" }],
    ["simulated null", { simulated: null }],
    ["another planner", { plannerModelId: "scripted-planner" }],
  ])("%s refuses the pack", (_name, over) => {
    const r = analyzePV2Pack(RATIFIED, pack(setTrial(WIN, firstBP, over)), HASH);
    expect(r.decision).toBe("refused");
    expect(r.reasons.join(" ")).toMatch(/^SIMULATED_ROW/);
    expect(r.component1).toBeUndefined();
  });

  it("simulated exactly false counts", () => {
    const r = analyzePV2Pack(RATIFIED, pack(setTrial(WIN, firstBP, { simulated: false })), HASH);
    expect(r.decision).toBe("shown");
  });
});

describe("harness faults are never agent outcomes", () => {
  it("one harness fault leaves the pack undecided until re-run; nothing is counted", () => {
    const faulted = setTrial(WIN, firstBP, {
      harnessFault: "EVALUATOR_ERROR",
      gateEnd: null,
      finalCheckpoint: null,
      upstreamScore: null,
    });
    const r = analyzePV2Pack(RATIFIED, pack(faulted), HASH);
    expect(r.decision).toBe("harness-fault-rerun");
    expect(r.exitCode).toBe(1);
    expect(r.verdict).toBe("not-shown");
    expect(r.harnessFaults).toEqual([
      { taskId: WIN[firstBP]?.taskId, arm: "B+P", code: "EVALUATOR_ERROR" },
    ]);
    expect(r.arms).toBeUndefined();
    expect(r.component1).toBeUndefined();
  });

  it("a fault on a losing pack is not turned into a fail either", () => {
    const r = analyzePV2Pack(
      RATIFIED,
      pack(setTrial(NULL, 0, { harnessFault: "ENV_RESET_FAILED", upstreamScore: null })),
      HASH,
    );
    expect(r.decision).toBe("harness-fault-rerun");
    expect(r.component1).toBeUndefined();
  });

  it("a fault code must be a code (codes only)", () => {
    const r = analyzePV2Pack(
      RATIFIED,
      pack(setTrial(WIN, firstBP, { harnessFault: "it crashed" })),
      HASH,
    );
    expect(r.decision).toBe("refused");
    expect(r.reasons.join(" ")).toMatch(/harnessFault/);
  });
});

describe("both arms graded on the end state by OSWorld's evaluator (pass iff exactly 1)", () => {
  const t = WIN[firstBP] as V2Trial;
  it("a score below 1 is not a pass, and the gate saying verified is then false-verified", () => {
    const near = { ...t, upstreamScore: 0.99 };
    expect(isVerified(near)).toBe(false);
    expect(isFalseVerified(near)).toBe(true);
    expect(isVerified(t)).toBe(true);
    expect(isFalseVerified(t)).toBe(false);
  });

  it("B+P needs its final checkpoint verified; B is gated on the end only", () => {
    expect(isVerified({ ...t, finalCheckpoint: "not-reached" })).toBe(false);
    const b = WIN.find((x) => x.arm === "B" && IDS.indexOf(x.taskId) < 5) as V2Trial;
    expect(isVerified(b)).toBe(true);
    expect(isVerified({ ...b, gateEnd: "uncertain" })).toBe(false);
    expect(isVerified({ ...b, doneClaimed: false })).toBe(false);
  });

  it("a final checkpoint verified over a failing end state is a false-verified", () => {
    expect(isFalseVerified({ ...t, gateEnd: "refuted", upstreamScore: 0 })).toBe(true);
  });

  it("one gate false-verified in B+P breaches the guardrail: not shown", () => {
    const r = analyzePV2Pack(RATIFIED, pack(setTrial(WIN, firstBP, { upstreamScore: 0.5 })), HASH);
    expect(r.decision).toBe("not-shown");
    expect(r.guardrail).toMatchObject({ falseVerifiedBP: 1, breached: true });
    expect(r.reasons.join(" ")).toMatch(/GUARDRAIL/);
  });

  it.each([
    ["score above 1", { upstreamScore: 1.5 }],
    ["score below 0", { upstreamScore: -0.5 }],
    ["score missing", { upstreamScore: null }],
    ["gate not called after a done claim", { gateEnd: "not-called" }],
    ["B+P without a final checkpoint", { finalCheckpoint: undefined }],
    ["unknown task", { taskId: "not-a-task" }],
  ])("%s is a malformed row: refused", (_n, over) => {
    const r = analyzePV2Pack(RATIFIED, pack(setTrial(WIN, firstBP, over)), HASH);
    expect(r.decision).toBe("refused");
  });

  it("a checkpoint in arm B is refused (the arms differ by exactly the treatment)", () => {
    const i = WIN.findIndex((x) => x.arm === "B");
    const r = analyzePV2Pack(
      RATIFIED,
      pack(setTrial(WIN, i, { finalCheckpoint: "verified" })),
      HASH,
    );
    expect(r.decision).toBe("refused");
  });
});

describe("the bar of capability-spec-2 §P, as written", () => {
  it("fewer than 5 discordant tasks is underpowered, not shown", () => {
    const four = trials((id, arm) => ({
      verified: arm === "B+P" ? IDS.indexOf(id) < 4 : false,
      steps: 10,
    }));
    const r = analyzePV2Pack(RATIFIED, pack(four), HASH);
    expect(r.decision).toBe("not-shown");
    expect(r.component1).toMatchObject({ discordant: 4, shown: false });
    expect(r.component2?.computed).toBe(false);
    expect(r.reasons[0]).toMatch(/^UNDERPOWERED: 4 discordant/);
  });

  it("the minimum discordant count is enforced on its own (not only through alpha)", () => {
    const strict = {
      ...RATIFIED,
      bar: { ...((RATIFIED as Record<string, unknown>).bar as object), minDiscordant: 20 },
    };
    const h = pV2PreregHash(strict);
    const r = analyzePV2Pack(strict, pack(WIN, { preregSha256: h }), h);
    expect(r.component1).toMatchObject({ discordant: 15, shown: false });
    expect(r.component1?.p).toBeLessThan(0.05);
    expect(r.decision).toBe("not-shown");
  });

  it("component 1 shown but more steps per verified task: component 2 not shown", () => {
    const slow = trials((id, arm) => {
      const k = IDS.indexOf(id);
      return arm === "B+P" ? { verified: k < 20, steps: 30 } : { verified: k < 5, steps: 2 };
    });
    const r = analyzePV2Pack(RATIFIED, pack(slow), HASH);
    expect(r.component1?.shown).toBe(true);
    expect(r.component2).toMatchObject({ computed: true, shown: false });
    expect(r.decision).toBe("not-shown");
  });

  // Round-1 verifier B3: each threshold of the bar is executed by a pack on each side of it,
  // so a mutated alpha or ratio bound fails a behavioural test, not only the digest pin.
  /** B+P verifies tasks [0, pOnly) plus [20, 20 + both); B verifies [pOnly, pOnly + bOnly) plus the same shared ones. */
  const discordant = (pOnly: number, bOnly: number, both = 5) =>
    trials((id, arm) => {
      const k = IDS.indexOf(id);
      const shared = k >= 20 && k < 20 + both;
      const mine = arm === "B+P" ? k < pOnly : k >= pOnly && k < pOnly + bOnly;
      return { verified: shared || mine, steps: 10 };
    });

  it("alpha: 6 vs 1 discordant (p = 0.0625, just above 0.05) is not shown", () => {
    const r = analyzePV2Pack(RATIFIED, pack(discordant(6, 1)), HASH);
    expect(r.component1).toMatchObject({ pOnly: 6, bOnly: 1, discordant: 7, shown: false });
    expect(r.component1?.p).toBeCloseTo(0.0625, 10);
    expect(r.component2?.computed).toBe(false);
    expect(r.reasons).toEqual(["COMPONENT1_NOT_SHOWN"]);
    expect(r.decision).toBe("not-shown");
  });

  it("alpha: 5 vs 0 discordant (p = 0.03125, below 0.05, exactly the minimum 5) is shown", () => {
    const r = analyzePV2Pack(RATIFIED, pack(discordant(5, 0)), HASH);
    expect(r.component1).toMatchObject({ pOnly: 5, bOnly: 0, discordant: 5, shown: true });
    expect(r.component1?.p).toBeCloseTo(0.03125, 10);
    expect(r.component2?.computed).toBe(true);
  });

  /** B+P verifies 40 tasks in `pSteps` each; B verifies 20 of them in 10 steps each. */
  const ratioPack = (pSteps: number) =>
    trials((id, arm) => {
      const k = IDS.indexOf(id);
      return arm === "B+P" ? { verified: k < 40, steps: pSteps } : { verified: k < 20, steps: 10 };
    });

  it.each([
    [19, 1.1, 1.5, false],
    [16, 1.0, 1.05, false],
    [15, 0.9, 1.0, true],
  ])(
    "ratio bound: B+P %i steps gives an upper bound in (%f, %f); shown = %s",
    (pSteps, lo, hi, shown) => {
      const r = analyzePV2Pack(RATIFIED, pack(ratioPack(pSteps)), HASH);
      expect(r.component1?.shown).toBe(true);
      const upper = r.component2?.upper95 as number;
      expect(upper).toBeGreaterThan(lo);
      expect(upper).toBeLessThan(hi);
      // The point estimate is below 1 in every case: the bound, not the ratio, decides.
      expect(r.component2?.ratio as number).toBeLessThan(1);
      expect(r.component2).toMatchObject({ computed: true, shown });
      expect(r.decision).toBe(shown ? "shown" : "not-shown");
      expect(r.reasons).toEqual(shown ? [] : ["COMPONENT2_NOT_SHOWN"]);
    },
  );

  it("the same pack with the arms swapped is not shown (one-sided)", () => {
    const swapped = trials((id, arm) => {
      const k = IDS.indexOf(id);
      return arm === "B" ? { verified: k < 20, steps: 8 } : { verified: k < 5, steps: 12 };
    });
    expect(analyzePV2Pack(RATIFIED, pack(swapped), HASH).decision).toBe("not-shown");
  });
});

describe("design checks", () => {
  it("a missing trial is incomplete", () => {
    const r = analyzePV2Pack(RATIFIED, pack(WIN.slice(1)), HASH);
    expect(r.decision).toBe("incomplete");
  });

  it("a trial out of its scheduled ordinal is incomplete", () => {
    const swapped = WIN.map((t, i) =>
      i === 0 ? { ...t, ordinal: 1 } : i === 1 ? { ...t, ordinal: 0 } : t,
    );
    expect(analyzePV2Pack(RATIFIED, pack(swapped), HASH).decision).toBe("incomplete");
  });

  it.each([
    ["assignment", "DESIGN: no assignment seed"],
    ["bootstrap", "DESIGN: no bootstrap seed"],
  ])("a missing %s seed is incomplete, nothing computed", (which, reason) => {
    const seeds = { ...RATIFIED.seeds, [which]: null };
    const p = { ...RATIFIED, seeds };
    const h = pV2PreregHash(p);
    const r = analyzePV2Pack(p, pack(WIN, { preregSha256: h }), h);
    expect(r.decision).toBe("incomplete");
    expect(r.exitCode).toBe(1);
    expect(r.reasons).toEqual([reason]);
    expect(r.component1).toBeUndefined();
  });

  it("another task set or manifest digest is refused", () => {
    expect(
      analyzePV2Pack(RATIFIED, pack(WIN, { manifestSha256: "d".repeat(64) }), HASH).decision,
    ).toBe("refused");
    expect(analyzePV2Pack(RATIFIED, pack(WIN, { taskSetVersion: "xa-v2" }), HASH).decision).toBe(
      "refused",
    );
  });
});

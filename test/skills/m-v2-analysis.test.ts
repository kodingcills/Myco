/**
 * Track M's m-v2 analysis (GitHub #857): it goes through the shared capability-analysis
 * guard (#716) first, refuses packs it must not read (another pre-registration hash, a
 * PENDING pin, an fc-v1 id, a malformed pack), never says "shown" while a lead ruling is
 * pending or a row is simulated, and otherwise applies track M's bar with its guardrails.
 *
 * Every pack here is a fixture: no trial ran, nothing is evidence. The "ready" variant of the
 * pre-registration (frozen, no pending ruling, no PENDING pin) exists only in this test, to
 * show that the bar can be met at all and that each refusal is what blocks it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  GUARD_EXIT_LEAD_RULING_PENDING,
  GUARD_EXIT_OK,
  GUARD_EXIT_REFUSED,
  LEAD_RULING_PENDING,
  PREREG_HASH_MISMATCH,
  SIMULATED,
} from "../../src/capability/analysis-guard.ts";
import {
  analyzeMV2Pack,
  analyzeMV2PackFile,
  M_V2_NOT_FROZEN,
  M_V2_PACK_MALFORMED,
  M_V2_PIN_PENDING,
  M_V2_PREREG_INVALID,
  M_V2_TASK_NOT_IN_SPLIT,
  type MV2Row,
  verifiedV2,
} from "../../src/skills/m-v2-analysis.ts";
import {
  type LoadedMV2Prereg,
  M_V2_PACK_SCHEMA,
  M_V2_ROW_SCHEMA,
  mV2Schedule,
  preregHash,
  readMV2Prereg,
  repoIo,
} from "../../src/skills/m-v2-prereg.ts";
import { GENESIS } from "../../src/skills/store.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const COMMITTED = readMV2Prereg(ROOT);
const REPO_IO = repoIo(ROOT);
/**
 * The repository as the freeze leaves it: analysis files read as their pinned digests. The
 * behaviour tests use this, so a change to the analysis code shows up in what it decides, not
 * only in the pin check; the pin check has its own test (an analysis file changed).
 */
const PINNED = new Map(
  (COMMITTED.prereg.analysis as { files: { path: string; sha256: string }[] }).files.map((f) => [
    f.path,
    f.sha256,
  ]),
);
const IO = { ...REPO_IO, fileSha256: (p: string) => PINNED.get(p) ?? REPO_IO.fileSha256(p) };
const HEAD = "b".repeat(64);
const COMMIT = "c".repeat(40);
type P = Record<string, unknown>;
type Pack = P & { rows: MV2Row[]; storedSkills: P[]; gateAudit: P[] };

function variant(edit: (p: P) => void): LoadedMV2Prereg {
  const prereg = structuredClone(COMMITTED.prereg) as P;
  edit(prereg);
  return { ...COMMITTED, prereg, hash: preregHash(prereg) };
}

/** Frozen, no pending ruling, every pin resolved (the step cap and timeout are already set). */
const ready = (p: P) => {
  p.status = "frozen";
  (p.ratification as P).status = "frozen";
  p.leadRulingPending = [];
  p.pins = { gate: "fixture-gate", grader: "fixture-grader", shim: "fixture-shim" };
};
const READY = variant(ready);

/** A complete pack under `loaded`: every learn trial verified, skills-on beats cold. */
function makePack(loaded: LoadedMV2Prereg, coldWins = 0): Pack {
  const seed = (loaded.prereg.seeds as { assignment: string }).assignment;
  const sched = mV2Schedule(loaded.split, seed);
  const unitTask = new Map(loaded.split.test.map((u) => [u.unitId, u.taskId]));
  const base = {
    schema: M_V2_ROW_SCHEMA,
    preregHash: loaded.hash,
    plannerModelId: "claude-opus-5-5",
    harnessFault: null,
  } as const;
  const learn: MV2Row[] = sched.learn.map((taskId, i) => ({
    ...base,
    phase: "learn",
    arm: "learn",
    unitId: null,
    taskId,
    scheduleIndex: i,
    runId: `learn-${i}`,
    storeHead: GENESIS,
    claim: "done",
    score: 1,
    gate: { verdict: "verified", accepted: true },
  }));
  let coldWon = 0;
  const test: MV2Row[] = sched.test.map((t, i) => {
    const skillsOn = t.arm === "skills-on";
    const coldOnly = !skillsOn && coldWon < coldWins;
    if (coldOnly) coldWon++;
    return {
      ...base,
      phase: "test",
      arm: t.arm,
      unitId: t.unitId,
      taskId: unitTask.get(t.unitId) as string,
      scheduleIndex: i,
      runId: `test-${i}`,
      storeHead: skillsOn ? HEAD : GENESIS,
      claim: "done",
      score: skillsOn ? (i % 4 < 2 ? 1 : 0) : coldOnly ? 1 : 0,
      gate: null,
    };
  });
  return {
    schema: M_V2_PACK_SCHEMA,
    preregHash: loaded.hash,
    preregCommit: COMMIT,
    baseSurface: "C1",
    baseSurfaceBasis: {
      I: { status: "not-shown", verifiedRate: 0.3, preregHash: "d".repeat(64) },
      J: { status: "not-run", verifiedRate: null, preregHash: null },
    },
    storeHead: HEAD,
    rows: [...learn, ...test],
    storedSkills: learn
      .slice(0, 3)
      .map((r, i) => ({ skillId: `skill-${i}`, sourceRunId: r.runId })),
    gateAudit: learn
      .slice(0, 3)
      .map((r) => ({ runId: r.runId, taskId: r.taskId, verdict: "verified", accepted: true })),
  };
}

const run = (loaded: LoadedMV2Prereg, pack: unknown, committedHash: string | null = loaded.hash) =>
  analyzeMV2Pack(pack, { loaded, committedHash, io: IO });

const edited = (loaded: LoadedMV2Prereg, f: (pack: Pack) => void): Pack => {
  const pack = makePack(loaded);
  f(pack);
  return pack;
};

describe("a ready fixture pack (test-only frozen variant)", () => {
  it("is shown: the bar can be met, and nothing else blocks it", () => {
    const r = run(READY, makePack(READY));
    expect(r.reasons).toEqual([]);
    expect(r.result).toBe("shown");
    expect(r.exitCode).toBe(GUARD_EXIT_OK);
    expect(r.primary?.n).toBe(46);
    expect(r.primary?.coldOnly).toBe(0);
    expect(r.primary?.skillsOnOnly).toBeGreaterThan(5);
    expect(r.secondary?.repeat.n).toBe(24);
    expect(r.secondary?.similar.n).toBe(22);
    expect(Object.keys(r.secondary?.perDomain ?? {})).toEqual(["libreoffice_calc"]);
    expect(r.r1Evidence).toBe(false);
  });
});

describe("the committed draft refuses every pack", () => {
  it("PENDING pins refuse the pack before anything is computed", () => {
    const r = run(COMMITTED, makePack(COMMITTED));
    expect(r.result).toBe("refused");
    expect(r.codes).toContain(M_V2_PIN_PENDING);
    expect(r.reasons.join("\n")).toMatch(/gate, grader, shim/);
    expect(r.primary).toBeNull();
    expect(r.exitCode).toBe(GUARD_EXIT_REFUSED);
  });
});

describe("the shared guard (#716) runs first", () => {
  it("refuses a pack that records another pre-registration hash", () => {
    const r = run(READY, { ...makePack(READY), preregHash: COMMITTED.hash });
    expect(r).toMatchObject({ result: "refused", codes: [PREREG_HASH_MISMATCH], primary: null });
  });

  it("refuses a pack whose frozen commit does not hold this pre-registration", () => {
    expect(run(READY, makePack(READY), null).codes).toEqual([PREREG_HASH_MISMATCH]);
    expect(run(READY, makePack(READY), COMMITTED.hash).codes).toEqual([PREREG_HASH_MISMATCH]);
  });

  it("a non-empty pending list blocks 'shown' (LEAD_RULING_PENDING, exit 3)", () => {
    const pending = variant((p) => {
      ready(p);
      p.status = "draft";
      (p.ratification as P).status = "draft";
      p.leadRulingPending = [{ id: "open-question", question: "q", draft: "d" }];
    });
    const r = run(pending, makePack(pending));
    expect(r.result).toBe("not-shown");
    expect(r.codes).toContain(LEAD_RULING_PENDING);
    expect(r.guard.pending).toEqual(["open-question"]);
    expect(r.exitCode).toBe(GUARD_EXIT_LEAD_RULING_PENDING);
  });

  it("a pending item under ratification.pending blocks 'shown' too", () => {
    const pending = variant((p) => {
      ready(p);
      p.status = "draft";
      (p.ratification as P).status = "draft";
      (p.ratification as P).pending = ["late-item"];
    });
    const r = run(pending, makePack(pending));
    expect(r.result).toBe("not-shown");
    expect(r.guard.pending).toEqual(["late-item"]);
  });

  it("a pre-registration with no pending list at all fails closed as pending", () => {
    const missing = variant((p) => {
      ready(p);
      delete p.leadRulingPending;
      delete (p.ratification as P).pending;
    });
    const r = run(missing, makePack(missing));
    expect(r.result).not.toBe("shown");
    expect(r.guard.code).toBe(LEAD_RULING_PENDING);
  });

  it.each<[string, (pack: Pack) => void]>([
    ["simulated: true on a row", (k) => Object.assign(k.rows[80] as MV2Row, { simulated: true })],
    [
      'simulated: "true" on a row',
      (k) => Object.assign(k.rows[80] as MV2Row, { simulated: "true" }),
    ],
    ["simulated: null on a row", (k) => Object.assign(k.rows[80] as MV2Row, { simulated: null })],
    [
      "a scripted planner",
      (k) => Object.assign(k.rows[80] as MV2Row, { plannerModelId: "simulated:scripted" }),
    ],
    ["a MOCK label", (k) => Object.assign(k.rows[80] as MV2Row, { label: "MOCK" })],
    ["a smoke label", (k) => Object.assign(k.rows[3] as MV2Row, { label: "smoke run" })],
    ["a plumbing label", (k) => Object.assign(k.rows[3] as MV2Row, { label: "plumbing" })],
    ["a simulated pack", (k) => Object.assign(k, { simulated: true })],
  ])("never shown with %s (SIMULATED)", (_name, f) => {
    const r = run(READY, edited(READY, f));
    expect(r.result).toBe("simulated");
    expect(r.codes).toContain(SIMULATED);
  });

  it("simulated: false and an absent flag count as real", () => {
    const pack = edited(READY, (k) => Object.assign(k.rows[80] as MV2Row, { simulated: false }));
    expect(run(READY, pack).result).toBe("shown");
  });
});

describe("refusals", () => {
  it("refuses a row on an fc-v1 task id", () => {
    const pack = edited(READY, (k) =>
      Object.assign(k.rows[0] as MV2Row, { taskId: "fc-v1-calc-record-edit-001" }),
    );
    const r = run(READY, pack);
    expect(r.result).toBe("refused");
    expect(r.codes).toContain(M_V2_TASK_NOT_IN_SPLIT);
  });

  it("refuses a row on a Writer or Impress task id (Calc only, ruling B1 on #875)", () => {
    // A feasible Writer id and an Impress id from osworld-office-v1 at 0ad41bee.
    for (const taskId of [
      "0810415c-bde4-4443-9047-d5f70165a697",
      "0f84bef9-9790-432e-92b7-eece357603fb",
    ]) {
      const pack = edited(READY, (k) => Object.assign(k.rows[30] as MV2Row, { taskId }));
      const r = run(READY, pack);
      expect(r.result).toBe("refused");
      expect(r.codes).toContain(M_V2_TASK_NOT_IN_SPLIT);
    }
  });

  it("refuses an infeasible task id run as a unit (not in any slot) as not shown, never shown", () => {
    const pack = edited(READY, (k) =>
      Object.assign(k.rows[100] as MV2Row, { taskId: "2bd59342-0664-4ccb-ba87-79379096cc08" }),
    );
    expect(run(READY, pack).result).toBe("not-shown");
  });

  it.each<[string, (pack: Pack) => void]>([
    ["no rows", (k) => (k.rows = [])],
    ["another pack schema", (k) => Object.assign(k, { schema: "myco.skills.rep-pack/1" })],
    ["a row with another schema", (k) => Object.assign(k.rows[0] as MV2Row, { schema: "x" })],
    [
      "a test row that called the gate",
      (k) => Object.assign(k.rows[90] as MV2Row, { gate: { verdict: "verified", accepted: true } }),
    ],
    [
      "a row under another prereg hash",
      (k) => Object.assign(k.rows[5] as MV2Row, { preregHash: "e".repeat(64) }),
    ],
    ["a string score", (k) => Object.assign(k.rows[90] as MV2Row, { score: "1.0" })],
  ])("refuses a malformed pack: %s", (_name, f) => {
    const r = run(READY, edited(READY, f));
    expect(r.result).toBe("refused");
    expect(r.codes).toContain(M_V2_PACK_MALFORMED);
  });

  it("refuses when the pre-registration's own check fails (an analysis file changed)", () => {
    const io = {
      ...IO,
      fileSha256: (p: string) =>
        p === "src/skills/m-v2-power.ts" ? "0".repeat(64) : IO.fileSha256(p),
    };
    const r = analyzeMV2Pack(makePack(READY), { loaded: READY, committedHash: READY.hash, io });
    expect(r.result).toBe("refused");
    expect(r.codes).toEqual([M_V2_PREREG_INVALID]);
  });

  it("refuses a pack that is not an object", () => {
    expect(run(READY, null).result).toBe("refused");
    expect(run(READY, [1, 2]).result).toBe("refused");
  });
});

describe("verified is a done claim and a score of exactly 1.0", () => {
  const row = makePack(READY).rows[100] as MV2Row;
  it.each<[string, Partial<MV2Row>, boolean]>([
    ["done, 1.0", { claim: "done", score: 1 }, true],
    ["done, 0.99", { claim: "done", score: 0.99 }, false],
    ["done, 1.01", { claim: "done", score: 1.01 }, false],
    ["done, no score", { claim: "done", score: null }, false],
    ["not done, 1.0", { claim: "not-done", score: 1 }, false],
    ["done, 1.0, harness fault", { claim: "done", score: 1, harnessFault: "VM_LOST" }, false],
  ])("%s", (_n, over, want) => {
    expect(verifiedV2({ ...row, ...over })).toBe(want);
  });

  it("a learn row also needs the gate's verified and accepted verdict", () => {
    const learn = makePack(READY).rows[0] as MV2Row;
    expect(verifiedV2(learn)).toBe(true);
    expect(verifiedV2({ ...learn, gate: { verdict: "verified", accepted: false } })).toBe(false);
    expect(verifiedV2({ ...learn, gate: { verdict: "uncertain", accepted: true } })).toBe(false);
    expect(verifiedV2({ ...learn, gate: null })).toBe(false);
  });

  it("skills-on scores just under 1.0 are not verified, so the bar is not shown", () => {
    const pack = edited(READY, (k) => {
      for (const r of k.rows)
        if (r.arm === "skills-on" && r.score === 1) Object.assign(r, { score: 0.99 });
    });
    const r = run(READY, pack);
    expect(r.primary?.skillsOnVerified).toBe(0);
    expect(r.result).toBe("not-shown");
  });
});

describe("not shown", () => {
  it.each<[string, (pack: Pack) => void, RegExp]>([
    ["a missing test slot", (k) => k.rows.pop(), /coverage/],
    [
      "a repeated learn slot",
      (k) => k.rows.push({ ...(k.rows[0] as MV2Row), runId: "again" }),
      /learn slot/,
    ],
    [
      "a test row in the wrong slot",
      (k) => Object.assign(k.rows[100] as MV2Row, { scheduleIndex: 9999 }),
      /test slot/,
    ],
    [
      "a skills-on row on the empty store",
      (k) =>
        Object.assign(k.rows.find((r) => r.arm === "skills-on") as MV2Row, { storeHead: GENESIS }),
      /store head/,
    ],
    [
      "a cold row on the frozen store",
      (k) => Object.assign(k.rows.find((r) => r.arm === "cold") as MV2Row, { storeHead: HEAD }),
      /store head/,
    ],
    [
      "a stored skill from an unverified learn trial",
      (k) => Object.assign(k.rows[0] as MV2Row, { score: 0.5 }),
      /no verified learn source/,
    ],
    [
      "a stored skill with no source row",
      (k) => k.storedSkills.push({ skillId: "ghost", sourceRunId: "nope" }),
      /no verified learn source/,
    ],
    [
      "a refuted last gate decision",
      (k) => k.gateAudit.push({ ...(k.gateAudit[0] as P), verdict: "refuted" }),
      /gate audit log/,
    ],
    [
      "a gate decision for another task",
      (k) => Object.assign(k.gateAudit[0] as P, { taskId: "other" }),
      /gate audit log/,
    ],
    ["no gate audit entry", (k) => (k.gateAudit = []), /gate audit log/],
    [
      "the base surface is not the rule's",
      (k) => Object.assign(k, { baseSurface: "C1+I" }),
      /base surface/,
    ],
    [
      "I not decided",
      (k) =>
        Object.assign(k.baseSurfaceBasis as P, {
          I: { status: "not-run", verifiedRate: null, preregHash: null },
        }),
      /I_NOT_DECIDED/,
    ],
  ])("%s", (_name, f, want) => {
    const r = run(READY, edited(READY, f));
    expect(r.result).toBe("not-shown");
    expect(r.reasons.some((m) => want.test(m))).toBe(true);
  });

  it("fewer than 5 discordant units is underpowered", () => {
    const pack = edited(READY, (k) => {
      let left = 4;
      for (const r of k.rows)
        if (r.arm === "skills-on" && r.score === 1) {
          if (left > 0) left--;
          else Object.assign(r, { score: 0 });
        }
    });
    const r = run(READY, pack);
    expect(r.primary?.skillsOnOnly).toBe(4);
    expect(r.result).toBe("not-shown");
    expect(r.reasons.some((m) => /underpowered: 4 discordant/.test(m))).toBe(true);
  });

  /** Score the test units so that exactly `onOnly` units favour skills-on and `coldOnly` favour cold. */
  const discordantPack = (onOnly: number, coldOnly: number): Pack =>
    edited(READY, (k) => {
      const units = READY.split.test.map((u) => u.unitId);
      const onWins = new Set(units.slice(0, onOnly));
      const coldWins = new Set(units.slice(onOnly, onOnly + coldOnly));
      for (const r of k.rows) {
        if (r.phase !== "test") continue;
        const u = r.unitId as string;
        const win = r.arm === "skills-on" ? onWins.has(u) : coldWins.has(u);
        Object.assign(r, { score: win ? 1 : 0 });
      }
    });

  it.each<[number, number, number]>([
    [3, 2, 0.5],
    [6, 3, 0.254],
    [6, 2, 0.145],
  ])(
    "%i skills-on-only against %i cold-only: at least 5 discordant, right direction, p %f > 0.05 is not shown",
    (onOnly, coldOnly, p) => {
      const r = run(READY, discordantPack(onOnly, coldOnly));
      expect(r.primary?.skillsOnOnly).toBe(onOnly);
      expect(r.primary?.coldOnly).toBe(coldOnly);
      expect(r.primary?.p).toBeCloseTo(p, 3);
      expect(r.result).toBe("not-shown");
      // The significance check is the only thing that blocks it.
      expect(r.reasons).toEqual([`p ${r.primary?.p} > 0.05`]);
    },
  );

  it("6 skills-on-only against 0 cold-only (p 0.016) passes the significance check", () => {
    const r = run(READY, discordantPack(6, 0));
    expect(r.primary?.p).toBeCloseTo(1 / 64, 6);
    expect(r.reasons).toEqual([]);
    expect(r.result).toBe("shown");
  });

  it("a second row for one test slot (a retry) is not shown, even when the retry wins", () => {
    const pack = edited(READY, (k) => {
      const cold = k.rows.find((r) => r.arm === "cold" && r.score === 0) as MV2Row;
      k.rows.push({ ...cold, runId: "retry", score: 1 });
    });
    const r = run(READY, pack);
    expect(r.result).toBe("not-shown");
    expect(r.reasons.some((m) => /^test slot .* unscheduled or repeated$/.test(m))).toBe(true);
  });

  it("a stored skill whose last gate decision is verified but not accepted breaches the guardrail", () => {
    const pack = edited(READY, (k) =>
      k.gateAudit.push({ ...(k.gateAudit[0] as P), verdict: "verified", accepted: false }),
    );
    const r = run(READY, pack);
    expect(r.result).toBe("not-shown");
    expect(r.reasons).toEqual([
      "guardrail: skill skill-0 is not verified and accepted in the gate audit log",
    ]);
  });

  it("stored skills under a GENESIS store head are not shown", () => {
    const pack = edited(READY, (k) => {
      k.storeHead = GENESIS;
      for (const r of k.rows) if (r.arm === "skills-on") Object.assign(r, { storeHead: GENESIS });
    });
    const r = run(READY, pack);
    expect(r.result).toBe("not-shown");
    expect(r.reasons).toEqual(["stored skills with a GENESIS store head"]);
  });

  it("cold better than skills-on is not in the pre-registered direction", () => {
    const pack = edited(READY, (k) => {
      for (const r of k.rows)
        if (r.phase === "test") Object.assign(r, { score: r.arm === "cold" ? 1 : 0 });
    });
    const r = run(READY, pack);
    expect(r.result).toBe("not-shown");
    expect(r.reasons).toContain("not in the pre-registered direction");
  });

  it("a draft with no pending ruling and no PENDING pin is still not shown (M_V2_NOT_FROZEN)", () => {
    const draft = variant((p) => {
      ready(p);
      p.status = "draft";
      (p.ratification as P).status = "draft";
    });
    const r = run(draft, makePack(draft));
    expect(r.result).toBe("not-shown");
    expect(r.codes).toEqual([M_V2_NOT_FROZEN]);
  });
});

describe("analyzeMV2PackFile (the CLI's entry point)", () => {
  const dir = mkdtempSync(join(tmpdir(), "m-v2-pack-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses a pack whose recorded commit does not hold m-v2 (no commit does yet)", () => {
    const path = join(dir, "pack.json");
    writeFileSync(path, JSON.stringify(makePack(COMMITTED)));
    const r = analyzeMV2PackFile(ROOT, path);
    expect(r.result).toBe("refused");
    expect(r.codes).toEqual([PREREG_HASH_MISMATCH]);
  });

  it("refuses an unreadable pack", () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, "{not json");
    expect(analyzeMV2PackFile(ROOT, path).result).toBe("refused");
  });
});

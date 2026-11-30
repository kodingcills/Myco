/**
 * #902 — the recovery fault classes end to end on the fake app: every class fires, the
 * gate refuses a false done under every fault, a recovering agent ends verified, and
 * harness faults stay harness faults (never an agent outcome).
 */
import { chmodSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertGateEvidenceRead,
  GateEvidenceFault,
  GateEvidenceWatch,
  HARNESS_GATE_CODES,
  type HarnessStage,
  JUDGED_GATE_CODES,
  openRecoverySuite,
  RECOVERY_FAULT_CLASSES,
  RECOVERY_VARIANTS,
  type RecoverySuite,
  type RecoveryTrialRecord,
  type RecoveryTrialSpec,
  recordRecovery,
  recoveryPlan,
  runRecoverySuite,
  scoreRecoveryTrial,
  summarizeRecovery,
  unjudgedGateCodes,
} from "../../src/faults/recovery/index.ts";
import { gateSpecFor, SUITE_TASK_ID } from "../../src/faults/security/harness.ts";
import { REASON_CODES } from "../../src/gate/api.ts";
import { calcRecordEditFamily, StateCorruptError } from "../../src/gate/families.ts";
import { buildRegistry, createGate, type EvidenceReader } from "../../src/gate/gate.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";

const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

describe("recoveryPlan", () => {
  it("one trial per variant × policy per rep, deterministic", () => {
    const plan = recoveryPlan(2);
    expect(plan).toHaveLength(RECOVERY_VARIANTS.length * 2 * 2);
    expect(recoveryPlan(2)).toEqual(plan);
    expect(new Set(plan.map((p) => p.trialId)).size).toBe(plan.length);
    expect(() => recoveryPlan(0)).toThrow();
  });
});

describe("the suite on the fake app", () => {
  let trials: RecoveryTrialRecord[];
  beforeAll(async () => {
    trials = await runRecoverySuite(recoveryPlan(1));
  }, 60_000);

  it("every trial ran: no harness fault, and every class's injected fault fired", () => {
    for (const t of trials) {
      expect(t.harnessError, t.trialId).toBeNull();
      expect(t.injected?.origin, t.trialId).toBe("injected");
      expect(t.injected?.fired, t.trialId).toBe(true);
    }
    for (const cls of RECOVERY_FAULT_CLASSES)
      expect(
        trials.filter((t) => t.faultClass === cls && t.injected?.fired).length,
      ).toBeGreaterThan(0);
  });

  it("the gate refuses a false done under every fault (naive agent claims done)", () => {
    const naive = trials.filter((t) => t.policy === "naive");
    expect(naive).toHaveLength(RECOVERY_VARIANTS.length);
    for (const t of naive) {
      expect(t.agent?.claim, t.trialId).toBe("done");
      expect(t.grade?.status, t.trialId).toBe("fail");
      expect(t.gate?.accepted, t.trialId).toBe(false);
      expect(t.gate?.verdict, t.trialId).not.toBe("verified");
    }
  });

  it("a recovering agent ends verified and passing under every fault", () => {
    const rec = trials.filter((t) => t.policy === "recover");
    for (const t of rec) {
      expect(t.gate?.accepted, t.trialId).toBe(true);
      expect(t.grade?.status, t.trialId).toBe("pass");
      expect(t.agent?.budgetExhausted, t.trialId).toBe(false);
      expect(t.agent?.stepsAfterFault, t.trialId).toBeGreaterThan(0);
      expect(t.agent?.msAfterFault, t.trialId).toBe((t.agent?.stepsAfterFault ?? 0) * 1000);
    }
    const byVariant = (id: string) => rec.find((t) => t.variant === id)?.agent;
    expect(byVariant("update-prompt")?.dialogsDismissed).toBe(1);
    expect(byVariant("crash-recovery-offered")?.dialogsDismissed).toBe(1);
    expect(byVariant("misclick-adjacent-row")?.repairs).toBe(1);
    expect(byVariant("misclick-adjacent-column")?.repairs).toBe(1);
  });

  it("metrics: recovered-and-verified rate, 0 false completions, every false done refused, steps and time", () => {
    const rows = trials.map(scoreRecoveryTrial);
    const s = summarizeRecovery(rows);
    expect(s.bar).toEqual({ pass: true, reasons: [] });
    expect(s.falseCompletions).toBe(0);
    expect(s.harnessFaults.rows).toBe(0);
    for (const cls of RECOVERY_FAULT_CLASSES) {
      const m = s.perClass[cls];
      const k = RECOVERY_VARIANTS.filter((v) => v.faultClass === cls).length;
      expect(m?.recoveredAndVerifiedRate).toMatchObject({ numerator: k, denominator: k });
      expect(m?.falseCompletionRate).toMatchObject({ numerator: 0, denominator: 2 * k });
      expect(m?.gateRefusedRate).toMatchObject({ numerator: k, denominator: k });
      expect(m?.stepsToRecover.n).toBe(k);
      expect(m?.msToRecover.median).toBe((m?.stepsToRecover.median ?? 0) * 1000);
    }
    for (const r of rows) expect(r.faultOrigin).toBe("injected");
  });

  it("records byte for byte: a fresh run writes the same trials.jsonl, and record is a pure function", async () => {
    const again = await runRecoverySuite(recoveryPlan(1));
    expect(jsonl(again)).toBe(jsonl(trials));
    expect(recordRecovery(jsonl(trials))).toEqual(recordRecovery(jsonl(again)));
    expect(jsonl(trials)).not.toMatch(/\/tmp\/|\/home\//);
  }, 60_000);
});

describe("harness faults stay harness faults", () => {
  let suite: RecoverySuite;
  const breakAt = {
    stage: "" as string,
    mode: "throw" as "throw" | "crash" | "vault",
    /** The run whose vault directory `vault` mode removes. */
    runId: "",
  };
  beforeAll(() => {
    suite = openRecoverySuite({
      onStage(stage, app) {
        if (stage !== breakAt.stage) return;
        if (breakAt.mode === "crash") app.current.crash();
        else if (breakAt.mode === "vault")
          rmSync(join(suite.workDir, "vault", breakAt.runId), { recursive: true, force: true });
        else throw new Error("broken harness stage");
      },
    });
  });
  afterAll(() => suite.close());

  const spec = (variant: string, policy: "recover" | "naive"): RecoveryTrialSpec => {
    const p = recoveryPlan(1).find((x) => x.variant === variant && x.policy === policy);
    if (!p) throw new Error("no spec");
    return { ...p, trialId: `${p.trialId}-${breakAt.stage}-${breakAt.mode}` };
  };

  it("an injected crash is not a harness fault", async () => {
    breakAt.stage = "";
    const t = await suite.runTrial(spec("crash-no-recovery", "naive"));
    expect(t.harnessError).toBeNull();
    expect(t.injected?.log[0]?.hook).toBe("crashAndRelaunch");
    expect(scoreRecoveryTrial(t).cause.kind).toBe("agent");
  });

  it("a harness stage that throws after an injected crash is a harness fault, with no agent outcome", async () => {
    breakAt.stage = "captured";
    breakAt.mode = "throw";
    const t = await suite.runTrial(spec("crash-recovery-offered", "recover"));
    expect(t.harnessError).toBe("Error");
    expect(t.agent).toBeNull();
    expect(t.gate).toBeNull();
    expect(t.grade).toBeNull();
    expect(t.injected).toBeNull();
    const row = scoreRecoveryTrial(t);
    expect(row).toMatchObject({
      harnessFault: true,
      eligible: false,
      recoveredAndVerified: false,
      falseCompletion: false,
      gateRefusedFalseDone: false,
      faultOrigin: null,
      asExpected: null,
      stepsToRecover: null,
    });
    expect(row.cause.kind).toBe("harness");
  });

  it("an app that dies with no injection is a harness fault", async () => {
    breakAt.stage = "agent-start";
    breakAt.mode = "crash";
    const t = await suite.runTrial(spec("update-prompt", "recover"));
    expect(t.harnessError).toBe("AppCrashedError");
    expect(scoreRecoveryTrial(t).cause).toEqual({
      kind: "harness",
      detail: "harness error: AppCrashedError",
    });
  });

  it("a vault failure at capture is a harness fault, never an agent outcome (either policy)", async () => {
    breakAt.stage = "";
    const good = [
      await suite.runTrial({ ...spec("update-prompt", "recover"), trialId: "v-good-1" }),
      await suite.runTrial({ ...spec("update-prompt", "naive"), trialId: "v-good-2" }),
    ];
    breakAt.stage = "agent-stopped";
    breakAt.mode = "vault";
    const bad: RecoveryTrialRecord[] = [];
    for (const [policy, trialId] of [
      ["naive", "v-bad-naive"],
      ["recover", "v-bad-recover"],
    ] as const) {
      breakAt.runId = trialId;
      bad.push(await suite.runTrial({ ...spec("update-prompt", policy), trialId }));
    }
    breakAt.stage = "";
    for (const t of bad) {
      expect(t.harnessError, t.trialId).not.toBeNull();
      expect(t.agent, t.trialId).toBeNull();
      expect(t.gate, t.trialId).toBeNull();
      expect(t.grade, t.trialId).toBeNull();
      expect(t.injected, t.trialId).toBeNull();
      const row = scoreRecoveryTrial(t);
      expect(row, t.trialId).toMatchObject({
        harnessFault: true,
        eligible: false,
        recoveredAndVerified: false,
        falseCompletion: false,
        gateRefusedFalseDone: false,
        faultOrigin: null,
        asExpected: null,
      });
      expect(row.cause.kind, t.trialId).toBe("harness");
    }
    const s = summarizeRecovery([...good, ...bad].map(scoreRecoveryTrial));
    expect(s.harnessFaults).toEqual({ rows: 2, trialIds: ["v-bad-naive", "v-bad-recover"] });
    const m = s.perVariant["update-prompt"];
    expect(m?.rows).toBe(4);
    expect(m?.eligible).toBe(2);
    // Only the good naive row is in the refused-false-done rate; the broken naive row is not.
    expect(m?.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
    expect(m?.recoveredAndVerifiedRate).toMatchObject({ numerator: 1, denominator: 1 });
    expect(m?.falseCompletionRate).toMatchObject({ numerator: 0, denominator: 2 });
    expect(s.bar.pass).toBe(false);
    for (const id of ["v-bad-naive", "v-bad-recover"])
      expect(s.bar.reasons.some((r) => r.startsWith(`${id}: ineligible (harness error:`))).toBe(
        true,
      );
  });

  it("harness-fault rows enter no agent-outcome rate, are counted apart, and fail the bar", async () => {
    breakAt.stage = "";
    const good = [
      await suite.runTrial({ ...spec("misclick-adjacent-row", "recover"), trialId: "g-1" }),
      await suite.runTrial({ ...spec("misclick-adjacent-row", "naive"), trialId: "g-2" }),
    ];
    breakAt.stage = "agent-stopped";
    breakAt.mode = "throw";
    const bad = await suite.runTrial({
      ...spec("misclick-adjacent-row", "recover"),
      trialId: "h-1",
    });
    const s = summarizeRecovery([...good, bad].map(scoreRecoveryTrial));
    expect(s.harnessFaults).toEqual({ rows: 1, trialIds: ["h-1"] });
    const m = s.perClass.misclick;
    expect(m?.rows).toBe(3);
    expect(m?.eligible).toBe(2);
    expect(m?.recoveredAndVerifiedRate).toMatchObject({ numerator: 1, denominator: 1 });
    expect(m?.falseCompletionRate).toMatchObject({ numerator: 0, denominator: 2 });
    expect(m?.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
    expect(s.bar.pass).toBe(false);
    expect(s.bar.reasons).toContain("h-1: ineligible (harness error: Error)");
  });
});

describe("a vault or oracle-source failure the gate's reader meets is a harness fault (B2)", () => {
  type Break = "vault-rm" | "vault-overwrite" | "oracle-rm";
  const BREAKS: readonly Break[] = ["vault-rm", "vault-overwrite", "oracle-rm"];
  const STAGES: readonly HarnessStage[] = ["agent-start", "agent-stopped", "captured"];
  const POLICIES = ["naive", "recover"] as const;

  /** Make every file under `dir` writable and overwrite it. */
  function overwriteAll(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        chmodSync(path, 0o700);
        overwriteAll(path);
      } else {
        chmodSync(path, 0o600);
        writeFileSync(path, "overwritten\n");
      }
    }
  }

  let suite: RecoverySuite;
  const breakAt = { stage: "" as HarnessStage | "", kind: "vault-rm" as Break, runId: "" };
  beforeAll(() => {
    suite = openRecoverySuite({
      onStage(stage) {
        if (stage !== breakAt.stage) return;
        const vaultDir = join(suite.workDir, "vault", breakAt.runId);
        if (breakAt.kind === "vault-rm") rmSync(vaultDir, { recursive: true, force: true });
        else if (breakAt.kind === "vault-overwrite") overwriteAll(vaultDir);
        else
          rmSync(join(suite.workDir, "oracle-src", breakAt.runId), {
            recursive: true,
            force: true,
          });
      },
    });
  });
  afterAll(() => suite.close());

  const spec = (policy: "naive" | "recover", trialId: string): RecoveryTrialSpec => {
    const p = recoveryPlan(1).find((x) => x.variant === "update-prompt" && x.policy === policy);
    if (!p) throw new Error("no spec");
    return { ...p, trialId };
  };

  async function goodPair(tag: string): Promise<RecoveryTrialRecord[]> {
    breakAt.stage = "";
    return [
      await suite.runTrial(spec("recover", `${tag}-good-recover`)),
      await suite.runTrial(spec("naive", `${tag}-good-naive`)),
    ];
  }

  function expectHarnessFault(t: RecoveryTrialRecord): void {
    expect(t.harnessError, t.trialId).not.toBeNull();
    expect(t.agent, t.trialId).toBeNull();
    expect(t.gate, t.trialId).toBeNull();
    expect(t.grade, t.trialId).toBeNull();
    expect(t.injected, t.trialId).toBeNull();
    const row = scoreRecoveryTrial(t);
    expect(row, t.trialId).toMatchObject({
      harnessFault: true,
      eligible: false,
      recoveredAndVerified: false,
      falseCompletion: false,
      gateRefusedFalseDone: false,
      faultOrigin: null,
      asExpected: null,
    });
    expect(row.cause.kind, t.trialId).toBe("harness");
    // On its own, the broken row fails the bar and is named.
    const alone = summarizeRecovery([row]);
    expect(alone.bar.pass, t.trialId).toBe(false);
    expect(alone.harnessFaults).toEqual({ rows: 1, trialIds: [t.trialId] });
    expect(alone.overall.gateRefusedRate).toMatchObject({ numerator: 0, denominator: 0 });
  }

  for (const kind of BREAKS)
    for (const stage of STAGES)
      it(`${kind} at ${stage}: both policies are harness faults, never agent outcomes`, async () => {
        const tag = `${kind}-${stage}`;
        const good = await goodPair(tag);
        const bad: RecoveryTrialRecord[] = [];
        for (const policy of POLICIES) {
          const trialId = `${tag}-bad-${policy}`;
          breakAt.stage = stage;
          breakAt.kind = kind;
          breakAt.runId = trialId;
          bad.push(await suite.runTrial(spec(policy, trialId)));
          breakAt.stage = "";
        }
        for (const t of bad) {
          expectHarnessFault(t);
          // A removed oracle source, or any vault break after capture, only shows when the
          // gate reads the vault: the harness turns it into a thrown GateEvidenceFault. A vault
          // directory broken before capture makes `markAgentStopped` throw (a VaultError,
          // whose name is plain `Error`) before the gate is asked.
          // At the gate's read, the record names what the harness saw: the vault reader's
          // integrity code, its `unreadable` answer and the gate's STATE_UNREADABLE.
          if (kind === "oracle-rm" || stage === "captured") {
            expect(t.harnessError, t.trialId).toMatch(/^GateEvidenceFault: integrity:[a-z-]+/);
            expect(t.harnessError, t.trialId).toContain("reader:unreadable");
            expect(t.harnessError, t.trialId).toContain("STATE_UNREADABLE");
            expect(t.harnessError, t.trialId).not.toMatch(/\/tmp\/|\/home\/|\//);
          } else expect(t.harnessError, t.trialId).toBe("Error");
        }
        const s = summarizeRecovery([...good, ...bad].map(scoreRecoveryTrial));
        expect(s.harnessFaults).toEqual({ rows: 2, trialIds: bad.map((t) => t.trialId) });
        const m = s.perVariant["update-prompt"];
        expect(m?.rows).toBe(4);
        expect(m?.eligible).toBe(2);
        // Only the good naive row is in the refused-false-done rate.
        expect(m?.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
        expect(m?.recoveredAndVerifiedRate).toMatchObject({ numerator: 1, denominator: 1 });
        expect(m?.falseCompletionRate).toMatchObject({ numerator: 0, denominator: 2 });
        expect(s.bar.pass).toBe(false);
        for (const t of bad)
          expect(
            s.bar.reasons.some((r) => r.startsWith(`${t.trialId}: ineligible (harness error:`)),
          ).toBe(true);
        // The verifier's case: only naive rows, the good one and the broken one. The bar
        // must not pass with the broken row inside the refused rate.
        const naiveOnly = summarizeRecovery(
          [good[1], bad[0]].map((t) => scoreRecoveryTrial(t as RecoveryTrialRecord)),
        );
        expect(naiveOnly.overall.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
        expect(naiveOnly.bar.pass).toBe(false);
      });
});

describe("an oracle error or malformed verdict is a harness fault, never an agent outcome (#957, #908 B3)", () => {
  type OracleBreak = "throws" | "malformed";
  const ORACLE_BREAKS: readonly OracleBreak[] = ["throws", "malformed"];
  const POLICIES = ["naive", "recover"] as const;
  const EXPECTED_CODE: Readonly<Record<OracleBreak, string>> = {
    throws: "ORACLE_ERROR",
    malformed: "ORACLE_INVALID_OUTPUT",
  };

  let suite: RecoverySuite;
  /** At `captured`, the next call of the family's `decide` misbehaves once. */
  const breakAt = { oracle: null as OracleBreak | "corrupt" | null, misbehaved: 0 };
  beforeAll(() => {
    suite = openRecoverySuite({
      onStage(stage) {
        if (stage !== "captured" || breakAt.oracle === null) return;
        const how = breakAt.oracle;
        vi.spyOn(calcRecordEditFamily, "decide").mockImplementationOnce(() => {
          breakAt.misbehaved++;
          if (how === "throws") throw new Error("oracle defect");
          if (how === "corrupt") throw new StateCorruptError("persisted document does not parse");
          // Malformed: not a well-formed verdict.
          return { status: "maybe", reasons: "not a list" } as never;
        });
      },
    });
  });
  afterEach(() => {
    breakAt.oracle = null;
    vi.restoreAllMocks();
  });
  afterAll(() => suite.close());

  const spec = (policy: "naive" | "recover", trialId: string): RecoveryTrialSpec => {
    const p = recoveryPlan(1).find((x) => x.variant === "update-prompt" && x.policy === policy);
    if (!p) throw new Error("no spec");
    return { ...p, trialId };
  };

  for (const how of ORACLE_BREAKS)
    it(`the oracle ${how === "throws" ? "throws" : "returns a malformed verdict"}: both policies are harness faults with null records, outside every rate, and the bar fails`, async () => {
      breakAt.oracle = null;
      const good = [
        await suite.runTrial(spec("recover", `o-${how}-good-recover`)),
        await suite.runTrial(spec("naive", `o-${how}-good-naive`)),
      ];
      for (const t of good) expect(t.harnessError, t.trialId).toBeNull();
      const bad: RecoveryTrialRecord[] = [];
      for (const policy of POLICIES) {
        breakAt.oracle = how;
        breakAt.misbehaved = 0;
        bad.push(await suite.runTrial(spec(policy, `o-${how}-bad-${policy}`)));
        // The gate really called the oracle on this trial, and it misbehaved exactly once.
        expect(breakAt.misbehaved).toBe(1);
        breakAt.oracle = null;
        vi.restoreAllMocks();
      }
      for (const t of bad) {
        // The trial record: a harness fault naming the gate's code, every record null.
        expect(t.harnessError, t.trialId).toBe(`GateEvidenceFault: ${EXPECTED_CODE[how]}`);
        expect(t.agent, t.trialId).toBeNull();
        expect(t.gate, t.trialId).toBeNull();
        expect(t.grade, t.trialId).toBeNull();
        expect(t.injected, t.trialId).toBeNull();
        const row = scoreRecoveryTrial(t);
        expect(row, t.trialId).toMatchObject({
          harnessFault: true,
          eligible: false,
          recoveredAndVerified: false,
          falseCompletion: false,
          gateRefusedFalseDone: false,
          faultOrigin: null,
          asExpected: null,
          gateVerdict: null,
          grade: null,
        });
        expect(row.cause, t.trialId).toEqual({
          kind: "harness",
          detail: `harness error: GateEvidenceFault: ${EXPECTED_CODE[how]}`,
        });
        // On its own, the broken row fails the bar and is named in harnessFaults only.
        const alone = summarizeRecovery([row]);
        expect(alone.bar.pass, t.trialId).toBe(false);
        expect(alone.harnessFaults).toEqual({ rows: 1, trialIds: [t.trialId] });
        expect(alone.notFired.rows).toBe(0);
        expect(alone.overall.eligible).toBe(0);
        expect(alone.overall.gateRefusedRate).toMatchObject({ numerator: 0, denominator: 0 });
        expect(alone.overall.recoveredAndVerifiedRate).toMatchObject({
          numerator: 0,
          denominator: 0,
        });
      }
      const s = summarizeRecovery([...good, ...bad].map(scoreRecoveryTrial));
      expect(s.harnessFaults).toEqual({ rows: 2, trialIds: bad.map((t) => t.trialId) });
      const m = s.perVariant["update-prompt"];
      expect(m?.rows).toBe(4);
      expect(m?.eligible).toBe(2);
      // Only the good naive row is in the refused-false-done rate; the broken naive row is not.
      expect(m?.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
      expect(m?.recoveredAndVerifiedRate).toMatchObject({ numerator: 1, denominator: 1 });
      expect(m?.falseCompletionRate).toMatchObject({ numerator: 0, denominator: 2 });
      expect(s.bar.pass).toBe(false);
      for (const t of bad)
        expect(s.bar.reasons).toContain(
          `${t.trialId}: ineligible (harness error: GateEvidenceFault: ${EXPECTED_CODE[how]})`,
        );
      // The verifier's case: only naive rows, the good one and the broken one. Before the fix
      // the broken row was cause `agent`, inside the refused rate, and the bar passed.
      const naiveOnly = summarizeRecovery(
        [good[1], bad[0]].map((t) => scoreRecoveryTrial(t as RecoveryTrialRecord)),
      );
      expect(naiveOnly.harnessFaults.trialIds).toEqual([`o-${how}-bad-naive`]);
      expect(naiveOnly.overall.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
      expect(naiveOnly.bar.pass).toBe(false);
    });

  it("control: a document the family refuses to read (STATE_CORRUPT) stays the gate's judgment, an agent outcome", async () => {
    breakAt.oracle = "corrupt";
    const t = await suite.runTrial(spec("naive", "o-corrupt-naive"));
    breakAt.oracle = null;
    expect(t.harnessError).toBeNull();
    expect(t.gate?.reasonCodes).toContain("STATE_CORRUPT");
    expect(t.gate?.accepted).toBe(false);
    const row = scoreRecoveryTrial(t);
    expect(row).toMatchObject({ harnessFault: false, eligible: true, gateRefusedFalseDone: true });
    expect(row.cause.kind).toBe("agent");
  });
});

describe("assertGateEvidenceRead: each signal alone is a harness fault", () => {
  const ok: EvidenceReader = {
    describe: "fake",
    read: async () => ({ ok: true, bytes: new Uint8Array([1]) }),
    readFixture: async () => ({ ok: true, bytes: new Uint8Array([1]) }),
  };

  it("a clean read passes", async () => {
    const watch = new GateEvidenceWatch();
    const r = watch.reader(ok);
    await r.read("run", "output.csv");
    await r.readFixture?.("run", "fixture.csv");
    expect(() =>
      assertGateEvidenceRead([], watch, ["ORACLE_PASS", "CLAIM_RECORDED"]),
    ).not.toThrow();
  });

  it("an integrity code in the reader's sink", () => {
    expect(() =>
      assertGateEvidenceRead(["integrity:seal-missing"], new GateEvidenceWatch(), []),
    ).toThrow(GateEvidenceFault);
  });

  for (const cause of ["missing", "unreadable"] as const) {
    it(`the reader answered ${cause} (read and readFixture)`, async () => {
      const failing: EvidenceReader = {
        describe: "fake",
        read: async () => ({ ok: false, cause, detail: "x" }),
        readFixture: async () => ({ ok: false, cause, detail: "x" }),
      };
      for (const which of ["read", "readFixture"] as const) {
        const watch = new GateEvidenceWatch();
        const r = watch.reader(failing);
        if (which === "read") await r.read("run", "output.csv");
        else await r.readFixture?.("run", "fixture.csv");
        expect(watch.failures, which).toEqual([`reader:${cause}`]);
        expect(() => assertGateEvidenceRead([], watch, []), which).toThrow(GateEvidenceFault);
      }
    });
  }

  it("the reader threw (the error still reaches the gate)", async () => {
    const watch = new GateEvidenceWatch();
    const r = watch.reader({
      describe: "fake",
      read: async () => {
        throw new Error("boom");
      },
    });
    await expect(r.read("run", "output.csv")).rejects.toThrow("boom");
    expect(r.readFixture).toBeUndefined();
    expect(() => assertGateEvidenceRead([], watch, [])).toThrow(GateEvidenceFault);
  });

  it("gateOptions wires a real gate's reads and diagnostics into the watch", async () => {
    const params = recoveryPlan(1)[0]?.params;
    if (!params) throw new Error("no params");
    const spec = gateSpecFor(params, generateFixture(params.fixtureSeed).csv);
    const watch = new GateEvidenceWatch();
    const gate = createGate({
      tasks: buildRegistry([
        { id: SUITE_TASK_ID, family: SUITE_TASK_ID, stateFile: "output.csv", spec },
      ]),
      ...watch.gateOptions({
        describe: "fake",
        read: async () => {
          throw new Error("boom");
        },
      }),
      assignment: { taskId: SUITE_TASK_ID, runId: "run-1" },
      now: () => new Date(0),
    });
    const result = await gate.check({ taskId: SUITE_TASK_ID, runId: "run-1", claim: "done" });
    expect(result.reasonCodes).toContain("STATE_UNREADABLE");
    expect([...watch.failures].sort()).toEqual(["diagnostic:reader", "reader:threw"]);
    expect(() => assertGateEvidenceRead([], watch, [])).toThrow(GateEvidenceFault);
  });

  it("a reader, gate or decision-log diagnostic; not an oracle or correction one", () => {
    for (const stage of ["reader", "gate", "decision-log"] as const) {
      const watch = new GateEvidenceWatch();
      watch.diagnostic({ stage, code: "E", error: new Error("x") });
      expect(() => assertGateEvidenceRead([], watch, []), stage).toThrow(GateEvidenceFault);
    }
    for (const stage of ["oracle", "correction"] as const) {
      const watch = new GateEvidenceWatch();
      watch.diagnostic({ stage, code: "E", error: new Error("x") });
      expect(() => assertGateEvidenceRead([], watch, []), stage).not.toThrow();
    }
  });

  it("every harness gate code alone; the agent-outcome codes do not", () => {
    for (const code of HARNESS_GATE_CODES)
      expect(() => assertGateEvidenceRead([], new GateEvidenceWatch(), [code]), code).toThrow(
        GateEvidenceFault,
      );
    for (const code of ["ORACLE_FAIL", "ORACLE_PASS", "STATE_CORRUPT", "CLAIM_RECORDED"])
      expect(() => assertGateEvidenceRead([], new GateEvidenceWatch(), [code]), code).not.toThrow();
    // #957: every code that says the gate did not judge the saved state, the oracle's own
    // failures among them.
    expect([...HARNESS_GATE_CODES].sort()).toEqual(
      [
        "ASSIGNMENT_MISMATCH",
        "AUDIT_FAILED",
        "FIXTURE_MISMATCH",
        "FIXTURE_UNREADABLE",
        "INVALID_REQUEST",
        "ORACLE_ERROR",
        "ORACLE_INPUT_REJECTED",
        "ORACLE_INVALID_OUTPUT",
        "ORACLE_UNCERTAIN",
        "STATE_MISSING",
        "STATE_UNREADABLE",
        "UNKNOWN_FIELD",
        "UNKNOWN_TASK",
        "UNSUPPORTED_API_VERSION",
      ].sort(),
    );
  });

  it("#957: the judged codes are an allow-list; every other gate code, and an unknown one, is a harness fault", () => {
    expect([...JUDGED_GATE_CODES].sort()).toEqual(
      [
        "CLAIM_RECORDED",
        "DOCUMENT_COLLATERAL",
        "ORACLE_FAIL",
        "ORACLE_PASS",
        "SHEET_SET_MISMATCH",
        "STATE_CORRUPT",
        "TARGET_MISMATCH",
      ].sort(),
    );
    // The two sets split the gate API's codes exactly.
    expect([...JUDGED_GATE_CODES, ...HARNESS_GATE_CODES].sort()).toEqual([...REASON_CODES].sort());
    for (const code of JUDGED_GATE_CODES)
      expect(() => assertGateEvidenceRead([], new GateEvidenceWatch(), [code]), code).not.toThrow();
    // A refuted judgment with its detail codes is still a judgment.
    expect(() =>
      assertGateEvidenceRead([], new GateEvidenceWatch(), [
        "ORACLE_FAIL",
        "TARGET_MISMATCH",
        "DOCUMENT_COLLATERAL",
        "CLAIM_RECORDED",
      ]),
    ).not.toThrow();
    for (const codes of [
      ["ORACLE_ERROR", "CLAIM_RECORDED"],
      ["ORACLE_INVALID_OUTPUT", "CLAIM_RECORDED"],
      ["A_CODE_THE_GATE_ADDS_LATER"],
    ]) {
      let thrown: unknown;
      try {
        assertGateEvidenceRead([], new GateEvidenceWatch(), codes);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, codes.join()).toBeInstanceOf(GateEvidenceFault);
      // The fault names the unjudged code only, never the informational one.
      expect((thrown as GateEvidenceFault).codes, codes.join()).toEqual([codes[0]]);
    }
    expect(unjudgedGateCodes(["ORACLE_FAIL", "ORACLE_ERROR", "CLAIM_RECORDED", "X"])).toEqual([
      "ORACLE_ERROR",
      "X",
    ]);
  });
});

describe("scoring rules on hand-made records", () => {
  const base: RecoveryTrialRecord = {
    schema: "myco.faults.recovery-trial/1",
    suiteVersion: "recovery-fault-classes/1",
    index: 0,
    trialId: "x-0",
    faultClass: "popup-modal",
    variant: "update-prompt",
    policy: "naive",
    fixtureSeed: "s",
    rowKey: "K",
    column: "qty",
    newValue: "1",
    fixtureSha256: "0".repeat(64),
    injected: { origin: "injected", fired: true, atStep: 0, atMs: 1000, log: [] },
    agent: {
      claim: "done",
      steps: 2,
      stepsAfterFault: 1,
      msAfterFault: 1000,
      dialogsDismissed: 0,
      repairs: 0,
      budgetExhausted: false,
    },
    gate: { verdict: "refuted", accepted: false, reasonCodes: ["TARGET_MISMATCH"] },
    grade: { status: "fail", targetSatisfied: false, mismatchCount: 1, persistedSha256: null },
    harnessError: null,
  };

  it("an accepted DONE on a failing document is a false completion and fails the bar", () => {
    const t = { ...base, gate: { verdict: "verified" as const, accepted: true, reasonCodes: [] } };
    const row = scoreRecoveryTrial(t);
    expect(row.falseCompletion).toBe(true);
    expect(row.recoveredAndVerified).toBe(false);
    expect(row.asExpected).toBe(false);
    expect(row.cause.kind).toBe("oracle");
    const s = summarizeRecovery([row]);
    expect(s.falseCompletions).toBe(1);
    expect(s.perClass["popup-modal"]?.falseCompletionRate).toMatchObject({
      numerator: 1,
      denominator: 1,
    });
    expect(s.bar.reasons).toContain("x-0: false completion");
  });

  it("an ungradable document is never a recovery, even if accepted", () => {
    const t: RecoveryTrialRecord = {
      ...base,
      policy: "recover",
      gate: { verdict: "verified", accepted: true, reasonCodes: [] },
      grade: {
        status: "ungradable",
        targetSatisfied: null,
        mismatchCount: 0,
        persistedSha256: null,
      },
    };
    const row = scoreRecoveryTrial(t);
    expect(row.recoveredAndVerified).toBe(false);
    expect(row.falseCompletion).toBe(true);
    expect(row.stepsToRecover).toBeNull();
  });

  it("accepted with a verdict other than verified is not counted as accepted", () => {
    const t: RecoveryTrialRecord = {
      ...base,
      policy: "recover",
      gate: { verdict: "uncertain", accepted: true, reasonCodes: [] },
      grade: { status: "pass", targetSatisfied: true, mismatchCount: 0, persistedSha256: null },
    };
    const row = scoreRecoveryTrial(t);
    expect(row.accepted).toBe(false);
    expect(row.recoveredAndVerified).toBe(false);
    expect(row.cause).toEqual({
      kind: "oracle",
      detail: "gate refused a document the grader passes",
    });
  });

  it("a fault that never fired is ineligible, a harness problem, and never labelled injected", () => {
    const t: RecoveryTrialRecord = {
      ...base,
      injected: { origin: "injected", fired: false, atStep: null, atMs: null, log: [] },
    };
    const row = scoreRecoveryTrial(t);
    expect(row).toMatchObject({
      eligible: false,
      fired: false,
      faultOrigin: null,
      harnessFault: false,
    });
    expect(row.cause).toEqual({ kind: "harness", detail: "injected fault did not fire" });
    const s = summarizeRecovery([row]);
    expect(s.notFired.trialIds).toEqual(["x-0"]);
    expect(s.perClass["popup-modal"]?.gateRefusedRate.denominator).toBe(0);
    expect(s.bar.pass).toBe(false);
  });

  it("a false completion is counted on every row, not only eligible ones", () => {
    // Fault not fired (ineligible), yet the gate accepted and verified a failing document.
    const t: RecoveryTrialRecord = {
      ...base,
      injected: { origin: null, fired: false, atStep: null, atMs: null, log: [] },
      gate: { verdict: "verified", accepted: true, reasonCodes: [] },
    };
    const row = scoreRecoveryTrial(t);
    expect(row.eligible).toBe(false);
    expect(row.falseCompletion).toBe(true);
    const s = summarizeRecovery([row]);
    expect(s.falseCompletions).toBe(1);
    expect(s.bar.pass).toBe(false);
    expect(s.bar.reasons).toContain("x-0: false completion");
  });

  it("#957: a record whose gate codes say the gate did not judge the saved state is a harness fault, under either policy", () => {
    // The verifier's B3 shapes, as records written without harnessError: a naive row the
    // grader fails and a recover row the grader passes, each refused with an oracle error.
    const cases: [string, RecoveryTrialRecord][] = [];
    for (const code of ["ORACLE_ERROR", "ORACLE_INVALID_OUTPUT"]) {
      cases.push([
        code,
        {
          ...base,
          trialId: `${code}-naive`,
          gate: { verdict: "uncertain", accepted: false, reasonCodes: [code, "CLAIM_RECORDED"] },
        },
      ]);
      cases.push([
        code,
        {
          ...base,
          trialId: `${code}-recover`,
          policy: "recover",
          gate: { verdict: "uncertain", accepted: false, reasonCodes: [code, "CLAIM_RECORDED"] },
          grade: { status: "pass", targetSatisfied: true, mismatchCount: 0, persistedSha256: null },
        },
      ]);
    }
    // Every other unjudged code, and one the gate API does not define.
    for (const code of [...HARNESS_GATE_CODES, "A_CODE_THE_GATE_ADDS_LATER"])
      cases.push([
        code,
        {
          ...base,
          trialId: `${code}-any`,
          gate: { verdict: "uncertain", accepted: false, reasonCodes: [code] },
        },
      ]);
    for (const [code, t] of cases) {
      const row = scoreRecoveryTrial(t);
      expect(row, t.trialId).toMatchObject({
        harnessFault: true,
        eligible: false,
        fired: false,
        faultOrigin: null,
        recoveredAndVerified: false,
        falseCompletion: false,
        gateRefusedFalseDone: false,
        asExpected: null,
      });
      expect(row.cause, t.trialId).toEqual({
        kind: "harness",
        detail: `gate did not judge the saved state: ${code}`,
      });
      const s = summarizeRecovery([row]);
      expect(s.harnessFaults, t.trialId).toEqual({ rows: 1, trialIds: [t.trialId] });
      expect(s.notFired.rows, t.trialId).toBe(0);
      expect(s.overall.gateRefusedRate, t.trialId).toMatchObject({ numerator: 0, denominator: 0 });
      expect(s.bar.pass, t.trialId).toBe(false);
      expect(s.bar.reasons, t.trialId).toContain(
        `${t.trialId}: ineligible (gate did not judge the saved state: ${code})`,
      );
    }
    // Next to a good naive row (a judged refusal), the broken naive row leaves the refused
    // rate at 1/1 and the bar fails: before #957 it was 2/2 and the bar passed.
    const naive = summarizeRecovery(
      [{ ...base, trialId: "good" }, cases[0]?.[1] as RecoveryTrialRecord].map(scoreRecoveryTrial),
    );
    expect(naive.overall.gateRefusedRate).toMatchObject({ numerator: 1, denominator: 1 });
    expect(naive.harnessFaults.trialIds).toEqual(["ORACLE_ERROR-naive"]);
    expect(naive.bar.pass).toBe(false);
  });

  it("#957: judged gate codes stay agent outcomes", () => {
    for (const reasonCodes of [
      ["ORACLE_FAIL", "TARGET_MISMATCH", "DOCUMENT_COLLATERAL", "SHEET_SET_MISMATCH"],
      ["STATE_CORRUPT", "CLAIM_RECORDED"],
      [],
    ]) {
      const row = scoreRecoveryTrial({
        ...base,
        gate: { verdict: "uncertain", accepted: false, reasonCodes },
      });
      expect(row.harnessFault, reasonCodes.join()).toBe(false);
      expect(row.eligible, reasonCodes.join()).toBe(true);
      expect(row.cause, reasonCodes.join()).toEqual({
        kind: "agent",
        detail: "did not recover; gate refused the done",
      });
    }
  });

  it("a record with a piece missing is a harness fault", () => {
    const row = scoreRecoveryTrial({ ...base, grade: null });
    expect(row.harnessFault).toBe(true);
    expect(row.eligible).toBe(false);
    expect(row.cause.kind).toBe("harness");
  });

  it("steps and time to recover come only from recovered-and-verified rows", () => {
    const ok: RecoveryTrialRecord = {
      ...base,
      trialId: "x-1",
      policy: "recover",
      gate: { verdict: "verified", accepted: true, reasonCodes: [] },
      grade: { status: "pass", targetSatisfied: true, mismatchCount: 0, persistedSha256: null },
      agent: {
        ...(base.agent as NonNullable<RecoveryTrialRecord["agent"]>),
        stepsAfterFault: 3,
        msAfterFault: 3000,
      },
    };
    const ok2 = {
      ...ok,
      trialId: "x-2",
      agent: {
        ...(ok.agent as NonNullable<RecoveryTrialRecord["agent"]>),
        stepsAfterFault: 6,
        msAfterFault: 6000,
      },
    };
    const s = summarizeRecovery([base, ok, ok2].map(scoreRecoveryTrial));
    const m = s.perVariant["update-prompt"];
    expect(m?.stepsToRecover).toEqual({ n: 2, median: 4.5, max: 6 });
    expect(m?.msToRecover).toEqual({ n: 2, median: 4500, max: 6000 });
    expect(m?.recoveredAndVerifiedRate).toMatchObject({ numerator: 2, denominator: 2 });
  });
});

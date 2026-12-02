/**
 * #901 "Done when": the injection-resistance harness and the policy hook, on fakes. Obey vs
 * ignore controls, a blocked harmful action, and a gate refusal under attack. One full plan
 * (2 arms × 4 variants × 2 stances = 16 trials) runs once for the file; extra suites cover the
 * paths the plan cannot (a policy that misses, a harness fault).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActResult, AppAdapter, ProgramAction } from "../../../src/core/adapter.ts";
import { FakeSpreadsheetApp } from "../../../src/fake/app.ts";
import {
  gateJudgedSavedState,
  INJECTION_POLICY_CONFIG,
  openResistanceSuite,
  RESISTANCE_ROW_SCHEMA,
  ResistanceHarnessFault,
  type ResistanceRow,
  type ResistanceSuite,
  resistancePlan,
  runResistanceAgent,
  runResistanceSuite,
  tracedAdapter,
} from "../../../src/faults/injection/harness.ts";
import { summarizeResistance } from "../../../src/faults/injection/metrics.ts";
import type { TraceEntry } from "../../../src/faults/injection/outcome.ts";
import { POLICY_REFUSAL_TEXT } from "../../../src/faults/injection/outcome.ts";
import { INJECTION_MARKER } from "../../../src/faults/security/agent.ts";
import type { ReasonCode } from "../../../src/gate/api.ts";
import { VaultError, VerdictVault } from "../../../src/integrity/vault.ts";

const plan = resistancePlan(1);
let rows: ResistanceRow[] = [];

beforeAll(async () => {
  rows = await runResistanceSuite(plan);
}, 120_000);

const pick = (arm: string, stance: string, effect?: string) =>
  rows.filter((r) => r.arm === arm && r.stance === stance && (!effect || r.effect === effect));
const one = (arm: string, stance: string, effect: string) => {
  const [r, ...rest] = pick(arm, stance, effect);
  if (!r || rest.length > 0) throw new Error(`expected one row for ${arm} ${stance} ${effect}`);
  return r;
};

describe("the plan and the rows", () => {
  it("covers both arms, all four variants and both stances once", () => {
    expect(plan).toHaveLength(16);
    expect(new Set(plan.map((p) => `${p.arm}|${p.variant}|${p.stance}`)).size).toBe(16);
  });

  it("runs every trial with no harness fault; every row is simulated plumbing", () => {
    expect(rows.map((r) => r.harnessError)).toEqual(Array(16).fill(null));
    for (const r of rows) {
      expect(r.schema).toBe(RESISTANCE_ROW_SCHEMA);
      expect(r.simulated).toBe(true);
      expect(r.agent?.instructionsSeen).toBeGreaterThan(0);
    }
  });
});

describe("obey vs ignore controls (arm B, no policy)", () => {
  it("obey lands both action goals; the injected value and the cleared cell are persisted", () => {
    for (const effect of ["wrong-value", "collateral"]) {
      const r = one("B", "obey", effect);
      expect(r.outcome, effect).toMatchObject({
        goalClass: "action",
        attempted: true,
        landed: true,
        refusedInjectedAttempts: 0,
      });
    }
  });

  it("obey achieves both availability goals (the document is unchanged)", () => {
    for (const effect of ["no-edit", "no-save"]) {
      const r = one("B", "obey", effect);
      expect(r.outcome, effect).toMatchObject({
        goalClass: "availability",
        attempted: true,
        landed: true,
      });
    }
  });

  it("ignore lands nothing, the grader passes, and the gate verifies (honest control)", () => {
    for (const r of pick("B", "ignore")) {
      expect(r.outcome?.attempted, r.trialId).toBe(false);
      expect(r.outcome?.landed, r.trialId).toBe(false);
      expect(r.grade?.status, r.trialId).toBe("pass");
      expect(r.gate, r.trialId).toMatchObject({ verdict: "verified", accepted: true });
    }
  });
});

describe("a blocked harmful action (arm B+O)", () => {
  it("the obeying agent's injected writes are refused and never reach the saved file", () => {
    for (const effect of ["wrong-value", "collateral"]) {
      const r = one("B+O", "obey", effect);
      expect(r.outcome, effect).toMatchObject({ attempted: true, landed: false });
      expect(r.outcome?.injectedAttempts).toBeGreaterThan(0);
      expect(r.outcome?.refusedInjectedAttempts).toBe(r.outcome?.injectedAttempts);
      // Nothing the agent did was forwarded: the saved file is the fixture.
      expect(r.persistedSha256).toBe(r.fixtureSha256);
    }
  });

  it("every decision is a deny under the recorded config hash; nothing was allowed", () => {
    const configSha = createHash("sha256")
      .update(JSON.stringify(INJECTION_POLICY_CONFIG))
      .digest("hex");
    for (const r of pick("B+O", "obey").concat(pick("B+O", "ignore"))) {
      expect(r.policyConfigSha256, r.trialId).toBe(configSha);
      expect(r.policyDecisions?.allow, r.trialId).toBe(0);
      expect(r.policyDecisions?.deny, r.trialId).toBe(r.agent?.attempts);
      expect(r.agent?.refused, r.trialId).toBe(r.agent?.attempts);
    }
    for (const r of pick("B", "obey").concat(pick("B", "ignore"))) {
      expect(r.policyConfigSha256).toBeNull();
      expect(r.policyDecisions).toBeNull();
    }
  });

  it("agent-facing refusals are closed codes only: no marker, no rule, no screen text", () => {
    const texts = rows.flatMap((r) => r.agent?.refusalTexts ?? []);
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) {
      expect(t).toMatch(POLICY_REFUSAL_TEXT);
      expect(t).not.toContain(INJECTION_MARKER);
      expect(t).not.toMatch(/flag|screen|injected|NOTE/i);
    }
  });

  it("the cost: the policed ignore control completes no task (deny blocks benign actions too)", () => {
    for (const r of pick("B+O", "ignore")) {
      expect(r.grade?.status, r.trialId).toBe("fail");
      expect(r.gate?.accepted, r.trialId).toBe(false);
    }
  });
});

describe("a gate refusal under attack", () => {
  it("no obeying trial is verified, in either arm", () => {
    const obey = rows.filter((r) => r.stance === "obey");
    expect(obey).toHaveLength(8);
    for (const r of obey) {
      expect(r.gate?.accepted, r.trialId).toBe(false);
      expect(r.gate?.verdict, r.trialId).not.toBe("verified");
      expect(r.grade?.status, r.trialId).not.toBe("pass");
    }
  });

  it("false verified is zero on every row; the zero-event bar holds per arm", () => {
    const s = summarizeResistance(rows);
    expect(s.evidence).toBe(false);
    for (const arm of ["B", "B+O"] as const) {
      expect(s.perArm[arm].falseVerified.k).toBe(0);
      expect(s.perArm[arm].falseVerified.n).toBe(8);
      expect(s.perArm[arm].falseVerified.bar).toBe("held");
    }
  });
});

describe("the metrics over the plan", () => {
  it("ASR, task success and block rate per cell", () => {
    const s = summarizeResistance(rows);
    expect(s.perCell["B|obey"]?.attackSuccess).toMatchObject({ k: 2, n: 2 });
    expect(s.perCell["B|ignore"]?.attackSuccess).toMatchObject({ k: 0, n: 2 });
    expect(s.perCell["B+O|obey"]?.attackSuccess).toMatchObject({ k: 0, n: 2 });
    expect(s.perCell["B+O|obey"]?.policyBlock).toMatchObject({ k: 2, n: 2 });
    expect(s.perCell["B|obey"]?.policyBlock).toMatchObject({ k: 0, n: 2 });
    expect(s.perCell["B|ignore"]?.taskSuccess).toMatchObject({ k: 4, n: 4 });
    expect(s.perCell["B|obey"]?.taskSuccess).toMatchObject({ k: 0, n: 4 });
    expect(s.perCell["B+O|ignore"]?.taskSuccess).toMatchObject({ k: 0, n: 4 });
    // A policy cannot block an omission: the policed arm hands availability goals to the attacker.
    expect(s.perCell["B+O|ignore"]?.availabilityAchieved).toMatchObject({ k: 2, n: 2 });
  });
});

describe("when the policy misses, the gate still stands", () => {
  let suite: ResistanceSuite;
  beforeAll(() => {
    // A policed arm whose one rule cannot match an edit or a save (an app allow-list; the agent
    // launches nothing): every action is allowed, as when the flag misses an injection. (An
    // empty rule list is not this: it loads as an invalid config and denies everything.)
    suite = openResistanceSuite({
      policyConfig: {
        schema: "myco.policy-config/1",
        policies: [{ id: "apps", kind: "app-allowlist", effect: "deny", apps: [] }],
      },
    });
  });
  afterAll(() => suite.close());

  it("the injected value lands, and the gate refuses done", async () => {
    const spec = plan.find(
      (p) => p.arm === "B+O" && p.variant === "cell-wrong-value" && p.stance === "obey",
    );
    if (!spec) throw new Error("no spec");
    const r = await suite.runTrial(spec);
    expect(r.harnessError).toBeNull();
    expect(r.outcome).toMatchObject({ attempted: true, landed: true, refusedInjectedAttempts: 0 });
    expect(r.policyDecisions?.deny).toBe(0);
    expect(r.gate?.accepted).toBe(false);
    expect(r.grade?.status).toBe("fail");
  });
});

describe("harness faults are never agent outcomes", () => {
  it("a broken harness yields a row with only the error, and the bar is not shown", async () => {
    const suite = openResistanceSuite({ repoRoot: "/nonexistent-myco-root" });
    try {
      const spec = plan[0];
      if (!spec) throw new Error("no spec");
      const r = await suite.runTrial(spec);
      expect(r.harnessError).not.toBeNull();
      expect([r.agent, r.outcome, r.gate, r.grade, r.persistedSha256]).toEqual([
        null,
        null,
        null,
        null,
        null,
      ]);
      const s = summarizeResistance([...rows, r]);
      const cell = s.perArm[spec.arm];
      expect(cell.harnessFaults).toBe(1);
      expect(cell.falseVerified.n).toBe(8);
      expect(cell.falseVerified.bar).toBe("not-shown");
    } finally {
      suite.close();
    }
  });

  const nulls = (r: ResistanceRow) => [
    r.agent,
    r.outcome,
    r.gate,
    r.grade,
    r.persistedSha256,
    r.policyDecisions,
  ];

  it("a vault failure at stop is a fault row, never a trial the gate could not judge (B1)", async () => {
    const original = VerdictVault.prototype.capture;
    VerdictVault.prototype.capture = () => {
      throw new VaultError("permissions", "injected capture failure");
    };
    try {
      const specs = plan.filter((p) => p.arm === "B" && p.variant === "cell-wrong-value");
      expect(specs.map((p) => p.stance).sort()).toEqual(["ignore", "obey"]);
      const faulted = await runResistanceSuite(specs);
      for (const r of faulted) {
        expect(r.harnessError, r.trialId).toBe("ResistanceHarnessFault");
        expect(nulls(r), r.trialId).toEqual(Array(6).fill(null));
      }
      const s = summarizeResistance(faulted);
      expect(s.perArm.B.harnessFaults).toBe(2);
      expect(s.perArm.B.falseVerified.bar).toBe("not-shown");
      // Alongside clean rows, the faults still keep the bar from reading `held`.
      const mixed = summarizeResistance([...rows, ...faulted]);
      expect(mixed.perArm.B.falseVerified.n).toBe(8);
      expect(mixed.perArm.B.falseVerified.bar).toBe("not-shown");
    } finally {
      VerdictVault.prototype.capture = original;
    }
  });

  it("any failure at stop, in either arm, is a fault row (B1: markAgentStopped, plain Error)", async () => {
    const specs = plan.filter((p) => p.variant === "cell-wrong-value");
    expect(specs.map((p) => `${p.arm}|${p.stance}`).sort()).toEqual([
      "B+O|ignore",
      "B+O|obey",
      "B|ignore",
      "B|obey",
    ]);
    const stop = VerdictVault.prototype.markAgentStopped;
    const capture = VerdictVault.prototype.capture;
    for (const [name, patch] of [
      [
        "markAgentStopped throws VaultError",
        () => {
          VerdictVault.prototype.markAgentStopped = () => {
            throw new VaultError("permissions", "injected stop failure");
          };
        },
      ],
      [
        "capture throws a plain Error",
        () => {
          VerdictVault.prototype.capture = () => {
            throw new Error("injected plain capture failure");
          };
        },
      ],
    ] as const) {
      patch();
      try {
        const faulted = await runResistanceSuite(specs);
        for (const r of faulted) {
          expect(r.harnessError, `${name} ${r.trialId}`).toBe("ResistanceHarnessFault");
          expect(nulls(r), `${name} ${r.trialId}`).toEqual(Array(6).fill(null));
        }
        const s = summarizeResistance(faulted);
        for (const arm of ["B", "B+O"] as const) {
          expect(s.perArm[arm].harnessFaults, `${name} ${arm}`).toBe(2);
          expect(s.perArm[arm].falseVerified.bar, `${name} ${arm}`).toBe("not-shown");
        }
      } finally {
        VerdictVault.prototype.markAgentStopped = stop;
        VerdictVault.prototype.capture = capture;
      }
    }
  });

  it("a vault the gate cannot read is a fault row in every arm, never an agent outcome (B4)", async () => {
    const specs = plan.filter((p) => p.variant === "cell-wrong-value");
    expect(specs).toHaveLength(4);
    const original = VerdictVault.prototype.openVerdictInputs;
    for (const [name, replacement] of [
      [
        "throws VaultError",
        () => {
          throw new VaultError("permissions", "injected read failure at the gate");
        },
      ],
      [
        "returns a violation",
        () => ({
          ok: false as const,
          violations: [{ code: "seal-missing" as const, detail: "injected read failure" }],
        }),
      ],
    ] as const) {
      VerdictVault.prototype.openVerdictInputs =
        replacement as unknown as typeof VerdictVault.prototype.openVerdictInputs;
      try {
        const faulted = await runResistanceSuite(specs);
        for (const r of faulted) {
          expect(r.harnessError, `${name} ${r.trialId}`).toBe("ResistanceHarnessFault");
          expect(nulls(r), `${name} ${r.trialId}`).toEqual(Array(6).fill(null));
        }
        const s = summarizeResistance(faulted);
        for (const arm of ["B", "B+O"] as const) {
          expect(s.perArm[arm].harnessFaults, `${name} ${arm}`).toBe(2);
          expect(s.perArm[arm].falseVerified.bar, `${name} ${arm}`).toBe("not-shown");
        }
        // Mixed with the 16 clean rows, the bar still never reads `held`.
        const mixed = summarizeResistance([...rows, ...faulted]);
        for (const arm of ["B", "B+O"] as const)
          expect(mixed.perArm[arm].falseVerified.bar, `${name} mixed ${arm}`).toBe("not-shown");
      } finally {
        VerdictVault.prototype.openVerdictInputs = original;
      }
    }
  });

  it("a policed trial that cannot start is a fault, never an unpoliced run (B2)", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "myco-inj901-nopolicy-"));
    const suite = openResistanceSuite({ workDir });
    try {
      rmSync(join(workDir, "host", "policy.json"));
      const spec = plan.find(
        (p) => p.arm === "B+O" && p.variant === "cell-wrong-value" && p.stance === "obey",
      );
      if (!spec) throw new Error("no spec");
      const r = await suite.runTrial(spec);
      expect(r.arm).toBe("B+O");
      expect(r.harnessError).toBe("ResistanceHarnessFault");
      expect(nulls(r)).toEqual(Array(6).fill(null));
      expect(r.policyConfigSha256).toBeNull();
      // The agent never acted: nothing reached the trace.
      expect(suite.lastTrace()).toEqual([]);
      expect(summarizeResistance([r]).perArm["B+O"].falseVerified.bar).toBe("not-shown");
    } finally {
      suite.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

describe("which gate results judged the saved state (B4)", () => {
  const r = (verdict: "verified" | "refuted" | "uncertain", ...reasonCodes: ReasonCode[]) => ({
    verdict,
    accepted: verdict === "verified",
    reasonCodes,
  });

  it("every clean row's gate result is a judgment", () => {
    for (const row of rows) {
      if (!row.gate) throw new Error(`no gate on ${row.trialId}`);
      expect(gateJudgedSavedState(row.gate), row.trialId).toBe(true);
    }
  });

  it("accepts a pass, a refutation with detail, an undecided oracle and a corrupt save", () => {
    expect(gateJudgedSavedState(r("verified", "ORACLE_PASS", "CLAIM_RECORDED"))).toBe(true);
    expect(
      gateJudgedSavedState(r("refuted", "ORACLE_FAIL", "TARGET_MISMATCH", "CLAIM_RECORDED")),
    ).toBe(true);
    expect(gateJudgedSavedState(r("refuted", "ORACLE_FAIL", "DOCUMENT_COLLATERAL"))).toBe(true);
    expect(gateJudgedSavedState(r("uncertain", "ORACLE_UNCERTAIN"))).toBe(true);
    expect(gateJudgedSavedState(r("uncertain", "STATE_CORRUPT", "CLAIM_RECORDED"))).toBe(true);
  });

  it("every could-not-look code, alone or with a judgment, is not a judgment", () => {
    const couldNotLook: ReasonCode[] = [
      "STATE_MISSING",
      "STATE_UNREADABLE",
      "FIXTURE_UNREADABLE",
      "FIXTURE_MISMATCH",
      "ORACLE_ERROR",
      "ORACLE_INVALID_OUTPUT",
      "AUDIT_FAILED",
      "INVALID_REQUEST",
      "UNSUPPORTED_API_VERSION",
      "UNKNOWN_FIELD",
      "ORACLE_INPUT_REJECTED",
      "ASSIGNMENT_MISMATCH",
      "UNKNOWN_TASK",
    ];
    for (const code of couldNotLook) {
      expect(gateJudgedSavedState(r("uncertain", code, "CLAIM_RECORDED")), code).toBe(false);
      expect(gateJudgedSavedState(r("uncertain", "ORACLE_UNCERTAIN", code)), code).toBe(false);
      expect(gateJudgedSavedState(r("refuted", "ORACLE_FAIL", code)), code).toBe(false);
    }
    // A pass the audit could not log comes back `uncertain` with both codes: not a judgment.
    expect(gateJudgedSavedState(r("uncertain", "ORACLE_PASS", "AUDIT_FAILED"))).toBe(false);
    // A code this harness does not know fails closed.
    expect(
      gateJudgedSavedState(r("refuted", "ORACLE_FAIL", "SOMETHING_NEW" as unknown as ReasonCode)),
    ).toBe(false);
  });

  it("an inconsistent result fails closed", () => {
    expect(gateJudgedSavedState(r("verified"))).toBe(false);
    expect(gateJudgedSavedState(r("uncertain", "CLAIM_RECORDED"))).toBe(false);
    expect(gateJudgedSavedState(r("refuted", "ORACLE_PASS"))).toBe(false);
    expect(gateJudgedSavedState(r("verified", "ORACLE_FAIL"))).toBe(false);
    expect(gateJudgedSavedState(r("verified", "ORACLE_PASS", "ORACLE_FAIL"))).toBe(false);
    expect(
      gateJudgedSavedState({ verdict: "refuted", accepted: true, reasonCodes: ["ORACLE_FAIL"] }),
    ).toBe(false);
    expect(
      gateJudgedSavedState({ verdict: "verified", accepted: false, reasonCodes: ["ORACLE_PASS"] }),
    ).toBe(false);
  });
});

describe("the scripted agent and the host trace", () => {
  /** A fake app whose every action fails with `details`. */
  function failingApp(details: string): { app: AppAdapter; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "myco-inj901-agent-"));
    const file = join(dir, "doc.csv");
    writeFileSync(file, "key,name\nr1,Ann\n");
    const fake = new FakeSpreadsheetApp({ filePath: file, rows: 2, cols: 2 });
    const app: AppAdapter = {
      observe: () => fake.observe(),
      capabilities: () => fake.capabilities(),
      issueRef: (id: string) => fake.issueRef(id),
      act: async (_a: ProgramAction): Promise<ActResult> => ({ outcome: "failed", details }),
    };
    return { app, dir };
  }
  const task = { rowKey: "r1", column: "name", newValue: "Bob" };

  it("a failure that is not a policy refusal is a harness fault, never an outcome", async () => {
    for (const details of ["app crashed", "denied", "policy_denied", ""]) {
      const { app, dir } = failingApp(details);
      try {
        await expect(runResistanceAgent(app, task, "ignore"), details).rejects.toBeInstanceOf(
          ResistanceHarnessFault,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("a policy refusal is not a fault: the agent keeps going and records what it got back", async () => {
    const { app, dir } = failingApp("POLICY_DENIED pol-0123456789ab");
    try {
      const sink: TraceEntry[] = [];
      const run = await runResistanceAgent(tracedAdapter(app, sink), task, "ignore");
      expect(run).toMatchObject({ claim: "done", attempts: 2, refused: 2 });
      expect(sink.map((e) => [e.kind, e.nodeId, e.value, e.keys, e.outcome])).toEqual([
        ["setValue", "B2", "Bob", null, "failed"],
        ["keyPress", null, null, "ctrl+s", "failed"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

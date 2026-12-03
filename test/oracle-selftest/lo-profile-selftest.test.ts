/**
 * R5 self-test of the gate family `libreoffice-profile` (#990 follow-up 1): the R1 public
 * arm (b) oracle is a subject of the committed R5 report and passes the same bar as every
 * other oracle. README statement 5 (collateral is unclaimed and verifies; container classes
 * are not run) is asserted here. A bite check shows the bar fails an oracle that accepts any
 * readable profile.
 */
import { describe, expect, it } from "vitest";
import {
  AUTOSAVE_TASK,
  type LoProfileIntent,
  loProfileCases,
  loProfileOracle,
  SLIDE_PANE_TASK,
} from "../../src/oracle-selftest/lo-profile-subjects.ts";
import { buildSelfTest } from "../../src/oracle-selftest/report.ts";
import { runSelfTest } from "../../src/oracle-selftest/run.ts";
import type { OracleUnderTest } from "../../src/oracle-selftest/types.ts";

const cases = loProfileCases();
// Built once at load, as test/oracle-selftest/selftest.test.ts does (it runs every subject).
const bundle = buildSelfTest();

describe("R5 self-test: libreoffice-profile", () => {
  it("is in the committed R5 report and passes the bar there", () => {
    const report = bundle.reports.find((r) => r.oracle === "libreoffice-profile");
    expect(report).toMatchObject({ version: "gate-family-1", cases: 3, pass: true });
  });

  it("passes the bar on both committed tasks: every control verifies, every claimed class caught", () => {
    expect(cases.map((c) => c.intent.taskId)).toEqual([
      SLIDE_PANE_TASK,
      AUTOSAVE_TASK,
      AUTOSAVE_TASK,
    ]);
    const { report } = runSelfTest(loProfileOracle, cases);
    expect(report.pass, report.reasons.join("; ")).toBe(true);
    expect(report.controlsVerified).toBe(3);
    expect(report.claims).toEqual([
      "edit-missing",
      "wrong-value",
      "wrong-target",
      "truncated",
      "corrupt-byte",
      "missing-file",
    ]);
    for (const cls of report.claims)
      expect(report.perClass[cls], cls).toMatchObject({ runs: 3, caught: 3 });
  });

  it("value classes are refuted, except where the slide-pane task has no default (uncertain)", () => {
    const { rows } = runSelfTest(loProfileOracle, cases);
    const of = (caseId: string, cls: string) =>
      rows.find((r) => r.caseId === caseId && r.cls === cls);
    for (const cls of ["edit-missing", "wrong-target"])
      expect(of("lo-ef9d12bd-slide-pane", cls), cls).toMatchObject({
        status: "uncertain",
        code: "setting-unjudgeable",
      });
    expect(of("lo-ef9d12bd-slide-pane", "wrong-value")?.status).toBe("refuted");
    for (const id of ["lo-2cd43775-interval-only", "lo-2cd43775-explicit"])
      for (const cls of ["edit-missing", "wrong-value", "wrong-target"])
        expect(of(id, cls), `${id} ${cls}`).toMatchObject({
          status: "refuted",
          code: "setting-differs",
        });
    for (const row of rows.filter((r) => r.cls === "truncated" || r.cls === "corrupt-byte"))
      expect(row, row.caseId).toMatchObject({ status: "uncertain", code: "state-corrupt" });
    for (const row of rows.filter((r) => r.cls === "missing-file"))
      expect(row).toMatchObject({ status: "uncertain", code: "state-missing" });
  });

  it("README statement 5: collateral is unclaimed and verifies; container classes are not run", () => {
    const { report } = runSelfTest(loProfileOracle, cases);
    expect(report.perClass.collateral).toMatchObject({ claimed: false, runs: 3, caught: 0 });
    for (const cls of ["partial-save", "missing-main-part"] as const)
      expect(report.perClass[cls].runs, cls).toBe(0);
  });

  it("the bar fails an oracle that accepts any readable profile", () => {
    const lazy: OracleUnderTest<LoProfileIntent> = {
      ...loProfileOracle,
      name: "lazy",
      verify: (doc, intent) => {
        const real = loProfileOracle.verify(doc, intent);
        return real.code === "state-missing" || real.code === "state-corrupt"
          ? real
          : { status: "verified", code: "readable" };
      },
    };
    const { report } = runSelfTest(lazy, cases);
    expect(report.pass).toBe(false);
    expect(report.reasons).toEqual([
      "edit-missing: 3 of 3 corruptions verified",
      "wrong-value: 3 of 3 corruptions verified",
      "wrong-target: 3 of 3 corruptions verified",
    ]);
  });
});

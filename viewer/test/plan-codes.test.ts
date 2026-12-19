import { describe, expect, it } from "vitest";
import { REASON_CODES } from "../../src/gate/api.ts";
import { PLAN_RUN_EXIT } from "../../src/planner/cli.ts";
import {
  DONE_CHECK_UNSEALED,
  GATE_ADAPTER_THREW,
  GATE_RESULT_WRONG_RUN,
  GATE_RESULT_WRONG_STEP,
} from "../../src/planner/run.ts";
import {
  formatExitPhrase,
  PLAN_CODE_LABELS,
  planCodeLabel,
  replaceCodesInText,
  UNKNOWN_CODE_LABEL,
} from "../src/data/plan-codes.ts";

const RAW_CODE_RE = /[A-Z]{2,}_[A-Z]/;

describe("plan-codes (#1394a): single mapping table from raw codes to sentence-case words", () => {
  it("covers every plan-run exit name, gate reason code, and planner adapter code", () => {
    const allKnown = [
      ...Object.keys(PLAN_RUN_EXIT),
      ...REASON_CODES,
      GATE_ADAPTER_THREW,
      GATE_RESULT_WRONG_STEP,
      GATE_RESULT_WRONG_RUN,
      DONE_CHECK_UNSEALED,
    ];
    for (const code of allKnown) {
      expect(Object.hasOwn(PLAN_CODE_LABELS, code), `missing label for ${code}`).toBe(true);
      const label = planCodeLabel(code);
      expect(label, `label for ${code} is non-empty`).not.toBe("");
      expect(label, `label for ${code} has no raw code`).not.toMatch(RAW_CODE_RE);
    }
  });

  it("maps the key #1394 examples to plain sentence-case words", () => {
    expect(planCodeLabel("ORACLE_PASS")).toBe("Checked: passed");
    expect(planCodeLabel("ORACLE_FAIL")).toBe("Checked: failed");
    expect(planCodeLabel("CLAIM_RECORDED")).toBe("Claim recorded");
    expect(planCodeLabel("ALL_VERIFIED")).toBe("All steps verified");
    expect(formatExitPhrase("STEP_REFUTED", "eggs")).toBe("Refuted at eggs");
  });

  it("uses a neutral sentence-case fallback for unknown codes, never the raw code", () => {
    expect(planCodeLabel("FUTURE_GATE_CODE")).toBe(UNKNOWN_CODE_LABEL);
    expect(UNKNOWN_CODE_LABEL).not.toMatch(RAW_CODE_RE);
    expect(formatExitPhrase("FUTURE_EXIT_CODE", "milk")).toBe(`${UNKNOWN_CODE_LABEL} at milk`);
    const segments = replaceCodesInText("Event 9 says FUTURE_EXIT_CODE at milk");
    expect(segments).toEqual([
      { text: "Event 9 says " },
      { text: UNKNOWN_CODE_LABEL, code: "FUTURE_EXIT_CODE" },
      { text: " at milk" },
    ]);
  });
});

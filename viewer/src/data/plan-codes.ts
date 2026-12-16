/**
 * Single mapping table from internal plan/gate ALL_CAPS_CODES to plain sentence-case words for
 * `#/plan` (#1394). Everywhere the plan view displays a code, it reads from `PLAN_CODE_LABELS`
 * through `planCodeLabel` / `formatExitPhrase` / `replaceCodesInText` and keeps the raw code
 * only in a `title` attribute. Unknown codes render a neutral sentence-case fallback — never the
 * raw code — while still keeping the raw code in `title`.
 */

/** Plain sentence-case labels for every plan-run exit name and gate reason code. */
export const PLAN_CODE_LABELS: Readonly<Record<string, string>> = {
  // Run exits (`PLAN_RUN_EXITS` in `plan-events.ts` / `PLAN_RUN_EXIT` in `src/planner/cli.ts`)
  ALL_VERIFIED: "All steps verified",
  STEP_REFUTED: "Refuted",
  STEP_UNCERTAIN: "Uncertain",
  USAGE: "Invalid command usage",
  NO_PROGRESS: "No progress",
  ROUND_LIMIT: "Round limit reached",
  APPROVAL_REJECTED: "Plan approval rejected",
  PLAN_INVALID: "Plan invalid",
  AGENT_FAILED: "Agent failed",
  FAILED: "Run failed",
  PROPOSAL_REFUSED: "Proposal refused",
  HARNESS_HALT: "Harness halted",

  // Gate reason codes (`REASON_CODES` in `src/gate/api.ts`)
  ORACLE_PASS: "Checked: passed",
  ORACLE_FAIL: "Checked: failed",
  ORACLE_UNCERTAIN: "Checked: uncertain",
  ORACLE_ERROR: "Check error",
  ORACLE_INVALID_OUTPUT: "Invalid check output",
  STATE_MISSING: "State missing",
  STATE_UNREADABLE: "State unreadable",
  STATE_CORRUPT: "State corrupt",
  FIXTURE_UNREADABLE: "Fixture unreadable",
  FIXTURE_MISMATCH: "Fixture mismatch",
  INVALID_REQUEST: "Invalid check request",
  UNSUPPORTED_API_VERSION: "Unsupported check API version",
  UNKNOWN_FIELD: "Unknown request field",
  ORACLE_INPUT_REJECTED: "Check input rejected",
  ASSIGNMENT_MISMATCH: "Assignment mismatch",
  UNKNOWN_TASK: "Unknown step",
  AUDIT_FAILED: "Audit log failed",
  CLAIM_RECORDED: "Claim recorded",
  TARGET_MISMATCH: "Target mismatch",
  DOCUMENT_COLLATERAL: "Unexpected document change",
  SHEET_SET_MISMATCH: "Workbook sheet set mismatch",

  // Planner gate-adapter codes (`src/planner/run.ts`)
  GATE_ADAPTER_THREW: "Gate adapter error",
  GATE_RESULT_WRONG_STEP: "Gate checked another step",
  GATE_RESULT_WRONG_RUN: "Gate checked another run",
  DONE_CHECK_UNSEALED: "Done-check not sealed",
};

/** Neutral sentence-case fallback for any code not listed in `PLAN_CODE_LABELS`. */
export const UNKNOWN_CODE_LABEL = "Recorded status code";

/** Matches raw ALL_CAPS_CODES embedded inside a sentence. */
const RAW_CODE_TOKEN_RE = /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/g;

/** Maps any code to plain sentence-case words, falling back cleanly for unknown codes. */
export function planCodeLabel(code: string): string {
  return Object.hasOwn(PLAN_CODE_LABELS, code) ? PLAN_CODE_LABELS[code]! : UNKNOWN_CODE_LABEL;
}

/** Formats an exit code phrase, optionally scoped to the step that stopped the run. */
export function formatExitPhrase(exitName: string, stepId?: string): string {
  const label = planCodeLabel(exitName);
  return stepId === undefined ? label : `${label} at ${stepId}`;
}

/** A span of rendered text, optionally backed by a raw code kept only in `title`. */
export interface CodedSegment {
  readonly text: string;
  readonly code?: string | undefined;
}

/**
 * Replaces any raw `ALL_CAPS_CODE` tokens inside a sentence with their mapped sentence-case
 * labels, returning segments so the view can keep each raw code in a `title` attribute.
 */
export function replaceCodesInText(text: string): readonly CodedSegment[] {
  const segments: CodedSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(RAW_CODE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) segments.push({ text: text.slice(cursor, start) });
    const code = match[0];
    segments.push({ text: planCodeLabel(code), code });
    cursor = start + code.length;
  }
  if (cursor < text.length || segments.length === 0) {
    segments.push({ text: text.slice(cursor) });
  }
  return segments;
}

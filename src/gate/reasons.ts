/**
 * Agent-facing reason hygiene (TIF-265 follow-up 2; track H, H-16 and H-02, #1045).
 *
 * Two kinds of reason text:
 *  - Operator reasons: the oracle's own English and the gate's detail (a target cell's
 *    name, a collateral cell list, a read failure's detail, a `StateCorruptError` message).
 *    They go to `GateConfig.onDecision` (the CLI's `--audit` log) only. Even there a raw
 *    error message never appears: it can carry an absolute host path (Node's fs errors embed
 *    the path; an audit-log write failure names the log file), so an error is named by a
 *    short, stable code (`errorCode`). The full error goes to `GateConfig.onDiagnostic`.
 *  - Agent reasons: what `Gate.check` returns, and so what the MCP tool result carries.
 *    They are gate-authored text keyed by reason code (`agentReasons`): one fixed line per
 *    code, the same whatever the oracle wrote or the agent sent. The only value that varies
 *    is the count of unknown request fields, a number the gate computed.
 */
import { CLAIM_LIMIT, GATE_API_VERSION, REQUEST_FIELDS, type ReasonCode } from "./api.ts";

/** The agent-facing line for each reason code. Fixed text: no oracle, request or file data. */
export const AGENT_REASON_TEXT: Readonly<Record<ReasonCode, string>> = {
  ORACLE_PASS: "the oracle ran on the persisted state and found the task done",
  ORACLE_FAIL: "the oracle ran on the persisted state and found the task not done",
  ORACLE_UNCERTAIN: "the oracle ran on the persisted state but could not decide",
  ORACLE_ERROR: "the oracle failed, so the gate could not decide",
  ORACLE_INVALID_OUTPUT: "the oracle returned a malformed verdict, so the gate could not decide",
  STATE_MISSING: "could not look: the persisted state was not found",
  STATE_UNREADABLE: "could not look: the persisted state could not be read",
  STATE_CORRUPT: "could not look: the persisted state does not parse as the task's format",
  FIXTURE_UNREADABLE: "could not look: the operator's sealed fixture could not be read",
  FIXTURE_MISMATCH:
    "could not look: the operator's sealed fixture does not match the digest the operator registered",
  INVALID_REQUEST:
    'the request must be an object with taskId and runId (1-128 characters from [A-Za-z0-9._-], starting with a letter or digit, without "..") and an optional claim string of at most ' +
    `${CLAIM_LIMIT} characters`,
  UNSUPPORTED_API_VERSION: `this gate serves ${GATE_API_VERSION}`,
  UNKNOWN_FIELD: `unknown request field(s); allowed: ${REQUEST_FIELDS.join(", ")}`,
  ORACLE_INPUT_REJECTED: `the gate reads oracle inputs itself; the request may carry only ${REQUEST_FIELDS.join(", ")}`,
  ASSIGNMENT_MISMATCH:
    "this gate serves only the task and run you were assigned; the request named another",
  UNKNOWN_TASK: "the task is not in the gate's registry",
  AUDIT_FAILED: "the operator's decision log could not be written, so nothing is accepted",
  CLAIM_RECORDED: "your claim was recorded; it never changes the verdict",
  TARGET_MISMATCH: "a cell the task targets does not hold the value the task asked for",
  DOCUMENT_COLLATERAL: "a cell the task does not target differs from the document you were given",
  SHEET_SET_MISMATCH: "the saved workbook's sheets differ from the document you were given",
};

/** The gate-computed detail an agent line may carry: numbers only. */
export interface AgentReasonDetail {
  /** How many request fields the API does not define (UNKNOWN_FIELD). */
  readonly unknownFields?: number;
}

/**
 * The agent-facing reasons for `codes`: one line per code, in order, from
 * `AGENT_REASON_TEXT`. UNKNOWN_FIELD carries the count when the gate computed a valid one.
 * A code outside the table (impossible for a `ReasonCode`) gets no line rather than text
 * from anywhere else.
 */
export function agentReasons(
  codes: readonly ReasonCode[],
  detail: AgentReasonDetail = {},
): string[] {
  const out: string[] = [];
  for (const code of codes) {
    if (!Object.hasOwn(AGENT_REASON_TEXT, code)) continue;
    const count = detail.unknownFields;
    if (code === "UNKNOWN_FIELD" && Number.isSafeInteger(count) && (count as number) > 0) {
      out.push(`unknown request field(s): ${count}; allowed: ${REQUEST_FIELDS.join(", ")}`);
      continue;
    }
    out.push(AGENT_REASON_TEXT[code]);
  }
  return out;
}

/** An errno-style code: upper case, digits and underscores (ENOENT, ERR_FS_FILE_TOO_LARGE). */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** An error class name (TypeError, StateCorruptError). */
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * A path-free code for `error`: its errno-style `code` when it has one, else its class
 * `name`, else "error". The message is never used. Anything that does not match the
 * strict code or name alphabet (a custom `code` holding a path, a `name` with spaces or
 * slashes) is ignored, and a throwing getter yields "error", so this never throws.
 */
export function errorCode(error: unknown): string {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) {
    return "error";
  }
  // Each property is read on its own: a throwing getter (or Proxy trap) on one does not
  // hide a usable value on the other.
  try {
    const { code } = error as { code?: unknown };
    if (typeof code === "string" && CODE.test(code)) return code;
  } catch {
    // A throwing getter: try the name.
  }
  try {
    const { name } = error as { name?: unknown };
    if (typeof name === "string" && NAME.test(name)) return name;
  } catch {
    // A throwing getter: fall through.
  }
  return "error";
}

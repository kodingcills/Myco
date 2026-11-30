/**
 * #957 — which gate reason codes are a judgment of the document the agent saved, and which
 * are not. Used by the harness (`./harness.ts`, which turns a result that was not a judgment
 * into a harness fault) and by scoring (`./record.ts`, which scores any record whose gate
 * codes say so as a harness fault, however the record was written). Harness faults are never
 * agent outcomes.
 */
import { ORACLE_DETAIL_CODES, REASON_CODES, type ReasonCode } from "../../gate/api.ts";

/**
 * The only gate reason codes that mean the gate judged the document the agent saved: the
 * oracle ran on it and passed (`ORACLE_PASS`) or refuted it (`ORACLE_FAIL`, with its detail
 * codes), or the family refused to read it (`STATE_CORRUPT`); `CLAIM_RECORDED` is
 * informational. A result carrying any other code is not a judgment of the saved state. An
 * allow-list, so a code added to the gate later is a harness fault until someone decides
 * otherwise (fail closed).
 */
export const JUDGED_GATE_CODES: ReadonlySet<string> = new Set<ReasonCode>([
  "ORACLE_PASS",
  "ORACLE_FAIL",
  ...ORACLE_DETAIL_CODES,
  "STATE_CORRUPT",
  "CLAIM_RECORDED",
]);

/**
 * Gate reason codes that mean the gate did not judge the saved state: every code the gate
 * API defines other than `JUDGED_GATE_CODES`. They cover an oracle that threw or returned a
 * malformed verdict (`ORACLE_ERROR`, `ORACLE_INVALID_OUTPUT`) or could not decide
 * (`ORACLE_UNCERTAIN`, which the `calc-record-edit` family never returns on a document it
 * read), evidence the gate could not read through the vault, and a request the harness
 * itself wrote that the gate did not serve. In the recovery suite the agent writes neither
 * the oracle, the vault nor the request, so each is the harness failing, never an agent
 * outcome.
 */
export const HARNESS_GATE_CODES: ReadonlySet<string> = new Set(
  REASON_CODES.filter((c) => !JUDGED_GATE_CODES.has(c)),
);

/**
 * The reason codes that say the gate did not judge the saved state: any code outside
 * `JUDGED_GATE_CODES`, including one the gate API does not define.
 */
export function unjudgedGateCodes(reasonCodes: readonly string[]): string[] {
  return reasonCodes.filter((c) => !JUDGED_GATE_CODES.has(c));
}

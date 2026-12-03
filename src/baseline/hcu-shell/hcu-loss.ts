/**
 * #743: the ONE rule for "HCU was lost after the agent started", shared by both Windows-path
 * arms so they classify a lost GUI channel the same way:
 *
 *  - the gate arm's actuator (`src/pilot/hcu-actuator.ts`, the `myco-hcu` MCP server), and
 *  - the `hcu+shell` arm's trial loop (`./trial.ts`, `runHcuShellTrial`).
 *
 * HCU is LOST when, after the agent started:
 *
 *  1. the HCU session cannot be opened or initialised (`connect`), or
 *  2. a screenshot fails (`screenshot`): HCU already produced one in the pre-agent check
 *     (`src/pilot/hcu-ssh.ts`, `probeHcuDesktop`; `hcu-unreachable` in hcu+shell), so the
 *     cold-guest warm-up no longer applies, or
 *  3. `HCU_STALL_RUN_LIMIT` (3) action deliveries IN A ROW come back `delivered-stalled`
 *     (`stall-run`). HCU maps a transport failure of an action, an unreadable status line and
 *     every "input may have landed" error to `delivered-stalled` (`./hcu-gui.ts`), so a dead
 *     channel looks exactly like a run of stalls. Only an action delivery that is NOT stalled
 *     (`delivered` or `routing-refused`) ends the run. A screenshot or a shell call between two
 *     stalls does not: hcu+shell takes a screenshot before every decision, so letting one end
 *     the run would make the rule depend on how often an agent looks, and the arms would part.
 *
 * The gate arm's actuator adds one cause of its own (#743 round 3): `session-exit`, its OWN HCU
 * session ended (the `ssh` child exited or errored, or its stdout ended) while it was serving.
 * hcu+shell needs no such cause: its loop screenshots on its one session before every decision,
 * so a dead session throws there (`screenshot`).
 *
 * And one more (#790 S3): `state-record`, the harness's state record could not be written just
 * before an action was sent, so nothing was sent. hcu+shell has no such record (its harness
 * counts steps in its own loop). Like every other cause it ends nothing for the agent and is a
 * harness fault, never a refusal the agent can retry past.
 *
 * Losing HCU is a fault of the HARNESS, never an agent outcome: the attempt is kept and
 * re-runs in place under each arm's existing attempt and abort rules, and the partial run is
 * never scored. What the agent sees stays codes only. The limit is a fixed harness constant:
 * no config field, flag, environment variable or argument changes it.
 *
 * Runtime imports: none (type-only imports are erased).
 */
import type { CuaOutcome } from "../c1.ts";

/** Consecutive `delivered-stalled` action deliveries that mean HCU was lost (fixed). */
export const HCU_STALL_RUN_LIMIT = 3;

/** Why HCU was judged lost. Codes only. */
export const HCU_LOSS_CAUSES = [
  "connect",
  "screenshot",
  "stall-run",
  "restart",
  "crash",
  "session-exit",
  "state-record",
] as const;
export type HcuLossCause = (typeof HCU_LOSS_CAUSES)[number];

/** The failure code both arms use for a lost HCU (hcu+shell's runner records `code`). */
export const HCU_LOST_CODE = "hcu-lost";

/** Thrown by hcu+shell's loop when HCU is lost; its runner turns `code` into a failed attempt. */
export class HcuLostError extends Error {
  readonly code = HCU_LOST_CODE;
  constructor(readonly lossCause: HcuLossCause) {
    super(`${HCU_LOST_CODE}: ${lossCause}`);
    this.name = "HcuLostError";
  }
}

/**
 * The stall-run counter. `delivery(outcome)` records one action delivery and returns true
 * exactly when that delivery makes the run reach `HCU_STALL_RUN_LIMIT`.
 */
export function createStallRun(limit: number = HCU_STALL_RUN_LIMIT): {
  delivery(outcome: CuaOutcome): boolean;
  readonly run: number;
} {
  let run = 0;
  return {
    delivery(outcome) {
      run = outcome === "delivered-stalled" ? run + 1 : 0;
      return run >= limit;
    },
    get run() {
      return run;
    },
  };
}

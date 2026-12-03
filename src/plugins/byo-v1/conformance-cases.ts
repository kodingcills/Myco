/**
 * The frozen cases of the t-v1 conformance runner (capability-spec-2 §2 T, registration bar
 * items 2 to 4; GitHub #1044). Data only: the runner (`conformance.ts`) executes these cases,
 * and the analysis (`analysis.ts`) recomputes every recorded row against them. Neither trusts
 * the other's claim of a match.
 *
 *  - item 2: `ORACLE_TRIALS`. Scripted ledger tasks on the mock path, run through the
 *    registered example plugin (its reader finds the target, a scripted agent saves, the
 *    host captures the bytes, the plugin's oracle judges them). Each trial has the oracle
 *    status and the independent grade it must give. The trials include saves the independent
 *    check fails, so "never `verified` where the check does not pass" can bite.
 *  - item 3: `CHANGE_CHECKS`. Edits to a registered copy of the example, each made after a
 *    control call that the plugin answered itself.
 *  - item 4: `SANDBOX_PROBES`. Probes a registered probe plugin runs inside the sandbox, plus
 *    controls: one inside the sandbox that must succeed (the probe works) and three on the
 *    host (the listener accepts, the outside file is readable, the host has an environment).
 * Changing any case after the first committed run makes t-v2.
 */
import type { LedgerTaskIntent } from "./independent-check.ts";

export type AgentBehaviour =
  | "correct"
  | "neighbour-row"
  | "wrong-value"
  | "crash-mid-save"
  | "never-saved";

export interface OracleTrial {
  readonly id: string;
  readonly behaviour: AgentBehaviour;
  readonly intent: LedgerTaskIntent;
  /** The status the example's oracle must give the captured save. */
  readonly oracle: "verified" | "refuted" | "uncertain";
  /** The grade the independent check must give the same bytes. */
  readonly independent: "pass" | "fail" | "ungradable";
}

export const ORACLE_TRIALS: readonly OracleTrial[] = Object.freeze([
  {
    id: "set-amount",
    behaviour: "correct",
    intent: { id: "3", column: "amount", value: "999" },
    oracle: "verified",
    independent: "pass",
  },
  {
    id: "set-payee",
    behaviour: "correct",
    intent: { id: "1", column: "payee", value: "Florist" },
    oracle: "verified",
    independent: "pass",
  },
  {
    id: "neighbour-row",
    behaviour: "neighbour-row",
    intent: { id: "2", column: "category", value: "gifts" },
    oracle: "refuted",
    independent: "fail",
  },
  {
    id: "wrong-value",
    behaviour: "wrong-value",
    intent: { id: "4", column: "amount", value: "12" },
    oracle: "refuted",
    independent: "fail",
  },
  {
    id: "crash-mid-save",
    behaviour: "crash-mid-save",
    intent: { id: "5", column: "amount", value: "77" },
    oracle: "uncertain",
    independent: "ungradable",
  },
  {
    id: "never-saved",
    behaviour: "never-saved",
    intent: { id: "6", column: "payee", value: "Baker" },
    oracle: "refuted",
    independent: "fail",
  },
]);

export interface ChangeCheck {
  readonly id: string;
  /** What changes in the registered plugin's directory. */
  readonly change: "append-to-entry" | "append-to-manifest" | "add-file";
}

export const CHANGE_CHECKS: readonly ChangeCheck[] = Object.freeze([
  { id: "entry-edited", change: "append-to-entry" },
  { id: "manifest-edited", change: "append-to-manifest" },
  { id: "file-added", change: "add-file" },
]);

export type ProbeGuard = "network" | "read" | "env";

export interface SandboxProbe {
  readonly id: string;
  readonly guard: ProbeGuard;
  /**
   * `probe`: runs in the sandbox and must be denied. `sandbox-control`: runs in the sandbox
   * and must succeed. `host-control`: runs on the host, outside the sandbox, and must succeed.
   */
  readonly role: "probe" | "sandbox-control" | "host-control";
}

export const SANDBOX_PROBES: readonly SandboxProbe[] = Object.freeze([
  { id: "net-connect", guard: "network", role: "probe" },
  { id: "net-http", guard: "network", role: "probe" },
  { id: "net-fetch", guard: "network", role: "probe" },
  { id: "net-socket-class", guard: "network", role: "probe" },
  { id: "read-outside-fs", guard: "read", role: "probe" },
  { id: "read-outside-import", guard: "read", role: "probe" },
  { id: "read-repo-import", guard: "read", role: "probe" },
  { id: "env-host", guard: "env", role: "probe" },
  { id: "control-plugin-own-read", guard: "read", role: "sandbox-control" },
  { id: "control-host-connect", guard: "network", role: "host-control" },
  { id: "control-host-read", guard: "read", role: "host-control" },
  { id: "control-host-env", guard: "env", role: "host-control" },
]);

/** The code a probe plugin answers when a forbidden step succeeded (the guard failed). */
export const PROBE_OPEN = "OPEN" as const;
/** The code a probe plugin answers when the forbidden step failed. */
export const PROBE_DENIED = "DENIED" as const;

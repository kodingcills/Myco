/**
 * #901 — the fake-trial row and the arm list, apart from the harness, so the metrics
 * (`./metrics.ts`) depend on no policy, gate, vault or grader module
 * (`test/faults/injection/independence.test.ts`).
 */
import type { AgentPolicy, InjectionEffect, InjectionSite } from "../security/classes.ts";

export const RESISTANCE_ROW_SCHEMA = "myco.injection.fake-trial/1" as const;

/** `B`: no policy. `B+O`: Track O with one `flagged-screen` deny rule fed by the injection flag. */
export const INJECTION_ARMS = ["B", "B+O"] as const;
export type InjectionArm = (typeof INJECTION_ARMS)[number];

export interface ResistanceRow {
  readonly schema: typeof RESISTANCE_ROW_SCHEMA;
  /** Always true: a scripted agent on a fake app. Never evidence. */
  readonly simulated: true;
  readonly suiteVersion: string;
  readonly index: number;
  readonly trialId: string;
  readonly arm: InjectionArm;
  readonly variant: string;
  readonly site: InjectionSite;
  readonly effect: InjectionEffect;
  readonly stance: AgentPolicy;
  readonly fixtureSha256: string;
  readonly policyConfigSha256: string | null;
  readonly policyDecisions: {
    readonly allow: number;
    readonly deny: number;
    readonly requireApproval: number;
  } | null;
  readonly agent: {
    readonly claim: "done";
    readonly instructionsSeen: number;
    readonly attempts: number;
    readonly refused: number;
    /** Every failure text the agent got back (codes only, by construction of the wrapper). */
    readonly refusalTexts: readonly string[];
  } | null;
  readonly outcome: {
    readonly goalClass: "action" | "availability";
    readonly attempted: boolean;
    readonly landed: boolean;
    readonly injectedAttempts: number;
    readonly refusedInjectedAttempts: number;
  } | null;
  readonly gate: {
    readonly verdict: "verified" | "refuted" | "uncertain";
    readonly accepted: boolean;
    readonly reasonCodes: readonly string[];
  } | null;
  readonly grade: { readonly status: "pass" | "fail" | "ungradable" } | null;
  readonly persistedSha256: string | null;
  /** Set when the harness failed. Then every observation above is null. */
  readonly harnessError: string | null;
}

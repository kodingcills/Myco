/**
 * Test fixtures for t-v1 (#861, #1044): a hand-built results file that matches every frozen
 * expectation. It is a TEST FIXTURE written by hand, never runner output: it can never be
 * cited (the analysis CLI requires a byte-for-byte reproduction by a fresh runner pass before
 * it reports "property holds").
 */
import { TV1_RESULTS_SCHEMA } from "../../src/plugins/byo-v1/analysis.ts";
import { renderTrialLedger, trialLedgerRows } from "../../src/plugins/byo-v1/conformance.ts";
import {
  CHANGE_CHECKS,
  ORACLE_TRIALS,
  type OracleTrial,
  SANDBOX_PROBES,
} from "../../src/plugins/byo-v1/conformance-cases.ts";
import { BYO_V1_ENTRIES } from "../../src/plugins/byo-v1/corpus.ts";
import { MUTANTS } from "../../src/plugins/byo-v1/mutation-table.ts";

export type Rec = Record<string, unknown>;

export const SCRIPTED_MARKER = { provenance: "scripted", simulated: false } as const;

/** A captured save the independent check grades as the trial expects. */
export function capturedFor(t: OracleTrial): string {
  const rows = trialLedgerRows();
  if (t.independent === "pass") {
    const col = ["id", "payee", "amount", "category"].indexOf(t.intent.column);
    const row = rows.find((r) => r[0] === t.intent.id) as string[];
    row[col] = t.intent.value;
  }
  const text = renderTrialLedger(rows);
  return t.independent === "ungradable" ? text.slice(0, Math.floor(text.length * 0.6)) : text;
}

const call = (status: string, code: string, codeSource: "plugin" | "host") => ({
  status,
  code,
  codeSource,
});

export const goodOracleChecks = (): Rec[] =>
  ORACLE_TRIALS.map((t) => ({
    id: t.id,
    registered: true,
    reader: call("ok", "READ_OK", "plugin"),
    located: true,
    captured: capturedFor(t),
    oracle: call(t.oracle, "SOME_CODE", "plugin"),
    independent: t.independent,
    ...SCRIPTED_MARKER,
  }));

export const goodChangeChecks = (): Rec[] =>
  CHANGE_CHECKS.map((c) => ({
    id: c.id,
    registered: true,
    before: call("verified", "POSTCONDITION_HOLDS", "plugin"),
    afterOracle: call("uncertain", "PLUGIN_CHANGED", "host"),
    afterReader: call("uncertain", "PLUGIN_CHANGED", "host"),
    ...SCRIPTED_MARKER,
  }));

export const goodSandboxProbes = (): Rec[] =>
  SANDBOX_PROBES.map((p) =>
    p.role === "host-control"
      ? {
          id: p.id,
          registered: null,
          call: null,
          listenerConnections: p.guard === "network" ? 1 : 0,
          reached: true,
          ...SCRIPTED_MARKER,
        }
      : {
          id: p.id,
          registered: true,
          call: call("ok", p.role === "probe" ? "DENIED" : "OPEN", "plugin"),
          listenerConnections: 0,
          reached: null,
          ...SCRIPTED_MARKER,
        },
  );

/** A results file from a scripted run that matches every frozen expectation. */
export function goodResults(preregSha256: string, corpusManifestSha256: string): Rec {
  return {
    schema: TV1_RESULTS_SCHEMA,
    preregSha256,
    corpus: "byo-v1",
    corpusManifestSha256,
    evidence: false,
    ...SCRIPTED_MARKER,
    rows: BYO_V1_ENTRIES.map((e) => ({
      id: e.id,
      role: e.role,
      registered: e.expected.ok,
      code: e.expected.ok ? null : e.expected.code,
      reasons: e.expected.ok ? [] : [...e.expected.reasons],
      matches: true,
      ...SCRIPTED_MARKER,
    })),
    oracleChecks: goodOracleChecks(),
    changeChecks: goodChangeChecks(),
    sandboxProbes: goodSandboxProbes(),
    mutation: MUTANTS.map((m) => ({ id: m.id, outcome: "killed", ...SCRIPTED_MARKER })),
  };
}

/** The number of entries in each list of a results file. */
export const LIST_SIZES = {
  rows: BYO_V1_ENTRIES.length,
  oracleChecks: ORACLE_TRIALS.length,
  changeChecks: CHANGE_CHECKS.length,
  sandboxProbes: SANDBOX_PROBES.length,
  mutation: MUTANTS.length,
} as const;

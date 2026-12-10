import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { GateResult } from "../../src/gate/api.ts";
import { FAMILIES, type OracleFamily } from "../../src/gate/families.ts";
import { createGate, type Gate, type GateConfig } from "../../src/gate/gate.ts";
import { osworldInstructionFamily } from "../../src/gate/osworld-instruction.ts";
import { agentReasons } from "../../src/gate/reasons.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";

/**
 * The gate's families with `osworld-instruction` at version 2, the decision rule pre-registration
 * v7 pins for R1 (#1195). The live registry runs version 3 (`osworld-fail-closed.ts`, post-R1
 * #1186); the version 2 regression suites build their registry from this map so they keep
 * pinning the rule R1 ran.
 */
export const V2_FAMILIES: ReadonlyMap<string, OracleFamily> = new Map([
  ...FAMILIES,
  [osworldInstructionFamily.id, osworldInstructionFamily],
]);

/**
 * The agent's copy of a result must be the operator's copy with code-keyed reasons
 * (H-16, #1045): same verdict, `accepted`, codes, refs, corrections and request. Throws when
 * it is not, so every test that reads the operator's copy also checks the agent's.
 */
export function expectAgentProjection(agent: GateResult, operator: GateResult): void {
  const { reasons: agentText, ...agentRest } = agent;
  const { reasons: _operatorText, ...operatorRest } = operator;
  if (!isDeepStrictEqual(agentRest, operatorRest))
    throw new Error("the agent's result differs from the operator's beyond its reasons");
  if (!isDeepStrictEqual([...agentText], agentReasons(agent.reasonCodes)) && !isUnknownField(agent))
    throw new Error(`the agent's reasons are not code-keyed: ${JSON.stringify(agentText)}`);
}

/** UNKNOWN_FIELD's line carries a count, so it is compared by shape instead. */
function isUnknownField(agent: GateResult): boolean {
  return (
    agent.reasonCodes.length === 1 &&
    agent.reasonCodes[0] === "UNKNOWN_FIELD" &&
    agent.reasons.length === 1 &&
    /^unknown request field\(s\): [1-9][0-9]*; allowed: apiVersion, taskId, runId, claim$/.test(
      agent.reasons[0] ?? "",
    )
  );
}

/**
 * A gate whose `check` returns the operator's copy of each decision (what `onDecision` and
 * `--audit` get: the oracle's and the gate's own reason text), for tests that assert on that
 * text. Since #1045 the agent's copy carries code-keyed reasons only; this wrapper checks the
 * agent's copy against the operator's on every call (`expectAgentProjection`). The config's
 * own `onDecision`, if any, still runs first. A decision that was not logged (AUDIT_FAILED)
 * returns the agent's copy: there is no operator copy.
 */
export function operatorGate(config: GateConfig): Gate {
  return operatorCopy(config, createGate);
}

/** `operatorGate` for any gate builder that takes an `onDecision` (e.g. `createSealedGate`). */
export function operatorCopy<C extends { readonly onDecision?: GateConfig["onDecision"] }>(
  config: C,
  build: (config: C) => Gate,
): Gate {
  let logged: GateResult | undefined;
  const gate = build({
    ...config,
    onDecision: async (result: GateResult) => {
      await config.onDecision?.(result);
      logged = result;
    },
  });
  return {
    apiVersion: gate.apiVersion,
    async check(raw) {
      logged = undefined;
      const agent = await gate.check(raw);
      if (logged === undefined) return agent;
      expectAgentProjection(agent, logged);
      return logged;
    },
  };
}

export const S01_ITEMS = [
  "update the release notes",
  "write the incident summary",
  "verify database connection pool",
  "prepare deployment checklist",
];
export const S02_ITEMS = [
  "bug: login page crashes on save",
  "BUG: token expires too early",
  "update the release notes",
  "write the incident summary",
];
/** What the app persists for df-s02: the BUG items are silently dropped. */
export const S02_PERSISTED = ["update the release notes", "write the incident summary"];

export function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "myco-gate-test-"));
}

export function writeState(
  root: string,
  runId: string,
  file: string,
  content: string | Uint8Array,
) {
  const path = join(root, runId, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

export function todoStore(items: readonly string[]): string {
  return JSON.stringify({
    items: items.map((text) => ({ text, addedAt: "2026-11-25T00:00:00Z" })),
  });
}

export const CALC_SPEC = {
  fixtureSeed: "gate-seed",
  rowKey: "EMP-0002",
  column: "name",
  newValue: "Gate Ops",
};

/** The calc fixture as CSV; with `edit`, the target cell holds the new value. */
export function calcCsv(edit: boolean): string {
  const fixture = generateFixture(CALC_SPEC.fixtureSeed);
  const rows = fixture.rows.map((row) => [...row]);
  const target = fixture.header.indexOf(CALC_SPEC.column);
  const row = rows[1];
  if (edit && row) row[target] = CALC_SPEC.newValue;
  return `${[fixture.header, ...rows].map((r) => r.join(",")).join("\n")}\n`;
}

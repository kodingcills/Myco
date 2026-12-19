/**
 * #1311 part A: the one check that an events file ends as its trace says. Shared by every test
 * that runs `myco plan run --events`, on every ending, so a `run-ended` line that differs from
 * the trace in any field fails the same way whichever route or exit produced it.
 *
 * It reads nothing from the exit itself: `exit`, `outcome`, `refusal` and `verified` are taken
 * from the trace as written, so it holds for any exit, a refusal at any stage (including a
 * harness halt with a stage this file has never seen) and an outcome of any kind.
 */
import { existsSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import { RUN_EVENTS_SCHEMA } from "../../src/planner/events.ts";

export type RunEventLine = Record<string, unknown> & { seq: number; kind: string; runId: string };

/** The events written so far. Each line must be whole JSON; a torn line fails the test. */
export function readEventLines(path: string): RunEventLine[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  if (text === "") return [];
  expect(text.endsWith("\n")).toBe(true);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as RunEventLine);
}

/** The fields of a trace this check reads. */
export interface TraceEnd {
  readonly runId: unknown;
  readonly exit: unknown;
  readonly outcome: unknown;
  readonly refusal: unknown;
  readonly verified: unknown;
}

/** Exact sorted key set allowed on each event kind: pins "no timestamp and no host path" on every route. */
const EXPECTED_KEYS: Readonly<Record<string, readonly string[]>> = {
  "run-started": ["approval", "kind", "runId", "schema", "seq", "source"],
  "plan-approved": ["kind", "runId", "seq", "steps"],
  "step-started": ["kind", "round", "runId", "seq", "stepId"],
  "step-decided": [
    "accepted",
    "kind",
    "reasonCodes",
    "round",
    "runId",
    "seq",
    "stepId",
    "unlocked",
    "verdict",
  ],
  "run-ended": ["exit", "kind", "outcome", "refusal", "runId", "seq", "verified"],
};

/**
 * The file is well formed (`seq` 0, 1, 2, … with no gap, every line this run's with the exact
 * key set of its kind, `run-started` first with the schema), holds exactly one `run-ended`,
 * and that line is the last one and is deep-equal to `{seq, runId, kind, exit, outcome,
 * refusal, verified}` from the trace.
 */
export function expectRunEndedEqualsTrace(events: readonly RunEventLine[], trace: TraceEnd) {
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  for (const e of events) {
    expect(e.runId).toBe(trace.runId);
    const keys = EXPECTED_KEYS[e.kind];
    expect(keys, `unexpected event kind: ${e.kind}`).toBeDefined();
    expect(Object.keys(e).sort()).toEqual(keys);
  }
  expect(events[0]).toMatchObject({ schema: RUN_EVENTS_SCHEMA, kind: "run-started" });
  expect(events.filter((e) => e.kind === "run-ended")).toHaveLength(1);
  expect(events.at(-1)).toEqual({
    seq: events.length - 1,
    runId: trace.runId,
    kind: "run-ended",
    exit: trace.exit,
    outcome: trace.outcome,
    refusal: trace.refusal,
    verified: trace.verified,
  });
}

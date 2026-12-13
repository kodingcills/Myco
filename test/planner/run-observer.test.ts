/**
 * #1311 part A: `runPlan`'s observer only watches. Whatever it does (throws in either hook,
 * returns a promise that rejects, or tries to edit the round it is given, now or later), the
 * run's outcome, trace and verified list are exactly those of the same run with no observer.
 * Every run here goes through the real gate against a scripted mock agent.
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { fileEvidenceReader } from "../../src/gate/gate.ts";
import { PLAN_SCHEMA, type Plan, parsePlan } from "../../src/planner/plan.ts";
import {
  approvePlan,
  type DoneCheckApprover,
  planGate,
  type RoundTrace,
  type RunObserver,
  type RunResult,
  runPlan,
} from "../../src/planner/run.ts";
import { tempRoot, writeState } from "../gate/helpers.ts";
import { type MockAction, scriptedAgent } from "./mock-agent.ts";

const RUN_ID = "run-1";
const DIAMOND_ORDER = ["root", "m-right", "z-left", "sink"];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const stateFile = (id: string) => `${id}.json`;
const itemsFor = (id: string) => [`item-${id}`];

function diamond(): Plan {
  const step = (id: string, dependsOn: string[]) => ({
    id,
    instruction: `add ${itemsFor(id).join(", ")} to the list`,
    dependsOn,
    doneCheck: { family: "todo-items", stateFile: stateFile(id), spec: { items: itemsFor(id) } },
  });
  const parsed = parsePlan(
    JSON.stringify({
      schema: PLAN_SCHEMA,
      steps: [
        step("root", []),
        step("m-right", ["root"]),
        step("z-left", ["root"]),
        step("sink", ["z-left", "m-right"]),
      ],
    }),
  );
  if (!parsed.ok) throw new Error(`diamond does not parse: ${parsed.code}`);
  return parsed.plan;
}

const approveAll: DoneCheckApprover = { review: () => ({ approved: true }) };

/** Run the diamond on a fresh evidence root, with or without an observer. */
async function runDiamond(
  overrides: Record<string, MockAction>,
  observer?: RunObserver,
  maxRounds = 4,
): Promise<RunResult> {
  const root = tempRoot();
  roots.push(root);
  for (const id of DIAMOND_ORDER)
    writeState(root, RUN_ID, stateFile(id), JSON.stringify({ items: [] }));
  const approved = await approvePlan(diamond(), approveAll);
  if (!approved.ok) throw new Error(`approval refused: ${approved.code}`);
  const script = Object.fromEntries(
    DIAMOND_ORDER.map((id) => [
      id,
      {
        stateFile: stateFile(id),
        action: overrides[id] ?? ({ kind: "right", items: itemsFor(id) } as MockAction),
      },
    ]),
  );
  return runPlan(approved.plan, {
    agent: scriptedAgent(root, RUN_ID, script),
    gate: planGate({ tasks: approved.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
    maxRounds,
    runId: RUN_ID,
    ...(observer === undefined ? {} : { observer }),
  });
}

/** A plain-data snapshot, so a later edit to a shared object would show as a difference. */
const snapshot = (result: RunResult) => JSON.parse(JSON.stringify(result)) as unknown;

const SCENARIOS: ReadonlyArray<{
  name: string;
  overrides: Record<string, MockAction>;
  maxRounds?: number;
  outcome: string;
}> = [
  { name: "all verified", overrides: {}, outcome: "ALL_VERIFIED" },
  {
    name: "m-right refuted",
    overrides: { "m-right": { kind: "claim-only" } },
    outcome: "STEP_REFUTED",
  },
  {
    name: "z-left uncertain",
    overrides: { "z-left": { kind: "corrupt" } },
    outcome: "STEP_UNCERTAIN",
  },
  { name: "round limit", overrides: {}, maxRounds: 2, outcome: "ROUND_LIMIT" },
];

/** Tries to turn every round it sees into a verified, unlocked one, now and after the run. */
function mutatingObserver(kept: RoundTrace[]): RunObserver {
  const forge = (round: RoundTrace) => {
    const r = round as { -readonly [K in keyof RoundTrace]: RoundTrace[K] };
    try {
      r.verdict = "verified";
    } catch {}
    try {
      r.accepted = true;
    } catch {}
    try {
      r.unlocked = true;
    } catch {}
    try {
      (r.reasonCodes as string[]).splice(0, Infinity, "ORACLE_PASS");
    } catch {}
    try {
      r.reasonCodes = ["ORACLE_PASS"];
    } catch {}
  };
  return {
    stepStarted: () => {},
    roundDecided: (round) => {
      kept.push(round);
      forge(round);
    },
  };
}

const OBSERVERS: ReadonlyArray<{ name: string; make: () => RunObserver }> = [
  {
    name: "stepStarted throws",
    make: () => ({
      stepStarted: () => {
        throw new Error("observer broke");
      },
      roundDecided: () => {},
    }),
  },
  {
    name: "roundDecided throws",
    make: () => ({
      stepStarted: () => {},
      roundDecided: () => {
        throw new Error("observer broke");
      },
    }),
  },
  {
    name: "both hooks throw a non-Error",
    make: () => ({
      stepStarted: () => {
        throw "nope";
      },
      roundDecided: () => {
        throw undefined;
      },
    }),
  },
  {
    name: "async stepStarted rejects",
    make: () => ({
      stepStarted: async () => {
        throw new Error("observer rejected");
      },
      roundDecided: () => {},
    }),
  },
  {
    name: "async roundDecided rejects",
    make: () => ({
      stepStarted: () => {},
      roundDecided: async () => {
        throw new Error("observer rejected");
      },
    }),
  },
  { name: "mutates the round it is given", make: () => mutatingObserver([]) },
];

describe("#1311 A: the run observer only watches", () => {
  for (const scenario of SCENARIOS) {
    for (const observer of OBSERVERS) {
      it(`${scenario.name}, observer ${observer.name}: the result equals the run without an observer`, async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
          const baseline = await runDiamond(scenario.overrides, undefined, scenario.maxRounds);
          expect(baseline.outcome.kind).toBe(scenario.outcome);
          const watched = await runDiamond(scenario.overrides, observer.make(), scenario.maxRounds);
          expect(snapshot(watched)).toEqual(snapshot(baseline));
          // Let any rejection the run left behind surface before checking.
          await new Promise((done) => setImmediate(done));
          await new Promise((done) => setImmediate(done));
          expect(unhandled).toEqual([]);
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
      });
    }
  }

  it("a round kept by the observer and edited after the run ends changes nothing in the result", async () => {
    const overrides: Record<string, MockAction> = { "m-right": { kind: "claim-only" } };
    const baseline = snapshot(await runDiamond(overrides));
    const kept: RoundTrace[] = [];
    const watched = await runDiamond(overrides, mutatingObserver(kept));
    expect(kept.length).toBeGreaterThan(0);
    const forge = mutatingObserver([]);
    for (const round of kept) forge.roundDecided(round);
    expect(snapshot(watched)).toEqual(baseline);
    expect(watched.trace[1]).toMatchObject({
      stepId: "m-right",
      verdict: "refuted",
      accepted: false,
      unlocked: false,
    });
  });

  it("the observer is told each round, with the values the trace records", async () => {
    const started: Array<[number, string]> = [];
    const decided: RoundTrace[] = [];
    const result = await runDiamond(
      { "z-left": { kind: "corrupt" } },
      {
        stepStarted: (round, stepId) => {
          started.push([round, stepId]);
        },
        roundDecided: (round) => {
          decided.push(JSON.parse(JSON.stringify(round)) as RoundTrace);
        },
      },
    );
    expect(started).toEqual(result.trace.map((r) => [r.round, r.stepId]));
    expect(decided).toEqual(JSON.parse(JSON.stringify(result.trace)));
  });

  it("an observer that never settles does not hold the run", async () => {
    const result = await runDiamond(
      {},
      {
        stepStarted: () => new Promise<void>(() => {}),
        roundDecided: () => new Promise<void>(() => {}),
      },
    );
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });
});

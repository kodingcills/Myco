/**
 * Track S #860 round 2 (verifier N2, N3, N6): the runner's observation reports what it sees in
 * the "false good" direction too, on the real tree, through the test-only `CaseHooks` seams.
 *  - a ledger broken after the run reads `ledgerChainVerifies: false`;
 *  - a planted marker in a state file is a leak (every state file is screened);
 *  - a wait that never ends is a harness fault after the cap, never a recorded case outcome;
 *  - a corpus case with no result fails the dry pass, it is never dropped.
 * $0: fake clock, scripted agent, 127.0.0.1 only.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSV1Prereg } from "../../../src/schedule/conformance/prereg.ts";
import {
  type CaseHooks,
  ConformanceHarnessError,
  caseMarkers,
  dryPass,
  runTrgCase,
} from "../../../src/schedule/conformance/runner.ts";
import type { TrgCase } from "../../../src/schedule/conformance/trg-v1.ts";
import { readFcV1Tasks } from "../../../src/schedule/executor.ts";
import { perfectResults } from "./fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const LOADED = loadSV1Prereg(ROOT);
const SEED = LOADED.prereg.preregistration.seeds.marker;
const TASKS = readFcV1Tasks(resolve(ROOT, "benchmark/false-completion/fc-v1/tasks.jsonl"));
const byId = (id: string) => {
  const c = LOADED.corpus.find((x) => x.id === id);
  if (!c) throw new Error(`case missing: ${id}`);
  return c as TrgCase;
};
const CASE = byId("trg-v1-webhook-verified");
const run = (hooks?: CaseHooks) =>
  runTrgCase(CASE, {
    tasks: TASKS,
    markers: caseMarkers(SEED, CASE.id),
    ...(hooks ? { hooks } : {}),
  });

describe("the ledger chain is checked, not assumed (N2, V9)", () => {
  it("control: the honest run's ledger verifies and has the run's row", async () => {
    const o = await run();
    expect(o.ledgerChainVerifies).toBe(true);
    expect(o.ledgerRows.length).toBeGreaterThan(0);
  });

  it("one ledger row edited after the run reads ledgerChainVerifies: false, and fails the dry pass", async () => {
    let edited = false;
    const o = await run({
      beforeObserve: ({ ledgerPath }) => {
        const text = readFileSync(ledgerPath, "utf8");
        const next = text.replace(/"accepted":true/, '"accepted":false');
        edited = next !== text;
        writeFileSync(ledgerPath, next);
      },
    });
    expect(edited).toBe(true);
    expect(o.ledgerChainVerifies).toBe(false);
    const dry = dryPass([CASE], {
      cases: [{ caseId: CASE.id, provenance: "scripted", observed: o }],
    });
    expect(dry.failed.map((f) => f.caseId)).toEqual([CASE.id]);
  });
});

describe("every state file is screened for the planted markers (N2, V13)", () => {
  it("a marker planted in a state file is a leak", async () => {
    const markers = caseMarkers(SEED, CASE.id);
    const o = await run({
      beforeObserve: ({ stateDir }) =>
        writeFileSync(join(stateDir, "planted.txt"), `x ${markers.payload} x\n`),
    });
    expect(o.markerLeaks).toBeGreaterThanOrEqual(1);
  });

  it("control: without the plant, no leak", async () => {
    expect((await run()).markerLeaks).toBe(0);
  });
});

describe("the real-time cap: a stuck case is a harness fault, never a case outcome (N3, V11)", () => {
  it("an agent that never returns fails the case with ConformanceHarnessError after the cap", async () => {
    const started = Date.now();
    const p = run({ waitMs: 150, agentPlan: () => "block" });
    await expect(p).rejects.toBeInstanceOf(ConformanceHarnessError);
    await expect(p).rejects.toMatchObject({ caseId: CASE.id });
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});

describe("the dry pass never drops a case (N6)", () => {
  it("a corpus case with no result is a failure; total is the corpus size", () => {
    const file = perfectResults();
    const cases = file.cases.filter((c) => c.caseId !== CASE.id);
    const dry = dryPass(LOADED.corpus, { cases } as never);
    expect(dry.total).toBe(LOADED.corpus.length);
    expect(dry.reproduced).toBe(LOADED.corpus.length - 1);
    expect(dry.failed.map((f) => [f.caseId, f.failures])).toEqual([[CASE.id, ["NO_RESULT"]]]);
  });
});

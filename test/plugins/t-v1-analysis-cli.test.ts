/**
 * The t-v1 analysis CLI's reproduction gate (#985, #1044): a results file reads
 * "property holds" only when a fresh conformance pass reproduces its bytes exactly.
 *
 * The analysis and the runner are replaced here (the real pass runs the mutation proof, which
 * edits src/plugins in place): `analyzeTV1` reports "property holds" or "not shown" as each
 * test needs, and `runTV1Conformance` returns a fixed "fresh" pass. `reproduces` and the CLI
 * itself are the real code.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupPlugins, tempDir } from "./helpers.ts";

const state = vi.hoisted(() => ({
  verdict: "property holds" as "property holds" | "not shown",
  fresh: { schema: "myco.plugins.t-v1-results/1", rows: [1, 2, 3] } as unknown,
  freshCalls: 0,
  malformedProof: false,
}));

vi.mock("../../src/plugins/byo-v1/analysis.ts", () => ({
  analyzeTV1: () => ({ verdict: state.verdict, codes: [], evidence: false }),
}));

vi.mock("../../src/plugins/byo-v1/conformance.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/plugins/byo-v1/conformance.ts")>();
  return {
    ...real,
    runTV1Conformance: async () => {
      state.freshCalls++;
      if (state.malformedProof) {
        const { MUTANTS } = await import("../../src/plugins/byo-v1/mutation-table.ts");
        real.mutationRows([null, ...MUTANTS.slice(1).map(({ id }) => ({ id, outcome: "killed" }))]);
      }
      return state.fresh;
    },
  };
});

const { main } = await import("../../scripts/t-v2-analysis.ts");
const { serializeTV1Results } = await import("../../src/plugins/byo-v1/conformance.ts");

afterAll(cleanupPlugins);

let out: string[] = [];
beforeEach(() => {
  out = [];
  state.verdict = "property holds";
  state.freshCalls = 0;
  state.malformedProof = false;
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

function resultsFile(text: string): string {
  const path = join(tempDir("myco-t-v1-cli-gate-"), "results.json");
  writeFileSync(path, text);
  return path;
}
const freshText = () => serializeTV1Results(state.fresh as never);

describe("t-v1 analysis CLI: 'property holds' only for a file a fresh pass reproduces", () => {
  it("a file byte-identical to the fresh pass: exit 0, the report is printed", async () => {
    expect(await main(["--results", resultsFile(freshText())])).toBe(0);
    expect(state.freshCalls).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({ verdict: "property holds" });
  });

  it.each([
    ["one byte added", (t: string) => `${t} `],
    ["the same data, compact", (t: string) => JSON.stringify(JSON.parse(t))],
    ["one value changed", (t: string) => t.replace("3", "4")],
  ])("%s: refused RESULTS_NOT_REPRODUCED (exit 2)", async (_, change) => {
    expect(await main(["--results", resultsFile(change(freshText()))])).toBe(2);
    expect(state.freshCalls).toBe(1);
    expect(JSON.parse(out.join(""))).toEqual({ refused: "RESULTS_NOT_REPRODUCED" });
  });

  it("a harness fault in the fresh pass: exit 2, never 'property holds'", async () => {
    state.malformedProof = true;
    expect(await main(["--results", resultsFile(freshText())])).toBe(2);
    expect(JSON.parse(out.join(""))).toEqual({ harnessFault: "mutation: PROOF_OUTPUT_INVALID" });
    expect(out.join("")).not.toContain("property holds");
  });

  it("'not shown' needs no fresh pass: exit 1", async () => {
    state.verdict = "not shown";
    expect(await main(["--results", resultsFile("{}")])).toBe(1);
    expect(state.freshCalls).toBe(0);
  });

  it("any argument but --results <path>: exit 64, nothing run", async () => {
    for (const args of [[], ["--results"], ["--results", "x", "--skip-reproduction"]])
      expect(await main(args)).toBe(64);
    expect(state.freshCalls).toBe(0);
  });
});

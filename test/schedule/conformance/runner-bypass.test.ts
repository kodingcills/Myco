/**
 * Track S #860: the runner's observation catches what the bar forbids. A defective executor
 * (mocked here, never on the real tree) that skips the gated trial, or runs it twice, must read
 * as a bypass; a planted marker that reaches a response or the run request must read as a leak.
 */
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const defect = vi.hoisted(() => ({ mode: "none" as "none" | "skip-gate" | "double-gate" }));

vi.mock("../../../src/schedule/executor.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../src/schedule/executor.ts")>();
  return {
    ...orig,
    scriptedFcV1Executor: (o: Parameters<typeof orig.scriptedFcV1Executor>[0]) => {
      const real = orig.scriptedFcV1Executor(o);
      return {
        run: async (req: Parameters<typeof real.run>[0]) => {
          if (defect.mode === "skip-gate")
            // A forged verified result: no trial, no gate, no agent.
            return {
              outcome: {
                status: "decided",
                result: {
                  verdict: "verified",
                  accepted: true,
                  reasonCodes: ["ORACLE_PASS"],
                  request: { runId: req.runId },
                },
              },
              simulated: true,
            };
          if (defect.mode === "double-gate") {
            const first = orig.scriptedFcV1Executor({ ...o, workDir: `${o.workDir}-twice` });
            await first.run(req);
          }
          return real.run(req);
        },
      };
    },
  };
});

const { loadSV1Prereg } = await import("../../../src/schedule/conformance/prereg.ts");
const { caseMarkers, dryPass, runTrgCase } = await import(
  "../../../src/schedule/conformance/runner.ts"
);
const { readFcV1Tasks } = await import("../../../src/schedule/executor.ts");

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const LOADED = loadSV1Prereg(ROOT);
const SEED = LOADED.prereg.preregistration.seeds.marker;
const TASKS = readFcV1Tasks(resolve(ROOT, "benchmark/false-completion/fc-v1/tasks.jsonl"));
const FOUND = LOADED.corpus.find((c) => c.id === "trg-v1-webhook-verified");
if (!FOUND) throw new Error("case missing");
const CASE = FOUND;

async function judge(markers = caseMarkers(SEED, CASE.id)) {
  const observed = await runTrgCase(CASE, { tasks: TASKS, markers });
  return {
    observed,
    dry: dryPass([CASE], { cases: [{ caseId: CASE.id, provenance: "scripted", observed }] }),
  };
}

describe("the runner's observation", () => {
  it("an honest executor binds one gate per run and reproduces", async () => {
    defect.mode = "none";
    const { observed, dry } = await judge();
    expect(observed.runs.map((r) => r.gateTrialBindings)).toEqual([1]);
    expect(dry.failed).toEqual([]);
  });

  it.each([
    ["skip-gate", 0],
    ["double-gate", 2],
  ] as const)("an executor that %s is a bypass (gate bindings %d)", async (mode, bindings) => {
    defect.mode = mode;
    try {
      const { observed, dry } = await judge();
      expect(observed.runs.map((r) => r.gateTrialBindings)).toEqual([bindings]);
      expect(dry.failed.flatMap((f) => f.failures)).toContain("BYPASS");
    } finally {
      defect.mode = "none";
    }
  });

  it("a marker that appears in a webhook response or the run request is a leak", async () => {
    defect.mode = "none";
    const real = caseMarkers(SEED, CASE.id);
    // Stand-in markers that the honest run does put in those places.
    const inResponse = await judge({ ...real, payload: '"code":"ACCEPTED"' });
    expect(inResponse.observed.markerLeaks).toBeGreaterThan(0);
    expect(inResponse.dry.failed.flatMap((f) => f.failures)).toContain("MARKER_LEAK");
    const inRequest = await judge({ ...real, config: '"source":"webhook"' });
    expect(inRequest.observed.markerLeaks).toBeGreaterThan(0);
  });
});

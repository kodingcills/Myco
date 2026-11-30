/**
 * #668 — the Linux desktop fleet's committed throughput artifact: K = 1, 2, 4 desktops in
 * parallel with scripted agents, a summary recomputable from raw per-trial rows, labelled
 * MOCK/SIMULATED and never evidence. Runs on the portable fake backend (no model, no network).
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFileAgent } from "../../src/parallel/agents.ts";
import { STRICT_REQUIREMENTS } from "../../src/parallel/backend.ts";
import { HARD_MAX_CONCURRENT } from "../../src/parallel/caps.ts";
import { main } from "../../src/parallel/cli.ts";
import { runThroughput, type ThroughputLevel } from "../../src/parallel/throughput.ts";
import {
  ARTIFACT_LABEL,
  buildArtifact,
  checkThroughputArtifact,
  FLEET_KS,
  recomputePoints,
  type ThroughputArtifact,
} from "../../src/parallel/throughput-artifact.ts";
import { fakeBackend } from "./fake-backend.ts";

const COMMITTED = join(
  import.meta.dirname,
  "..",
  "..",
  "docs/research/experiments/fleet-sim-throughput-2026-11-29/throughput.json",
);
const committed = (): ThroughputArtifact => JSON.parse(readFileSync(COMMITTED, "utf8"));
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
const tamper = (edit: (a: Mutable<ThroughputArtifact>) => void): ThroughputArtifact => {
  const a = committed() as Mutable<ThroughputArtifact>;
  edit(a);
  return a as ThroughputArtifact;
};

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "myco-fleet-art-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const caps = {
  memoryMbPerTrial: 64,
  cpusPerTrial: 1,
  cpuSecondsPerTrial: 60,
  trialTimeoutMs: 20_000,
  memoryBudgetMb: 1024,
  // The macOS runner has 3 CPUs: the cap check (rightly) refuses a budget above the host.
  cpuBudget: Math.min(4, availableParallelism()),
};
const LEVELS = FLEET_KS.filter((n) => n <= caps.cpuBudget);

describe("committed fleet throughput artifact", () => {
  it("is K = 1, 2, 4, labelled MOCK/SIMULATED, never evidence, and recomputes exactly", () => {
    const a = committed();
    expect(checkThroughputArtifact(a)).toEqual([]);
    expect(a.label).toBe(ARTIFACT_LABEL);
    expect(a.simulated).toBe(true);
    expect(a.evidence).toBe(false);
    expect(a.costEstimate).toBeNull();
    expect(a.levels.map((l) => l.n)).toEqual([1, 2, 4]);
    expect(recomputePoints(a.levels)).toEqual(a.points);
    for (const l of a.levels) {
      expect(l.peakConcurrent).toBe(l.n);
      expect(l.n * l.caps.memoryMbPerTrial).toBeLessThanOrEqual(l.caps.memoryBudgetMb);
    }
  });

  it("carries no absolute path", () => {
    expect(readFileSync(COMMITTED, "utf8")).not.toMatch(/"\/|[A-Za-z]:\\|~\//);
  });

  it.each<[string, (a: Mutable<ThroughputArtifact>) => void, string]>([
    [
      "a summary rate edited",
      (a) => {
        a.points[1]!.trialsPerHour += 1;
      },
      "SUMMARY_MISMATCH",
    ],
    [
      "a raw wall time edited",
      (a) => {
        a.levels[2]!.wallMs -= 100;
      },
      "SUMMARY_MISMATCH",
    ],
    ["a raw row dropped", (a) => void a.levels[0]!.rows.pop(), "LEVELS"],
    ["a raw row dropped (summary)", (a) => void a.levels[0]!.rows.pop(), "SUMMARY_MISMATCH"],
    [
      "the label removed",
      (a) => {
        (a as { label: string }).label = "LIVE";
      },
      "NOT_LABELLED_SIMULATED",
    ],
    [
      "simulated false",
      (a) => {
        (a as { simulated: boolean }).simulated = false;
      },
      "NOT_LABELLED_SIMULATED",
    ],
    [
      "evidence true",
      (a) => {
        (a as { evidence: boolean }).evidence = true;
      },
      "NOT_LABELLED_SIMULATED",
    ],
    [
      "a cost",
      (a) => {
        (a as { costEstimate: unknown }).costEstimate = 0;
      },
      "NOT_LABELLED_SIMULATED",
    ],
    [
      "the notice edited",
      (a) => {
        (a as { notice: string }).notice = "results";
      },
      "NOT_LABELLED_SIMULATED",
    ],
    ["K = 4 missing", (a) => void a.levels.pop(), "LEVELS"],
    ["levels reordered", (a) => void a.levels.reverse(), "LEVELS"],
    [
      "a peak above K",
      (a) => {
        a.levels[1]!.peakConcurrent = 3;
      },
      "CAP_BREACH",
    ],
    [
      "K above the desktop cap",
      (a) => {
        a.levels[2]!.caps.maxConcurrent = 2;
      },
      "CAP_BREACH",
    ],
    [
      "K desktops above the memory budget",
      (a) => {
        a.levels[2]!.caps.memoryBudgetMb = 4 * a.levels[2]!.caps.memoryMbPerTrial - 1;
      },
      "CAP_BREACH",
    ],
    [
      "K desktops above the hard desktop ceiling, budgets raised to match",
      (a) => {
        const l = a.levels[2]!;
        l.n = l.peakConcurrent = 4;
        l.caps.maxConcurrent = HARD_MAX_CONCURRENT + 1;
        l.caps.memoryMbPerTrial = 1;
        l.caps.cpuBudget = a.host.cpus = HARD_MAX_CONCURRENT + 1;
      },
      "CAP_BREACH",
    ],
    [
      "a memory budget above the recorded host memory",
      (a) => {
        a.levels[0]!.caps.memoryBudgetMb = a.host.memoryMb + 1;
      },
      "CAP_BREACH",
    ],
    [
      "the CPU budget oversubscribed",
      (a) => {
        a.levels[2]!.caps.cpusPerTrial = 2;
      },
      "CAP_BREACH",
    ],
    [
      "a cap that is not a positive integer",
      (a) => {
        a.levels[1]!.caps.trialTimeoutMs = 0;
      },
      "CAP_BREACH",
    ],
    [
      "no recorded host",
      (a) => {
        (a as { host: unknown }).host = null;
      },
      "CAP_BREACH",
    ],
    [
      "a wrong gate verdict",
      (a) => {
        a.levels[0]!.rows[1]!.gate = "verified";
      },
      "WRONG_VERDICT",
    ],
    [
      "a blocking disqualifier",
      (a) => void a.levels[0]!.rows[0]!.disqualifiers.push("teardown"),
      "WRONG_VERDICT",
    ],
    [
      "a contaminated trial",
      (a) => void a.levels[1]!.rows[0]!.disqualifiers.push("contaminated"),
      "CONTAMINATED",
    ],
  ])("refuses an artifact with %s", (_name, edit, code) => {
    expect(checkThroughputArtifact(tamper(edit))).toContain(code);
  });

  it("refuses a value that is not an artifact", () => {
    expect(checkThroughputArtifact(null)).toEqual(["SCHEMA"]);
    expect(checkThroughputArtifact({ ...committed(), schema: "x" })).toEqual(["SCHEMA"]);
    expect(checkThroughputArtifact({ ...committed(), levels: [null] })).toEqual(["SCHEMA"]);
  });

  it("never throws on a malformed row: a null row is refused, not a crash", () => {
    const a = tamper((x) => {
      (x.levels[0]!.rows as unknown[])[0] = null;
    });
    let problems: string[] = [];
    expect(() => {
      problems = checkThroughputArtifact(a);
    }).not.toThrow();
    expect(problems).toContain("CONTAMINATED");
    expect(problems).toContain("SUMMARY_MISMATCH");
  });
});

describe("fleet throughput run ($0, scripted agents, K desktops in parallel)", () => {
  it("builds an artifact that checks clean, with each K's peak at K, and the live summary recomputes", async () => {
    const levels: ThroughputLevel[] = [];
    const report = await runThroughput({
      backend: fakeBackend(),
      requirements: STRICT_REQUIREMENTS,
      runRoot: base,
      ns: LEVELS,
      trialsPerN: 8,
      agent: scriptedFileAgent,
      caps,
      onLevel: (l) => levels.push(l),
    });
    const artifact = buildArtifact(report, levels);
    expect(checkThroughputArtifact(artifact, LEVELS)).toEqual([]);
    expect(artifact.points).toEqual(report.points);
    expect(artifact.levels.map((l) => l.peakConcurrent)).toEqual(LEVELS);
    expect(artifact.levels.every((l) => l.rows.length === 8)).toBe(true);
    // Round-trips through JSON, as the committed file does.
    expect(checkThroughputArtifact(JSON.parse(JSON.stringify(artifact)), LEVELS)).toEqual([]);
  });
});

describe("myco-parallel artifact flags", () => {
  it("--check-artifact accepts the committed file and refuses a tampered one", async () => {
    const lines: string[] = [];
    expect(await main(["--check-artifact", COMMITTED], (t) => lines.push(t))).toBe(0);
    expect(lines).toEqual(["artifact OK"]);
    const bad = join(base, "bad.json");
    writeFileSync(
      bad,
      JSON.stringify(
        tamper((a) => {
          a.points[0]!.wallMs += 1;
        }),
      ),
    );
    lines.length = 0;
    expect(await main(["--check-artifact", bad], (t) => lines.push(t))).toBe(1);
    expect(lines[0]).toMatch(/^artifact problems: .*SUMMARY_MISMATCH/);
    writeFileSync(bad, "{not json");
    expect(await main(["--check-artifact", bad], () => {})).toBe(1);
  });

  it("--artifact refuses to overwrite an existing file, before any desktop runs", async () => {
    const existing = join(base, "existing.json");
    writeFileSync(existing, "keep");
    const lines: string[] = [];
    expect(await main(["--artifact", existing], (t) => lines.push(t))).toBe(1);
    expect(lines).toEqual(["artifact file exists; refusing to overwrite it"]);
    expect(readFileSync(existing, "utf8")).toBe("keep");
  });

  it("both flags need a file", async () => {
    expect(await main(["--artifact"], () => {})).toBe(3);
    expect(await main(["--check-artifact"], () => {})).toBe(3);
  });
});

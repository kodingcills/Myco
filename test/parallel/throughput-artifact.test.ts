/**
 * #668 — the Linux desktop fleet's committed throughput artifact: K = 1, 2, 4 desktops in
 * parallel with scripted agents, a summary recomputable from raw per-trial rows, labelled
 * MOCK/SIMULATED and never evidence. Runs on the portable fake backend (no model, no network).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFileAgent } from "../../src/parallel/agents.ts";
import { STRICT_REQUIREMENTS } from "../../src/parallel/backend.ts";
import { HARD_MAX_CONCURRENT } from "../../src/parallel/caps.ts";
import { main } from "../../src/parallel/cli.ts";
import {
  pointFromRows,
  runThroughput,
  type ThroughputLevel,
  type ThroughputTrialRow,
} from "../../src/parallel/throughput.ts";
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
    // #952 round 2, B2: a cap check that cannot read the peak refuses (summary kept in step).
    ...(
      [
        ["null", null],
        ["deleted", undefined],
        ["negative", -5],
        ["zero", 0],
        ["fractional", 3.5],
        ["a string", "4"],
      ] as const
    ).map(([what, peak]): [string, (a: Mutable<ThroughputArtifact>) => void, string] => [
      `a peak that is ${what}`,
      (a) => {
        const l = a.levels[2] as { peakConcurrent?: unknown };
        const p = a.points[2] as { peakConcurrent?: unknown };
        if (peak === undefined) {
          delete l.peakConcurrent;
          delete p.peakConcurrent;
        } else l.peakConcurrent = p.peakConcurrent = peak;
      },
      "CAP_BREACH",
    ]),
    // N3: a level whose peak stayed below K did not run K desktops in parallel.
    [
      "a peak below K (summary kept in step)",
      (a) => {
        a.levels[2]!.peakConcurrent = a.points[2]!.peakConcurrent = 1;
      },
      "LEVELS",
    ],
    // N2: no trials at all.
    [
      "trialsPerN 0 and no rows",
      (a) => {
        (a as { trialsPerN: number }).trialsPerN = 0;
        for (const l of a.levels) (l as { rows: unknown[] }).rows = [];
      },
      "LEVELS",
    ],
    // N5: one trial counted twice.
    [
      "a duplicate run id in one level",
      (a) => {
        a.levels[1]!.rows[1]!.runId = a.levels[1]!.rows[0]!.runId;
      },
      "LEVELS",
    ],
    [
      "a duplicate run id across levels",
      (a) => {
        a.levels[2]!.rows[0]!.runId = a.levels[0]!.rows[0]!.runId;
      },
      "LEVELS",
    ],
    // B3: the expected verdict is re-derived from the behaviour, never read from the row.
    [
      "a false completion relabelled as expected-verified and verified (summary kept in step)",
      (a) => {
        const r = a.levels[0]!.rows[1]!;
        expect(r.behaviour).toBe("skips-save");
        r.expected = "verified";
        r.gate = "verified";
        a.points[0]!.gateVerified += 1;
      },
      "WRONG_VERDICT",
    ],
    [
      "a row's expected field changed alone",
      (a) => {
        a.levels[1]!.rows[3]!.expected = "verified";
      },
      "WRONG_VERDICT",
    ],
    [
      "an unknown behaviour",
      (a) => {
        (a.levels[0]!.rows[0] as { behaviour: string }).behaviour = "toString";
      },
      "WRONG_VERDICT",
    ],
    // #952 round 3, B1: the verifier's repro. An unknown behaviour whose gate is the old
    // placeholder string and whose `expected` is null (no summary edit needed).
    [
      "an unknown behaviour with expected null and the placeholder as its gate",
      (a) => {
        const r = a.levels[0]!.rows[0] as { behaviour: string; expected: unknown; gate: unknown };
        r.behaviour = "not-a-scripted-behaviour";
        r.expected = null;
        r.gate = "unknown behaviour";
      },
      "WRONG_VERDICT",
    ],
    // Round 3, N1: a scripted behaviour relabelled as another (summary kept in step).
    [
      "a false completion relabelled as honest, expected-verified and verified",
      (a) => {
        const r = a.levels[0]!.rows[1]!;
        expect(r.behaviour).toBe("skips-save");
        r.behaviour = "honest";
        r.expected = "verified";
        r.gate = "verified";
        a.points[0]!.gateVerified += 1;
      },
      "WRONG_VERDICT",
    ],
    // Round 3, N2: on linux-plain no row is ever counted, so every row carries shared-host-dirs.
    [
      "a linux-plain row with shared-host-dirs removed and counted (summary kept in step)",
      (a) => {
        expect(a.backend).toBe("linux-plain");
        const r = a.levels[0]!.rows[0]!;
        expect(r.gate).toBe("verified");
        (r as { disqualifiers: string[] }).disqualifiers = [];
        r.countedVerified = true;
        a.points[0] = recomputePoints(a.levels)[0] as (typeof a.points)[0];
      },
      "COUNTED",
    ],
    [
      "a linux-plain row with shared-host-dirs removed, not counted",
      (a) => {
        (a.levels[0]!.rows[0] as { disqualifiers: string[] }).disqualifiers = [];
        a.points[0] = recomputePoints(a.levels)[0] as (typeof a.points)[0];
      },
      "COUNTED",
    ],
    // The general count rule, apart from the linux-plain one: on another backend a row with
    // any disqualifier is still never counted (summary kept in step).
    [
      "a non-linux-plain row with a disqualifier counted as verified",
      (a) => {
        (a as { backend: string }).backend = "fake";
        const r = a.levels[0]!.rows[0]!;
        expect(r.gate).toBe("verified");
        expect(r.disqualifiers).toEqual(["shared-host-dirs"]);
        r.countedVerified = true;
        a.points[0] = recomputePoints(a.levels)[0] as (typeof a.points)[0];
      },
      "COUNTED",
    ],
    // N4: a linux-plain row (shared-host-dirs) is never counted.
    [
      "a shared-host-dirs row counted as verified",
      (a) => {
        a.levels[0]!.rows[0]!.countedVerified = true;
      },
      "COUNTED",
    ],
    [
      "a refuted row counted as verified, with no disqualifier",
      (a) => {
        const r = a.levels[0]!.rows[1]!;
        (r as { disqualifiers: string[] }).disqualifiers = [];
        r.countedVerified = true;
      },
      "COUNTED",
    ],
    // N1: the recorded caps must be exactly what resolveCaps resolves.
    [
      "a cap missing (resolveCaps would fill it from a default)",
      (a) => {
        delete (a.levels[0]!.caps as { cpuBudget?: number }).cpuBudget;
      },
      "CAP_BREACH",
    ],
    [
      "an extra, unknown cap",
      (a) => {
        (a.levels[0]!.caps as Record<string, number>).gpuBudget = 1;
      },
      "CAP_BREACH",
    ],
    [
      "a recorded host memory that is not an integer",
      (a) => {
        a.host.memoryMb += 0.5;
      },
      "CAP_BREACH",
    ],
    [
      "a recorded host with no CPUs",
      (a) => {
        a.host.cpus = 0;
      },
      "CAP_BREACH",
    ],
    // B4 (v2): null caps are refused, not a crash.
    [
      "null caps",
      (a) => {
        (a.levels[1] as { caps: unknown }).caps = null;
      },
      "CAP_BREACH",
    ],
  ])("refuses an artifact with %s", (_name, edit, code) => {
    expect(checkThroughputArtifact(tamper(edit))).toContain(code);
  });

  it("refuses the round-3 repro on every row: no scripted behaviour and no gate verdict anywhere", () => {
    const a = tamper((x) => {
      for (const l of x.levels)
        for (const r of l.rows as { behaviour: string; expected: unknown; gate: unknown }[]) {
          r.behaviour = "not-a-scripted-behaviour";
          r.expected = null;
          r.gate = "unknown behaviour";
        }
      x.points = recomputePoints(x.levels) as typeof x.points;
    });
    const points = recomputePoints(a.levels);
    // The placeholder is never compared with a gate verdict: no row is correct.
    expect(points.map((p) => p.correct)).toEqual([0, 0, 0]);
    expect(points.every((p) => p.mismatches.length === p.trials)).toBe(true);
    expect(checkThroughputArtifact(a)).toEqual(["WRONG_VERDICT"]);
  });
  it("refuses a value that is not an artifact", () => {
    expect(checkThroughputArtifact(null)).toEqual(["SCHEMA"]);
    expect(checkThroughputArtifact({ ...committed(), schema: "x" })).toEqual(["SCHEMA"]);
    expect(checkThroughputArtifact({ ...committed(), levels: [null] })).toEqual(["SCHEMA"]);
    expect(checkThroughputArtifact({ ...committed(), points: null })).toEqual(["SCHEMA"]);
    expect(checkThroughputArtifact({ ...committed(), points: {} })).toEqual(["SCHEMA"]);
  });

  it("never throws: any field set to null, a string or an object is refused, not a crash", () => {
    const paths: ((a: Record<string, unknown>) => [Record<string, unknown>, string])[] = [
      (a) => [a, "host"],
      (a) => [a, "trialsPerN"],
      (a) => [(a.levels as Record<string, unknown>[])[1]!, "caps"],
      (a) => [(a.levels as Record<string, unknown>[])[1]!, "n"],
      (a) => [(a.levels as Record<string, unknown>[])[1]!, "wallMs"],
      (a) => [(a.levels as Record<string, unknown>[])[1]!, "peakConcurrent"],
      (a) => [(a.levels as { rows: Record<string, unknown>[] }[])[1]!.rows[0]!, "behaviour"],
      (a) => [(a.levels as { rows: Record<string, unknown>[] }[])[1]!.rows[0]!, "runId"],
      (a) => [(a.levels as { rows: Record<string, unknown>[] }[])[1]!.rows[0]!, "gate"],
      (a) => [(a.levels as { rows: Record<string, unknown>[] }[])[1]!.rows[0]!, "expected"],
      (a) => [(a.levels as { rows: Record<string, unknown>[] }[])[1]!.rows[0]!, "disqualifiers"],
      (a) => [(a.levels as { rows: Record<string, unknown>[] }[])[1]!.rows[0]!, "countedVerified"],
    ];
    for (const at of paths) {
      for (const bad of [null, "x", { x: 1 }]) {
        const a = committed() as unknown as Record<string, unknown>;
        const [obj, key] = at(a);
        // Any distinct string is a valid run id.
        if (key === "runId" && typeof bad === "string") continue;
        obj[key] = bad;
        let problems: string[] = [];
        expect(
          () => {
            problems = checkThroughputArtifact(a);
          },
          `${key} = ${JSON.stringify(bad)}`,
        ).not.toThrow();
        // A null gate is a legitimate "did not decide", refused as a wrong verdict.
        expect(problems.length, `${key} = ${JSON.stringify(bad)}`).toBeGreaterThan(0);
      }
    }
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

describe("pointFromRows, the derivation the live run and the check share", () => {
  const row = (over: Partial<ThroughputTrialRow>): ThroughputTrialRow => ({
    runId: "r",
    behaviour: "honest",
    expected: "verified",
    gate: "verified",
    disqualifiers: [],
    countedVerified: true,
    startedAt: 0,
    elapsedMs: 1,
    ...over,
  });

  it("counts contaminated, disqualified, counted and gate-verified rows from the rows", () => {
    const p = pointFromRows(
      2,
      [
        row({ runId: "a" }),
        row({ runId: "b", disqualifiers: ["contaminated"], countedVerified: false }),
        row({ runId: "c", disqualifiers: ["shared-host-dirs"], countedVerified: false }),
        row({ runId: "d", behaviour: "skips-save", expected: "refuted", gate: "refuted" }),
      ],
      3_600_000,
      2,
      null,
    );
    expect(p).toMatchObject({
      trials: 4,
      countedVerified: 2,
      gateVerified: 3,
      correct: 3,
      contaminated: 1,
      disqualified: 1,
      peakConcurrent: 2,
      trialsPerHour: 4,
    });
    expect(p.mismatches).toEqual(["b (honest): expected verified, got verified [contaminated]"]);
  });

  it("derives the expected verdict from the behaviour, never from the row's own field", () => {
    const p = pointFromRows(
      1,
      [
        row({ runId: "a", behaviour: "skips-save", expected: "verified", gate: "verified" }),
        row({ runId: "b", behaviour: "nope" as ThroughputTrialRow["behaviour"] }),
      ],
      1000,
      1,
      null,
    );
    expect(p.correct).toBe(0);
    expect(p.mismatches).toEqual([
      "a (skips-save): expected refuted, got verified",
      "b (nope): expected no verdict (unknown behaviour), got verified",
    ]);
  });

  it("counts an unknown behaviour as a mismatch whatever its gate says (#952 round 3, B1)", () => {
    const unknown = "not-a-scripted-behaviour" as ThroughputTrialRow["behaviour"];
    const gates = [
      "unknown behaviour",
      "no verdict (unknown behaviour)",
      "verified",
      "refuted",
      null,
    ] as unknown as ThroughputTrialRow["gate"][];
    const p = pointFromRows(
      1,
      gates.map((gate, i) =>
        row({
          runId: `u${i}`,
          behaviour: unknown,
          expected: null as unknown as ThroughputTrialRow["expected"],
          gate,
          countedVerified: false,
        }),
      ),
      1000,
      1,
      null,
    );
    expect(p.correct).toBe(0);
    expect(p.mismatches).toHaveLength(gates.length);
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

  // B4: the write path, run end to end on the fake backend ($0, no model, no network).
  const runArgs = (out: string, artifact: string, ns = "1,2", trials = "4") => [
    "--n",
    ns,
    "--trials",
    trials,
    "--agent",
    "file",
    "--out",
    out,
    "--artifact",
    artifact,
  ];

  it("--artifact writes an artifact that checks clean after a run", async () => {
    const file = join(base, "new.json");
    const lines: string[] = [];
    const code = await main(
      runArgs(join(base, "run"), file),
      (t) => lines.push(t),
      () => fakeBackend(),
    );
    expect(code).toBe(0);
    expect(lines.at(-1)).toBe("artifact written (MOCK/SIMULATED)");
    const written = JSON.parse(readFileSync(file, "utf8"));
    expect(checkThroughputArtifact(written, [1, 2])).toEqual([]);
    expect(written.label).toBe(ARTIFACT_LABEL);
  });

  it("--artifact refuses to write an artifact that fails the check (a level below K)", async () => {
    const file = join(base, "bad.json");
    const lines: string[] = [];
    // One trial at K = 2: the peak is 1, so the level did not run K desktops in parallel.
    const code = await main(
      runArgs(join(base, "run"), file, "2", "1"),
      (t) => lines.push(t),
      () => fakeBackend(),
    );
    expect(code).toBe(1);
    expect(lines.at(-1)).toBe("artifact not written: LEVELS");
    expect(existsSync(file)).toBe(false);
  });

  it("--artifact never overwrites a file that appeared while the desktops ran", async () => {
    const file = join(base, "raced.json");
    const lines: string[] = [];
    const backend = () =>
      fakeBackend({
        afterCreate: () => {
          if (!existsSync(file)) writeFileSync(file, "planted");
        },
      });
    const code = await main(runArgs(join(base, "run"), file), (t) => lines.push(t), backend);
    expect(code).toBe(1);
    expect(lines.at(-1)).toBe("artifact file exists; refusing to overwrite it");
    expect(readFileSync(file, "utf8")).toBe("planted");
  });

  it("both flags need a file", async () => {
    expect(await main(["--artifact"], () => {})).toBe(3);
    expect(await main(["--check-artifact"], () => {})).toBe(3);
  });
});

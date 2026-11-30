/**
 * Cross-track (GitHub #936; lead ruling 11:3xZ atop #860, #861 and #863): for EVERY track
 * whose pre-registration adopts the shared capability-analysis guard, no simulated row ever
 * counts, and no absent, false, malformed or unknown marker makes one count.
 *
 * For each adopting track this drives the track's real analysis entry point and records what
 * it hands the shared guard (the guard module is wrapped, never replaced: every call still runs
 * the real guard). It then requires:
 *  - W1 wiring: each pack's `file` is the very results-file object the track was given, and
 *    the rows are the very row objects it was given, in order (identity, not a copy or a value
 *    the track built). A track that passed a constant "measured" file, or stamped its rows,
 *    would let a simulated file count; this is the killed mutant per path.
 *  - W2 control: a file declared measured (`simulated: false` and its provenance) whose rows
 *    all carry that provenance is counted by the guard (no diagnostic row), so W3 is not
 *    vacuous. Track S has no measured file on main (its results file must be declared
 *    simulated), so for S the control is that nothing ever counts.
 *  - W3 fail closed: for one row with an absent, `false`, malformed, unknown or disagreeing
 *    provenance, or a `simulated` marker that is not absent or exactly false, the guard
 *    counts that row as a diagnostic; for a file that is declared simulated, or whose marker
 *    or provenance is absent, false, malformed or unknown, it counts no row at all. Where the
 *    track refuses the input before it reaches the guard, the refusal itself is the outcome
 *    (never shown).
 *  - W4 real only: on a track whose measured file is `"real"`, a file and every row all
 *    `"scripted"` (which the guard alone counts) is never shown by the track.
 *  In W2 to W4 the track's own verdict is also required to be not shown.
 *
 * A pre-registration that pins the guard but has no driver here fails: a new adopting track
 * (T, C, ...) must add its path to this test.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CAPABILITY_ANALYSIS_GUARD_PATH,
  type CapabilityGuardInput,
} from "../../src/capability/analysis-guard.ts";

const calls = vi.hoisted(() => [] as unknown[]);
vi.mock("../../src/capability/analysis-guard.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/capability/analysis-guard.ts")>();
  return {
    ...real,
    guardCapabilityAnalysis: (input: CapabilityGuardInput) => {
      calls.push(input);
      return real.guardCapabilityAnalysis(input);
    },
  };
});

import { analyzeJV1, preregHash as jPreregHash } from "../../src/actions/j-v1-analysis.ts";
import {
  analyzePPack,
  type PPack,
  type PPrereg,
  preregHash as pPreregHash,
} from "../../src/benchmark/cross-app-prereg.ts";
import { guardCapabilityAnalysis as realGuard } from "../../src/capability/analysis-guard.ts";
import { analyseV, type VBarInput } from "../../src/orchestrate/v-bar.ts";
import { preregHashOf as vPreregHash } from "../../src/orchestrate/v-prereg.ts";
import { analyseRPack } from "../../src/recording-eval/analysis.ts";
import { canonicalSha256 } from "../../src/recording-eval/canonical.ts";
import { analyzeRecoveryPacks, type RecoveryPack } from "../../src/recovery/analysis.ts";
import type { BatchResult, RecoveryRow } from "../../src/recovery/batch.ts";
import {
  K_PREREG_PATH,
  preregHash as kPreregHash,
  type PreregFiles,
} from "../../src/recovery/prereg.ts";
import { analyzeSV1 } from "../../src/schedule/conformance/analysis.ts";
import { analyzeMPack, type RepPack } from "../../src/skills/m-analysis.ts";
import { readMPrereg, repoFileSha256 } from "../../src/skills/m-prereg.ts";
import type { RepRow } from "../../src/skills/rep-row.ts";
import { analyzeIPack, type IPack } from "../../src/state/i-analysis.ts";
import type { IPrereg } from "../../src/state/prereg.ts";
import { preregHash as iPreregHash } from "../../src/state/prereg.ts";
import { buildPack } from "../recording-eval/helpers.ts";
import { CORPUS, FROZEN, mutation, perfectResults } from "../schedule/conformance/fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PREREG_DIR = "docs/product/capability-prereg";
const COMMIT = "c".repeat(40);
type Obj = Record<string, unknown>;
type Provenance = "real" | "scripted";

/**
 * One adopting track's path through its own analysis. `make` builds a results file and rows
 * marked as a measured file of this track would be; `run` runs the track's real analysis on
 * them (it may throw or refuse after the guard) and returns the objects it was given as pack
 * files and as rows, in the order the guard must see them.
 */
interface Driver {
  /** The provenance a measured file of this track declares; null when none can exist on main. */
  readonly measured: Provenance | null;
  make(): { file: Obj; rows: Obj[] };
  /** `shown` is the track's own verdict: true only when its analysis said "shown". */
  run(file: Obj, rows: Obj[]): { files: unknown[]; rows: unknown[]; shown: boolean };
}

/** Run a track's analysis and read its own verdict. A refusal or a throw is never "shown". */
function shownBy<T>(f: () => T, said: (result: T) => boolean): boolean {
  try {
    return said(f()) === true;
  } catch {
    return false;
  }
}

const readJson = (p: string) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

// The drivers read each pre-registration directly (never through a loader that re-checks the
// pinned file hashes), so a mutated analysis file is caught by W1-W3, not by a pin check.
const iPrereg = () => {
  const prereg = readJson(`${PREREG_DIR}/i-v1/prereg.json`) as IPrereg;
  return { prereg, hash: iPreregHash(prereg) };
};
const vPrereg = () => {
  const prereg = readJson(`${PREREG_DIR}/v-v1/prereg.json`);
  return { prereg, preregHash: vPreregHash(prereg), tasks: new Map<string, string[]>() };
};

// ---------------------------------------------------------------------------------- drivers

const J: Driver = {
  measured: "real",
  make: () => ({
    file: { simulated: false, provenance: "real" },
    rows: [0, 1, 2].map((i) => ({ seq: i, simulated: false, provenance: "real" })),
  }),
  run(file, rows) {
    const prereg = readJson(`${PREREG_DIR}/j-v1/prereg.json`);
    const hash = jPreregHash(prereg);
    const shown = shownBy(
      () =>
        analyzeJV1({
          prereg,
          packPreregHash: hash,
          packPreregCommit: COMMIT,
          preregHashAtCommit: () => hash,
          pack: file,
          rows,
        }),
      (r) => r.verdict === "shown",
    );
    return { files: [file], rows, shown };
  },
};

const rFixture = () => buildPack({ planner: "claude-sonnet-5-5" });
const R: Driver = {
  measured: "real",
  make() {
    const b = rFixture();
    return { file: b.pack as Obj, rows: [...b.trials, ...b.grades] as Obj[] };
  },
  run(file, rows) {
    const b = rFixture();
    const trials = rows.slice(0, b.trials.length);
    const grades = rows.slice(b.trials.length);
    const shown = shownBy(
      () =>
        analyseRPack({
          prereg: b.prereg,
          manifest: b.manifest,
          pack: file,
          trials,
          grades,
          evidence: false,
          preregHashAtCommit: () => canonicalSha256(b.prereg),
        }),
      (r) => r.status === "analysed" && r.barShown,
    );
    return { files: [file], rows, shown };
  },
};

const P: Driver = {
  measured: "real",
  make() {
    const prereg = readJson(`${PREREG_DIR}/p-v1/prereg.json`) as PPrereg;
    return {
      file: {
        schema: "myco.cross-app.p-pack/1",
        preregSha256: pPreregHash(prereg),
        preregCommit: COMMIT,
        taskSetVersion: prereg.taskSet.version,
        manifestSha256: prereg.taskSet.manifestSha256,
        simulated: false,
        provenance: "real",
      },
      rows: [0, 1].map((i) => ({
        arm: "B+P",
        taskId: `t${i}`,
        ordinal: i,
        plannerModelId: prereg.model.plannerModelId,
        provenance: "real",
      })),
    };
  },
  run(file, rows) {
    const prereg = readJson(`${PREREG_DIR}/p-v1/prereg.json`) as PPrereg;
    const hash = pPreregHash(prereg);
    const pack = Object.assign(file, { trials: rows }) as unknown as PPack;
    const shown = shownBy(
      () => analyzePPack(pack, prereg, hash, () => hash),
      (r) => r.decision === "shown",
    );
    return { files: [file], rows, shown };
  },
};

const S: Driver = {
  measured: null,
  make() {
    const results = perfectResults() as unknown as Obj;
    return { file: results, rows: (results.cases as Obj[]).map((c) => ({ ...c })) };
  },
  run(file, rows) {
    const results = Object.assign(file, { cases: rows });
    const shown = shownBy(
      () => analyzeSV1(FROZEN, CORPUS, results, mutation(), FROZEN.preregSha256),
      (r) => r.verdict === "property holds",
    );
    return { files: [file], rows, shown };
  },
};

const I: Driver = {
  measured: "real",
  make() {
    const { prereg, hash } = iPrereg();
    return {
      file: {
        schema: "myco.capability.i-pack/1",
        preregSha256: hash,
        preregCommit: COMMIT,
        simulated: false,
        provenance: "real",
      },
      rows: [0, 1].map((i) => ({
        arm: "C1+I",
        taskId: `t${i}`,
        simulated: false,
        provenance: "real",
        plannerModelId: prereg.modelId,
        claim: "done",
        grade: "pass",
        steps: 1,
        toolOutputBreach: false,
      })),
    };
  },
  run(file, rows) {
    const { prereg, hash } = iPrereg();
    const pack = Object.assign(file, { rows }) as unknown as IPack;
    const shown = shownBy(
      () =>
        analyzeIPack(pack, {
          prereg,
          preregSha256: hash,
          tasks: [],
          preregHashAtCommit: () => hash,
        }),
      (r) => r.barShown,
    );
    return { files: [file], rows, shown };
  },
};

/**
 * The K pre-registration's file reader. For the analysis modules k-v1 pins, it answers the
 * pinned hash (the pin check has its own tests in test/recovery/prereg.test.ts); everything
 * else is read from disk. So a mutated analysis module still reaches the guard and is caught
 * here by W1-W3, not by the pin check.
 */
const kPinned = (): Map<string, string> => {
  const modules = (readJson(K_PREREG_PATH).analysis?.modules ?? []) as {
    path: string;
    sha256: string;
  }[];
  return new Map(modules.map((m) => [m.path, m.sha256]));
};
const kDisk: PreregFiles = {
  sha256: (p) => {
    const pinned = kPinned().get(p);
    if (pinned !== undefined) return pinned;
    try {
      return repoFileSha256(ROOT)(p);
    } catch {
      return null;
    }
  },
  text: (p) => {
    try {
      return readFileSync(join(ROOT, p), "utf8");
    } catch {
      return null;
    }
  },
};
const K: Driver = {
  measured: "real",
  make() {
    const prereg = readJson(K_PREREG_PATH);
    return {
      file: {
        schema: "myco.recovery.pack/1",
        preregistrationHash: kPreregHash(prereg),
        preregCommit: COMMIT,
        simulated: false,
        provenance: "real",
      },
      rows: [0, 1, 2, 3].map((i) => ({ trialKey: `t${i}`, simulated: false, provenance: "real" })),
    };
  },
  run(file, rows) {
    const prereg = readJson(K_PREREG_PATH);
    const hash = kPreregHash(prereg);
    const batch = (r: Obj[]) =>
      ({
        status: "complete",
        rows: r as unknown as RecoveryRow[],
        harnessAttempts: 0,
      }) as BatchResult;
    // The second pack is a copy of the same file (its own object), labelled with its arm.
    const k = Object.assign(file, { arm: "K", batch: batch(rows.slice(0, 2)) });
    const none = { ...file, arm: "no-recovery", batch: batch(rows.slice(2)) };
    const shown = shownBy(
      () =>
        analyzeRecoveryPacks({
          prereg,
          files: kDisk,
          committedPreregHash: () => hash,
          commitOnMain: () => true,
          k: k as unknown as RecoveryPack,
          none: none as unknown as RecoveryPack,
          // The committed k-v1 is a draft: only a plumbing run reaches the guard. The guard reads
          // the files' and rows' markers, never this flag.
          plumbing: true,
        }),
      (r) => r.status === "analyzed" && r.shown,
    );
    return { files: [k, none], rows, shown };
  },
};

const V: Driver = {
  measured: "real",
  make() {
    const loaded = vPrereg();
    return {
      file: {
        preregHash: loaded.preregHash,
        preregCommit: COMMIT,
        simulated: false,
        provenance: "real",
      },
      rows: [0, 1].map((i) => ({
        arm: "V",
        taskId: `t${i}`,
        simulated: false,
        provenance: "real",
        parts: [],
      })),
    };
  },
  run(file, rows) {
    const loaded = vPrereg();
    const pack = Object.assign(file, { rows });
    const shown = shownBy(
      () =>
        analyseV({
          prereg: loaded.prereg,
          preregHash: loaded.preregHash,
          tasks: loaded.tasks,
          pack,
          preregHashAtCommit: () => loaded.preregHash,
        } as unknown as VBarInput),
      (r) => r.decision === "shown",
    );
    return { files: [file], rows, shown };
  },
};

const M: Driver = {
  measured: "real",
  make() {
    const loaded = readMPrereg(ROOT);
    return {
      file: {
        schema: "myco.skills.rep-pack/1",
        preregHash: loaded.hash,
        preregCommit: COMMIT,
        simulated: false,
        provenance: "real",
      },
      rows: [0, 1].map((i) => ({
        runId: `r${i}`,
        plannerModelId: loaded.prereg.modelId,
        simulated: false,
        provenance: "real",
      })),
    };
  },
  run(file, rows) {
    const loaded = readMPrereg(ROOT);
    const pack = {
      meta: file,
      rows: rows as unknown as RepRow[],
      storeText: "",
      gateAuditText: null,
    } as unknown as RepPack;
    const shown = shownBy(
      () =>
        analyzeMPack(pack, {
          loaded,
          fileSha256: repoFileSha256(ROOT),
          readCommitted: () => JSON.stringify(loaded.prereg),
        }),
      (r) => r.result === "shown",
    );
    return { files: [file], rows, shown };
  },
};

/** Every adopting track's driver, by pre-registration directory. */
const DRIVERS: Readonly<Record<string, Driver>> = {
  "i-v1": I,
  "j-v1": J,
  "k-v1": K,
  "m-v1": M,
  "p-v1": P,
  "r-v1": R,
  "s-v1": S,
  "v-v1": V,
};

// ---------------------------------------------------------------------------------- helpers

/** Run a driver and return the single guard call it made, or null when it never reached one. */
function captured(d: Driver, file: Obj, rows: Obj[]) {
  calls.length = 0;
  const passed = d.run(file, rows);
  const got = calls.slice() as CapabilityGuardInput[];
  return { passed, got };
}

/** The guard's own reading of exactly what the track handed it. */
const verdictOf = (input: CapabilityGuardInput) => realGuard(input);

const otherProvenance = (p: Provenance | null): Provenance => (p === "real" ? "scripted" : "real");

const ROW_VARIANTS: readonly [string, (r: Obj, p: Provenance) => Obj][] = [
  [
    "provenance absent (simulated: false alone)",
    (r) => {
      const { provenance: _p, ...rest } = r;
      return { ...rest, simulated: false };
    },
  ],
  [
    "provenance absent, no simulated marker either",
    (r) => {
      const { provenance: _p, simulated: _s, ...rest } = r;
      return rest;
    },
  ],
  ["provenance false", (r) => ({ ...r, provenance: false })],
  ["provenance malformed (upper case)", (r, p) => ({ ...r, provenance: p.toUpperCase() })],
  ["provenance unknown", (r) => ({ ...r, provenance: "measured" })],
  ["provenance disagrees with the file", (r, p) => ({ ...r, provenance: otherProvenance(p) })],
  [
    "simulated true with the file's provenance",
    (r, p) => ({ ...r, provenance: p, simulated: true }),
  ],
  ['simulated "false" (a string)', (r, p) => ({ ...r, provenance: p, simulated: "false" })],
];

const FILE_VARIANTS: readonly [string, (f: Obj, p: Provenance) => Obj][] = [
  ["declared simulated", (f, p) => ({ ...f, simulated: true, provenance: p })],
  [
    "simulated marker absent",
    (f) => {
      const { simulated: _s, ...rest } = f;
      return rest;
    },
  ],
  ['simulated "false" (a string)', (f) => ({ ...f, simulated: "false" })],
  [
    "provenance absent",
    (f) => {
      const { provenance: _p, ...rest } = f;
      return rest;
    },
  ],
  ["provenance false", (f) => ({ ...f, provenance: false })],
  ["provenance unknown", (f) => ({ ...f, provenance: "simulated" })],
];

// ---------------------------------------------------------------------------------- tests

const adopting = readdirSync(join(ROOT, PREREG_DIR), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .filter((dir) => {
    try {
      return readFileSync(join(ROOT, PREREG_DIR, dir, "prereg.json"), "utf8").includes(
        CAPABILITY_ANALYSIS_GUARD_PATH,
      );
    } catch {
      return false;
    }
  })
  .sort();

describe("every adopting track has a path in this test", () => {
  it("finds the adopting pre-registrations", () => {
    expect(adopting.length).toBeGreaterThanOrEqual(8);
  });
  for (const dir of adopting)
    it(`${dir} has a driver (a new adopting track must add one)`, () => {
      expect(Object.hasOwn(DRIVERS, dir), dir).toBe(true);
    });
});

for (const dir of adopting.filter((d) => Object.hasOwn(DRIVERS, d))) {
  const d = DRIVERS[dir] as Driver;
  describe(`${dir}: simulated rows never count (spec §3 item 5, #936)`, () => {
    it("W1: the track hands the guard its own results file and rows, by identity", () => {
      const { file, rows } = d.make();
      const { passed, got } = captured(d, file, rows);
      expect(got.length, "the analysis reaches the shared guard once").toBe(1);
      const input = got[0] as CapabilityGuardInput;
      expect(input.packs.length).toBe(passed.files.length);
      input.packs.forEach((p, i) => {
        expect(p.file, `pack ${i}'s file is the track's file object`).toBe(passed.files[i]);
      });
      expect(input.rows.length).toBe(passed.rows.length);
      input.rows.forEach((r, i) => {
        expect(r, `row ${i} is the track's row object`).toBe(passed.rows[i]);
      });
    });

    if (d.measured === null)
      it("W2: no row of this track's results file ever counts on main (file declared simulated)", () => {
        const { file, rows } = d.make();
        const stamped = rows.map((r) => ({ ...r, provenance: "scripted" }));
        for (const f of [file, { ...file, provenance: "scripted" }]) {
          const { passed, got } = captured(d, f, stamped);
          expect(passed.shown, "the track's own verdict").toBe(false);
          expect(got.length).toBe(1);
          const g = verdictOf(got[0] as CapabilityGuardInput);
          expect(g.provenance).toBeNull();
          expect(g.simulatedRows.length).toBe(stamped.length);
          expect(g.mayShow).toBe(false);
        }
      });
    else {
      const p = d.measured;
      it(`W2 control: a measured ${p} file whose rows carry ${p} is counted`, () => {
        const { file, rows } = d.make();
        const { got } = captured(d, file, rows);
        expect(got.length).toBe(1);
        const g = verdictOf(got[0] as CapabilityGuardInput);
        expect(g.provenance).toBe(p);
        expect(g.simulatedRows).toEqual([]);
      });

      for (const [name, edit] of ROW_VARIANTS)
        it(`W3 row: ${name} is a labelled diagnostic, never counted`, () => {
          const { file, rows } = d.make();
          const edited = rows.map((r, i) => (i === 1 ? edit(r, p) : r));
          const { passed, got } = captured(d, file, edited);
          expect(passed.shown, "the track's own verdict").toBe(false);
          expect(got.length).toBe(1);
          const g = verdictOf(got[0] as CapabilityGuardInput);
          expect(g.simulatedRows).toContain(1);
          expect(g.mayShow).toBe(false);
        });

      for (const [name, edit] of FILE_VARIANTS)
        it(`W3 file: ${name} makes every row a diagnostic (or the track refuses it first)`, () => {
          const { file, rows } = d.make();
          const { passed, got } = captured(d, edit(file, p), rows);
          // Refused before the guard or not, the track's own verdict is never "shown".
          expect(passed.shown, "the track's own verdict").toBe(false);
          for (const call of got) {
            const g = verdictOf(call);
            expect(g.provenance).toBeNull();
            expect(g.simulatedRows.length).toBe(rows.length);
            expect(g.mayShow).toBe(false);
          }
        });

      if (p === "real")
        it("W4 (#936 round 2): a file and every row all 'scripted' never counts on a real-only track", () => {
          const { file, rows } = d.make();
          const scripted = rows.map((r) => ({ ...r, provenance: "scripted" }));
          const { passed, got } = captured(d, { ...file, provenance: "scripted" }, scripted);
          expect(passed.shown, "the track's own verdict").toBe(false);
          // The guard alone counts a measured scripted file, so this track's own real-only
          // check (or its row check) is what keeps it from counting.
          expect(got.length).toBe(1);
          const g = verdictOf(got[0] as CapabilityGuardInput);
          expect(g.provenance).toBe("scripted");
          expect(g.simulatedRows).toEqual([]);
        });
    }
  });
}

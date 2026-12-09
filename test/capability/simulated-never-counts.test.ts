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
 *    vacuous. A track with no measured file (`measured: null`) has the control that
 *    nothing ever counts. Track S's measured file is `"scripted"` (lead ruling 11:3xZ atop #860).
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
import { createHash } from "node:crypto";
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

import {
  analyzeJV1,
  J_CAPABILITY_ARM,
  J_V1_TRIAL_SCHEMA,
  preregHash as jPreregHash,
  jV1Schedule,
} from "../../src/actions/j-v1-analysis.ts";
import { analyzeCV1, CV1_RESULTS_SCHEMA } from "../../src/agent-checks/c-v1/analysis.ts";
import { pcExpectations } from "../../src/agent-checks/c-v1/corpus.ts";
import { MUTANTS as C_MUTANTS } from "../../src/agent-checks/c-v1/mutation-table.ts";
import {
  CV1_PREREG_PATH,
  type CV1PreregFile,
  cv1PreregSha256,
} from "../../src/agent-checks/c-v1/prereg.ts";
import { AGENT_CHECK_EVIDENCE_CLASS } from "../../src/agent-checks/label.ts";
import {
  analyzePPack,
  type PPack,
  type PPrereg,
  preregHash as pPreregHash,
} from "../../src/benchmark/cross-app-prereg.ts";
import { guardCapabilityAnalysis as realGuard } from "../../src/capability/analysis-guard.ts";
import { analyseV, type VBarInput } from "../../src/orchestrate/v-bar.ts";
import { preregHashOf as vPreregHash } from "../../src/orchestrate/v-prereg.ts";
import { analyzeTV1 } from "../../src/plugins/byo-v1/analysis.ts";
import { type TV1Preregistration, tv1PreregSha256 } from "../../src/plugins/byo-v1/prereg.ts";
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
import { analyzeIV2Pack, I_V2_PACK_SCHEMA, type IV2Pack } from "../../src/state/i-v2-analysis.ts";
import type { IV2Prereg } from "../../src/state/i-v2-prereg.ts";
import type { IPrereg } from "../../src/state/prereg.ts";
import { preregHash as iPreregHash } from "../../src/state/prereg.ts";
import {
  LIST_SIZES as T_LIST_SIZES,
  goodResults as tGoodResults,
} from "../plugins/t-v1-fixtures.ts";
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
  /**
   * W5 (#1004): the track's report, in the strongest mode it has (evidence mode where the track
   * has one: K against a frozen pre-registration, R with `evidence`). `reportMake` builds the
   * measured input for that mode (default `make`).
   */
  report(file: Obj, rows: Obj[]): Report;
  reportMake?(): { file: Obj; rows: Obj[] };
  /** True when the track's report can say `evidence: true` (K and R); W5's control needs it. */
  readonly claimsEvidence: boolean;
  /**
   * True when W5's measured input is a winning pack the track reports as shown (PR #1009
   * round 1 D1), so every W5 case differs from a shown report only by its marker.
   */
  readonly controlShown: boolean;
}

/** A track's report, read the same way for every track (W5). */
interface Report {
  /** The track refused the input (threw, or reported a refusal): nothing was decided. */
  readonly refused: boolean;
  /** The track's own verdict said "shown". */
  readonly shown: boolean;
  /** The track's OWN not-shown reasons or refusals (not the guard's echo under `guard`). */
  readonly reasons: readonly string[];
  /** The whole report, scanned for any `evidence: true`. */
  readonly raw: unknown;
}

/** Run a track's report; a throw is a refusal whose reason is its message. */
function reportOf<T>(f: () => T, read: (r: T) => Omit<Report, "raw">): Report {
  try {
    const r = f();
    return { ...read(r), raw: r };
  } catch (e) {
    return {
      refused: true,
      shown: false,
      reasons: [String((e as Error)?.message ?? e)],
      raw: null,
    };
  }
}

/** Every own member named `evidence` or `r1Evidence`, anywhere in the report, that is true. */
function evidenceClaims(v: unknown, path = "report", out: string[] = []): string[] {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) evidenceClaims(x, `${path}[${i}]`, out);
  } else if (typeof v === "object" && v !== null)
    for (const [k, x] of Object.entries(v)) {
      if ((k === "evidence" || k === "r1Evidence") && x === true) out.push(`${path}.${k}`);
      evidenceClaims(x, `${path}.${k}`, out);
    }
  return out;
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
    const shown = shownBy(
      () => jAnalyse(file, rows),
      (r) => r.verdict === "shown",
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: true,
  // PR #1009 round 1 D1: a full, valid j-v1 pack (the committed j-v1 records its ruling), every
  // trial a verified done claim with J faster, as `test/actions/j-v1-analysis.test.ts` builds
  // them; so the measured input is analysed and shown, and W5 reaches J's report.
  reportMake() {
    const prereg = readJson(`${PREREG_DIR}/j-v1/prereg.json`);
    const hex = (s: string) => createHash("sha256").update(s).digest("hex");
    return {
      file: { simulated: false, provenance: "real" },
      rows: jV1Schedule(prereg).map((s) => ({
        schema: J_V1_TRIAL_SCHEMA,
        taskId: s.taskId,
        arm: s.arm,
        seq: s.seq,
        plannerModelId: prereg.modelId,
        simulated: false,
        provenance: "real",
        claim: "done",
        grade: "pass",
        steps: s.arm === J_CAPABILITY_ARM ? 4 : 9,
        wallMs: s.arm === J_CAPABILITY_ARM ? 40_000 : 90_000,
        harnessFault: null,
        boundaryBreach: false,
        instructionSha256: hex(`instruction:${s.taskId}`),
        fixtureSha256: hex(`fixture:${s.taskId}`),
        stepBudget: 30,
        outputCeiling: 1024,
      })),
    };
  },
  report: (file, rows) =>
    reportOf(
      () => jAnalyse(file, rows),
      (r) => ({ refused: !r.computed, shown: r.verdict === "shown", reasons: r.reasons }),
    ),
};
function jAnalyse(file: Obj, rows: Obj[]) {
  const prereg = readJson(`${PREREG_DIR}/j-v1/prereg.json`);
  const hash = jPreregHash(prereg);
  return analyzeJV1({
    prereg,
    packPreregHash: hash,
    packPreregCommit: COMMIT,
    preregHashAtCommit: () => hash,
    pack: file,
    rows,
  });
}

const rFixture = () => buildPack({ planner: "claude-sonnet-5-5" });
const R: Driver = {
  measured: "real",
  make() {
    const b = rFixture();
    return { file: b.pack as Obj, rows: [...b.trials, ...b.grades] as Obj[] };
  },
  run(file, rows) {
    const shown = shownBy(
      () => rAnalyse(file, rows, false),
      (r) => r.status === "analysed" && r.barShown,
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: true,
  // r-v1 still lists values awaiting the lead: R reports evidence mode, never "shown".
  controlShown: false,
  // R's strongest mode: analysed with --evidence (#936 round 2 found R's defect there).
  report: (file, rows) =>
    reportOf(
      () => rAnalyse(file, rows, true),
      (r) =>
        r.status === "refused"
          ? { refused: true, shown: false, reasons: r.codes }
          : {
              refused: false,
              shown: r.barShown,
              reasons: [r.label, r.barShown ? null : r.reading].filter(
                (x): x is string => typeof x === "string",
              ),
            },
    ),
};
function rAnalyse(file: Obj, rows: Obj[], evidence: boolean) {
  const b = rFixture();
  return analyseRPack({
    prereg: b.prereg,
    manifest: b.manifest,
    pack: file,
    trials: rows.slice(0, b.trials.length),
    grades: rows.slice(b.trials.length),
    evidence,
    preregHashAtCommit: () => canonicalSha256(b.prereg),
  });
}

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
    const shown = shownBy(
      () => pAnalyse(file, rows),
      (r) => r.decision === "shown",
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: false,
  report: (file, rows) =>
    reportOf(
      () => pAnalyse(file, rows),
      (r) => ({
        refused: r.decision === "refused",
        shown: r.decision === "shown",
        reasons: r.reasons,
      }),
    ),
};
function pAnalyse(file: Obj, rows: Obj[]) {
  const prereg = readJson(`${PREREG_DIR}/p-v1/prereg.json`) as PPrereg;
  const hash = pPreregHash(prereg);
  const pack = Object.assign(file, { trials: rows }) as unknown as PPack;
  return analyzePPack(pack, prereg, hash, () => hash);
}

// Track S (lead ruling 11:3xZ atop #860): a measured scripted results file counts; its case
// results carry `provenance: "scripted"` and no `simulated` member.
const S: Driver = {
  measured: "scripted",
  make() {
    const results = perfectResults() as unknown as Obj;
    return { file: results, rows: (results.cases as Obj[]).map((c) => ({ ...c })) };
  },
  run(file, rows) {
    const shown = shownBy(
      () => sAnalyse(file, rows),
      (r) => r.verdict === "property holds",
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: true,
  report: (file, rows) =>
    reportOf(
      () => sAnalyse(file, rows),
      (r) => ({ refused: false, shown: r.verdict === "property holds", reasons: r.reasons }),
    ),
};
function sAnalyse(file: Obj, rows: Obj[]) {
  const results = Object.assign(file, { cases: rows });
  return analyzeSV1(FROZEN, CORPUS, results, mutation(), FROZEN.preregSha256);
}

// Track C (#863, PR #881): a scripted conformance run of pc-v2 (pc-v1 until #1230). The guard sees the case rows
// and then the mutation results, so `rows` here is both lists in that order; `cAnalyse` puts
// the very same objects back into the results file. c-v1 lists pending items, so its own
// verdict is never shown on main (controlShown false).
const cPrereg = () => {
  const prereg = (readJson(CV1_PREREG_PATH) as CV1PreregFile).preregistration;
  const corpus = pcExpectations(
    readFileSync(join(ROOT, prereg.corpus.cases.path), "utf8"),
    prereg.corpus.cases.sha256,
  );
  return { prereg, hash: cv1PreregSha256(prereg), corpus };
};
const C_MARK = { provenance: "scripted", simulated: false } as const;
const C: Driver = {
  measured: "scripted",
  make() {
    const { prereg, hash, corpus } = cPrereg();
    const cases = corpus.map((e): Obj => {
      if (e.expect.outcome === "refused")
        return {
          id: e.id,
          ...C_MARK,
          outcome: "refused",
          code: e.expect.code,
          selftestPass: e.expect.selftestPass === true ? true : null,
          signal: null,
        };
      const s = e.limitSignal ?? { status: "verified", code: "TARGET_OK" };
      return {
        id: e.id,
        ...C_MARK,
        outcome: "accepted",
        code: null,
        selftestPass: true,
        documentSha256: e.documentSha256,
        selftestByClaim: Object.fromEntries(
          e.claims.map((claim) => [claim, { runs: 2, caught: 2 }]),
        ),
        signal: {
          ...s,
          advisory: true,
          r1Evidence: false,
          evidenceClass: AGENT_CHECK_EVIDENCE_CLASS,
        },
      };
    });
    return {
      file: {
        schema: CV1_RESULTS_SCHEMA,
        frozenCommit: "1".repeat(40),
        preregSha256: hash,
        corpus: "pc-v2",
        corpusSha256: prereg.corpus.cases.sha256,
        evidence: false,
        ...C_MARK,
      },
      rows: [...cases, ...C_MUTANTS.map((m): Obj => ({ id: m.id, ...C_MARK, outcome: "killed" }))],
    };
  },
  run(file, rows) {
    const shown = shownBy(
      () => cAnalyse(file, rows),
      (r) => r.verdict === "property holds",
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: false,
  report: (file, rows) =>
    reportOf(
      () => cAnalyse(file, rows),
      (r) => ({ refused: false, shown: r.verdict === "property holds", reasons: r.codes }),
    ),
};
function cAnalyse(file: Obj, rows: Obj[]) {
  const { prereg, hash, corpus } = cPrereg();
  const results = Object.assign(file, {
    rows: rows.slice(0, corpus.length),
    mutation: rows.slice(corpus.length),
  });
  return analyzeCV1(prereg, hash, corpus, results, hash);
}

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
    const shown = shownBy(
      () => iAnalyse(file, rows),
      (r) => r.barShown,
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: false,
  report: (file, rows) =>
    reportOf(
      () => iAnalyse(file, rows),
      (r) => ({
        refused: false,
        shown: r.barShown,
        reasons: [...r.refusals, ...(r.status === "shown" ? [] : [r.status])],
      }),
    ),
};
function iAnalyse(file: Obj, rows: Obj[]) {
  const { prereg, hash } = iPrereg();
  const pack = Object.assign(file, { rows }) as unknown as IPack;
  return analyzeIPack(pack, {
    prereg,
    preregSha256: hash,
    tasks: [],
    preregHashAtCommit: () => hash,
  });
}

/** Track I v2 (#856): the same real-only path as i-v1, through its own analysis. */
const iV2Prereg = () => {
  const prereg = readJson(`${PREREG_DIR}/i-v2/prereg.json`) as IV2Prereg;
  return { prereg, hash: iPreregHash(prereg) };
};
const IV2: Driver = {
  measured: "real",
  make() {
    const { prereg, hash } = iV2Prereg();
    return {
      file: {
        schema: I_V2_PACK_SCHEMA,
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
        graderVersion: prereg.groundTruth.graderVersion,
        lastAction: "DONE",
        upstreamScore: 1,
        steps: 1,
        toolOutputBreach: false,
      })),
    };
  },
  run(file, rows) {
    const shown = shownBy(
      () => iV2Analyse(file, rows),
      (r) => r.barShown,
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: false,
  report: (file, rows) =>
    reportOf(
      () => iV2Analyse(file, rows),
      (r) => ({
        refused: false,
        shown: r.barShown,
        reasons: [...r.refusals, ...(r.status === "shown" ? [] : [r.status])],
      }),
    ),
};
function iV2Analyse(file: Obj, rows: Obj[]) {
  const { prereg, hash } = iV2Prereg();
  const pack = Object.assign(file, { rows }) as unknown as IV2Pack;
  return analyzeIV2Pack(pack, {
    prereg,
    preregSha256: hash,
    fcV1TaskIds: [],
    preregHashAtCommit: () => hash,
  });
}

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
  claimsEvidence: true,
  controlShown: true,
  // K's strongest mode: an evidence analysis against a frozen k-v1, with full packs (the
  // round-3 verdict on #939 found K's D2 only there). The no-recovery pack carries the file.
  reportMake() {
    const half = K_TASKS / 2;
    return {
      file: kPackFile(),
      rows: Array.from({ length: K_TASKS }, (_, i) => kRow(i, "no-recovery", i >= half)),
    };
  },
  report(file, rows) {
    const half = K_TASKS / 2;
    const kRows = Array.from({ length: K_TASKS }, (_, i) => kRow(i, "K", i < 6 || i >= half));
    const none = Object.assign(file, { arm: "no-recovery", batch: kBatch(rows) });
    const k = { ...kPackFile(), arm: "K", batch: kBatch(kRows) };
    const prereg = kFrozen();
    return reportOf(
      () =>
        analyzeRecoveryPacks({
          prereg,
          files: kFrozenFiles,
          committedPreregHash: () => prereg.preregistrationHash,
          commitOnMain: () => true,
          k: k as unknown as RecoveryPack,
          none: none as unknown as RecoveryPack,
        }),
      (r) =>
        r.status === "analyzed"
          ? { refused: false, shown: r.shown, reasons: r.notShown }
          : { refused: false, shown: false, reasons: ["HALTED"] },
    );
  },
};
const K_TASKS = 90;
const K_MANIFEST = "a".repeat(64);
/** k-v1 frozen as a measurement would freeze it (the committed k-v1 is a draft). */
function kFrozen() {
  const p = readJson(K_PREREG_PATH);
  p.status = "frozen";
  p.pending = [];
  p.taskSet.manifestSha256 = K_MANIFEST;
  p.preregistrationHash = kPreregHash(p);
  return p;
}
const kFrozenFiles: PreregFiles = {
  ...kDisk,
  sha256: (p) =>
    p === readJson(K_PREREG_PATH).taskSet.manifestPath ? K_MANIFEST : kDisk.sha256(p),
};
const kPackFile = (): Obj => ({
  schema: "myco.recovery.pack/1",
  preregistrationHash: kFrozen().preregistrationHash,
  preregCommit: COMMIT,
  simulated: false,
  provenance: "real",
});
const kBatch = (r: Obj[]) =>
  ({
    status: "complete",
    rows: r as unknown as RecoveryRow[],
    harnessAttempts: r.length,
  }) as BatchResult;
/** One measured k-v1 row, as `test/recovery/analysis.test.ts` builds them. */
function kRow(i: number, arm: "K" | "no-recovery", pass: boolean): Obj {
  return {
    provenance: "real",
    schema: "myco.recovery.arm-row/1",
    taskSetVersion: "ms-long-v1",
    contrast: "K-vs-nothing",
    evidence: "never-r1",
    arm,
    trialKey: `ms-${i}#${arm}`,
    taskId: `ms-${i}`,
    faulted: i % 2 === 0,
    faultKind: i % 2 === 0 ? "kill-app" : null,
    simulated: false,
    plannerModelId: "claude-sonnet-5-5",
    instructionSha256: "1".repeat(64),
    fixtureSha256: "2".repeat(64),
    claim: "done",
    gate: {
      called: true,
      verdict: pass ? "verified" : "refuted",
      corrections: arm === "K" ? "on" : "off",
    },
    accepted: pass,
    harnessCodes: [],
    retryBudget: arm === "K" ? 1 : 0,
    recoveryTools: arm === "K",
    attempts: 1,
    stepBudget: 80,
    steps: 20,
    elapsedMs: 1,
    costUsd: 0.1,
    grade: pass ? "pass" : "fail",
  };
}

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
    const shown = shownBy(
      () => vAnalyse(file, rows),
      (r) => r.decision === "shown",
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: true,
  // PR #1009 round 1 D1: a full orch-v1-shaped pack (60 tasks x 3 arms, V verifies 30 and H 20:
  // 10 discordant, shown) under v-v1 ratified as a measurement would ratify it (the committed
  // v-v1 is not ratified), so the measured input is analysed and shown, and W5 reaches V's report.
  reportMake() {
    const { prereg } = vRatified();
    const rows: Obj[] = [];
    for (const arm of ["V", "H", "C1"] as const)
      [...V_TASKS.keys()].forEach((taskId, i) => {
        const ok = i < (arm === "V" ? 30 : 20);
        const parts = (V_TASKS.get(taskId) ?? []).map((partId) => ({
          partId,
          grade: ok ? "pass" : "fail",
          ...(arm === "V" ? { gateVerdict: ok ? "verified" : "refuted" } : {}),
        }));
        rows.push({
          arm,
          taskId,
          simulated: false,
          provenance: "real",
          modelId: prereg.modelId,
          claim: ok ? "done" : "not-done",
          parts,
          costEstimateMicroUsd: 1000,
          wallMs: 1000,
          tokensUsed: arm === "V" ? V_CLEAN.tokensUsed : 90_000,
          desktopActions: 30,
          ...(arm === "V" ? { controls: V_CLEAN } : {}),
        });
      });
    const loaded = vRatified();
    return {
      file: {
        preregHash: loaded.preregHash,
        preregCommit: COMMIT,
        simulated: false,
        provenance: "real",
      },
      rows,
    };
  },
  report: (file, rows) => {
    const loaded = vRatified();
    return reportOf(
      () =>
        analyseV({
          prereg: loaded.prereg,
          preregHash: loaded.preregHash,
          tasks: V_TASKS,
          pack: Object.assign(file, { rows }),
          preregHashAtCommit: (c: string) => (c === COMMIT ? loaded.preregHash : null),
        } as unknown as VBarInput),
      (r) => ({
        refused: r.decision === "refused",
        shown: r.decision === "shown",
        reasons: r.reasons,
      }),
    );
  },
};
/** v-v1 ratified, as a measurement would ratify it before its freeze. */
function vRatified() {
  const prereg = readJson(`${PREREG_DIR}/v-v1/prereg.json`);
  prereg.proposedPendingLeadRuling = [];
  prereg.leadRulings = [
    {
      ruling: "fixture ruling: every proposed value accepted",
      postedAt: "2026-11-27T08:00:00Z",
      source: "https://github.com/kodingcills/Myco/pull/643#issuecomment-0",
    },
  ];
  prereg.ratification = { ...prereg.ratification, status: "ratified" };
  return { prereg, preregHash: vPreregHash(prereg) };
}
/** An orch-v1-shaped task map: 60 tasks of 2, 3 or 4 parts (20 each). */
const V_TASKS = new Map(
  Array.from({ length: 60 }, (_, i) => {
    const id = `orch-v1-${String(i + 1).padStart(3, "0")}`;
    const parts = i < 20 ? 2 : i < 40 ? 3 : 4;
    return [id, Array.from({ length: parts }, (_, k) => `${id}-p${k + 1}`)] as const;
  }),
);
/** One V tree's control record, within every v-v1 limit. */
const V_CLEAN = {
  tokensUsed: 100_000,
  maxTokensByOneWorker: 40_000,
  workersCompletedAfterKill: 0,
  costEstimateMicroUsd: 500_000,
  wallMs: 600_000,
  maxDepthObserved: 1,
  maxConcurrentObserved: 2,
  maxSpawnsByOnePlanner: 3,
  totalSpawns: 3,
  unmetered: false,
  spawnsAdmittedAfterUnmetered: 0,
  killed: false,
  spawnsAdmittedAfterKill: 0,
  killLatencyMs: null,
  orphanedDesktops: 0,
  orphanedWorkerTrials: 0,
  openLedgerAttempts: 0,
  ledgerWriteFailed: false,
  haltedOnLedgerFailure: false,
  workerTrials: 3,
  ledgerWorkerAttempts: 3,
};
function vAnalyse(file: Obj, rows: Obj[]) {
  const loaded = vPrereg();
  const pack = Object.assign(file, { rows });
  return analyseV({
    prereg: loaded.prereg,
    preregHash: loaded.preregHash,
    tasks: loaded.tasks,
    pack,
    preregHashAtCommit: () => loaded.preregHash,
  } as unknown as VBarInput);
}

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
    const shown = shownBy(
      () => mAnalyse(file, rows),
      (r) => r.result === "shown",
    );
    return { files: [file], rows, shown };
  },
  claimsEvidence: false,
  controlShown: false,
  // PR #1009 round 1 D1: a pack whose meta is complete (base-surface basis, store head), so the
  // measured input passes every refusal and is analysed to a report (not shown: the learn and
  // test phases are not all present; a shown M pack needs the real gate and grader, which
  // `test/skills/m-analysis.test.ts` runs). W5 then reaches M's report.
  reportMake() {
    const loaded = readMPrereg(ROOT);
    return {
      file: {
        schema: "myco.skills.rep-pack/1",
        preregHash: loaded.hash,
        preregCommit: COMMIT,
        baseSurface: "C1",
        baseSurfaceBasis: {
          I: { status: "not-shown", verifiedRate: null, preregHash: "a".repeat(64) },
          J: { status: "not-run", verifiedRate: null, preregHash: null },
        },
        storeHead: "0".repeat(64),
        simulated: false,
        provenance: "real",
      },
      rows: [0, 1].map((i) => ({
        phase: "test",
        arm: "cold",
        kind: "repeat",
        unitId: `u${i}`,
        taskId: `t${i}`,
        runId: `r${i}`,
        scheduleIndex: i,
        plannerModelId: loaded.prereg.modelId,
        simulated: false,
        provenance: "real",
        claim: "not-done",
        gate: null,
        grade: { status: "fail", persistedSha256: "" },
        harnessFault: null,
        instructionSha256: "1".repeat(64),
        fixtureSha256: "2".repeat(64),
        preregHash: loaded.hash,
        preregCommit: COMMIT,
        baseSurface: "C1",
        storeHead: "0".repeat(64),
        retrievedSkillIds: [],
        admittedSkillId: null,
        stepBudget: loaded.prereg.stepBudget,
        steps: 1,
        wallMs: null,
        estimatedUsd: null,
      })),
    };
  },
  report: (file, rows) =>
    reportOf(
      () => mAnalyse(file, rows),
      (r) => ({
        refused: r.result === "refused",
        shown: r.result === "shown",
        // M's own label for a pack declared simulated is its result, "simulated".
        reasons: [
          ...r.refusals,
          ...r.notShown,
          ...(r.result === "simulated" ? ["SIMULATED (result)"] : []),
        ],
      }),
    ),
};
function mAnalyse(file: Obj, rows: Obj[]) {
  const loaded = readMPrereg(ROOT);
  const pack = {
    meta: file,
    rows: rows as unknown as RepRow[],
    storeText: "",
    gateAuditText: null,
  } as unknown as RepPack;
  return analyzeMPack(pack, {
    loaded,
    fileSha256: mPinned,
    readCommitted: () => JSON.stringify(loaded.prereg),
  });
}
/**
 * The m-v1 file reader, as K's: the files m-v1 pins answer their pinned hash (the pin check has
 * its own tests in test/skills/m-prereg.test.ts), so a mutated M analysis still reaches its
 * report and is caught here by behaviour, not by the pin (PR #1009 round 2).
 */
function mPinned(p: string): string | null {
  const pinned = (readJson("docs/product/capability-prereg/m-v1/prereg.json").analysis?.files ??
    []) as { path: string; sha256: string }[];
  return pinned.find((f) => f.path === p)?.sha256 ?? repoFileSha256(ROOT)(p);
}

/**
 * Track T (#1044). Both freezes use the same results schema. Rebuild its five row lists
 * around the original row objects so W1 sees them by identity. Clear pending rulings in
 * the fixtures so each case is decided by the rows and markers.
 */
const T_LISTS = ["rows", "oracleChecks", "changeChecks", "sandboxProbes", "mutation"] as const;
function tResults(file: Obj, rows: Obj[]): Obj {
  const out: Obj = { ...file };
  let at = 0;
  for (const name of T_LISTS) {
    out[name] = rows.slice(at, at + T_LIST_SIZES[name]);
    at += T_LIST_SIZES[name];
  }
  return out;
}
function tDriver(version: TV1Preregistration["version"]): Driver {
  const committed = readJson(`${PREREG_DIR}/${version}/prereg.json`)
    .preregistration as TV1Preregistration;
  const prereg = { ...committed, leadRulingPending: [], pending: [] };
  const hash = tv1PreregSha256(prereg);
  const analyze = (results: Obj) => analyzeTV1(prereg, hash, results, hash);
  return {
    measured: "scripted",
    make() {
      const full = tGoodResults(hash, prereg.corpus.manifest.sha256);
      const file: Obj = {};
      for (const [k, v] of Object.entries(full))
        if (!(T_LISTS as readonly string[]).includes(k)) file[k] = v;
      return { file, rows: T_LISTS.flatMap((name) => full[name] as Obj[]) };
    },
    run(file, rows) {
      const results = tResults(file, rows);
      const shown = shownBy(
        () => analyze(results),
        (r) => r.verdict === "property holds",
      );
      return { files: [results], rows, shown };
    },
    claimsEvidence: false,
    controlShown: true,
    report: (file, rows) =>
      reportOf(
        () => analyze(tResults(file, rows)),
        (r) => ({ refused: false, shown: r.verdict === "property holds", reasons: [...r.codes] }),
      ),
  };
}

/** Every adopting track's driver, by pre-registration directory. */
const DRIVERS: Readonly<Record<string, Driver>> = {
  "i-v1": I,
  "i-v2": IV2,
  "j-v1": J,
  "k-v1": K,
  "m-v1": M,
  "p-v1": P,
  "r-v1": R,
  "s-v1": S,
  "t-v1": tDriver("t-v1"),
  "t-v2": tDriver("t-v2"),
  "v-v1": V,
  "c-v1": C,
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

    // W5 (#1004; round-3 D2 on #939): what the track REPORTS for a file that is not a measured
    // run. Never evidence anywhere in the report, never shown, and the track's own not-shown
    // list names SIMULATED (or the track refused the input outright).
    const mk = () => (d.reportMake ?? d.make)();
    const p = d.measured ?? "real";
    const notEvidence = (what: string, rep: Report) => {
      expect(evidenceClaims(rep.raw), `${what}: no evidence claim in the report`).toEqual([]);
      expect(rep.shown, `${what}: the track's own verdict`).toBe(false);
      expect(rep.reasons.length, `${what}: a not-shown reason`).toBeGreaterThan(0);
      if (!rep.refused)
        expect(
          rep.reasons.some((r) => r.includes("SIMULATED")),
          `${what}: the track's own reasons name SIMULATED: ${JSON.stringify(rep.reasons)}`,
        ).toBe(true);
    };

    if (d.measured !== null)
      it("W5 control: the measured input reaches the guard and is counted (W5 is not vacuous)", () => {
        const { file, rows } = mk();
        calls.length = 0;
        const rep = d.report(file, rows);
        expect(calls.length, "the report reaches the shared guard").toBe(1);
        const g = verdictOf(calls[0] as CapabilityGuardInput);
        expect(g.provenance).toBe(p);
        expect(g.simulatedRows).toEqual([]);
        // PR #1009 round 1 D1: the measured input must reach the track's report. A driver whose
        // input the track refuses for another reason would let every W5 case pass as a refusal.
        expect(rep.refused, `the measured input is analysed: ${JSON.stringify(rep.reasons)}`).toBe(
          false,
        );
        expect(rep.shown, `the measured report is shown: ${JSON.stringify(rep.reasons)}`).toBe(
          d.controlShown,
        );
        if (d.claimsEvidence)
          expect(evidenceClaims(rep.raw).length, "the measured report is evidence").toBeGreaterThan(
            0,
          );
      });

    for (const [name, edit] of FILE_VARIANTS)
      it(`W5 file: ${name}: the report is never evidence and names SIMULATED`, () => {
        const { file, rows } = mk();
        notEvidence(name, d.report(edit(file, p), rows));
      });

    it("W5 rows: every row declared simulated: the report is never evidence and names SIMULATED", () => {
      const { file, rows } = mk();
      const sim = rows.map((r) => ({ ...r, simulated: true }));
      notEvidence("rows simulated", d.report(file, sim));
    });
  });
}

/** Every W5 case of a driver: its name and the track's report. */
function w5Cases(d: Driver): [string, Report][] {
  const mk = () => (d.reportMake ?? d.make)();
  const p = d.measured ?? "real";
  const out: [string, Report][] = FILE_VARIANTS.map(([name, edit]) => {
    const { file, rows } = mk();
    return [`file: ${name}`, d.report(edit(file, p), rows)];
  });
  const { file, rows } = mk();
  out.push([
    "rows simulated",
    d.report(
      file,
      rows.map((r) => ({ ...r, simulated: true })),
    ),
  ]);
  return out;
}

/**
 * PR #1009 round 1 D1: W5 accepts a refusal in place of a report that names SIMULATED. So the
 * cases each track refuses are pinned, with the refusal it gives: every other case reaches the
 * report and must name SIMULATED there. A driver whose input stops being valid (every case a
 * refusal for an unrelated reason, as J, M and V were at 546b97b8) fails here.
 */
const W5_REFUSED: Readonly<Record<string, Readonly<Record<string, RegExp>>>> = {
  "c-v1": {},
  "i-v1": {},
  "i-v2": {},
  "j-v1": { "rows simulated": /^ROW_INVALID: row N: simulated flag disagrees with the planner id/ },
  "k-v1": { "rows simulated": /holds a simulated row: simulated rows are never evidence/ },
  "m-v1": {
    "file: declared simulated": /^REAL_ROWS_IN_SIMULATED_PACK$/,
    'file: simulated "false" (a string)': /^REAL_ROWS_IN_SIMULATED_PACK$/,
    "rows simulated": /^SIMULATED_ROWS_NEVER_COUNT$/,
  },
  "p-v1": { "rows simulated": /^SIMULATED_ROW$/ },
  "r-v1": {
    // R's pack shape requires both markers present.
    "file: simulated marker absent": /^PACK_SHAPE$/,
    "file: provenance absent": /^PACK_SHAPE$/,
    "rows simulated": /ROW_SIMULATED/,
  },
  // S analyses every file variant to a report that names SIMULATED_CASE_RESULT (#860 ruling).
  "s-v1": {},
  "t-v1": {},
  "t-v2": {},
  "v-v1": { "rows simulated": /^SIMULATED_ROW:V\|.*\| SIMULATED: N row\(s\)/ },
};

describe("W5 reaches every adopter's report (PR #1009 round 1 D1)", () => {
  for (const dir of adopting.filter((x) => Object.hasOwn(DRIVERS, x)))
    it(`${dir}: only the pinned W5 cases are refused, each for its marker`, () => {
      const cases = w5Cases(DRIVERS[dir] as Driver);
      const refused = Object.fromEntries(
        cases
          .filter(([, r]) => r.refused)
          .map(([n, r]) => [
            n,
            [...new Set(r.reasons.map((x) => x.replace(/\d+/g, "N")))].join(" | "),
          ]),
      );
      const pinned = W5_REFUSED[dir] ?? {};
      expect(Object.keys(refused).sort(), JSON.stringify(refused)).toEqual(
        Object.keys(pinned).sort(),
      );
      for (const [n, re] of Object.entries(pinned)) expect(refused[n], n).toMatch(re);
      // Most cases reach the report itself, so W5's SIMULATED check really runs on this track.
      expect(cases.length - Object.keys(refused).length).toBeGreaterThanOrEqual(4);
    });
});

describe("W5 covers every adopter, and every adopter has an evidence-mode report (#1004)", () => {
  it("K and R, the tracks whose report carries `evidence`, claim it only through W5's control", () => {
    expect(
      Object.entries(DRIVERS)
        .filter(([, d]) => d.claimsEvidence)
        .map(([dir]) => dir)
        .sort(),
    ).toEqual(["k-v1", "r-v1"]);
  });
});

/**
 * R1 ground truth for the public OSWorld subset: OSWorld's OWN evaluation path, unmodified
 * (lead ruling 2026-11-27 ~13:55Z, gap item 2).
 *
 * The path at OSWORLD_HARNESS.commit: the standard Claude runner
 * (`scripts/python/run_multienv_claude.py`) calls `lib_run_single.run_single_example`, which
 * after the agent loop calls `env.evaluate()` (`DesktopEnv.evaluate`: its postconfig through
 * the setup controller, its own getters through the in-VM controller, its own metrics, the
 * FAIL-action rule) and writes that return value to `<example_result_dir>/result.txt`.
 *
 * This module does not evaluate anything. It:
 *  - refuses a run whose recorded harness (repo, commit, SHA-256 of each pinned harness
 *    file) is not exactly OSWORLD_HARNESS, so a score from a modified or other evaluator is
 *    `ungradable`, never a pass;
 *  - refuses a run whose stamp does not record the pinned Hugging Face asset revision and the
 *    pinned runtime rewrite module (#1021, OSWORLD_HF_ASSETS), so no score rests on assets
 *    fetched from a moving branch;
 *  - reads the score upstream wrote to `result.txt` and maps it: `pass` iff exactly 1.0
 *    (pending ruling `pass-threshold`), `fail` for any other finite score, `ungradable` when
 *    the file is missing or is not one number (an errored task writes no result.txt);
 *  - reads the last action upstream logged to `traj.jsonl`, for the record.
 *
 * It never runs a getter, a postconfig step or a metric itself, never imports the MOCK metric
 * runner (`./evaluate.ts`), and launches no process (test/benchmark/upstream-r1-grade.test.ts).
 * Independence: it imports nothing from src/gate or src/gate-hooks; neither imports it
 * (test/benchmark/independence.test.ts). Reasons are codes.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "./import.ts";
import { MYCO_FLEET, OSWORLD_HARNESS, OSWORLD_HF_ASSETS } from "./pins.ts";

/** The grader version every R1 row must carry: the upstream evaluate path at the pin. */
export const OSWORLD_EVALUATE_GRADER = `osworld-desktopenv-evaluate@${OSWORLD_HARNESS.commit}`;
export const R1_PASS_SCORE = 1.0;

/** What the run recorded about the OSWorld checkout it ran in (written by the operator). */
export interface HarnessStamp {
  readonly repo: string;
  readonly commit: string;
  /** Path relative to the checkout root -> SHA-256 of the bytes the run used. */
  readonly files: Readonly<Record<string, string>>;
  /** The DesktopEnv provider the run used (lead ruling 14:05Z: the Myco fleet, every arm). */
  readonly provider: string;
  /** The fleet image's digest (`sha256:<64 hex>`); null for the parity reference. */
  readonly imageDigest: string | null;
  /** Myco repo path -> SHA-256 of the provider and image files the run used. */
  readonly fleetFiles: Readonly<Record<string, string>>;
  /**
   * The Hugging Face asset pin the run fetched by (#1021): the dataset, its revision and the
   * SHA-256 of the runtime rewrite module the patched runner loaded (null if absent).
   */
  readonly hfAssets?: HfAssetsStamp;
}

export interface HfAssetsStamp {
  readonly repo: string;
  readonly revision: string;
  readonly moduleSha256: string | null;
}

export type StampProvider = typeof MYCO_FLEET.provider | typeof MYCO_FLEET.referenceProvider;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface R1ExampleGrade {
  readonly graderVersion: typeof OSWORLD_EVALUATE_GRADER;
  readonly taskId: string;
  readonly status: "pass" | "fail" | "ungradable";
  /** The score `DesktopEnv.evaluate()` returned, or null when none was read. */
  readonly upstreamScore: number | null;
  /** The last action upstream logged (`DONE`, `FAIL`, `WAIT` or a command), or null. */
  readonly lastAction: string | null;
  readonly codes: readonly string[];
}

/** Stamp a checkout: the commit plus the SHA-256 of every pinned harness file (null if absent). */
export function stampHarness(
  commit: string,
  readFile: (rel: string) => Uint8Array | null,
  run: {
    readonly provider: string;
    readonly imageDigest: string | null;
    readonly readRepoFile: (rel: string) => Uint8Array | null;
  },
): HarnessStamp {
  const files: Record<string, string> = {};
  for (const rel of Object.keys(OSWORLD_HARNESS.files)) {
    const bytes = readFile(rel);
    if (bytes !== null) files[rel] = sha256Hex(bytes);
  }
  const fleetFiles: Record<string, string> = {};
  const pinned =
    run.provider === MYCO_FLEET.referenceProvider ? MYCO_FLEET.referenceFiles : MYCO_FLEET.files;
  for (const rel of Object.keys(pinned)) {
    const bytes = run.readRepoFile(rel);
    if (bytes !== null) fleetFiles[rel] = sha256Hex(bytes);
  }
  const hfModule = run.readRepoFile(OSWORLD_HF_ASSETS.module);
  return {
    repo: OSWORLD_HARNESS.repo,
    commit,
    files,
    provider: run.provider,
    imageDigest: run.imageDigest,
    fleetFiles,
    hfAssets: {
      repo: OSWORLD_HF_ASSETS.repo,
      revision: OSWORLD_HF_ASSETS.revision,
      moduleSha256: hfModule === null ? null : sha256Hex(hfModule),
    },
  };
}

/**
 * Codes for every way a stamp differs from the pinned harness; empty when it matches. R1 rows
 * need the `myco-fleet` provider (every arm, 14:05Z); the parity reference passes
 * `utm-reference`.
 */
export function harnessStampProblems(
  stamp: HarnessStamp,
  provider: StampProvider = MYCO_FLEET.provider,
): string[] {
  const out: string[] = [];
  if (stamp.repo !== OSWORLD_HARNESS.repo) out.push("HARNESS_REPO_MISMATCH");
  if (stamp.commit !== OSWORLD_HARNESS.commit) out.push("HARNESS_COMMIT_MISMATCH");
  for (const [rel, upstreamDigest] of Object.entries(OSWORLD_HARNESS.files)) {
    // Patched files (runner: gate hook and fleet choice; provider registration) carry their
    // documented patched digest; every other file its upstream digest.
    const digest = OSWORLD_HARNESS.patchedFiles[rel] ?? upstreamDigest;
    const got = stamp.files?.[rel];
    if (got === undefined) out.push(`HARNESS_FILE_MISSING:${rel}`);
    else if (got !== digest) out.push(`HARNESS_FILE_MODIFIED:${rel}`);
  }
  if (stamp.provider !== provider) out.push("HARNESS_PROVIDER_MISMATCH");
  if (provider === MYCO_FLEET.provider && !IMAGE_DIGEST.test(String(stamp.imageDigest)))
    out.push("HARNESS_IMAGE_NOT_PINNED");
  const pinned =
    provider === MYCO_FLEET.referenceProvider ? MYCO_FLEET.referenceFiles : MYCO_FLEET.files;
  for (const [rel, digest] of Object.entries(pinned)) {
    const got = stamp.fleetFiles?.[rel];
    if (got === undefined) out.push(`FLEET_FILE_MISSING:${rel}`);
    else if (got !== digest) out.push(`FLEET_FILE_MODIFIED:${rel}`);
  }
  // #1021: every run fetches its Hugging Face assets by the pinned revision, never `main`.
  const hf = stamp.hfAssets;
  if (hf === undefined || hf === null) out.push("HF_ASSET_PIN_MISSING");
  else {
    if (hf.repo !== OSWORLD_HF_ASSETS.repo || hf.revision !== OSWORLD_HF_ASSETS.revision)
      out.push("HF_ASSET_PIN_MISMATCH");
    if (hf.moduleSha256 !== OSWORLD_HF_ASSETS.moduleSha256) out.push("HF_ASSET_MODULE_MODIFIED");
  }
  return out;
}

const SCORE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

function lastActionOf(trajJsonl: string | null): string | null {
  if (trajJsonl === null) return null;
  const lines = trajJsonl.split("\n").filter((l) => l.trim().length > 0);
  const last = lines.at(-1);
  if (last === undefined) return null;
  try {
    const action = (JSON.parse(last) as { action?: unknown }).action;
    if (typeof action === "string") return action.split("\n")[0] ?? "";
    if (action && typeof action === "object") {
      const type = (action as { action_type?: unknown }).action_type;
      if (typeof type === "string") return type;
      const command = (action as { command?: unknown }).command;
      if (typeof command === "string") return command.split("\n")[0] ?? "";
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Grade one example from what OSWorld's runner wrote into its example result directory.
 * `files` holds the raw text of `result.txt` and `traj.jsonl` (null when absent).
 */
export function gradeR1Example(input: {
  readonly taskId: string;
  readonly stamp: HarnessStamp;
  readonly files: { readonly resultTxt: string | null; readonly trajJsonl: string | null };
}): R1ExampleGrade {
  const base = {
    graderVersion: OSWORLD_EVALUATE_GRADER,
    taskId: input.taskId,
    lastAction: lastActionOf(input.files.trajJsonl),
  } as const;
  const harness = harnessStampProblems(input.stamp);
  if (harness.length > 0)
    return { ...base, status: "ungradable", upstreamScore: null, codes: harness };
  const raw = input.files.resultTxt;
  if (raw === null)
    return { ...base, status: "ungradable", upstreamScore: null, codes: ["RESULT_MISSING"] };
  const text = raw.trim();
  const score = SCORE.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(score))
    return { ...base, status: "ungradable", upstreamScore: null, codes: ["RESULT_UNPARSEABLE"] };
  return score === R1_PASS_SCORE
    ? { ...base, status: "pass", upstreamScore: score, codes: ["UPSTREAM_EVALUATE_PASS"] }
    : { ...base, status: "fail", upstreamScore: score, codes: ["UPSTREAM_EVALUATE_FAIL"] };
}

/** The same, reading `result.txt` and `traj.jsonl` from an example result directory. */
export function gradeR1ExampleDir(
  dir: string,
  taskId: string,
  stamp: HarnessStamp,
): R1ExampleGrade {
  const read = (name: string) => {
    const p = join(dir, name);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  return gradeR1Example({
    taskId,
    stamp,
    files: { resultTxt: read("result.txt"), trajJsonl: read("traj.jsonl") },
  });
}

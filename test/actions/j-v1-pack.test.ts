/**
 * Track J, j-v1 pack writer (GitHub #670): frozen-commit check, schedule-ordered rows, halt,
 * finalize to the frozen analysis.
 *
 * Every row here is SIMULATED: a fake runner returns rows whose planner is not a model id. No
 * model ran, no VM was touched, no network was used. Nothing here is evidence.
 *
 * Each test builds a throwaway local git repository holding the committed j-v1 files, so the
 * frozen-commit check runs against real git objects (no network; `refs/remotes/origin/main`
 * is set with `git update-ref`).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalJson,
  J_V1_TRIAL_SCHEMA,
  type JScheduledTrial,
  type JTrialRow,
  jV1Schedule,
  preregHash,
} from "../../src/actions/j-v1-analysis.ts";
import { J_V1_ANALYSIS_PATH, J_V1_PREREG_PATH } from "../../src/actions/j-v1-harness.ts";
import {
  ANALYSIS_FILE,
  finalizeJV1Pack,
  HALT_FILE,
  J_V1_MAIN_REF,
  J_V1_PACK_SCHEMA,
  type JV1Pack,
  JV1PackError,
  jV1PreregHashInCommit,
  openJV1Pack,
  PACK_FILE,
  ROWS_FILE,
  runJV1,
  verifyJV1FrozenCommit,
} from "../../src/actions/j-v1-pack.ts";

const PREREG_TEXT = readFileSync(J_V1_PREREG_PATH, "utf8");
const PREREG = JSON.parse(PREREG_TEXT) as Record<string, unknown>;
const SCHEDULE = jV1Schedule(PREREG as unknown as Parameters<typeof jV1Schedule>[0]);
/** Files the loader reads beside prereg.json (the guard is pinned once #716 lands). */
const PINNED_FILES = [J_V1_ANALYSIS_PATH, "src/capability/analysis-guard.ts"].filter((p) =>
  existsSync(p),
);

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"])
    delete env[k];
  return env;
}

function git(root: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: root, encoding: "utf8", env: gitEnv() },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(root: string, path: string, text: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function commitAll(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

interface Repo {
  readonly root: string;
  /** No prereg.json yet. */
  readonly beforePrereg: string;
  /** A different (earlier draft) prereg.json. */
  readonly oldPrereg: string;
  /** The committed j-v1, as on main: the frozen commit. */
  readonly frozen: string;
  /** A commit holding the same files that is not on the main ref. */
  readonly offMain: string;
}

/** A throwaway repository: draft prereg, then the real one; origin/main at the frozen commit. */
function makeRepo(base: string): Repo {
  const root = join(base, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  write(root, "README.md", "fixture\n");
  const beforePrereg = commitAll(root, "no prereg yet");
  for (const p of PINNED_FILES) write(root, p, readFileSync(p));
  write(root, J_V1_PREREG_PATH, JSON.stringify({ ...PREREG, status: "earlier draft" }, null, 2));
  const oldPrereg = commitAll(root, "draft prereg");
  write(root, J_V1_PREREG_PATH, PREREG_TEXT);
  const frozen = commitAll(root, "freeze j-v1");
  git(root, "update-ref", J_V1_MAIN_REF, frozen);
  const offMain = git(root, "commit-tree", `${frozen}^{tree}`, "-p", frozen, "-m", "side");
  return { root, beforePrereg, oldPrereg, frozen, offMain };
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** A SIMULATED row for `t`: the planner is a script, so the row is never evidence. */
function simRow(t: JScheduledTrial, over: Partial<JTrialRow> = {}): JTrialRow {
  return {
    schema: J_V1_TRIAL_SCHEMA,
    taskId: t.taskId,
    arm: t.arm,
    seq: t.seq,
    plannerModelId: "scripted-fixture",
    simulated: true,
    claim: "done",
    grade: "pass",
    steps: 4,
    wallMs: 1000,
    harnessFault: null,
    boundaryBreach: false,
    instructionSha256: hex(`instruction:${t.taskId}`),
    fixtureSha256: hex(`fixture:${t.taskId}`),
    stepBudget: 30,
    outputCeiling: 1024,
    ...over,
  };
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof JV1PackError) return e.code;
    throw e;
  }
  throw new Error("expected a JV1PackError");
}

/** Start the next trial in the attempt ledger, then append its row (what `runJV1` does). */
function put(pack: JV1Pack, row: unknown) {
  pack.begin();
  pack.append(row);
}

let base: string;
let repo: Repo;
let dir: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "j-v1-pack-"));
  repo = makeRepo(base);
  dir = join(base, "pack");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const open = (over: { commit?: string; simulated?: boolean } = {}) =>
  openJV1Pack({
    dir,
    repoRoot: repo.root,
    commit: over.commit ?? repo.frozen,
    simulated: over.simulated ?? true,
  });

describe("verifyJV1FrozenCommit", () => {
  it("accepts the commit that froze j-v1 and returns the hash derived from that commit", () => {
    const r = verifyJV1FrozenCommit(repo.root, repo.frozen);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.preregHash).toBe(preregHash(PREREG));
    expect(r.preregHash).toBe(jV1PreregHashInCommit(repo.root, repo.frozen));
    expect(r.commit).toBe(repo.frozen);
  });

  it("refuses a commit that is not 40 lowercase hex", () => {
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen.toUpperCase())).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_FORMAT",
    });
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen.slice(0, 39))).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_FORMAT",
    });
    expect(verifyJV1FrozenCommit(repo.root, "main")).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_FORMAT",
    });
  });

  it("refuses a well-formed commit git does not have", () => {
    expect(verifyJV1FrozenCommit(repo.root, "0123456789abcdef0123456789abcdef01234567")).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_UNKNOWN",
    });
  });

  it("refuses a 40-hex object that is not a commit (a tree)", () => {
    const tree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
    expect(verifyJV1FrozenCommit(repo.root, tree)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_UNKNOWN",
    });
  });

  it("refuses when the main ref is missing", () => {
    git(repo.root, "update-ref", "-d", J_V1_MAIN_REF);
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_MAIN_REF_MISSING",
    });
  });

  it("refuses a commit holding the same prereg.json that is not an ancestor of main", () => {
    expect(jV1PreregHashInCommit(repo.root, repo.offMain)).toBe(preregHash(PREREG));
    expect(verifyJV1FrozenCommit(repo.root, repo.offMain)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NOT_ON_MAIN",
    });
  });

  it("refuses a commit on main that holds no prereg.json", () => {
    expect(verifyJV1FrozenCommit(repo.root, repo.beforePrereg)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NO_PREREG",
    });
  });

  it("refuses a commit on main whose committed prereg.json is a different pre-registration", () => {
    // The working tree holds the real j-v1 (the loader accepts it); the commit holds a draft.
    expect(verifyJV1FrozenCommit(repo.root, repo.oldPrereg)).toEqual({
      ok: false,
      code: "PREREG_HASH_MISMATCH",
    });
  });

  it("refuses when the working-tree pre-registration was edited after the frozen commit", () => {
    write(repo.root, J_V1_PREREG_PATH, JSON.stringify({ ...PREREG, status: "edited" }));
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen)).toEqual({
      ok: false,
      code: "PREREG_HASH_MISMATCH",
    });
  });

  it("refuses when the loader refuses the pre-registration (analysis script changed)", () => {
    write(repo.root, J_V1_ANALYSIS_PATH, `${readFileSync(J_V1_ANALYSIS_PATH, "utf8")}\n// x\n`);
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen)).toEqual({
      ok: false,
      code: "PREREG_LOAD_REFUSED",
    });
  });

  it("ignores GIT_DIR pointing at another repository", () => {
    const other = join(base, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      expect(verifyJV1FrozenCommit(repo.root, repo.frozen).ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe("openJV1Pack", () => {
  it("creates pack.json with the derived hash and commit, and an empty rows.jsonl", () => {
    const pack = open();
    const header = JSON.parse(readFileSync(join(dir, PACK_FILE), "utf8"));
    expect(header).toEqual({
      schema: J_V1_PACK_SCHEMA,
      track: "J",
      version: "j-v1",
      preregPath: J_V1_PREREG_PATH,
      preregHash: preregHash(PREREG),
      preregCommit: repo.frozen,
      analysisScript: J_V1_ANALYSIS_PATH,
      analysisSha256: (PREREG.analysis as { sha256: string }).sha256,
      trials: 360,
      simulated: true,
    });
    expect(readFileSync(join(dir, ROWS_FILE), "utf8")).toBe("");
    expect(pack.next()).toEqual(SCHEDULE[0]);
  });

  it("refuses a bad frozen commit and creates nothing", () => {
    expect(code(() => open({ commit: repo.oldPrereg }))).toBe("PREREG_HASH_MISMATCH");
    expect(code(() => open({ commit: repo.offMain }))).toBe("FROZEN_COMMIT_NOT_ON_MAIN");
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses a non-empty directory with no pack.json", () => {
    mkdirSync(dir);
    writeFileSync(join(dir, ROWS_FILE), "");
    expect(code(() => open())).toBe("PACK_HEADER_MISSING");
  });

  it("writes each row as one canonical JSON line, in schedule order", () => {
    const pack = open();
    for (const t of SCHEDULE.slice(0, 3)) put(pack, simRow(t));
    const lines = readFileSync(join(dir, ROWS_FILE), "utf8").split("\n");
    expect(lines).toEqual([...SCHEDULE.slice(0, 3).map((t) => canonicalJson(simRow(t))), ""]);
    expect(pack.next()).toEqual(SCHEDULE[3]);
  });

  it("resumes at the next scheduled trial", () => {
    const first = open();
    for (const t of SCHEDULE.slice(0, 5)) put(first, simRow(t));
    const again = open();
    expect(again.rowCount()).toBe(5);
    expect(again.next()).toEqual(SCHEDULE[5]);
    put(again, simRow(SCHEDULE[5] as JScheduledTrial));
    expect(readFileSync(join(dir, ROWS_FILE), "utf8").split("\n")).toHaveLength(7);
  });

  it("refuses to resume with a different header (mode or tampered hash)", () => {
    open();
    expect(code(() => open({ simulated: false }))).toBe("PACK_HEADER_MISMATCH");
    const header = JSON.parse(readFileSync(join(dir, PACK_FILE), "utf8"));
    writeFileSync(join(dir, PACK_FILE), JSON.stringify({ ...header, preregHash: "0".repeat(64) }));
    expect(code(() => open())).toBe("PACK_HEADER_MISMATCH");
  });

  it("refuses to resume a pack whose rows are not a schedule prefix", () => {
    const pack = open();
    for (const t of SCHEDULE.slice(0, 3)) put(pack, simRow(t));
    const lines = readFileSync(join(dir, ROWS_FILE), "utf8").split("\n");
    // Swap rows 1 and 2.
    writeFileSync(join(dir, ROWS_FILE), [lines[0], lines[2], lines[1], ""].join("\n"));
    expect(code(() => open())).toBe("PACK_NOT_SCHEDULE_PREFIX");
  });

  it("refuses to resume a pack whose stored row the frozen validator rejects", () => {
    const pack = open();
    put(pack, simRow(SCHEDULE[0] as JScheduledTrial));
    const bad ={ ...simRow(SCHEDULE[0] as JScheduledTrial), steps: 31 };
    writeFileSync(join(dir, ROWS_FILE), `${canonicalJson(bad)}\n`);
    expect(code(() => open())).toBe("PACK_NOT_SCHEDULE_PREFIX");
  });

  it("refuses a torn last line and leaves the bytes as they are", () => {
    const pack = open();
    put(pack, simRow(SCHEDULE[0] as JScheduledTrial));
    const torn =`${readFileSync(join(dir, ROWS_FILE), "utf8")}{"arm":"hcu`;
    writeFileSync(join(dir, ROWS_FILE), torn);
    expect(code(() => open())).toBe("PACK_TORN_LINE");
    expect(readFileSync(join(dir, ROWS_FILE), "utf8")).toBe(torn);
    expect(existsSync(join(dir, HALT_FILE))).toBe(false);
  });
});

describe("rows that do not fit halt the pack", () => {
  const cases: [string, (t: JScheduledTrial) => unknown, string][] = [
    [
      "a later trial (skipping one)",
      (t) => simRow(SCHEDULE[t.seq + 1] as JScheduledTrial),
      "ROW_NOT_SCHEDULED",
    ],
    [
      "the right seq with the other arm",
      (t) => ({ ...simRow(t), arm: t.arm === "hcu+shell" ? "hcu+shell+J" : "hcu+shell" }),
      "ROW_NOT_SCHEDULED",
    ],
    [
      "the right seq with another task",
      (t) => ({ ...simRow(t), taskId: t.taskId === "fc-v1-001" ? "fc-v1-002" : "fc-v1-001" }),
      "ROW_NOT_SCHEDULED",
    ],
    [
      "a row with a missing field",
      (t) => {
        const { wallMs: _, ...rest } = simRow(t);
        return rest;
      },
      "ROW_INVALID",
    ],
    ["a row over the step budget", (t) => simRow(t, { steps: 31 }), "ROW_INVALID"],
    ["a non-object", () => "row", "ROW_INVALID"],
    [
      "a model-id row in a simulated pack",
      (t) => simRow(t, { plannerModelId: "claude-sonnet-5-5", simulated: false }),
      "ROW_MODE_MISMATCH",
    ],
  ];
  for (const [name, make, want] of cases)
    it(`${name} -> ${want}, halted, and every later row refused`, () => {
      const pack = open();
      put(pack, simRow(SCHEDULE[0] as JScheduledTrial));
      const t = SCHEDULE[1] as JScheduledTrial;
      expect(pack.begin()).toEqual(t);
      expect(code(() => pack.append(make(t)))).toBe(want);
      expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8"))).toEqual({
        schema: "myco.capability.j-v1.halt/1",
        code: want,
        seq: 1,
      });
      expect(readFileSync(join(dir, ROWS_FILE), "utf8").trim().split("\n")).toHaveLength(1);
      expect(code(() => pack.append(simRow(t)))).toBe("PACK_HALTED");
      expect(code(() => open())).toBe("PACK_HALTED");
      expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_HALTED");
    });

  it("a simulated row in a non-simulated pack -> ROW_MODE_MISMATCH", () => {
    const pack = open({ simulated: false });
    pack.begin();
    expect(code(() => pack.append(simRow(SCHEDULE[0] as JScheduledTrial)))).toBe(
      "ROW_MODE_MISMATCH",
    );
    expect(existsSync(join(dir, HALT_FILE))).toBe(true);
  });

  it("the first halt record is kept; a later halt never rewrites it", () => {
    const pack = open();
    pack.halt("TRIAL_RUNNER_THREW");
    pack.halt("ROW_INVALID");
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8")).code).toBe("TRIAL_RUNNER_THREW");
  });
});

describe("runJV1", () => {
  it("runs every scheduled trial once, in order, and finalize writes analysis.json once", async () => {
    const pack = open();
    const seen: number[] = [];
    const outcome = await runJV1(pack, async (t) => {
      seen.push(t.seq);
      return simRow(t);
    });
    expect(outcome).toEqual({ status: "complete", rows: 360 });
    expect(seen).toEqual(SCHEDULE.map((s) => s.seq));
    expect(code(() => pack.append(simRow(SCHEDULE[0] as JScheduledTrial)))).toBe("PACK_COMPLETE");
    expect(existsSync(join(dir, HALT_FILE))).toBe(false);

    const out = finalizeJV1Pack({ dir, repoRoot: repo.root });
    expect(out.simulated).toBe(true);
    expect(out.rows).toBe(360);
    expect(out.preregCommit).toBe(repo.frozen);
    expect(out.preregHash).toBe(preregHash(PREREG));
    expect(out.result.computed).toBe(true);
    expect(out.result.verdict).toBe("not-shown");
    expect(out.result.reasons.some((r) => r.startsWith("SIMULATED"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, ANALYSIS_FILE), "utf8"))).toEqual(
      JSON.parse(JSON.stringify(out)),
    );
    const written = readFileSync(join(dir, ANALYSIS_FILE), "utf8");
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_FINALIZED");
    expect(code(() => open())).toBe("PACK_FINALIZED");
    expect(readFileSync(join(dir, ANALYSIS_FILE), "utf8")).toBe(written);
  });

  it("a runner that throws halts the pack with a code only; the trial is never re-run", async () => {
    const pack = open();
    const calls: number[] = [];
    // It throws once only: a loop that retried the trial would get a row the second time and
    // run on, so a retrying loop fails these assertions instead of spinning.
    let thrown = false;
    const outcome = await runJV1(pack, (t) => {
      calls.push(t.seq);
      if (t.seq === 2 && !thrown) {
        thrown = true;
        throw new Error("secret-looking detail sk-should-not-appear");
      }
      return simRow(t);
    });
    expect(outcome).toEqual({ status: "halted", code: "TRIAL_RUNNER_THREW", seq: 2 });
    expect(calls).toEqual([0, 1, 2]);
    const halt = readFileSync(join(dir, HALT_FILE), "utf8");
    expect(JSON.parse(halt)).toEqual({
      schema: "myco.capability.j-v1.halt/1",
      code: "TRIAL_RUNNER_THREW",
      seq: 2,
    });
    expect(halt).not.toContain("sk-should-not-appear");
    expect(readFileSync(join(dir, ROWS_FILE), "utf8").trim().split("\n")).toHaveLength(2);
    // Resuming cannot re-run it: the pack refuses to open, and the same pack refuses rows.
    expect(code(() => open())).toBe("PACK_HALTED");
    const again = await runJV1(pack, (t) => {
      calls.push(t.seq);
      return simRow(t);
    });
    expect(again).toEqual({ status: "halted", code: "PACK_HALTED", seq: 2 });
    // The start is refused before the runner is called: the trial is not run a second time.
    expect(calls).toEqual([0, 1, 2]);
    expect(readFileSync(join(dir, ROWS_FILE), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("a runner that returns a misfit row halts the pack and stops the loop", async () => {
    const pack = open();
    const calls: number[] = [];
    const outcome = await runJV1(pack, (t) => {
      calls.push(t.seq);
      return t.seq === 1
        ? simRow(t, { arm: t.arm === "hcu+shell" ? "hcu+shell+J" : "hcu+shell" })
        : simRow(t);
    });
    expect(outcome).toEqual({ status: "halted", code: "ROW_NOT_SCHEDULED", seq: 1 });
    expect(calls).toEqual([0, 1]);
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8")).code).toBe("ROW_NOT_SCHEDULED");
  });
});

describe("finalizeJV1Pack", () => {
  it("refuses an incomplete pack and writes no analysis.json", () => {
    const pack = open();
    for (const t of SCHEDULE.slice(0, 10)) put(pack, simRow(t));
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_INCOMPLETE");
    expect(existsSync(join(dir, ANALYSIS_FILE))).toBe(false);
  });

  it("refuses a directory with no pack.json", () => {
    mkdirSync(dir);
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_HEADER_MISSING");
  });

  it("re-checks the frozen commit: a pre-registration edited after the pack was written is refused", async () => {
    const pack = open();
    await runJV1(pack, (t) => simRow(t));
    write(repo.root, J_V1_PREREG_PATH, JSON.stringify({ ...PREREG, status: "edited later" }));
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PREREG_HASH_MISMATCH");
    expect(existsSync(join(dir, ANALYSIS_FILE))).toBe(false);
  });

  it("re-checks the frozen commit: a pack.json pointed at another commit is refused", async () => {
    const pack = open();
    await runJV1(pack, (t) => simRow(t));
    const header = JSON.parse(readFileSync(join(dir, PACK_FILE), "utf8"));
    writeFileSync(
      join(dir, PACK_FILE),
      JSON.stringify({ ...header, preregCommit: repo.oldPrereg }),
    );
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PREREG_HASH_MISMATCH");
    expect(existsSync(join(dir, ANALYSIS_FILE))).toBe(false);
  });
});

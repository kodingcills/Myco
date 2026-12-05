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
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalJson,
  J_V1_TRIAL_SCHEMA,
  type JScheduledTrial,
  type JTrialRow,
  jV1Schedule,
  preregHash,
} from "../../src/actions/j-v1-analysis.ts";
import {
  jV1Git,
  readVerifiedFileAtCommit,
  verifiedIsAncestor,
} from "../../src/actions/j-v1-git.ts";
import {
  J_V1_ANALYSIS_PATH,
  J_V1_PREREG_PATH,
  jV1PreregHashAtCommit,
} from "../../src/actions/j-v1-harness.ts";
import {
  ANALYSIS_FILE,
  ATTEMPTS_FILE,
  finalizeJV1Pack,
  HALT_FILE,
  J_V1_GIT_INHERITED_ENV,
  J_V1_GIT_OPTIONS,
  J_V1_MAIN_REF,
  J_V1_PACK_SCHEMA,
  type JV1Pack,
  JV1PackError,
  jV1GitEnv,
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
    provenance: "simulated",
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
      provenance: "simulated",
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
    const bad = { ...simRow(SCHEDULE[0] as JScheduledTrial), steps: 31 };
    writeFileSync(join(dir, ROWS_FILE), `${canonicalJson(bad)}\n`);
    expect(code(() => open())).toBe("PACK_NOT_SCHEDULE_PREFIX");
  });

  it("refuses a torn last line and leaves the bytes as they are", () => {
    const pack = open();
    put(pack, simRow(SCHEDULE[0] as JScheduledTrial));
    const torn = `${readFileSync(join(dir, ROWS_FILE), "utf8")}{"arm":"hcu`;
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
      (t) =>
        simRow(t, { plannerModelId: "claude-sonnet-5-5", simulated: false, provenance: "real" }),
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

// ---------------------------------------------------------------------------------------
// Round 2 (#789 round 1 verdict): B1 claimed checks, B2 git redirection, B3 attempt ledger.
// ---------------------------------------------------------------------------------------

/** Set `vars` in process.env for the duration of `fn`, then restore. Values are never printed. */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Plain git with `extra` added to the environment: shows a route is real before it is defeated. */
function rawGit(root: string, extra: Record<string, string>, ...args: string[]) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...gitEnv(), ...extra } });
}

const lines = (file: string) => readFileSync(join(dir, file), "utf8").split("\n").slice(0, -1);
const startLine = (t: JScheduledTrial) =>
  canonicalJson({
    schema: "myco.capability.j-v1.attempt/1",
    kind: "start",
    seq: t.seq,
    taskId: t.taskId,
    arm: t.arm,
  });

describe("B1: the claimed checks are held by tests", () => {
  it("the main ref is origin/main: a freeze only on the local main branch is refused", () => {
    expect(J_V1_MAIN_REF).toBe("refs/remotes/origin/main");
    // Local `main` is at the frozen commit; origin/main is behind it.
    git(repo.root, "update-ref", "refs/remotes/origin/main", repo.oldPrereg);
    expect(git(repo.root, "rev-parse", "refs/heads/main")).toBe(repo.frozen);
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NOT_ON_MAIN",
    });
  });

  it("the id of an annotated tag pointing at the frozen commit is refused", () => {
    git(repo.root, "tag", "-a", "-m", "tag", "freeze-tag", repo.frozen);
    const tagObject = git(repo.root, "rev-parse", "refs/tags/freeze-tag");
    expect(tagObject).not.toBe(repo.frozen);
    expect(git(repo.root, "cat-file", "-t", tagObject)).toBe("tag");
    expect(verifyJV1FrozenCommit(repo.root, tagObject)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_UNKNOWN",
    });
  });

  it("resume refuses a pack whose rows.jsonl was deleted (it does not restart at seq 0)", () => {
    const pack = open();
    for (const t of SCHEDULE.slice(0, 2)) put(pack, simRow(t));
    rmSync(join(dir, ROWS_FILE));
    expect(code(() => open())).toBe("PACK_NOT_SCHEDULE_PREFIX");
  });

  it("resume refuses a pack with more rows than the schedule (361), by code", () => {
    open();
    const all = SCHEDULE.map((t) => canonicalJson(simRow(t)));
    writeFileSync(join(dir, ROWS_FILE), `${[...all, all[359]].join("\n")}\n`);
    expect(code(() => open())).toBe("PACK_NOT_SCHEDULE_PREFIX");
  });
});

describe("B2: no GIT_*/config variable and no replace ref, graft or config in the repository redirects the frozen-commit check (PATH is trusted; forged objects: B2-a below)", () => {
  it("git gets only the allowlisted variables plus the fixed settings (names checked)", () => {
    const home = join(base, "empty-home");
    const env = withEnv(
      {
        GIT_DIR: "/elsewhere/.git",
        GIT_WORK_TREE: "/elsewhere",
        GIT_COMMON_DIR: "/elsewhere/.git",
        GIT_OBJECT_DIRECTORY: "/elsewhere/objects",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: "/elsewhere/objects",
        GIT_INDEX_FILE: "/elsewhere/index",
        GIT_NAMESPACE: "x",
        GIT_GRAFT_FILE: "/elsewhere/grafts",
        GIT_SHALLOW_FILE: "/elsewhere/shallow",
        GIT_REPLACE_REF_BASE: "refs/alt/",
        GIT_CONFIG: "/elsewhere/config",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.useReplaceRefs",
        GIT_CONFIG_VALUE_0: "true",
        GIT_CONFIG_PARAMETERS: "'core.usereplacerefs'='true'",
        GIT_CONFIG_SYSTEM: "/elsewhere/system",
        GIT_EXEC_PATH: "/elsewhere/libexec",
        XDG_CONFIG_HOME: "/elsewhere/xdg",
        HOME: "/elsewhere/home",
      },
      () => jV1GitEnv(home),
    );
    expect(J_V1_GIT_INHERITED_ENV).toEqual(["PATH", "Path", "SystemRoot"]);
    const inherited = J_V1_GIT_INHERITED_ENV.filter((k) => process.env[k] !== undefined);
    expect(Object.keys(env).sort()).toEqual(
      [
        ...inherited,
        "HOME",
        "XDG_CONFIG_HOME",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CONFIG_GLOBAL",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_GRAFT_FILE",
        "GIT_TERMINAL_PROMPT",
        "LC_ALL",
      ].sort(),
    );
    for (const k of inherited) expect(env[k] === process.env[k]).toBe(true);
    expect(env.HOME).toBe(home);
    expect(env.XDG_CONFIG_HOME).toBe(home);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_NO_REPLACE_OBJECTS).toBe("1");
    expect(env.GIT_GRAFT_FILE).toBe(join(home, "no-grafts"));
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.LC_ALL).toBe("C");
    expect(J_V1_GIT_OPTIONS).toEqual([
      "--no-replace-objects",
      "-c",
      "core.useReplaceRefs=false",
      "-c",
      "core.commitGraph=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
    ]);
  });

  it("GIT_GRAFT_FILE grafting a side commit under main does not make it an ancestor", () => {
    const grafts = join(base, "grafts");
    writeFileSync(grafts, `${repo.frozen} ${repo.offMain}\n`);
    const route = rawGit(
      repo.root,
      { GIT_GRAFT_FILE: grafts },
      "merge-base",
      "--is-ancestor",
      repo.offMain,
      J_V1_MAIN_REF,
    );
    expect(route.status).toBe(0);
    withEnv({ GIT_GRAFT_FILE: grafts }, () =>
      expect(verifyJV1FrozenCommit(repo.root, repo.offMain)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_NOT_ON_MAIN",
      }),
    );
  });

  it("a graft file in the repository (info/grafts) does not make a side commit an ancestor", () => {
    writeFileSync(join(repo.root, ".git", "info", "grafts"), `${repo.frozen} ${repo.offMain}\n`);
    const route = rawGit(repo.root, {}, "merge-base", "--is-ancestor", repo.offMain, J_V1_MAIN_REF);
    expect(route.status).toBe(0);
    expect(verifyJV1FrozenCommit(repo.root, repo.offMain)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NOT_ON_MAIN",
    });
  });

  it("a replace ref does not lend a pre-registration-less commit the frozen prereg.json", () => {
    git(repo.root, "replace", repo.beforePrereg, repo.frozen);
    const route = rawGit(
      repo.root,
      {},
      "cat-file",
      "blob",
      `${repo.beforePrereg}:${J_V1_PREREG_PATH}`,
    );
    expect(route.status).toBe(0);
    expect(verifyJV1FrozenCommit(repo.root, repo.beforePrereg)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NO_PREREG",
    });
    // Not even with the repository's config asking for replace refs.
    git(repo.root, "config", "core.useReplaceRefs", "true");
    expect(verifyJV1FrozenCommit(repo.root, repo.beforePrereg).ok).toBe(false);
  });

  it("GIT_REPLACE_REF_BASE pointing at a planted replacement namespace is ignored", () => {
    git(repo.root, "update-ref", `refs/alt/${repo.beforePrereg}`, repo.frozen);
    const extra = { GIT_REPLACE_REF_BASE: "refs/alt/" };
    const route = rawGit(
      repo.root,
      extra,
      "cat-file",
      "blob",
      `${repo.beforePrereg}:${J_V1_PREREG_PATH}`,
    );
    expect(route.status).toBe(0);
    withEnv(extra, () =>
      expect(verifyJV1FrozenCommit(repo.root, repo.beforePrereg)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_NO_PREREG",
      }),
    );
  });

  it("global and environment config cannot re-enable a replace ref", () => {
    git(repo.root, "replace", repo.beforePrereg, repo.frozen);
    const home = join(base, "home");
    mkdirSync(home);
    writeFileSync(join(home, ".gitconfig"), "[core]\n\tuseReplaceRefs = true\n");
    mkdirSync(join(home, "git"));
    writeFileSync(join(home, "git", "config"), "[core]\n\tuseReplaceRefs = true\n");
    const cfg = join(base, "global.gitconfig");
    writeFileSync(cfg, "[core]\n\tuseReplaceRefs = true\n");
    const routes: Record<string, string>[] = [
      { HOME: home },
      { XDG_CONFIG_HOME: home },
      { GIT_CONFIG_GLOBAL: cfg },
      { GIT_CONFIG_SYSTEM: cfg },
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.useReplaceRefs",
        GIT_CONFIG_VALUE_0: "true",
      },
      { GIT_CONFIG_PARAMETERS: "'core.usereplacerefs'='true'" },
    ];
    for (const extra of routes)
      withEnv(extra, () =>
        expect(verifyJV1FrozenCommit(repo.root, repo.beforePrereg)).toEqual({
          ok: false,
          code: "FROZEN_COMMIT_NO_PREREG",
        }),
      );
  });

  it("repository-location variables pointing at another repository are ignored", () => {
    const other = join(base, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    withEnv(
      {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_COMMON_DIR: join(other, ".git"),
        GIT_OBJECT_DIRECTORY: join(other, ".git", "objects"),
        GIT_NAMESPACE: "elsewhere",
      },
      () => expect(verifyJV1FrozenCommit(repo.root, repo.frozen).ok).toBe(true),
    );
  });
});

/** The loose-object file of `id` in `root`'s repository. */
const loosePath = (root: string, id: string) =>
  join(root, ".git", "objects", id.slice(0, 2), id.slice(2));

/** Overwrite the stored object `target` with the bytes of `source` (a hand-forged object). */
function forgeLoose(root: string, target: string, source: string) {
  const path = loosePath(root, target);
  expect(existsSync(path)).toBe(true);
  chmodSync(path, 0o644);
  copyFileSync(loosePath(root, source), path);
}

/** Write a raw object of `type` with `body` (git computes its real id) and return the id. */
function hashObject(root: string, type: string, body: string): string {
  const r = spawnSync("git", ["hash-object", "-w", "-t", type, "--stdin"], {
    cwd: root,
    encoding: "utf8",
    env: gitEnv(),
    input: body,
  });
  if (r.status !== 0) throw new Error(`hash-object: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Main moves on past the freeze (two commits), and a side commit holding the frozen files
 * hangs off `beforePrereg`. Then the first commit after the freeze is forged so that its
 * parent is the side commit ("replace", the verifier's probe) or so that the side commit is a
 * second parent beside the freeze ("add"). Plain git now believes the side commit is on main.
 */
function forgeParent(root: string, mode: "replace" | "add" = "replace") {
  const frozenTree = git(root, "rev-parse", `${repo.frozen}^{tree}`);
  const after1 = git(root, "commit-tree", frozenTree, "-p", repo.frozen, "-m", "after 1");
  const after2 = git(root, "commit-tree", frozenTree, "-p", after1, "-m", "after 2");
  git(root, "update-ref", J_V1_MAIN_REF, after2);
  const side = git(root, "commit-tree", frozenTree, "-p", repo.beforePrereg, "-m", "side");
  expect(verifyJV1FrozenCommit(root, side)).toEqual({
    ok: false,
    code: "FROZEN_COMMIT_NOT_ON_MAIN",
  });
  const body = git(root, "cat-file", "commit", after1).replace(
    `parent ${repo.frozen}`,
    mode === "replace" ? `parent ${side}` : `parent ${repo.frozen}\nparent ${side}`,
  );
  const forged = hashObject(root, "commit", `${body}\n`);
  forgeLoose(root, after1, forged);
  return { side, after1, after2 };
}

describe("B2-a: every git object the check consumes is hash-verified; a forged one is refused", () => {
  it("a forged tree (a pre-registration-less commit's tree replaced by the frozen tree) is refused", () => {
    const beforeTree = git(repo.root, "rev-parse", `${repo.beforePrereg}^{tree}`);
    const frozenTree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
    forgeLoose(repo.root, beforeTree, frozenTree);
    // Plain git believes the forged tree: the commit now "holds" the frozen prereg.json.
    const route = rawGit(
      repo.root,
      {},
      "cat-file",
      "blob",
      `${repo.beforePrereg}:${J_V1_PREREG_PATH}`,
    );
    expect(route.status).toBe(0);
    expect(preregHash(JSON.parse(route.stdout))).toBe(preregHash(PREREG));
    expect(verifyJV1FrozenCommit(repo.root, repo.beforePrereg)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_OBJECT_CORRUPT",
    });
    // The analysis's lookup is the same verified one (#716): it answers nothing.
    expect(jV1PreregHashAtCommit(repo.root, repo.beforePrereg)).toBeNull();
    expect(jV1PreregHashInCommit(repo.root, repo.beforePrereg)).toBeNull();
    expect(code(() => open({ commit: repo.beforePrereg }))).toBe("FROZEN_COMMIT_OBJECT_CORRUPT");
    expect(existsSync(dir)).toBe(false);
  });

  it("a forged commit parent (a side commit spliced under main) is refused", () => {
    const { side, after2 } = forgeParent(repo.root);
    const route = rawGit(repo.root, {}, "merge-base", "--is-ancestor", side, J_V1_MAIN_REF);
    expect(route.status).toBe(0);
    expect(verifyJV1FrozenCommit(repo.root, side)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_OBJECT_CORRUPT",
    });
    expect(verifiedIsAncestor(repo.root, side, J_V1_MAIN_REF)).toBe("corrupt");
    expect(git(repo.root, "rev-parse", J_V1_MAIN_REF)).toBe(after2);
    expect(code(() => open({ commit: side }))).toBe("FROZEN_COMMIT_OBJECT_CORRUPT");
    expect(existsSync(dir)).toBe(false);
  });

  it("a forged commit that adds the side commit as a second parent is refused, and so is the real freeze behind it", () => {
    const { side } = forgeParent(repo.root, "add");
    for (const c of [side, repo.frozen]) {
      expect(rawGit(repo.root, {}, "merge-base", "--is-ancestor", c, J_V1_MAIN_REF).status).toBe(0);
      expect(verifyJV1FrozenCommit(repo.root, c)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_OBJECT_CORRUPT",
      });
    }
  });

  it("a forged blob (a draft prereg.json replaced by the frozen bytes) is refused", () => {
    const draftBlob = git(repo.root, "rev-parse", `${repo.oldPrereg}:${J_V1_PREREG_PATH}`);
    const frozenBlob = git(repo.root, "rev-parse", `${repo.frozen}:${J_V1_PREREG_PATH}`);
    expect(verifyJV1FrozenCommit(repo.root, repo.oldPrereg)).toEqual({
      ok: false,
      code: "PREREG_HASH_MISMATCH",
    });
    forgeLoose(repo.root, draftBlob, frozenBlob);
    const route = rawGit(
      repo.root,
      {},
      "cat-file",
      "blob",
      `${repo.oldPrereg}:${J_V1_PREREG_PATH}`,
    );
    expect(preregHash(JSON.parse(route.stdout))).toBe(preregHash(PREREG));
    expect(verifyJV1FrozenCommit(repo.root, repo.oldPrereg)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_OBJECT_CORRUPT",
    });
    expect(jV1PreregHashAtCommit(repo.root, repo.oldPrereg)).toBeNull();
  });

  it("a forged commit object read for its tree (the draft's tree swapped for the frozen one) is refused", () => {
    // The draft commit's object is rewritten to name the frozen tree. Plain git's path lookup
    // believes it; the lookup the analysis uses must not.
    const body = git(repo.root, "cat-file", "commit", repo.oldPrereg).replace(
      /^tree [0-9a-f]{40}/,
      `tree ${git(repo.root, "rev-parse", `${repo.frozen}^{tree}`)}`,
    );
    forgeLoose(repo.root, repo.oldPrereg, hashObject(repo.root, "commit", `${body}\n`));
    const route = rawGit(
      repo.root,
      {},
      "cat-file",
      "blob",
      `${repo.oldPrereg}:${J_V1_PREREG_PATH}`,
    );
    expect(route.status).toBe(0);
    expect(preregHash(JSON.parse(route.stdout))).toBe(preregHash(PREREG));
    expect(jV1PreregHashAtCommit(repo.root, repo.oldPrereg)).toBeNull();
    // verifyJV1FrozenCommit refuses it as well (git's own rev-parse of the named commit, or
    // the verified walk, catches it first).
    expect(verifyJV1FrozenCommit(repo.root, repo.oldPrereg).ok).toBe(false);
  });

  it("packed objects are verified too: a clean repacked repository verifies; a forged object repacked under its real id is refused", () => {
    git(repo.root, "repack", "-a", "-d", "-q");
    expect(existsSync(loosePath(repo.root, repo.frozen))).toBe(false);
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen).ok).toBe(true);

    // Forge loose objects, then let git pack them: the pack stores the forged bytes under the
    // genuine ids, and the loose copies are gone.
    const fresh = mkdtempSync(join(base, "packed-"));
    const packedRepo = makeRepo(fresh);
    const beforeTree = git(packedRepo.root, "rev-parse", `${packedRepo.beforePrereg}^{tree}`);
    const frozenTree = git(packedRepo.root, "rev-parse", `${packedRepo.frozen}^{tree}`);
    forgeLoose(packedRepo.root, beforeTree, frozenTree);
    git(packedRepo.root, "repack", "-a", "-d", "-q");
    expect(existsSync(loosePath(packedRepo.root, beforeTree))).toBe(false);
    expect(readdirSync(join(packedRepo.root, ".git", "objects", "pack")).length).toBeGreaterThan(0);
    const route = rawGit(
      packedRepo.root,
      {},
      "cat-file",
      "blob",
      `${packedRepo.beforePrereg}:${J_V1_PREREG_PATH}`,
    );
    expect(route.status).toBe(0);
    expect(verifyJV1FrozenCommit(packedRepo.root, packedRepo.beforePrereg)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_OBJECT_CORRUPT",
    });
  });

  it("a forged commit parent that git packed is refused too", () => {
    const { side } = forgeParent(repo.root);
    git(repo.root, "repack", "-a", "-d", "-q");
    const route = rawGit(repo.root, {}, "merge-base", "--is-ancestor", side, J_V1_MAIN_REF);
    expect(route.status).toBe(0);
    expect(verifyJV1FrozenCommit(repo.root, side)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_OBJECT_CORRUPT",
    });
  });

  it("the verified walk finds the freeze through a merge, and refuses a commit that is off main", () => {
    const frozenTree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
    const branch = git(repo.root, "commit-tree", frozenTree, "-p", repo.beforePrereg, "-m", "b");
    const merge = git(
      repo.root,
      "commit-tree",
      frozenTree,
      "-p",
      branch,
      "-p",
      repo.frozen,
      "-m",
      "m",
    );
    git(repo.root, "update-ref", J_V1_MAIN_REF, merge);
    expect(verifiedIsAncestor(repo.root, repo.frozen, J_V1_MAIN_REF)).toBe("ancestor");
    expect(verifiedIsAncestor(repo.root, merge, J_V1_MAIN_REF)).toBe("ancestor");
    expect(verifyJV1FrozenCommit(repo.root, repo.frozen).ok).toBe(true);
    // The walk itself, not only git's merge-base, answers "not an ancestor".
    expect(verifiedIsAncestor(repo.root, repo.offMain, J_V1_MAIN_REF)).toBe("not-ancestor");
  });
});

describe("B3: the attempt ledger records each trial's start before it runs", () => {
  it("creates an empty attempts.jsonl, and runJV1 writes the start line before calling the runner", async () => {
    const pack = open();
    expect(readFileSync(join(dir, ATTEMPTS_FILE), "utf8")).toBe("");
    let checked = 0;
    const outcome = await runJV1(pack, (t) => {
      const ledger = lines(ATTEMPTS_FILE);
      expect(ledger).toHaveLength(t.seq + 1);
      expect(ledger[t.seq]).toBe(startLine(t));
      checked += 1;
      return simRow(t);
    });
    expect(outcome).toEqual({ status: "complete", rows: 360 });
    expect(checked).toBe(360);
    expect(lines(ATTEMPTS_FILE)).toEqual(SCHEDULE.map(startLine));
    expect(code(() => pack.begin())).toBe("PACK_COMPLETE");
  });

  it("a process that dies mid-trial: the next open halts TRIAL_INTERRUPTED; the trial is never re-run", async () => {
    const pack = open();
    const calls: number[] = [];
    let reached!: () => void;
    const atTrial2 = new Promise<void>((r) => {
      reached = r;
    });
    // Trial 2 never returns: the process is "killed" while it runs.
    void runJV1(pack, (t) => {
      calls.push(t.seq);
      if (t.seq === 2) {
        reached();
        return new Promise(() => {});
      }
      return simRow(t);
    });
    await atTrial2;
    expect(lines(ROWS_FILE)).toHaveLength(2);
    expect(existsSync(join(dir, HALT_FILE))).toBe(false);

    // Resume in a "new process".
    expect(code(() => open())).toBe("TRIAL_INTERRUPTED");
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8"))).toEqual({
      schema: "myco.capability.j-v1.halt/1",
      code: "TRIAL_INTERRUPTED",
      seq: 2,
    });
    // The attempt is kept, and is not an outcome: no row for it.
    expect(lines(ATTEMPTS_FILE)).toEqual([
      ...SCHEDULE.slice(0, 3).map(startLine),
      canonicalJson({
        schema: "myco.capability.j-v1.attempt/1",
        kind: "halt",
        seq: 2,
        code: "TRIAL_INTERRUPTED",
      }),
    ]);
    expect(lines(ROWS_FILE)).toHaveLength(2);
    expect(code(() => open())).toBe("PACK_HALTED");
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_HALTED");
    expect(calls).toEqual([0, 1, 2]);
  });

  it("begin, then death before the row: same refusal (the start alone is enough)", () => {
    const pack = open();
    put(pack, simRow(SCHEDULE[0] as JScheduledTrial));
    pack.begin();
    expect(code(() => open())).toBe("TRIAL_INTERRUPTED");
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8")).seq).toBe(1);
  });

  it("a deleted halted.json does not reopen a halted pack (the ledger keeps the halt)", async () => {
    const pack = open();
    await runJV1(pack, (t) => (t.seq === 1 ? simRow(t, { steps: 31 }) : simRow(t)));
    expect(existsSync(join(dir, HALT_FILE))).toBe(true);
    rmSync(join(dir, HALT_FILE));
    expect(code(() => open())).toBe("PACK_HALTED");
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_HALTED");
  });

  it("a deleted halted.json after an interrupted trial does not reopen it either", () => {
    const pack = open();
    pack.begin();
    expect(code(() => open())).toBe("TRIAL_INTERRUPTED");
    rmSync(join(dir, HALT_FILE));
    expect(code(() => open())).toBe("PACK_HALTED");
  });

  it("a halt line that is not the last line still halts: later valid starts and rows do not clear it", () => {
    const pack = open();
    for (const t of SCHEDULE.slice(0, 2)) put(pack, simRow(t));
    const halt = canonicalJson({
      schema: "myco.capability.j-v1.attempt/1",
      kind: "halt",
      seq: 2,
      code: "TRIAL_RUNNER_THREW",
    });
    const later = SCHEDULE.slice(2, 4) as JScheduledTrial[];
    // Starts and rows for trials 2 and 3 written by hand after the halt line; no halted.json.
    writeFileSync(
      join(dir, ATTEMPTS_FILE),
      `${[...SCHEDULE.slice(0, 2).map(startLine), halt, ...later.map(startLine)].join("\n")}\n`,
    );
    writeFileSync(
      join(dir, ROWS_FILE),
      `${SCHEDULE.slice(0, 4)
        .map((t) => canonicalJson(simRow(t)))
        .join("\n")}\n`,
    );
    expect(existsSync(join(dir, HALT_FILE))).toBe(false);
    expect(lines(ATTEMPTS_FILE)).toHaveLength(5);
    expect(lines(ATTEMPTS_FILE)[2]).toBe(halt);
    expect(code(() => open())).toBe("PACK_HALTED");
    expect(code(() => finalizeJV1Pack({ dir, repoRoot: repo.root }))).toBe("PACK_HALTED");
    expect(existsSync(join(dir, ANALYSIS_FILE))).toBe(false);
  });

  it("halted.json alone (no halt line in the ledger) halts open", () => {
    const pack = open();
    for (const t of SCHEDULE.slice(0, 2)) put(pack, simRow(t));
    writeFileSync(
      join(dir, HALT_FILE),
      `${JSON.stringify({ schema: "myco.capability.j-v1.halt/1", code: "TRIAL_RUNNER_THREW", seq: 2 })}\n`,
    );
    expect(lines(ATTEMPTS_FILE).every((l) => !l.includes('"kind":"halt"'))).toBe(true);
    expect(code(() => open())).toBe("PACK_HALTED");
  });

  it("a ledger deleted while the first trial runs (no rows yet) is refused, not read as empty", () => {
    const pack = open();
    pack.begin();
    rmSync(join(dir, ATTEMPTS_FILE));
    expect(code(() => open())).toBe("PACK_LEDGER_MISMATCH");
    expect(existsSync(join(dir, ATTEMPTS_FILE))).toBe(false);
  });

  const ledgerTamper: [string, (ledger: string[]) => string, string][] = [
    ["deleted", () => "<delete>", "PACK_LEDGER_MISMATCH"],
    [
      "truncated (fewer starts than rows)",
      (l) => `${l.slice(0, 1).join("\n")}\n`,
      "PACK_LEDGER_MISMATCH",
    ],
    ["emptied", () => "", "PACK_LEDGER_MISMATCH"],
    [
      "a start for another arm",
      (l) => `${[l[0], l[1]?.replace(/"arm":"[^"]+"/, '"arm":"other"')].join("\n")}\n`,
      "PACK_LEDGER_MISMATCH",
    ],
    ["starts reordered", (l) => `${[l[1], l[0]].join("\n")}\n`, "PACK_LEDGER_MISMATCH"],
    [
      "two starts past the last row",
      (l) =>
        `${[...l, startLine(SCHEDULE[2] as JScheduledTrial), startLine(SCHEDULE[3] as JScheduledTrial)].join("\n")}\n`,
      "PACK_LEDGER_MISMATCH",
    ],
    [
      "an unknown line kind",
      (l) => `${[...l, '{"kind":"end","schema":"myco.capability.j-v1.attempt/1"}'].join("\n")}\n`,
      "PACK_LEDGER_MISMATCH",
    ],
    [
      "a line with another schema",
      (l) => `${[...l, '{"kind":"halt"}'].join("\n")}\n`,
      "PACK_LEDGER_MISMATCH",
    ],
    ["a non-JSON line", (l) => `${[...l, "not json"].join("\n")}\n`, "PACK_LEDGER_MISMATCH"],
    ["a torn last line", (l) => `${l.join("\n")}\n{"kind":"st`, "PACK_TORN_LINE"],
  ];
  for (const [name, tamper, want] of ledgerTamper)
    it(`resume refuses an attempt ledger that is ${name} -> ${want}`, () => {
      const pack = open();
      for (const t of SCHEDULE.slice(0, 2)) put(pack, simRow(t));
      const next = tamper(lines(ATTEMPTS_FILE));
      if (next === "<delete>") rmSync(join(dir, ATTEMPTS_FILE));
      else writeFileSync(join(dir, ATTEMPTS_FILE), next);
      expect(code(() => open())).toBe(want);
    });

  it("a row with no started trial halts ROW_NOT_STARTED; a second start halts TRIAL_ALREADY_STARTED", () => {
    const pack = open();
    expect(code(() => pack.append(simRow(SCHEDULE[0] as JScheduledTrial)))).toBe("ROW_NOT_STARTED");
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8")).code).toBe("ROW_NOT_STARTED");
    expect(lines(ROWS_FILE)).toHaveLength(0);
    expect(code(() => pack.begin())).toBe("PACK_HALTED");

    rmSync(dir, { recursive: true });
    const other = open();
    other.begin();
    expect(code(() => other.begin())).toBe("TRIAL_ALREADY_STARTED");
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8")).code).toBe(
      "TRIAL_ALREADY_STARTED",
    );
    expect(lines(ATTEMPTS_FILE).filter((l) => l.includes('"kind":"start"'))).toHaveLength(1);
  });
});

describe("N4: the pack keeps the row it wrote, not the caller's object", () => {
  it("a runner mutating a returned row later does not change the next prefix check", () => {
    const pack = open();
    const first = simRow(SCHEDULE[0] as JScheduledTrial);
    put(pack, first);
    (first as { arm: string }).arm = "mutated";
    (first as { steps: number }).steps = 999;
    put(pack, simRow(SCHEDULE[1] as JScheduledTrial));
    expect(pack.rowCount()).toBe(2);
    expect(existsSync(join(dir, HALT_FILE))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// #826: properties of the in-process object parsers that were correct but held by no test
// (#789 round-3 S1/S2/S3). Every object below is genuine (it hashes to its own id); what is
// tested is how the verified bytes are read.
// ---------------------------------------------------------------------------------------

/**
 * Write a raw tree object (git computes its real id) that holds exactly one entry at `path`:
 * `mode` and `id` for the last part, one subtree per directory above it. Built as bytes, so
 * no work tree or index is touched (a case-insensitive file system cannot fold the name).
 * `parentMode` is the mode of the entry for the directory right above the last part.
 */
function treeAt(
  root: string,
  path: string,
  mode: string,
  id: string,
  parentMode = "40000",
): string {
  const parts = path.split("/");
  let entry = { mode, name: parts[parts.length - 1] as string, id };
  for (let i = parts.length - 1; i >= 0; i--) {
    const body = Buffer.concat([
      Buffer.from(`${entry.mode} ${entry.name}\0`, "utf8"),
      Buffer.from(entry.id, "hex"),
    ]);
    const r = spawnSync("git", ["hash-object", "-w", "-t", "tree", "--stdin"], {
      cwd: root,
      env: gitEnv(),
      input: body,
    });
    if (r.status !== 0) throw new Error(`hash-object tree: ${r.stderr}`);
    const tree = r.stdout.toString("latin1").trim();
    if (i === 0) return tree;
    const dirMode = i === parts.length - 1 ? parentMode : "40000";
    entry = { mode: dirMode, name: parts[i - 1] as string, id: tree };
  }
  throw new Error("unreachable");
}

/** A commit on main (child of the freeze, now main's tip) whose whole tree is `tree`. */
function onMain(root: string, tree: string, message = "on main"): string {
  const c = git(root, "commit-tree", tree, "-p", repo.frozen, "-m", message);
  git(root, "update-ref", J_V1_MAIN_REF, c);
  return c;
}

const frozenBlob = () => git(repo.root, "rev-parse", `${repo.frozen}:${J_V1_PREREG_PATH}`);

/**
 * A directory holding a `git` that lies: `rev-list` prints `listing` (and exits 0) and
 * `merge-base` exits 0; every other call runs the real git. Only `PATH` reaches the hardened
 * git (the trust boundary in the j-v1-git.ts header), so this is the one way to make git's own
 * answers lie while every object stays genuine.
 */
function lyingGitDir(listing: readonly string[]): string {
  const realGit = (process.env.PATH ?? "")
    .split(delimiter)
    .map((p) => join(p, "git"))
    .find((p) => existsSync(p));
  if (realGit === undefined) throw new Error("no git on PATH");
  const bin = mkdtempSync(join(base, "lying-git-"));
  const script = [
    "#!/bin/sh",
    'for a in "$@"; do',
    '  case "$a" in',
    `    rev-list) printf '%s\\n' ${listing.join(" ")}; exit 0 ;;`,
    "    merge-base) exit 0 ;;",
    "  esac",
    "done",
    `exec '${realGit}' "$@"`,
    "",
  ].join("\n");
  writeFileSync(join(bin, "git"), script);
  chmodSync(join(bin, "git"), 0o755);
  return bin;
}

describe("#826 S1: the parser properties of the frozen-commit check are held by tests", () => {
  it("G7': a lying, non-empty ancestry listing over genuine objects does not make a side commit an ancestor (N3: git's merge-base is not believed alone)", () => {
    // offMain is a child of the freeze: genuine, holds the frozen prereg.json, not on main.
    const listing = [repo.frozen, repo.oldPrereg, repo.beforePrereg];
    const bin = lyingGitDir(listing);
    withEnv({ PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, () => {
      // The lie is in place: git's listing is non-empty and its merge-base says yes.
      const listed = jV1Git(repo.root, [
        "rev-list",
        "--ancestry-path",
        `${repo.offMain}..${repo.frozen}`,
      ]);
      expect(listed.status).toBe(0);
      expect(listed.stdout.toString("latin1").split("\n").filter(Boolean)).toEqual(listing);
      expect(
        jV1Git(repo.root, ["merge-base", "--is-ancestor", repo.offMain, J_V1_MAIN_REF]).status,
      ).toBe(0);
      // Every listed object verifies, yet no path through verified parents reaches offMain.
      expect(verifiedIsAncestor(repo.root, repo.offMain, J_V1_MAIN_REF)).toBe("not-ancestor");
      expect(verifyJV1FrozenCommit(repo.root, repo.offMain)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_NOT_ON_MAIN",
      });
      expect(code(() => open({ commit: repo.offMain }))).toBe("FROZEN_COMMIT_NOT_ON_MAIN");
      // The same lying git still lets the genuine freeze through.
      expect(verifyJV1FrozenCommit(repo.root, repo.frozen).ok).toBe(true);
    });
    expect(existsSync(dir)).toBe(false);
  });

  it("X6: a `parent <side>` line in a main commit's message is not a parent", () => {
    const frozenTree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
    const side = git(repo.root, "commit-tree", frozenTree, "-p", repo.beforePrereg, "-m", "side");
    const tip = onMain(repo.root, frozenTree, `parent ${side}`);
    expect(git(repo.root, "cat-file", "commit", tip)).toContain(`\n\nparent ${side}`);
    // Real git agrees the side commit is not on main.
    expect(rawGit(repo.root, {}, "merge-base", "--is-ancestor", side, J_V1_MAIN_REF).status).toBe(
      1,
    );
    expect(verifiedIsAncestor(repo.root, side, J_V1_MAIN_REF)).toBe("not-ancestor");
    expect(verifiedIsAncestor(repo.root, repo.frozen, J_V1_MAIN_REF)).toBe("ancestor");
    expect(verifyJV1FrozenCommit(repo.root, side)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NOT_ON_MAIN",
    });
  });

  it("X5: tree entry names are compared exactly: a commit holding only PREREG.JSON holds no prereg.json", () => {
    const upper = J_V1_PREREG_PATH.replace(/prereg\.json$/, "PREREG.JSON");
    expect(upper).not.toBe(J_V1_PREREG_PATH);
    // Control: the same construction under the exact name is accepted.
    const exact = onMain(repo.root, treeAt(repo.root, J_V1_PREREG_PATH, "100644", frozenBlob()));
    expect(verifyJV1FrozenCommit(repo.root, exact).ok).toBe(true);

    const c = onMain(repo.root, treeAt(repo.root, upper, "100644", frozenBlob()));
    expect(git(repo.root, "ls-tree", "-r", "--name-only", c)).toBe(upper);
    expect(readVerifiedFileAtCommit(repo.root, c, J_V1_PREREG_PATH)).toEqual({ kind: "absent" });
    expect(verifyJV1FrozenCommit(repo.root, c)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NO_PREREG",
    });
  });

  it("X14: only a regular-file mode is read: a gitlink (160000) or symlink (120000) naming the frozen blob is no prereg.json", () => {
    for (const mode of ["160000", "120000"]) {
      const c = onMain(repo.root, treeAt(repo.root, J_V1_PREREG_PATH, mode, frozenBlob()));
      expect(git(repo.root, "ls-tree", "-r", c)).toContain(`${mode} `);
      expect(git(repo.root, "ls-tree", "-r", c)).toContain(frozenBlob());
      expect(readVerifiedFileAtCommit(repo.root, c, J_V1_PREREG_PATH)).toEqual({
        kind: "absent",
      });
      expect(verifyJV1FrozenCommit(repo.root, c)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_NO_PREREG",
      });
    }
    // Control: the executable regular-file mode is accepted.
    const exec = onMain(repo.root, treeAt(repo.root, J_V1_PREREG_PATH, "100755", frozenBlob()));
    expect(verifyJV1FrozenCommit(repo.root, exec).ok).toBe(true);
  });

  it("X6 (#959 V2): a `parent <side>` line in a main commit's header after `committer` is not a parent", () => {
    const frozenTree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
    const side = git(repo.root, "commit-tree", frozenTree, "-p", repo.beforePrereg, "-m", "side");
    const genuine = git(
      repo.root,
      "cat-file",
      "commit",
      git(repo.root, "commit-tree", frozenTree, "-p", repo.frozen, "-m", "on main"),
    );
    const [header, message] = genuine.split("\n\n") as [string, string];
    expect(header).toMatch(/\ncommitter [^\n]*$/);
    // The extra line sits inside the header, after `committer`; fsck-checked writes refuse it.
    const r = spawnSync("git", ["hash-object", "-w", "--literally", "-t", "commit", "--stdin"], {
      cwd: repo.root,
      encoding: "utf8",
      env: gitEnv(),
      input: `${header}\nparent ${side}\n\n${message}\n`,
    });
    expect(r.status).toBe(0);
    const tip = r.stdout.trim();
    git(repo.root, "update-ref", J_V1_MAIN_REF, tip);
    const stored = git(repo.root, "cat-file", "commit", tip);
    expect(stored.split("\n\n")[0]).toMatch(new RegExp(`\\ncommitter [^\\n]*\\nparent ${side}$`));
    // Real git agrees: its parents are the leading `parent` lines only.
    expect(git(repo.root, "rev-parse", `${tip}^@`)).toBe(repo.frozen);
    expect(rawGit(repo.root, {}, "merge-base", "--is-ancestor", side, J_V1_MAIN_REF).status).toBe(
      1,
    );
    expect(verifiedIsAncestor(repo.root, side, J_V1_MAIN_REF)).toBe("not-ancestor");
    expect(verifiedIsAncestor(repo.root, repo.frozen, J_V1_MAIN_REF)).toBe("ancestor");
    expect(verifyJV1FrozenCommit(repo.root, side)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NOT_ON_MAIN",
    });
  });

  it("X5 (#959 V3): tree entry names are compared exactly, not by prefix: a commit holding only prereg.json.bak or prereg.js holds no prereg.json", () => {
    for (const name of ["prereg.json.bak", "prereg.js"]) {
      const near = J_V1_PREREG_PATH.replace(/prereg\.json$/, name);
      expect(near).not.toBe(J_V1_PREREG_PATH);
      const c = onMain(repo.root, treeAt(repo.root, near, "100644", frozenBlob()));
      expect(git(repo.root, "ls-tree", "-r", "--name-only", c)).toBe(near);
      expect(readVerifiedFileAtCommit(repo.root, c, J_V1_PREREG_PATH)).toEqual({ kind: "absent" });
      expect(verifyJV1FrozenCommit(repo.root, c)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_NO_PREREG",
      });
    }
  });

  it("X14 (directories): a gitlink (160000) naming a genuine tree that holds prereg.json is not walked as a directory", () => {
    const c = onMain(
      repo.root,
      treeAt(repo.root, J_V1_PREREG_PATH, "100644", frozenBlob(), "160000"),
    );
    const parentDir = J_V1_PREREG_PATH.split("/").slice(0, -1).join("/");
    expect(git(repo.root, "ls-tree", "-r", c)).toContain(`160000 commit`);
    expect(git(repo.root, "ls-tree", "-r", c)).toContain(parentDir);
    expect(readVerifiedFileAtCommit(repo.root, c, J_V1_PREREG_PATH)).toEqual({ kind: "absent" });
    expect(verifyJV1FrozenCommit(repo.root, c)).toEqual({
      ok: false,
      code: "FROZEN_COMMIT_NO_PREREG",
    });
  });
});

describe("#826 S2: the object check is SHA-1 only (the SHA-256 branch is dropped)", () => {
  it("a SHA-256 repository is corrupt to the verified reads, and its 64-hex commit fails the format check", () => {
    const root = join(base, "sha256");
    mkdirSync(root);
    git(root, "init", "-q", "--object-format=sha256", "-b", "main");
    write(root, "README.md", "fixture\n");
    const head = commitAll(root, "sha256 commit");
    expect(head).toMatch(/^[0-9a-f]{64}$/);
    // Plain git reads it.
    expect(git(root, "cat-file", "blob", `${head}:README.md`)).toBe("fixture");
    expect(readVerifiedFileAtCommit(root, head, "README.md")).toEqual({ kind: "corrupt" });
    expect(verifiedIsAncestor(root, head, "refs/heads/main")).toBe("corrupt");
    expect(verifyJV1FrozenCommit(root, head)).toEqual({ ok: false, code: "FROZEN_COMMIT_FORMAT" });
  });

  it("a 64-hex id in the SHA-1 repository is corrupt, not looked up", () => {
    const id = hex("not an object");
    expect(readVerifiedFileAtCommit(repo.root, id, J_V1_PREREG_PATH)).toEqual({
      kind: "corrupt",
    });
    expect(verifiedIsAncestor(repo.root, id, J_V1_MAIN_REF)).toBe("corrupt");
  });
});

/** Empty or truncate the loose-object file of `id` (a damaged object, not a forged one). */
function damageLoose(root: string, id: string, how: "empty" | "truncate") {
  const path = loosePath(root, id);
  const bytes = readFileSync(path);
  chmodSync(path, 0o644);
  writeFileSync(path, how === "empty" ? Buffer.alloc(0) : bytes.subarray(0, bytes.length >> 1));
}

describe("#826 S3: a damaged object fails closed under the codes the runbook names", () => {
  for (const how of ["empty", "truncate"] as const) {
    it(`a damaged (${how}) frozen commit object -> FROZEN_COMMIT_UNKNOWN`, () => {
      damageLoose(repo.root, repo.frozen, how);
      expect(verifyJV1FrozenCommit(repo.root, repo.frozen)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_UNKNOWN",
      });
      expect(code(() => open())).toBe("FROZEN_COMMIT_UNKNOWN");
      expect(existsSync(dir)).toBe(false);
    });

    it(`a damaged (${how}) commit between main's tip and the freeze -> FROZEN_COMMIT_NOT_ON_MAIN`, () => {
      const frozenTree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
      const after1 = git(repo.root, "commit-tree", frozenTree, "-p", repo.frozen, "-m", "after 1");
      const after2 = git(repo.root, "commit-tree", frozenTree, "-p", after1, "-m", "after 2");
      git(repo.root, "update-ref", J_V1_MAIN_REF, after2);
      expect(verifyJV1FrozenCommit(repo.root, repo.frozen).ok).toBe(true);
      damageLoose(repo.root, after1, how);
      expect(verifyJV1FrozenCommit(repo.root, repo.frozen)).toEqual({
        ok: false,
        code: "FROZEN_COMMIT_NOT_ON_MAIN",
      });
      expect(code(() => open())).toBe("FROZEN_COMMIT_NOT_ON_MAIN");
      expect(existsSync(dir)).toBe(false);
    });

    it(`#959 V5: verifiedIsAncestor over a damaged (${how}) commit between main's tip and the freeze is not-ancestor (a failed ancestry listing is never a yes)`, () => {
      const frozenTree = git(repo.root, "rev-parse", `${repo.frozen}^{tree}`);
      const after1 = git(repo.root, "commit-tree", frozenTree, "-p", repo.frozen, "-m", "after 1");
      const after2 = git(repo.root, "commit-tree", frozenTree, "-p", after1, "-m", "after 2");
      git(repo.root, "update-ref", J_V1_MAIN_REF, after2);
      expect(verifiedIsAncestor(repo.root, repo.frozen, J_V1_MAIN_REF)).toBe("ancestor");
      damageLoose(repo.root, after1, how);
      // The listing verifiedIsAncestor asks git for now fails.
      expect(
        jV1Git(repo.root, ["rev-list", "--ancestry-path", `${repo.frozen}..${after2}`]).status,
      ).not.toBe(0);
      expect(verifiedIsAncestor(repo.root, repo.frozen, J_V1_MAIN_REF)).toBe("not-ancestor");
    });
  }
});

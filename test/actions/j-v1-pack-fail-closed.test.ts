/**
 * Track J, j-v1 pack writer (GitHub #670): the row check fails closed. If the frozen analysis
 * refuses a schedule prefix for anything other than the trials not run yet (for example the
 * shared guard of #716 refusing a pre-registration hash), the row is not accepted: the pack
 * halts with `ANALYSIS_REFUSED`. The analysis is replaced by a fake here to reach that path;
 * every row is SIMULATED and nothing here is evidence.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ reasons: null as string[] | null }));

vi.mock("../../src/actions/j-v1-analysis.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/actions/j-v1-analysis.ts")>();
  return {
    ...real,
    analyzeJV1: (input: Parameters<typeof real.analyzeJV1>[0]) => {
      const out = real.analyzeJV1(input);
      return fake.reasons === null ? out : { ...out, computed: false, reasons: fake.reasons };
    },
  };
});

const { J_V1_TRIAL_SCHEMA, jV1Schedule } = await import("../../src/actions/j-v1-analysis.ts");
const { J_V1_ANALYSIS_PATH, J_V1_PREREG_PATH } = await import("../../src/actions/j-v1-harness.ts");
const { HALT_FILE, J_V1_MAIN_REF, JV1PackError, openJV1Pack, ROWS_FILE } = await import(
  "../../src/actions/j-v1-pack.ts"
);

const PREREG_TEXT = readFileSync(J_V1_PREREG_PATH, "utf8");
const FIRST = jV1Schedule(JSON.parse(PREREG_TEXT))[0] as ReturnType<typeof jV1Schedule>[number];
const PINNED = [J_V1_ANALYSIS_PATH, "src/capability/analysis-guard.ts"].filter((p) =>
  existsSync(p),
);

function git(root: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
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
    { cwd: root, encoding: "utf8", env },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const row = {
  schema: J_V1_TRIAL_SCHEMA,
  taskId: FIRST.taskId,
  arm: FIRST.arm,
  seq: FIRST.seq,
  plannerModelId: "scripted-fixture",
  simulated: true,
  provenance: "simulated",
  claim: "done",
  grade: "pass",
  steps: 4,
  wallMs: 1000,
  harnessFault: null,
  boundaryBreach: false,
  instructionSha256: hex("i"),
  fixtureSha256: hex("f"),
  stepBudget: 30,
  outputCeiling: 1024,
};

let base: string;
let root: string;
let commit: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "j-v1-pack-fc-"));
  root = join(base, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  for (const p of [...PINNED, J_V1_PREREG_PATH]) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), readFileSync(p));
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "freeze");
  commit = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", J_V1_MAIN_REF, commit);
  fake.reasons = null;
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the pack's row check fails closed on any analysis refusal", () => {
  for (const reasons of [["PREREG_HASH_MISMATCH: guard"], []])
    it(`refused with ${JSON.stringify(reasons)} -> ANALYSIS_REFUSED, halted, no row`, () => {
      const dir = join(base, "pack");
      const pack = openJV1Pack({ dir, repoRoot: root, commit, simulated: true });
      fake.reasons = reasons;
      pack.begin();
      let caught: unknown;
      try {
        pack.append(row);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(JV1PackError);
      expect((caught as InstanceType<typeof JV1PackError>).code).toBe("ANALYSIS_REFUSED");
      expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf8")).code).toBe("ANALYSIS_REFUSED");
      expect(readFileSync(join(dir, ROWS_FILE), "utf8")).toBe("");
    });

  it("only the trials not run yet (DESIGN_MISSING) -> the row is accepted", () => {
    const dir = join(base, "pack");
    const pack = openJV1Pack({ dir, repoRoot: root, commit, simulated: true });
    pack.begin();
    pack.append(row);
    expect(readFileSync(join(dir, ROWS_FILE), "utf8").trim().split("\n")).toHaveLength(1);
  });
});

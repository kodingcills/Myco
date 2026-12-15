/**
 * The R2 parity sample (docs/benchmark/upstream/r2-parity-sample-v1.json), checked without any
 * live run: no Docker, no VM, no network, no model.
 *
 * - Its ten task ids are the coordinator's frozen list, in order.
 * - Every task has one known-good and one known-bad sequence, every action is a kind the loader
 *   accepts, and `paritySampleProblems` (parity.ts, the TS twin of the harness's sample path)
 *   finds nothing, with the R2 task set's multi_apps ids (read from the pinned snapshot) as the
 *   subset.
 * - Each task's `taskFile` and `taskFileSha256` name the task file at the pin, read from the
 *   pinned OSWorld snapshot (every object verified by its git id).
 * - The author record names every author, attests that none authored or read an R2 gate spec,
 *   and is dated.
 * - test/benchmark/r2_parity_sample_v1_check.py loads the file through osworld_parity.py itself
 *   (`json.load`, `SEQUENCES`, `load_task` on a stand-in OSWorld directory written from the
 *   snapshot) and compiles every tool_use command with the controller's prefix; its
 *   `sample_sha256` equals `preregSha256` here. The test prints that canonical SHA-256.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { gitSnapshotReader, parseGitSnapshot } from "../../src/benchmark/upstream/git-snapshot.ts";
import { type ParitySample, paritySampleProblems } from "../../src/benchmark/upstream/parity.ts";
import { OSWORLD_HF_ASSETS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import { preregSha256 } from "../../src/benchmark/upstream/prereg.ts";
import { R2_SNAPSHOT_PATH } from "../../src/benchmark/upstream/r2-taskset.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SAMPLE_PATH = join(ROOT, "docs/benchmark/upstream/r2-parity-sample-v1.json");
const MULTI_APPS = "evaluation_examples/examples/multi_apps";

/** The coordinator's frozen task list, in order (the author's brief). */
const FROZEN = [
  "7f35355e-02a6-45b5-b140-f0be698bcf85",
  "d9b7c649-c975-4f53-88f5-940b29c47247",
  "f5c13cdd-205c-4719-a562-348ae5cd1d91",
  "5df7b33a-9f77-4101-823e-02f863e1c1ae",
  "869de13e-bef9-4b91-ba51-f6708c40b096",
  "1f18aa87-af6f-41ef-9853-cdb8f32ebdea",
  "51f5801c-18b3-4f25-b0c3-02f85507a078",
  "3a93cae4-ad3e-403e-8c12-65303b271818",
  "bb83cab4-e5c7-42c7-a67b-e46068032b86",
  "185f29bd-5da0-40a6-b69c-ba7f4e0324ef",
];
/**
 * Task 6 (coordinator's answer on #1363, option 4): its known-good copies the task's own expected
 * output into place. GOLD_URL is the evaluator's `expected.path` at the revision
 * `OSWORLD_HF_ASSETS.revision` pins (the task is not in hf_task_pins.TASK_PINS).
 */
const GOLD_COPY_TASK = "1f18aa87-af6f-41ef-9853-cdb8f32ebdea";
const GOLD_NOTE =
  "known-good = the task's expected output copied into place at the pinned revision; no content was read";
const GOLD_URL = `https://huggingface.co/datasets/${OSWORLD_HF_ASSETS.repo}/resolve/${OSWORLD_HF_ASSETS.revision}/multi_apps/${GOLD_COPY_TASK}/Answer_Gold.docx`;
/** The action kinds the loader accepts (parity.ts ACTION; DesktopEnv.step's special actions). */
const SPECIAL = new Set(["DONE", "FAIL", "WAIT"]);

const sample = JSON.parse(readFileSync(SAMPLE_PATH, "utf8")) as ParitySample & {
  authors: {
    sequenceAuthors: {
      name: string;
      sessionRole: string;
      nonSpecAuthorAttestation?: string;
      authoredAt?: string;
    }[];
    nonSpecAuthorAttestation: string;
    authoredAt: string;
  };
  tasks: (ParitySample["tasks"][number] & {
    taskFile: string;
    taskFileSha256: string;
    knownBadReason: string;
    authoringNote: string;
  })[];
};
const reader = gitSnapshotReader(
  parseGitSnapshot(
    JSON.parse(gunzipSync(readFileSync(join(ROOT, R2_SNAPSHOT_PATH))).toString("utf8")),
  ),
  OSWORLD_PIN,
);
const tmp = mkdtempSync(join(tmpdir(), "r2-parity-sample-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("R2 parity sample v1", () => {
  it("lists the frozen ten tasks, in order", () => {
    expect(sample.tasks.map((t) => t.taskId)).toEqual(FROZEN);
  });

  it("gives every task one known-good and one known-bad sequence of accepted actions", () => {
    for (const t of sample.tasks) {
      for (const key of ["knownGood", "knownBad"] as const) {
        const seq = t[key] as { action_type?: unknown; command?: unknown }[];
        expect(Array.isArray(seq) && seq.length > 0, `${t.taskId}:${key}`).toBe(true);
        for (const a of seq) {
          const ok =
            (typeof a.action_type === "string" && SPECIAL.has(a.action_type)) ||
            (a.action_type === "tool_use" && typeof a.command === "string");
          expect(ok, `${t.taskId}:${key}:${JSON.stringify(a)}`).toBe(true);
        }
      }
      expect(t.knownBadReason, t.taskId).toMatch(/^[^\n]+$/);
    }
    const subset = new Set(
      reader
        .listDir(MULTI_APPS)
        .filter((n) => n.endsWith(".json"))
        .map((n) => n.slice(0, -".json".length)),
    );
    expect(paritySampleProblems(sample, subset)).toEqual([]);
  });

  it("names each task file at the pin, by its SHA-256", () => {
    for (const t of sample.tasks) {
      expect(t.taskFile).toBe(`${MULTI_APPS}/${t.taskId}.json`);
      const bytes = reader.readFile(t.taskFile);
      expect(createHash("sha256").update(bytes).digest("hex"), t.taskId).toBe(t.taskFileSha256);
    }
  });

  it("carries the author record", () => {
    const a = sample.authors;
    expect(a.sequenceAuthors.length).toBeGreaterThan(0);
    for (const who of a.sequenceAuthors) {
      expect(who.name).toMatch(/\S/);
      expect(who.sessionRole).toMatch(/\S/);
      expect(`${who.name} ${who.sessionRole}`).not.toMatch(/@/);
    }
    expect(a.nonSpecAuthorAttestation).toMatch(/never authored, edited or read any R2 gate spec/);
    expect(a.authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    // The continuation author (task 6's known-good) carries its own statement and date.
    const [, second] = a.sequenceAuthors;
    expect(second?.nonSpecAuthorAttestation).toMatch(
      /never authored, edited or read any R2 gate spec/,
    );
    expect(second?.authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("copies task 6's expected output into place, with no open question left", () => {
    const t = sample.tasks.find((x) => x.taskId === GOLD_COPY_TASK);
    expect(t?.authoringNote).toBe(GOLD_NOTE);
    const good = t?.knownGood as { action_type: string; command?: string }[];
    expect(good.map((x) => x.action_type)).toEqual(["tool_use", "DONE"]);
    expect(good[0]?.command).toContain(`src = '${GOLD_URL}'`);
    expect(good[0]?.command).toContain("dst = '/home/user/Desktop/Answer.docx'");
    // The known-bad still never touches Answer.docx's content.
    expect(JSON.stringify(t?.knownBad)).not.toContain("huggingface");
    expect(t?.knownBadReason).toMatch(/left unchanged/);
    expect(readFileSync(SAMPLE_PATH, "utf8")).not.toMatch(/OPEN QUESTION/);
  });

  it("loads through osworld_parity.py and has the same canonical SHA-256 there", () => {
    const osworld = join(tmp, "osworld");
    for (const t of sample.tasks) {
      const dest = join(osworld, t.taskFile);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, reader.readFile(t.taskFile));
    }
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-B",
        resolve(ROOT, "test/benchmark/r2_parity_sample_v1_check.py"),
        ROOT,
        SAMPLE_PATH,
        osworld,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as {
      sha256: string;
      taskIds: string[];
      actions: Record<string, string[]>;
      hfUrls: Record<string, string[]>;
    };
    expect(out.taskIds).toEqual(FROZEN);
    for (const id of FROZEN) {
      expect(out.actions[`${id}:known-good`]?.length, id).toBeGreaterThan(0);
      expect(out.actions[`${id}:known-bad`]?.length, id).toBeGreaterThan(0);
      // Only 1f18aa87's known-good fetches anything: its evaluator's expected file, pinned.
      expect(out.hfUrls[`${id}:known-good`], id).toEqual(id === GOLD_COPY_TASK ? [GOLD_URL] : []);
      expect(out.hfUrls[`${id}:known-bad`], id).toEqual([]);
    }
    const sha = preregSha256(sample);
    expect(out.sha256).toBe(sha);
    process.stdout.write(`r2-parity-sample-v1.json canonical SHA-256: ${sha}\n`);
  });
});

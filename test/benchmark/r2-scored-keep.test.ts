/**
 * R2 draft open item 7, G1 and G2 (src/benchmark/upstream/myco_r2_scored.py), fakes only.
 *
 * Writes the 35 primary task files, read from the pinned OSWorld snapshot (each object verified
 * by its git id; the same source the R2 task-set re-derivation, #1320, reads), into a stand-in
 * OSWorld directory, then runs test/benchmark/r2_scored_keep_check.py: the getter-type inventory
 * of those real configs against keptValueByGetter and the module, every primary task's
 * evaluator through a fake DesktopEnv with the keeper armed (what each called getter scored is
 * kept, by type, read-only, under its result-<i>/expected-<i> index, in a manifest naming the
 * stamp's sha256, with the stamp untouched), the not-kept codes, and the task file's digest
 * before and after the real HF rewrite. No Docker, no VM, no network, no model.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";
import { gitSnapshotReader, parseGitSnapshot } from "../../src/benchmark/upstream/git-snapshot.ts";
import { OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import { R2_SNAPSHOT_PATH } from "../../src/benchmark/upstream/r2-taskset.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT = join(ROOT, "docs/benchmark/upstream/r2-public-prereg-draft-v1.json");
const tmp = mkdtempSync(join(tmpdir(), "r2-scored-keep-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

it("keeps what OSWorld scored for every getter type in the R2 primary set, and hashes the task file", () => {
  const draft = JSON.parse(readFileSync(DRAFT, "utf8")) as {
    taskSelection: { tasks: { taskId: string; taskFile: string; inPrimarySet: boolean }[] };
  };
  const primary = draft.taskSelection.tasks.filter((t) => t.inPrimarySet);
  expect(primary).toHaveLength(35);
  const snap = parseGitSnapshot(
    JSON.parse(gunzipSync(readFileSync(join(ROOT, R2_SNAPSHOT_PATH))).toString("utf8")),
  );
  const reader = gitSnapshotReader(snap, OSWORLD_PIN);
  const osworld = join(tmp, "osworld");
  for (const t of primary) {
    const dest = join(osworld, t.taskFile);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, reader.readFile(t.taskFile));
  }
  const result = spawnSync(
    "python3",
    ["-I", "-B", resolve(ROOT, "test/benchmark/r2_scored_keep_check.py"), ROOT, osworld, DRAFT],
    { encoding: "utf8", timeout: 120_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran 18 tests/);
});

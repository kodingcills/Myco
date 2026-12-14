/**
 * R2 item 6 (#1308, lead ruling outer-20261214T1220Z-881deb30): per-task Hugging Face asset pins
 * for 47f7c0ce and 881deb30, by SHA-256 and size (src/benchmark/upstream/hf_task_pins.py).
 *
 * Writes the 35 R2 primary task files, read from the pinned OSWorld snapshot, into a stand-in
 * OSWorld directory, then runs test/benchmark/hf_task_pins_check.py: the pin table against the
 * 24 published values, the per-task rewrite (and hf_asset_pin's rule unchanged for every other
 * task), and the fetch guard on fake `requests` modules, which refuses a pinned file whose bytes
 * or size drift. Fakes only: an audit hook refuses every socket connect and name lookup.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";
import { gitSnapshotReader, parseGitSnapshot } from "../../src/benchmark/upstream/git-snapshot.ts";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import { OSWORLD_HF_ASSETS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import { R2_SNAPSHOT_PATH } from "../../src/benchmark/upstream/r2-taskset.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT = join(ROOT, "docs/benchmark/upstream/r2-public-prereg-draft-v1.json");
const tmp = mkdtempSync(join(tmpdir(), "hf-task-pins-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

it("pins 47f7c0ce and 881deb30 per task, by SHA-256 and size, and refuses any drift", () => {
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
    [
      "-I",
      "-B",
      resolve(ROOT, "test/benchmark/hf_task_pins_check.py"),
      resolve(ROOT, "src/benchmark/upstream"),
      osworld,
      DRAFT,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran 17 tests/);
});

it("leaves hf_asset_pin.py, whose digest R1 run stamps pin, byte-identical", () => {
  // The per-task pins live in their own module: editing hf_asset_pin.py would make every R1
  // stamp grade HF_ASSET_MODULE_MODIFIED (r1-grade.ts).
  expect(sha256Hex(readFileSync(join(ROOT, OSWORLD_HF_ASSETS.module)))).toBe(
    OSWORLD_HF_ASSETS.moduleSha256,
  );
  expect(OSWORLD_HF_ASSETS.revision).toBe("e28460ae734cb1b33901d232cef8747c20ccd677");
});

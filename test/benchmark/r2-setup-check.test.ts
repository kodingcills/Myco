/**
 * R2 draft open item 6: the setup check (scripts/r2-setup-check.py), fakes only.
 *
 * Writes the 35 primary task files, read from the pinned OSWorld snapshot (each object verified
 * by its git id), into a stand-in OSWorld directory with a .git/HEAD at the pin, then runs
 * test/benchmark/r2_setup_check_check.py: fake desktops, each with a real directory as its guest
 * filesystem (download writes a file, mkdir makes a directory, rm removes, open needs an existing
 * path), and a /execute answered from that directory as GNU stat would. A correct setup of every
 * real primary task config passes; a broken one (returns False, None or another non-True value,
 * raises, leaves a path not of the kind its config leaves there, runs on another image, reads a
 * changed task file, has a command the rule cannot read) fails, and every refusal refuses. No
 * Docker, no VM, no network, no model.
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
const tmp = mkdtempSync(join(tmpdir(), "r2-setup-check-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

it("runs every R2 primary task's real setup config through the setup check with fake desktops", () => {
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
  mkdirSync(join(osworld, ".git"), { recursive: true });
  writeFileSync(join(osworld, ".git", "HEAD"), `${OSWORLD_PIN.commit}\n`);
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
      resolve(ROOT, "test/benchmark/r2_setup_check_check.py"),
      resolve(ROOT, "scripts/r2-setup-check.py"),
      osworld,
      DRAFT,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran 13 tests/);
});

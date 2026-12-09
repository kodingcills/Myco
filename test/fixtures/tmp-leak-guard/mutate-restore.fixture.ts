import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

// Points TMPDIR outside the per-file sandbox and puts it back before the file
// ends, the shape test/plugins/helpers.ts uses. With LEAK_GUARD_RESTORE_LEAK=1
// it leaves a dir there; the sandbox must still find it, remove it, and fail.
test("changes TMPDIR, maybe leaks there, and restores it", () => {
  const outer = process.env.LEAK_GUARD_OUTER_TMP;
  expect(outer).toBeTruthy();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = outer;
  try {
    const dir = mkdtempSync(join(tmpdir(), "myco-restored-scratch-"));
    expect(dir.startsWith(outer as string)).toBe(true);
    // Without the flag it cleans up after itself: no leak.
    if (process.env.LEAK_GUARD_RESTORE_LEAK !== "1") rmSync(dir, { recursive: true, force: true });
  } finally {
    process.env.TMPDIR = previous;
  }
  expect(process.env.TMPDIR).toBe(previous);
});

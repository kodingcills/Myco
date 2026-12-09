import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

// Deliberately mutates TMPDIR inside a worker so a leak escapes the per-file
// sandbox; openFileSandbox.close() must detect the mutation and fail the run.
test("mutates TMPDIR and leaks outside the sandbox", () => {
  const outer = process.env.LEAK_GUARD_OUTER_TMP;
  expect(outer).toBeTruthy();
  process.env.TMPDIR = outer;
  const dir = mkdtempSync(join(tmpdir(), "myco-escaped-leak-"));
  expect(dir.startsWith(outer as string)).toBe(true);
});

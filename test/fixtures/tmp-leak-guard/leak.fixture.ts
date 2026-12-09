import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

// Deliberately leaks one temp dir; the leak guard must fail this run.
test("leaks a temp dir on purpose", () => {
  const dir = mkdtempSync(join(tmpdir(), "myco-deliberate-leak-"));
  expect(dir.length).toBeGreaterThan(0);
});

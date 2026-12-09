import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { expect, test } from "vitest";
import { tempDir } from "../../helpers/tmp.ts";

// Uses the helper, including from a spawned child, and fails a test on purpose
// when LEAK_GUARD_FAIL is set: the guard must still pass, because the helper
// removes the dir in afterAll whatever the test outcome.
test("makes temp dirs through the helper", () => {
  const dir = tempDir("myco-guard-clean-");
  expect(existsSync(dir)).toBe(true);
  // A child process inherits the redirected TMPDIR.
  const script = "process.stdout.write(require('os').tmpdir())";
  const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  expect(dir.startsWith(child.stdout)).toBe(true);
  if (process.env.LEAK_GUARD_FAIL === "1") expect("failed on purpose").toBe("passed");
});

test.runIf(process.env.LEAK_GUARD_FAIL === "1")(
  "times out holding a temp dir",
  async () => {
    tempDir("myco-guard-timeout-");
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  },
  200,
);

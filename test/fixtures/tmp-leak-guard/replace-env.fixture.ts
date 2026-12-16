import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

// Replaces process.env wholesale with a copy naming another TMPDIR, spawns a
// child that inherits the replaced env, and restores process.env unless
// LEAK_GUARD_UNRESTORED=1.
test("replaces process.env wholesale with another TMPDIR", () => {
  const outer = process.env.LEAK_GUARD_OUTER_TMP;
  expect(outer).toBeTruthy();
  const saved = process.env;
  process.env = { ...saved, TMPDIR: outer };
  try {
    const mode = process.env.LEAK_GUARD_REPLACE_LEAK === "1" ? "leak" : "clean";
    const res = spawnSync(process.execPath, [join(import.meta.dirname, "spawned-leak.mjs"), mode], {
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
  } finally {
    if (process.env.LEAK_GUARD_UNRESTORED !== "1") {
      process.env = saved;
    }
  }
});

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { socketTempDir } from "../../helpers/tmp.ts";

// Makes a socket dir at module scope, the shape that leaked in /tmp when every
// test in a file was skipped (vitest runs no hooks then, so the file's afterAll
// never removes it). The leak guard's outside-dir ledger must remove it anyway.
const prefix = process.env.LEAK_GUARD_SOCKET_PREFIX ?? "mlg-";
const dir = socketTempDir(prefix);
if (process.env.LEAK_GUARD_SOCKET_FILL === "1") writeFileSync(join(dir, "left-inside"), "x");

test("socket dir exists while the file runs", () => {
  expect(existsSync(dir)).toBe(true);
});

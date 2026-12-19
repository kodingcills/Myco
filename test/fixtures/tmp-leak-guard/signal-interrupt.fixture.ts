import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { socketTempDir } from "../../helpers/tmp.ts";

// Creates a non-empty socket dir outside the guard root, signals readiness to
// the parent test, and waits to be interrupted by SIGINT or SIGTERM.
test("waits for signal after creating a socket dir", async () => {
  const prefix = process.env.LEAK_GUARD_SOCKET_PREFIX ?? "mlsi-";
  const readyFile = process.env.LEAK_GUARD_READY_FILE;
  expect(readyFile).toBeTruthy();
  const dir = socketTempDir(prefix);
  writeFileSync(join(dir, "relay.sock"), "x");
  writeFileSync(readyFile as string, dir);
  await new Promise(() => {
    // Intentionally never resolves; the test sends SIGINT or SIGTERM.
  });
}, 60_000);

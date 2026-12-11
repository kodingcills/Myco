import * as cp from "node:child_process";
import { expect, it } from "vitest";

// Run by test/no-ssh-guard.test.ts under test/setup/no-ssh.ts: children that are not ssh or
// vssh still start, so this file passes.

it("starts node, and a program merely named like ssh is not refused", () => {
  const node = cp.spawnSync(process.execPath, ["-e", "process.stdout.write('ok')"], {
    encoding: "utf8",
  });
  expect(node.stdout).toBe("ok");
  // ENOENT, not the guard: the name only looks like ssh.
  const fake = cp.spawnSync("/no/such/dir/fake-ssh", []);
  expect((fake.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT");
  const shell = cp.spawnSync("sh", ["-c", "echo ssh-keygen"], { encoding: "utf8" });
  expect(shell.stdout.trim()).toBe("ssh-keygen");
});

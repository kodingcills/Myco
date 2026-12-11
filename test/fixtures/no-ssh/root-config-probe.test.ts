import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// Run by test/no-ssh-guard.test.ts under the repo's own vitest config, with
// NO_SSH_ROOT_PROBE=1: it then starts one swallowed `ssh -V` (prints a version, reaches no
// host), and the file must fail. In the normal suite (the variable unset) it starts nothing
// and passes.

it("starts one swallowed ssh child when asked to", () => {
  if (process.env.NO_SSH_ROOT_PROBE === "1") {
    try {
      spawnSync("ssh", ["-V"]);
    } catch {
      // swallowed on purpose: only the guard can fail this file
    }
  }
  expect(true).toBe(true);
});

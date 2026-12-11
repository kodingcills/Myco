import * as cp from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// Run by test/no-ssh-guard.test.ts under test/setup/no-ssh.ts. Every test swallows its error
// and passes, so only the guard can fail this file. Each start names its own program so the
// file's failure message can be checked for every one. None of these would reach a host even
// without the guard: `-V` prints the ssh version and the vssh paths do not exist.

const attempts: [string, () => unknown][] = [
  ["spawn ssh", () => cp.spawn("ssh", ["-V"])],
  ["spawnSync vssh path", () => cp.spawnSync("/no/such/vm/scripts/vssh", ["Get-Content x"])],
  ["execFile SSH.EXE", () => cp.execFile("C:\\Windows\\System32\\OpenSSH\\SSH.EXE", ["-V"])],
  ["execFileSync vssh.exe", () => cp.execFileSync("vssh.exe", ["status"])],
  ["exec ssh line", () => cp.exec("ssh -V")],
  ["execSync quoted vssh", () => cp.execSync('"/no/such/vm/scripts/vssh" status')],
  ["bash -c ssh", () => cp.spawnSync("bash", ["-c", "ssh -V"])],
  // #1286 round 1, note 1: the promisified forms go through the guarded promisify.custom.
  ["promisify execFile ssh", () => promisify(cp.execFile)("ssh", ["-V"])],
  ["promisify exec vssh line", () => promisify(cp.exec)("vssh status")],
];

for (const [name, attempt] of attempts) {
  it(`swallows: ${name}`, () => {
    try {
      attempt();
    } catch {
      // swallowed on purpose: only the guard can fail this file
    }
    expect(true).toBe(true);
  });
}

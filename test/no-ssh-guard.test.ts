import { exec, execFile, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { isSandboxedStub, resolveProgram, sshChild } from "./setup/no-ssh.ts";

// CLAUDE.md §7 (no VM, fakes only) and #1224 slice 5b-2: vitest.config.ts loads
// test/setup/no-ssh.ts into every test file, so no test can start the real C1 guest transport
// (`ssh`, `<vm>/scripts/vssh`). These tests run fixture files under that setup in a child
// vitest and check what fails and what passes, and run one probe file under the repo's own
// config to show the guard is loaded there. None of the fixtures could reach a host even with
// the guard gone: they start `ssh -V` or a vssh path that does not exist.

const repo = resolve(import.meta.dirname, "..");
const vitest = join(repo, "node_modules", ".bin", "vitest");
const config = join(repo, "test", "fixtures", "no-ssh", "vitest.config.ts");

interface FixtureRun {
  readonly status: number | null;
  readonly out: string;
  /** The file's own failure (an afterAll error), from vitest's JSON report. */
  readonly fileMessage: string;
  /** Status of each test in the file. */
  readonly tests: readonly string[];
}

function runVitest(args: string[], env: Record<string, string>): FixtureRun {
  const res = spawnSync(vitest, ["run", ...args, "--reporter=json"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env, CI: "1", NO_COLOR: "1" },
  });
  const out = `${res.stdout}\n${res.stderr}`;
  const report = JSON.parse(res.stdout.slice(res.stdout.indexOf("{"))) as {
    testResults: { message: string; assertionResults: { status: string }[] }[];
  };
  const file = report.testResults[0];
  return {
    status: res.status,
    out,
    fileMessage: file?.message ?? "",
    tests: (file?.assertionResults ?? []).map((a) => a.status),
  };
}

describe("no ssh or vssh child in tests", () => {
  test("a file that starts ssh or vssh fails, even when it swallows every error", () => {
    const { status, out, fileMessage, tests } = runVitest(["--config", config], {
      NO_SSH_FIXTURE: "violations.fixture.ts",
    });
    expect(status, out).not.toBe(0);
    expect(tests, out).toHaveLength(9);
    expect(
      tests.every((s) => s === "passed"),
      out,
    ).toBe(true);
    expect(fileMessage, out).toContain("9 ssh/vssh child process(es) in this file");
    for (const what of [
      "spawn(ssh)",
      "spawnSync(vssh)",
      "execFile(ssh.exe)",
      "execFileSync(vssh.exe)",
      "exec(ssh)",
      "execSync(vssh)",
      "spawnSync(bash -c ssh)",
      "promisify(execFile)(ssh)",
      "promisify(exec)(vssh)",
    ])
      expect(fileMessage, what).toContain(what);
  }, 120_000);

  test("other children still start, a name that only looks like ssh among them", () => {
    const { status, out, tests } = runVitest(["--config", config], {
      NO_SSH_FIXTURE: "clean.fixture.ts",
    });
    expect(status, out).toBe(0);
    expect(tests, out).toEqual(["passed"]);
  }, 120_000);

  test("under the suite's own config, a test file that starts ssh fails", () => {
    const probe = join("test", "fixtures", "no-ssh", "root-config-probe.test.ts");
    const withChild = runVitest([probe], { NO_SSH_ROOT_PROBE: "1" });
    expect(withChild.status, withChild.out).not.toBe(0);
    expect(withChild.tests, withChild.out).toEqual(["passed"]);
    expect(withChild.fileMessage, withChild.out).toContain("spawnSync(ssh)");
    const without = runVitest([probe], { NO_SSH_ROOT_PROBE: "0" });
    expect(without.status, without.out).toBe(0);
  }, 120_000);

  test("under the guard, promisify(execFile) and promisify(exec) still resolve to { stdout, stderr }", async () => {
    // #1286 round 1, note 1. This file runs under the repo config, so the guard is installed.
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("myco.test.no-ssh.installed")]).toBe(
      true,
    );
    const fromFile = await promisify(execFile)(process.execPath, ["-e", ""]);
    expect(fromFile).toBeTypeOf("object");
    expect(fromFile).toHaveProperty("stdout");
    expect(fromFile).toHaveProperty("stderr");
    expect(fromFile).toEqual({ stdout: "", stderr: "" });
    const fromLine = await promisify(exec)(`"${process.execPath}" -e "process.stdout.write('ok')"`);
    expect(fromLine).toEqual({ stdout: "ok", stderr: "" });
  });

  test("what counts as an ssh or vssh child", () => {
    for (const [command, args, what] of [
      ["ssh", [], "ssh"],
      ["/usr/bin/ssh", ["-F", "x"], "ssh"],
      ["SSH.exe", [], "ssh.exe"],
      ["/home/op/VMs/myco-win11/scripts/vssh", ["status"], "vssh"],
      ["C:\\tools\\vssh.EXE", [], "vssh.exe"],
      ['"/a b/vssh" status', [], "vssh"],
      ["ssh -V", [], "ssh"],
      ["bash", ["-c", "ssh -V"], "bash -c ssh"],
      ["sh", ["-lc", "  vssh status"], "sh -lc vssh"],
      ["pwsh", ["-Command", "ssh x"], "pwsh -Command ssh"],
    ] as const)
      expect(sshChild(command, args)?.what, command).toBe(what);
    for (const [command, args] of [
      ["fake-ssh", []],
      ["ssh-keygen", []],
      ["/tmp/sshd", []],
      [process.execPath, ["-e", "ssh"]],
      ["bash", ["script.sh", "ssh"]],
      ["bash", ["-c", "echo ssh"]],
      [42, []],
    ] as const)
      expect(sshChild(command, args), String(command)).toBeUndefined();
  });

  test("only a stub inside the OS temp directory (the test's own sandbox) counts as a fake", () => {
    const dir = mkdtempSync(join(tmpdir(), "no-ssh-stub-"));
    const stub = join(dir, "ssh");
    writeFileSync(stub, "#!/bin/sh\necho stub\n");
    chmodSync(stub, 0o755);
    expect(resolveProgram("ssh", dir)).toBe(stub);
    expect(isSandboxedStub("ssh", dir)).toBe(true);
    expect(isSandboxedStub(stub, undefined)).toBe(true);
    // A real program outside the temp directory, a missing one, and an empty PATH: not a stub.
    expect(isSandboxedStub(process.execPath, undefined)).toBe(false);
    expect(isSandboxedStub("ssh", join(dir, "missing"))).toBe(false);
    expect(isSandboxedStub("ssh", "")).toBe(false);
    expect(isSandboxedStub("/no/such/vm/scripts/vssh", undefined)).toBe(false);
    // Under this file's guard, the stub runs and a real or missing ssh is refused.
    const ran = spawnSync("ssh", ["x"], { encoding: "utf8", env: { PATH: dir } });
    expect(ran.stdout).toBe("stub\n");
  });
});

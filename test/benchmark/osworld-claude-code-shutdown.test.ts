import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { socketTempDir } from "../helpers/tmp.ts";

const ROOT = resolve(import.meta.dirname, "../..");
// socketTempDir keeps nested relay socket paths under the 104-byte AF_UNIX limit whatever
// TMPDIR is, and the temp helper and leak guard remove it even if beforeAll fails or times out.
// Made on first use, so a run that skips every test here makes none (#1202).
let work: string | undefined;
const workDir = (): string => {
  work ??= socketTempDir("mcs-");
  return work;
};
type Shutdown = { status: number; separateSession: boolean; survivors: string[] };
let report: Record<"terminate" | "interrupt" | "normal", Shutdown>;

afterAll(() => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true });
});

describe("runner shutdown", () => {
  beforeAll(() => {
    const result = spawnSync(
      "python3",
      [
        "-I",
        join(ROOT, "test/benchmark/osworld_route_shutdown_check.py"),
        join(ROOT, "src/osworld-route"),
        workDir(),
      ],
      { encoding: "utf8", timeout: 25_000, env: { PATH: process.env.PATH, TMPDIR: workDir() } },
    );
    expect(result.status, result.stderr).toBe(0);
    report = JSON.parse(result.stdout);
  }, 30_000);

  it("SIGTERM to the runner leaves no route child alive", () => {
    expect(report.terminate.status).toBe(143);
    expect(report.terminate.separateSession).toBe(true);
    expect(report.terminate.survivors, "route children survived SIGTERM").toEqual([]);
  });

  it("SIGINT kills both the session leader and its descendant when they ignore SIGTERM", () => {
    expect(report.interrupt.status).toBe(130);
    expect(report.interrupt.separateSession).toBe(true);
    expect(report.interrupt.survivors).toEqual([]);
  });

  it("a normal worker exit leaves no route child alive", () => {
    expect(report.normal.status).toBe(0);
    expect(report.normal.survivors).toEqual([]);
  });
});

it.each([
  ["original-fault", "predict preserves the original harness fault when cleanup fails"],
  ["permission-error", "close tolerates EPERM when probing the exited child's group"],
  ["shutdown-during-spawn", "SIGTERM during spawn defers cleanup until the child is available"],
  ["restore-handlers", "close restores the prior SIGTERM and SIGINT handlers"],
])("%s: %s", (testCase) => {
  const result = spawnSync(
    "python3",
    [
      "-IB",
      join(ROOT, "test/benchmark/osworld_route_shutdown_faults.py"),
      join(ROOT, "src/osworld-route"),
      workDir(),
      testCase,
    ],
    { encoding: "utf8", timeout: 5_000, env: { PATH: process.env.PATH, TMPDIR: workDir() } },
  );
  expect(result.status, result.stderr || result.error?.message).toBe(0);
});

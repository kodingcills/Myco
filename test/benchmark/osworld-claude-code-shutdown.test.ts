import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const work = mkdtempSync(join(tmpdir(), "mcs-"));
type Shutdown = { status: number; separateSession: boolean; survivors: string[] };
let report: Record<"terminate" | "interrupt" | "normal", Shutdown>;

beforeAll(() => {
  const result = spawnSync(
    "python3",
    [
      "-I",
      join(ROOT, "test/benchmark/osworld_route_shutdown_check.py"),
      join(ROOT, "src/osworld-route"),
      work,
    ],
    { encoding: "utf8", timeout: 25_000, env: { PATH: process.env.PATH, TMPDIR: work } },
  );
  expect(result.status, result.stderr).toBe(0);
  report = JSON.parse(result.stdout);
}, 30_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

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

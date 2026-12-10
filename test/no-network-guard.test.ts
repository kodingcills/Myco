import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { isLocalHost } from "./setup/no-network.ts";

// CLAUDE.md §7: tests use fakes, no network. vitest.config.ts loads
// test/setup/no-network.ts into every test file. These tests run fixture files
// under that setup in a child vitest and check what fails and what passes.

const repo = resolve(import.meta.dirname, "..");
const vitest = join(repo, "node_modules", ".bin", "vitest");
const config = join(repo, "test", "fixtures", "no-network", "vitest.config.ts");

interface FixtureRun {
  readonly status: number | null;
  readonly out: string;
  /** The file's own failure (an afterAll error), from vitest's JSON report. */
  readonly fileMessage: string;
  /** Status of each test in the file. */
  readonly tests: readonly string[];
}

function runFixture(fixture: string): FixtureRun {
  const res = spawnSync(vitest, ["run", "--config", config, "--reporter=json"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, NO_NETWORK_FIXTURE: fixture, CI: "1", NO_COLOR: "1" },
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

describe("no network in tests", () => {
  test("a file that reaches another host fails, even when it swallows every error", () => {
    const { status, out, fileMessage, tests } = runFixture("violations.fixture.ts");
    expect(status, out).not.toBe(0);
    // Every test in the fixture swallows its error and passes: the file fails on its own.
    expect(tests.length).toBeGreaterThan(0);
    expect(
      tests.every((s) => s === "passed"),
      out,
    ).toBe(true);
    // Each request shape in the fixture names its own target; every one must be reported.
    for (const target of [
      "fetch.invalid",
      "http-get.invalid",
      "https-request.invalid",
      "198.51.100.1",
      "198.51.100.2",
      "198.51.100.3",
      "2001:db8::1",
      "tls.invalid",
      "lookup.invalid",
      "resolve4.invalid",
      "esm.invalid",
      "resolver.invalid",
      "198.51.100.4",
      "198.51.100.5",
      "websocket.invalid",
    ])
      expect(fileMessage, target).toContain(target);
  });

  test("loopback by address and by name, and Unix sockets, still work", () => {
    const { status, out, tests } = runFixture("clean.fixture.ts");
    expect(status, out).toBe(0);
    expect(tests.length).toBeGreaterThan(0);
    expect(
      tests.every((s) => s === "passed"),
      out,
    ).toBe(true);
  });

  test("the suite's own config loads the guard into every test file", async () => {
    const { default: cfg } = await import("../vitest.config.ts");
    const setup = (cfg.test?.setupFiles ?? []) as string[];
    expect(setup.map((p) => resolve(repo, p))).toContain(
      join(repo, "test", "setup", "no-network.ts"),
    );
  });

  test("what counts as this machine", () => {
    for (const h of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]"])
      expect(isLocalHost(h), h).toBe(true);
    expect(isLocalHost("::ffff:127.0.0.1")).toBe(true);
    for (const h of ["example.com", "8.8.8.8", "2001:db8::1", "::ffff:8.8.8.8", "localhost.evil"])
      expect(isLocalHost(h), h).toBe(false);
  });
});

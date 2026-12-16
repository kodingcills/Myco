import { spawnSync } from "node:child_process";
import dns from "node:dns";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { isLocalHost } from "./setup/no-network.ts";

// CLAUDE.md §7: tests use fakes, no network. vitest.config.ts loads
// test/setup/no-network.ts into every test file. These tests run fixture files
// under that setup in a child vitest and check what fails and what passes, and
// run one probe file under the repo's own config to show the guard is loaded there.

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

const runFixture = (fixture: string): FixtureRun =>
  runVitest(["--config", config], { NO_NETWORK_FIXTURE: fixture });

/** `resolveTlsa` exists from Node 22.15; the fixture skips it where this Node lacks it. */
const hasTlsa = typeof (dns as { resolveTlsa?: unknown }).resolveTlsa === "function";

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
      "198.51.100.71",
      "198.51.100.72",
      "198.51.100.80",
      "198.51.100.81",
      "198.51.100.73",
      "198.51.100.74",
      "198.51.100.76",
      "198.51.100.78",
      "198.51.100.79",
      "lookup.invalid",
      "resolve4.invalid",
      "esm.invalid",
      "esm-dns.invalid",
      "resolver.invalid",
      "dns.resolve4(localhost)",
      "dns.resolve4(promises-resolve4.localhost)",
      "dns.resolve6(::1)",
      "dns.reverse(127.0.0.1)",
      "dns.reverse(127.0.0.2)",
      "dns.resolve4(resolver-local.localhost)",
      "dns.reverse(127.0.0.3)",
      "dns.resolve4(presolver-local.localhost)",
      "dns.reverse(127.0.0.4)",
      "connect localhost:9001 (lookup -> 93.184.216.34)",
      "connect localhost:9002 (lookup -> 1.1.1.1)",
      "connect localhost:9003 (lookup -> 93.184.216.34)",
      "connect localhost:9004 (lookup -> 93.184.216.34)",
      "connect localhost:9005 (lookup -> 93.184.216.34)",
      "connect localhost:9006 (lookup -> 93.184.216.34)",
      "connect localhost:9007 (lookup -> 93.184.216.34)",
      "udp createSocket (lookup -> 93.184.216.34)",
      "connect localhost:9009 (lookup -> 198.51.100.44)",
      "connect localhost:9010 (lookup threw: boom)",
      "connect localhost:9011 (lookup -> not-an-ip.invalid)",
      "198.51.100.4",
      "198.51.100.5",
      "websocket.invalid",
      ...(hasTlsa
        ? [
            "tlsa-cb.invalid",
            "tlsa-promises.invalid",
            "tlsa-resolver.invalid",
            "tlsa-presolver.invalid",
          ]
        : []),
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

  test("under the suite's own config, a test file that reaches another host fails", () => {
    // However vitest.config.ts is written, a swallowed request in an ordinary test file must
    // fail that file; without the request (the normal suite) the same file passes.
    const probe = join("test", "fixtures", "no-network", "root-config-probe.test.ts");
    const withRequest = runVitest([probe], { NO_NETWORK_ROOT_PROBE: "1" });
    expect(withRequest.status, withRequest.out).not.toBe(0);
    expect(withRequest.tests, withRequest.out).toEqual(["passed"]);
    expect(withRequest.fileMessage, withRequest.out).toContain("root-config-probe.invalid");
    const without = runVitest([probe], { NO_NETWORK_ROOT_PROBE: "0" });
    expect(without.status, without.out).toBe(0);
  });

  test("what counts as this machine", () => {
    for (const h of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]"])
      expect(isLocalHost(h), h).toBe(true);
    expect(isLocalHost("::ffff:127.0.0.1")).toBe(true);
    for (const h of ["example.com", "8.8.8.8", "2001:db8::1", "::ffff:8.8.8.8", "localhost.evil"])
      expect(isLocalHost(h), h).toBe(false);
  });
});

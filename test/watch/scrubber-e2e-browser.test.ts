/**
 * RS-04's page check must never pass by skipping (verifier #715 round 1, B1). The `check` CI
 * jobs install Chromium for `scrubber-e2e.test.ts`; if that install ever goes missing, the file
 * must FAIL, not skip. This runs the file in a child vitest with an empty browser directory (no
 * browser at all, as on a runner without the install step) and requires: exit 1, every test
 * failed with the install hint, none skipped, pending or todo.
 *
 * Needs no browser itself, so it runs everywhere, CI included.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const VITEST = join(ROOT, "node_modules", "vitest", "vitest.mjs");

interface Report {
  readonly numTotalTests: number;
  readonly numFailedTests: number;
  readonly numPassedTests: number;
  readonly numPendingTests: number;
  readonly numTodoTests: number;
  readonly testResults: readonly {
    readonly assertionResults: readonly {
      readonly status: string;
      readonly failureMessages: readonly string[];
    }[];
  }[];
}

describe("scrubber e2e without a browser", () => {
  it("fails every test with the install hint, and reports none skipped", () => {
    const out = join(tempDir("myco-e2e-nobrowser-out-"), "report.json");
    // The parent run's own vitest variables would make the child think it is a worker.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST")),
    );
    const r = spawnSync(
      process.execPath,
      [VITEST, "run", "test/watch/scrubber-e2e.test.ts", "--reporter=json", `--outputFile=${out}`],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 120_000,
        killSignal: "SIGKILL",
        env: { ...env, CI: "true", PLAYWRIGHT_BROWSERS_PATH: tempDir("myco-e2e-nobrowser-") },
      },
    );
    expect(r.status, `child vitest: signal ${String(r.signal)} ${r.stderr.slice(-2000)}`).toBe(1);
    const report = JSON.parse(readFileSync(out, "utf8")) as Report;
    expect(report.numTotalTests).toBeGreaterThan(0);
    expect(report).toMatchObject({
      numFailedTests: report.numTotalTests,
      numPassedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
    });
    const results = report.testResults.flatMap((f) => f.assertionResults);
    expect(results).toHaveLength(report.numTotalTests);
    for (const t of results) {
      expect(t.status).toBe("failed");
      expect(t.failureMessages.join("\n")).toContain(
        "RS-04 needs Chromium: run `pnpm exec playwright install --only-shell chromium`",
      );
    }
  }, 150_000);
});

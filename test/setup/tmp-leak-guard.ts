import { startLeakGuard, summarizeAllowed, summarizeSandboxed } from "../helpers/tmp-leak-guard.ts";

/**
 * vitest globalSetup: fail the run if tests leave entries in the temp dir
 * (#1202). See test/helpers/tmp-leak-guard.ts for how and why.
 *
 * A leak sets the exit code to 1 and prints the report instead of throwing:
 * a throw from global teardown makes vitest skip closing its projects, which
 * leaves vitest's own transform cache (`<tmpdir>/<nanoid>/ssr`) behind, the
 * very kind of leftover this guard exists to stop. Vitest never lowers a
 * non-zero exit code, so the run still fails.
 */
export default function setup(): () => void {
  const guard = startLeakGuard();
  return () => {
    let report: ReturnType<typeof guard.finish>;
    try {
      report = guard.finish();
    } catch (error) {
      process.exitCode = 1;
      process.stderr.write(`\n${error instanceof Error ? error.message : String(error)}\n\n`);
      return;
    }
    if (report.sandboxed.length > 0) {
      process.stderr.write(
        `tmp-leak-guard: per-file sandboxes removed what tests left behind: ${summarizeSandboxed(report)}\n`,
      );
    }
    if (report.allowed.length > 0) {
      process.stderr.write(
        `tmp-leak-guard: removed ${report.allowed.length} allowed leftover(s) from files owned by open PRs: ${summarizeAllowed(report)}\n`,
      );
    }
  };
}

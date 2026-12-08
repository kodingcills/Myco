import { startLeakGuard, summarizeAllowed, summarizeSandboxed } from "../helpers/tmp-leak-guard.ts";

/**
 * vitest globalSetup: fail the run if tests leave entries in the temp dir
 * (#1202). See test/helpers/tmp-leak-guard.ts for how and why.
 */
export default function setup(): () => void {
  const guard = startLeakGuard();
  return () => {
    const report = guard.finish();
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

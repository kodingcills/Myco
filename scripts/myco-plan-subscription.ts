/**
 * The shell's `--model-route subscription` seam for `myco plan run --live` (#1224): headless
 * Claude Code on the Claude subscription. Used only by `scripts/myco-plan.ts`, and only when the
 * route flag is given.
 *
 * The parent environment is handed to the subscription transport
 * (`src/baseline/hcu-shell-live/planner.ts`, `openSubscriptionTransport`) and nowhere else:
 *  - its NAMES are checked by `subscriptionPreflight`, and any API-key or other-provider
 *    variable refuses the route before anything is spawned; no value is read for that check;
 *  - only the myco-gate arm's allowlisted names (`CHILD_ENV_ALLOWLIST`: HOME, PATH, USER,
 *    LOGNAME, LANG, TERM, TMPDIR) reach the child, so the logged-in subscription under HOME is
 *    found and nothing else, the C1 guest's agent token included, is passed down.
 * This module lives apart from the guest path (`scripts/myco-plan.ts`, `src/planner/cli.ts`),
 * which never reads the environment, so the guest's agent token is never read from it
 * (test/planner/c1-guest.test.ts and test/planner/subscription-agent.test.ts pin both).
 *
 * The child runs in a fresh empty directory, made only when the route opens, so no project file
 * or CLAUDE.md is in its reach.
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubscriptionSeam } from "../src/planner/cli.ts";

export function shellSubscriptionSeam(): SubscriptionSeam {
  return {
    spawn,
    command: "claude",
    env: process.env,
    cwd: () => mkdtempSync(join(tmpdir(), "myco-plan-claude-")),
  };
}

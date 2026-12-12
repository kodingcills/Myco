/**
 * The shell's `--model-route subscription` seam for `myco plan run --live` (#1224): headless
 * Claude Code on the Claude subscription. Used only by `scripts/myco-plan.ts`, and only when the
 * route flag is given (a test drives `scripts/myco-plan.ts` with and without it).
 *
 * Of the parent environment only two things cross into `src/planner`:
 *  - its NAMES (`envNames`), which `subscriptionPreflight` checks: any API-key or other-provider
 *    variable refuses the route before anything is spawned; no value is read for that check;
 *  - the VALUES of the myco-gate arm's allowlisted names only (`childEnv`, from
 *    `CHILD_ENV_ALLOWLIST`: HOME, PATH, USER, LOGNAME, LANG, TERM, TMPDIR), so the logged-in
 *    subscription under HOME is found and nothing else, the C1 guest's agent token included,
 *    is passed down.
 * This module lives apart from the guest path (`scripts/myco-plan.ts`, `src/planner/cli.ts`,
 * `src/planner/subscription-agent.ts`), none of which reads the environment, so the guest's
 * agent token is never read from it (test/planner/c1-guest.test.ts and
 * test/planner/subscription-agent.test.ts pin both).
 *
 * Each call runs in its own fresh empty directory, removed after the call, so no project file
 * or CLAUDE.md is in its reach and nothing is left behind.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_ENV_ALLOWLIST, childEnv } from "../src/pilot/claude-cli.ts";
import type { SubscriptionSeam } from "../src/planner/cli.ts";

/** The seam, built from `env` (the parent environment by default). */
export function shellSubscriptionSeam(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SubscriptionSeam {
  return {
    spawn,
    command: "claude",
    envNames: Object.keys(env),
    childEnv: childEnv(env, CHILD_ENV_ALLOWLIST),
    workdir: {
      make: () => mkdtempSync(join(tmpdir(), "myco-plan-claude-")),
      remove: (dir) => rmSync(dir, { recursive: true, force: true }),
    },
  };
}

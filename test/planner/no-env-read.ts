/**
 * Shared textual no-env-read guard for the plan-run path (#1224, #1321 item 8).
 *
 * Only `scripts/myco-plan-subscription.ts` reads the parent environment (extracting names and
 * allowlisted values for the subscription seam). Every module on the plan path below must read
 * neither `process.env` nor the `node:process` / `process` module.
 */

export const PLAN_PATH_NO_ENV_FILES = [
  "src/planner/cli.ts",
  "src/planner/subscription-agent.ts",
  "src/planner/c1-guest.ts",
  "src/baseline/c1-guest.ts",
  "scripts/myco-plan.ts",
] as const;

/**
 * Matches direct or indirect environment reads and any static or dynamic import/require of
 * `node:process` or `process`.
 */
export const NO_ENV_READ_PATTERN =
  /process\s*(?:\?\.|\.)\s*env\b|process\s*\[\s*["'`]env["'`]\s*\]|\bMYCO_AGENT_TOKEN\b|\bfromEnv\b|\bfrom\s+["'](?:node:)?process["']|\bimport\s+["'](?:node:)?process["']|\b(?:import|require)\s*\(\s*["'`](?:node:)?process["'`]\s*\)|\{[^}]*\benv\b[^}]*\}\s*=\s*process\b|\bglobalThis\s*(?:(?:\?\.|\.)\s*process\b|\[\s*["'`]process["'`]\s*\])/;

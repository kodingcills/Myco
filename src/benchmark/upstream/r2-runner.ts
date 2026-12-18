/**
 * R2's runner wiring of the G1/G2 keeper (#1308 open item 7; ruling
 * outer-20261217T0943Z-r2-gate-spec-path, step 3). R1's runner, patch, staged modules and grader
 * are unchanged: everything here applies only to an R2 launch (`launch.ts` `r2`).
 *
 * - The keeper (`myco_r2_scored.py`, `R2_KEEPER`) is staged only by an R2 launch, at its pin
 *   (the R2 draft's `fidelityGapControls` G1/G2 `moduleSha256`). R2's staged list is R1's plus it
 *   (`scripts/r1-launch.ts` `R2_ROUTE_MODULES`).
 * - R2's runner is R1's patched runner with one more patch (`R2_RUNNER_PATCH`), applied only to
 *   the runner image's R2 checkout (`R2_OSWORLD_IN_IMAGE`): it builds a `ScoredKeeper` for the
 *   task, calls `load_example` where the runner pins the HF assets (G2, before any setup) and
 *   `arm(env)` right before `lib_run_single.run_single_example` (G1). An R2 launch refuses any
 *   other runner (`R2_RUNNER_NOT_PATCHED`), so the keeper cannot be left out.
 * - The registered task digest the keeper checks comes from the R2 pre-registration
 *   (`R2_CURRENT_PREREG`, `taskSelection.tasks[].taskFileSha256`), read by the launcher, never
 *   from the operator; a task it does not list is refused (`R2_TASK_NOT_REGISTERED`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { R2_CURRENT_PREREG } from "./prereg.ts";

/** The G1/G2 keeper as an R2 launch stages it: file name, repo path and pin. */
export const R2_KEEPER = {
  name: "myco_r2_scored.py",
  repoPath: "src/benchmark/upstream/myco_r2_scored.py",
  sha256: "922d6adbfb2f00d0d5357b73ceee171776f93326b322917069b293a315101cbb",
} as const;

/** The R2-only runner patch, applied on top of R1's runner patch (repo path). */
export const R2_RUNNER_PATCH = "src/benchmark/upstream/runner/run_multienv_claude.r2-keeper.patch";

/**
 * SHA-256 of `scripts/python/run_multienv_claude.py` at the OSWorld pin after R1's patch
 * (`OSWORLD_HARNESS.patchedAgentRunnerSha256`) and then `R2_RUNNER_PATCH`.
 */
export const R2_PATCHED_AGENT_RUNNER_SHA256 =
  "e1ed999072cdffa61c7fd1a526f8a15259954c32be08528100c7b874acdd19a0";

/** Where the runner image keeps the R2 checkout (R1's stays at /opt/osworld, unchanged). */
export const R2_OSWORLD_IN_IMAGE = "/opt/osworld-r2";

/** The runner arguments only R2's patched runner takes (both required there). */
export const R2_RUNNER_RUN_DIR_ARG = "--myco_r2_run_dir";
export const R2_RUNNER_TASK_SHA256_ARG = "--myco_r2_task_sha256";

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The `taskFileSha256` an R2 pre-registration registers for `taskId`, or null when the record is
 * not an object, lists the task other than exactly once, or gives no 64-hex digest for it.
 */
export function r2RegisteredTaskFileSha256(prereg: unknown, taskId: string): string | null {
  const tasks = (prereg as { taskSelection?: { tasks?: unknown } } | null)?.taskSelection?.tasks;
  if (!Array.isArray(tasks)) return null;
  const hits = tasks.filter(
    (t) => !!t && typeof t === "object" && (t as { taskId?: unknown }).taskId === taskId,
  ) as { taskFileSha256?: unknown }[];
  if (hits.length !== 1) return null;
  const digest = hits[0]?.taskFileSha256;
  return typeof digest === "string" && SHA256.test(digest) ? digest : null;
}

/** The current R2 pre-registration (`R2_CURRENT_PREREG`) parsed from `bytes`, or null. */
export function parseR2Prereg(bytes: Uint8Array | null): unknown {
  if (bytes === null) return null;
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/** The current R2 pre-registration read from `repoRoot`, or null when unreadable. */
export function readR2Prereg(repoRoot: string): unknown {
  try {
    return parseR2Prereg(readFileSync(join(repoRoot, R2_CURRENT_PREREG)));
  } catch {
    return null;
  }
}

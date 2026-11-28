/**
 * The snapshot every hcu+shell trial resets to. It lives in its own module so the planner's
 * `PLANNER_DIFFERENCES` (hashed into the run plan) can name it without importing the runner,
 * which imports the planner (#771). `runner.ts` re-exports it for its existing callers.
 */

/** The snapshot every trial resets to (`scripts/reset-trial-vm.sh` default, TIF-98 / TIF-734). */
export const TRIAL_SNAPSHOT = "trial-base-v4";

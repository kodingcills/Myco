/**
 * A dry run of the pilot runner on a virtual clock, with the published fc-v1 task set and
 * the reviewed config. No model, no `claude`, no VM. Kept out of `helpers.ts` so the shared
 * fixtures do not load `src/pilot/runner.ts`: only tests that run the runner import it (#830).
 */
import type { PacingConfig } from "../../src/pilot/config.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import { type PilotDriver, runPilot } from "../../src/pilot/runner.ts";
import { config, PUBLISHED, ROOT, SOURCES } from "./helpers.ts";

export async function dryRun(
  outDir: string,
  opts: {
    driver?: PilotDriver;
    pacing?: Partial<PacingConfig>;
    clock?: ReturnType<typeof virtualClock>;
    log?: string[];
  } = {},
) {
  const clock = opts.clock ?? virtualClock();
  const result = await runPilot({
    config: config(opts.pacing),
    published: PUBLISHED,
    outDir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver: opts.driver ?? fakeDriver(),
    plannerModelId: PILOT_DRY_RUN_PLANNER,
    sleep: clock.sleep,
    now: clock.now,
    log: (l) => opts.log?.push(l),
  });
  return { result, clock };
}

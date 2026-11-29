/**
 * The 30-trial R1 pilot runner (track E). Runbook: docs/benchmark/pilot-runbook.md.
 *
 *   npx tsx scripts/m2-r1-pilot.ts config                  print the reviewed config JSON
 *   npx tsx scripts/m2-r1-pilot.ts plan    [pacing]        print the launch plan and its sha256
 *   npx tsx scripts/m2-r1-pilot.ts dry-run --out DIR       SIMULATED: fake transport, $0, never evidence
 *   npx tsx scripts/m2-r1-pilot.ts status  --out DIR       ledger summary and the cost ESTIMATE
 *   npx tsx scripts/m2-r1-pilot.ts export  --out DIR --to NEW_DIR
 *   npx tsx scripts/m2-r1-pilot.ts reopen-transient --out DIR --task TASK_ID \
 *       --lead-decision "<where the lead decided>" --operator "<name>"   (#606 item 5)
 *   scripts/vm-session.sh -- node --import tsx scripts/m2-r1-pilot.ts plumbing --out PDIR \
 *       --launch-real-trials --plan-sha256 SHA [--token-file PATH]
 *   npx tsx scripts/m2-r1-pilot.ts plumbing-check --out PDIR
 *   scripts/vm-session.sh -- node --import tsx scripts/m2-r1-pilot.ts launch --out DIR \
 *       --launch-real-trials --plan-sha256 SHA --plumbing-dir PDIR [--token-file PATH] [pacing]
 *
 * #756, the Windows VM path's plumbing check (`src/pilot/plumbing.ts`): `plumbing` runs exactly
 * ONE live trial (the plan's first), serial, into a fresh PDIR, labelled `plumbing: true` and
 * never evidence. Grade it with the independent grader (`export`, `benchmark-make-requests`,
 * `benchmark-grade`) and put the grade rows at `PDIR/grades.jsonl`. `plumbing-check` then
 * prints PASS/FAIL for each property (the agent acted on the desktop, the gate fired, the
 * evaluator scored the end state) from recorded fields only, and writes
 * `PDIR/plumbing-check.json`. `launch` refuses unless PDIR passes for the same plan hash and
 * trial base (it re-evaluates PDIR itself). A failure is a harness or plumbing problem: it
 * blocks the measured run and is never counted.
 *
 * pacing: --concurrency N --delay-s S (defaults in benchmark/pilot/r1/config.json).
 *
 * `launch` starts REAL trials only when every precondition holds (`src/pilot/live-launch.ts`):
 * the subscription preflight (names only), the explicit flag, the sha256 of the plan `plan`
 * printed, the VM session lock held by `scripts/vm-session.sh`, concurrency 1, and then
 * (#604 F1, `launch` and `plumbing` alike) `claude auth status` under the agent's environment,
 * before any VM reset, run directory or trial. Otherwise it
 * prints the plan and refuses with every reason. A live trial resets the VM, seeds the task
 * document in the guest, runs headless Claude Code on the subscription, and captures the
 * persisted document host-side over the SSH tunnel (`src/pilot/vm-capture.ts`). Re-run the
 * same command to resume; `<out>/live-status.json` is the watchdog heartbeat.
 * Exit: 0 ok / complete, 1 run failed, 2 usage, 3 refused, 4 paused or incomplete,
 * 5 fail-closed stop (auth, billing/credit/quota, API key), 6 two identical failures in a row,
 * 7 the subscription's usage limit (stops at once; take it to the lead before resuming),
 * 8 the plumbing check did not pass (`plumbing-check`).
 */
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configSha256, type PacingConfig } from "../src/pilot/config.ts";
import { COST_BASIS } from "../src/pilot/cost.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../src/pilot/dry-run.ts";
import { preflightRefusal, subscriptionPreflight, trialLaunchPlan } from "../src/pilot/launch.ts";
import { loadLedger, PROGRESS_FILE, pilotStatus } from "../src/pilot/ledger.ts";
import { realLiveDeps } from "../src/pilot/live-deps.ts";
import { launchR1Live, launchR1Plumbing } from "../src/pilot/live-launch.ts";
import {
  evaluatePlumbingRun,
  formatPlumbingReport,
  PLUMBING_CHECK_FILE,
} from "../src/pilot/plumbing.ts";
import { loadReviewedConfig, publishedTasks } from "../src/pilot/reviewed.ts";
import { exportRun, runPilot } from "../src/pilot/runner.ts";
import { reopenTransientTrial, TransientReopenRefusal } from "../src/pilot/transient-reopen.ts";

class UsageError extends Error {}

const ROOT = resolve(import.meta.dirname, "..");
const [command, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const out = (s: string) => process.stdout.write(s);
const err = (s: string) => process.stderr.write(s);

function overrides(): Partial<PacingConfig> {
  const o: { concurrency?: number; interTrialDelayS?: number } = {};
  const c = flag("--concurrency");
  const d = flag("--delay-s");
  if (c !== undefined) o.concurrency = Number(c);
  if (d !== undefined) o.interTrialDelayS = Number(d);
  return o;
}

const published = publishedTasks(ROOT);
const sources = ["src/gate/families.ts", "src/gate/calc-document.ts"].map((p) => join(ROOT, p));

function printPlan(outDir: string) {
  const config = loadReviewedConfig(ROOT, published, overrides());
  const first = published.find((t) => t.taskId === config.trials[0]);
  if (first === undefined) throw new Error("pilot task missing");
  const ids = { runId: `r1p-${first.taskId}-a1`, trialKey: `r1p-${first.taskId}-a1` };
  const example = trialLaunchPlan(
    config,
    first,
    ids,
    join(resolve(outDir), "trials", ids.trialKey),
    ROOT,
  );
  const sha = configSha256(config);
  out(
    `${JSON.stringify(
      {
        pilot: "R1 pilot, 30 trials, headless Claude Code on the subscription (no API key path)",
        configSha256: sha,
        model: config.model,
        trials: config.trials,
        pacing: config.pacing,
        cost: `${COST_BASIS}; never billed USD; null when unmeasured`,
        exampleLaunch: { command: "claude", argv: example.argv, mcpServers: example.mcpServers },
      },
      null,
      2,
    )}\n`,
  );
  return sha;
}

try {
  switch (command) {
    case "config":
      out(`${JSON.stringify(loadReviewedConfig(ROOT, published), null, 2)}\n`);
      break;
    case "plan":
      printPlan(flag("--out") ?? "runs/pilot");
      break;
    case "dry-run": {
      const dir = flag("--out");
      if (dir === undefined) throw new UsageError("dry-run needs --out DIR");
      const config = loadReviewedConfig(ROOT, published, overrides());
      const clock = virtualClock(Date.now());
      const r = await runPilot({
        config,
        published,
        outDir: dir,
        repoRoot: ROOT,
        oracleSources: sources,
        driver: fakeDriver(),
        plannerModelId: PILOT_DRY_RUN_PLANNER,
        // The fake uses no subscription: pacing runs on a virtual clock, with no real wait.
        sleep: clock.sleep,
        now: clock.now,
        log: (l) => err(`${l}\n`),
      });
      out(`SIMULATED pilot dry run (never evidence): ${JSON.stringify(r)}\n`);
      process.exitCode = r.status === "complete" ? 0 : 4;
      break;
    }
    case "status": {
      const dir = flag("--out");
      if (dir === undefined) throw new UsageError("status needs --out DIR");
      const state = loadLedger(join(dir, PROGRESS_FILE));
      out(`${JSON.stringify(pilotStatus(state), null, 2)}\n`);
      break;
    }
    case "reopen-transient": {
      // #606 item 5: the lead-approved re-open of a `transientCapped` trial (one more
      // transient re-run). Refused, with nothing written, unless the trial is capped now.
      const dir = flag("--out");
      const task = flag("--task");
      const leadDecision = flag("--lead-decision");
      const operator = flag("--operator");
      if (
        dir === undefined ||
        task === undefined ||
        leadDecision === undefined ||
        operator === undefined
      )
        throw new UsageError(
          'reopen-transient needs --out DIR --task TASK_ID --lead-decision "<where the lead decided>" --operator "<name>"',
        );
      try {
        const r = reopenTransientTrial({
          outDir: dir,
          taskId: task,
          leadDecision,
          operator,
          maxAttemptsPerTrial: loadReviewedConfig(ROOT, published).pacing.maxAttemptsPerTrial,
        });
        out(`${JSON.stringify(r)}\n`);
      } catch (error) {
        if (!(error instanceof TransientReopenRefusal)) throw error;
        err(`m2-r1-pilot: ${error.message}\n`);
        process.exitCode = 3;
      }
      break;
    }
    case "export": {
      const dir = flag("--out");
      const to = flag("--to");
      if (dir === undefined || to === undefined)
        throw new UsageError("export needs --out DIR --to NEW_DIR");
      const { armRows } = exportRun(dir, to);
      out(`exported ${armRows.length} arm rows to ${resolve(to)}\n`);
      break;
    }
    case "launch": {
      const pre = subscriptionPreflight(Object.keys(process.env));
      if (!pre.ok) {
        err(`${preflightRefusal(pre)}\n`);
        process.exitCode = 3;
        break;
      }
      const dir = flag("--out");
      if (dir === undefined) throw new UsageError("launch needs --out DIR");
      printPlan(dir);
      const tokenFile = flag("--token-file");
      const r = await launchR1Live(
        {
          config: loadReviewedConfig(ROOT, published, overrides()),
          published,
          outDir: dir,
          repoRoot: ROOT,
          oracleSources: sources,
          launchRealTrials: rest.includes("--launch-real-trials"),
          planSha256: flag("--plan-sha256"),
          plumbingDir: flag("--plumbing-dir"),
        },
        realLiveDeps(ROOT, tokenFile, (l) => err(`${l}\n`)),
      );
      if (r.refusals.length > 0)
        err(`refusing to launch:\n${r.refusals.map((x) => `  - ${x}\n`).join("")}`);
      else out(`LIVE R1 pilot (cost: token-derived estimate): ${JSON.stringify(r.result)}\n`);
      process.exitCode = r.exitCode;
      break;
    }
    case "plumbing": {
      const pre = subscriptionPreflight(Object.keys(process.env));
      if (!pre.ok) {
        err(`${preflightRefusal(pre)}\n`);
        process.exitCode = 3;
        break;
      }
      const dir = flag("--out");
      if (dir === undefined) throw new UsageError("plumbing needs --out PDIR");
      printPlan(dir);
      const r = await launchR1Plumbing(
        {
          config: loadReviewedConfig(ROOT, published),
          published,
          outDir: dir,
          repoRoot: ROOT,
          oracleSources: sources,
          launchRealTrials: rest.includes("--launch-real-trials"),
          planSha256: flag("--plan-sha256"),
        },
        realLiveDeps(ROOT, flag("--token-file"), (l) => err(`${l}\n`)),
      );
      if (r.refusals.length > 0)
        err(`refusing the plumbing check:\n${r.refusals.map((x) => `  - ${x}\n`).join("")}`);
      else {
        out(`PLUMBING trial (never evidence): ${JSON.stringify(r.result)}\n`);
        if (r.plumbing !== null) out(formatPlumbingReport(r.plumbing));
        out(
          "Grade the trial with the independent grader into PDIR/grades.jsonl, then run plumbing-check.\n",
        );
      }
      process.exitCode = r.exitCode;
      break;
    }
    case "plumbing-check": {
      const dir = flag("--out");
      if (dir === undefined || !existsSync(dir))
        throw new UsageError("plumbing-check needs --out PDIR (an existing plumbing directory)");
      const r = evaluatePlumbingRun(dir);
      out(formatPlumbingReport(r));
      writeFileSync(join(dir, PLUMBING_CHECK_FILE), `${JSON.stringify(r, null, 2)}\n`);
      process.exitCode = r.pass ? 0 : 8;
      break;
    }
    default:
      throw new UsageError(`unknown command ${String(command)}`);
  }
} catch (error) {
  if (error instanceof UsageError) {
    err(`m2-r1-pilot: ${error.message}\n`);
    process.exitCode = 2;
  } else {
    err(`m2-r1-pilot: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

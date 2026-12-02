/**
 * The Linux OSWorld public path's one-trial plumbing mode (#954 item 3). PLUMBING, NOT EVIDENCE.
 *
 *   npx tsx scripts/osworld-plumbing.ts plan --run-dir DIR --run-prefix P --max-steps N
 *                                            --claude /ABS/PATH/claude [--model M] [--task ID]
 *                                            [--task-timeout SECONDS]
 *   npx tsx scripts/osworld-plumbing.ts check --run-dir DIR
 *
 * `plan` writes the run directory's plumbing manifest, OSWorld's one-task meta file and the $0
 * model route's file (src/benchmark/upstream/plumbing.ts `planOsworldPlumbing`) into a NEW
 * empty directory. It starts nothing: no runner, no VM, no container, no model. It follows lead
 * rulings (a) to (e) on #954 (2026-11-30, comment 7278713346): the route is the only model route
 * (the runner patch builds it from the route file), `--claude` is exactly one absolute executable
 * path named `claude` (no arguments, no `env` prefix, no `--settings`), and `--max-steps` and
 * `--task-timeout` are at most the ruled cap (50 steps, 1800 s). The model is the pre-registered
 * R1 model (`R1_MODEL` in src/benchmark/upstream/prereg.ts, #1094): `--model` defaults to it, and
 * any other id is refused.
 *
 * The trial itself is started by the R1 operator command, `npx tsx scripts/r1-launch.ts ...
 * --arm gate-before-done --provider myco-fleet --plumbing` (#1097), which calls the R1 launcher
 * (src/benchmark/upstream/launch.ts `launchR1Trial`, `plumbing: true`). The launcher writes the
 * same plan files into the trial's run directory with the run stamp (#1091): `check --run-dir`
 * takes that directory, `<results root>/<run id>`. `plan` is a dry plan of those files only.
 *
 * `check` evaluates the directory from its recorded files (`evaluateOsworldPlumbingRun`, with
 * the Windows plumbing check's gate code vocabulary and decision rule and the route launch audit
 * from src/integrity/osworld-shim.ts) and prints one PASS/FAIL line per property plus the steps
 * used and the wall time (ruling (b)), codes only. Exit 0 on PASS, 1 on FAIL, 2 on a usage
 * error. A FAIL is a harness or plumbing problem, never a result.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  evaluateOsworldPlumbingRun,
  formatOsworldPlumbingReport,
  PLUMBING_LABEL,
  PLUMBING_RULINGS,
  type PlumbingGateCodes,
  type PlumbingRouteAudit,
  planOsworldPlumbing,
} from "../src/benchmark/upstream/plumbing.ts";
import { R1_MODEL } from "../src/benchmark/upstream/prereg.ts";
import { REASON_CODES } from "../src/gate/api.ts";
import { auditOsworldRouteRecord } from "../src/integrity/osworld-shim.ts";
import { gateDecisionCodes } from "../src/pilot/plumbing.ts";
import { isEntryPoint } from "./entry-point.ts";

/** The gate code vocabulary and decision rule the check uses (the Windows check's). */
export const PLUMBING_GATE_CODES: PlumbingGateCodes = {
  known: REASON_CODES,
  decided: gateDecisionCodes,
};

/** The route launch audit the check uses (the shared audit, N1). */
export const PLUMBING_ROUTE_AUDIT: PlumbingRouteAudit = auditOsworldRouteRecord;

function option(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function runOsworldPlumbingCli(
  argv: readonly string[],
  out: (s: string) => void,
): 0 | 1 | 2 {
  const [command, ...rest] = argv;
  const runDir = option(rest, "--run-dir");
  if (runDir === undefined || (command !== "plan" && command !== "check")) {
    out("usage: osworld-plumbing.ts plan|check --run-dir DIR ...\n");
    return 2;
  }
  if (command === "check") {
    const result = evaluateOsworldPlumbingRun(runDir, PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT);
    out(formatOsworldPlumbingReport(result));
    return result.pass ? 0 : 1;
  }
  const task = option(rest, "--task");
  const taskTimeout = option(rest, "--task-timeout");
  const plan = planOsworldPlumbing({
    runDir,
    runPrefix: option(rest, "--run-prefix") ?? "",
    // #1094: the pre-registered R1 model unless --model is given; the plan refuses any other.
    modelId: option(rest, "--model") ?? R1_MODEL.id,
    maxSteps: Number(option(rest, "--max-steps")),
    claudeCommand: option(rest, "--claude") ?? "",
    ...(task !== undefined ? { taskId: task } : {}),
    ...(taskTimeout !== undefined ? { taskTimeoutS: Number(taskTimeout) } : {}),
  });
  if ("refusals" in plan) {
    out(`REFUSED: ${plan.refusals.join("; ")}\n`);
    return 2;
  }
  if (existsSync(runDir) && readdirSync(runDir).length > 0) {
    out("REFUSED: the run directory is not empty: a plumbing run starts in a new directory\n");
    return 2;
  }
  mkdirSync(runDir, { recursive: true });
  for (const [name, content] of Object.entries(plan.files))
    writeFileSync(join(runDir, name), content, { flag: "wx" });
  out(
    [
      `PLANNED (${PLUMBING_LABEL}): task ${plan.manifest.taskId}, run ${plan.manifest.runId}, arm ${plan.manifest.arm}, route ${plan.manifest.modelRoute}`,
      `  wrote ${Object.keys(plan.files).join(", ")} in ${runDir}; nothing was started`,
      `  budget: ${plan.manifest.maxSteps} steps, ${plan.manifest.taskTimeoutS} s per task`,
      `  follows ${PLUMBING_RULINGS}`,
      "",
    ].join("\n"),
  );
  return 0;
}

if (isEntryPoint(import.meta.url))
  process.exit(runOsworldPlumbingCli(process.argv.slice(2), (s) => process.stdout.write(s)));

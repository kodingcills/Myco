/**
 * The Linux OSWorld public path's one-trial plumbing mode (#954 item 3). PLUMBING, NOT EVIDENCE.
 *
 *   npx tsx scripts/osworld-plumbing.ts plan --run-dir DIR --run-prefix P --model M --max-steps N
 *                                            [--task ID] [--claude CMD]
 *   npx tsx scripts/osworld-plumbing.ts check --run-dir DIR
 *
 * `plan` writes the run directory's plumbing manifest, OSWorld's one-task meta file and the $0
 * model route's file (src/benchmark/upstream/plumbing.ts `planOsworldPlumbing`) into a NEW
 * empty directory, and prints the open lead decisions the trial waits on. It starts nothing:
 * no runner, no VM, no container, no model. The runner wiring of the route is lead decision (a).
 *
 * `check` evaluates the directory from its recorded files (`evaluateOsworldPlumbingRun`, with
 * the Windows plumbing check's gate code vocabulary and decision rule) and prints one PASS/FAIL
 * line per property, codes only. Exit 0 on PASS, 1 on FAIL, 2 on a usage error. A FAIL is a
 * harness or plumbing problem, never a result.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  evaluateOsworldPlumbingRun,
  formatOsworldPlumbingReport,
  OPEN_LEAD_DECISIONS,
  PLUMBING_LABEL,
  type PlumbingGateCodes,
  planOsworldPlumbing,
} from "../src/benchmark/upstream/plumbing.ts";
import { REASON_CODES } from "../src/gate/api.ts";
import { gateDecisionCodes } from "../src/pilot/plumbing.ts";

/** The gate code vocabulary and decision rule the check uses (the Windows check's). */
export const PLUMBING_GATE_CODES: PlumbingGateCodes = {
  known: REASON_CODES,
  decided: gateDecisionCodes,
};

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
    const result = evaluateOsworldPlumbingRun(runDir, PLUMBING_GATE_CODES);
    out(formatOsworldPlumbingReport(result));
    return result.pass ? 0 : 1;
  }
  const steps = Number(option(rest, "--max-steps"));
  const claude = option(rest, "--claude");
  const task = option(rest, "--task");
  const plan = planOsworldPlumbing({
    runDir,
    runPrefix: option(rest, "--run-prefix") ?? "",
    modelId: option(rest, "--model") ?? "",
    maxSteps: steps,
    ...(task !== undefined ? { taskId: task } : {}),
    ...(claude !== undefined ? { claudeCommand: [claude] } : {}),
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
      "  the trial waits on these lead decisions:",
      ...OPEN_LEAD_DECISIONS.map((d) => `    ${d}`),
      "",
    ].join("\n"),
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exit(runOsworldPlumbingCli(process.argv.slice(2), (s) => process.stdout.write(s)));

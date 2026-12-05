/**
 * False-completion benchmark check CLI (TIF-267): joins arm and grade ledgers and
 * recomputes R1.
 *
 *   npx tsx scripts/benchmark-check.ts --arm arm.jsonl --grades grades.jsonl \
 *     --expect myco-gate=100 --expect-unregistrable myco-gate=10 [--expect hcu+shell=30] \
 *     [--require-r1] [--evidence]
 *
 * Prints the CheckResult as JSON. Exit 1 when the ledgers are inconsistent, empty or
 * miscounted; with --require-r1, also when R1 does not pass; with --evidence, also when any
 * row lacks evidence provenance (its planner is not a Claude model id, e.g. a dry run) or had
 * the gate's corrections on (R1 evidence keeps corrections off). --require-r1 also refuses
 * experiment rows (the corrections A/B, both arms) without --evidence (#572 N3).
 * --expect-unregistrable asserts how many of an arm's --expect trials are unregistrable (the
 * rest must be gated); --require-r1 needs it for myco-gate (ruling 2026-11-26 08:38Z), so R1's
 * denominator cannot shrink silently. With --require-r1 or --evidence the myco-gate rows are also
 * bound to their published task set (src/benchmark/taskset-binding.ts, shared with the M2 pack
 * check): exactly a whole number of runs of fc-v1, real hashes, split = runs x 10.
 * --expect also takes a capability arm (tracks I-V, e.g. C1+I=90) for a consistency check;
 * --require-r1 and --evidence refuse every capability-arm row (capability-spec.md §3.4).
 * --run-config <run-config.json> names the arm config the rows ran under (#785 F4): every row
 * must record exactly its `trialSnapshot` (a row with none or another is refused). With
 * --evidence, rows that record a snapshot are refused unless --run-config is given.
 */
import { readFileSync } from "node:fs";
import { CAPABILITY_ARMS, R1_PATH_ARMS } from "../schemas/benchmark-ledger.ts";
import {
  checkBenchmark,
  experimentRowsError,
  type LedgerArm,
  type LedgerArmRow,
} from "../src/benchmark/check.ts";
import { checkTrialSnapshot } from "../src/pilot/config.ts";

// Every arm the ledger schema admits. A capability arm (tracks I-V) can be checked for
// consistency, but --require-r1 and --evidence refuse its rows (capability-spec.md §3.4).
const LEDGER_ARMS: ReadonlySet<string> = new Set([...R1_PATH_ARMS, ...CAPABILITY_ARMS]);
const args = process.argv.slice(2);
let armPath: string | undefined;
let gradesPath: string | undefined;
let requireR1 = false;
let evidence = false;
let runConfigPath: string | undefined;
const expectTrials: Partial<Record<LedgerArm, number>> = {};
const expectUnregistrable: Partial<Record<LedgerArm, number>> = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--arm") armPath = args[++i];
  else if (a === "--grades") gradesPath = args[++i];
  else if (a === "--require-r1") requireR1 = true;
  else if (a === "--evidence") evidence = true;
  else if (a === "--run-config") {
    // A flag with no path is a usage error, never a silently skipped snapshot check.
    runConfigPath = args[++i];
    if (runConfigPath === undefined || runConfigPath.startsWith("--")) {
      process.stderr.write("--run-config needs a run-config.json path\n");
      process.exit(2);
    }
  } else if (a === "--expect" || a === "--expect-unregistrable") {
    const [arm, n] = (args[++i] ?? "").split("=");
    const count = a === "--expect" ? /^[1-9][0-9]*$/ : /^(?:0|[1-9][0-9]*)$/;
    if (arm === undefined || !LEDGER_ARMS.has(arm) || !count.test(n ?? "")) {
      process.stderr.write(`bad ${a} ${args[i]}\n`);
      process.exit(2);
    }
    (a === "--expect" ? expectTrials : expectUnregistrable)[arm as LedgerArm] = Number(n);
  } else {
    process.stderr.write(`unknown argument ${a}\n`);
    process.exit(2);
  }
}
if (armPath === undefined || gradesPath === undefined || Object.keys(expectTrials).length === 0) {
  process.stderr.write(
    "usage: benchmark-check.ts --arm <jsonl> --grades <jsonl> --expect <arm>=<n> ... [--run-config <run-config.json>]\n",
  );
  process.exit(2);
}
if (
  requireR1 &&
  expectTrials["myco-gate"] !== undefined &&
  expectUnregistrable["myco-gate"] === undefined
) {
  process.stderr.write(
    "--require-r1 needs --expect-unregistrable myco-gate=<n>: R1's denominator is all trials, with the gated/unregistrable split asserted\n",
  );
  process.exit(2);
}
const readJsonl = (p: string) =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as unknown);

/** The arm config's trial snapshot (#785 F4), or exit 2 when the file does not name a trial base. */
function runConfigSnapshot(path: string): string {
  let snapshot: unknown;
  try {
    snapshot = (JSON.parse(readFileSync(path, "utf8")) as { trialSnapshot?: unknown } | null)
      ?.trialSnapshot;
  } catch {
    process.stderr.write(`--run-config ${path}: not a readable JSON file\n`);
    process.exit(2);
  }
  try {
    return checkTrialSnapshot(typeof snapshot === "string" ? snapshot : "");
  } catch {
    process.stderr.write(
      `--run-config ${path}: its trialSnapshot ${JSON.stringify(snapshot ?? null)} is not a Myco trial base\n`,
    );
    process.exit(2);
  }
}
const trialSnapshot = runConfigPath === undefined ? undefined : runConfigSnapshot(runConfigPath);

const armRows = readJsonl(armPath);
const checked = checkBenchmark(armRows, readJsonl(gradesPath), {
  expectTrials,
  expectUnregistrable,
  evidence,
  ...(trialSnapshot === undefined ? {} : { trialSnapshot }),
  // R1 and evidence runs are bound to the published task set (#509 round 1, D2), by the same
  // module as the M2 pack check: the split cannot rest on numbers typed here.
  bindTaskSet: requireR1 || evidence,
});
// An R1 verdict is never computed over experiment rows (the corrections A/B, both arms), with
// or without --evidence (#572 N3). With --evidence checkBenchmark already refuses them.
const experimental = requireR1 && !evidence ? experimentRowsError(armRows as LedgerArmRow[]) : null;
const result =
  experimental === null
    ? checked
    : { ...checked, ok: false, errors: [...checked.errors, `--require-r1: ${experimental}`] };
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exit(!result.ok || (requireR1 && result.r1?.pass !== true) ? 1 : 0);

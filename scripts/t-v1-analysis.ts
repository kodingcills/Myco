/**
 * Track T: analyse a byo-v1 registration run against the t-v1 pre-registration (draft; #861).
 *
 *   npx tsx scripts/t-v1-analysis.ts --results <t-v1-results.json>
 *
 * `--results` is a `myco.plugins.t-v1-results/1` file. Prints the `myco.plugins.t-v1-report/1`
 * report as JSON. The pre-registration committed at HEAD must be the one loaded (`git show`;
 * the shared capability-analysis guard, #652), else the run is refused.
 *
 * While t-v1 lists anything pending (ratification of T's bar), the verdict is "not shown"
 * (LEAD_RULING_PENDING), whatever the data says. Under the lead ruling of 2026-11-29 (#861
 * comment 7255284847), T is measured from scripted runs: a row counts only when it and the
 * file say `provenance: "scripted"` and `simulated: false`; every other row is a
 * SIMULATED_CASE_RESULT diagnostic and never counts. The command takes exactly
 * `--results <path>` and reads no environment variable: nothing can make a simulated row count.
 *
 * Those markers are labels inside the file, so a file can never read "property holds" on its
 * labels alone (#985, #1044): before reporting "property holds", the CLI runs a fresh
 * conformance pass (`scripts/t-v1-conformance.ts`, mutation proof included) and refuses the
 * file with RESULTS_NOT_REPRODUCED unless its bytes are exactly the fresh pass's.
 *
 * Exit codes: 0 "property holds"; 1 "not shown"; 2 refused (the code is printed) or a harness
 * fault of the fresh pass; 64 usage. Offline: no model, no VM, no network beyond 127.0.0.1.
 * The report is never evidence.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeTV1 } from "../src/plugins/byo-v1/analysis.ts";
import {
  reproduces,
  runTV1Conformance,
  TV1HarnessError,
} from "../src/plugins/byo-v1/conformance.ts";
import {
  loadTV1Prereg,
  TV1_PREREG_PATH,
  TV1Refusal,
  tv1FileHash,
} from "../src/plugins/byo-v1/prereg.ts";

/** The t-v1 pre-registration hash as committed at HEAD (`git show`), or null (#652 rule 3). */
function committedPreregSha256(root: string): string | null {
  const r = spawnSync("git", ["show", `HEAD:${TV1_PREREG_PATH}`], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) return null;
  try {
    return tv1FileHash(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

const ROOT = resolve(import.meta.dirname, "..");

/** The command; returns its exit code. Exported for the CLI wiring test. */
export async function main(args: readonly string[]): Promise<number> {
  // Exactly `--results <path>`: any other argument is a usage error, so no flag can exist.
  const resultsPath = args.length === 2 && args[0] === "--results" ? args[1] : undefined;
  if (!resultsPath) {
    process.stderr.write("usage: t-v1-analysis --results <t-v1-results.json>\n");
    return 64;
  }
  try {
    const { file, hash } = loadTV1Prereg(ROOT);
    let text: string;
    let results: unknown;
    try {
      text = readFileSync(resultsPath, "utf8");
      results = JSON.parse(text);
    } catch {
      throw new TV1Refusal("RESULTS_UNREADABLE");
    }
    const report = analyzeTV1(file.preregistration, hash, results, committedPreregSha256(ROOT));
    if (report.verdict === "property holds") {
      const fresh = await runTV1Conformance({
        root: ROOT,
        preregSha256: hash,
        corpusManifestSha256: file.preregistration.corpus.manifest.sha256,
      });
      if (!reproduces(text, fresh)) throw new TV1Refusal("RESULTS_NOT_REPRODUCED");
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.verdict === "property holds" ? 0 : 1;
  } catch (e) {
    if (e instanceof TV1Refusal) {
      process.stdout.write(`${JSON.stringify({ refused: e.code })}\n`);
      return 2;
    }
    if (e instanceof TV1HarnessError) {
      process.stdout.write(`${JSON.stringify({ harnessFault: e.message })}\n`);
      return 2;
    }
    throw e;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(await main(process.argv.slice(2)));

/**
 * Track C: analyse a pc-v1 conformance run against the c-v1 pre-registration (draft; #863).
 *
 *   npx tsx scripts/c-v1-analysis.ts --results <c-v1-results.json>
 *
 * `--results` is a `myco.agent-checks.c-v1-results/1` file. Prints the
 * `myco.agent-checks.c-v1-report/1` report as JSON. The pre-registration and its pinned
 * files are verified at the pack's frozen commit, and the analysis uses that corpus.
 *
 * While c-v1 lists anything pending (ratification of C's proposed bar, the conformance runner),
 * the verdict is "not shown" (LEAD_RULING_PENDING), whatever the data says. Under the lead
 * ruling of 2026-11-29 11:3xZ (the banner atop #863; resolved), C is measured from scripted
 * runs: a row counts only when it and the file say `provenance: "scripted"` and
 * `simulated: false`; every other row is a SIMULATED_CASE_RESULT diagnostic and never counts.
 * The command takes exactly `--results <path>` and reads no environment variable: nothing can
 * make a simulated row count.
 *
 * Exit codes: 0 "property holds"; 1 "not shown"; 2 refused (the code is printed); 64 usage.
 * Offline: no model, no VM, no network. The report is never evidence.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeCV1, resultsFrozenCommit } from "../src/agent-checks/c-v1/analysis.ts";
import { pcV1Expectations } from "../src/agent-checks/c-v1/corpus.ts";
import { CV1Refusal, readCV1Prereg } from "../src/agent-checks/c-v1/prereg.ts";

function loadFrozenCorpus(root: string, commit: string) {
  const blobs = new Map<string, Buffer>();
  try {
    const { file, hash } = readCV1Prereg((path) => {
      const r = spawnSync(
        "git",
        ["--no-replace-objects", "cat-file", "blob", `${commit}^{commit}:${path}`],
        {
          cwd: root,
        },
      );
      if (r.status !== 0) throw new CV1Refusal("PREREG_HASH_MISMATCH");
      blobs.set(path, r.stdout);
      return r.stdout;
    });
    const prereg = file.preregistration;
    const cases = blobs.get(prereg.corpus.cases.path);
    if (!cases) throw new CV1Refusal("PREREG_HASH_MISMATCH");
    return { prereg, hash, cases };
  } catch {
    throw new CV1Refusal("PREREG_HASH_MISMATCH");
  }
}

// Exactly `--results <path>`: any other argument is a usage error, so no flag can exist.
const args = process.argv.slice(2);
const resultsPath = args.length === 2 && args[0] === "--results" ? args[1] : undefined;
if (!resultsPath) {
  process.stderr.write("usage: c-v1-analysis --results <c-v1-results.json>\n");
  process.exit(64);
}

const root = resolve(import.meta.dirname, "..");
try {
  let results: unknown;
  try {
    results = JSON.parse(readFileSync(resultsPath, "utf8"));
  } catch {
    throw new CV1Refusal("RESULTS_UNREADABLE");
  }
  const commit = resultsFrozenCommit(results);
  const { prereg, hash, cases } = loadFrozenCorpus(root, commit);
  const corpus = pcV1Expectations(cases.toString("utf8"), prereg.corpus.cases.sha256);
  const report = analyzeCV1(prereg, hash, corpus, results, hash);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.verdict === "property holds" ? 0 : 1);
} catch (e) {
  if (e instanceof CV1Refusal) {
    process.stdout.write(`${JSON.stringify({ refused: e.code })}\n`);
    process.exit(2);
  }
  throw e;
}

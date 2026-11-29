/**
 * Track S: run the trg-v1 conformance pass under the frozen s-v1 pre-registration (#860).
 *
 *   npx tsx scripts/s-v1-conformance.ts [--out <results.json>]
 *
 * Drives every trg-v1 case in the seeded order through the real scheduler, service, triggers
 * and gated trial with the $0 scripted executor (src/schedule/conformance/runner.ts), then
 * prints the dry pass: does every frozen expectation reproduce? With `--out`, it also writes
 * the `myco.schedule.conformance-results/1` file there, for `scripts/s-v1-analysis.ts`.
 *
 * Every case result is a measured scripted row (`provenance: "scripted"`, no `simulated`
 * member; the file declares `simulated: false`), as the #860 lead ruling of 2026-11-29 11:3xZ
 * (recorded in the s-v1 `leadRulings`) requires. No results file is committed by this PR: the
 * first committed run freezes s-v1 (after it, any pre-registration change is s-v2).
 *
 * Exit codes: 0 every expectation reproduced; 1 at least one did not (the case ids and codes
 * are printed); 2 refused (the tree does not match the frozen pre-registration) or a harness
 * fault (never recorded as a case outcome). Offline: no model, no VM, no network beyond
 * 127.0.0.1. Rows prove the mechanism, never agent capability: never a capability result,
 * never R1 evidence.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { SV1RefusalError } from "../src/schedule/conformance/analysis.ts";
import { loadSV1Prereg } from "../src/schedule/conformance/prereg.ts";
import {
  ConformanceHarnessError,
  dryPass,
  runTrgV1Conformance,
} from "../src/schedule/conformance/runner.ts";

const i = process.argv.indexOf("--out");
const out = i >= 0 ? process.argv[i + 1] : undefined;
if (i >= 0 && !out) {
  process.stderr.write("usage: s-v1-conformance [--out <results.json>]\n");
  process.exit(64);
}

const root = resolve(import.meta.dirname, "..");
try {
  const { frozen, corpus, prereg } = loadSV1Prereg(root);
  const results = await runTrgV1Conformance({
    corpus,
    corpusVersion: frozen.corpusVersion,
    manifestSha256: frozen.manifestSha256,
    preregSha256: frozen.preregSha256,
    caseOrderSeed: prereg.preregistration.seeds.caseOrder,
    markerSeed: prereg.preregistration.seeds.marker,
  });
  if (out) writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  const dry = dryPass(corpus, results);
  process.stdout.write(
    `${JSON.stringify({ dryPass: { total: dry.total, reproduced: dry.reproduced, failed: dry.failed }, provenance: results.provenance, evidence: false }, null, 2)}\n`,
  );
  process.exitCode = dry.failed.length === 0 ? 0 : 1;
} catch (e) {
  if (e instanceof SV1RefusalError) process.stderr.write(`s-v1 conformance refused: ${e.code}\n`);
  else if (e instanceof ConformanceHarnessError)
    process.stderr.write(`s-v1 conformance harness fault: ${e.message}\n`);
  else throw e;
  process.exitCode = 2;
}

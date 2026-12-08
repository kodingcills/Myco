/**
 * Track T: the t-v2 conformance runner (GitHub #1044).
 *
 *   npx tsx scripts/t-v2-conformance.ts --out <t-v2-results.json>
 *   npx tsx scripts/t-v2-conformance.ts --check <t-v2-results.json>
 *
 * Runs one full pass (`src/plugins/byo-v1/conformance.ts`): registers byo-v1 through the
 * unchanged `registerPlugin`, runs the example end to end on the mock path (item 2), edits a
 * registered copy (item 3), runs the sandbox probes (item 4) and the mutation proof (item 5),
 * and builds the `myco.plugins.t-v1-results/1` file. `--out` writes it. `--check` compares a
 * fresh pass with the given file byte for byte (#985): exit 0 when identical, 1 when not.
 * The tree must match the committed t-v2 pre-registration, else the pass is refused.
 *
 * It runs the mutation proof, which edits src/plugins in place and restores every file: run
 * it on a quiet tree, never next to other work. No results file is committed until the lead
 * ratifies T's bar and the pre-registration is versioned (#876).
 *
 * Exit codes: 0 written (or reproduced); 1 not reproduced; 2 refused (the tree does not match
 * t-v2) or a harness fault (never recorded as an outcome); 64 usage. Offline: no model, no VM,
 * no network beyond 127.0.0.1. The rows prove the mechanism, never agent capability: never a
 * capability result, never R1 evidence.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  reproduces,
  runTV1Conformance,
  serializeTV1Results,
  TV1HarnessError,
} from "../src/plugins/byo-v1/conformance.ts";
import { loadTV2Prereg, TV1Refusal } from "../src/plugins/byo-v1/prereg.ts";

const args = process.argv.slice(2);
const mode = args.length === 2 ? args[0] : undefined;
const path = args[1];
if ((mode !== "--out" && mode !== "--check") || !path) {
  process.stderr.write("usage: t-v2-conformance --out <results.json> | --check <results.json>\n");
  process.exit(64);
}

const root = resolve(import.meta.dirname, "..");
try {
  const { file, hash } = loadTV2Prereg(root);
  const results = await runTV1Conformance({
    root,
    preregSha256: hash,
    corpusManifestSha256: file.preregistration.corpus.manifest.sha256,
  });
  if (mode === "--out") {
    writeFileSync(path, serializeTV1Results(results));
    process.exitCode = 0;
  } else {
    let text: string | null;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      text = null;
    }
    const same = text !== null && reproduces(text, results);
    process.stdout.write(`${JSON.stringify({ reproduced: same })}\n`);
    process.exitCode = same ? 0 : 1;
  }
} catch (e) {
  if (e instanceof TV1Refusal) process.stderr.write(`t-v2 conformance refused: ${e.code}\n`);
  else if (e instanceof TV1HarnessError)
    process.stderr.write(`t-v2 conformance harness fault: ${e.message}\n`);
  // Any other failure is a harness fault too: never exit 1, which means "not reproduced".
  else process.stderr.write("t-v2 conformance harness fault: unexpected error\n");
  process.exitCode = 2;
}

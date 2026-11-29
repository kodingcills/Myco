/**
 * Track M's m-v2 analysis CLI (GitHub #857; pre-registration
 * `docs/product/capability-prereg/m-v2/prereg.json`). All logic is in
 * `src/skills/m-v2-analysis.ts`; every file it runs is pinned by SHA-256 in the
 * pre-registration.
 *
 *   npx tsx scripts/m-v2-learning-analysis.ts --pack <pack.json> [--out <report.json>]
 *
 * Exit codes: 0 analysed (`shown`, `not-shown` or `simulated`), 1 refused, 2 usage,
 * 3 a lead ruling is pending. Nothing here is R1 evidence.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeMV2PackFile } from "../src/skills/m-v2-analysis.ts";

function main(argv: readonly string[]): number {
  let pack: string | undefined;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pack") pack = argv[++i];
    else if (a === "--out") out = argv[++i];
    else {
      process.stderr.write(`unknown argument: ${a}\n`);
      return 2;
    }
  }
  if (pack === undefined) {
    process.stderr.write(
      "usage: m-v2-learning-analysis --pack <pack.json> [--out <report.json>]\n",
    );
    return 2;
  }
  const report = analyzeMV2PackFile(resolve(import.meta.dirname, ".."), resolve(pack));
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (out !== undefined) writeFileSync(out, text);
  process.stdout.write(text);
  return report.exitCode;
}

process.exitCode = main(process.argv.slice(2));

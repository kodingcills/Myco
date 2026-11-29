/**
 * Track I v2 pre-registered analysis, on the OSWorld Calc + Writer subset (GitHub #856):
 *
 *   npx tsx scripts/capability-i-v2-analysis.ts <pack.json>
 *
 * Frozen by SHA-256 in docs/product/capability-prereg/i-v2/prereg.json; logic lives in
 * src/state/i-v2-analysis.ts and src/state/i-v2-analysis-cli.ts.
 */
import { resolve } from "node:path";
import { main } from "../src/state/i-v2-analysis-cli.ts";

process.exitCode = main(process.argv.slice(2), resolve(import.meta.dirname, ".."), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
});

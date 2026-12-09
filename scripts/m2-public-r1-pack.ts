/**
 * Build a public-R1 evidence pack (`myco.m2.public-r1-pack/1`, schemas/m2-public-r1-pack.ts)
 * from a measured-R1 results root. The builder is scripts/m2-public-r1-upstream.ts (it calls the
 * upstream grader, which no src/ module may reach, #682); the check is src/m2/public-r1-pack.ts.
 *
 *   node --import tsx scripts/m2-public-r1-pack.ts <results root> <pack dir>
 *
 * Reads the root only (RECORD.md, supervise/ledger.tsv, each selected run's stamp, grade inputs
 * and DONE decision records, and drive-logs/<run>/progress.log); never writes inside it. Writes
 * pack.json, rows.jsonl and ungraded.jsonl into <pack dir> (created if absent; it must not be
 * inside the root), then runs the pack check on the result, with the root, and prints it.
 *
 * Exit: 0 written and the check passed; 1 written but the check failed; 2 usage or the builder
 * refused the root (nothing written).
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  buildPublicR1Pack,
  checkPublicR1PackV7,
  readPublicR1PackV7,
} from "./m2-public-r1-upstream.ts";

const REPO = resolve(import.meta.dirname, "..");
const [rootArg, outArg, ...rest] = process.argv.slice(2);
if (rootArg === undefined || outArg === undefined || rest.length > 0) {
  process.stderr.write("usage: m2-public-r1-pack.ts <results root> <pack dir>\n");
  process.exit(2);
}
const root = realpathSync(resolve(rootArg));
const out = resolve(outArg);
const rel = relative(root, out);
if (rel === "" || !rel.startsWith("..")) {
  process.stderr.write(
    "the pack dir must not be inside the results root (the root is read-only)\n",
  );
  process.exit(2);
}
const built = buildPublicR1Pack(root, { repoRoot: REPO });
if (!built.ok) {
  process.stderr.write(`REFUSED ${built.codes.join(" ")}\n`);
  process.exit(2);
}
mkdirSync(out, { recursive: true });
for (const [name, text] of Object.entries(built.files)) writeFileSync(join(out, name), text);
const result = checkPublicR1PackV7(readPublicR1PackV7(out, REPO, root));
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
for (const e of result.errors) process.stderr.write(`ERROR ${e}\n`);
process.exit(result.ok ? 0 : 1);

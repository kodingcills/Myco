/**
 * Track T: fill in or check the hashes of the t-v2 pre-registration (draft; GitHub #861).
 *
 *   npx tsx scripts/t-v2-freeze.ts --check   # exit 0 iff prereg.json matches the tree
 *   npx tsx scripts/t-v2-freeze.ts --write   # recompute the bar text, pinned SHA-256s,
 *                                            # counts and preregSha256 in place
 *
 * Use `--write` only before any t-v2 run data exists, including scratch results. Later
 * changes require a new pre-registration. Format the file afterwards.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildByoV1Manifest } from "../src/plugins/byo-v1/corpus.ts";
import { MUTANTS } from "../src/plugins/byo-v1/mutation-table.ts";
import {
  loadTV2Prereg,
  pinnedFiles,
  SPEC_PATH,
  sha256,
  specRegistrationBar,
  type TV1PreregFile,
  TV1Refusal,
  TV2_PREREG_PATH,
  tv1PreregSha256,
} from "../src/plugins/byo-v1/prereg.ts";

const root = resolve(import.meta.dirname, "..");
const mode = process.argv[2];

if (mode === "--write") {
  const path = join(root, TV2_PREREG_PATH);
  type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
  const file = JSON.parse(readFileSync(path, "utf8")) as Mutable<TV1PreregFile>;
  const p = file.preregistration;
  const bar = specRegistrationBar(readFileSync(join(root, SPEC_PATH), "utf8"));
  p.bar.text = bar;
  p.bar.sha256 = sha256(bar);
  p.corpus.counts = buildByoV1Manifest(root).counts;
  p.mutationTable.mutants = MUTANTS.length;
  for (const f of pinnedFiles(p))
    (f as Mutable<typeof f>).sha256 = sha256(readFileSync(join(root, f.path)));
  file.preregSha256 = tv1PreregSha256(p);
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  process.stdout.write(`wrote ${TV2_PREREG_PATH} (${file.preregSha256})\n`);
} else if (mode === "--check") {
  try {
    const { hash } = loadTV2Prereg(root);
    process.stdout.write(`${TV2_PREREG_PATH} matches the tree (${hash})\n`);
  } catch (e) {
    if (!(e instanceof TV1Refusal)) throw e;
    process.stderr.write(`${TV2_PREREG_PATH}: ${e.code}\n`);
    process.exit(1);
  }
} else {
  process.stderr.write("usage: t-v2-freeze --check | --write\n");
  process.exit(64);
}

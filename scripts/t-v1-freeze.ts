/**
 * Track T: fill in or check the hashes of the t-v1 pre-registration (draft; GitHub #861).
 *
 *   npx tsx scripts/t-v1-freeze.ts --check   # exit 0 iff prereg.json matches the tree
 *   npx tsx scripts/t-v1-freeze.ts --write   # recompute the bar text, pinned SHA-256s,
 *                                            # counts and preregSha256 in place
 *
 * `--write` is allowed only while t-v1 is a draft and no run data references it (capability
 * spec §3 item 3; `test/capability/prereg-freeze.test.ts` enforces the rule). Format the file
 * with biome afterwards. Offline, $0.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildByoV1Manifest } from "../src/plugins/byo-v1/corpus.ts";
import { MUTANTS } from "../src/plugins/byo-v1/mutation-table.ts";
import {
  loadTV1Prereg,
  pinnedFiles,
  SPEC_PATH,
  sha256,
  specRegistrationBar,
  TV1_PREREG_PATH,
  type TV1PreregFile,
  TV1Refusal,
  tv1PreregSha256,
} from "../src/plugins/byo-v1/prereg.ts";

const root = resolve(import.meta.dirname, "..");
const mode = process.argv[2];

if (mode === "--write") {
  const path = join(root, TV1_PREREG_PATH);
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
  process.stdout.write(`wrote ${TV1_PREREG_PATH} (${file.preregSha256})\n`);
} else if (mode === "--check") {
  try {
    const { hash } = loadTV1Prereg(root);
    process.stdout.write(`${TV1_PREREG_PATH} matches the tree (${hash})\n`);
  } catch (e) {
    if (!(e instanceof TV1Refusal)) throw e;
    process.stderr.write(`${TV1_PREREG_PATH}: ${e.code}\n`);
    process.exit(1);
  }
} else {
  process.stderr.write("usage: t-v1-freeze --check | --write\n");
  process.exit(64);
}

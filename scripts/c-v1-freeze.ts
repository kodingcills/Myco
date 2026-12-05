/**
 * Track C: fill in or check the hashes of the c-v1 pre-registration (draft; GitHub #863).
 *
 *   npx tsx scripts/c-v1-freeze.ts --check   # exit 0 iff prereg.json matches the tree
 *   npx tsx scripts/c-v1-freeze.ts --write   # recompute the bar hash, pinned SHA-256s,
 *                                            # corpus counts, mutant count and preregSha256
 *
 * `--write` is allowed only while c-v1 is a draft and no run data references it (capability
 * spec §3 item 3; `test/capability/prereg-freeze.test.ts` enforces the rule). Format the file
 * with biome afterwards. Offline, $0.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MUTANTS } from "../src/agent-checks/c-v1/mutation-table.ts";
import {
  CV1_PREREG_PATH,
  type CV1PreregFile,
  CV1Refusal,
  cv1PreregSha256,
  loadCV1Prereg,
  pinnedFiles,
  sha256,
} from "../src/agent-checks/c-v1/prereg.ts";

const root = resolve(import.meta.dirname, "..");
const mode = process.argv[2];

if (mode === "--write") {
  const path = join(root, CV1_PREREG_PATH);
  type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
  const file = JSON.parse(readFileSync(path, "utf8")) as Mutable<CV1PreregFile>;
  const p = file.preregistration;
  p.bar.sha256 = sha256(p.bar.text);
  const manifest = JSON.parse(readFileSync(join(root, p.corpus.manifest.path), "utf8")) as {
    counts: CV1PreregFile["preregistration"]["corpus"]["counts"];
  };
  p.corpus.counts = manifest.counts as Mutable<typeof manifest.counts>;
  p.mutationTable.mutants = MUTANTS.length;
  for (const f of pinnedFiles(p))
    (f as Mutable<typeof f>).sha256 = sha256(readFileSync(join(root, f.path)));
  file.preregSha256 = cv1PreregSha256(p);
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  process.stdout.write(`wrote ${CV1_PREREG_PATH} (${file.preregSha256})\n`);
} else if (mode === "--check") {
  try {
    const { hash } = loadCV1Prereg(root);
    process.stdout.write(`${CV1_PREREG_PATH} matches the tree (${hash})\n`);
  } catch (e) {
    if (!(e instanceof CV1Refusal)) throw e;
    process.stderr.write(`${CV1_PREREG_PATH}: ${e.code}\n`);
    process.exit(1);
  }
} else {
  process.stderr.write("usage: c-v1-freeze --check | --write\n");
  process.exit(64);
}

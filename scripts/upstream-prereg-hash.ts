/**
 * Print the canonical SHA-256 (`preregSha256`) of the public-R1 pre-registration and its parity
 * sample, for re-pinning after an edit (#741):
 *
 *   npx tsx scripts/upstream-prereg-hash.ts
 *
 * test/benchmark/upstream-prereg.test.ts checks the documented hashes and the parity sample pin.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PARITY_SAMPLE_PATH,
  PARITY_SAMPLE_PATH_V2,
  preregSha256,
} from "../src/benchmark/upstream/prereg.ts";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => JSON.parse(readFileSync(join(root, rel), "utf8"));
process.stdout.write(
  `prereg ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg.json"))}\n`,
);
process.stdout.write(
  `prereg-v2 ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg-v2.json"))}\n`,
);
process.stdout.write(
  `prereg-v3 ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg-v3.json"))}\n`,
);
process.stdout.write(
  `prereg-v4 ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg-v4.json"))}\n`,
);
process.stdout.write(
  `prereg-v5 ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg-v5.json"))}\n`,
);
process.stdout.write(
  `prereg-v6 ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg-v6.json"))}\n`,
);
process.stdout.write(
  `prereg-v7 ${preregSha256(read("docs/benchmark/upstream/r1-public-prereg-v7.json"))}\n`,
);
process.stdout.write(`parity-sample ${preregSha256(read(PARITY_SAMPLE_PATH))}\n`);
process.stdout.write(`parity-sample-v2 ${preregSha256(read(PARITY_SAMPLE_PATH_V2))}\n`);

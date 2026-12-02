/**
 * Track T: freeze or check the byo-v1 registration corpus manifest (GitHub #861).
 *
 *   npx tsx scripts/byo-v1-freeze.ts --check   # exit 0 iff the committed manifest matches the tree
 *   npx tsx scripts/byo-v1-freeze.ts --write   # rewrite benchmark/plugins/byo-v1/manifest.json
 *   npx tsx scripts/byo-v1-freeze.ts --run     # register every corpus plugin; print the rows
 *
 * `--write` is allowed only while t-v1 is a draft with no run data (capability spec §3 item 3:
 * once a track has run data, a change is a new version). Offline, $0, no model, no VM.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BYO_V1_MANIFEST_PATH,
  buildByoV1Manifest,
  runByoV1,
} from "../src/plugins/byo-v1/corpus.ts";

const root = resolve(import.meta.dirname, "..");
const mode = process.argv[2];
const path = join(root, BYO_V1_MANIFEST_PATH);
const text = `${JSON.stringify(buildByoV1Manifest(root), null, 2)}\n`;

if (mode === "--write") {
  writeFileSync(path, text);
  process.stdout.write(`wrote ${BYO_V1_MANIFEST_PATH} (format it with biome before committing)\n`);
} else if (mode === "--check") {
  // Compared as parsed JSON: the committed file is biome-formatted, the content is what counts.
  let committed: unknown = null;
  try {
    committed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    committed = null;
  }
  if (JSON.stringify(committed) !== JSON.stringify(JSON.parse(text))) {
    process.stderr.write(`${BYO_V1_MANIFEST_PATH} does not match the tree\n`);
    process.exit(1);
  }
  process.stdout.write(`${BYO_V1_MANIFEST_PATH} matches the tree\n`);
} else if (mode === "--run") {
  const rows = runByoV1(root);
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  process.exit(rows.every((r) => r.matches) ? 0 : 1);
} else {
  process.stderr.write("usage: byo-v1-freeze --check | --write | --run\n");
  process.exit(64);
}

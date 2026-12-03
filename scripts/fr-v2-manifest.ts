/**
 * Track R draft task set fr-v2 (#869): regenerate its manifest from
 * `src/recording-eval/fr-v2.ts`.
 *
 *   npx tsx scripts/fr-v2-manifest.ts --write   # write the manifest (then: npx biome format --write <it>)
 *   npx tsx scripts/fr-v2-manifest.ts --check   # the committed manifest's canonical JSON matches
 *   npx tsx scripts/fr-v2-manifest.ts --hash    # print the manifest SHA-256 (canonical JSON)
 *
 * Offline, $0: no model, no network, no VM. Exit codes: 0 ok, 1 mismatch, 3 usage error.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "../src/recording-eval/canonical.ts";
import { buildFrV2, frV2ManifestSha256, frV2ManifestText } from "../src/recording-eval/fr-v2.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MANIFEST = join(ROOT, "docs/product/capability-prereg/r-v2/fr-v2-manifest.json");
const USAGE = "usage: npx tsx scripts/fr-v2-manifest.ts (--write | --check | --hash)";

const manifest = buildFrV2();
const text = frV2ManifestText(manifest);
const mode = process.argv[2];
if (process.argv.length !== 3) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(3);
} else if (mode === "--write") {
  writeFileSync(MANIFEST, text);
  process.stdout.write(`wrote ${MANIFEST}\n`);
} else if (mode === "--check") {
  // By content: the repo formatter reflows short JSON arrays, and the pinned value is the
  // SHA-256 over canonical JSON, so canonical JSON is what must match.
  let committed: string | null = null;
  try {
    committed = canonicalJson(JSON.parse(readFileSync(MANIFEST, "utf8")));
  } catch {
    committed = null;
  }
  if (committed !== canonicalJson(manifest)) {
    process.stdout.write("MANIFEST_MISMATCH\n");
    process.exit(1);
  }
  process.stdout.write("ok\n");
} else if (mode === "--hash") {
  process.stdout.write(`${frV2ManifestSha256(manifest)}\n`);
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exit(3);
}

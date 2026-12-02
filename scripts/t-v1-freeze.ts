/** Verify the exact historical t-v1 bytes from round-one commit bcc7bb59. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256, type TV1PreregFile, tv1FileHash } from "../src/plugins/byo-v1/prereg.ts";
import { isEntryPoint } from "./entry-point.ts";

const root = resolve(import.meta.dirname, "..");
const directory = "docs/product/capability-prereg/t-v1";

export function checkTV1Freeze(tree = root): string {
  const frozen = {
    "prereg.json": "1c8c4eac6a6a43022aa35faf0fa115f52208483782b46f2da9e7654395814e40",
    "README.md": "dacf698acabf2d5bf2e062a4709bfbdd8206bb8a3840819cb7f651d870cefd98",
  };
  for (const [name, digest] of Object.entries(frozen)) {
    const path = `${directory}/${name}`;
    if (sha256(readFileSync(join(tree, path))) !== digest)
      throw new Error(`${path}: FROZEN_BYTES_CHANGED`);
  }
  const file = JSON.parse(
    readFileSync(join(tree, directory, "prereg.json"), "utf8"),
  ) as TV1PreregFile;
  if (tv1FileHash(file) !== file.preregSha256) throw new Error("PREREG_HASH_MISMATCH");
  return file.preregSha256;
}

if (isEntryPoint(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== "--check") {
    process.stderr.write("usage: t-v1-freeze --check\n");
    process.exit(64);
  }
  try {
    process.stdout.write(`t-v1 matches its round-one freeze (${checkTV1Freeze()})\n`);
  } catch (error) {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  }
}

/** Verify the historical t-v1 freeze against the tree that produced its runs. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  pinnedFiles,
  SPEC_PATH,
  sha256,
  specRegistrationBar,
  type TV1PreregFile,
  tv1FileHash,
} from "../src/plugins/byo-v1/prereg.ts";
import { isEntryPoint } from "./entry-point.ts";

const root = resolve(import.meta.dirname, "..");
const revision = "bcc7bb59c17d6057d75856f29f7d892e76f4a590";
const directory = "docs/product/capability-prereg/t-v1";
const readFrozen = (path: string) =>
  execFileSync("git", ["show", `${revision}:${path}`], { cwd: root });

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

function checkHistoricalPins() {
  const file = JSON.parse(readFrozen(`${directory}/prereg.json`).toString()) as TV1PreregFile;
  for (const pinned of pinnedFiles(file.preregistration)) {
    if (sha256(readFrozen(pinned.path)) !== pinned.sha256)
      throw new Error(`${pinned.path}: PINNED_FILE_CHANGED`);
  }
  const bar = specRegistrationBar(readFrozen(SPEC_PATH).toString());
  if (bar !== file.preregistration.bar.text || sha256(bar) !== file.preregistration.bar.sha256)
    throw new Error("SPEC_BAR_CHANGED");
}

if (isEntryPoint(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== "--check") {
    process.stderr.write("usage: t-v1-freeze --check\n");
    process.exit(64);
  }
  try {
    const hash = checkTV1Freeze();
    checkHistoricalPins();
    process.stdout.write(`t-v1 matches its round-one freeze (${hash})\n`);
  } catch (error) {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  }
}

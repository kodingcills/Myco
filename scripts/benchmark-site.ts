/**
 * Build the static false-completion site (#667, track G). Local and CI only: no deploy.
 *
 *   npx tsx scripts/benchmark-site.ts --out <dir> [--ref <git ref>] [--identity-file <file>]
 *
 * Reads the task set, the grader, the public pages and the committed M2 evidence packs from the
 * commit `--ref` names (default HEAD), never from the working tree, and refuses when a pack file
 * is uncommitted. Writes `<dir>/index.html`, `<dir>/results.json` and `<dir>/SHA256SUMS`. The
 * results table shows only rows recomputed from packs that pass the M2 evidence check and the
 * site's result rule (`src/benchmark/site/results.ts`): never a MOCK, simulated, smoke or
 * plumbing number. With none, it says "No verified results yet". See docs/benchmark/site.md.
 *
 * Exit 0 with a JSON summary; 1 when the build is refused (every finding is listed, nothing is
 * written); 2 on a usage error.
 */
import { gitReader } from "../src/benchmark/release/package.ts";
import { RequestBuildError } from "../src/benchmark/requests.ts";
import { buildSite, SiteRefusal } from "../src/benchmark/site/build.ts";
import { uncommittedPackPaths } from "../src/benchmark/site/packs.ts";

const usage = (): never => {
  process.stderr.write(
    "usage: benchmark-site.ts --out <dir> [--ref <git ref>] [--identity-file <file>]\n",
  );
  process.exit(2);
};

let out: string | undefined;
let ref = "HEAD";
let identityFile: string | undefined;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const flag = args[i];
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) usage();
  if (flag === "--out") out = value;
  else if (flag === "--ref") ref = value as string;
  else if (flag === "--identity-file") identityFile = value;
  else usage();
}
if (out === undefined) usage();

try {
  const repoDir = process.cwd();
  const result = buildSite({
    reader: gitReader(repoDir, ref),
    outDir: out as string,
    uncommitted: uncommittedPackPaths(repoDir),
    scan: { hygiene: identityFile === undefined ? {} : { identityFile } },
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (e) {
  if (e instanceof SiteRefusal || e instanceof RequestBuildError) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  throw e;
}

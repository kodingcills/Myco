/**
 * Build the static false-completion site (#667, track G). Local and CI only: no deploy.
 *
 *   npx tsx scripts/benchmark-site.ts --out <dir> [--ref <git ref>] [--identity-file <file>]
 *
 * The site is a pure function of one commit. The build runs only from a clean checkout of the
 * commit it builds (`src/benchmark/site/checkout.ts`): `--ref` (default HEAD) must name the
 * checked-out commit, and the repository holding this script must have no uncommitted change and
 * no untracked file. So the rules that run (the result rule, the admission allowlist, the planner
 * allowlist, the grader version, the task-set pin) and every file read are that commit's. That
 * check runs BEFORE the site's code is loaded, so a dirty file is a listed finding, never an
 * uncaught error.
 *
 * Writes `<dir>/index.html`, `<dir>/results.json` and `<dir>/SHA256SUMS`. The results table
 * shows only rows recomputed from digest-pinned packs that pass the M2 evidence check and the
 * site's result rule (`src/benchmark/site/results.ts`): never a MOCK, simulated, smoke or
 * plumbing number. With none, it says "No verified results yet". See docs/benchmark/site.md.
 *
 * Exit 0 with a JSON summary; 1 when the build is refused (every finding is listed, nothing is
 * written); 2 on a usage error.
 */
import { resolve } from "node:path";
import { checkoutState } from "../src/benchmark/site/checkout.ts";

function usage(): never {
  process.stderr.write(
    "usage: benchmark-site.ts --out <dir> [--ref <git ref>] [--identity-file <file>]\n",
  );
  process.exit(2);
}

function refuse(findings: readonly string[]): never {
  process.stderr.write(
    `benchmark site refused: ${findings.length} finding(s)\n${findings.join("\n")}\n`,
  );
  process.exit(1);
}

const firstLine = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "unknown error";

let out: string | undefined;
let ref = "HEAD";
let identityFile: string | undefined;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const flag = args[i];
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) usage();
  if (flag === "--out") out = value;
  else if (flag === "--ref") ref = value;
  else if (flag === "--identity-file") identityFile = value;
  else usage();
}
if (out === undefined) usage();

// The repository this script belongs to: its code is what runs, so it is what is checked.
const repoDir = resolve(import.meta.dirname, "..");
const checkout = checkoutState(repoDir, ref);
if (checkout.findings.length > 0 || checkout.commit === null) refuse(checkout.findings);
const commit = checkout.commit;

let site: typeof import("../src/benchmark/site/build.ts");
let release: typeof import("../src/benchmark/release/package.ts");
let requests: typeof import("../src/benchmark/requests.ts");
try {
  site = await import("../src/benchmark/site/build.ts");
  release = await import("../src/benchmark/release/package.ts");
  requests = await import("../src/benchmark/requests.ts");
} catch (e) {
  refuse([`the site's code did not load at ${commit}: ${firstLine(e)}`]);
}

try {
  const result = site.buildSite({
    reader: release.gitReader(repoDir, commit),
    outDir: out,
    scan: { hygiene: identityFile === undefined ? {} : { identityFile } },
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (e) {
  if (e instanceof site.SiteRefusal) refuse(e.findings);
  if (e instanceof requests.RequestBuildError) refuse([e.message]);
  refuse([`the build failed: ${firstLine(e)}`]);
}

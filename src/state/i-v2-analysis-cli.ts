/**
 * The track I v2 analysis CLI (`npx tsx scripts/capability-i-v2-analysis.ts <pack.json>`).
 *
 * Loads the committed i-v2 pre-registration (refusing if it or any frozen analysis file
 * changed), reads fc-v1's ids (refused in any row), reads the pre-registration as committed at
 * the pack's `preregCommit` with `git show`, runs `analyzeIV2Pack`, and prints the analysis.
 *
 * Exit codes: 0 the bar is shown; 1 not shown (the JSON says why); 2 the analysis could not
 * run (bad pre-registration, unreadable pack, usage, any flag); 3 `LEAD_RULING_PENDING`
 * (a pending lead ruling, or the draft is not frozen), whatever the pack says.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { analyzeIV2Pack, type IV2Pack, LEAD_RULING_PENDING } from "./i-v2-analysis.ts";
import { I_V2_PREREG_JSON, loadIV2Prereg, readFcV1TaskIds } from "./i-v2-prereg.ts";
import { preregHash } from "./prereg.ts";

export interface CliIo {
  readonly stdout: (s: string) => void;
  readonly stderr: (s: string) => void;
}

/** The i-v2 pre-registration's hash as committed at `commit`, or null if git lacks it. */
export function gitIV2PreregHashAt(repoRoot: string, commit: string): string | null {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) return null;
  const r = spawnSync("git", ["show", `${commit}:${I_V2_PREREG_JSON}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (r.status !== 0) return null;
  try {
    return preregHash(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

export function main(argv: readonly string[], repoRoot: string, io: CliIo): number {
  if (argv.length !== 1 || argv[0]?.startsWith("-")) {
    io.stderr("usage: npx tsx scripts/capability-i-v2-analysis.ts <pack.json>\n");
    return 2;
  }
  try {
    const { prereg, hash } = loadIV2Prereg(repoRoot);
    const pack = JSON.parse(readFileSync(argv[0] as string, "utf8")) as IV2Pack;
    const result = analyzeIV2Pack(pack, {
      prereg,
      preregSha256: hash,
      fcV1TaskIds: readFcV1TaskIds(repoRoot),
      preregHashAtCommit: (c) => gitIV2PreregHashAt(repoRoot, c),
    });
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    if (result.status === LEAD_RULING_PENDING)
      io.stderr(
        `capability-i-v2-analysis: ${LEAD_RULING_PENDING}: ${result.pending.length} item(s) pending; nothing is shown\n`,
      );
    return result.exitCode;
  } catch (e) {
    io.stderr(`capability-i-v2-analysis: ${(e as Error).message}\n`);
    return 2;
  }
}

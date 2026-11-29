/**
 * Track P pre-registration p-v2 (draft, #858).
 *
 *   npx tsx scripts/p-v2.ts snapshot <osworld-checkout>   rewrite upstream-snapshot.json
 *   npx tsx scripts/p-v2.ts manifest                       rebuild tasks.json from the snapshot
 *   npx tsx scripts/p-v2.ts check                          prereg hash and every pin
 *   npx tsx scripts/p-v2.ts digests                        the values to pin, from the tree
 *   npx tsx scripts/p-v2.ts analyze <pack.json>            analyse a pack (guarded, #716)
 *
 * `snapshot` reads a local OSWorld checkout (no network) and refuses one whose HEAD is not
 * the pin. `check` exits 1 on any drift (tasks.json not rebuilt from the snapshot, a pin).
 * `analyze` runs `check` first, reads the pre-registration committed at the pack's
 * `preregCommit` (`git show`), and exits
 * 0 only for a decided result (shown or not shown); 3 while lead rulings are pending; 1
 * otherwise. While p-v2 is a draft, its pending list is not empty, so no pack is decided.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  analyzePV2Pack,
  checkPV2,
  P_V2_PREREG_PATH,
  pV2Digests,
  pV2PreregHash,
} from "../src/benchmark/p-v2-analysis.ts";
import {
  buildManifest,
  extractSnapshot,
  OSWORLD_COMMIT,
  P_V2_MANIFEST_PATH,
  P_V2_SNAPSHOT_PATH,
  prettyJson,
  type UpstreamSnapshot,
} from "../src/benchmark/p-v2-select.ts";

const ROOT = resolve(import.meta.dirname, "..");
const [cmd, arg] = process.argv.slice(2);

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
}

function out(v: unknown): void {
  process.stdout.write(prettyJson(v));
}

if (cmd === "snapshot" && arg !== undefined) {
  const head = git(arg, ["rev-parse", "HEAD"])?.trim();
  if (head !== OSWORLD_COMMIT) {
    process.stderr.write(`PIN_MISMATCH: checkout HEAD is ${head ?? "unreadable"}\n`);
    process.exit(1);
  }
  writeFileSync(resolve(ROOT, P_V2_SNAPSHOT_PATH), prettyJson(extractSnapshot(arg)));
} else if (cmd === "manifest") {
  const snapshot = JSON.parse(
    readFileSync(resolve(ROOT, P_V2_SNAPSHOT_PATH), "utf8"),
  ) as UpstreamSnapshot;
  writeFileSync(resolve(ROOT, P_V2_MANIFEST_PATH), prettyJson(buildManifest(snapshot)));
} else if (cmd === "check") {
  const problems = checkPV2(ROOT);
  out({ ok: problems.length === 0, problems });
  process.exit(problems.length === 0 ? 0 : 1);
} else if (cmd === "digests") {
  out(pV2Digests(ROOT));
} else if (cmd === "analyze" && arg !== undefined) {
  const problems = checkPV2(ROOT);
  if (problems.length > 0) {
    out({ decision: "refused", reasons: problems });
    process.exit(1);
  }
  const pack: unknown = JSON.parse(readFileSync(resolve(arg), "utf8"));
  const commit =
    typeof pack === "object" && pack !== null && "preregCommit" in pack
      ? (pack as { preregCommit: unknown }).preregCommit
      : null;
  let committedHash: string | null = null;
  if (typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit)) {
    const text = git(ROOT, ["show", `${commit}:${P_V2_PREREG_PATH}`]);
    if (text !== null) {
      try {
        committedHash = pV2PreregHash(JSON.parse(text));
      } catch {
        committedHash = null;
      }
    }
  }
  const prereg: unknown = JSON.parse(readFileSync(resolve(ROOT, P_V2_PREREG_PATH), "utf8"));
  const result = analyzePV2Pack(prereg, pack, committedHash);
  out(result);
  process.exit(result.exitCode);
} else {
  process.stderr.write(
    "usage: p-v2.ts snapshot <osworld-checkout> | manifest | check | digests | analyze <pack.json>\n",
  );
  process.exit(2);
}

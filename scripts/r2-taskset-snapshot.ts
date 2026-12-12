/**
 * Build (or check) the pinned git-object snapshot the R2 task-set test derives from (R2 draft
 * open item 4).
 *
 *   npx tsx scripts/r2-taskset-snapshot.ts --osworld <checkout> [--check]
 *
 * The checkout must be a git clone of OSWorld at OSWORLD_PIN.commit (src/benchmark/upstream/
 * pins.ts); the script refuses any other HEAD. It runs the R2 importer
 * (src/benchmark/upstream/r2-taskset.ts) over the clone's own git objects and keeps exactly the
 * objects that run read: the pinned commit, the trees on each path, and the blobs of LICENSE,
 * test_all.json and every listed multi_apps task file. Nothing else is kept.
 *
 * It writes R2_SNAPSHOT_PATH (gzip of canonical JSON; gzip keeps the task files' evaluator and
 * instruction text out of plain-text searches of the repo, for the R2 spec authors' sake). With
 * --check it writes nothing and exits 1 if the committed snapshot's content differs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  GIT_SNAPSHOT_SCHEMA,
  type GitSnapshot,
  gitSnapshotReader,
} from "../src/benchmark/upstream/git-snapshot.ts";
import { OSWORLD_PIN } from "../src/benchmark/upstream/pins.ts";
import { deriveR2TaskSet, R2_SNAPSHOT_PATH } from "../src/benchmark/upstream/r2-taskset.ts";

const args = process.argv.slice(2);
const at = args.indexOf("--osworld");
const root = at >= 0 ? args[at + 1] : undefined;
const check = args.includes("--check");
if (!root) {
  process.stderr.write("missing --osworld <checkout>\n");
  process.exit(2);
}
const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a]);
const head = git("rev-parse", "HEAD").toString("utf8").trim();
if (head !== OSWORLD_PIN.commit) {
  process.stderr.write(`checkout HEAD ${head} is not the pin ${OSWORLD_PIN.commit}\n`);
  process.exit(1);
}

// Every object id the importer can ask for, fetched lazily from the clone's object store.
const fetched = new Map<string, string>();
const objects = new Proxy({} as Record<string, string>, {
  get(_t, oid) {
    if (typeof oid !== "string" || !/^[0-9a-f]{40}$/.test(oid)) return undefined;
    if (!fetched.has(oid)) {
      const type = git("cat-file", "-t", oid).toString("utf8").trim();
      fetched.set(oid, git("cat-file", type, oid).toString("base64"));
    }
    return fetched.get(oid);
  },
});
const live: GitSnapshot = {
  schema: GIT_SNAPSHOT_SCHEMA,
  repo: OSWORLD_PIN.repo,
  commit: OSWORLD_PIN.commit,
  objects,
};
const reader = gitSnapshotReader(live, OSWORLD_PIN);
const set = deriveR2TaskSet(reader, OSWORLD_PIN);

const snapshot: GitSnapshot = {
  schema: GIT_SNAPSHOT_SCHEMA,
  repo: OSWORLD_PIN.repo,
  commit: OSWORLD_PIN.commit,
  objects: Object.fromEntries(
    [...reader.used].sort().map((oid) => [oid, fetched.get(oid) as string]),
  ),
};
const text = `${JSON.stringify(snapshot)}\n`;
const out = resolve(import.meta.dirname, "..", R2_SNAPSHOT_PATH);
process.stdout.write(
  `R2 task set at ${OSWORLD_PIN.commit}: ${set.candidates.length} candidates, ${set.primary.length} primary; snapshot ${reader.used.size} objects\n`,
);
if (check) {
  const committed = gunzipSync(readFileSync(out)).toString("utf8");
  if (committed !== text) {
    process.stderr.write(`drift: ${R2_SNAPSHOT_PATH} differs from the pinned checkout\n`);
    process.exit(1);
  }
  process.stdout.write(`${R2_SNAPSHOT_PATH} matches the pinned checkout\n`);
} else {
  writeFileSync(out, gzipSync(Buffer.from(text, "utf8"), { level: 9 }));
  process.stdout.write(`wrote ${R2_SNAPSHOT_PATH}\n`);
}

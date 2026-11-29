/**
 * Track J, j-v1: the one hardened, hash-verified way the pack tooling reads git (#670, #789).
 *
 * Two layers, both needed:
 *
 * 1. How git is started (#789 round 1, B2). Git runs with an allowlisted environment
 *    (`jV1GitEnv`: no inherited `GIT_*`, an empty `HOME`, no system or global config, no graft
 *    file) and with replace refs, the commit-graph file, hooks and fsmonitor off
 *    (`J_V1_GIT_OPTIONS`). So neither the caller's `GIT_*` / config variables nor replace refs,
 *    grafts or config in the repository can redirect what git answers.
 *
 * 2. What git answers is not believed (#789 round 2, B2-a). Git does not re-hash an object
 *    when it reads a tree or walks parents, so a hand-written object stored under the right
 *    id (loose or packed) is believed by `cat-file <commit>:<path>` and by
 *    `merge-base --is-ancestor`. Every object this module returns is therefore read as raw
 *    bytes (`git cat-file --batch`) and re-hashed here: SHA-1 of `"<type> <size>\0" + body`
 *    for a 40-hex id, SHA-256 for a 64-hex id. Any mismatch, a missing object, an object of
 *    the wrong type or a malformed body is `corrupt`, and every caller refuses on `corrupt`.
 *    The check does not depend on how git stores the object: loose and packed objects come
 *    out of `cat-file --batch` the same way and are hashed the same way.
 *
 *    - `readVerifiedFileAtCommit`: the commit object, every tree on the path, and the blob.
 *    - `verifiedIsAncestor`: every commit on the ancestry path from the ref's tip down to the
 *      commit is hash-verified, and the path itself is found here, from the parent ids inside
 *      those verified objects. Git's own listing (`rev-list --ancestry-path`) only proposes
 *      which commits to fetch; a forged listing either fails verification or yields no path.
 *
 * Trust boundary, stated plainly: `PATH` is trusted. The `git` binary is found on `PATH`, like
 * the `node` and `pnpm` that run this code; whoever controls `PATH` for the harness controls
 * the harness itself, and no check inside it can defend against that. The runbook's
 * before-the-run step checks `command -v git`. Ref values are trusted repository state: the
 * check is that the commit is an ancestor of the commit `refs/remotes/origin/main` names. The
 * remaining assumption is SHA-1 (or SHA-256) second-preimage and collision resistance for the
 * objects re-hashed here.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The only variables git inherits from the caller's environment: what is needed to find and
 * start the git binary. Nothing else passes through, so no `GIT_*` variable (`GIT_DIR`,
 * `GIT_GRAFT_FILE`, `GIT_REPLACE_REF_BASE`, `GIT_CONFIG_*`, ...) can redirect the check.
 * `PATH` itself is trusted (see the module header).
 */
export const J_V1_GIT_INHERITED_ENV: readonly string[] = ["PATH", "Path", "SystemRoot"];

/**
 * Options given to every git call ahead of its subcommand. Replace refs are off
 * (`--no-replace-objects`, and `core.useReplaceRefs=false` so no repository config turns them
 * back on); the commit-graph file is not read (a forged one could add a parent); no hook and
 * no fsmonitor runs. Command-line `-c` outranks every config file, the repository's included.
 */
export const J_V1_GIT_OPTIONS: readonly string[] = [
  "--no-replace-objects",
  "-c",
  "core.useReplaceRefs=false",
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
];

/**
 * The whole environment git runs with: the allowlisted variables, `HOME` and
 * `XDG_CONFIG_HOME` at `emptyHome` (an empty directory, so no user config), no system or
 * global config, replace refs off, and the graft file pointed at a path that does not exist
 * (git reads `<git-dir>/info/grafts` even with replace refs off; this setting replaces it).
 */
export function jV1GitEnv(emptyHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of J_V1_GIT_INHERITED_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  env.HOME = emptyHome;
  env.XDG_CONFIG_HOME = emptyHome;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_GRAFT_FILE = join(emptyHome, "no-grafts");
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  return env;
}

/** Run git in `repoRoot` with the hardened options and environment; raw stdout bytes. */
export function jV1Git(
  repoRoot: string,
  args: readonly string[],
  input?: string,
): { status: number | null; stdout: Buffer } {
  const emptyHome = mkdtempSync(join(tmpdir(), "j-v1-git-home-"));
  try {
    const r = spawnSync("git", [...J_V1_GIT_OPTIONS, ...args], {
      cwd: repoRoot,
      env: jV1GitEnv(emptyHome),
      input,
      maxBuffer: 512 * 1024 * 1024,
    });
    return { status: r.status, stdout: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0) };
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type ObjectType = "commit" | "tree" | "blob";

/** Thrown inside this module for any object that fails verification; callers see `corrupt`. */
class Corrupt extends Error {}

/** The id git would give an object of `type` with `body`, in the algorithm `id`'s length names. */
export function gitObjectId(id: string, type: string, body: Buffer): string {
  const algorithm = id.length === 64 ? "sha256" : "sha1";
  return createHash(algorithm)
    .update(`${type} ${body.length}\0`, "latin1")
    .update(body)
    .digest("hex");
}

/**
 * Read `ids` with one `git cat-file --batch` and re-hash every body. Throws `Corrupt` unless
 * every object is present, has type `type`, and hashes to its own id.
 */
function readVerified(repoRoot: string, ids: readonly string[], type: ObjectType): Buffer[] {
  if (ids.length === 0) return [];
  for (const id of ids) if (!OBJECT_ID.test(id)) throw new Corrupt();
  const r = jV1Git(repoRoot, ["cat-file", "--batch"], `${ids.join("\n")}\n`);
  if (r.status !== 0) throw new Corrupt();
  const out = r.stdout;
  const bodies: Buffer[] = [];
  let pos = 0;
  for (const id of ids) {
    const eol = out.indexOf(0x0a, pos);
    if (eol < 0) throw new Corrupt();
    const header = out.subarray(pos, eol).toString("latin1").split(" ");
    if (header.length !== 3 || header[0] !== id || header[1] !== type) throw new Corrupt();
    const sizeText = header[2] as string;
    if (!/^(?:0|[1-9][0-9]*)$/.test(sizeText)) throw new Corrupt();
    const size = Number(sizeText);
    const start = eol + 1;
    const end = start + size;
    if (end + 1 > out.length || out[end] !== 0x0a) throw new Corrupt();
    const body = Buffer.from(out.subarray(start, end));
    if (gitObjectId(id, type, body) !== id) throw new Corrupt();
    bodies.push(body);
    pos = end + 1;
  }
  if (pos !== out.length) throw new Corrupt();
  return bodies;
}

/** The tree and parent ids of a verified commit body. Throws `Corrupt` on a malformed header. */
function commitLinks(id: string, body: Buffer): { tree: string; parents: string[] } {
  const text = body.toString("latin1");
  const headerEnd = text.indexOf("\n\n");
  const lines = (headerEnd < 0 ? text : text.slice(0, headerEnd)).split("\n");
  const idPattern = id.length === 64 ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
  const first = lines[0] ?? "";
  if (!first.startsWith("tree ")) throw new Corrupt();
  const tree = first.slice(5);
  if (!idPattern.test(tree)) throw new Corrupt();
  const parents: string[] = [];
  for (const line of lines.slice(1)) {
    if (!line.startsWith("parent ")) break;
    const parent = line.slice(7);
    if (!idPattern.test(parent)) throw new Corrupt();
    parents.push(parent);
  }
  return { tree, parents };
}

/** The entry `name` of a verified tree body: its mode and id, or null when there is none. */
function treeEntry(
  idLength: number,
  body: Buffer,
  name: string,
): { mode: string; id: string } | null {
  const rawLength = idLength / 2;
  let pos = 0;
  while (pos < body.length) {
    const space = body.indexOf(0x20, pos);
    if (space < 0) throw new Corrupt();
    const nul = body.indexOf(0x00, space + 1);
    if (nul < 0 || nul + 1 + rawLength > body.length) throw new Corrupt();
    const mode = body.subarray(pos, space).toString("latin1");
    const entryName = body.subarray(space + 1, nul).toString("utf8");
    const id = body.subarray(nul + 1, nul + 1 + rawLength).toString("hex");
    if (entryName === name) return { mode, id };
    pos = nul + 1 + rawLength;
  }
  return null;
}

export type JV1VerifiedRead =
  | { readonly kind: "ok"; readonly bytes: Buffer }
  /** The commit is verified but holds no regular file at the path. */
  | { readonly kind: "absent" }
  /** An object failed verification, is missing, or is malformed: refuse. */
  | { readonly kind: "corrupt" };

/**
 * The bytes of the regular file at `path` in `commit`, with the commit object, every tree on
 * the path and the blob each re-hashed against its id.
 */
export function readVerifiedFileAtCommit(
  repoRoot: string,
  commit: string,
  path: string,
): JV1VerifiedRead {
  try {
    if (!OBJECT_ID.test(commit)) throw new Corrupt();
    const [commitBody] = readVerified(repoRoot, [commit], "commit");
    let tree = commitLinks(commit, commitBody as Buffer).tree;
    const parts = path.split("/");
    for (const [i, part] of parts.entries()) {
      const [treeBody] = readVerified(repoRoot, [tree], "tree");
      const entry = treeEntry(commit.length, treeBody as Buffer, part);
      if (entry === null) return { kind: "absent" };
      const last = i === parts.length - 1;
      if (!last) {
        if (entry.mode !== "40000") return { kind: "absent" };
        tree = entry.id;
        continue;
      }
      if (entry.mode !== "100644" && entry.mode !== "100755") return { kind: "absent" };
      const [blob] = readVerified(repoRoot, [entry.id], "blob");
      return { kind: "ok", bytes: blob as Buffer };
    }
    return { kind: "absent" };
  } catch (e) {
    if (e instanceof Corrupt) return { kind: "corrupt" };
    throw e;
  }
}

/** Whether `commit` is an ancestor of (or is) the commit `ref` names, from verified objects. */
export type JV1VerifiedAncestry = "ancestor" | "not-ancestor" | "corrupt";

/**
 * Is `commit` an ancestor of (or equal to) the tip of `ref`? Git proposes the commits on the
 * ancestry path (`rev-list --ancestry-path commit..tip`); every one of them, the tip and
 * `commit` are read and re-hashed; then the path is searched here, following only parent ids
 * written inside verified commits. A commit that fails verification is `corrupt`; no path
 * through verified commits is `not-ancestor`.
 */
export function verifiedIsAncestor(
  repoRoot: string,
  commit: string,
  ref: string,
): JV1VerifiedAncestry {
  try {
    if (!OBJECT_ID.test(commit)) throw new Corrupt();
    const tipRead = jV1Git(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const tip = tipRead.stdout.toString("latin1").trim();
    if (tipRead.status !== 0 || tip.length !== commit.length || !OBJECT_ID.test(tip))
      return "not-ancestor";
    const listed = jV1Git(repoRoot, ["rev-list", "--ancestry-path", `${commit}..${tip}`]);
    if (listed.status !== 0) return "not-ancestor";
    const proposed = listed.stdout.toString("latin1").split("\n").filter(Boolean);
    const ids = [...new Set([tip, commit, ...proposed])];
    const bodies = readVerified(repoRoot, ids, "commit");
    const parentsOf = new Map<string, string[]>();
    for (const [i, id] of ids.entries())
      parentsOf.set(id, commitLinks(id, bodies[i] as Buffer).parents);
    const seen = new Set<string>([tip]);
    const stack = [tip];
    while (stack.length > 0) {
      const at = stack.pop() as string;
      if (at === commit) return "ancestor";
      for (const parent of parentsOf.get(at) ?? []) {
        if (seen.has(parent) || !parentsOf.has(parent)) continue;
        seen.add(parent);
        stack.push(parent);
      }
    }
    return "not-ancestor";
  } catch (e) {
    if (e instanceof Corrupt) return "corrupt";
    throw e;
  }
}

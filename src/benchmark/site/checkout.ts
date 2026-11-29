/**
 * The benchmark site's checkout check (#667 round 2, D2; hardened in round 3): the site is a
 * pure function of ONE commit, so the build runs only from a clean checkout of the commit it
 * builds.
 *
 * The data is read from the commit (`gitReader`), but the rules are code: the result rule, the
 * admission allowlist (`ADMITTED_TASK_SETS`), the planner allowlist (`EVIDENCE_PLANNERS`), the
 * grader version (`GRADER_VERSION`), the task-set pin (`PUBLISHED_TASK_SETS`), the M2 evidence
 * check, and the task-set binding that reads `tasks.jsonl` from the checkout. They run from the
 * files on disk. They are the commit's own only when the checkout IS the commit, so the build
 * refuses, with every finding listed, unless all of these hold:
 *
 *  - `--ref` names the checked-out commit (HEAD). To build another commit, check it out (for
 *    example `git worktree add <dir> <ref>`) and build there: that build runs that commit's
 *    rules and values;
 *  - the RAW BYTES of every file in HEAD's tree, read from disk, are the commit's (`rawFindings`):
 *    git's blob id is computed here, in Node, over the bytes on disk, and compared with the id
 *    HEAD's tree names. git runs with replace objects off (`--no-replace-objects` and
 *    `GIT_NO_REPLACE_OBJECTS=1`), and no filter, attribute, line-end conversion or stat setting
 *    takes part, so a replace ref with a hard reset, a smudge/clean filter, and a same-size edit
 *    under `core.trustctime`/`core.checkStat` are each listed findings, though `git status`
 *    calls such a checkout clean;
 *  - `git status` lists no change (staged or not) and no untracked file anywhere in the
 *    repository (run with fsmonitor and the untracked cache off, as defense in depth: no test
 *    drives a lying fsmonitor hook);
 *  - no tracked file is marked assume-unchanged or skip-worktree.
 *
 * Then the code that runs and every file the build reads are the commit's, and the same commit
 * gives the same bytes.
 *
 * The trust base, stated: what this check cannot vouch for, because it runs inside it or before
 * it.
 *  - The checker and the CLI as they are on disk (this file and `scripts/benchmark-site.ts`).
 *    They run before they can check anything, so an edit to either one can make it report
 *    nothing. No local check can catch that (the same operator can edit `index.html`). The CI job
 *    `benchmark site (verified results only)` builds from a fresh clone of the commit, and it is
 *    the publication path.
 *  - `node_modules`, tsx and esbuild among them (installed from the committed lockfile; CI
 *    installs with `--frozen-lockfile`), and any `node_modules` directory Node's resolution
 *    reaches.
 *  - The environment (`NODE_OPTIONS`, `GIT_*` and the like), the git binary with the object
 *    store it reads HEAD's tree from, and the Node runtime.
 * tsx's on-disk transform cache is closed, not trusted: the CLI refuses to run unless
 * `TSX_DISABLE_CACHE=1` is set.
 *
 * This module imports node built-ins only, and the CLI (`scripts/benchmark-site.ts`) loads it
 * before any code it checks, inside a try: a dirty file that would throw at load or at build
 * time, or a checker that no longer parses, is a listed finding. The one exception is the CLI
 * itself: if `scripts/benchmark-site.ts` no longer parses, Node reports the syntax error and
 * exits 1, and nothing is written.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";

export interface CheckoutState {
  /** The commit `--ref` names, or null when it names none. */
  readonly commit: string | null;
  /** Why the checkout is not exactly that commit; empty when it is. */
  readonly findings: readonly string[];
}

/**
 * git's global options for every call here: replace objects off, so git reads the objects the
 * commit names, and no fsmonitor or untracked cache, so `git status` walks the disk itself.
 */
export const GIT_OPTIONS: readonly string[] = [
  "--no-replace-objects",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];

/** git status's two-letter code, in words. */
function statusWords(code: string): string {
  if (code === "??") return "untracked";
  if (code.includes("U") || code === "AA" || code === "DD") return "unmerged";
  const staged = code[0] !== " ";
  const unstaged = code[1] !== " ";
  const what = staged && unstaged ? "staged and modified" : staged ? "staged" : "modified";
  return `${what} (git status "${code}")`;
}

/** git's object id of a blob with `bytes` (`blob <size>\0<bytes>`), as `git hash-object --no-filters` computes it. */
export function blobId(bytes: Uint8Array, algorithm: "sha1" | "sha256"): string {
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** `bytes` with every CRLF turned into LF. */
function lfOnly(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++)
    if (!(bytes[i] === 0x0d && bytes[i + 1] === 0x0a)) out[n++] = bytes[i] as number;
  return out.subarray(0, n);
}

/** How many line-end-only paths a finding names before it gives the count alone. */
const FIRST_PATHS = 5;

/**
 * Every file of the tree listing `tree` (`git ls-tree -r -z --full-tree`) whose bytes under
 * `repoDir` are not the blob the tree names. The blob id is computed from the raw bytes on disk
 * (a symlink's target for a link), so nothing git would apply on the way (a filter, an attribute,
 * a line-end conversion) and nothing it would trust instead of the bytes (stat data, the index,
 * a replace object) takes part. Files that differ only in line ends (CRLF on disk where the
 * commit has LF) are one finding, with the fix.
 */
export function rawFindings(repoDir: string, tree: string, algorithm: "sha1" | "sha256"): string[] {
  const findings: string[] = [];
  const lineEnds: string[] = [];
  for (const entry of tree.split("\0")) {
    if (entry === "") continue;
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (m === null) {
      findings.push(`HEAD's tree has an entry this check cannot read (${JSON.stringify(entry)})`);
      continue;
    }
    const [, mode, , id, path] = m as unknown as [string, string, string, string, string];
    const where = join(repoDir, path);
    if (mode === "160000") {
      findings.push(
        `${path}: a submodule, whose files this check cannot compare with the commit byte for byte`,
      );
      continue;
    }
    let bytes: Uint8Array;
    try {
      const st = lstatSync(where);
      if (mode === "120000") {
        if (!st.isSymbolicLink()) {
          findings.push(`${path}: a symlink in the commit, but not on disk`);
          continue;
        }
        bytes = readlinkSync(where, { encoding: "buffer" });
      } else {
        if (!st.isFile()) {
          findings.push(`${path}: a regular file in the commit, but not on disk`);
          continue;
        }
        bytes = readFileSync(where);
      }
    } catch {
      findings.push(`${path}: in the commit, but missing from the disk`);
      continue;
    }
    if (blobId(bytes, algorithm) === id) continue;
    if (blobId(lfOnly(bytes), algorithm) === id) {
      lineEnds.push(path);
      continue;
    }
    findings.push(
      `${path}: its bytes on disk are not the commit's (compared raw: no filter, line-end conversion, stat data or replace object): the build runs and reads only the commit's bytes`,
    );
  }
  if (lineEnds.length > 0)
    findings.push(
      `${lineEnds.length} tracked file(s) differ from the commit only in line ends, CRLF on disk where the commit has LF (${lineEnds.slice(0, FIRST_PATHS).join(", ")}${lineEnds.length > FIRST_PATHS ? ", ..." : ""}): this checkout converts line ends (core.autocrlf=true or an eol attribute). Clone with git clone -c core.autocrlf=false and build there`,
    );
  return findings;
}

/**
 * Whether the checkout at `repoDir` is exactly the commit `ref` names. Never throws for a
 * git failure: each one is a finding.
 */
export function checkoutState(repoDir: string, ref: string): CheckoutState {
  const findings: string[] = [];
  const git = (args: string[]): string | null => {
    try {
      return execFileSync("git", ["-C", repoDir, ...GIT_OPTIONS, ...args], {
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
      }).toString("utf8");
    } catch {
      return null;
    }
  };

  const top = git(["rev-parse", "--show-toplevel"]);
  if (top === null)
    return { commit: null, findings: ["the build's code is not in a git checkout"] };
  let sameDir = false;
  try {
    sameDir = realpathSync(top.trim()) === realpathSync(repoDir);
  } catch {
    sameDir = false;
  }
  if (!sameDir) findings.push("the build's code is not at the top of its git checkout");

  const head = git(["rev-parse", "--verify", "HEAD^{commit}"])?.trim() ?? null;
  if (head === null) findings.push("the checkout has no commit checked out");
  const commit =
    git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])?.trim() ?? null;
  if (commit === null) findings.push(`--ref ${JSON.stringify(ref)} does not name a commit`);
  if (head !== null && commit !== null && head !== commit)
    findings.push(
      `--ref ${JSON.stringify(ref)} is ${commit}, but the checkout is at ${head}: the build runs the checked-out rules, so it builds only the checked-out commit (check ${JSON.stringify(ref)} out, for example with git worktree add, and build there)`,
    );

  // Raw bytes against HEAD's tree. Paths are joined to `repoDir`, the code that runs, so this
  // is read only when `repoDir` is the top of its checkout (else that is the finding).
  if (head !== null && sameDir) {
    const tree = git(["ls-tree", "-r", "-z", "--full-tree", head]);
    if (tree === null)
      findings.push("git ls-tree failed: the checkout cannot be compared with the commit");
    else findings.push(...rawFindings(repoDir, tree, head.length === 64 ? "sha256" : "sha1"));
  }

  const status = git([
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (status === null) findings.push("git status failed: the checkout cannot be checked");
  else {
    const items = status.split("\0");
    for (let i = 0; i < items.length; i++) {
      const e = items[i] as string;
      if (e.length < 4) continue;
      const code = e.slice(0, 2);
      findings.push(
        `${e.slice(3)}: ${statusWords(code)} in the working tree: the build runs and reads only committed files (commit it or remove it)`,
      );
      // A rename or copy is followed by its source path.
      if (code[0] === "R" || code[0] === "C") i++;
    }
  }

  const flags = git(["ls-files", "-v", "-z"]);
  if (flags === null) findings.push("git ls-files failed: the checkout cannot be checked");
  else
    for (const e of flags.split("\0")) {
      const tag = e[0];
      if (e.length < 3 || tag === undefined) continue;
      if (tag === "S" || (tag >= "a" && tag <= "z"))
        findings.push(
          `${e.slice(2)}: marked assume-unchanged or skip-worktree, so git cannot see an edit to it`,
        );
    }

  return { commit, findings };
}

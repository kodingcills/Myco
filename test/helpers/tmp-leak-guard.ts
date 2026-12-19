import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Run-level temp-dir leak guard (#1202).
 *
 * `start()` makes one fresh directory per vitest process under the effective
 * `os.tmpdir()` (which honours `TMPDIR`, so it works for both `TMPDIR=/tmp` and
 * the macOS per-user temp dir), writes a sentinel into it, checks that the
 * sentinel is the only entry (the "before" snapshot), and points `TMPDIR` at it.
 * Vitest starts its workers after global setup, so every test's `os.tmpdir()`,
 * and every child process the tests spawn (Python `tempfile` included), lands
 * inside that directory.
 *
 * `finish()` reads the directory again. Anything other than the sentinel is a
 * leak, unless its name starts with a prefix in `ALLOWED_LEAKS`. It then
 * removes the whole directory, leaks included, so a failing run still leaves
 * no growth on disk, and throws if any leak was not allowed.
 *
 * One directory per process is what makes parallel shards and other sessions'
 * runs safe: no run reads another's entries, and the check costs one
 * `readdir` of this run's own entries, not of a shared temp dir that can hold
 * a million.
 *
 * It fails closed: an unreadable or missing temp dir, a before-snapshot that is
 * not exactly the sentinel, an after-snapshot without the sentinel (directory
 * emptied, replaced, or unreadable), the directory replaced by a symlink, or
 * `TMPDIR` changed under it all throw instead of passing as "no leaks".
 *
 * Two kinds of temp dir sit outside the run's directory, and both are covered:
 * - Unix socket dirs. macOS caps a socket path at 104 bytes, so tests make them
 *   with `socketTempDir()` in `/tmp` when `TMPDIR` is long. Each is recorded in
 *   the run's outside-dir ledger, and `finish()` removes any still there (even
 *   if its file's hooks never ran) and fails the run if one was not empty.
 * - Wherever a test points `TMPDIR` during a file. The per-file sandbox lists
 *   that dir when `TMPDIR` first points there and again at the end of the
 *   file; anything new fails the run, whether or not `TMPDIR` was put back.
 *   It is removed only if that first listing succeeded, the path is still the
 *   same directory by `(dev, ino)`, and neither it nor the entry is the run's
 *   base temp dir, a shared temp root, or an ancestor of either; otherwise it
 *   is only reported.
 */

export const GUARD_PREFIX = "m-";
export const GUARD_SENTINEL = ".myco-tmp-leak-guard";
/** Lines of "<entries removed>\t<test file>" appended by per-file sandboxes. */
export const SANDBOX_LEDGER = ".myco-tmp-sandbox-ledger";
/** Lines describing worker-side guard violations (for example TMPDIR mutated). */
export const SANDBOX_VIOLATIONS = ".myco-tmp-sandbox-violations";
/**
 * Absolute paths, one per line, of directories tests made outside the guard
 * directory because a unix socket path under it would be too long (see
 * `socketTempDir()` in the temp helper). The guard removes any still there.
 */
export const OUTSIDE_LEDGER = ".myco-tmp-outside-dirs";
/** Prefix of a per-test-file sandbox directory inside the guard directory. */
export const SANDBOX_PREFIX = "_";
/** Set by `startLeakGuard` so each file's sandbox finds the run's directory. */
export const GUARD_ROOT_ENV = "MYCO_TMP_GUARD_ROOT";

const SHORT_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const GUARD_RANDOM_CHARS = 3;
const SANDBOX_RANDOM_CHARS = 3;

export interface AllowedLeak {
  /** Entry-name prefix that may remain at the end of a run. */
  readonly prefix: string;
  /** Who leaves it, and why it is not fixed here. */
  readonly why: string;
}

/**
 * The named allowance. Each entry is removed with the run's directory, so it
 * adds nothing to disk; it is allowed only so the guard does not fail on files
 * this change may not edit. Remove an entry when its owner fixes the leak.
 */
export const ALLOWED_LEAKS: readonly AllowedLeak[] = [
  // Owned by the open gate PR (#1204).
  { prefix: "myco-gate-test-", why: "gate test helper tempRoot(); #1204" },
  { prefix: "myco-checkpoint-gate-", why: "checkpoint-gate test; #1204" },
  { prefix: "myco-sealed-gate-", why: "sealed-gate test; #1204" },
  { prefix: "myco-sealed-size-", why: "sealed-size-cap test; #1204" },
  { prefix: "myco-LEAKROOTMARKER-", why: "gate corrections test; #1204" },
  // Owned by #1182.
  { prefix: "verify-surface-", why: "verify-run surface test; #1182" },
  { prefix: "verify-graph-", why: "verify-run surface test; #1182" },
  { prefix: "myco-vm-session-test-", why: "vm-session test; #1182" },
];

export interface LeakReport {
  readonly root: string;
  /** Entries left behind that no allowance covers: these fail the run. */
  readonly leaked: readonly string[];
  /** Entries left behind that an allowance covers, with the allowance. */
  readonly allowed: readonly { name: string; prefix: string }[];
  /** Per test file, how many entries its sandbox removed (nobody else did). */
  readonly sandboxed: readonly { file: string; entries: number }[];
}

export interface LeakGuard {
  readonly base: string;
  readonly root: string;
  /** Check, remove the run's directory, restore TMPDIR. Throws on any leak. */
  finish(): LeakReport;
  /** Remove the run's directory and restore TMPDIR on interruption. Idempotent. */
  cleanup(): void;
}

export interface LeakGuardOptions {
  /** Environment whose TMPDIR is redirected (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Temp dir to work under (default the effective `os.tmpdir()`). */
  readonly base?: string;
  readonly allowed?: readonly AllowedLeak[];
}

export class LeakGuardError extends Error {
  constructor(
    message: string,
    readonly report?: LeakReport,
  ) {
    super(message);
    this.name = "LeakGuardError";
  }
}

function resolveBase(requested: string): string {
  // Resolve symlinks and verify access first so broken, missing, or unreadable
  // temp dirs fail closed. On macOS, /var and /tmp are system symlinks to
  // /private/var and /private/tmp; keeping the shorter alias avoids adding 8
  // bytes to DARWIN_USER_TEMP_DIR (macOS caps AF_UNIX sun_path at 104 bytes).
  const resolved = realpathSync(requested);
  accessSync(resolved, constants.R_OK | constants.W_OK | constants.X_OK);
  if (
    process.platform === "darwin" &&
    (resolved === "/private/tmp" ||
      resolved.startsWith("/private/tmp/") ||
      resolved.startsWith("/private/var/"))
  ) {
    const shorter = resolved.slice("/private".length);
    try {
      if (realpathSync(shorter) === resolved) return shorter;
    } catch {
      // Keep the canonical path if the shorter alias does not resolve back.
    }
  }
  return resolved;
}

function mkShortDir(parent: string, prefix: string, randomChars: number): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    let suffix = "";
    for (const byte of randomBytes(randomChars)) {
      suffix += SHORT_ALPHABET[byte & 31] ?? "0";
    }
    const candidate = join(parent, `${prefix}${suffix}`);
    try {
      mkdirSync(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  return mkdtempSync(join(parent, prefix));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH means no such process. EPERM (another user's process) or any other
    // unexpected error fails closed and treats the process as alive.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readSentinelPid(root: string): number | null {
  const sentinelPath = join(root, GUARD_SENTINEL);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(sentinelPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink()) return null;
  let text: string;
  try {
    text = readFileSync(sentinelPath, "utf8");
  } catch {
    return null;
  }
  const match = /^([1-9]\d*)\r?\n?$/.exec(text);
  if (match === null) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Remove stale guard roots left under `base` by dead runs (e.g. SIGKILL or an
 * interrupted run that exited before cleanup). Only real directories whose
 * non-symlink sentinel holds a dead PID (`ESRCH`) are removed, along with any
 * `/tmp` socket dirs recorded in their outside-dir ledger.
 */
function sweepStaleGuardRoots(base: string): void {
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(GUARD_PREFIX)) continue;
    const candidate = join(base, name);
    if (!isRealDir(candidate)) continue;
    const pid = readSentinelPid(candidate);
    if (pid === null || isProcessAlive(pid)) continue;
    for (const dir of readOutsideDirs(candidate)) {
      if (isRealDir(dir)) removeRoot(dir);
    }
    removeRoot(candidate);
  }
}

export function startLeakGuard(options: LeakGuardOptions = {}): LeakGuard {
  const env = options.env ?? process.env;
  const allowed = options.allowed ?? ALLOWED_LEAKS;
  const requested = options.base ?? tmpdir();
  let base: string;
  try {
    base = resolveBase(requested);
  } catch (error) {
    throw new LeakGuardError(
      `tmp-leak-guard: temp dir ${requested} is not a readable, writable directory: ${String(error)}`,
    );
  }
  sweepStaleGuardRoots(base);
  const root = mkShortDir(base, GUARD_PREFIX, GUARD_RANDOM_CHARS);
  writeFileSync(join(root, GUARD_SENTINEL), `${process.pid}\n`);
  const before = readdirSync(root);
  if (before.length !== 1 || before[0] !== GUARD_SENTINEL) {
    rmSync(root, { recursive: true, force: true });
    throw new LeakGuardError(
      `tmp-leak-guard: before-snapshot of ${root} is [${before.join(", ")}], expected only the sentinel`,
    );
  }
  const previous = env.TMPDIR;
  const previousRoot = env[GUARD_ROOT_ENV];
  env.TMPDIR = root;
  env[GUARD_ROOT_ENV] = root;

  const restoreEnvAndRemove = (outside: readonly string[]) => {
    if (previous === undefined) delete env.TMPDIR;
    else env.TMPDIR = previous;
    if (previousRoot === undefined) delete env[GUARD_ROOT_ENV];
    else env[GUARD_ROOT_ENV] = previousRoot;
    for (const dir of outside) if (isRealDir(dir)) removeRoot(dir);
    removeRoot(root);
  };

  let finished = false;
  return {
    base,
    root,
    finish(): LeakReport {
      if (finished) throw new LeakGuardError("tmp-leak-guard: finish() called twice");
      finished = true;
      // Read the outside-dir ledger before anything can throw, so those dirs
      // are removed even when the check below fails closed.
      const outside = readOutsideDirs(root);
      try {
        return check(root, env, allowed, outside);
      } finally {
        restoreEnvAndRemove(outside);
      }
    },
    cleanup(): void {
      if (finished) return;
      finished = true;
      restoreEnvAndRemove(readOutsideDirs(root));
    },
  };
}

function check(
  root: string,
  env: NodeJS.ProcessEnv,
  allowed: readonly AllowedLeak[],
  outside: readonly string[],
): LeakReport {
  if (env.TMPDIR !== root) {
    throw new LeakGuardError(
      `tmp-leak-guard: TMPDIR was changed during the run (now ${env.TMPDIR ?? "unset"}, expected ${root})`,
    );
  }
  let entries: string[];
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("not a real directory (replaced by a symlink or file)");
    }
    entries = readdirSync(root);
  } catch (error) {
    throw new LeakGuardError(`tmp-leak-guard: cannot read ${root} after the run: ${String(error)}`);
  }
  if (!entries.includes(GUARD_SENTINEL)) {
    throw new LeakGuardError(
      `tmp-leak-guard: sentinel missing from ${root} after the run (directory emptied or replaced); refusing to report no leaks`,
    );
  }
  const leaked: string[] = [];
  const allowedHits: { name: string; prefix: string }[] = [];
  for (const name of entries.sort()) {
    if (
      name === GUARD_SENTINEL ||
      name === SANDBOX_LEDGER ||
      name === SANDBOX_VIOLATIONS ||
      name === OUTSIDE_LEDGER
    )
      continue;
    // An empty sandbox whose afterAll never ran is a file whose tests all
    // skipped (vitest runs no hooks then): it left nothing, so it is no leak.
    if (name.startsWith(SANDBOX_PREFIX) && isEmptyDir(join(root, name))) continue;
    const hit = allowed.find((a) => name.startsWith(a.prefix));
    if (hit) allowedHits.push({ name, prefix: hit.prefix });
    else leaked.push(describeLeftover(root, name));
  }
  leaked.push(...outsideLeftovers(outside));
  const violations = readViolations(join(root, SANDBOX_VIOLATIONS));
  const report: LeakReport = {
    root,
    leaked,
    allowed: allowedHits,
    sandboxed: readLedger(join(root, SANDBOX_LEDGER)),
  };
  if (violations.length > 0 || leaked.length > 0) {
    const parts: string[] = [];
    if (violations.length > 0) parts.push(violations.join("\n"));
    if (leaked.length > 0) {
      parts.push(
        `tmp-leak-guard: ${leaked.length} temp entr${leaked.length === 1 ? "y" : "ies"} leaked by tests ` +
          `(use tempDir() from the test temp helper or remove them in afterEach/afterAll/finally):\n  ${leaked.join("\n  ")}`,
      );
    }
    throw new LeakGuardError(parts.join("\n"), report);
  }
  return report;
}

function makeTreeWritable(dir: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  try {
    chmodSync(dir, 0o700);
  } catch {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) makeTreeWritable(join(dir, name));
}

function removeRoot(root: string): void {
  // A test may have left a read-only directory; rmSync with force handles
  // files, and maxRetries covers EBUSY/ENOTEMPTY races with exiting children.
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    try {
      makeTreeWritable(root);
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Never mask the leak report itself.
    }
  }
}

/** Parents an outside dir may have: the short system temp dir only. */
const OUTSIDE_PARENTS: ReadonlySet<string> = new Set(["/tmp", "/private/tmp"]);

/**
 * Record a directory a test made outside the guard directory (a short unix
 * socket dir), so the guard removes it at the end of the run even if the
 * test file's afterAll never ran. Without a guarded run (no guard root) or
 * for a dir inside the guard root, it does nothing.
 */
export function recordOutsideDir(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  const guardRoot = env[GUARD_ROOT_ENV];
  if (guardRoot === undefined || isInside(guardRoot, dir)) return;
  if (!isAbsolute(dir) || !OUTSIDE_PARENTS.has(dirname(dir))) {
    throw new LeakGuardError(
      `tmp-leak-guard: an outside temp dir must sit directly in /tmp, not ${dir}`,
    );
  }
  appendFileSync(join(guardRoot, OUTSIDE_LEDGER), `${dir}\n`);
}

function readOutsideDirs(root: string): string[] {
  const ledgerPath = join(root, OUTSIDE_LEDGER);
  let text: string;
  try {
    const st = lstatSync(ledgerPath);
    if (!st.isFile() || st.isSymbolicLink()) return [];
    text = readFileSync(ledgerPath, "utf8");
  } catch {
    return [];
  }
  const dirs = new Set<string>();
  for (const line of text.split("\n")) {
    const dir = line.trim();
    // Only ever act on a direct child of /tmp, whatever the ledger says.
    if (dir && isAbsolute(dir) && OUTSIDE_PARENTS.has(dirname(dir))) dirs.add(dir);
  }
  return [...dirs].sort();
}

/**
 * Outside dirs still on disk at the end of the run. An empty one is a file
 * whose tests all skipped (vitest runs no hooks then): no leak, still removed.
 */
function outsideLeftovers(dirs: readonly string[]): string[] {
  const left: string[] = [];
  for (const dir of dirs) {
    if (!isRealDir(dir)) continue;
    let inside: string[];
    try {
      inside = readdirSync(dir).sort();
    } catch {
      left.push(`${dir} (outside dir for unix sockets, unreadable)`);
      continue;
    }
    if (inside.length === 0) continue;
    const shown = inside.slice(0, 5).join(", ") + (inside.length > 5 ? ", ..." : "");
    left.push(`${dir} (outside dir for unix sockets whose file's afterAll never ran: [${shown}])`);
  }
  return left;
}

function isRealDir(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `path` is `dir` or below it, by spelling or by real path. */
function isInside(dir: string, path: string): boolean {
  const below = (d: string, p: string) => {
    const rel = relative(d, p);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  if (below(resolve(dir), resolve(path))) return true;
  try {
    return below(realpathSync(dir), realpathSync(path));
  } catch {
    return false;
  }
}

function isEmptyDir(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** A leftover per-file sandbox means a file's afterAll never ran: name what is inside. */
function describeLeftover(root: string, name: string): string {
  if (!name.startsWith(SANDBOX_PREFIX)) return name;
  let inside: string[] = [];
  try {
    inside = readdirSync(join(root, name)).sort();
  } catch {
    // Not a directory or unreadable: report the bare name.
  }
  const shown = inside.slice(0, 5).join(", ") + (inside.length > 5 ? ", ..." : "");
  return `${name} (sandbox of a test file whose afterAll never ran: [${shown}])`;
}

function readLedger(path: string): { file: string; entries: number }[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const byFile = new Map<string, number>();
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const n = Number(line.slice(0, tab));
    if (!Number.isFinite(n)) continue;
    const file = line.slice(tab + 1);
    byFile.set(file, (byFile.get(file) ?? 0) + n);
  }
  return [...byFile]
    .map(([file, entries]) => ({ file, entries }))
    .sort((a, b) => b.entries - a.entries || a.file.localeCompare(b.file));
}

function readViolations(path: string): string[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

export interface FileSandbox {
  readonly dir: string;
  /** Remove the sandbox, restore TMPDIR, and record what had to be removed. */
  close(testFile: string): Promise<number>;
}

/** Where an object's `env` lives, so the sandbox can watch writes to it (`process` by default). */
export interface EnvHost {
  env: NodeJS.ProcessEnv;
}

/** A directory `TMPDIR` pointed at during a file, outside its sandbox. */
interface Excursion {
  readonly dir: string;
  /** Its entries when `TMPDIR` first pointed there; null if it was unreadable or missing. */
  readonly before: ReadonlySet<string> | null;
  /** The path's own and its target's `(dev, ino)` then; null if it could not be stat'd. */
  readonly identity: DirIdentity | null;
}

/** `lstat` and `stat` identities of a path, as "dev:ino" keys. */
interface DirIdentity {
  readonly link: string;
  readonly target: string;
}

/** A path's "dev:ino" key, following symlinks unless `follow` is false. Throws if it cannot be stat'd. */
function fileId(path: string, follow = true): string {
  const st = follow ? statSync(path, { bigint: true }) : lstatSync(path, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

function identityOf(path: string): DirIdentity | null {
  try {
    return { link: fileId(path, false), target: fileId(path) };
  } catch {
    return null;
  }
}

/**
 * The directories whose entries the cleanup must never remove, by `(dev, ino)`
 * so that no spelling of a path (a symlink, `/private`, another case on a
 * case-insensitive volume, `/System/Volumes/Data/...`) can slip past.
 */
export interface ProtectedDirs {
  /** The run's base temp dir. */
  readonly base: ReadonlySet<string>;
  /** Shared temp roots, the guard root among them. */
  readonly shared: ReadonlySet<string>;
  /** Every ancestor of the base or of a shared root, up to `/`. */
  readonly ancestors: ReadonlySet<string>;
}

/**
 * Record the `(dev, ino)` of the run's base, of each shared root, and of every
 * ancestor of either. Roots that do not exist are skipped. Called once when a
 * file's sandbox opens, before any test in it runs.
 */
export function protectedDirs(runBase: string, sharedRoots: readonly string[]): ProtectedDirs {
  const base = new Set<string>();
  const shared = new Set<string>();
  const ancestors = new Set<string>();
  const addAncestors = (path: string) => {
    let dir: string;
    try {
      dir = realpathSync(path);
    } catch {
      return;
    }
    for (let up = dirname(dir); ; up = dirname(up)) {
      try {
        ancestors.add(fileId(up));
      } catch {
        // An unreadable ancestor cannot be an excursion target that lists.
      }
      if (dirname(up) === up) break;
    }
  };
  try {
    base.add(fileId(runBase));
    addAncestors(runBase);
  } catch {
    // A missing base: nothing to protect under that name.
  }
  for (const root of sharedRoots) {
    try {
      shared.add(fileId(root));
      addAncestors(root);
    } catch {
      // Skip a root that does not exist.
    }
  }
  return { base, shared, ancestors };
}

let perUserTempDir: string | null | undefined;

/** The macOS per-user temp dir (`getconf DARWIN_USER_TEMP_DIR`), or null. Cached. */
function darwinUserTempDir(): string | null {
  if (perUserTempDir !== undefined) return perUserTempDir;
  perUserTempDir = null;
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out !== "") perUserTempDir = out;
    } catch {
      // The /var/folders pattern in cleanupRefusal still covers it.
    }
  }
  return perUserTempDir;
}

/**
 * Shared temp roots: other processes write there all the time. The guard root
 * (where every file's sandbox lives) is named explicitly when given, so its
 * protection does not depend on `os.tmpdir()` matching it.
 */
export function defaultSharedTempRoots(guardRoot?: string): string[] {
  const roots = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", tmpdir()];
  const perUser = darwinUserTempDir();
  if (perUser !== null) roots.push(perUser);
  if (guardRoot !== undefined) roots.push(guardRoot);
  return roots;
}

// Any user's macOS per-user temp dir, after realpath: /private/var/folders/xx/yyyy/T.
const DARWIN_PER_USER_TEMP = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/i;

/** Why the dir with this "dev:ino" key is protected, or undefined. */
function protection(id: string, dirs: ProtectedDirs): string | undefined {
  if (dirs.base.has(id)) return "the run's base temp dir, other processes write there too";
  if (dirs.shared.has(id)) return "a shared temp dir, other processes write there too";
  if (dirs.ancestors.has(id)) {
    return "an ancestor of the run's base temp dir or of a shared temp dir, other processes write there too";
  }
  return undefined;
}

/**
 * Why new entries in `dir` must not be removed, or undefined if they may be.
 * They must not be when `dir` is the run's base temp dir, a shared temp root,
 * or an ancestor of either (other processes write there too, so new entries
 * may not be this file's), or when `dir` cannot be stat'd. The comparison is
 * by `(dev, ino)`, so no spelling of the path can slip past.
 */
export function cleanupRefusal(dir: string, dirs: ProtectedDirs): string | undefined {
  let id: string;
  try {
    id = fileId(dir);
  } catch (error) {
    return `it cannot be stat'd: ${String(error)}`;
  }
  const reason = protection(id, dirs);
  if (reason !== undefined) return reason;
  try {
    if (process.platform === "darwin" && DARWIN_PER_USER_TEMP.test(realpathSync(dir))) {
      return "a shared temp dir, other processes write there too";
    }
  } catch (error) {
    return `its real path cannot be resolved: ${String(error)}`;
  }
  return undefined;
}

/**
 * Point `TMPDIR` at a fresh directory for one test file (opened by the
 * per-file cleanup setup). Inside a guarded run it lives in the guard
 * directory; without the guard (a one-off config) it lives in `os.tmpdir()`.
 *
 * With a `host` (by default `process` when `env` is `process.env`), it also
 * watches every write to `TMPDIR` and every wholesale replacement of `host.env`
 * during the file: `host.env` is wrapped in a proxy and guarded by an accessor
 * so both `process.env.TMPDIR = ...` and `process.env = { ... }` are tracked.
 * On a write or replacement that points `TMPDIR` outside the sandbox, it lists
 * that directory. `close()` lists it again; whatever is new there is a leak
 * the sandbox could not catch, so it is removed and the file fails, even if
 * `TMPDIR` or `process.env` was put back before the end.
 */
export function openFileSandbox(
  env: NodeJS.ProcessEnv = process.env,
  host: EnvHost | undefined = env === process.env ? process : undefined,
): FileSandbox {
  const guardRoot = env[GUARD_ROOT_ENV];
  const parent = guardRoot ?? resolveBase(tmpdir());
  const dir = mkShortDir(parent, SANDBOX_PREFIX, SANDBOX_RANDOM_CHARS);
  // The run's base temp dir: the guard root's parent, or the sandbox's parent without a guard.
  const runBase = guardRoot !== undefined ? dirname(guardRoot) : parent;
  const guarded = protectedDirs(runBase, defaultSharedTempRoots(guardRoot));
  const previous = env.TMPDIR;
  env.TMPDIR = dir;

  const excursions = new Map<string, Excursion>();
  const noteTmpdir = (value: unknown) => {
    // Unset or empty: os.tmpdir() and child processes fall back to /tmp.
    const target =
      typeof value === "string" && value !== ""
        ? resolve(value)
        : process.platform === "win32"
          ? undefined
          : "/tmp";
    if (target === undefined || excursions.has(target) || isInside(dir, target)) return;
    // The identity is taken before and after the listing; if they differ the
    // listing is not tied to one directory and counts as failed.
    const identity = identityOf(target);
    let before: Set<string> | null = null;
    try {
      before = new Set(readdirSync(target));
    } catch {
      // Missing, unreadable, or not a directory now: nothing found there at
      // close can be told apart from what was already there, so close reports
      // it all and removes nothing.
    }
    const after = identityOf(target);
    if (
      identity === null ||
      after === null ||
      identity.link !== after.link ||
      identity.target !== after.target
    ) {
      before = null;
    }
    excursions.set(target, { dir: target, before, identity });
  };
  const proxyForTarget = new WeakMap<object, NodeJS.ProcessEnv>();
  const targetForProxy = new WeakMap<object, NodeJS.ProcessEnv>();
  const wrapEnv = (raw: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    if (targetForProxy.has(raw)) return raw;
    const cached = proxyForTarget.get(raw);
    if (cached !== undefined) return cached;
    const proxy = new Proxy(raw, {
      set(target, key, value) {
        if (key === "TMPDIR") noteTmpdir(value);
        return Reflect.set(target, key, value);
      },
      defineProperty(target, key, descriptor) {
        if (key === "TMPDIR") noteTmpdir(descriptor.value);
        return Reflect.defineProperty(target, key, descriptor);
      },
      deleteProperty(target, key) {
        if (key === "TMPDIR") noteTmpdir(undefined);
        return Reflect.deleteProperty(target, key);
      },
    });
    proxyForTarget.set(raw, proxy);
    targetForProxy.set(proxy, raw);
    return proxy;
  };

  const watched = host?.env;
  const originalDesc =
    host !== undefined ? Object.getOwnPropertyDescriptor(host, "env") : undefined;
  let currentEnv: NodeJS.ProcessEnv | undefined =
    watched !== undefined ? wrapEnv(watched) : undefined;
  let installedAccessor = false;
  if (host !== undefined && watched !== undefined && currentEnv !== undefined) {
    if (originalDesc === undefined || originalDesc.configurable) {
      Object.defineProperty(host, "env", {
        configurable: true,
        enumerable: originalDesc?.enumerable ?? true,
        get() {
          return currentEnv as NodeJS.ProcessEnv;
        },
        set(next: NodeJS.ProcessEnv) {
          const nextTmpdir =
            next !== null && typeof next === "object"
              ? (next as NodeJS.ProcessEnv).TMPDIR
              : undefined;
          noteTmpdir(nextTmpdir);
          currentEnv = next !== null && typeof next === "object" ? wrapEnv(next) : next;
        },
      });
      installedAccessor = true;
    } else {
      host.env = currentEnv;
    }
  }

  let closed = false;
  return {
    dir,
    async close(testFile: string): Promise<number> {
      if (closed) return 0;
      closed = true;
      const actualTmpdir = (host !== undefined ? host.env : env)?.TMPDIR;
      if (host !== undefined && watched !== undefined) {
        if (installedAccessor) {
          if (originalDesc !== undefined) {
            Object.defineProperty(host, "env", originalDesc);
          } else {
            delete (host as { env?: NodeJS.ProcessEnv }).env;
            host.env = watched;
          }
        } else {
          host.env = watched;
        }
      }
      const tampered = actualTmpdir !== dir;
      // An unrestored change made without the proxy or accessor (for example
      // Object.defineProperty(process, "env", ...) or a non-proxy write) is
      // still an excursion to check.
      if (tampered) noteTmpdir(actualTmpdir);
      let count = 0;
      try {
        count = readdirSync(dir).length;
      } catch {
        // Already gone: nothing to record.
      }
      if (previous === undefined) delete env.TMPDIR;
      else env.TMPDIR = previous;
      const rel = relative(process.cwd(), testFile) || testFile;
      const problems: string[] = [];
      if (tampered) {
        problems.push(
          `tmp-leak-guard: TMPDIR was changed during ${rel} ` +
            `(now ${actualTmpdir ?? "unset"}, expected ${dir})`,
        );
      }
      for (const excursion of excursions.values()) {
        const problem = await settleExcursion(excursion, rel, guarded);
        if (problem !== undefined) problems.push(problem);
      }
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        makeTreeWritable(dir);
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      }
      if (count > 0 && guardRoot !== undefined) {
        appendFileSync(join(guardRoot, SANDBOX_LEDGER), `${count}\t${rel}\n`);
      }
      if (problems.length > 0) {
        const message = problems.join("\n");
        if (guardRoot !== undefined) {
          try {
            appendFileSync(join(guardRoot, SANDBOX_VIOLATIONS), `${message}\n`);
          } catch {
            // The throw below still fails the worker and the run.
          }
        }
        throw new LeakGuardError(message);
      }
      return count;
    },
  };
}

/**
 * Compare a directory `TMPDIR` pointed at during a file with its listing at
 * that time. New entries are a leak, described, and removed only when that
 * time's listing succeeded, the path is still the same directory (same
 * `(dev, ino)`, for the path itself and for its target), the dir is not
 * protected (see `cleanupRefusal`), and no new entry is itself a protected
 * dir. Returns undefined when nothing is new.
 */
async function settleExcursion(
  excursion: Excursion,
  rel: string,
  guarded: ProtectedDirs,
): Promise<string | undefined> {
  let now: string[];
  try {
    now = readdirSync(excursion.dir);
  } catch (error) {
    // Missing (or not a directory) then and now: nothing can be in it.
    const code = (error as NodeJS.ErrnoException).code;
    if (excursion.before === null && (code === "ENOENT" || code === "ENOTDIR")) return undefined;
    return (
      `tmp-leak-guard: ${rel} pointed TMPDIR at ${excursion.dir}, ` +
      "which can no longer be read; refusing to report no leaks there"
    );
  }
  const before = excursion.before;
  // A dir that is no longer the one listed fails the run even with nothing new
  // by name: the leak may have moved away with the old dir.
  const replaced = before === null ? undefined : replacedRefusal(excursion);
  const added = now.filter((name) => before === null || !before.has(name)).sort();
  if (added.length === 0) {
    if (replaced === undefined) return undefined;
    return (
      `tmp-leak-guard: ${rel} pointed TMPDIR at ${excursion.dir} outside its sandbox, and ${replaced}; ` +
      "refusing to report no leaks there"
    );
  }
  let refusal =
    before === null
      ? "it could not be listed when TMPDIR first pointed there, so these may not be new"
      : (replaced ??
        cleanupRefusal(excursion.dir, guarded) ??
        protectedEntryRefusal(excursion.dir, added, guarded));
  let removed: readonly string[] = [];
  const entries = refusal === undefined ? recordEntries(excursion.dir, added) : undefined;
  if (typeof entries === "string") refusal = entries;
  if (refusal === undefined && Array.isArray(entries) && excursion.identity !== null) {
    removalHook?.(excursion.dir);
    const result = removeEntriesInDir(excursion.dir, excursion.identity.target, entries);
    removed = result.removed;
    refusal = result.refusal;
  }
  return describeExcursion(rel, excursion.dir, added, removed, refusal);
}

/** The leak line: `(removed)` only when every new entry was actually removed. */
function describeExcursion(
  rel: string,
  dir: string,
  added: readonly string[],
  removed: readonly string[],
  refusal: string | undefined,
): string {
  const list = (names: readonly string[]) =>
    names.slice(0, 5).join(", ") + (names.length > 5 ? ", ..." : "");
  const head =
    `tmp-leak-guard: ${rel} pointed TMPDIR at ${dir} outside its sandbox and left ` +
    `${added.length} entr${added.length === 1 ? "y" : "ies"} there: [${list(added)}] `;
  if (refusal === undefined && removed.length === added.length) return `${head}(removed)`;
  const gone = new Set(removed);
  const kept = added.filter((name) => !gone.has(name));
  const reason = refusal ?? "they were not removed";
  if (removed.length === 0) return `${head}(not removed: ${reason})`;
  return `${head}(removed: [${list(removed)}]; not removed: [${list(kept)}]: ${reason})`;
}

let removalHook: ((dir: string) => void) | undefined;

/**
 * Test seam: run `hook` after close's last check of an excursion dir and just
 * before its new entries are removed, so a test can swap the dir in that gap.
 */
export function setRemovalHookForTests(hook: ((dir: string) => void) | undefined): void {
  removalHook = hook;
}

/** What one entry was when close decided to remove it. */
interface EntryRecord {
  readonly name: string;
  readonly id: string;
  readonly kind: string;
}

function entryKind(st: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }) {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return "other";
}

/**
 * The remover, run with its working directory set to the listed dir. Reads
 * `{ dir, entries }` as JSON on stdin. It refuses unless `stat(".")` is `dir`
 * (the `(dev, ino)` recorded at the first listing). It then checks every entry
 * by relative name with `lstat` (same `(dev, ino)` and kind) and removes
 * nothing if one differs. Last, it removes them one at a time by relative
 * name, re-checking each just before, never following a symlink. Every
 * removal is written as it happens ("R\t<json name>"); a refusal is
 * "X\t<json reason>"; the end is "D". Since its working directory is a handle
 * on the checked dir, a swap of the path after its check cannot redirect it.
 */
const REMOVER_SOURCE = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const say = (line) => fs.writeSync(1, line + "\n");
const key = (st) => st.dev + ":" + st.ino;
const kind = (st) =>
  st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
const refuse = (reason) => { say("X\t" + JSON.stringify(reason)); say("D"); process.exit(0); };
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const here = () => key(fs.statSync(".", { bigint: true }));
if (here() !== input.dir) refuse("it is no longer the directory that was listed (checked from inside it)");
const matches = (e) => {
  if (e.name.includes("/") || e.name === "." || e.name === "..") return false;
  let st;
  try { st = fs.lstatSync(e.name, { bigint: true }); } catch { return false; }
  return key(st) === e.id && kind(st) === e.kind;
};
for (const e of input.entries) {
  if (!matches(e)) refuse("entry " + e.name + " changed before removal");
}
const writable = (p) => {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (!st.isDirectory() || st.isSymbolicLink()) return;
  try { fs.chmodSync(p, 0o700); } catch { return; }
  let names = [];
  try { names = fs.readdirSync(p); } catch { return; }
  for (const n of names) writable(path.join(p, n));
};
for (const e of input.entries) {
  if (here() !== input.dir) refuse("it is no longer the directory that was listed (checked from inside it)");
  if (!matches(e)) refuse("entry " + e.name + " changed before removal");
  try {
    if (e.kind === "dir") {
      try { fs.rmSync(e.name, { recursive: true, force: true, maxRetries: 5 }); }
      catch { writable(e.name); fs.rmSync(e.name, { recursive: true, force: true, maxRetries: 5 }); }
    } else {
      fs.unlinkSync(e.name);
    }
  } catch (error) {
    refuse("entry " + e.name + " could not be removed: " + String(error));
  }
  say("R\t" + JSON.stringify(e.name));
}
say("D");
`;

/** Each new entry's `(dev, ino)` and kind, taken with close's last check; a string if one cannot be stat'd. */
function recordEntries(dir: string, names: readonly string[]): EntryRecord[] | string {
  const entries: EntryRecord[] = [];
  for (const name of names) {
    try {
      const st = lstatSync(join(dir, name), { bigint: true });
      entries.push({ name, id: `${st.dev}:${st.ino}`, kind: entryKind(st) });
    } catch (error) {
      return `entry ${name} cannot be stat'd: ${String(error)}`;
    }
  }
  return entries;
}

/**
 * Remove `entries` from `dir`, which must still be the directory with
 * "dev:ino" `dirId`, without ever acting on a path that might name another
 * directory: the removal runs in a child process whose working directory is
 * `dir` (see `REMOVER_SOURCE`). Returns the names actually removed and, if it
 * stopped or refused, why.
 */
function removeEntriesInDir(
  dir: string,
  dirId: string,
  entries: readonly EntryRecord[],
): { removed: string[]; refusal: string | undefined } {
  const res = spawnSync(process.execPath, ["-e", REMOVER_SOURCE], {
    cwd: dir,
    env: {},
    input: JSON.stringify({ dir: dirId, entries }),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 300_000,
  });
  const removed: string[] = [];
  let refusal: string | undefined;
  let done = false;
  for (const line of (res.stdout ?? "").split("\n")) {
    if (line.startsWith("R\t")) removed.push(JSON.parse(line.slice(2)) as string);
    else if (line.startsWith("X\t")) refusal = JSON.parse(line.slice(2)) as string;
    else if (line === "D") done = true;
  }
  if (!done && refusal === undefined) {
    const why =
      res.error !== undefined ? String(res.error) : `exit ${res.status}, ${res.stderr ?? ""}`;
    refusal = `the remover did not finish: ${why.trim()}`;
  }
  return { removed, refusal };
}

/** Why the excursion's path is no longer the directory that was listed, or undefined. */
function replacedRefusal(excursion: Excursion): string | undefined {
  const then = excursion.identity;
  if (then === null) return "it could not be stat'd when TMPDIR first pointed there";
  const now = identityOf(excursion.dir);
  if (now === null) return "it can no longer be stat'd";
  if (now.link !== then.link || now.target !== then.target) {
    return "it is no longer the directory that was listed (replaced, renamed, or now a symlink)";
  }
  return undefined;
}

/** Why one of the new entries must not be removed (it is a protected dir itself), or undefined. */
function protectedEntryRefusal(
  dir: string,
  added: readonly string[],
  guarded: ProtectedDirs,
): string | undefined {
  for (const name of added) {
    const path = join(dir, name);
    for (const follow of [false, true]) {
      let id: string;
      try {
        id = fileId(path, follow);
      } catch {
        continue;
      }
      const reason = protection(id, guarded);
      if (reason !== undefined) return `entry ${name} is ${reason}`;
    }
  }
  return undefined;
}

/** The files whose sandboxes removed the most, for the end-of-run note. */
export function summarizeSandboxed(report: LeakReport, top = 10): string {
  const total = report.sandboxed.reduce((n, s) => n + s.entries, 0);
  const head = report.sandboxed
    .slice(0, top)
    .map((s) => `${s.entries} ${s.file}`)
    .join("; ");
  return `${total} entr${total === 1 ? "y" : "ies"} in ${report.sandboxed.length} file(s); most: ${head}`;
}

/** Group allowed entries by prefix for a one-line summary. */
export function summarizeAllowed(report: LeakReport): string {
  const counts = new Map<string, number>();
  for (const { prefix } of report.allowed) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  return [...counts].map(([prefix, n]) => `${prefix}* x${n}`).join(", ");
}

import {
  accessSync,
  appendFileSync,
  constants,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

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
 */

export const GUARD_PREFIX = "myco-vt-";
export const GUARD_SENTINEL = ".myco-tmp-leak-guard";
/** Lines of "<entries removed>\t<test file>" appended by per-file sandboxes. */
export const SANDBOX_LEDGER = ".myco-tmp-sandbox-ledger";
/** Prefix of a per-test-file sandbox directory inside the guard directory. */
export const SANDBOX_PREFIX = "f-";
/** Set by `startLeakGuard` so each file's sandbox finds the run's directory. */
export const GUARD_ROOT_ENV = "MYCO_TMP_GUARD_ROOT";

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
  // Owned by the open gate PR (#1204): src/gate/** and test/gate/**.
  { prefix: "myco-gate-test-", why: "test/gate/helpers.ts tempRoot(); #1204 owns test/gate/**" },
  { prefix: "myco-checkpoint-gate-", why: "test/gate/checkpoint-gate.test.ts; #1204" },
  { prefix: "myco-sealed-gate-", why: "test/gate/sealed-gate.test.ts; #1204" },
  { prefix: "myco-sealed-size-", why: "test/gate/sealed-size-cap.test.ts; #1204" },
  { prefix: "myco-LEAKROOTMARKER-", why: "test/gate/corrections.test.ts; #1204" },
  // Owned by #1182: verify-run/surface, pilot/live-launch, vm-session,
  // plugins/sandbox, benchmark/r1-evidence-drive.
  { prefix: "verify-surface-", why: "test/verify-run/surface.test.ts; #1182" },
  { prefix: "verify-graph-", why: "test/verify-run/surface.test.ts; #1182" },
  { prefix: "myco-vm-session-test-", why: "test/vm-session.test.ts; #1182" },
  { prefix: "r1s-", why: "test/benchmark/r1-evidence-drive.test.ts (Python relay dir); #1182" },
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

export function startLeakGuard(options: LeakGuardOptions = {}): LeakGuard {
  const env = options.env ?? process.env;
  const allowed = options.allowed ?? ALLOWED_LEAKS;
  const requested = options.base ?? tmpdir();
  let base: string;
  try {
    // realpath: on macOS /tmp is a symlink to /private/tmp, and a symlinked
    // TMPDIR is resolved once so later path checks compare the real thing.
    base = realpathSync(requested);
    accessSync(base, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (error) {
    throw new LeakGuardError(
      `tmp-leak-guard: temp dir ${requested} is not a readable, writable directory: ${String(error)}`,
    );
  }
  const root = mkdtempSync(join(base, GUARD_PREFIX));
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

  let finished = false;
  return {
    base,
    root,
    finish(): LeakReport {
      if (finished) throw new LeakGuardError("tmp-leak-guard: finish() called twice");
      finished = true;
      try {
        return check(root, env, allowed);
      } finally {
        if (previous === undefined) delete env.TMPDIR;
        else env.TMPDIR = previous;
        if (previousRoot === undefined) delete env[GUARD_ROOT_ENV];
        else env[GUARD_ROOT_ENV] = previousRoot;
        removeRoot(root);
      }
    },
  };
}

function check(root: string, env: NodeJS.ProcessEnv, allowed: readonly AllowedLeak[]): LeakReport {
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
    if (name === GUARD_SENTINEL || name === SANDBOX_LEDGER) continue;
    // An empty sandbox whose afterAll never ran is a file whose tests all
    // skipped (vitest runs no hooks then): it left nothing, so it is no leak.
    if (name.startsWith(SANDBOX_PREFIX) && isEmptyDir(join(root, name))) continue;
    const hit = allowed.find((a) => name.startsWith(a.prefix));
    if (hit) allowedHits.push({ name, prefix: hit.prefix });
    else leaked.push(describeLeftover(root, name));
  }
  const report: LeakReport = {
    root,
    leaked,
    allowed: allowedHits,
    sandboxed: readLedger(join(root, SANDBOX_LEDGER)),
  };
  if (leaked.length > 0) {
    throw new LeakGuardError(
      `tmp-leak-guard: ${leaked.length} temp entr${leaked.length === 1 ? "y" : "ies"} leaked by tests ` +
        `(use test/helpers/tmp.ts or remove them in afterEach/afterAll/finally):\n  ${leaked.join("\n  ")}`,
      report,
    );
  }
  return report;
}

function removeRoot(root: string): void {
  // A test may have left a read-only directory; rmSync with force handles
  // files, and maxRetries covers EBUSY/ENOTEMPTY races with exiting children.
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Reported by the caller's next run as a leftover myco-vt- dir; never
    // mask the leak report itself.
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

export interface FileSandbox {
  readonly dir: string;
  /** Remove the sandbox, restore TMPDIR, and record what had to be removed. */
  close(testFile: string): Promise<number>;
}

/**
 * Point `TMPDIR` at a fresh directory for one test file (see
 * test/setup/tmp-cleanup.ts). Inside a guarded run it lives in the guard
 * directory; without the guard (a one-off config) it lives in `os.tmpdir()`.
 */
export function openFileSandbox(env: NodeJS.ProcessEnv = process.env): FileSandbox {
  const guardRoot = env[GUARD_ROOT_ENV];
  const parent = guardRoot ?? realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, SANDBOX_PREFIX));
  const previous = env.TMPDIR;
  env.TMPDIR = dir;
  let closed = false;
  return {
    dir,
    async close(testFile: string): Promise<number> {
      if (closed) return 0;
      closed = true;
      let count = 0;
      try {
        count = readdirSync(dir).length;
      } catch {
        // Already gone: nothing to record.
      }
      if (previous === undefined) delete env.TMPDIR;
      else env.TMPDIR = previous;
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      if (count > 0 && guardRoot !== undefined) {
        const rel = relative(process.cwd(), testFile) || testFile;
        appendFileSync(join(guardRoot, SANDBOX_LEDGER), `${count}\t${rel}\n`);
      }
      return count;
    },
  };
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

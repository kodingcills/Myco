/**
 * Is this module the script node was asked to run? (#801)
 *
 * Node loads the main module from its REAL path (symlinks resolved), so `import.meta.url`
 * names the real file, while `process.argv[1]` keeps the path as typed. A plain comparison
 * of the two is false whenever the script is run through a symlinked directory, the CLI body
 * is skipped, and the process exits 0 having done nothing. For a gate such as
 * `ci-required-green` that silent 0 reads as "green" (fail-open).
 *
 * Policy, shared by every script that asks (never exit 0 without running):
 * - `main`: the real path of `argv[1]` (or of `argv[1]` with `.ts` added, for an extensionless
 *   path) is the real path of this module. The CLI runs.
 * - `imported`: `argv[1]` has a real path and it is another file. Nothing runs, no exit code.
 * - `undecided`: anything else: no `argv[1]` or an empty one (`node -e`, a REPL), a module URL
 *   that is not a file, no real path for either side. Nothing runs; `ENTRY_UNDECIDED` is
 *   printed on stderr and the exit code is 1. So importing one of these scripts under
 *   `node -e` (no `argv[1]`, or an extra argument that names no file) now exits 1 with
 *   `ENTRY_UNDECIDED` instead of doing nothing and exiting 0. An extra argument that names an
 *   existing file is `imported`: nothing runs and the exit code is untouched.
 *
 * Scripts call `isEntryPoint(import.meta.url)` (or `currentEntryState` when they own the exit
 * code); none reads `process.argv[1]` itself. `test/entry-point.test.ts` scans `scripts/` and
 * `.github/scripts/` for hand-written checks; its doc comment says which ones it cannot see.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type EntryState = "main" | "imported" | "undecided";

/** The decision itself, for tests: `argv1` is `process.argv[1]` as node set it. */
export function entryState(moduleUrl: string, argv1: string | undefined): EntryState {
  if (argv1 === undefined || argv1 === "") return "undecided";
  const real = (p: string): string | null => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  let self: string | null;
  try {
    self = real(fileURLToPath(moduleUrl));
  } catch {
    return "undecided";
  }
  if (self === null) return "undecided";
  const typed = resolve(argv1);
  for (const candidate of [typed, `${typed}.ts`]) {
    const r = real(candidate);
    if (r !== null) return r === self ? "main" : "imported";
  }
  return "undecided";
}

/** The state for the running process. `argv` defaults to `process.argv`. */
export function currentEntryState(
  moduleUrl: string,
  argv: readonly string[] = process.argv,
): EntryState {
  return entryState(moduleUrl, argv[1]);
}

/** The stderr line for `undecided`; `script` is the script's name without extension. */
export function entryUndecidedLine(script: string): string {
  return `${script}: ENTRY_UNDECIDED: cannot tell whether this file is the entry script (no real path for process.argv[1]); nothing ran. Run it by its path in the repository\n`;
}

/** `name.ts` -> `name`, from a module URL, without assuming it is a file URL. */
function scriptName(moduleUrl: string): string {
  const last = moduleUrl.split(/[\\/]/).pop() ?? moduleUrl;
  return last.replace(/\.[cm]?[jt]s$/, "");
}

/**
 * True when the module at `moduleUrl` (pass `import.meta.url`) is the script being run: the
 * caller runs its CLI. False when it was imported. When undecided it writes `ENTRY_UNDECIDED`
 * on stderr, sets the exit code to 1 and returns false, so the process never exits 0 unrun.
 */
export function isEntryPoint(
  moduleUrl: string,
  argv: readonly string[] = process.argv,
  io: EntryIo = PROCESS_ENTRY_IO,
): boolean {
  const state = currentEntryState(moduleUrl, argv);
  if (state === "main") return true;
  if (state === "undecided") {
    io.err(entryUndecidedLine(scriptName(moduleUrl)));
    io.setExitCode(1);
  }
  return false;
}

/** Where `isEntryPoint` reports `undecided`; tests pass their own. */
export interface EntryIo {
  err: (s: string) => void;
  setExitCode: (code: number) => void;
}

const PROCESS_ENTRY_IO: EntryIo = {
  err: (s) => {
    process.stderr.write(s);
  },
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

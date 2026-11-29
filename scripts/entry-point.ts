/**
 * Is this module the script node was asked to run? (#801)
 *
 * Node loads the main module from its REAL path (symlinks resolved), so `import.meta.url`
 * names the real file, while `process.argv[1]` keeps the path as typed. A plain comparison
 * of the two is false whenever the script is run through a symlinked directory, the CLI body
 * is skipped, and the process exits 0 having done nothing. For a gate such as
 * `ci-required-green` that silent 0 reads as "green" (fail-open).
 *
 * `isEntryPoint` compares real paths on both sides. When it cannot decide (no argv[1], a
 * module URL that is not a file, a path that cannot be resolved) it answers true: the CLI
 * runs and reports for itself (a usage error, a failed lookup, a real verdict), so an
 * undecidable check can never end in a silent exit 0.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type EntryDecision = "entry" | "imported" | "undecidable";

/** The decision itself, for tests: `argv1` is `process.argv[1]` as node set it. */
export function entryDecision(moduleUrl: string, argv1: string | undefined): EntryDecision {
  if (!argv1) return "undecidable";
  let modulePath: string;
  let argvPath: string;
  try {
    modulePath = realpathSync(fileURLToPath(moduleUrl));
    argvPath = realpathSync(resolve(argv1));
  } catch {
    return "undecidable";
  }
  return modulePath === argvPath ? "entry" : "imported";
}

/**
 * True when the module at `moduleUrl` (pass `import.meta.url`) is the script being run, or
 * when that cannot be decided. `argv` defaults to `process.argv`.
 */
export function isEntryPoint(moduleUrl: string, argv: readonly string[] = process.argv): boolean {
  return entryDecision(moduleUrl, argv[1]) !== "imported";
}

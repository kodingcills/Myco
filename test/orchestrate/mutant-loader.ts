/**
 * Loads a mutated copy of the orchestrator for the control-property mutation table (#862).
 *
 * `src/orchestrate/{orchestrator,limits,isolation}.ts` are copied into a fresh temp directory
 * (never into the repo), their `../` imports are pointed at the real `src/`, and at most one
 * exact source edit is applied. The edit's `find` text must occur exactly once in its file, so
 * the table can never silently drift from the code: a refactor that moves a control fails the
 * table loudly instead of leaving a mutant that changes nothing.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Orchestrator } from "../../src/orchestrate/orchestrator.ts";

const SRC = join(import.meta.dirname, "..", "..", "src");
export const MUTABLE_FILES = ["orchestrator.ts", "limits.ts", "isolation.ts"] as const;
export type MutableFile = (typeof MUTABLE_FILES)[number];

export interface Mutation {
  readonly file: MutableFile;
  /** Exact source text, present exactly once in `file`. */
  readonly find: string;
  readonly replace: string;
}

export interface LoadedCopy {
  readonly Orchestrator: typeof Orchestrator;
  readonly dir: string;
  cleanup(): void;
}

/** Occurrences of `needle` in `haystack` (non-overlapping). */
export function occurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

export function originalSource(file: MutableFile): string {
  return readFileSync(join(SRC, "orchestrate", file), "utf8");
}

/** Load a copy of the orchestrator with `mutation` applied (or none: an identical copy). */
export async function loadCopy(mutation?: Mutation): Promise<LoadedCopy> {
  const dir = mkdtempSync(join(tmpdir(), "myco-orch-mutant-"));
  try {
    for (const file of MUTABLE_FILES) {
      let text = originalSource(file).replaceAll('from "../', `from "${SRC}/`);
      if (mutation?.file === file) {
        const count = occurrences(text, mutation.find);
        if (count !== 1)
          throw new Error(`mutation text occurs ${count} times in ${file}, expected exactly 1`);
        text = text.replace(mutation.find, mutation.replace);
      }
      writeFileSync(join(dir, file), text);
    }
    const mod = (await import(join(dir, "orchestrator.ts"))) as {
      Orchestrator: typeof Orchestrator;
    };
    return {
      Orchestrator: mod.Orchestrator,
      dir,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

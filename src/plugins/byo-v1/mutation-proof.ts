/**
 * The mutation proof of t-v1 bar item 5 (GitHub #861, #1044): each mutant of the frozen table
 * (`mutation-table.ts`) is applied in turn and only its named test is run.
 *
 * For each mutant:
 *  1. baseline: the named test passes on the unmutated tree, alone (else `error`);
 *  2. null mutant: a comment line is appended to every file the mutant edits, and the named
 *     test must still pass (else `null-failed`). A test that fails merely because a file
 *     changed (a hash pin, a freeze check, a setup refusal) can never count as a kill
 *     (#984, #985);
 *  3. every anchor occurs exactly once; the edits are applied; ONLY the named test runs. The
 *     mutant is `killed` when that test fails an assertion within the time limit, `survived` when it
 *     passes, `hang` when the run hits the limit (never a kill), `error` when the run or the
 *     anchors go wrong. A mutant for another platform is `skipped` (never a kill);
 *  4. every file is restored byte for byte, whatever happened.
 * Used by `scripts/byo-v1-mutation-proof.ts` and by the conformance runner (`conformance.ts`).
 * Offline, $0, no model, no VM. It edits files under `root` in place: never run it while
 * other code reads the same tree.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MUTANTS, type Mutant } from "./mutation-table.ts";

export const PROOF_LIMIT_MS = 240_000;
export const PROOF_OUTCOMES = [
  "killed",
  "survived",
  "hang",
  "skipped",
  "error",
  "null-failed",
] as const;
export type ProofOutcome = (typeof PROOF_OUTCOMES)[number];

/** One run of a mutant's named test. `passed`/`failed` are vitest's own counts. */
export interface NamedRun {
  readonly status: number | null;
  readonly timedOut: boolean;
  readonly assertionFailure: boolean;
  readonly passed: number;
  readonly failed: number;
}
export type RunNamed = (root: string, m: Mutant) => NamedRun;

export interface ProofResult {
  readonly id: string;
  readonly guard: string;
  readonly outcome: ProofOutcome;
  readonly seconds: number;
  readonly test: string;
}

/** The comment the null mutant appends: no behaviour changes, only the bytes. */
export const NULL_MUTANT_LINE = "\n// t-v1 null mutant: bytes changed, behaviour unchanged\n";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Run one named test alone with vitest. */
export function vitestRunNamed(root: string, m: Mutant): NamedRun {
  // vitest matches -t against the full name with describe and it joined by a space.
  const pattern = `^${escapeRegExp(m.killedBy.name.replaceAll(" > ", " "))}$`;
  const r = spawnSync(
    "nice",
    [
      "-n",
      "10",
      "pnpm",
      "exec",
      "vitest",
      "run",
      m.killedBy.file,
      "-t",
      pattern,
      "--maxWorkers=2",
      "--reporter",
      join(import.meta.dirname, "mutation-reporter.ts"),
    ],
    { cwd: root, encoding: "utf8", timeout: PROOF_LIMIT_MS, killSignal: "SIGKILL" },
  );
  const prefix = "MYCO_MUTATION_RESULT ";
  const lines = (r.stdout ?? "").split("\n").filter((line) => line.startsWith(prefix));
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const empty = { status: r.status, timedOut, passed: 0, failed: 0, assertionFailure: false };
  if (r.error || lines.length !== 1) return empty;
  const report = JSON.parse(lines[0]?.slice(prefix.length) ?? "") as Omit<NamedRun, "status">;
  return { ...report, status: r.status };
}

/** Exactly one test ran and it passed. */
export const cleanPass = (r: NamedRun) =>
  !r.timedOut && r.status === 0 && r.passed === 1 && r.failed === 0;

/**
 * The outcome of one mutant from its three runs. `nul` and `mutated` are null when the step
 * before them already decided the outcome. A failure of the baseline or the null mutant is
 * never a kill.
 */
export function classifyMutant(
  base: NamedRun,
  nul: NamedRun | null,
  mutated: NamedRun | null,
): ProofOutcome {
  if (!cleanPass(base)) return "error";
  if (nul === null) return "error";
  if (nul.timedOut) return "error";
  if (!cleanPass(nul)) return "null-failed";
  if (mutated === null) return "error";
  if (mutated.timedOut) return "hang";
  if (
    mutated.status === 1 &&
    mutated.passed === 0 &&
    mutated.failed === 1 &&
    mutated.assertionFailure
  )
    return "killed";
  if (cleanPass(mutated)) return "survived";
  return "error";
}

/** Read every file a mutant edits; throws unless every anchor occurs exactly once. */
function originalsOf(root: string, m: Mutant): Map<string, string> {
  const originals = new Map<string, string>();
  for (const e of m.edits) {
    const path = join(root, e.file);
    if (!originals.has(path)) originals.set(path, readFileSync(path, "utf8"));
  }
  return originals;
}

/** The mutated text of every file a mutant edits. */
export function mutatedTexts(root: string, m: Mutant): Map<string, string> {
  const current = originalsOf(root, m);
  for (const e of m.edits) {
    const path = join(root, e.file);
    const text = current.get(path) as string;
    const n = text.split(e.anchor).length - 1;
    if (n !== 1) throw new Error(`${m.id}: anchor occurs ${n} times in ${e.file}`);
    current.set(
      path,
      text.replace(e.anchor, () => e.replacement),
    );
  }
  return current;
}

/** Write `texts`, run `fn`, then restore `originals` byte for byte, whatever happens. */
function withFiles<T>(originals: Map<string, string>, texts: Map<string, string>, fn: () => T): T {
  try {
    for (const [path, text] of texts) writeFileSync(path, text);
    return fn();
  } finally {
    for (const [path, text] of originals) writeFileSync(path, text);
  }
}

export interface ProofOptions {
  readonly root: string;
  readonly mutants?: readonly Mutant[];
  readonly runNamed?: RunNamed;
  readonly platform?: NodeJS.Platform;
  /** Called once per mutant with its result (the script prints a line). */
  readonly onResult?: (r: ProofResult) => void;
}

/** Run the proof over `mutants` (default: the whole frozen table), in table order. */
export function runMutationProof(opts: ProofOptions): ProofResult[] {
  const { root, mutants = MUTANTS, runNamed = vitestRunNamed, platform = process.platform } = opts;
  const results: ProofResult[] = [];
  for (const m of mutants) {
    const t0 = Date.now();
    let outcome: ProofOutcome;
    if (m.platform !== null && m.platform !== platform) outcome = "skipped";
    else {
      let base: NamedRun | null = null;
      let nul: NamedRun | null = null;
      let mutated: NamedRun | null = null;
      try {
        const originals = originalsOf(root, m);
        const mutatedText = mutatedTexts(root, m);
        base = runNamed(root, m);
        if (cleanPass(base)) {
          const nullText = new Map([...originals].map(([p, t]) => [p, `${t}${NULL_MUTANT_LINE}`]));
          nul = withFiles(originals, nullText, () => runNamed(root, m));
          if (cleanPass(nul)) mutated = withFiles(originals, mutatedText, () => runNamed(root, m));
        }
        outcome = base === null ? "error" : classifyMutant(base, nul, mutated);
      } catch {
        outcome = "error";
      }
    }
    const r: ProofResult = {
      id: m.id,
      guard: m.guard,
      outcome,
      seconds: Math.round((Date.now() - t0) / 1000),
      test: m.killedBy.name,
    };
    results.push(r);
    opts.onResult?.(r);
  }
  return results;
}

/**
 * Track T, t-v1 registration bar item 5: the mutation proof of the plugin registration guards
 * (GitHub #861). Not run in CI: it edits src/plugins in place and restores every file it
 * touched before it exits.
 *
 *   npx tsx scripts/byo-v1-mutation-proof.ts            # every mutant in the table
 *   npx tsx scripts/byo-v1-mutation-proof.ts <id> ...   # only these mutants
 *
 * For each mutant in `src/plugins/byo-v1/mutation-table.ts`:
 *  1. baseline: the named test passes on the unmutated tree (so a kill means something);
 *  2. every anchor occurs exactly once; the edits are applied;
 *  3. ONLY the named test runs; the mutant is `killed` when that test fails within the time
 *     limit, `survived` when it passes, `hang` when the run hits the limit (never a kill),
 *     `skipped` when the mutant is for another platform, `error` when the run or the anchors
 *     go wrong;
 *  4. the files are restored byte for byte.
 * Prints one line per mutant (`<id> <guard> <outcome> <seconds>s`) and a JSON summary; exits 0
 * only when every mutant that applies to this platform is killed. Offline, $0, no model, no VM.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MUTANTS, type Mutant } from "../src/plugins/byo-v1/mutation-table.ts";

const ROOT = resolve(import.meta.dirname, "..");
const LIMIT_MS = 240_000;

type Outcome = "killed" | "survived" | "hang" | "skipped" | "error";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Run one named test alone. `passed`/`failed` are vitest's own counts. */
function runNamed(m: Mutant): {
  status: number | null;
  timedOut: boolean;
  passed: number;
  failed: number;
} {
  // vitest matches -t against the full name with describe and it joined by a space.
  const pattern = `^${escapeRegExp(m.killedBy.name.replace(" > ", " "))}$`;
  const r = spawnSync(
    "pnpm",
    ["exec", "vitest", "run", m.killedBy.file, "-t", pattern, "--reporter=verbose"],
    { cwd: ROOT, encoding: "utf8", timeout: LIMIT_MS, killSignal: "SIGKILL" },
  );
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\u001b\[[0-9;]*m/g, "");
  const line = out.split("\n").find((l) => /^\s*Tests\s/.test(l)) ?? "";
  const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0);
  const timedOut = (r.error as (Error & { code?: string }) | undefined)?.code === "ETIMEDOUT";
  return { status: r.status, timedOut, passed: count("passed"), failed: count("failed") };
}

function applyEdits(m: Mutant): Map<string, string> {
  const originals = new Map<string, string>();
  const current = new Map<string, string>();
  for (const e of m.edits) {
    const path = join(ROOT, e.file);
    if (!current.has(path)) {
      const text = readFileSync(path, "utf8");
      originals.set(path, text);
      current.set(path, text);
    }
    const text = current.get(path) as string;
    const n = text.split(e.anchor).length - 1;
    if (n !== 1) throw new Error(`${m.id}: anchor occurs ${n} times in ${e.file}`);
    current.set(
      path,
      text.replace(e.anchor, () => e.replacement),
    );
  }
  for (const [path, text] of current) writeFileSync(path, text);
  return originals;
}

const wanted = process.argv.slice(2);
const mutants = wanted.length === 0 ? MUTANTS : MUTANTS.filter((m) => wanted.includes(m.id));
if (wanted.length > 0 && mutants.length !== wanted.length) {
  process.stderr.write(`unknown mutant id in: ${wanted.join(", ")}\n`);
  process.exit(64);
}

const results: { id: string; guard: string; outcome: Outcome; seconds: number; test: string }[] =
  [];
for (const m of mutants) {
  const t0 = Date.now();
  let outcome: Outcome;
  if (m.platform !== null && m.platform !== process.platform) outcome = "skipped";
  else {
    const base = runNamed(m);
    if (base.status !== 0 || base.passed !== 1 || base.failed !== 0) outcome = "error";
    else {
      let originals = new Map<string, string>();
      try {
        originals = applyEdits(m);
        const r = runNamed(m);
        outcome = r.timedOut
          ? "hang"
          : r.failed >= 1 && r.status !== 0
            ? "killed"
            : r.passed === 1
              ? "survived"
              : "error";
      } catch (e) {
        process.stderr.write(`${(e as Error).message}\n`);
        outcome = "error";
      } finally {
        for (const [path, text] of originals) writeFileSync(path, text);
      }
    }
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  results.push({ id: m.id, guard: m.guard, outcome, seconds, test: m.killedBy.name });
  process.stdout.write(`${m.id} [${m.guard}] ${outcome} ${seconds}s\n`);
}

const applicable = results.filter((r) => r.outcome !== "skipped");
const allKilled = applicable.every((r) => r.outcome === "killed");
process.stdout.write(
  `${JSON.stringify({ mutants: results.length, killed: applicable.filter((r) => r.outcome === "killed").length, skipped: results.length - applicable.length, allKilled, results }, null, 2)}\n`,
);
process.exit(allKilled ? 0 : 1);

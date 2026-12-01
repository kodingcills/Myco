/**
 * Track T, t-v1 registration bar item 5: the mutation proof of the plugin registration guards
 * (GitHub #861, #1044). Not run in CI: it edits src/plugins in place and restores every file
 * it touched before it exits.
 *
 *   npx tsx scripts/byo-v1-mutation-proof.ts            # every mutant in the table
 *   npx tsx scripts/byo-v1-mutation-proof.ts <id> ...   # only these mutants
 *
 * The proof itself is `src/plugins/byo-v1/mutation-proof.ts`: a baseline run, a null mutant
 * (bytes changed, behaviour unchanged: a failure there is `null-failed`, never a kill), then
 * the mutant, each running ONLY the named test. A timeout is `hang`, never a kill. Prints one
 * line per mutant (`<id> [<guard>] <outcome> <seconds>s`) and a JSON summary; exits 0 only
 * when every mutant that applies to this platform is killed. Offline, $0, no model, no VM.
 * The conformance runner (`scripts/t-v2-conformance.ts`) runs the same proof and records its
 * outcomes under the t-v2 pre-registration.
 */
import { resolve } from "node:path";
import { runMutationProof } from "../src/plugins/byo-v1/mutation-proof.ts";
import { MUTANTS } from "../src/plugins/byo-v1/mutation-table.ts";

const ROOT = resolve(import.meta.dirname, "..");

const wanted = process.argv.slice(2);
const mutants = wanted.length === 0 ? MUTANTS : MUTANTS.filter((m) => wanted.includes(m.id));
if (wanted.length > 0 && mutants.length !== wanted.length) {
  process.stderr.write(`unknown mutant id in: ${wanted.join(", ")}\n`);
  process.exit(64);
}

const results = runMutationProof({
  root: ROOT,
  mutants,
  onResult: (r) => process.stdout.write(`${r.id} [${r.guard}] ${r.outcome} ${r.seconds}s\n`),
});

const applicable = results.filter((r) => r.outcome !== "skipped");
const allKilled = applicable.every((r) => r.outcome === "killed");
process.stdout.write(
  `${JSON.stringify({ mutants: results.length, killed: applicable.filter((r) => r.outcome === "killed").length, skipped: results.length - applicable.length, allKilled, results }, null, 2)}\n`,
);
process.exit(allKilled ? 0 : 1);

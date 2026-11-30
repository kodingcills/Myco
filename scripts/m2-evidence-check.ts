/**
 * M2 evidence-pack check CLI (TIF-273 / M2-11). See src/m2/evidence.ts.
 *
 *   npx tsx scripts/m2-evidence-check.ts --all [--root DIR]   every m2-* pack under DIR
 *   npx tsx scripts/m2-evidence-check.ts PACK_DIR...           the named packs
 *   npx tsx scripts/m2-evidence-check.ts --constants           the bars and the load gate
 *
 * A pack whose pack.json says `myco.m2.ab-pack/1` is a corrections A/B pack (the scorecard's
 * experiment row; schemas/m2-ab-pack.ts) and is checked by src/m2/ab-pack.ts. Every other pack is
 * an R pack, checked by src/m2/evidence.ts, which refuses the A/B manifest and A/B rows.
 *
 * DIR defaults to docs/research/experiments. Every `m2-*` directory there is a pack and
 * must hold a valid pack.json (a directory without one fails, so evidence cannot skip the
 * check by leaving the manifest out). `--all` with no pack at all prints an empty list and
 * passes: the scorecard check, not this gate, fails a row that cites no evidence.
 *
 * An R pack must also have its digest manifest, `<DIR>/pack-digests/<pack>.sha256`, pinning
 * every file of the pack and its attempt anchor in canonical `sha256sum` form (#814; written by
 * `scripts/m2-pack-digests.ts write`). It is checked with the benchmark site's own check
 * (`src/m2/pack-digests.ts` `packDigestErrors`), so this check and the site agree. `--all` also
 * refuses a manifest with no pack and any stray file in `pack-digests/`. A corrections A/B pack
 * is experiment-only: a digest manifest beside it is refused.
 *
 * Prints JSON. Exit 1 when any pack fails a schema, ledger or process check; 2 on usage.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { HARNESS_CLASSES } from "../schemas/m2-evidence.ts";
import { AB_PACK_SCHEMA, checkAbPack, readAbPack } from "../src/m2/ab-pack.ts";
import { AB_ALPHA, AB_EVIDENCE_USE, AB_STAGES } from "../src/m2/corrections-ab.ts";
import {
  checkPack,
  LOAD_GATE,
  NO_FAULT,
  R1_MIN_TRIALS,
  R2_MIN_PAIRS,
  R3_MIN_ELIGIBLE,
  R3_SECURITY_CLASSES,
  readPack,
  SIGN_TEST_UNDERPOWERED,
} from "../src/m2/evidence.ts";
import { DIGESTS_DIR, digestManifestPathFor, packDigestErrors } from "../src/m2/pack-digests.ts";
import { packProvenanceErrors } from "../src/m2/provenance.ts";

const ROOT = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);

if (args[0] === "--constants") {
  process.stdout.write(
    `${JSON.stringify({
      loadGate: LOAD_GATE,
      r1MinTrials: R1_MIN_TRIALS,
      r2MinPairs: R2_MIN_PAIRS,
      r3MinEligible: R3_MIN_ELIGIBLE,
      signTestUnderpowered: SIGN_TEST_UNDERPOWERED,
      noFault: NO_FAULT,
      r3SecurityClasses: R3_SECURITY_CLASSES,
      harnessClasses: HARNESS_CLASSES,
      abStage0Pairs: AB_STAGES[0].pairs,
      abStage1Pairs: AB_STAGES[1].pairs,
      abAlpha: AB_ALPHA,
      abEvidenceUse: AB_EVIDENCE_USE,
      abPackSchema: AB_PACK_SCHEMA,
    })}\n`,
  );
  process.exit(0);
}

let dirs: string[] = [];
/** The packs root `--all` read, where stray digest manifests are looked for. */
let strayRoot: string | null = null;
if (args[0] === "--all") {
  let root = join(ROOT, "docs/research/experiments");
  if (args[1] === "--root" && args[2] !== undefined) root = resolve(args[2]);
  else if (args.length > 1) {
    process.stderr.write("usage: m2-evidence-check.ts --all [--root DIR]\n");
    process.exit(2);
  }
  strayRoot = root;
  dirs = readdirSync(root)
    .filter((e) => e.startsWith("m2-") && statSync(join(root, e)).isDirectory())
    .sort()
    .map((e) => join(root, e));
} else if (args.length > 0 && !args.some((a) => a.startsWith("--"))) {
  dirs = args.map((a) => resolve(a));
} else {
  process.stderr.write(
    "usage: m2-evidence-check.ts --all [--root DIR] | PACK_DIR... | --constants\n",
  );
  process.exit(2);
}

function validateRuns(runsDir: string, expect: number) {
  const out = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/integration/validate-live.ts", runsDir, "--expect", String(expect)],
    { cwd: ROOT, encoding: "utf8" },
  );
  const tail = `${out.stdout}${out.stderr}`.trim().split("\n").pop() ?? "";
  return { ok: out.status === 0, detail: `validate-live exit ${out.status}: ${tail}` };
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The manifest's schema id, or null when pack.json is missing or not JSON (the R check says so). */
function packSchema(dir: string): unknown {
  try {
    const m = JSON.parse(readFileSync(join(dir, "pack.json"), "utf8")) as { schema?: unknown };
    return m?.schema ?? null;
  } catch {
    return null;
  }
}

const packs = dirs.map((dir) => {
  if (packSchema(dir) === AB_PACK_SCHEMA) {
    const input = readAbPack(dir, ROOT);
    const result = checkAbPack(input);
    // Only the pack's own arms (#573). A Stage-1 pack's `stage0/` ledgers are not passed: no
    // figure is computed from them; checkCorrectionsAb reads them only to exclude their trial
    // keys and seeds from Stage 1 and refuses any row there not marked Stage 0. Stage 0 claims
    // nothing, and the pack-level SIMULATED and EXPERIMENT markers are still checked on `dir`.
    const provenance = packProvenanceErrors(dir, [...input.on.arm, ...input.off.arm], {
      abPack: true,
    }).map((e) => `provenance: ${e}`);
    // An A/B pack is experiment-only and never gets a digest manifest (#814): one beside it
    // would pin a pack the site must never publish.
    const at = digestManifestPathFor(dir);
    const digests =
      existsSync(at) || isLink(at)
        ? [
            `digests: ${DIGESTS_DIR}/${basename(at)} exists, but a corrections A/B pack is experiment-only and never has a digest manifest`,
          ]
        : [];
    const extra = [...provenance, ...digests];
    return {
      pack: relative(ROOT, dir) || ".",
      result:
        extra.length === 0
          ? result
          : { ...result, ok: false, errors: [...result.errors, ...extra] },
    };
  }
  const input = readPack(dir, validateRuns);
  const result = checkPack(input);
  // Provenance (src/m2/provenance.ts): simulated rows are never evidence, whatever R1 says.
  const provenance = packProvenanceErrors(dir, input.arm).map((e) => `provenance: ${e}`);
  // The digest manifest (#814): the site's own check, so this check and the site agree.
  const digests = packDigestErrors(dir).map((e) => `digests: ${e}`);
  const extra = [...provenance, ...digests];
  return {
    pack: relative(ROOT, dir) || ".",
    result:
      extra.length === 0 ? result : { ...result, ok: false, errors: [...result.errors, ...extra] },
  };
});
// `--all`: a digest manifest with no pack, or a stray file in pack-digests/, as the site
// refuses it (#814). Listed as one more entry, beside the packs.
const entries: { pack: string; result: { ok: boolean; errors: readonly string[] } }[] = [...packs];
if (strayRoot !== null) {
  const digestsDir = join(strayRoot, DIGESTS_DIR);
  const packNames = new Set(dirs.map((d) => basename(d)));
  const stray = existsSync(digestsDir)
    ? readdirSync(digestsDir)
        .sort()
        .filter((f) => !(f.endsWith(".sha256") && packNames.has(f.slice(0, -".sha256".length))))
    : [];
  if (stray.length > 0)
    entries.push({
      pack: relative(ROOT, digestsDir) || ".",
      result: {
        ok: false,
        errors: stray.map(
          (f) =>
            `${DIGESTS_DIR}/${f}: ${DIGESTS_DIR}/ holds only one <pack>.sha256 per m2-* pack (a manifest with no pack, or a stray file)`,
        ),
      },
    });
}
process.stdout.write(`${JSON.stringify({ packs: entries }, null, 2)}\n`);
for (const p of entries)
  for (const e of p.result.errors) process.stderr.write(`ERROR ${p.pack}: ${e}\n`);
process.exit(entries.every((p) => p.result.ok) ? 0 : 1);

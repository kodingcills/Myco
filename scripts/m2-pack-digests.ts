/**
 * Finalize an M2 evidence pack: write its digest manifest (#814; lead ruling on #787, D3).
 * See src/m2/pack-digests.ts.
 *
 *   npx tsx scripts/m2-pack-digests.ts write PACK_DIR    write <parent>/pack-digests/<pack>.sha256
 *   npx tsx scripts/m2-pack-digests.ts check PACK_DIR    verify it against the pack
 *
 * `write` is the last step of assembling a pack, after every file of the pack and its attempt
 * anchor is in place (the runbooks: docs/benchmark/pilot-runbook.md, "Finalizing a pack"). It
 * writes the manifest atomically, or nothing: a simulated, MOCK, smoke, plumbing, dry-run,
 * fixture or experiment pack, a halted or interrupted one, or a pack that fails the M2 pack
 * check is refused with every reason. Commit the manifest together with its pack and anchor.
 * `sha256sum -c pack-digests/<pack>.sha256`, run in the pack's parent directory, checks it with
 * no Myco code.
 *
 * Prints JSON. Exit: 0 written (or already there, byte-identical) / verified, 1 the check found
 * a mismatch, 2 usage, 3 refused (nothing written).
 */
import { validateRunsLive } from "../src/benchmark/site/packs.ts";
import { packDigestErrors, writePackDigests } from "../src/m2/pack-digests.ts";

const [command, dir, ...extra] = process.argv.slice(2);
if ((command !== "write" && command !== "check") || dir === undefined || extra.length > 0) {
  process.stderr.write("usage: m2-pack-digests.ts write|check PACK_DIR\n");
  process.exit(2);
}
if (command === "write") {
  const r = writePackDigests(dir, { validateRuns: validateRunsLive });
  process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  if (!r.written) for (const e of r.reasons) process.stderr.write(`REFUSED ${dir}: ${e}\n`);
  process.exit(r.written ? 0 : 3);
}
const errors = packDigestErrors(dir);
process.stdout.write(
  `${JSON.stringify({ pack: dir, ok: errors.length === 0, errors }, null, 2)}\n`,
);
for (const e of errors) process.stderr.write(`ERROR ${dir}: ${e}\n`);
process.exit(errors.length === 0 ? 0 : 1);

/**
 * A swapper for `ancestor-swap.test.ts`'s real race (#578 F1, round 2): for `ms`
 * milliseconds, swap the dir at `target` for a symlink to `foreign` and back, as fast as
 * it can. The test walks the tree meanwhile, from another process.
 *
 * Usage: tsx ancestor-swap-child.ts <target> <away> <foreign> <ms>
 */

import { renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";

const [target, away, foreign, ms] = process.argv.slice(2);
if (!target || !away || !foreign || !ms) throw new Error("usage: <target> <away> <foreign> <ms>");
const until = Date.now() + Number(ms);
let swaps = 0;
// Tell the test the loop is running, so it walks only while swaps happen.
writeFileSync(`${away}.ready`, "");
while (Date.now() < until) {
  renameSync(target, away);
  symlinkSync(foreign, target);
  unlinkSync(target);
  renameSync(away, target);
  swaps++;
}
process.stdout.write(`${JSON.stringify({ swaps })}\n`);

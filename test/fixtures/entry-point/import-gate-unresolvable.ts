/**
 * Test fixture (#801, N3): import scripts/ci-required-green.ts the way `node -e` would, so its
 * entry check sees no usable process.argv[1]. Usage: `<this file> <mode> [args...]`.
 * - `no-script`: argv becomes `[node]` (`node -e "<import>"`).
 * - `eval-arg`: argv becomes `[node, ...args]` (`node -e "<import>" <sha>`): the first extra
 *   argument sits where the script path would be and names no file.
 */
const [, , mode, ...rest] = process.argv;
process.argv.length = 1;
if (mode === "eval-arg") process.argv.push(...rest);
else if (mode !== "no-script") throw new Error(`unknown mode: ${String(mode)}`);
await import("../../../scripts/ci-required-green.ts");

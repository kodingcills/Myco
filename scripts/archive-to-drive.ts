/**
 * Entry point for scripts/archive-to-drive.sh (#1076). The logic is in src/archive/; the real
 * macOS probes are untested in CI (src/archive/macos-probe.ts).
 */
import process from "node:process";
import { main } from "../src/archive/cli.ts";
import { macosProbes } from "../src/archive/macos-probe.ts";

const code = await main(process.argv.slice(2), macosProbes(), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
process.exitCode = code;

import { defineConfig } from "vitest/config";
import DurationSequencer from "./test/setup/duration-sequencer.ts";

// Defaults everywhere except the setup below.
// - test/setup/yield-to-event-loop.ts: why every test yields one event-loop turn
//   (the macOS "Timeout calling onTaskUpdate" failures).
// - test/setup/tmp-leak-guard.ts + test/setup/tmp-cleanup.ts: every test file
//   gets its own temp dir, removed after the file, and the run fails if
//   anything is still left in the temp dir at the end (#1202).
// - test/setup/duration-sequencer.ts: `--shard k/N` splits files by measured per-OS
//   duration instead of by path hash, so the CI shards take about the same
//   time (#1238, #1268). Without `--shard` it changes nothing.
// - test/setup/no-network.ts: a test file that reaches a host other than this
//   machine fails (CLAUDE.md §7: tests use fakes, no network).
// - test/setup/no-ssh.ts: a test file that starts an `ssh` or `vssh` child (the real C1 guest
//   transport) fails, unless the program is a stub the test wrote in its temp dir (CLAUDE.md
//   §7: no VM; #1224 slice 5b-2).
export default defineConfig({
  test: {
    globalSetup: ["./test/setup/tmp-leak-guard.ts"],
    setupFiles: [
      "./test/setup/no-network.ts",
      "./test/setup/no-ssh.ts",
      "./test/setup/yield-to-event-loop.ts",
      "./test/setup/tmp-cleanup.ts",
    ],
    sequence: { sequencer: DurationSequencer },
  },
});

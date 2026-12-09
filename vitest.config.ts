import { defineConfig } from "vitest/config";

// Defaults everywhere except the setup below.
// - test/setup/yield-to-event-loop.ts: why every test yields one event-loop turn
//   (the macOS "Timeout calling onTaskUpdate" failures).
// - test/setup/tmp-leak-guard.ts + test/setup/tmp-cleanup.ts: every test file
//   gets its own temp dir, removed after the file, and the run fails if
//   anything is still left in the temp dir at the end (#1202).
export default defineConfig({
  test: {
    globalSetup: ["./test/setup/tmp-leak-guard.ts"],
    setupFiles: ["./test/setup/yield-to-event-loop.ts", "./test/setup/tmp-cleanup.ts"],
  },
});

import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Used only by test/tmp-leak-guard.test.ts, which runs one *.fixture.ts file
// (named in LEAK_GUARD_FIXTURE) under the real leak guard in a child vitest.
// LEAK_GUARD_SANDBOX=1 adds the per-file sandbox the main config uses;
// without it only the helper's registry cleanup runs, so a deliberate leak
// reaches the run-level guard.
const here = fileURLToPath(new URL(".", import.meta.url));
const sandbox = process.env.LEAK_GUARD_SANDBOX === "1";

export default defineConfig({
  test: {
    root: here,
    include: [process.env.LEAK_GUARD_FIXTURE ?? "missing.fixture.ts"],
    globalSetup: ["../../setup/tmp-leak-guard.ts"],
    setupFiles: [sandbox ? "../../setup/tmp-cleanup.ts" : "./registry-only.ts"],
  },
});

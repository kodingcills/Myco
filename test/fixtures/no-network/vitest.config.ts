import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Used only by test/no-network-guard.test.ts, which runs one *.fixture.ts file
// (named in NO_NETWORK_FIXTURE) under the real no-network setup in a child vitest.
const here = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    root: here,
    include: [process.env.NO_NETWORK_FIXTURE ?? "missing.fixture.ts"],
    setupFiles: ["../../setup/no-network.ts"],
  },
});

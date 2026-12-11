import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Used only by test/no-ssh-guard.test.ts, which runs one *.fixture.ts file (named in
// NO_SSH_FIXTURE) under the real no-ssh setup in a child vitest.
const here = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    root: here,
    include: [process.env.NO_SSH_FIXTURE ?? "missing.fixture.ts"],
    setupFiles: ["../../setup/no-ssh.ts"],
  },
});

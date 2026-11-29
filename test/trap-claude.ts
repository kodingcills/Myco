/**
 * The trap `claude` for tests that run a live-capable script in a subprocess (#604 F3; the
 * three locks of `test/pilot/launch-guard.test.ts`, PR #598 round 2, D2). `trapClaude()` writes
 * an executable `claude` into a fresh directory; it records any invocation and exits 97. `env()`
 * is a minimal child environment with that directory FIRST on PATH, a private HOME and
 * `VITEST: "1"` (so `realVmBackend` refuses to be built), and nothing else inherited, so no
 * credential variable reaches the child. The `afterAll` it registers fails the file if the trap
 * ran. Every call still needs its own `timeout` (`test/subprocess-guard.test.ts` checks).
 */
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect } from "vitest";

export interface ClaudeTrap {
  readonly dir: string;
  readonly marker: string;
  /** The child environment: the trap first on PATH, a private HOME, VITEST=1, plus `over`. */
  env(over?: Record<string, string>): Record<string, string>;
  invoked(): boolean;
}

export function trapClaude(prefix = "myco-trap-claude-"): ClaudeTrap {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const marker = join(dir, "INVOKED");
  writeFileSync(
    join(dir, "claude"),
    `#!/bin/sh\necho "trap claude invoked: $*" >> "${marker}"\nexit 97\n`,
  );
  chmodSync(join(dir, "claude"), 0o755);
  afterAll(() => {
    expect(existsSync(marker), "the trap `claude` was invoked").toBe(false);
  });
  return {
    dir,
    marker,
    env: (over = {}) => ({
      PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: mkdtempSync(join(tmpdir(), "myco-trap-home-")),
      VITEST: "1",
      ...over,
    }),
    invoked: () => existsSync(marker),
  };
}

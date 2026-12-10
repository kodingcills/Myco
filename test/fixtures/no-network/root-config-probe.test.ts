import { expect, it } from "vitest";

// Run by test/no-network-guard.test.ts under the repo's own vitest config, with
// NO_NETWORK_ROOT_PROBE=1: it then makes one swallowed request to another host, and the file
// must fail. In the normal suite (the variable unset) it makes no request and passes.

it("makes one swallowed request when asked to", async () => {
  if (process.env.NO_NETWORK_ROOT_PROBE === "1") {
    try {
      await fetch("https://root-config-probe.invalid/");
    } catch {
      // swallowed on purpose: only the guard can fail this file
    }
  }
  expect(true).toBe(true);
});

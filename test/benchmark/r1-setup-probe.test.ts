import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

it("reports the model-free R1 setup and a fresh post-close profile read through fake desktops", () => {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-B",
      resolve(root, "test/benchmark/r1_setup_probe_check.py"),
      resolve(root, "scripts/r1-setup-probe.py"),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

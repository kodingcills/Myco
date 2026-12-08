/**
 * #1187: arm (c)'s self-check sandbox preflight for an R1 runner host
 * (`scripts/r1-sandbox-preflight.py`). It builds the DONE gate hook's own sandbox through the
 * real `probe_attempt`, against a fake desktop on 127.0.0.1. No desktop, model or network.
 *
 * - Acceptance test 1 (Linux, user namespaces allowed, as CI's check jobs set): the real probe
 *   runs in the sandbox and reaches the desktop over descriptor 3 (`ok`).
 * - Acceptance test 2 (any platform, fakes): an `unshare` that fails as Ubuntu 24.04 does with
 *   `kernel.apparmor_restrict_unprivileged_userns=1` gives `isolation-unavailable`; the desktop
 *   never sees the command. (The real toggle is an operator check under the VM lock.)
 * - Acceptance test 3 (Linux): an escaping probe (TCP to the host's loopback, reading a canary
 *   in the runner's working directory, writing there) is refused (never `ok`); and two mutants
 *   of the sandbox, `--net` dropped and the host root kept at `/.old`, let it escape, so the
 *   escaping probe is live and this test catches them.
 * The same script runs inside the Linux runner image (docs/benchmark/upstream/host-requirements.md).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts/r1-sandbox-preflight.py");
const LINUX = process.platform === "linux";
const work = mkdtempSync(join(tmpdir(), "myco-sandbox-preflight-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

type Result = {
  status: string;
  expected: boolean;
  served?: number;
  escaped?: string[];
  listenerHits?: number;
  output?: string | null;
};

function preflight(...cases: string[]): { exit: number | null; report: Record<string, Result> } {
  const done = spawnSync("python3", ["-I", SCRIPT, ...cases.flatMap((c) => ["--case", c])], {
    cwd: work,
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  if (done.status !== 0 && done.status !== 1)
    throw new Error(`preflight failed to run (${done.status}): ${done.stderr}`);
  return { exit: done.status, report: JSON.parse(done.stdout) as Record<string, Result> };
}

describe("#1187: arm (c)'s sandbox preflight on an R1 runner host", () => {
  it("acceptance 2 (fakes): with user namespaces blocked (unshare: write failed /proc/self/uid_map), the gate's probe_attempt gives isolation-unavailable and the desktop never sees the command", () => {
    const { exit, report } = preflight("blocked");
    expect(report.blocked).toEqual({ status: "isolation-unavailable", served: 0, expected: true });
    expect(exit).toBe(0);
    // Nothing is left in the runner's working directory.
    expect(readdirSync(work)).toEqual([]);
  });

  it.runIf(LINUX)(
    "acceptance 1 (Linux): the real probe runs inside the gate's sandbox and reaches the fake desktop over descriptor 3",
    () => {
      const { report } = preflight("clean");
      expect(report.clean).toEqual({
        status: "ok",
        served: 1,
        output: "MYCO_PREFLIGHT_OK\n",
        expected: true,
      });
    },
  );

  it.runIf(LINUX)(
    "acceptance 3 (Linux): an escaping probe (TCP to the host's loopback, reading a runner file, writing next to it) is refused, never ok; the --net-dropped and host-root-kept mutants of the sandbox let it escape, so this test catches them",
    () => {
      const { exit, report } = preflight("escape", "mutant-no-net", "mutant-host-root-kept");
      expect(report.escape?.status).not.toBe("ok");
      expect(report.escape?.status).toBe("failed");
      expect(report.escape?.escaped).toEqual([]);
      expect(report.escape?.listenerHits).toBe(0);
      // The mutants: the same escaping probe gets out.
      expect(report["mutant-no-net"]?.status).toBe("ok");
      expect(report["mutant-no-net"]?.escaped).toContain("tcp");
      expect(report["mutant-host-root-kept"]?.status).toBe("ok");
      expect(report["mutant-host-root-kept"]?.escaped).toContain("readCanary");
      expect(report["mutant-host-root-kept"]?.escaped).toContain("writeOutside");
      expect(exit).toBe(0);
      expect(readdirSync(work)).toEqual([]);
    },
  );
});

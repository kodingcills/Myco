/**
 * #962 follow-up 3: the seam between the $0 route, the hook's recorder and the plumbing check.
 * PLUMBING, NOT EVIDENCE. Fakes only: a fake `claude` that talks MCP to the real shim, a fake
 * environment in the shape of OSWorld's loop and a fake stdio gate server. No model, no network,
 * no VM, no paid API.
 *
 * Claims proved, end to end with no hand-built fixture on either side:
 *  - the plan's route file builds the real route (`from_route_file`, as the runner patch does);
 *    the route's own `launch.json` and `episode.jsonl` and the recorder's decisions, written by a
 *    real gated episode, pass the real plumbing check on all three properties, and the check
 *    reports the steps the route delivered;
 *  - a shim that never connected (#962 round 2, B1) ends the episode as a harness fault before
 *    any action or DONE, and the same check refuses the run with that fault.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT } from "../../scripts/osworld-plumbing.ts";
import {
  evaluateOsworldPlumbingRun,
  PLUMBING_DEFAULT_TASK,
  planOsworldPlumbing,
} from "../../src/benchmark/upstream/plumbing.ts";
import { R1_MODEL } from "../../src/benchmark/upstream/prereg.ts";
import { socketTempDir } from "../helpers/tmp.ts";
import { writePinnedRunStamp } from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
let work: string | undefined;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "myco-plumbing-seam-"));
});
afterAll(() => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true });
});

/** Plan a run directory, run one real gated episode in it, then run the real plumbing check. */
function seam(scenario: "pass" | "never-connected") {
  if (work === undefined) throw new Error("work dir not initialized");
  // Named by the run id, as the R1 launcher names it (#1091).
  const dir = join(work, scenario, `plumb-${PLUMBING_DEFAULT_TASK}`);
  const plan = planOsworldPlumbing({
    runDir: dir,
    runPrefix: "plumb",
    modelId: R1_MODEL.id,
    maxSteps: 15,
    claudeCommand: join(dir, "bin", "claude"),
    turnTimeoutS: 20,
  });
  if ("refusals" in plan) throw new Error(plan.refusals.join("; "));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(plan.files)) writeFileSync(join(dir, name), content);
  // The R1 launcher's run stamp and the provider's ledger on the pinned harness (#1091).
  writePinnedRunStamp(dir, {
    runId: plan.manifest.runId,
    taskId: plan.manifest.taskId,
    arm: plan.manifest.arm,
    model: plan.manifest.modelId,
    domain: plan.manifest.domain,
  });
  const done = spawnSync(
    "python3",
    [
      "-I",
      join(ROOT, "test/benchmark/osworld_plumbing_seam_check.py"),
      join(ROOT, "src/osworld-route"),
      join(ROOT, "src/gate-hooks/osworld"),
      dir,
      scenario,
    ],
    // The route makes its relay socket dir under TMPDIR: keep it short (#1202).
    { encoding: "utf8", timeout: 90_000, env: { ...process.env, TMPDIR: socketTempDir("mrs-") } },
  );
  expect(done.status, done.stderr).toBe(0);
  const episode = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "null") as {
    error: [string, string] | null;
  };
  return {
    episode,
    check: evaluateOsworldPlumbingRun(dir, PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT),
  };
}

describe("the route's and the recorder's own files through the real plumbing check (#962 follow-up 3)", () => {
  it("a real gated episode on the planned route passes (a), (b) and (c), and the check reports the steps the route delivered", () => {
    const { episode, check } = seam("pass");
    expect(episode.error).toBeNull();
    expect(check.errors).toEqual([]);
    expect(check.properties).toEqual([
      { id: "agent-acted", pass: true, codes: [] },
      { id: "gate-fired", pass: true, codes: [] },
      { id: "evaluator-scored", pass: true, codes: [] },
    ]);
    expect(check.pass).toBe(true);
    expect(check.plumbing).toBe(true);
    expect(check.measured?.stepsUsed).toBe(2);
    expect(check.measured?.wallTimeS).toBeGreaterThan(0);
  }, 120_000);

  it("B1 (round 2): a shim that never connected is a harness fault before any action, and the same check refuses the run with it", () => {
    const { episode, check } = seam("never-connected");
    expect(episode.error).toEqual(["HarnessFault", "SHIM_NOT_CONNECTED"]);
    expect(check.pass).toBe(false);
    expect(check.errors).toContain("HARNESS_FAULT:SHIM_NOT_CONNECTED");
    expect(check.properties.find((p) => p.id === "agent-acted")?.codes).toEqual(
      expect.arrayContaining(["NO_DONE", "NO_ACTION_BEFORE_DONE"]),
    );
    expect(check.properties.find((p) => p.id === "gate-fired")?.codes).toEqual([
      "DECISIONS_MISSING",
    ]);
  }, 120_000);
});

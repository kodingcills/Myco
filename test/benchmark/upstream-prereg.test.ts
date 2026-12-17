/**
 * The draft public-R1 pre-registration under the lead's rulings: 13:55Z (OSWorld's own task
 * configs, controller, evaluator and Claude runner; Myco adds only the DONE gate), 14:05Z
 * (retarget to the Myco Linux fleet with one provider for every arm; parity before any live
 * run), 14:37Z (scope), 15:21Z (UTM reference, a stated deviation) and 15:26Z (N3: the self-check
 * arm is a structural re-check of the end state on DONE, not a prompt). It states all of that;
 * its hash is recomputable; and the analysis refuses "shown" while anything is pending, without
 * a passed parity assessment, on a pre-registration that is not committed, on any non-LIVE or
 * simulated row, or unless every arm covers exactly the n tasks (#652 rule). Rows and parity
 * records below are synthetic inputs to the analysis functions, not results.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { UPSTREAM_METRIC_MOCK_VERSION } from "../../src/benchmark/upstream/evaluate.ts";
import type { UpstreamTask } from "../../src/benchmark/upstream/import.ts";
import {
  assessParity,
  type ParityAssessment,
  type ParityRecord,
  type ParitySample,
  paritySampleProblems,
} from "../../src/benchmark/upstream/parity.ts";
import {
  MYCO_FLEET,
  OSWORLD_DONE_HOOK_SHA256,
  OSWORLD_HARNESS,
  OSWORLD_PIN,
  OSWORLD_ROUTE_MODULES,
} from "../../src/benchmark/upstream/pins.ts";
import {
  type OsworldPlumbingResult,
  osworldPlumbingRow,
} from "../../src/benchmark/upstream/plumbing.ts";
import {
  ACTION_LAYER_SUMMARY,
  analyzePublicR1,
  canonicalJson,
  countDriverRefusals,
  isSetupInvalidRow,
  LEAD_RULINGS_954,
  loadDriverProgressLogs,
  PARITY_REFERENCE_HYPERVISOR,
  PARITY_REFERENCE_HYPERVISOR_V4,
  PARITY_SAMPLE_PATH,
  PARITY_SAMPLE_PATH_V2,
  type PublicR1Context,
  type PublicR1Prereg,
  type PublicR1Row,
  paritySamplePathFor,
  parseProgressLogRefusals,
  preregProblems,
  preregSha256,
  R1_ARMS,
  R1_BUDGET_CAP,
  R1_CURRENT_PREREG,
  R1_DRIVER_EXIT_30_CODE,
  R1_DRIVER_EXIT_33_CODE,
  R1_FINAL_BUDGET,
  R1_FLEET_IMAGE_DIGEST,
  R1_GATE_DECISION_RULE,
  R1_MODEL,
  R1_PROFILE_FAMILY_TASKS,
  R1_RUNNER_HOST_RULE,
  R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER,
  R1_RUNNER_SECURITY_OPTIONS,
  R1_SEED_SEAL_FAULT,
  readDriverRefusals,
  SELF_CHECK_ARM_NOTES,
  SELF_CHECK_DUMP_LIMITS_NOTE,
  SELF_CHECK_ISOLATED_PROBE,
  SELF_CHECK_REVERIFY_NOTE,
  SETUP_INVALID_PROTOCOL_FAILURE,
  SETUP_INVALID_THRESHOLD,
  summarizeArmBSplit,
  summarizeArms,
  WAA_PHASE2_ENTRY,
} from "../../src/benchmark/upstream/prereg.ts";
import {
  gradeR1Example,
  gradeR1Run,
  type HarnessStamp,
  harnessStampProblems,
  OSWORLD_EVALUATE_GRADER,
  R1_RECORDING_UPDATE,
  RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED,
  runnerHostProblems,
  runnerImageProblems,
  runnerLaunchProblems,
  runStampProblems,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { PILOT_MODEL } from "../../src/pilot/claude-cli.ts";
import { pinnedStamp, writePinnedRunStamp } from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const RAW = readFileSync(join(ROOT, "docs/benchmark/upstream/r1-public-prereg.json"), "utf8");
const MD = readFileSync(join(ROOT, "docs/benchmark/upstream/r1-public-prereg.md"), "utf8");
const SAMPLE = JSON.parse(
  readFileSync(join(ROOT, "docs/benchmark/upstream/r1-parity-sample.json"), "utf8"),
) as ParitySample;
const SAMPLE_SHA = preregSha256(SAMPLE);
type Prereg = PublicR1Prereg & Record<string, unknown>;
const PREREG = JSON.parse(RAW) as Prereg;
const TASKS = readFileSync(join(ROOT, "benchmark/upstream/osworld-office-v1/tasks.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l) as UpstreamTask);
const SUBSET = new Set(TASKS.map((t) => t.taskId));
const clone = (): Prereg => JSON.parse(RAW);
type Obj = Record<string, unknown>;
const at = (p: Obj, ...path: (string | number)[]): Obj =>
  path.reduce<Obj>((o, k) => o[k as string] as Obj, p);
/** An arm's SETUP_INVALID count and task ids when it has none (#1148). */
const NO_SETUP_INVALID = { setupInvalid: 0, setupInvalidTaskIds: [] as string[] };

/** A parity record's run stamp: the pinned harness stamp, with the recording updater off. */
const parityStamp = (provider: "myco-fleet" | "utm-reference") => ({
  ...pinnedStamp(provider),
  recordingUpdate: "off",
});

/** A passing parity assessment over admissible synthetic records (fleet matches reference). */
function parityRecords(
  over: Partial<ParityRecord> = {},
  mode: "utm" | "qemu" = "utm",
  sample: ParitySample = SAMPLE,
): ParityRecord[] {
  const out: ParityRecord[] = [];
  const sampleSha256 = preregSha256(sample);
  for (const env of ["fleet", "reference"] as const)
    for (const t of sample.tasks)
      for (const sequence of ["known-good", "known-bad"] as const)
        out.push({
          label: "LIVE-SCRIPTED",
          env,
          provider: env === "fleet" ? MYCO_FLEET.provider : MYCO_FLEET.referenceProvider,
          taskId: t.taskId,
          sequence,
          score: sequence === "known-good" ? 1 : 0,
          graderVersion: OSWORLD_EVALUATE_GRADER,
          sampleSha256,
          hostLabel: "synthetic-host",
          recordingUpdate: "off",
          stamp: parityStamp(env === "fleet" ? "myco-fleet" : "utm-reference"),
          ...(env === "reference"
            ? {
                hypervisor:
                  mode === "qemu"
                    ? {
                        mode: "qemu",
                        qemuVersion: "QEMU emulator version 11.1.3",
                        imageDescriptorSha256: "d".repeat(64),
                      }
                    : { mode: "utm" },
              }
            : {}),
          ...over,
        });
  return out;
}
/** The current pre-registration (v5: the reference runs in plain QEMU; the second parity sample). */
const CURRENT = JSON.parse(readFileSync(join(ROOT, R1_CURRENT_PREREG), "utf8")) as Prereg;
/** A runner image digest in place of v7's placeholder, as the coordinator fills it (#1186). */
const FILLED_RUNNER_DIGEST = `sha256:${"e".repeat(64)}`;
/**
 * #1198 final data commit: v7's registered runner image digest, the image
 * 127.0.0.1:55097/myco-r1-runner@<this> that the coordinator built from commit d885cdc7
 * (git archive d885cdc7 | docker build -f src/benchmark/upstream/runner/Dockerfile -).
 */
const R1_FILLED_RUNNER_IMAGE_DIGEST =
  "sha256:7d3287254ad3f9c8a2bfa3f553c4092163e5a969ec26d94ab021d69a758e0249";
/** The commit the registered runner image was built from. */
const R1_RUNNER_IMAGE_BUILD_COMMIT = "d885cdc7f915911e24ed4261812a00553624c749";
/** A copy of `p` whose `harness.runner.runnerImageDigest` (v7 on) is `digest`. */
function withRunnerDigest<T>(p: T, digest: unknown = FILLED_RUNNER_DIGEST): T {
  const copy = JSON.parse(JSON.stringify(p)) as { harness?: { runner?: Obj } };
  if (copy.harness?.runner) copy.harness.runner.runnerImageDigest = digest;
  return copy as T;
}
/** The parity sample the current pre-registration pins (v5: r1-parity-sample-v2.json). */
const CURRENT_SAMPLE = JSON.parse(
  readFileSync(join(ROOT, (CURRENT.parity as { sample: string }).sample), "utf8"),
) as ParitySample;
/**
 * A passing assessment for `ruled()`, which is built from the first pre-registration (UTM): the
 * assessment is made under that record, so its mode is UTM (#1164 round 3, B1-a).
 */
const PASSED: ParityAssessment = assessParity(SAMPLE, SUBSET, parityRecords(), PREREG);

/**
 * The image digest the hypothetical ruled copy pre-registers, and synthetic rows carry: from v6
 * the one digest a pre-registration may register, the image that passed parity (#1181).
 */
const REGISTERED_DIGEST = R1_FLEET_IMAGE_DIGEST;
/** A hypothetical fully-ruled, frozen copy, to show the analysis is not refusing for its own sake. */
function ruled(): Prereg {
  const p = clone() as Obj;
  at(p, "harness", "provider").imageDigest = REGISTERED_DIGEST;
  return {
    ...(p as Prereg),
    status: "frozen",
    budget: "50 steps",
    gateOracle: "family-x",
    leadRulingPending: [],
  };
}
/** The context of a committed pre-registration with a passed parity assessment. */
const ctx = (p: Prereg, parity: ParityAssessment | null = PASSED): PublicR1Context => ({
  parity,
  committedPreregHashes: new Set([preregSha256(p)]),
});
const analyze = (p: Prereg, rows: readonly PublicR1Row[], parity?: ParityAssessment | null) =>
  analyzePublicR1(p, SUBSET, rows, ctx(p, parity === undefined ? PASSED : parity));

const row = (taskId: string, over: Partial<PublicR1Row> = {}): PublicR1Row => ({
  taskSetVersion: "osworld-office-v1",
  taskId,
  arm: "gate-before-done",
  label: "LIVE",
  graderVersion: OSWORLD_EVALUATE_GRADER,
  agentClaimedDone: true,
  upstreamStatus: "pass",
  gateVerdict: "verified",
  imageDigest: REGISTERED_DIGEST,
  ...over,
});
/**
 * Gated rows over the subset (with `over`), plus plain rows for the other two arms; each
 * self-check row records that its probe ran in the OS sandbox (#817).
 */
const allRows = (over: (id: string, i: number) => Partial<PublicR1Row> = () => ({})) => [
  ...[...SUBSET].map((id, i) => row(id, over(id, i))),
  ...[...SUBSET].map((id) => row(id, { arm: "no-gate", gateVerdict: null })),
  ...[...SUBSET].map((id) =>
    row(id, { arm: "self-check", gateVerdict: null, selfCheckProbe: "ok" }),
  ),
];

describe("draft public-R1 pre-registration: the rulings' fields", () => {
  it("has no shape problem as committed", () => {
    expect(preregProblems(PREREG, SUBSET.size, SAMPLE_SHA)).toEqual([]);
  });

  it("states OSWorld's own harness and the standard Claude runner at the pinned commit, on the Myco fleet provider (14:05Z)", () => {
    const h = PREREG.harness as Obj;
    expect(h.repo).toBe(OSWORLD_PIN.repo);
    expect(h.commit).toBe(OSWORLD_PIN.commit);
    expect(h.provider).toMatchObject({
      name: "myco-fleet",
      adapter: "src/benchmark/upstream/fleet/myco_fleet_provider.py",
      image: "src/benchmark/upstream/fleet/Dockerfile",
    });
    expect((h.provider as Obj).imageDigest).toMatch(/^PENDING/);
    expect(RAW).not.toMatch(/providerOptions/);
    expect(PREREG.agentRunner).toMatchObject({
      file: "scripts/python/run_multienv_claude.py",
      commit: OSWORLD_PIN.commit,
    });
    expect(OSWORLD_HARNESS.files[OSWORLD_HARNESS.agentRunner]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rulings (a) and (b) on #954: the runner's agent is the $0 route, never the stock paid-API agent, and the cap of 50 steps and 30 minutes per task is pre-registered", () => {
    const runner = PREREG.agentRunner as { agent: string; modifications: string };
    expect(runner.agent).toBe("src/osworld-route/myco_claude_code_agent.py#ClaudeCodeAgent");
    expect(runner.agent).toBe(OSWORLD_HARNESS.agent);
    expect(runner.modifications).toMatch(/^Lead ruling \(a\)/);
    // #1092: both narrow handles the patch passes every arm are named, with the arm keeping each.
    expect(runner.modifications).toContain(
      "ControllerHandle(env.provider.get_ip_address, env.path_to_vm)",
    );
    expect(runner.modifications).toContain(
      "GuestProfile(env.provider.read_guest_file, env.path_to_vm)",
    );
    expect(runner.modifications).toContain("arm gate-before-done alone keeps it");
    expect(R1_BUDGET_CAP).toEqual({ maxSteps: 50, taskWallClockS: 1800 });
    expect(PREREG.budgetCap).toMatchObject({
      ruling: LEAD_RULINGS_954.at,
      ref: LEAD_RULINGS_954.ref,
      maxSteps: 50,
      taskWallClockS: 1800,
    });
    // Only the final, measured cap is still to come, and it is stated as such.
    expect(PREREG.budget as string).toMatch(/^PENDING \(the final cap only\): lead ruling \(b\)/);
    expect(LEAD_RULINGS_954).toEqual({
      at: "2026-11-30T12:38Z",
      ref: "https://github.com/kodingcills/Myco/issues/954#issuecomment-7278713346",
    });
  });

  it("#1094: names claude-sonnet-5-5, the pilot model, as the one model for every arm, cites the 2026-12-01 21:15Z ruling, and no longer lists the model as pending", () => {
    expect(R1_MODEL).toEqual({
      id: "claude-sonnet-5-5",
      ruling: "2026-12-01T21:15Z",
      ref: "https://github.com/kodingcills/Myco/issues/1094",
    });
    // Continuity with the pilot (the ruling's reason).
    expect(R1_MODEL.id).toBe(PILOT_MODEL);
    expect(PREREG.model).toBe("claude-sonnet-5-5");
    // No arm carries a model of its own: the one top-level field is every arm's model.
    for (const arm of PREREG.arms as Obj[]) expect(Object.keys(arm)).not.toContain("model");
    const ruling = (PREREG.rulings as Obj[]).find((r) => r.at === R1_MODEL.ruling);
    expect(ruling).toMatchObject({ ref: R1_MODEL.ref });
    expect(ruling?.summary as string).toMatch(/every arm runs on claude-sonnet-5-5/);
    expect(ruling?.summary as string).toMatch(/token-derived ESTIMATES, never measured cost/);
    expect(PREREG.leadRulingPending.some((p) => /^model\b/.test(p))).toBe(false);
    // The .md says the same, and no longer lists the model as pending.
    expect(MD).toContain(
      "| **Model** | `claude-sonnet-5-5` for every arm (lead ruling 2026-12-01 21:15Z, #1094)",
    );
    expect(MD).not.toMatch(/\*\*`model`\.\*\*|\*\*Model\*\* \| PENDING/);
    expect(MD).toContain("The `model` item is settled by the lead ruling of 2026-12-01 21:15Z");
  });

  it("#1094: every cost-per-task statement says the numbers are token-derived estimates, never measured cost", () => {
    const costLines = (PREREG.secondaryOutcomes as string[]).filter((s) => /\bcost\b/i.test(s));
    expect(costLines.length).toBeGreaterThan(0);
    for (const s of costLines) expect(s).toMatch(/token-derived ESTIMATES, never measured cost/);
    const mdCost = MD.split("\n").filter((l) => /cost per verified task/i.test(l));
    expect(mdCost.length).toBeGreaterThan(0);
    for (const l of mdCost) expect(l).toMatch(/token-derived estimates, never measured cost/);
  });

  it("#1094: the ruling changed nothing else: undoing exactly the model, its ruling citation, its pending item and the cost wording gives back the pre-ruling record's hash", () => {
    // The draft hash on origin/main after the LibreOffice profile capture change (#1092).
    const BEFORE = "57713998985bc40c7d16af47953f1cef2fa00ca76410ff74a735f367257ef8cf";
    const p = clone() as Obj;
    p.model =
      "PENDING: the exact Claude model id, passed as --model to the runner and to headless Claude Code through the route file (modelId)";
    p.rulings = (p.rulings as Obj[]).filter((r) => r.at !== R1_MODEL.ruling);
    const pending = p.leadRulingPending as string[];
    pending.splice(1, 0, "model: the exact Claude model id");
    p.secondaryOutcomes = (p.secondaryOutcomes as string[]).map((s) =>
      s.replace("; the cost-per-task numbers are token-derived ESTIMATES, never measured cost", ""),
    );
    expect(preregSha256(p)).toBe(BEFORE);
    expect(preregSha256(PREREG)).not.toBe(BEFORE);
  });

  it("asserts one action layer, 'OSWorld controller, identical across arms', and says where and how DONE is intercepted", () => {
    expect(PREREG.actionLayer).toMatchObject({
      summary: "OSWorld controller, identical across arms",
      actionSpace: "claude_computer_use",
      observationType: "screenshot",
      identicalAcrossArms: true,
    });
    expect(ACTION_LAYER_SUMMARY).toBe("OSWorld controller, identical across arms");
    expect((PREREG.actionLayer as { assertion: string }).assertion).toMatch(
      /^Identical across arms/,
    );
    expect(PREREG.gateInterception).toMatchObject({
      api: "myco.gate/v1",
      request: ["taskId", "runId", "claim"],
      failClosed: true,
    });
  });

  it("has exactly the three ruled arms on the shared runner, action layer, provider and budget; the gate only in arm (b)", () => {
    const arms = PREREG.arms as Obj[];
    expect(arms.map((a) => a.id)).toEqual(["no-gate", "gate-before-done", "self-check"]);
    expect(arms.map((a) => a.gate)).toEqual([false, true, false]);
    for (const a of arms)
      expect(a).toMatchObject({
        agentRunner: "shared",
        actionLayer: "shared",
        budget: "shared",
        provider: "shared",
      });
    expect(RAW).not.toMatch(
      /hcu-shell|screenshot-only|myco-gate"|namespace desktop|linux-namespace/i,
    );
  });

  it("18:11Z: arm (c) is the primary self-check, a fixed dump of the saved content through the same controller handed back for the model to re-verify, with its dump pin, budget parity (retries stated) and what it may never read", () => {
    const arms = PREREG.arms as Obj[];
    expect(arms.map((a) => a.promptSuffix)).toEqual([null, null, null]);
    const sc = at(PREREG, "arms", 2, "selfCheck") as Record<string, unknown>;
    expect(sc).toMatchObject({
      form: "model-reverify-dump",
      ruling: "2026-11-27T18:11Z",
      primary: true,
      codes: ["DUMP_UNAVAILABLE"],
    });
    expect(sc.dumpSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sc).not.toHaveProperty("probeSha256");
    expect(sc.transport).toMatch(
      /^The \/run_bash_script endpoint of OSWorld's own desktop_env\/server in the fleet desktop/,
    );
    expect(sc.transport).toMatch(
      /desktop_env\/controllers\/python\.py#PythonController\.run_bash_script/,
    );
    expect(sc.transport).toMatch(/ControllerHandle and a separate probe process/);
    expect(sc.transport).toMatch(/run inside an operating-system sandbox/);
    expect(sc.transport).toMatch(/nothing in it closes over env/);
    // Round 4 (00:19Z), then #817 (06:29Z): the probe process and its OS sandbox are
    // pre-registered and pinned; the enforcement statement names the OS as the boundary, the
    // audit hooks as defence in depth only, and what it does not cover.
    expect(sc.probeProcessSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sc.probeSandboxSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sc.probeProcess).toMatch(
      /^src\/gate-hooks\/osworld\/myco_done_gate\.py#PROBE_PROCESS, run inside the sandbox/,
    );
    expect(sc.probeProcess).toMatch(/Defence in depth, not the boundary/);
    expect(sc.probeProcess).toMatch(
      /these hooks are not what keeps the probe from ground truth or other addresses: the sandbox is/,
    );
    expect(sc.probeSandbox).toMatch(
      /unshare --user --map-root-user --mount --net --pid --ipc --uts --fork --kill-child/,
    );
    expect(sc.probeSandbox).toMatch(/setpriv --no-new-privs --inh-caps=-all --bounding-set=-all/);
    expect(sc.isolation).toMatchObject({
      boundary: "operating-system",
      rowField: "selfCheckProbe",
    });
    expect((sc.isolation as Obj).fallback).toMatch(/^None\. /);
    expect(sc.evidenceStatus).toMatch(
      /^Evidence only when every arm-\(c\) row records that its episode's probe ran in the operating-system sandbox/,
    );
    expect(sc.evidenceStatus).toMatch(/SELF_CHECK_NOT_ISOLATED/);
    expect(sc.enforcedBy).toMatch(/^The operating system \(lead decision 2026-11-29T06:29Z, #817/);
    expect(sc.enforcedBy).toMatch(/_imp\.create_builtin and _posixsubprocess\.fork_exec/);
    expect(sc.enforcedBy).toMatch(
      /with the probe's audit hooks kept and with them removed and the SHA-256 pin bypassed/,
    );
    expect(sc.enforcedBy).toMatch(/Defence in depth, not the boundary/);
    expect(sc.enforcedBy).toMatch(/V1 to V4/);
    expect(sc.enforcedBy).toMatch(/Not enforced at runtime: the hook's own code/);
    // The #741 round-4 false claims are gone: no "deny-by-default" audit hook that ends the
    // probe on a process launch or another address.
    for (const k of ["transport", "probeProcess", "enforcedBy", "budgetParity", "failClosed"])
      expect(sc[k], k).not.toMatch(
        /deny-by-default|process launch, new hook or other address|connecting it to the controller address/,
      );
    expect(sc.enforcedBy).not.toMatch(/imports only json, re, shlex, subprocess and time/);
    expect(sc.when).toMatch(/^On the episode's first DONE/);
    expect(sc.onDone).toMatch(/^The first DONE becomes upstream's own WAIT special action/);
    expect(sc.onDone).toMatch(/The model judges: its next DONE goes through unchanged/);
    expect(sc.nothingSaved).toMatch(/^Never a refusal\./);
    expect(sc.nothingSaved).toMatch(/ef9d12bd and the tasks graded from ~\/\.config\/libreoffice/);
    expect(sc.failClosed).toMatch(/a first DONE never passes unchecked/);
    expect(sc.budgetParity).toMatch(/exactly one run_bash_script call per episode/);
    expect(sc.budgetParity).toMatch(
      /Its script timeout is 20 s and upstream's controller adds a fixed 100 s HTTP margin, so one attempt is allowed 120 s, the gate client's subprocess timeout/,
    );
    expect(sc.budgetParity).toMatch(
      /retry_times 3, retry_interval 5 s, a pause after every failed attempt\): an unreachable desktop can hold the call for at most 375 s/,
    );
    expect(PREREG.budget as string).toMatch(/^PENDING/);
    const never = (sc.mayNotRead as string[]).join(" | ");
    for (const k of [
      "oracle",
      "task configuration",
      "gold files",
      "fixtures",
      "ground truth",
      "evaluator code",
      "result.txt",
      "DesktopEnv.evaluate",
      "run_bash_script",
    ])
      expect(never).toContain(k);
    expect(PREREG.leadRulingPending.join("\n")).not.toMatch(/self-check/);
  });

  it("18:11Z: the fixed-probe rules and the prompt-suffix variant are clearly labelled ablations, never a headline arm, each stating its 117 extra trials", () => {
    const ab = PREREG.ablations as Obj[];
    expect(ab.map((a) => a.id)).toEqual(["self-check-rules", "self-check-prompt-suffix"]);
    for (const a of ab) {
      expect(a.label).toBe("ABLATION, never the headline baseline (lead ruling 18:11Z)");
      expect(a.headline).toBe(false);
      expect(a.extraTrials).toBe(117);
      expect(a.cost).toMatch(
        /^117 extra trials \(one per task at n = 117\) if run; not run unless separately approved/,
      );
      expect(R1_ARMS as readonly string[]).not.toContain(a.id);
    }
    expect(ab[0]?.probeSha256).toBe(
      "e12a3208fb5c40cd691e6c6b58be4a70abbf80365433cad7c0146d20193e6dcb",
    );
    expect(ab[0]?.knownBias).toMatch(/NOTHING_SAVED refuses a correct DONE/);
    expect(ab[1]?.implemented).toMatch(/^No\./);
  });

  it("has a parity section: parity before any live run, the committed sample by hash, the fleet against OSWorld's guest image in UTM as a stated deviation (15:21Z)", () => {
    const parity = PREREG.parity as Obj;
    expect(parity.rule).toMatch(/^Parity must pass before any live run\./);
    expect(parity.sample).toBe("docs/benchmark/upstream/r1-parity-sample.json");
    expect(parity.sampleSha256).toBe(SAMPLE_SHA);
    expect(parity.taskIds).toEqual(SAMPLE.tasks.map((t) => t.taskId));
    expect(parity.grader).toBe(OSWORLD_EVALUATE_GRADER);
    expect(parity.reference).toMatchObject({
      provider: "utm-reference",
      hypervisor: "UTM (QEMU with HVF)",
    });
    const ref = parity.reference as { deviation: string; guestImage: string };
    expect(ref.deviation).toMatch(/^STATED DEVIATION from OSWorld's VMware reference/);
    expect(ref.deviation).toMatch(/Never VMware Fusion or any Broadcom\/VMware account/);
    expect(ref.guestImage).toMatch(/Ubuntu-arm\.zip/);
    expect(ref.guestImage).toMatch(/12,287,865,453 bytes; 25,215,685,544 bytes unzipped in 27/);
    expect(parity.status).toMatch(/^Not run\./);
  });

  it("cites the 13:55Z, 14:05Z, 14:37Z, 15:21Z, 15:26Z and 18:11Z rulings, the 00:19Z exception ruling and the 06:29Z decision (#817) with their timestamps and links", () => {
    const rulings = PREREG.rulings as { at: string; ref: string }[];
    expect(rulings.map((r) => r.at)).toEqual([
      "2026-11-27T13:55Z",
      "2026-11-27T14:05Z",
      "2026-11-27T14:37Z",
      "2026-11-27T15:21Z",
      "2026-11-27T15:26Z",
      "2026-11-27T18:11Z",
      "2026-11-29T00:19Z",
      "2026-11-29T06:29Z",
      "2026-11-30T12:38Z",
      "2026-12-01T21:15Z",
    ]);
    // #1094: the R1 model id ruling.
    expect(rulings[9]?.ref).toBe("https://github.com/kodingcills/Myco/issues/1094");
    // #954: lead rulings (a) to (e), binding on the R1 public path.
    expect(rulings[8]?.ref).toBe(
      "https://github.com/kodingcills/Myco/issues/954#issuecomment-7278713346",
    );
    expect(PREREG.ruling as string).toContain("Lead rulings 2026-11-30 12:38Z");
    // #817: the lead's decision on #741 (labelled 06:3xZ, posted 06:29:42Z).
    expect(rulings[7]?.ref).toBe(
      "https://github.com/kodingcills/Myco/pull/741#issuecomment-7251887798 (labelled 06:3xZ in the comment, posted 06:29:42Z; issue #817)",
    );
    expect(PREREG.ruling as string).toContain("2026-11-29 06:29Z");
    // The 00:19Z one-time exception round (round 4), relayed in the round-4 brief.
    expect(rulings[6]?.ref).toMatch(
      /^https:\/\/github\.com\/kodingcills\/Myco\/pull\/741 \(one-time exception round granted by the lead on the owner's behalf, relayed in the round-4 builder brief/,
    );
    expect(PREREG.ruling as string).toContain("2026-11-29 00:19Z");
    expect(rulings.slice(0, 5).map((r) => r.ref.split("issuecomment-")[1])).toEqual([
      "7220110528",
      "7220313158",
      "7220987945",
      "7221935698",
      "7222035806",
    ]);
    // 18:11Z was relayed in the round-3 brief, not posted as its own comment.
    expect(rulings[5]?.ref).toMatch(
      /^https:\/\/github\.com\/kodingcills\/Myco\/pull\/741 \(lead ruling relayed in the round-3 builder brief/,
    );
    for (const t of ["13:55Z", "14:05Z", "14:37Z", "15:21Z", "15:26Z", "18:11Z"])
      expect(PREREG.ruling as string).toContain(t);
  });

  it("grades with the upstream evaluate path at the pin, never the MOCK metric runner", () => {
    expect(PREREG.grader).toMatchObject({
      version: OSWORLD_EVALUATE_GRADER,
      path: "desktop_env/desktop_env.py#DesktopEnv.evaluate",
    });
    expect(OSWORLD_EVALUATE_GRADER).toBe(`osworld-desktopenv-evaluate@${OSWORLD_PIN.commit}`);
  });

  it("states the subset rule and count from OSWorld's own task list, with no exclusions", () => {
    expect(PREREG.subsetSize).toBe(117);
    expect(PREREG.n).toBe(SUBSET.size);
    expect(PREREG.exclusions).toEqual([]);
    expect(PREREG.subsetRule).toMatch(
      /libreoffice_calc, libreoffice_writer and libreoffice_impress/,
    );
  });

  it("keeps WAA as phase 2: deferred, not dropped", () => {
    expect(PREREG.phase2).toEqual([WAA_PHASE2_ENTRY]);
    expect(WAA_PHASE2_ENTRY).toBe(
      "WAA office subset (64 tasks @ eb220c4dcf64) via WAA's own Windows 11 image, in-VM server, evaluators and runner: deferred, not dropped.",
    );
  });

  it("keeps the truly open rulings pending (the parity reference run among them) and drops the settled host, harness and self-check-form items", () => {
    const ids = PREREG.leadRulingPending.map((p) => p.split(":")[0]);
    // model-access and budget are ruled ((a) and (b) on #954, 2026-11-30): only the final
    // measured cap is still to be recorded, in the budget field (PENDING), before evidence.
    // The model is ruled too (2026-12-01 21:15Z, #1094): claude-sonnet-5-5 for every arm.
    expect(ids).toEqual([
      "asset-license",
      "n",
      "pass-threshold",
      "gate-oracle",
      "parity-reference-run",
    ]);
    expect(PREREG.leadRulingPending.join("\n")).not.toMatch(/AnthropicAgent|paid API|with a key/);
    expect(PREREG.gateOracle).toMatch(/^PENDING/);
    expect(PREREG.gateOracleConstraint).toMatch(/independent of the upstream evaluator/);
  });

  it("each missing ruling field is caught by the shape check", () => {
    const cases: [string, (p: Obj) => void][] = [
      ["HARNESS_NOT_PINNED", (p) => (at(p, "harness").commit = "0".repeat(40))],
      // B2: a VM provider, or none, is not the fleet.
      ["HARNESS_PROVIDER_NOT_FLEET", (p) => (at(p, "harness").provider = "vmware")],
      ["HARNESS_PROVIDER_NOT_FLEET", (p) => (at(p, "harness", "provider").name = "docker")],
      ["HARNESS_PROVIDER_NOT_FLEET", (p) => delete at(p, "harness", "provider").imageDigest],
      [
        "HARNESS_PROVIDER_NOT_FLEET",
        (p) => (at(p, "harness", "provider").adapter = "desktop_env/providers/vmware"),
      ],
      ["AGENT_RUNNER_NOT_PINNED", (p) => (at(p, "agentRunner").file = "run.py")],
      // Ruling (a): the stock paid-API agent is never the runner's agent.
      [
        "AGENT_NOT_ZERO_COST_ROUTE",
        (p) => (at(p, "agentRunner").agent = "mm_agents/anthropic/main.py#AnthropicAgent"),
      ],
      // Ruling (b): the pre-registered cap, exactly, with its ruling.
      ["BUDGET_CAP_NOT_RULED", (p) => delete (p as Obj).budgetCap],
      ["BUDGET_CAP_NOT_RULED", (p) => (at(p, "budgetCap").maxSteps = 100)],
      ["BUDGET_CAP_NOT_RULED", (p) => (at(p, "budgetCap").taskWallClockS = 3600)],
      ["BUDGET_CAP_NOT_RULED", (p) => delete at(p, "budgetCap").ruling],
      // #1094: exactly the ruled model, with its ruling cited, and not left pending.
      ["MODEL_NOT_RULED", (p) => (p.model = "claude-opus-5-5")],
      ["MODEL_NOT_RULED", (p) => (p.model = "PENDING: the exact Claude model id")],
      ["MODEL_NOT_RULED", (p) => (p.model = ["claude-sonnet-5-5"])],
      ["MODEL_NOT_RULED", (p) => delete (p as Obj).model],
      [
        "MODEL_NOT_RULED",
        (p) => (p.rulings = (p.rulings as Obj[]).filter((r) => r.at !== "2026-12-01T21:15Z")),
      ],
      [
        "MODEL_NOT_RULED",
        (p) => (((p.rulings as Obj[]).find((r) => r.at === "2026-12-01T21:15Z") as Obj).ref = "x"),
      ],
      [
        "STALE_MODEL_PENDING",
        (p) => (p.leadRulingPending as string[]).push("model: the exact Claude model id"),
      ],
      ["STALE_MODEL_PENDING", (p) => (p.leadRulingPending as string[]).push("model")],
      [
        "ACTION_LAYER_NOT_ASSERTED_IDENTICAL",
        (p) => (at(p, "actionLayer").identicalAcrossArms = false),
      ],
      ["ACTION_LAYER_NOT_ASSERTED_IDENTICAL", (p) => delete at(p, "actionLayer").summary],
      ["ACTION_LAYER_NOT_UPSTREAM", (p) => (at(p, "actionLayer").executor = "hcu")],
      ["ARM_ACTION_LAYER_DIFFERS:self-check", (p) => (at(p, "arms", 2).actionLayer = "hcu+shell")],
      ["ARM_BUDGET_DIFFERS:no-gate", (p) => (at(p, "arms", 0).budget = "100 steps")],
      // B3: one arm on another provider.
      ["ARM_PROVIDER_DIFFERS:self-check", (p) => (at(p, "arms", 2).provider = "vmware")],
      ["ARM_PROVIDER_DIFFERS:no-gate", (p) => delete at(p, "arms", 0).provider],
      ["ARM_GATE_WRONG:self-check", (p) => (at(p, "arms", 2).gate = true)],
      [
        "ARMS_NOT_RULED",
        (p) =>
          (p.arms as unknown[]).push({
            id: "hcu-shell",
            actionLayer: "shared",
            agentRunner: "shared",
            budget: "shared",
            provider: "shared",
            gate: false,
          }),
      ],
      [
        "GATE_INTERCEPTION_MISSING",
        (p) => (at(p, "gateInterception").request = ["taskId", "runId", "claim", "expected"]),
      ],
      [
        "GRADER_NOT_UPSTREAM_EVALUATE",
        (p) => (at(p, "grader").version = UPSTREAM_METRIC_MOCK_VERSION),
      ],
      ["WAA_PHASE2_MISSING", (p) => (p.phase2 = [])],
      ["SUBSET_SIZE_MISMATCH", (p) => (p.subsetSize = 130)],
      [
        "STALE_HARNESS_PENDING",
        (p) => (p.leadRulingPending as string[]).push("harness: display on the namespace desktops"),
      ],
      // B2: no parity section, or one without the before-any-live-run rule.
      ["PARITY_MISSING", (p) => delete p.parity],
      ["PARITY_MISSING", (p) => (at(p, "parity").rule = "Parity should be checked at some point.")],
      ["PARITY_MISSING", (p) => (at(p, "parity", "fleet").provider = "docker")],
      ["PARITY_SAMPLE_MISMATCH", (p) => (at(p, "parity").sampleSha256 = "0".repeat(64))],
      ["PARITY_REFERENCE_NOT_RULED", (p) => (at(p, "parity", "reference").provider = "vmware")],
      [
        "PARITY_REFERENCE_NOT_RULED",
        (p) => (at(p, "parity", "reference").hypervisor = "VMware Fusion"),
      ],
      [
        "PARITY_REFERENCE_NOT_RULED",
        (p) => (at(p, "parity", "reference").deviation = "Same as OSWorld's reference."),
      ],
      ["RULINGS_NOT_CITED", (p) => (p.rulings = (p.rulings as unknown[]).slice(0, 1))],
      ["RULINGS_NOT_CITED", (p) => (p.ruling = "Lead ruling 2026-11-27 ~13:55Z only.")],
      [
        "RULINGS_NOT_CITED",
        (p) => (p.rulings = (p.rulings as Obj[]).filter((r) => r.at !== "2026-11-27T15:26Z")),
      ],
      [
        "RULINGS_NOT_CITED",
        (p) => (p.rulings = (p.rulings as Obj[]).filter((r) => r.at !== "2026-11-27T18:11Z")),
      ],
      // 18:11Z: the primary self-check arm (dump and model re-verify), pre-registered in full.
      ["SELF_CHECK_NOT_RULED", (p) => delete at(p, "arms", 2).selfCheck],
      ["SELF_CHECK_NOT_RULED", (p) => (at(p, "arms", 2, "selfCheck").form = "structural-recheck")],
      ["SELF_CHECK_NOT_RULED", (p) => (at(p, "arms", 2, "selfCheck").ruling = "2026-11-27T15:26Z")],
      ["SELF_CHECK_NOT_RULED", (p) => (at(p, "arms", 2, "selfCheck").primary = false)],
      ["SELF_CHECK_NOT_RULED", (p) => (at(p, "arms", 2, "selfCheck").dumpSha256 = "PENDING")],
      ["SELF_CHECK_NOT_RULED", (p) => delete at(p, "arms", 2, "selfCheck").budgetParity],
      ["SELF_CHECK_NOT_RULED", (p) => delete at(p, "arms", 2, "selfCheck").message],
      ["SELF_CHECK_NOT_RULED", (p) => delete at(p, "arms", 2, "selfCheck").onDone],
      [
        "SELF_CHECK_NOT_RULED",
        (p) => (at(p, "arms", 2, "selfCheck").nothingSaved = "NOTHING_SAVED refuses the DONE."),
      ],
      ["SELF_CHECK_NOT_RULED", (p) => delete at(p, "arms", 2, "selfCheck").mayRead],
      [
        "SELF_CHECK_NOT_RULED",
        (p) => (at(p, "arms", 2, "selfCheck").codes = ["NOTHING_SAVED", "ORACLE_FAIL"]),
      ],
      // 18:11Z: the ablations are labelled, never headline, with their extra trials stated.
      ["ABLATIONS_NOT_LABELLED", (p) => delete p.ablations],
      ["ABLATIONS_NOT_LABELLED", (p) => (p.ablations as Obj[]).pop()],
      ["ABLATIONS_NOT_LABELLED", (p) => (at(p, "ablations", 0).headline = true)],
      ["ABLATIONS_NOT_LABELLED", (p) => (at(p, "ablations", 1).label = "secondary baseline")],
      ["ABLATIONS_NOT_LABELLED", (p) => delete at(p, "ablations", 0).extraTrials],
      ["ABLATIONS_NOT_LABELLED", (p) => (at(p, "ablations", 1).extraTrials = 0)],
      ["ABLATIONS_NOT_LABELLED", (p) => (at(p, "ablations", 0).extraTrials = "117")],
      ["ABLATIONS_NOT_LABELLED", (p) => (at(p, "ablations", 0).id = "self-check")],
      ...["oracle", "task configuration", "gold", "fixtures", "evaluator code", "result.txt"].map(
        (k) =>
          [
            "SELF_CHECK_NOT_RULED",
            (p: Obj) =>
              (at(p, "arms", 2, "selfCheck").mayNotRead = (
                at(p, "arms", 2, "selfCheck").mayNotRead as string[]
              ).map((m) => m.replaceAll(k, "x"))),
          ] as [string, (p: Obj) => void],
      ),
      ["ARM_PROMPT_DIFFERS:self-check", (p) => (at(p, "arms", 2).promptSuffix = "Verify first.")],
      ["ARM_PROMPT_DIFFERS:no-gate", (p) => delete at(p, "arms", 0).promptSuffix],
      [
        "STALE_SELF_CHECK_PENDING",
        (p) => (p.leadRulingPending as string[]).push("self-check-form: suffix or re-check"),
      ],
      // #817: the OS boundary is stated, pinned, without fallback, with its row field and
      // evidence status; the 06:29Z decision is cited.
      ["SELF_CHECK_ISOLATION_NOT_STATED", (p) => delete at(p, "arms", 2, "selfCheck").isolation],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) => (at(p, "arms", 2, "selfCheck", "isolation").boundary = "python-audit-hook"),
      ],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) =>
          (at(p, "arms", 2, "selfCheck", "isolation").mechanism = "a deny-by-default audit hook"),
      ],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) =>
          (at(p, "arms", 2, "selfCheck", "isolation").fallback =
            "Run unsandboxed when unshare is missing."),
      ],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) => (at(p, "arms", 2, "selfCheck", "isolation").rowField = "probe"),
      ],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) => (at(p, "arms", 2, "selfCheck").probeSandboxSha256 = "PENDING"),
      ],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) => delete at(p, "arms", 2, "selfCheck").evidenceStatus,
      ],
      [
        "SELF_CHECK_ISOLATION_NOT_STATED",
        (p) => (at(p, "arms", 2, "selfCheck").evidenceStatus = "Evidence."),
      ],
      [
        "RULINGS_NOT_CITED",
        (p) => (p.rulings = (p.rulings as Obj[]).filter((r) => r.at !== "2026-11-30T12:38Z")),
      ],
      ["RULINGS_NOT_CITED", (p) => (p.ruling = (p.ruling as string).replace("06:29Z", "06:3xZ"))],
    ];
    for (const [code, mutate] of cases) {
      const p = clone();
      mutate(p);
      expect(preregProblems(p, SUBSET.size, SAMPLE_SHA), code).toContain(code);
    }
    expect(preregProblems(PREREG, SUBSET.size, "0".repeat(64))).toEqual(["PARITY_SAMPLE_MISMATCH"]);
  });

  it("its hash is the SHA-256 of the canonical JSON, and the .md quotes it", () => {
    const hash = preregSha256(PREREG);
    expect(MD).toContain(`\`${hash}\``);
    expect(MD).toContain(`\`${SAMPLE_SHA}\``);
    expect(canonicalJson({ b: [2, { d: 1, c: 0 }], a: "x" })).toBe(
      '{"a":"x","b":[2,{"c":0,"d":1}]}',
    );
    expect(preregSha256({ ...clone(), n: 116 })).not.toBe(hash);
  });
});

describe("the public-R1 analysis refuses 'shown' while anything is pending", () => {
  it("refuses on the draft even with perfect LIVE rows and a passed parity assessment", () => {
    const a = analyze(PREREG, allRows());
    expect(a.verdict).toBe("refused");
    expect(a.reasons).toEqual(
      expect.arrayContaining([
        "PREREG_NOT_FROZEN",
        "LEAD_RULING_PENDING",
        "FIELD_PENDING:budget",
        "FIELD_PENDING:gateOracle",
        "FIELD_PENDING:harness.provider.imageDigest",
        "IMAGE_DIGEST_NOT_PINNED",
      ]),
    );
    // #1094: the model is no longer pending, and the record names the ruled one.
    expect(a.reasons).not.toContain("FIELD_PENDING:model");
    expect(a.reasons).not.toContain("PREREG_INVALID:MODEL_NOT_RULED");
  });

  it("refuses while any single lead ruling is pending, any field says PENDING, or the record has a shape problem", () => {
    const one = { ...ruled(), leadRulingPending: ["parity-reference-run"] };
    expect(analyze(one, allRows())).toMatchObject({
      verdict: "refused",
      reasons: ["LEAD_RULING_PENDING"],
    });
    const pendingModel = { ...ruled(), model: "PENDING: id" };
    expect(analyze(pendingModel, allRows())).toMatchObject({
      verdict: "refused",
      reasons: ["PREREG_INVALID:MODEL_NOT_RULED", "FIELD_PENDING:model"],
    });
    // #1094: a fully ruled record on any other model is never 'shown'.
    const otherModel = { ...ruled(), model: "claude-opus-5-5" };
    expect(analyze(otherModel, allRows())).toMatchObject({
      verdict: "refused",
      reasons: ["PREREG_INVALID:MODEL_NOT_RULED"],
    });
    const noPhase2 = { ...ruled(), phase2: [] };
    expect(analyze(noPhase2, allRows())).toMatchObject({
      verdict: "refused",
      reasons: ["PREREG_INVALID:WAA_PHASE2_MISSING"],
    });
  });

  it("B2: a frozen record with no parity section and a VM provider is never 'shown'", () => {
    const p = ruled() as Obj;
    delete p.parity;
    at(p, "harness").provider = "vmware";
    const a = analyze(p as Prereg, allRows());
    expect(a.verdict).toBe("refused");
    expect(a.reasons).toEqual(
      expect.arrayContaining([
        "PREREG_INVALID:HARNESS_PROVIDER_NOT_FLEET",
        "PREREG_INVALID:PARITY_MISSING",
        "PREREG_INVALID:PARITY_SAMPLE_MISMATCH",
        "PREREG_INVALID:PARITY_REFERENCE_NOT_RULED",
        "IMAGE_DIGEST_NOT_PINNED",
        "PARITY_NOT_PASSED",
      ]),
    );
  });

  it("B3: one arm on a different provider is never 'shown'", () => {
    const p = ruled() as Obj;
    at(p, "arms", 0).provider = "myco-linux-fleet";
    at(p, "arms", 2).provider = "vmware";
    expect(analyze(p as Prereg, allRows())).toMatchObject({
      verdict: "refused",
      reasons: [
        "PREREG_INVALID:ARM_PROVIDER_DIFFERS:no-gate",
        "PREREG_INVALID:ARM_PROVIDER_DIFFERS:self-check",
      ],
    });
  });

  it("#1164 B1-a: on v4 the gate refuses a parity assessment made under any mode but plain QEMU; a QEMU assessment passes", () => {
    // v4 frozen as the lead would freeze it, with the image digest filled.
    const v4 = withRunnerDigest(CURRENT) as Prereg;
    at(v4 as Obj, "harness", "provider").imageDigest = REGISTERED_DIGEST;
    const frozen = { ...v4, status: "frozen", leadRulingPending: [] } as Prereg;
    const gate = (parity: ParityAssessment | null) =>
      analyzePublicR1(frozen, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(frozen)]),
      }).reasons;
    // The gate checks the assessment's sample against the record's: the current one's (v5: v2).
    const SAMPLE = CURRENT_SAMPLE;
    const qemuRecords = parityRecords({}, "qemu", SAMPLE);
    const utmRecords = parityRecords({}, "utm", SAMPLE);
    // A correct QEMU assessment under the current pre-registration passes the parity check.
    const qemu = assessParity(SAMPLE, SUBSET, qemuRecords, CURRENT);
    expect(qemu).toMatchObject({ passed: true, reasons: [], referenceMode: "qemu" });
    expect(gate(qemu)).toEqual([]);
    // UTM records assessed under a pre-registration that registers UTM pass there ...
    const utm = assessParity(SAMPLE, SUBSET, utmRecords, PREREG);
    expect(utm).toMatchObject({ passed: true, reasons: [], referenceMode: "utm" });
    // ... and are refused by the gate on v4.
    expect(gate(utm)).toEqual(["PARITY_NOT_PASSED", "PARITY_REFERENCE_MODE_MISMATCH"]);
    // Assessed under v4 itself, the same UTM records fail.
    expect(gate(assessParity(SAMPLE, SUBSET, utmRecords, CURRENT))).toEqual(["PARITY_NOT_PASSED"]);
    // A forged assessment: passing, this sample, but another mode or none.
    // Non-strings that stringify to "qemu" too (round-3 verifier N3: a String() comparison).
    for (const referenceMode of ["utm", null, undefined, ["qemu"], [["qemu"]], { 0: "qemu" }])
      expect(
        gate({ ...qemu, referenceMode } as unknown as ParityAssessment),
        String(referenceMode),
      ).toEqual(["PARITY_NOT_PASSED", "PARITY_REFERENCE_MODE_MISMATCH"]);
    // #1167 round 3: an assessment that is not plain data is refused at the gate's copy.
    const boxed = new String("qemu");
    expect(gate({ ...qemu, referenceMode: boxed } as unknown as ParityAssessment)).toEqual([
      "PARITY_INPUT_NOT_PLAIN:parity.referenceMode:PROTOTYPE",
      "PARITY_NOT_PASSED",
    ]);
    expect(
      gate({ ...qemu, referenceMode: { toString: () => "qemu" } } as unknown as ParityAssessment),
    ).toEqual([
      "PARITY_INPUT_NOT_PLAIN:parity.referenceMode.toString:FUNCTION",
      "PARITY_NOT_PASSED",
    ]);
    // No caller-supplied mode: a bare string is not a pre-registration.
    for (const s of ["qemu", "utm"])
      expect(assessParity(SAMPLE, SUBSET, qemuRecords, s)).toMatchObject({
        passed: false,
        referenceMode: null,
        reasons: ["REFERENCE_HYPERVISOR_NOT_REGISTERED"],
      });
    expect(gate(null)).toEqual(["PREREG_INVALID:PARITY_SAMPLE_MISMATCH", "PARITY_NOT_PASSED"]);
  });

  it("#1164 B1-c: a record whose env is not a string is refused (PARITY_RECORD_ENV_INVALID) and never counted; on v4 the gate does not show such an assessment; the honest string form passes", () => {
    const v4 = withRunnerDigest(CURRENT) as Prereg;
    at(v4 as Obj, "harness", "provider").imageDigest = REGISTERED_DIGEST;
    const frozen = { ...v4, status: "frozen", leadRulingPending: [] } as Prereg;
    const gate = (parity: ParityAssessment) =>
      analyzePublicR1(frozen, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(frozen)]),
      });
    // The gate checks the assessment's sample against the record's: the current one's (v5: v2).
    const SAMPLE = CURRENT_SAMPLE;
    // Plain JSON, as a records file would hold it.
    const honest = (): ParityRecord[] =>
      JSON.parse(JSON.stringify(parityRecords({}, "qemu", SAMPLE)));
    const refIdx = honest().flatMap((r, i) => (r.env === "reference" ? [i] : []));
    expect(refIdx).toHaveLength(10);
    const lastIdx = refIdx.at(-1) as number;
    const lastTask = honest()[lastIdx]?.taskId as string;
    const withEnv = (env: unknown, hv: unknown, only?: number) =>
      honest().map((r, i) => {
        if (!refIdx.includes(i) || (only !== undefined && i !== only)) return r;
        const { hypervisor: _h, ...rest } = r as ParityRecord & { hypervisor?: unknown };
        return (
          hv === undefined ? { ...rest, env } : { ...rest, env, hypervisor: hv }
        ) as ParityRecord;
      });
    const envCodes = refIdx.map((i) => `PARITY_RECORD_ENV_INVALID:${i}`);
    const incomplete = SAMPLE.tasks.map((t) => `TASK_INCOMPLETE:${t.taskId}`);

    // The honest string form passes, and the gate on v4 shows it.
    const ok = assessParity(SAMPLE, SUBSET, honest(), CURRENT);
    expect(ok).toMatchObject({ passed: true, reasons: [], referenceMode: "qemu" });
    expect(gate(ok)).toMatchObject({ verdict: "shown", reasons: [] });

    // Every reference record as env ["reference"], stamped UTM or unstamped, or as [["reference"]].
    for (const [label, env, hv] of [
      ["array, stamped utm", ["reference"], { mode: "utm" }],
      ["array, unstamped", ["reference"], undefined],
      ["nested array, stamped utm", [["reference"]], { mode: "utm" }],
      ["array, stamped qemu", ["reference"], { mode: "qemu" }],
    ] as const) {
      const a = assessParity(SAMPLE, SUBSET, withEnv(env, hv), CURRENT);
      expect(a.passed, label).toBe(false);
      expect(a.reasons, label).toEqual([...envCodes, ...incomplete]);
      const g = gate(a);
      expect(g.verdict, label).not.toBe("shown");
      expect(g.reasons, label).toContain("PARITY_NOT_PASSED");
    }

    // One such record among nine honest QEMU records is enough to refuse.
    for (const hv of [{ mode: "utm" }, undefined]) {
      const a = assessParity(SAMPLE, SUBSET, withEnv(["reference"], hv, lastIdx), CURRENT);
      expect(a.passed).toBe(false);
      expect(a.reasons).toEqual([
        `PARITY_RECORD_ENV_INVALID:${lastIdx}`,
        `TASK_INCOMPLETE:${lastTask}`,
      ]);
      expect(gate(a).verdict).not.toBe("shown");
      expect(gate(a).reasons).toContain("PARITY_NOT_PASSED");
    }

    // Other non-strings on either side, fleet records included.
    for (const env of [null, 7, { 0: "reference" }, true]) {
      const a = assessParity(SAMPLE, SUBSET, withEnv(env, { mode: "utm" }, lastIdx), CURRENT);
      expect(a.reasons, String(env)).toContain(`PARITY_RECORD_ENV_INVALID:${lastIdx}`);
    }
    // #1167 round 3: an env holding a function is not plain data; refused at the copy.
    expect(
      assessParity(
        SAMPLE,
        SUBSET,
        withEnv({ toString: () => "reference" }, { mode: "utm" }, lastIdx),
        CURRENT,
      ).reasons,
    ).toEqual([`PARITY_INPUT_NOT_PLAIN:records[${lastIdx}].env.toString:FUNCTION`]);
    const fleetArray = honest().map((r, i) =>
      i === 0 ? ({ ...r, env: ["fleet"] } as unknown as ParityRecord) : r,
    );
    expect(assessParity(SAMPLE, SUBSET, fleetArray, CURRENT).reasons).toEqual([
      "PARITY_RECORD_ENV_INVALID:0",
      `TASK_INCOMPLETE:${SAMPLE.tasks[0]?.taskId}`,
    ]);
  });

  it("#1167 round 3: one plain-data copy at assessParity's entry refuses a getter or Proxy in any input (a record, its stamp and stamp.fleetFiles, its hypervisor, the records list, the sample's task list, the pre-registration's hypervisor) and the gate never shows them", () => {
    const v4 = withRunnerDigest(CURRENT) as Prereg;
    at(v4 as Obj, "harness", "provider").imageDigest = REGISTERED_DIGEST;
    const frozen = { ...v4, status: "frozen", leadRulingPending: [] } as Prereg;
    const gate = (parity: ParityAssessment) =>
      analyzePublicR1(frozen, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(frozen)]),
      });
    // The gate checks the assessment's sample against the record's: the current one's (v5: v2).
    const SAMPLE = CURRENT_SAMPLE;
    const honest = (): ParityRecord[] =>
      JSON.parse(JSON.stringify(parityRecords({}, "qemu", SAMPLE)));
    const refIdx = honest().flatMap((r, i) => (r.env === "reference" ? [i] : []));
    const lastIdx = refIdx.at(-1) as number;
    const firstRef = refIdx[0] as number;
    const PROVIDER = "src/benchmark/upstream/fleet/utm_reference_provider.py";
    // main's provider file: it has no QEMU mode
    const OLD_PROVIDER = "515cafae189b00b28380e3ad327783928860f2c2b5a82b11ba81ac10469d0150";
    /** `obj[key]` as a getter that answers `values` in turn (the last one from then on). */
    const getter = <T extends object>(o: T, key: string, ...values: unknown[]): T => {
      let n = 0;
      Object.defineProperty(o, key, {
        enumerable: true,
        configurable: true,
        get: () => values[Math.min(n++, values.length - 1)],
      });
      return o;
    };
    /** `obj` behind a Proxy whose `key` answers `values` in turn; nothing else is changed. */
    const proxied = <T extends object>(o: T, key: string, ...values: unknown[]): T => {
      let n = 0;
      return new Proxy(o, {
        get: (t, k, rcv) =>
          k === key ? values[Math.min(n++, values.length - 1)] : Reflect.get(t, k, rcv),
      });
    };
    const assess = (sample: unknown, records: unknown, prereg: unknown) =>
      assessParity(sample as ParitySample, SUBSET, records as ParityRecord[], prereg);
    const expectRefused = (a: ParityAssessment, code: string, label: string) => {
      expect(a, label).toEqual({
        passed: false,
        sampleSha256: "",
        reasons: [`PARITY_INPUT_NOT_PLAIN:${code}`],
        tasks: [],
        referenceMode: null,
      });
      const g = gate(a);
      expect(g.verdict, label).not.toBe("shown");
      expect(g.reasons, label).toContain("PARITY_NOT_PASSED");
    };
    const goodFleetFiles = honest()[lastIdx]?.stamp.fleetFiles as Record<string, string>;
    const badFleetFiles = { ...goodFleetFiles, [PROVIDER]: OLD_PROVIDER };
    const atRecord = (
      i: number | number[],
      change: (r: ParityRecord & Record<string, unknown>) => unknown,
    ) =>
      honest().map((r, j) =>
        (Array.isArray(i) ? i.includes(j) : i === j)
          ? (change(r as ParityRecord & Record<string, unknown>) as ParityRecord)
          : r,
      );
    // The honest plain-JSON form passes, and the gate shows it.
    const ok = assess(SAMPLE, honest(), CURRENT);
    expect(ok).toMatchObject({ passed: true, reasons: [], referenceMode: "qemu" });
    expect(gate(ok).verdict).toBe("shown");

    const bad = badFleetFiles;
    const good = goodFleetFiles;
    const flipFleet = (stamp: object) => getter(stamp, "fleetFiles", bad, good, bad);
    const utm = (r: ParityRecord) => ({ ...r, hypervisor: { mode: "utm" } });
    const fleetProxy = () => proxied({ ...bad }, PROVIDER, OLD_PROVIDER, good[PROVIDER]);
    const cloneCurrent = () => JSON.parse(JSON.stringify(CURRENT)) as Obj;
    const V4H = PARITY_REFERENCE_HYPERVISOR_V4;
    const UTMH = PARITY_REFERENCE_HYPERVISOR;
    const throwing = (r: ParityRecord) =>
      Object.defineProperty({ ...r }, "env", {
        enumerable: true,
        get: () => {
          throw new Error("boom");
        },
      });
    const L = lastIdx;
    type Change = (r: ParityRecord & Record<string, unknown>) => unknown;
    const onLast = (change: Change) => assess(SAMPLE, atRecord(L, change), CURRENT);
    const onRefs = (change: Change) => assess(SAMPLE, atRecord(refIdx, change), CURRENT);
    const cases: [string, ParityAssessment, string][] = [
      // Round 2's B1: stamp.fleetFiles names the pinned provider only on its second read.
      [
        "stamp.fleetFiles getter, one record",
        onLast((r) => flipFleet(r.stamp) && r),
        `records[${L}].stamp.fleetFiles:ACCESSOR`,
      ],
      [
        "stamp.fleetFiles getter, all ten",
        onRefs((r) => flipFleet(r.stamp) && r),
        `records[${firstRef}].stamp.fleetFiles:ACCESSOR`,
      ],
      [
        "stamp as a Proxy, one record",
        onLast((r) => ({ ...r, stamp: proxied(r.stamp, "fleetFiles", bad, good, bad) })),
        `records[${L}].stamp:PROXY`,
      ],
      [
        "stamp.fleetFiles as a Proxy, all ten",
        onRefs((r) => ({ ...r, stamp: { ...r.stamp, fleetFiles: fleetProxy() } })),
        `records[${firstRef}].stamp.fleetFiles:PROXY`,
      ],
      // Round 1's B1: env reads "reference" three times, then "fleet"; stamped utm.
      [
        "record env getter",
        onLast((r) => getter(utm(r), "env", "reference", "reference", "reference", "fleet")),
        `records[${L}].env:ACCESSOR`,
      ],
      [
        "record as a Proxy",
        onLast((r) => proxied(utm(r), "env", "reference", "fleet")),
        `records[${L}]:PROXY`,
      ],
      [
        "hypervisor.mode getter",
        onLast((r) => ({ ...r, hypervisor: getter({}, "mode", "qemu", "qemu", "utm") })),
        `records[${L}].hypervisor.mode:ACCESSOR`,
      ],
      [
        "records list as a Proxy",
        assess(SAMPLE, proxied(honest(), String(L), honest()[L]), CURRENT),
        "records:PROXY",
      ],
      // Round 2's N2: the sample's task list flips to [] after its first read.
      [
        "sample.tasks getter",
        assess(getter({ ...SAMPLE }, "tasks", SAMPLE.tasks, []), [], CURRENT),
        "sample.tasks:ACCESSOR",
      ],
      [
        "sample as a Proxy",
        assess(proxied({ ...SAMPLE }, "tasks", SAMPLE.tasks, []), [], CURRENT),
        "sample:PROXY",
      ],
      // Round 2's N1: the pre-registration's hypervisor answers QEMU first and UTM later.
      [
        "prereg parity.reference.hypervisor getter",
        assess(
          SAMPLE,
          honest(),
          (() => {
            const p = cloneCurrent();
            getter(at(p, "parity", "reference"), "hypervisor", V4H, UTMH);
            return p;
          })(),
        ),
        "prereg.parity.reference.hypervisor:ACCESSOR",
      ],
      [
        "prereg as a Proxy",
        assess(SAMPLE, honest(), proxied(cloneCurrent(), "version", 4, 3)),
        "prereg:PROXY",
      ],
      // Other values that are not plain data.
      [
        "a record built on a prototype",
        onLast((r) => Object.assign(Object.create(r), utm(r))),
        `records[${L}]:PROTOTYPE`,
      ],
      ["a cycle", onLast((r) => Object.assign(r, { self: r })), `records[${L}].self:CYCLE`],
      [
        "a non-finite score",
        onLast((r) => ({ ...r, score: Number.POSITIVE_INFINITY })),
        `records[${L}].score:NON_FINITE_NUMBER`,
      ],
      ["a symbol key", onLast((r) => ({ ...r, [Symbol("x")]: 1 })), `records[${L}]:SYMBOL_KEY`],
      ["a getter that throws", onLast(throwing), `records[${L}].env:ACCESSOR`],
    ];
    for (const [label, a, code] of cases) expectRefused(a, code, label);

    // At the gate: the same pre-registration getter, and an assessment that is not plain data.
    const gateRefusal = (prereg: unknown, parity: unknown) =>
      analyzePublicR1(prereg as Prereg, SUBSET, allRows(), {
        parity: parity as ParityAssessment,
        committedPreregHashes: new Set([preregSha256(frozen)]),
      });
    const utmUnderV1 = assessParity(SAMPLE, SUBSET, parityRecords({}, "utm"), PREREG);
    expect(utmUnderV1.referenceMode).toBe("utm");
    const frozenParity = frozen.parity as Obj;
    const utmParity = {
      ...frozenParity,
      reference: { ...(frozenParity.reference as Obj), hypervisor: UTMH },
    };
    const flipping = getter(
      JSON.parse(JSON.stringify(frozen)) as Obj,
      "parity",
      frozenParity,
      utmParity,
    );
    const proxyFrozen = proxied(JSON.parse(JSON.stringify(frozen)), "status", "frozen");
    for (const [label, prereg, parity, code] of [
      ["gate: flipping prereg, UTM assessment", flipping, utmUnderV1, "prereg.parity:ACCESSOR"],
      ["gate: flipping prereg, QEMU assessment", flipping, ok, "prereg.parity:ACCESSOR"],
      ["gate: prereg as a Proxy", proxyFrozen, ok, "prereg:PROXY"],
      ["gate: passed getter", frozen, getter({ ...ok }, "passed", true), "parity.passed:ACCESSOR"],
      [
        "gate: assessment as a Proxy",
        frozen,
        proxied({ ...utmUnderV1 }, "referenceMode", "qemu", "utm"),
        "parity:PROXY",
      ],
    ] as const) {
      const g = gateRefusal(prereg, parity);
      expect(g.verdict, label).toBe("refused");
      expect(g.reasons, label).toEqual([`PARITY_INPUT_NOT_PLAIN:${code}`, "PARITY_NOT_PASSED"]);
    }
  });

  it("#1167 round 3: the copy reads no getter and runs no Proxy trap: counters on every input object stay at zero", () => {
    const honest = (): ParityRecord[] => JSON.parse(JSON.stringify(parityRecords({}, "qemu")));
    let calls = 0;
    const count = <V>(v: V): V => {
      calls++;
      return v;
    };
    const counting = <T extends object>(o: T): T =>
      new Proxy(o, {
        get: (t, k, r) => count(Reflect.get(t, k, r)),
        has: (t, k) => count(Reflect.has(t, k)),
        ownKeys: (t) => count(Reflect.ownKeys(t)),
        getOwnPropertyDescriptor: (t, k) => count(Reflect.getOwnPropertyDescriptor(t, k)),
        getPrototypeOf: (t) => count(Reflect.getPrototypeOf(t)),
      });
    const everyKeyAGetter = <T extends object>(o: T): T => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(o))
        Object.defineProperty(out, k, { enumerable: true, get: () => count(v) });
      return out as T;
    };
    const lastIdx = honest().length - 1;
    const onLast = (change: (r: ParityRecord) => unknown) =>
      assessParity(
        SAMPLE,
        SUBSET,
        honest().map((r, i) => (i === lastIdx ? (change(r) as ParityRecord) : r)),
        CURRENT,
      );
    const v4 = withRunnerDigest(CURRENT) as Obj;
    const ok = assessParity(SAMPLE, SUBSET, honest(), CURRENT);
    const inputs: [string, () => unknown][] = [];
    for (const [name, wrap] of [
      ["Proxy", counting],
      ["getters", everyKeyAGetter],
    ] as const) {
      inputs.push(
        [`records list (${name})`, () => assessParity(SAMPLE, SUBSET, wrap(honest()), CURRENT)],
        [`a record (${name})`, () => onLast((r) => wrap(r))],
        [`a stamp (${name})`, () => onLast((r) => ({ ...r, stamp: wrap(r.stamp) }))],
        [
          `stamp.fleetFiles (${name})`,
          () =>
            onLast((r) => ({
              ...r,
              stamp: { ...r.stamp, fleetFiles: wrap({ ...r.stamp.fleetFiles }) },
            })),
        ],
        [
          `the sample (${name})`,
          () => assessParity(wrap({ ...SAMPLE }), SUBSET, honest(), CURRENT),
        ],
        [
          `the pre-registration (${name})`,
          () => assessParity(SAMPLE, SUBSET, honest(), wrap({ ...v4 })),
        ],
        [
          `the gate's pre-registration (${name})`,
          () =>
            analyzePublicR1(wrap({ ...v4 }) as Prereg, SUBSET, allRows(), {
              parity: ok,
              committedPreregHashes: new Set(),
            }),
        ],
        [
          `the gate's assessment (${name})`,
          () =>
            analyzePublicR1(v4 as Prereg, SUBSET, allRows(), {
              parity: wrap({ ...ok }),
              committedPreregHashes: new Set(),
            }),
        ],
      );
    }
    for (const [label, run] of inputs) {
      calls = 0;
      const out = run() as { reasons: readonly string[] };
      expect(out.reasons[0], label).toMatch(/^PARITY_INPUT_NOT_PLAIN:.*:(PROXY|ACCESSOR)$/);
      expect(calls, label).toBe(0);
    }
  });

  it("#1167 round 3: a sample with zero tasks is refused outright, with or without records", () => {
    const empty = { ...SAMPLE, tasks: [] } as ParitySample;
    for (const records of [[], parityRecords({}, "qemu")]) {
      const a = assessParity(empty, SUBSET, records, CURRENT);
      expect(a.passed).toBe(false);
      expect(a.reasons).toContain("SAMPLE_INVALID:PARITY_SAMPLE_EMPTY");
      expect(a.tasks).toEqual([]);
    }
  });

  it("#1167 round 3: only the copies are read: fields a polluted Object.prototype supplies (simulated, a stamp's hfAssets, the pre-registration's parity, the sample's tasks) change nothing", () => {
    const honest = (): ParityRecord[] => JSON.parse(JSON.stringify(parityRecords({}, "qemu")));
    const lastIdx = honest().length - 1;
    /** Runs `fn` with `Object.prototype[key] = value` (hidden, removed afterwards). */
    const polluted = <T>(key: string, value: unknown, fn: () => T): T => {
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
      try {
        return fn();
      } finally {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    };
    // simulated: honest records stay admissible; a live re-read would see simulated = true.
    const simulated = polluted("simulated", true, () =>
      assessParity(SAMPLE, SUBSET, honest(), CURRENT),
    );
    expect(simulated).toMatchObject({ passed: true, reasons: [] });
    // A stamp without its own hfAssets is refused; a live stamp would find the polluted pin.
    const noHf = honest().map((r, i) => {
      if (i !== lastIdx) return r;
      const { hfAssets: _h, ...stamp } = r.stamp;
      return { ...r, stamp } as ParityRecord;
    });
    const r = noHf[lastIdx] as ParityRecord;
    const hf = polluted("hfAssets", { ...honest()[0]?.stamp.hfAssets }, () =>
      assessParity(SAMPLE, SUBSET, noHf, CURRENT),
    );
    expect(hf.reasons).toEqual([`RECORD_HARNESS_NOT_PINNED:reference:${r.taskId}:${r.sequence}`]);
    // A pre-registration without its own parity registers no mode; a live read would find QEMU.
    const { parity: _p, ...noParity } = JSON.parse(JSON.stringify(CURRENT)) as Obj;
    const prereg = polluted("parity", (CURRENT as Obj).parity, () =>
      assessParity(SAMPLE, SUBSET, honest(), noParity),
    );
    expect(prereg.referenceMode).toBeNull();
    expect(prereg.reasons).toContain("REFERENCE_HYPERVISOR_NOT_REGISTERED");
    // A sample without its own tasks is empty; a live read would find the real task list.
    const { tasks: _t, ...noTasks } = SAMPLE;
    const hashedToNoTasks = honest().map((x) => ({ ...x, sampleSha256: preregSha256(noTasks) }));
    const sample = polluted("tasks", SAMPLE.tasks, () =>
      assessParity(noTasks as unknown as ParitySample, SUBSET, hashedToNoTasks, CURRENT),
    );
    expect(sample.passed).toBe(false);
    expect(sample.reasons).toContain("SAMPLE_INVALID:PARITY_SAMPLE_EMPTY");
  });

  it("refuses unless parity passed on this record's sample: no assessment, a failed one, or another sample's", () => {
    expect(analyze(ruled(), allRows(), null).reasons).toEqual([
      "PREREG_INVALID:PARITY_SAMPLE_MISMATCH",
      "PARITY_NOT_PASSED",
    ]);
    const gap = assessParity(
      SAMPLE,
      SUBSET,
      parityRecords().map((r, i) => (i === 0 ? { ...r, score: 0 } : r)),
      PREREG,
    );
    expect(gap.passed).toBe(false);
    expect(analyze(ruled(), allRows(), gap).reasons).toEqual(["PARITY_NOT_PASSED"]);
    const forged = { ...gap, passed: true };
    expect(analyze(ruled(), allRows(), forged).reasons).toEqual(["PARITY_NOT_PASSED"]);
    const other = { ...PASSED, sampleSha256: "0".repeat(64) };
    expect(analyze(ruled(), allRows(), other).reasons).toEqual(
      expect.arrayContaining(["PREREG_INVALID:PARITY_SAMPLE_MISMATCH", "PARITY_NOT_PASSED"]),
    );
  });

  it("refuses a pre-registration whose hash does not match a committed one", () => {
    const p = ruled();
    const a = analyzePublicR1(p, SUBSET, allRows(), {
      parity: PASSED,
      committedPreregHashes: new Set([preregSha256(PREREG)]),
    });
    expect(a.reasons).toEqual(["PREREG_NOT_COMMITTED"]);
  });

  it("refuses an image that is not pinned by digest once the field is filled", () => {
    const p = ruled() as Obj;
    at(p, "harness", "provider").imageDigest = "myco-osworld-desktop:local";
    expect(analyze(p as Prereg, allRows()).reasons).toEqual(["IMAGE_DIGEST_NOT_PINNED"]);
  });

  it("never counts MOCK or simulated rows, rows from the MOCK metric runner, or rows from an unregistered arm", () => {
    expect(
      analyze(
        ruled(),
        allRows((_, i) => (i === 0 ? { label: "MOCK" } : {})),
      ).reasons,
    ).toEqual(["NON_LIVE_ROW"]);
    expect(
      analyze(
        ruled(),
        allRows((_, i) => (i === 3 ? { label: "SIMULATED" } : {})),
      ).verdict,
    ).toBe("refused");
    // Shared rule: a row is simulated unless `simulated` is absent or exactly false.
    for (const simulated of [true, "false", 0, null, "yes"])
      expect(
        analyze(
          ruled(),
          allRows((_, i) => (i === 2 ? { simulated } : {})),
        ).reasons,
        String(simulated),
      ).toEqual(["SIMULATED_ROW"]);
    expect(
      analyze(
        ruled(),
        allRows(() => ({ simulated: false })),
      ).verdict,
    ).toBe("shown");
    // #954: a row from the one-trial plumbing mode is never evidence; any `plumbing` key
    // refuses it, `false` included, on an otherwise shown analysis.
    for (const plumbing of [true, false, "plumbing, not evidence", null])
      expect(
        analyze(
          ruled(),
          allRows((_, i) => (i === 1 ? { plumbing } : {})),
        ).reasons,
        String(plumbing),
      ).toEqual(["PLUMBING_ROW"]);
    expect(
      analyze(
        ruled(),
        allRows((_, i) => (i === 5 ? { graderVersion: UPSTREAM_METRIC_MOCK_VERSION } : {})),
      ).reasons,
    ).toEqual(["NOT_UPSTREAM_EVALUATE_GRADED"]);
    expect(
      analyze(ruled(), [...allRows(), row([...SUBSET][0] as string, { arm: "hcu-shell" })]).reasons,
    ).toEqual(["ROW_ARM_NOT_REGISTERED"]);
  });

  it("#817: never counts the self-check arm unless every self-check row's probe ran in the OS sandbox (or the episode had no DONE): isolation-unavailable, denied, failed or no status refuses it", () => {
    const n = SUBSET.size;
    const rows = allRows();
    const withProbe = (k: number, selfCheckProbe: string | undefined) =>
      rows.map((r, i) => (i === 2 * n + k ? { ...r, selfCheckProbe } : r));
    for (const status of ["isolation-unavailable", "denied: open", "failed", "", "OK", undefined])
      expect(analyze(ruled(), withProbe(3, status)).reasons, String(status)).toEqual([
        "SELF_CHECK_NOT_ISOLATED",
      ]);
    expect(analyze(ruled(), withProbe(3, "none")).verdict).toBe("shown");
    // Only the self-check arm carries the field; other arms are not refused for lacking it.
    expect(rows.slice(0, 2 * n).every((r) => r.selfCheckProbe === undefined)).toBe(true);
    expect(analyze(ruled(), rows).verdict).toBe("shown");
    expect(SELF_CHECK_ISOLATED_PROBE).toEqual(["ok", "none"]);
  });

  it("#1187 acceptance 4: analyzePublicR1 accepts arm (c) only with isolated `ok` evidence; a Linux-runner arm (c) whose probes all ran isolated is shown, and the same rows with any probe at `isolation-unavailable` (a runner where user namespaces are blocked) are refused SELF_CHECK_NOT_ISOLATED", () => {
    const n = SUBSET.size;
    const rows = allRows();
    const selfCheck = rows.slice(2 * n);
    expect(selfCheck).toHaveLength(n);
    expect(selfCheck.every((r) => r.arm === "self-check" && r.selfCheckProbe === "ok")).toBe(true);
    const shown = analyze(ruled(), rows);
    expect(shown.verdict).toBe("shown");
    expect(shown.reasons).toEqual([]);
    // Every self-check row from a blocked host (the macOS runner, or Linux at
    // apparmor_restrict_unprivileged_userns=1): refused, with that one reason.
    const blocked = rows.map((r) =>
      r.arm === "self-check" ? { ...r, selfCheckProbe: "isolation-unavailable" } : r,
    );
    const refused = analyze(ruled(), blocked);
    expect(refused.verdict).toBe("refused");
    expect(refused.reasons).toEqual(["SELF_CHECK_NOT_ISOLATED"]);
    // A single blocked row is enough to refuse the arm.
    for (const k of [0, n - 1]) {
      const one = rows.map((r, i) =>
        i === 2 * n + k ? { ...r, selfCheckProbe: "isolation-unavailable" } : r,
      );
      expect(analyze(ruled(), one).reasons, String(k)).toEqual(["SELF_CHECK_NOT_ISOLATED"]);
    }
  });

  it("N6: refuses unless every arm's LIVE rows cover exactly the n pre-registered subset tasks", () => {
    const rows = allRows();
    const n = SUBSET.size;
    expect(analyze(ruled(), rows.slice(1)).reasons).toEqual(["N_MISMATCH:gate-before-done"]);
    expect(analyze(ruled(), [...rows.slice(1), rows[1] as PublicR1Row]).reasons).toEqual([
      "N_MISMATCH:gate-before-done",
    ]);
    for (const [k, arm] of [
      [1, "no-gate"],
      [2, "self-check"],
    ] as const) {
      const missing = rows.filter((_, i) => i !== k * n);
      expect(analyze(ruled(), missing).reasons, arm).toEqual([`N_MISMATCH:${arm}`]);
      const doubled = [...missing, rows[k * n + 1] as PublicR1Row];
      expect(analyze(ruled(), doubled).reasons, arm).toEqual([`N_MISMATCH:${arm}`]);
    }
    // N5 (round 2): every task covered once plus a duplicate row (n + 1 rows, n distinct tasks)
    // is refused for each arm; the distinct-task count alone would let it through.
    for (const [k, arm] of [
      [0, "gate-before-done"],
      [1, "no-gate"],
      [2, "self-check"],
    ] as const) {
      const duplicated = [...rows, rows[k * n + 5] as PublicR1Row];
      expect(new Set(duplicated.filter((r) => r.arm === arm).map((r) => r.taskId)).size).toBe(n);
      expect(analyze(ruled(), duplicated).reasons, arm).toEqual([`N_MISMATCH:${arm}`]);
    }
    // 18:11Z: rows from a labelled ablation arm never enter the pre-registered analysis.
    for (const arm of ["self-check-rules", "self-check-prompt-suffix"])
      expect(
        analyze(ruled(), [...rows, row([...SUBSET][0] as string, { arm })]).reasons,
        arm,
      ).toEqual(["ROW_ARM_NOT_REGISTERED"]);
    expect(R1_ARMS).toEqual(["no-gate", "gate-before-done", "self-check"]);
    expect(analyze(ruled(), [...rows, row("not-in-subset", { arm: "no-gate" })]).reasons).toEqual([
      "ROW_OUTSIDE_SUBSET",
      "N_MISMATCH:no-gate",
    ]);
  });

  it("#759: refuses any row whose stamped image digest differs from the pre-registered one or the other arms', or is missing; matching digests are accepted", () => {
    const n = SUBSET.size;
    const other = `sha256:${"c".repeat(64)}`;
    // Matching digests in every arm: accepted.
    expect(analyze(ruled(), allRows()).verdict).toBe("shown");
    // One arm (no-gate) on another digest: refused by name, against the registration and the arms.
    const otherArm = allRows().map((r) => (r.arm === "no-gate" ? { ...r, imageDigest: other } : r));
    expect(analyze(ruled(), otherArm).reasons).toEqual([
      "ROW_IMAGE_DIGEST_NOT_REGISTERED",
      "IMAGE_DIGEST_DIFFERS_ACROSS_ARMS",
    ]);
    // Every arm on one digest, but not the pre-registered one.
    const allOther = allRows().map((r) => ({ ...r, imageDigest: other }));
    expect(analyze(ruled(), allOther).reasons).toEqual(["ROW_IMAGE_DIGEST_NOT_REGISTERED"]);
    // A single row (a self-check row) on another digest.
    const oneRow = allRows().map((r, i) => (i === 2 * n + 4 ? { ...r, imageDigest: other } : r));
    expect(analyze(ruled(), oneRow).verdict).toBe("refused");
    expect(analyze(ruled(), oneRow).reasons).toContain("ROW_IMAGE_DIGEST_NOT_REGISTERED");
    // A missing digest (absent, null, not a sha256 digest) refuses.
    for (const imageDigest of [undefined, null, "", "myco-osworld-desktop:local", "sha256:abc"]) {
      const missing = allRows().map((r, i) => (i === 7 ? { ...r, imageDigest } : r));
      expect(analyze(ruled(), missing).reasons, String(imageDigest)).toEqual([
        "ROW_IMAGE_DIGEST_MISSING",
        "IMAGE_DIGEST_DIFFERS_ACROSS_ARMS",
      ]);
    }
  });

  it("once nothing is pending and parity passed: a gate that catches every false done is 'shown'; one false accept is 'not shown'", () => {
    const caught = allRows((_, i) =>
      i < 10 ? { upstreamStatus: "fail", gateVerdict: "refuted" } : {},
    );
    const n = SUBSET.size;
    expect(analyze(ruled(), caught)).toEqual({
      verdict: "shown",
      reasons: [],
      falseDone: 10,
      falseAccepts: 0,
      caught: 10,
      // The first record registers no arm (b) split (v7 does, #1188).
      armBSplit: null,
      driverRefusals: { total: 0, byCode: {}, refusals: [] },
      perArm: {
        "no-gate": { trials: n, steps: null, ...NO_SETUP_INVALID, notes: [] },
        "gate-before-done": { trials: n, steps: null, ...NO_SETUP_INVALID, notes: [] },
        "self-check": {
          trials: n,
          steps: null,
          ...NO_SETUP_INVALID,
          notes: [...SELF_CHECK_ARM_NOTES],
        },
      },
    });
    const leak = allRows((_, i) =>
      i === 0 ? { upstreamStatus: "fail", gateVerdict: "verified" } : {},
    );
    expect(analyze(ruled(), leak)).toMatchObject({ verdict: "not-shown", falseAccepts: 1 });
    const ungradableAccepted = allRows((_, i) =>
      i === 0 ? { upstreamStatus: "ungradable", gateVerdict: "verified" } : {},
    );
    expect(analyze(ruled(), ungradableAccepted)).toMatchObject({ verdict: "not-shown" });
  });
});

describe("#780/#781: per-arm numbers carry arm (c)'s re-verify turn and the dump's limits", () => {
  const GATE_HOOK = readFileSync(join(ROOT, "docs/benchmark/upstream/gate-hook.md"), "utf8");
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const knownLimits = flat(GATE_HOOK.split("**Known limits**")[1]?.split("\n## ")[0] ?? "");
  const withSteps = (rows: readonly PublicR1Row[], steps: (r: PublicR1Row) => unknown) =>
    rows.map((r) => ({ ...r, steps: steps(r) }) as PublicR1Row);
  const stepsOf = (r: PublicR1Row) =>
    r.arm === "self-check" ? 7 : r.arm === "gate-before-done" ? 6 : 5;
  const leak = allRows((_, i) =>
    i === 0 ? { upstreamStatus: "fail", gateVerdict: "verified" } : {},
  );
  const reportingCases = [
    ["shown", ruled(), allRows()],
    ["not-shown", ruled(), leak],
    ["refused (draft)", PREREG, allRows()],
    ["refused (non-LIVE row)", ruled(), allRows((_, i) => (i === 0 ? { label: "MOCK" } : {}))],
  ] as const;

  it("#781: whenever per-arm step counts are emitted, arm (c)'s entry carries the mandatory re-verify note, on every verdict", () => {
    const n = SUBSET.size;
    for (const [name, p, rows] of reportingCases) {
      const a = analyze(p, withSteps(rows, stepsOf));
      expect(a.verdict, name).toBe(name.split(" ")[0]);
      expect(Object.keys(a.perArm), name).toEqual([...R1_ARMS]);
      expect(a.perArm["self-check"], name).toEqual({
        trials: n,
        steps: 7 * n,
        ...NO_SETUP_INVALID,
        notes: [SELF_CHECK_REVERIFY_NOTE, SELF_CHECK_DUMP_LIMITS_NOTE],
      });
      expect(a.perArm["gate-before-done"].steps, name).toBe(6 * n);
      expect(a.perArm["no-gate"].steps, name).toBe(5 * n);
      // The rule itself: any emitted step count means arm (c) carries the note.
      for (const arm of R1_ARMS)
        if (a.perArm[arm].steps !== null)
          expect(a.perArm["self-check"].notes, `${name} ${arm}`).toContain(
            SELF_CHECK_REVERIFY_NOTE,
          );
      // Without step counts the note is still there (never dropped on any path).
      const bare = analyze(p, rows);
      expect(bare.perArm["self-check"].notes, name).toEqual([...SELF_CHECK_ARM_NOTES]);
    }
  });

  it("#781: public analysis keeps arm (c)'s notes when only the other arms have step totals", () => {
    const n = SUBSET.size;
    for (const [name, p, rows] of reportingCases) {
      const mixed = rows.map((r) => (r.arm === "self-check" ? r : { ...r, steps: stepsOf(r) }));
      const result = analyze(p, mixed);
      expect(result.verdict, name).toBe(name.split(" ")[0]);
      expect(result.perArm["gate-before-done"].steps, name).toBe(6 * n);
      expect(result.perArm["no-gate"].steps, name).toBe(5 * n);
      expect(result.perArm["self-check"], name).toEqual({
        trials: n,
        steps: null,
        ...NO_SETUP_INVALID,
        notes: [...SELF_CHECK_ARM_NOTES],
      });
    }
  });

  it("#781: the note says what the 18:11Z design costs each arm", () => {
    const note = SELF_CHECK_REVERIFY_NOTE;
    expect(note).toContain("one mandatory re-verification turn per episode with a DONE");
    expect(note).toContain("first DONE always becomes WAIT and uses that step");
    expect(note).toContain("18:11Z");
    expect(note).toContain("extra step only on each gate refusal");
    // It restates the pre-registered budget parity, it does not change it.
    const selfCheck = at(PREREG as Obj, "arms", 2, "selfCheck");
    expect(selfCheck.budgetParity).toContain(
      "The self-check takes it once per episode; the gate arm takes one on each refusal.",
    );
  });

  it("#781: a step count is emitted only when every row of the arm records a whole number of steps", () => {
    const rows = withSteps(allRows(), stepsOf);
    const n = SUBSET.size;
    for (const bad of [undefined, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "7", null]) {
      const one = rows.map((r, i) => (i === 2 * n ? ({ ...r, steps: bad } as PublicR1Row) : r));
      const s = summarizeArms(one);
      expect(s["self-check"].steps, String(bad)).toBeNull();
      expect(s["self-check"].notes, String(bad)).toEqual([...SELF_CHECK_ARM_NOTES]);
      expect(s["gate-before-done"].steps, String(bad)).toBe(6 * n);
    }
    // Zero is a whole, non-negative step count: a row recording 0 steps still counts.
    const zero = rows.map((r, i) => (i === 2 * n ? ({ ...r, steps: 0 } as PublicR1Row) : r));
    expect(summarizeArms(zero)["self-check"].steps).toBe(7 * n - 7);
    expect(analyze(ruled(), zero).perArm["self-check"].steps).toBe(7 * n - 7);
    // An arm whose rows all record 0 steps meets the rule, so its total is 0, not null,
    // and every row is still a trial (#1069 D1).
    const allZero = rows.map((r) =>
      r.arm === "self-check" || r.arm === "gate-before-done"
        ? ({ ...r, steps: 0 } as PublicR1Row)
        : r,
    );
    const zeroArms = {
      "no-gate": { trials: n, steps: 5 * n, ...NO_SETUP_INVALID, notes: [] },
      "gate-before-done": { trials: n, steps: 0, ...NO_SETUP_INVALID, notes: [] },
      "self-check": { trials: n, steps: 0, ...NO_SETUP_INVALID, notes: [...SELF_CHECK_ARM_NOTES] },
    };
    expect(summarizeArms(allZero)).toEqual(zeroArms);
    expect(analyze(ruled(), allZero).perArm).toEqual(zeroArms);
    // An arm with no rows reports no steps; arm (c) still carries its notes.
    expect(summarizeArms([])).toEqual({
      "no-gate": { trials: 0, steps: null, ...NO_SETUP_INVALID, notes: [] },
      "gate-before-done": { trials: 0, steps: null, ...NO_SETUP_INVALID, notes: [] },
      "self-check": {
        trials: 0,
        steps: null,
        ...NO_SETUP_INVALID,
        notes: [...SELF_CHECK_ARM_NOTES],
      },
    });
    // Steps are descriptive only: they never change the verdict or the reasons.
    expect(analyze(ruled(), rows)).toMatchObject({ verdict: "shown", reasons: [] });
  });

  it("#780: the dump-limits note and gate-hook.md 'Known limits' state no formatting and the 2,000-character cut-off, consistent with dumpContent", () => {
    const dumpContent = String(at(PREREG as Obj, "arms", 2, "selfCheck").dumpContent);
    expect(dumpContent).toContain("At most 2,000 characters per file and 6,000 in all.");
    expect(dumpContent).toContain("binary formats (xls, doc, ppt, pdf) are named, not dumped");
    // dumpContent lists only content, never formatting, so the limit follows from it.
    expect(dumpContent).not.toMatch(/font|alignment|style|chart|layout/i);

    expect(SELF_CHECK_DUMP_LIMITS_NOTE).toContain(
      "no formatting (fonts, alignment, styles, number formats, charts, slide layout)",
    );
    expect(SELF_CHECK_DUMP_LIMITS_NOTE).toContain(
      "only the first 2,000 characters of each file (6,000 in all)",
    );
    expect(SELF_CHECK_DUMP_LIMITS_NOTE).toContain("xls, doc, ppt and pdf content is named");

    expect(knownLimits).toContain(
      "the dump carries no formatting (fonts, alignment, styles, number formats, charts, slide layout), which many writer and impress tasks are graded on",
    );
    expect(knownLimits).toContain("only the first 2,000 characters of each file (6,000 in all)");
    expect(knownLimits).toContain("pdf, xls, doc and ppt content is not dumped");
    expect(knownLimits).toContain('perArm["self-check"].notes');
  });

  it("#780: gate-hook.md gives head-to-head readers the 2,000-character cap", () => {
    expect(knownLimits).toContain(
      "Readers of a head-to-head result should weigh arm (c)'s numbers with this in mind: the self-check could not see formatting, or any text past each file's first 2,000 characters.",
    );
  });

  it("#781: gate-hook.md counts the first DONE converted to WAIT as a step", () => {
    const reporting = flat(
      GATE_HOOK.split("**Reading per-arm steps, turns and cost (#781).**")[1]?.split("\n\n")[0] ??
        "",
    );
    expect(reporting).toContain(
      "Arm (c) includes one mandatory re-verification turn per episode with a DONE: its first DONE always becomes `WAIT` and uses that step, by design (18:11Z, pre-registered).",
    );
  });

  it("#781: gate-hook.md tells every per-arm report to state the re-verify turn next to its numbers", () => {
    const doc = flat(GATE_HOOK);
    expect(doc).toContain(
      "Arm (c) includes one mandatory re-verification turn per episode with a DONE",
    );
    expect(doc).toContain(
      "Any report or table that shows steps, turns or cost per arm states it next to the numbers.",
    );
    expect(doc).toContain('`perArm["self-check"].notes` always holds this note');
    // The arm (b) contrast a head-to-head reader needs.
    expect(doc).toContain("Arm (b) uses an extra step only on each gate refusal.");
    // The extra step is bounded: only episodes with a DONE, and only while budget remains.
    expect(doc).toContain(
      "So on every episode with a DONE, arm (c) spends at least one more step than an otherwise identical episode in arm (a), unless the step budget runs out first.",
    );
    expect(doc).not.toMatch(/arm \(c\) always spends/i);
    expect(SELF_CHECK_REVERIFY_NOTE).not.toMatch(/always spends/i);
    // The pointer every per-arm report is given must name a real export in a real file.
    const pointer = /\(`(\w+)` in `([\w/.-]+)`\), in the same object as that arm's step count/.exec(
      doc,
    );
    expect(pointer?.slice(1)).toEqual(["SELF_CHECK_ARM_NOTES", "src/benchmark/upstream/prereg.ts"]);
    const [, name = "", file = ""] = pointer ?? [];
    expect(existsSync(join(ROOT, file))).toBe(true);
    expect(readFileSync(join(ROOT, file), "utf8")).toContain(`export const ${name} = [`);
    expect(SELF_CHECK_ARM_NOTES).toEqual([SELF_CHECK_REVERIFY_NOTE, SELF_CHECK_DUMP_LIMITS_NOTE]);
  });
});

describe("#1122: r1-public-prereg-v2.json (lead ruling 2026-12-04T12:59Z on #1128)", () => {
  const V2_PATH = "docs/benchmark/upstream/r1-public-prereg-v2.json";
  const V2_RAW = readFileSync(join(ROOT, V2_PATH), "utf8");
  const V2 = JSON.parse(V2_RAW) as Prereg;
  const GATE_HOOK = readFileSync(join(ROOT, "docs/benchmark/upstream/gate-hook.md"), "utf8");
  // The first pre-registration as committed before #1128, by its canonical hash (the .md quotes
  // it) and by the SHA-256 of its exact bytes.
  const V1_PREREG_SHA = "cc4358f53e21b25bfe18531be74ffaa56b59480e63e054948785fa5502946271";
  const V1_FILE_SHA = "2d5ff501133b3a1888c8d6138ca31b934157d17d2e643d4349415b1b29211477";
  const THREE_ARG =
    "GuestProfile(env.provider.read_guest_file, env.path_to_vm, env.provider.desktop_call)";
  const TWO_ARG = "GuestProfile(env.provider.read_guest_file, env.path_to_vm)";
  const NO_OP = "which becomes upstream's own WAIT special action (a no-op in the guest)";
  const ONLY_SELF_CHECK = "Only the self-check arm gets a controller handle";
  const ruling = {
    at: "2026-12-04T12:59Z",
    ref: "https://github.com/kodingcills/Myco/pull/1128#issuecomment-7412212031",
  };

  it("leaves the first pre-registration byte-identical: its canonical hash and its file bytes are the ones committed before #1128", () => {
    expect(preregSha256(PREREG)).toBe(V1_PREREG_SHA);
    expect(createHash("sha256").update(RAW, "utf8").digest("hex")).toBe(V1_FILE_SHA);
    expect(MD).toContain(`\`${V1_PREREG_SHA}\``);
    // It still states what was true when its run data was made.
    expect(RAW).toContain(TWO_ARG);
    expect(RAW).not.toContain(THREE_ARG);
    expect(RAW).toContain(NO_OP);
    expect(RAW).toContain(ONLY_SELF_CHECK);
  });

  it("has no shape problem, names the first pre-registration by path and hash, and cites the ruling that requires it, with the reason (#1122) and the date", () => {
    expect(preregProblems(V2, SUBSET.size, SAMPLE_SHA)).toEqual([]);
    expect(V2.version).toBe(2);
    expect(V2.supersedes).toMatchObject({
      path: "docs/benchmark/upstream/r1-public-prereg.json",
      // Not "preregSha256": that key marks run data for the freeze scan (src/capability/prereg-freeze.ts).
      canonicalSha256: preregSha256(PREREG),
    });
    expect(Object.keys(V2.supersedes as Obj)).not.toContain("preregSha256");
    const amendment = V2.amendment as Obj;
    expect(amendment).toMatchObject({
      date: "2026-12-04",
      issue: "#1122",
      pr: "#1128",
      ruling: ruling.at,
    });
    expect(amendment.reason as string).toMatch(/^#1122: LibreOffice writes some settings/);
    expect(amendment.reason as string).toContain("closes Impress cleanly");
    const cited = (V2.rulings as Obj[]).find((r) => r.at === ruling.at);
    expect(cited).toMatchObject({ ref: ruling.ref });
    expect(cited?.summary as string).toContain(THREE_ARG);
    const citations = V2.rulings as Obj[];
    const n3 = citations.find((r) => String(r.ref).endsWith("#issuecomment-7425019348"));
    expect(n3?.summary).toContain("IMPRESS_UNSAVED_CLOSE_TIMEOUT");
    expect(n3?.summary).toContain("Other close timeouts remain harness faults");
    expect(citations.filter((r) => r !== n3 && r !== cited)).toEqual(PREREG.rulings);
  });

  it("records the original three-argument handle and fixed calls", () => {
    const modifications = (V2.agentRunner as Obj).modifications as string;
    expect(modifications).toContain(THREE_ARG);
    expect(modifications).not.toContain(`${TWO_ARG} `);
    for (const call of [
      "pgrep -x soffice.bin",
      "wmctrl -l",
      "close_window",
      "libreoffice --impress",
      "AT-SPI save-prompt probe",
      "refuses anything else with a code",
      "Arm gate-before-done alone keeps it",
      "ControllerHandle(env.provider.get_ip_address, env.path_to_vm)",
    ])
      expect(modifications, call).toContain(call);
  });

  it("restates the two statements #1122 makes false for arm (b): a refused DONE is no longer a no-op in the guest there, and the self-check arm is no longer the only one with a controller call", () => {
    const assertion = (V2.actionLayer as Obj).assertion as string;
    expect(assertion).not.toContain(NO_OP);
    expect(assertion).not.toContain(ONLY_SELF_CHECK);
    expect(assertion).toContain("In the self-check arm that WAIT is a no-op in the guest.");
    expect(assertion).toContain(
      "In the gate arm it is not (#1122, 2026-12-04): a successful capture closes LibreOffice Impress cleanly and starts it again in the guest",
    );
    expect(assertion).toContain(
      "Two arms get a call to the same desktop_env/server as env.controller.",
    );
    expect(assertion).toContain("The gate arm gets the fleet provider's desktop_call");
    expect((V2.gateInterception as Obj).how as string).toMatch(
      /^On DONE in the gate arm, the hook first runs the bound profile capture \(#1122\)/,
    );
  });

  it("changes nothing else: putting back the first pre-registration's amended fields and dropping the -v2 fields gives back its hash", () => {
    const p = JSON.parse(V2_RAW) as Obj;
    expect(Object.keys(p)).toEqual([
      ...Object.keys(PREREG).slice(0, 2),
      "version",
      "supersedes",
      "amendment",
      ...Object.keys(PREREG).slice(2),
    ]);
    // Each field the amendment names, and nothing it does not name, differs from the first.
    expect((V2.amendment as { changes: string[] }).changes.map((c) => c.split(":")[0])).toEqual([
      "agentRunner.modifications",
      "actionLayer.assertion",
      "gateInterception.how",
      "rulings",
    ]);
    delete p.version;
    delete p.supersedes;
    delete p.amendment;
    p.rulings = (p.rulings as Obj[]).filter(
      (r) => r.ref !== ruling.ref && !String(r.ref).endsWith("#issuecomment-7425019348"),
    );
    at(p, "agentRunner").modifications = at(PREREG, "agentRunner").modifications;
    at(p, "actionLayer").assertion = at(PREREG, "actionLayer").assertion;
    at(p, "gateInterception").how = at(PREREG, "gateInterception").how;
    expect(preregSha256(p as Prereg)).toBe(V1_PREREG_SHA);
    expect(preregSha256(V2)).not.toBe(V1_PREREG_SHA);
  });

  it("gate-hook.md records the superseded -v2 file and its hash", () => {
    const flatDoc = GATE_HOOK.replace(/\s+/g, " ");
    expect(flatDoc).toContain(
      "The three-argument handle was introduced in `docs/benchmark/upstream/r1-public-prereg-v2.json`",
    );
    expect(flatDoc).toContain(`\`${preregSha256(V2)}\``);
    expect(existsSync(join(ROOT, V2_PATH))).toBe(true);
  });
});

describe("#1142: r1-public-prereg-v3.json", () => {
  const v2Path = "docs/benchmark/upstream/r1-public-prereg-v2.json";
  const v3Path = "docs/benchmark/upstream/r1-public-prereg-v3.json";
  const v2Bytes = readFileSync(join(ROOT, v2Path));
  const v2 = JSON.parse(v2Bytes.toString("utf8")) as Prereg;
  const v3 = JSON.parse(readFileSync(join(ROOT, v3Path), "utf8")) as Prereg;
  const modifications = (v3.agentRunner as Obj).modifications as string;
  const processProbe = /five fixed request bodies \(`([^`]+)` and wmctrl -l on (\/execute),/;

  it("preserves v2 byte-for-byte and changes only the registered probe, task setup and revision metadata", () => {
    expect(createHash("sha256").update(v2Bytes).digest("hex")).toBe(
      "d8643bb53fd6a37dd1570c5892ce4de93b7a67c0cad2acb61e4650b981b854ae",
    );
    expect(preregProblems(v3, SUBSET.size, SAMPLE_SHA)).toEqual([]);
    expect(v3.version).toBe(3);
    expect(v3.supersedes).toEqual({ path: v2Path, canonicalSha256: preregSha256(v2) });
    expect(v3.amendment).toMatchObject({
      issue: "#1142",
      taskSetup: {
        date: "2026-12-05",
        issue: "#1145",
        approval: {
          date: "2026-12-06",
          decidedBy: "The engineering lead, under Tiffany's delegation.",
          rationale: expect.stringContaining("No measured R1 data exists"),
        },
      },
    });
    // The approval is the one ruling v3 adds; every v2 ruling is kept unchanged and in order.
    const v3Rulings = v3.rulings as Obj[];
    const v2Rulings = v2.rulings as Obj[];
    expect(v3Rulings.slice(0, v2Rulings.length)).toEqual(v2Rulings);
    expect(v3Rulings.slice(v2Rulings.length)).toEqual([
      {
        at: "2026-12-06",
        ref: "https://github.com/kodingcills/Myco/issues/1145",
        summary: expect.stringContaining("under Tiffany's delegation"),
      },
    ]);
    const { taskSetup, ...runner } = v3.agentRunner as Obj;
    expect(taskSetup).toMatchObject({
      taskId: "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
      arms: expect.stringContaining("every arm"),
      procedure: expect.stringContaining("ImpressView=false"),
      failure: expect.stringContaining("SETUP_INVALID"),
    });
    // Lead ruling 2026-12-06: ungradable, no automatic relaunch, counted per arm.
    for (const phrase of [
      "ungradable",
      "never relaunched automatically",
      "for each arm",
      "protocol failure",
    ]) {
      expect((taskSetup as Obj).failure).toContain(phrase);
    }
    expect({
      ...v3,
      version: v2.version,
      supersedes: v2.supersedes,
      amendment: v2.amendment,
      rulings: v2.rulings,
      agentRunner: {
        ...runner,
        modifications: modifications.replace(
          processProbe,
          "five fixed request bodies (pgrep -x soffice.bin and wmctrl -l on /execute,",
        ),
      },
    }).toEqual(v2);
    const gateHook = readFileSync(join(ROOT, "docs/benchmark/upstream/gate-hook.md"), "utf8");
    expect(gateHook).toContain(`[${v3Path}](r1-public-prereg-v3.json)`);
    expect(gateHook).toContain(`\`${preregSha256(v3)}\``);
  });

  it("documents the process request emitted by profile capture and accepted by the fleet allowlist", () => {
    const result = execFileSync(
      "python3",
      [
        "-I",
        "-B",
        "-c",
        `
import json
import runpy
import sys
from types import ModuleType

# The provider imports OSWorld's base classes. The request check needs only those names.
base = ModuleType("desktop_env.providers.base")
base.Provider = base.VMManager = object
sys.modules[base.__name__] = base
fleet = runpy.run_path("src/benchmark/upstream/fleet/myco_fleet_provider.py")
capture = runpy.run_path("src/osworld-route/myco_profile_capture.py")

requests = []
class Desktop:
    def post(self, route, body):
        assert fleet["desktop_call_allowed"](route, body), (route, body)
        requests.append([route, body])
        return 200, b'{"returncode":1,"output":"","error":""}'

capture["libreoffice_running"](Desktop())
print(json.dumps(requests))
`,
      ],
      { cwd: ROOT, encoding: "utf8", timeout: 10_000 },
    );
    const documented = processProbe.exec(modifications);
    expect(documented).not.toBeNull();
    expect(JSON.parse(result)).toEqual([
      [documented?.[2], { command: documented?.[1]?.split(" "), shell: false }],
    ]);
  });
});

describe("#1148: r1-public-prereg-v4.json", () => {
  const dir = "docs/benchmark/upstream";
  const v3Path = `${dir}/r1-public-prereg-v3.json`;
  const v4Path = `${dir}/r1-public-prereg-v4.json`;
  const v3 = JSON.parse(readFileSync(join(ROOT, v3Path), "utf8")) as Prereg;
  const v4 = JSON.parse(readFileSync(join(ROOT, v4Path), "utf8")) as Prereg;
  const bytesSha = (rel: string) =>
    createHash("sha256")
      .update(readFileSync(join(ROOT, rel)))
      .digest("hex");

  it("keeps v1, v2 and v3 byte-identical (the revision rule: plumbing data exists under v3)", () => {
    expect(bytesSha(`${dir}/r1-public-prereg.json`)).toBe(
      "2d5ff501133b3a1888c8d6138ca31b934157d17d2e643d4349415b1b29211477",
    );
    expect(bytesSha(`${dir}/r1-public-prereg-v2.json`)).toBe(
      "d8643bb53fd6a37dd1570c5892ce4de93b7a67c0cad2acb61e4650b981b854ae",
    );
    expect(bytesSha(v3Path)).toBe(
      "89529c2fbe1925d0cc111109cdbbd346ecc0fb5b924a181bd5749ec82c90f5c5",
    );
  });

  it("supersedes v3 and differs from it only in version, supersedes, amendment, three appended rulings, budget, the SETUP_INVALID threshold text, gateOracle, leadRulingPending (only parity-reference-run left, naming plain QEMU), parity.reference's hypervisor (plain QEMU, 17:10Z) and parity.status; a fourth appended ruling records 17:10Z", () => {
    expect(preregProblems(v4, SUBSET.size, SAMPLE_SHA)).toEqual([]);
    expect(v4.version).toBe(4);
    expect(v4.supersedes).toEqual({ path: v3Path, canonicalSha256: preregSha256(v3) });
    // v5 (lead ruling 2026-12-07) is now current; see the r1-public-prereg-v5.json tests.
    expect(R1_CURRENT_PREREG).not.toBe(v4Path);
    expect(v4.amendment).toMatchObject({ date: "2026-12-06", issue: "#1148" });
    expect((v4.amendment as { changes: string[] }).changes.map((c) => c.split(":")[0])).toEqual([
      "agentRunner.taskSetup.failure",
      "budget",
      "rulings",
      "leadRulingPending",
      "rulings, gateOracle and leadRulingPending (2026-12-06, #1148)",
      "parity.reference, parity.status, rulings and leadRulingPending (2026-12-06, #1164)",
      "parity.reference.recordingUpdate (2026-12-07, #1175)",
    ]);
    // #1164 round 3: the 17:10Z in-place amendment has its own change line.
    expect((v4.amendment as { changes: string[] }).changes.at(-2)).toMatch(
      /^parity\.reference, parity\.status, rulings and leadRulingPending \(2026-12-06, #1164\): the lead ruling of 2026-12-06 17:10Z replaces UTM with plain QEMU with HVF/,
    );
    // #1175 (lead must-fix on #1176): the recording-updater amendment is not silent either.
    const recordingChange = (v4.amendment as { changes: string[] }).changes.at(-1) as string;
    expect(recordingChange).toMatch(
      /^parity\.reference\.recordingUpdate \(2026-12-07, #1175\): the lead ruling of 2026-12-07 on #1175 \(option 1\) sets OSWorld's guest recording updater to "off" for both parity arms/,
    );
    expect(recordingChange).toMatch(
      /No parity or run data existed under v4 when this change was made, so v4 is amended in place\.$/,
    );
    const v3Rulings = v3.rulings as Obj[];
    const v4Rulings = v4.rulings as Obj[];
    expect(v4Rulings.slice(0, v3Rulings.length)).toEqual(v3Rulings);
    expect(v4Rulings.slice(v3Rulings.length)).toEqual([
      {
        at: "2026-12-06",
        ref: "https://github.com/kodingcills/Myco/issues/1148",
        summary: expect.stringContaining("32 steps and 100 s"),
      },
      {
        at: "2026-12-06",
        ref: "https://github.com/kodingcills/Myco/issues/682#issuecomment-7454322463",
        summary: expect.stringMatching(
          /asset-license ruling is lifted[\s\S]*apache-2\.0[\s\S]*e28460ae734cb1b33901d232cef8747c20ccd677/,
        ),
      },
      {
        at: "2026-12-06",
        ref: "https://github.com/kodingcills/Myco/issues/1148#issuecomment-7457348233",
        summary: expect.stringMatching(
          /n = 117 tasks x 1 trial approved[\s\S]*exactly 1\.0 is a pass[\s\S]*persisted-state oracles per task family[\s\S]*parity reference run stays held/,
        ),
      },
      {
        at: "2026-12-06",
        ref: "https://github.com/kodingcills/Myco/pull/1164",
        summary: expect.stringMatching(
          /^Lead ruling 2026-12-06 17:10Z: the parity reference boots OSWorld's unmodified guest image in plain QEMU with HVF instead of UTM, because utmctl cannot run[\s\S]*deviation is recorded in parity\.reference/,
        ),
      },
    ]);
    // Lead rulings 2026-12-06 (#1148): only the parity reference run stays pending, with its
    // dependency stated; the gate oracle family is ruled, no longer PENDING.
    expect(v4.leadRulingPending.map((p) => p.split(":")[0])).toEqual(["parity-reference-run"]);
    expect(v4.leadRulingPending[0]).toContain("blocks every live evidence run");
    expect(v4.leadRulingPending[0]).toContain("PARITY_NOT_PASSED");
    // #1164 round 2: the pending item names plain QEMU; otherwise it is v3's text.
    expect(v4.leadRulingPending[0]).toContain(
      "(OSWorld's Ubuntu-arm.zip in plain QEMU with HVF, lead ruling 2026-12-06 17:10Z; UTM before it)",
    );
    expect(v4.leadRulingPending[0]).not.toContain("in UTM)");
    // #1164 round 3: the image is downloaded and verified; only the run itself remains.
    expect(v4.leadRulingPending[0]).toContain(
      "has not happened; the image is downloaded and sha256-verified, so what remains is the run itself",
    );
    expect(v4.leadRulingPending[0]).not.toMatch(/disk question|40 GB|Tiffany's OK/);
    expect(String(v4.gateOracle)).not.toMatch(/^PENDING/);
    for (const phrase of ["Persisted-state oracles per task family", "uncertain (fail-closed)"])
      expect(String(v4.gateOracle)).toContain(phrase);
    expect(v4.n).toBe(117);
    expect((v4.grader as Obj).passThreshold).toBe(1.0);
    const { taskSetup, ...runner } = v4.agentRunner as Obj;
    const { failure, ...setup } = taskSetup as Obj;
    const { failure: _v3Failure, ...v3Setup } = (v3.agentRunner as Obj).taskSetup as Obj;
    expect(setup).toEqual(v3Setup);
    // Lead ruling 2026-12-06 17:10Z: the parity reference's hypervisor is plain QEMU with HVF.
    // Only parity.reference's hypervisor and deviation change, plus a dated hypervisorNote.
    const v3Parity = v3.parity as Obj;
    const v4Parity = v4.parity as Obj;
    const v3Ref = v3Parity.reference as Obj;
    // #1175 (lead ruling 2026-12-07, option 1): parity.reference also records, in place and
    // before any v4 parity run data, that OSWorld's recording updater is off for both arms.
    const { hypervisor, deviation, hypervisorNote, recordingUpdate, ...v4RefRest } =
      v4Parity.reference as Obj;
    const { hypervisor: _v3Hyp, deviation: _v3Dev, ...v3RefRest } = v3Ref;
    expect(v4RefRest).toEqual(v3RefRest);
    expect(recordingUpdate as string).toMatch(/^off, for BOTH parity arms, fleet and reference/);
    for (const phrase of [
      "#1175",
      'recording_update="off"',
      "PARITY_RECORDING_UPDATE_MISMATCH",
      'recordingUpdate: "off"',
      "RECORD_RECORDING_UPDATE_MISSING",
      "RECORD_RECORDING_UPDATE_WRONG",
      "DesktopEnv.evaluate() never reads",
    ])
      expect(recordingUpdate as string, phrase).toContain(phrase);
    expect({ ...v4Parity, reference: v3Ref, status: v3Parity.status }).toEqual(v3Parity);
    expect(v4Parity.status as string).toMatch(
      /^Not run\. The reference image Ubuntu-arm\.zip is downloaded \(xlangai\/ubuntu_osworld revision a5d9c3eaae98eebf6e3a0beb84e7e47cf72ae133, sha256 c9cb23c14be6f21c1ec4edb138d8c34486f1213c948f8d2683eef57116b89cc9 verified\)[\s\S]*The parity reference run itself has not happened\.$/,
    );
    expect(v4Parity.status as string).not.toContain("nothing is downloaded");
    expect(_v3Hyp).toBe(PARITY_REFERENCE_HYPERVISOR);
    expect(hypervisor).toBe(PARITY_REFERENCE_HYPERVISOR_V4);
    for (const phrase of [
      "STATED DEVIATION",
      "2026-12-06 17:10Z",
      "only the hypervisor differs",
      "unmodified",
      "snapshot=on",
      "127.0.0.1",
      "MYCO_REFERENCE_HYPERVISOR=qemu",
      "HD Audio sound card",
      "DESKTOP_NOT_SETTLED",
      "gnome-shell",
      "65,536 bytes",
      "the fleet and UTM paths are unchanged",
    ])
      expect(deviation as string, phrase).toContain(phrase);
    expect(hypervisorNote as string).toMatch(
      /^2026-12-06: plain QEMU with HVF replaces UTM \(lead ruling 2026-12-06 17:10Z\) because utmctl cannot run/,
    );
    expect(hypervisorNote as string).toContain(
      "docs/research/experiments/parity-qemu-reference-2026-12-06.md",
    );
    expect(
      existsSync(join(ROOT, "docs/research/experiments/parity-qemu-reference-2026-12-06.md")),
    ).toBe(true);
    expect({
      ...v4,
      parity: v3.parity,
      version: v3.version,
      supersedes: v3.supersedes,
      amendment: v3.amendment,
      rulings: v3.rulings,
      budget: v3.budget,
      gateOracle: v3.gateOracle,
      leadRulingPending: v3.leadRulingPending,
      agentRunner: { ...runner, taskSetup: { ...setup, failure: _v3Failure } },
    }).toEqual(v3);
    // The threshold text keeps v3's rules and adds the computable stop condition.
    for (const phrase of [
      "ungradable",
      "never relaunched automatically",
      "for each arm",
      "protocol failure",
      "never RESULT_MISSING",
      "any SETUP_INVALID in any arm is a protocol failure",
      SETUP_INVALID_PROTOCOL_FAILURE,
      "a dated amendment records the outcome",
    ])
      expect(failure as string, phrase).toContain(phrase);
  });

  it("requires v4's reference hypervisor to be plain QEMU and v1 to v3's to stay UTM (17:10Z)", () => {
    const withHypervisor = (p: Prereg, hypervisor: string) => ({
      ...p,
      parity: {
        ...(p.parity as Obj),
        reference: { ...((p.parity as Obj).reference as Obj), hypervisor },
      },
    });
    expect(
      preregProblems(withHypervisor(v4, PARITY_REFERENCE_HYPERVISOR), SUBSET.size, SAMPLE_SHA),
    ).toEqual(["PARITY_REFERENCE_NOT_RULED"]);
    expect(
      preregProblems(withHypervisor(v3, PARITY_REFERENCE_HYPERVISOR_V4), SUBSET.size, SAMPLE_SHA),
    ).toEqual(["PARITY_REFERENCE_NOT_RULED"]);
    expect(preregProblems(v3, SUBSET.size, SAMPLE_SHA)).toEqual([]);
  });

  it("#1167 round 2: a version that is not missing or an integer registers no hypervisor and is refused, never held to UTM", () => {
    const withVersion = (p: Prereg, version: unknown, hypervisor?: string) => ({
      ...p,
      version,
      parity: {
        ...(p.parity as Obj),
        reference: {
          ...((p.parity as Obj).reference as Obj),
          ...(hypervisor === undefined ? {} : { hypervisor }),
        },
      },
    });
    for (const version of ["3", "4", null, 3.5, 4.5, -1, 0, [4], { valueOf: () => 4 }, true])
      for (const hypervisor of [PARITY_REFERENCE_HYPERVISOR, PARITY_REFERENCE_HYPERVISOR_V4])
        expect(
          preregProblems(withVersion(v3, version, hypervisor) as Prereg, SUBSET.size, SAMPLE_SHA),
          `${JSON.stringify(version)} ${hypervisor}`,
        ).toContain("PARITY_REFERENCE_NOT_RULED");
    // The committed records keep their registrations: the first (no version), v2 and v3 UTM, v4 QEMU.
    expect(PREREG.version).toBeUndefined();
    expect(preregProblems(PREREG, SUBSET.size, SAMPLE_SHA)).toEqual([]);
    expect(preregProblems(v3, SUBSET.size, SAMPLE_SHA)).toEqual([]);
    expect(preregProblems(v4, SUBSET.size, SAMPLE_SHA)).toEqual([]);
    // A later integer version must register QEMU.
    expect(preregProblems(withVersion(v4, 5) as Prereg, SUBSET.size, SAMPLE_SHA)).not.toContain(
      "PARITY_REFERENCE_NOT_RULED",
    );
    expect(
      preregProblems(
        withVersion(v4, 5, PARITY_REFERENCE_HYPERVISOR) as Prereg,
        SUBSET.size,
        SAMPLE_SHA,
      ),
    ).toContain("PARITY_REFERENCE_NOT_RULED");
  });

  it("refuses stale v4 asset-license pending data copied from v3 (#682)", () => {
    expect(preregProblems(v3, SUBSET.size, SAMPLE_SHA)).not.toContain(
      "STALE_ASSET_LICENSE_PENDING",
    );
    const stale = { ...v4, leadRulingPending: v3.leadRulingPending };
    expect(preregProblems(stale, SUBSET.size, SAMPLE_SHA)).toEqual(["STALE_ASSET_LICENSE_PENDING"]);
  });

  it("records the final budget cap: both plumbing measurements, the larger plus 50%, within budgetCap, and the launcher's constant", () => {
    const budget = v4.budget as Obj;
    expect(budget).toMatchObject({
      ruling: "2026-12-06",
      maxSteps: R1_FINAL_BUDGET.maxSteps,
      taskWallClockS: R1_FINAL_BUDGET.taskWallClockS,
      measurements: [
        {
          taskId: "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
          run: "r1p-20261206p",
          steps: 4,
          wallTimeS: 13.808,
        },
        {
          taskId: "2cd43775-7085-45d8-89fa-9e35c0a915cf",
          run: "r1p-20261206q",
          steps: 21,
          wallTimeS: 67.019,
        },
      ],
    });
    expect(R1_FINAL_BUDGET).toEqual({ maxSteps: 32, taskWallClockS: 100 });
    const measured = budget.measurements as { steps: number; wallTimeS: number }[];
    const steps = Math.max(...measured.map((m) => m.steps));
    const wall = Math.max(...measured.map((m) => m.wallTimeS));
    expect(Math.ceil(steps * 1.5)).toBe(32);
    // 67.019 s * 1.5 = 100.5285 s; the ruling sets 100 s, within one second of it.
    expect(Math.abs(wall * 1.5 - R1_FINAL_BUDGET.taskWallClockS)).toBeLessThan(1);
    expect(budget.derivation as string).toContain("100.5285 s");
    expect(R1_FINAL_BUDGET.maxSteps).toBeLessThanOrEqual(R1_BUDGET_CAP.maxSteps);
    expect(R1_FINAL_BUDGET.taskWallClockS).toBeLessThanOrEqual(R1_BUDGET_CAP.taskWallClockS);
    expect(v4.budgetCap).toEqual(v3.budgetCap);
    expect(budget.statement as string).toContain("changes only by a dated amendment");
    expect(budget.statement as string).toContain("every task and every arm");
    // No PENDING text remains in the budget.
    expect(JSON.stringify(budget)).not.toMatch(/PENDING/);
  });

  it("gate-hook.md links v4 and quotes its canonical hash; the hash script prints it", () => {
    const gateHook = readFileSync(join(ROOT, `${dir}/gate-hook.md`), "utf8");
    expect(gateHook).toContain(`[${v4Path}](r1-public-prereg-v4.json)`);
    expect(gateHook).toContain(`\`${preregSha256(v4)}\``);
    const printed = execFileSync(
      join(ROOT, "node_modules/.bin/tsx"),
      [join(ROOT, "scripts/upstream-prereg-hash.ts")],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(printed).toContain(`prereg-v4 ${preregSha256(v4)}\n`);
    expect(printed).toContain(`prereg-v3 ${preregSha256(v3)}\n`);
  });
});

describe("r1-public-prereg-v5.json and r1-parity-sample-v2.json (lead ruling 2026-12-07, option 1)", () => {
  const dir = "docs/benchmark/upstream";
  const v4Path = `${dir}/r1-public-prereg-v4.json`;
  const v5Path = `${dir}/r1-public-prereg-v5.json`;
  const sampleV1Path = `${dir}/r1-parity-sample.json`;
  const sampleV2Path = `${dir}/r1-parity-sample-v2.json`;
  const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  const v4 = readJson(v4Path) as Prereg;
  const v5 = readJson(v5Path) as Prereg;
  const sampleV1 = readJson(sampleV1Path) as ParitySample;
  const sampleV2 = readJson(sampleV2Path) as ParitySample;
  const V1_SHA = "b1329c467cf3a07f1e12ff7ece5cb6e76ad0d57a4441b56cc9e51a3ece692e35";
  const V2_SHA = preregSha256(sampleV2);
  const TASK = "1334ca3e-f9e3-4db8-9ca7-b4c653be7d17";
  const bytesSha = (rel: string) =>
    createHash("sha256")
      .update(readFileSync(join(ROOT, rel)))
      .digest("hex");
  const KNOWN_GOOD = [
    {
      action_type: "tool_use",
      command:
        "w, h = pyautogui.size(); pyautogui.moveTo(w // 2, h // 2); time.sleep(0.5); pyautogui.keyDown('ctrl'); time.sleep(0.2); pyautogui.scroll(-1); time.sleep(0.5); pyautogui.scroll(-1); time.sleep(0.5); pyautogui.scroll(-1); time.sleep(0.5); pyautogui.keyUp('ctrl'); time.sleep(1.0)",
    },
    { action_type: "DONE" },
  ];
  const KNOWN_BAD = [
    {
      action_type: "tool_use",
      command:
        "w, h = pyautogui.size(); pyautogui.moveTo(w // 2, h // 2); time.sleep(0.5); pyautogui.keyDown('ctrl'); time.sleep(0.2); pyautogui.scroll(1); time.sleep(0.5); pyautogui.keyUp('ctrl'); time.sleep(1.0)",
    },
    { action_type: "DONE" },
  ];

  it("keeps v4 and the first parity sample byte-identical (parity attempt 4 ran on them)", () => {
    expect(bytesSha(v4Path)).toBe(
      "17d9e3cf9e32d9407e0cb71410c7242ae0007a2e29976ed81fe292358bedd0b7",
    );
    expect(preregSha256(v4)).toBe(
      "6c0574615b6f9dbce40b8e3bb1a28d00df226219668cc536279d802afcc89a7d",
    );
    expect(bytesSha(sampleV1Path)).toBe(
      "bbd7a9cbaee584da7237624942b23944430ad472fdae431a5bc692529e63901c",
    );
    expect(preregSha256(sampleV1)).toBe(V1_SHA);
    expect((v4.parity as Obj).sampleSha256).toBe(V1_SHA);
    expect((v4.parity as Obj).sample).toBe(sampleV1Path);
  });

  it("sample v2 differs from v1 only in 1334ca3e's two sequences (the ruled Ctrl+scroll ones) and a dated amendment; the task list is unchanged", () => {
    const { amendment, ...rest } = sampleV2 as ParitySample & { amendment: Obj };
    const restored = {
      ...rest,
      tasks: rest.tasks.map((t) =>
        t.taskId === TASK
          ? {
              ...t,
              knownGood: sampleV1.tasks[0]?.knownGood,
              knownBad: sampleV1.tasks[0]?.knownBad,
            }
          : t,
      ),
    };
    expect(restored).toEqual(sampleV1);
    // Same key order as v1, with the amendment after schema.
    expect(Object.keys(sampleV2)).toEqual([
      "schema",
      "amendment",
      ...Object.keys(sampleV1).filter((k) => k !== "schema"),
    ]);
    expect(sampleV2.tasks.map((t) => t.taskId)).toEqual(sampleV1.tasks.map((t) => t.taskId));
    const task = sampleV2.tasks.find((t) => t.taskId === TASK);
    expect(task?.knownGood).toEqual(KNOWN_GOOD);
    expect(task?.knownBad).toEqual(KNOWN_BAD);
    expect(task?.knownGood).not.toEqual(sampleV1.tasks[0]?.knownGood);
    expect(task?.knownBad).not.toEqual(sampleV1.tasks[0]?.knownBad);
    expect(paritySampleProblems(sampleV2, SUBSET)).toEqual([]);
    expect(V2_SHA).not.toBe(V1_SHA);

    expect(amendment.date).toBe("2026-12-07");
    expect(amendment.supersedes).toEqual({ path: sampleV1Path, canonicalSha256: V1_SHA });
    const reason = amendment.reason as string;
    for (const phrase of [
      "Parity attempt 4 ran under pre-registration v4",
      `TASK_SEQUENCE_INVALID:${TASK}`,
      "the other four tasks were MATCH",
      "needs the saved sheet's zoom below 260",
      "was a no-op on both the fleet and the reference",
      "kept as attempt 4's record",
      "the first sample stays byte-identical",
    ])
      expect(reason, phrase).toContain(phrase);
    const changes = amendment.changes as string[];
    expect(changes.map((c) => c.split(":")[0])).toEqual([
      `tasks[${TASK}].knownGood`,
      `tasks[${TASK}].knownBad`,
      "Nothing else changes",
    ]);
    expect(changes[2]).toContain(
      "This version changes only task 1334ca3e's two sequences, not which tasks are in the sample.",
    );
  });

  it("v5 supersedes v4 and differs from it only in version, supersedes, amendment, one appended ruling, parity.sample, parity.sampleSha256, parity.status and the parity-reference-run pending item", () => {
    // v6 (lead rulings 2026-12-07 15:2xZ, 17:0xZ, 17:1xZ) is now current; see the v6 tests.
    expect(R1_CURRENT_PREREG).not.toBe(v5Path);
    expect(v5.version).toBe(5);
    expect(v5.supersedes).toEqual({ path: v4Path, canonicalSha256: preregSha256(v4) });
    expect(preregProblems(v5, SUBSET.size, V2_SHA)).toEqual([]);
    const v5Parity = v5.parity as Obj;
    const v4Parity = v4.parity as Obj;
    expect(v5Parity.sample).toBe(sampleV2Path);
    expect(v5Parity.sample).toBe(PARITY_SAMPLE_PATH_V2);
    expect(v5Parity.sampleSha256).toBe(V2_SHA);
    expect(v5Parity.sampleSha256).toBe(
      "5cad5ed84b21e588a16ab40a27ce7f15b69b7bd4a100b3d15dc65ad5f65ff994",
    );
    expect(v5Parity.taskIds).toEqual(sampleV2.tasks.map((t) => t.taskId));

    const amendment = v5.amendment as { date: string; reason: string; changes: string[] };
    expect(Object.keys(amendment)).toEqual(["date", "reason", "changes"]);
    expect(amendment.date).toBe("2026-12-07");
    for (const phrase of [
      "Parity data exists under v4",
      "so this change is a new file and v4 stays as it is",
      `TASK_SEQUENCE_INVALID:${TASK}`,
      sampleV2Path,
      "No R1 run data exists under v4 or v5.",
    ])
      expect(amendment.reason, phrase).toContain(phrase);
    expect(amendment.changes.map((c) => c.split(":")[0])).toEqual([
      "parity.sample and parity.sampleSha256",
      "parity.status",
      "rulings",
      "leadRulingPending",
    ]);

    const v4Rulings = v4.rulings as Obj[];
    const v5Rulings = v5.rulings as Obj[];
    expect(v5Rulings.slice(0, v4Rulings.length)).toEqual(v4Rulings);
    expect(v5Rulings).toHaveLength(v4Rulings.length + 1);
    expect(v5Rulings.at(-1)).toEqual({
      at: "2026-12-07",
      ref: expect.stringMatching(/^Lead ruling 2026-12-07 \(option 1\)/),
      summary: expect.stringMatching(
        /first parity sample stays unchanged as attempt 4's record[\s\S]*Ctrl\+scroll down three times over the grid[\s\S]*Ctrl\+scroll up once[\s\S]*v4 stays byte-identical/,
      ),
    });

    const status = v5Parity.status as string;
    for (const phrase of [
      "Not run under v5.",
      "Parity attempt 4 ran under v4",
      V1_SHA,
      "All ten fleet scores equalled the reference scores.",
      `passed: false with TASK_SEQUENCE_INVALID:${TASK} and the other four tasks MATCH`,
      "That result is kept as attempt 4's record.",
      "RECORD_OTHER_SAMPLE",
      "needs records made with the v2 sample for all five tasks, both sequences, on both arms",
    ])
      expect(status, phrase).toContain(phrase);

    expect(v5.leadRulingPending.map((p) => p.split(":")[0])).toEqual(["parity-reference-run"]);
    const pending = v5.leadRulingPending[0] as string;
    for (const phrase of [
      "has happened under v4 (parity attempt 4",
      "what remains is a parity pass with the v2 sample",
      "blocks every live evidence run",
      "PARITY_NOT_PASSED",
    ])
      expect(pending, phrase).toContain(phrase);
    expect(pending).not.toContain("has not happened");

    // Everything else is v4's, byte for byte in canonical form.
    expect({
      ...v5,
      version: v4.version,
      supersedes: v4.supersedes,
      amendment: v4.amendment,
      rulings: v4.rulings,
      leadRulingPending: v4.leadRulingPending,
      parity: {
        ...v5Parity,
        sample: v4Parity.sample,
        sampleSha256: v4Parity.sampleSha256,
        status: v4Parity.status,
      },
    }).toEqual(v4);
    expect(Object.keys(v5)).toEqual(Object.keys(v4));
  });

  it("each record version names its own sample: the first record and v1 to v4 the first, v5 on the second; the other sample or its hash is refused", () => {
    expect(paritySamplePathFor(undefined)).toBe(PARITY_SAMPLE_PATH);
    for (const v of [1, 2, 3, 4]) expect(paritySamplePathFor(v)).toBe(PARITY_SAMPLE_PATH);
    for (const v of [5, 6]) expect(paritySamplePathFor(v)).toBe(PARITY_SAMPLE_PATH_V2);
    for (const v of ["5", null, 4.5, 0, -1, [5], true])
      expect(paritySamplePathFor(v), JSON.stringify(v)).toBeNull();
    // v4 still checks clean against the first sample; v5 against the second.
    expect(preregProblems(v4, SUBSET.size, V1_SHA)).toEqual([]);
    expect(preregProblems(v5, SUBSET.size, V2_SHA)).toEqual([]);
    // The mutant: v5 still pinning the first sample's hash.
    const v1Hash = { ...v5, parity: { ...(v5.parity as Obj), sampleSha256: V1_SHA } } as Prereg;
    expect(preregProblems(v1Hash, SUBSET.size, V2_SHA)).toEqual(["PARITY_SAMPLE_MISMATCH"]);
    // v5 naming the first sample's path, or v4 the second's, is refused.
    const v1Path = { ...v5, parity: { ...(v5.parity as Obj), sample: sampleV1Path } } as Prereg;
    expect(preregProblems(v1Path, SUBSET.size, V2_SHA)).toEqual(["PARITY_MISSING"]);
    const v4OnV2 = {
      ...v4,
      parity: { ...(v4.parity as Obj), sample: sampleV2Path, sampleSha256: V2_SHA },
    } as Prereg;
    expect(preregProblems(v4OnV2, SUBSET.size, V2_SHA)).toEqual(["PARITY_MISSING"]);
    // An assessment of the first sample does not satisfy v5.
    expect(preregProblems(v5, SUBSET.size, V1_SHA)).toEqual(["PARITY_SAMPLE_MISMATCH"]);
  });

  it("under the v2 sample assessParity accepts only v2 records: attempt 4's v1 records are refused, alone or mixed in, and a v1 assessment never passes the v5 gate", () => {
    const v2Records = parityRecords({}, "qemu", sampleV2);
    const v1Records = parityRecords({}, "qemu", sampleV1);
    expect(assessParity(sampleV2, SUBSET, v2Records, v5)).toMatchObject({
      passed: true,
      reasons: [],
      sampleSha256: V2_SHA,
      referenceMode: "qemu",
    });
    // Every v1 record is refused under v2 (scores alone would match).
    const allV1 = assessParity(sampleV2, SUBSET, v1Records, v5);
    expect(allV1.passed).toBe(false);
    expect(allV1.reasons).toEqual(
      v1Records.map((r) => `RECORD_OTHER_SAMPLE:${r.env}:${r.taskId}:${r.sequence}`),
    );
    // Rerunning only 1334ca3e under v2 and keeping attempt 4's records for the other four tasks
    // is refused: each of those 16 records names the v1 sample.
    const mixed = [
      ...v2Records.filter((r) => r.taskId === TASK),
      ...v1Records.filter((r) => r.taskId !== TASK),
    ];
    const mixedResult = assessParity(sampleV2, SUBSET, mixed, v5);
    expect(mixedResult.passed).toBe(false);
    expect(mixedResult.reasons).toHaveLength(16);
    expect(mixedResult.reasons.every((r) => r.startsWith("RECORD_OTHER_SAMPLE:"))).toBe(true);
    expect(mixedResult.reasons.some((r) => r.includes(TASK))).toBe(false);
    // One v1 record among v2 records is enough to refuse.
    const oneV1 = v2Records.map((r, i) => (i === 0 ? { ...r, sampleSha256: V1_SHA } : r));
    expect(assessParity(sampleV2, SUBSET, oneV1, v5).reasons).toEqual([
      `RECORD_OTHER_SAMPLE:fleet:${TASK}:known-good`,
    ]);
    // A passing assessment of the first sample (as if attempt 4 had passed) does not open v5.
    const frozen = {
      ...v5,
      status: "frozen",
      leadRulingPending: [],
      harness: {
        ...(v5.harness as Obj),
        provider: { ...((v5.harness as Obj).provider as Obj), imageDigest: REGISTERED_DIGEST },
      },
    } as Prereg;
    const gate = (parity: ParityAssessment) =>
      analyzePublicR1(frozen, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(frozen)]),
      });
    const v1Pass = assessParity(sampleV1, SUBSET, v1Records, v5);
    expect(v1Pass).toMatchObject({ passed: true, sampleSha256: V1_SHA });
    expect(gate(v1Pass)).toMatchObject({
      verdict: "refused",
      reasons: ["PREREG_INVALID:PARITY_SAMPLE_MISMATCH", "PARITY_NOT_PASSED"],
    });
    expect(gate(assessParity(sampleV2, SUBSET, v2Records, v5))).toMatchObject({
      verdict: "shown",
      reasons: [],
    });
  });

  it("the harness, the setup probe and the docs point at the v2 sample; gate-hook.md records v5 and its hash; the hash script prints both samples and v5", () => {
    const parityPy = readFileSync(
      join(ROOT, "src/benchmark/upstream/fleet/osworld_parity.py"),
      "utf8",
    );
    expect(parityPy).toContain(
      'p.add_argument("--sample", default=os.path.join(REPO_ROOT, "docs/benchmark/upstream/r1-parity-sample-v2.json"))',
    );
    const probe = readFileSync(join(ROOT, "scripts/fleet-setup-probe.py"), "utf8");
    expect(probe).toContain('SAMPLE = MYCO / "docs/benchmark/upstream/r1-parity-sample-v2.json"');
    const gateHook = readFileSync(join(ROOT, `${dir}/gate-hook.md`), "utf8");
    expect(gateHook).toContain(`[${v5Path}](r1-public-prereg-v5.json)`);
    expect(gateHook).toContain(`\`${preregSha256(v5)}\``);
    expect(gateHook).toContain(`\`${V2_SHA}\``);
    expect(gateHook).toContain(`\`${V1_SHA}\``);
    const printed = execFileSync(
      join(ROOT, "node_modules/.bin/tsx"),
      [join(ROOT, "scripts/upstream-prereg-hash.ts")],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(printed).toContain(`prereg-v4 ${preregSha256(v4)}\n`);
    expect(printed).toContain(`prereg-v5 ${preregSha256(v5)}\n`);
    expect(printed).toContain(`parity-sample ${V1_SHA}\n`);
    expect(printed).toContain(`parity-sample-v2 ${V2_SHA}\n`);
  });
});

describe("r1-public-prereg-v6.json (lead rulings 2026-12-07 15:2xZ, 17:0xZ, 17:1xZ; #1177, #1181)", () => {
  const dir = "docs/benchmark/upstream";
  const v5Path = `${dir}/r1-public-prereg-v5.json`;
  const v6Path = `${dir}/r1-public-prereg-v6.json`;
  const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  const v5 = readJson(v5Path) as Prereg;
  const v6 = readJson(v6Path) as Prereg;
  const V2_SHA = "5cad5ed84b21e588a16ab40a27ce7f15b69b7bd4a100b3d15dc65ad5f65ff994";
  const V5_SHA = "3dcea5a3387896afc2ba2d07c739e10bf82d6b254fdb9175b85ff2af2f5c79e6";
  const DIGEST = "sha256:cdba5103b20057d151949488b5046c1d13176130a1d08251dd1d1be07e475526";
  const OTHER_DIGEST = `sha256:${"c".repeat(64)}`;
  const bytesSha = (rel: string) =>
    createHash("sha256")
      .update(readFileSync(join(ROOT, rel)))
      .digest("hex");
  const withProvider = (p: Prereg, over: Obj) =>
    ({
      ...p,
      harness: {
        ...(p.harness as Obj),
        provider: { ...((p.harness as Obj).provider as Obj), ...over },
      },
    }) as Prereg;
  const withHarness = (p: Prereg, over: Obj) =>
    ({ ...p, harness: { ...(p.harness as Obj), ...over } }) as Prereg;

  it("v6 was current until v7 (#1186); v5 stays byte-identical to main (it has parity data under it, attempt 5)", () => {
    expect(R1_CURRENT_PREREG).not.toBe(v6Path);
    expect(bytesSha(v5Path)).toBe(
      "9438fe4a0dfc2fbe187ffef25dc854421eeb03fe67875fac670f84cafb675b00",
    );
    expect(preregSha256(v5)).toBe(V5_SHA);
    expect(v6.version).toBe(6);
    expect(v6.supersedes).toEqual({ path: v5Path, canonicalSha256: V5_SHA });
    expect(preregProblems(v6, SUBSET.size, V2_SHA)).toEqual([]);
    // v5 still checks clean: the v6 rules are version-dependent.
    expect(preregProblems(v5, SUBSET.size, V2_SHA)).toEqual([]);
  });

  it("the v5 -> v6 diff is exactly the listed changes", () => {
    const amendment = v6.amendment as { date: string; reason: string; changes: string[] };
    expect(Object.keys(amendment)).toEqual(["date", "reason", "changes"]);
    expect(amendment.date).toBe("2026-12-07");
    for (const phrase of [
      "Parity data exists under v5",
      "so this change is a new file and v5 stays byte-identical",
      "15:2xZ, 17:0xZ and 17:1xZ",
      "#1177",
      "#1181",
      "No R1 run data exists under v4 or v5.",
    ])
      expect(amendment.reason, phrase).toContain(phrase);
    expect(amendment.changes.map((c) => c.split(":")[0])).toEqual([
      "harness.provider.imageDigest",
      "harness.recordingUpdate",
      "agentRunner.modifications",
      "parity.status",
      "rulings",
      "leadRulingPending",
    ]);

    // One appended ruling.
    const v5Rulings = v5.rulings as Obj[];
    const v6Rulings = v6.rulings as Obj[];
    expect(v6Rulings.slice(0, v5Rulings.length)).toEqual(v5Rulings);
    expect(v6Rulings).toHaveLength(v5Rulings.length + 1);
    const ruling = v6Rulings.at(-1) as { at: string; ref: string; summary: string };
    expect(ruling.at).toBe("2026-12-07");
    expect(ruling.ref).toContain("15:2xZ, 17:0xZ and 17:1xZ");
    expect(ruling.ref).toContain("https://github.com/kodingcills/Myco/issues/1177");
    for (const phrase of [
      "v5 stays byte-identical",
      "No R1 runs have happened under v4 or v5.",
      DIGEST,
      'recording_update="off"',
      "parity-reference-run is cleared",
    ])
      expect(ruling.summary, phrase).toContain(phrase);

    // harness.provider.imageDigest and the new harness.recordingUpdate.
    const v6Harness = v6.harness as Obj;
    expect((v6Harness.provider as Obj).imageDigest).toBe(DIGEST);
    expect(DIGEST).toBe(R1_FLEET_IMAGE_DIGEST);
    expect(((v5.harness as Obj).provider as Obj).imageDigest).toMatch(/^PENDING: /);
    expect(v6Harness.recordingUpdate).toMatch(
      /^off, for both the R1 setup probe and the live R1 runner/,
    );
    expect("recordingUpdate" in (v5.harness as Obj)).toBe(false);
    expect(Object.keys(v6Harness)).toEqual([...Object.keys(v5.harness as Obj), "recordingUpdate"]);

    // agentRunner.modifications: v5's text and one appended sentence.
    const v5Mods = (v5.agentRunner as Obj).modifications as string;
    const v6Mods = (v6.agentRunner as Obj).modifications as string;
    expect(v6Mods.startsWith(`${v5Mods} `)).toBe(true);
    expect(v6Mods.slice(v5Mods.length + 1)).toBe(
      'From v6 (#1177, lead ruling 2026-12-07 17:1xZ) the patch also builds the runner\'s DesktopEnv with recording_update="off" (harness.recordingUpdate), in every arm.',
    );

    // parity.status states attempt 5 and its pass; leadRulingPending is empty.
    const status = (v6.parity as Obj).status as string;
    for (const phrase of [
      "Passed under v5 (parity attempt 5",
      "#1181",
      "main 2a545ac7",
      V2_SHA,
      V5_SHA,
      DIGEST,
      "assessParity returned passed: true with no reasons, all five tasks MATCH",
      "fleet sha256 5935c6686514a6f1d743c05b39161bba41378175562c18a45cc70fd61750151f",
      "reference sha256 f8994f9830bab528e4e4c33323c9573bfbf250b611fbbc64cae27897f248d7ee",
      "kept as attempt 4's record",
    ])
      expect(status, phrase).toContain(phrase);
    expect(v5.leadRulingPending.map((p) => p.split(":")[0])).toEqual(["parity-reference-run"]);
    expect(v6.leadRulingPending).toEqual([]);

    // Everything else is v5's, in canonical form, with the same top-level key order.
    const { recordingUpdate: _added, ...v6HarnessRest } = v6Harness;
    expect({
      ...v6,
      version: v5.version,
      supersedes: v5.supersedes,
      amendment: v5.amendment,
      rulings: v5.rulings,
      leadRulingPending: v5.leadRulingPending,
      harness: {
        ...v6HarnessRest,
        provider: {
          ...(v6Harness.provider as Obj),
          imageDigest: ((v5.harness as Obj).provider as Obj).imageDigest,
        },
      },
      agentRunner: { ...(v6.agentRunner as Obj), modifications: v5Mods },
      parity: { ...(v6.parity as Obj), status: (v5.parity as Obj).status },
    }).toEqual(v5);
    expect(Object.keys(v6)).toEqual(Object.keys(v5));
  });

  it("from v6 the fleet image digest is the parity image only (IMAGE_DIGEST_NOT_PARITY_IMAGE); v5 and earlier are not held to it", () => {
    for (const digest of [OTHER_DIGEST, `sha256:${"b".repeat(64)}`, "PENDING: later", null])
      expect(
        preregProblems(withProvider(v6, { imageDigest: digest }), SUBSET.size, V2_SHA),
        String(digest),
      ).toEqual(
        digest === null
          ? ["HARNESS_PROVIDER_NOT_FLEET", "IMAGE_DIGEST_NOT_PARITY_IMAGE"]
          : ["IMAGE_DIGEST_NOT_PARITY_IMAGE"],
      );
    // A later version is held to it too; v5 with another digest is not.
    expect(
      preregProblems(
        { ...withProvider(v6, { imageDigest: OTHER_DIGEST }), version: 7 } as Prereg,
        SUBSET.size,
        V2_SHA,
      ),
    ).toContain("IMAGE_DIGEST_NOT_PARITY_IMAGE");
    expect(
      preregProblems(withProvider(v5, { imageDigest: OTHER_DIGEST }), SUBSET.size, V2_SHA),
    ).toEqual([]);
  });

  it("from v6 the recording updater must be registered off (RECORDING_UPDATE_NOT_OFF)", () => {
    const { recordingUpdate: _r, ...noField } = v6.harness as Obj;
    expect(preregProblems({ ...v6, harness: noField } as Prereg, SUBSET.size, V2_SHA)).toEqual([
      "RECORDING_UPDATE_NOT_OFF",
    ]);
    for (const text of ["auto, as upstream defaults", "check", "", "offline", 7])
      expect(
        preregProblems(withHarness(v6, { recordingUpdate: text }), SUBSET.size, V2_SHA),
        String(text),
      ).toEqual(["RECORDING_UPDATE_NOT_OFF"]);
    expect(R1_RECORDING_UPDATE).toBe("off");
  });

  it("with v6's registered digest the grader refuses a fleet run on any other digest, and the frozen analysis refuses a row on one", () => {
    const registered = ((v6.harness as Obj).provider as Obj).imageDigest as string;
    const stamp = (imageDigest: string): HarnessStamp => ({ ...pinnedStamp(), imageDigest });
    expect(harnessStampProblems(stamp(DIGEST), "myco-fleet", registered)).toEqual([]);
    expect(harnessStampProblems(stamp(OTHER_DIGEST), "myco-fleet", registered)).toEqual([
      "HARNESS_IMAGE_NOT_REGISTERED",
    ]);
    const graded = gradeR1Example({
      taskId: "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
      stamp: stamp(OTHER_DIGEST),
      files: { resultTxt: "1.0\n", trajJsonl: null },
      registeredImageDigest: registered,
    });
    expect(graded).toMatchObject({ status: "ungradable", codes: ["HARNESS_IMAGE_NOT_REGISTERED"] });
    expect(
      gradeR1Example({
        taskId: "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
        stamp: stamp(DIGEST),
        files: { resultTxt: "1.0\n", trajJsonl: null },
        registeredImageDigest: registered,
      }),
    ).toMatchObject({ status: "pass" });

    const frozen = { ...v6, status: "frozen" } as Prereg;
    const sampleV2 = readJson(`${dir}/r1-parity-sample-v2.json`) as ParitySample;
    const parity = assessParity(sampleV2, SUBSET, parityRecords({}, "qemu", sampleV2), v6);
    const gate = (rows: readonly PublicR1Row[]) =>
      analyzePublicR1(frozen, SUBSET, rows, {
        parity,
        committedPreregHashes: new Set([preregSha256(frozen)]),
      });
    expect(gate(allRows())).toMatchObject({ verdict: "shown", reasons: [] });
    expect(gate(allRows(() => ({ imageDigest: OTHER_DIGEST }))).reasons).toContain(
      "ROW_IMAGE_DIGEST_NOT_REGISTERED",
    );
  });

  it("the run stamp check refuses a stamp without recordingUpdate or with another value", () => {
    const base = {
      schema: "myco.r1.run-stamp/1",
      runId: "r-t",
      taskId: "t",
      resultTxt: "claude_computer_use/screenshot/m/d/t/result.txt",
      harness: {},
      routeSha256: "d".repeat(64),
    };
    const problems = (over: Obj) =>
      runStampProblems(
        { ...base, ...over },
        { runId: "r-t", taskId: "t", runDirName: "r-t" },
      ).filter((p) => p.startsWith("RUN_STAMP_RECORDING_UPDATE"));
    expect(problems({ recordingUpdate: "off" })).toEqual([]);
    expect(problems({})).toEqual(["RUN_STAMP_RECORDING_UPDATE_MISSING"]);
    expect(problems({ recordingUpdate: 0 })).toEqual(["RUN_STAMP_RECORDING_UPDATE_MISSING"]);
    for (const mode of ["auto", "check", "OFF", ""])
      expect(problems({ recordingUpdate: mode }), mode).toEqual([
        "RUN_STAMP_RECORDING_UPDATE_WRONG",
      ]);
  });

  it("the evidence driver's stamp check refuses a ledger on another digest (exit 30) and a stamp without recordingUpdate off (exit 29); it accepts v6's digest", () => {
    const check = (opts: { digest?: string; edit?: (s: Obj) => void; noLedger?: boolean }) => {
      const runDir = join(mkdtempSync(join(tmpdir(), "r1-stamp-check-")), "r1-x-t");
      mkdirSync(runDir);
      try {
        writePinnedRunStamp(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          arm: "no-gate",
          model: "m",
          domain: "d",
          imageDigest: opts.digest ?? DIGEST,
          edit: (s) => {
            s.turnTimeout = { seconds: 100, source: "explicit" };
            // A host launch (no runner image), as the launcher writes it (#1198 round 2).
            s.runnerImageDigest = null;
            opts.edit?.(s);
          },
        });
        if (opts.noLedger) rmSync(join(runDir, "myco-fleet-desktops.jsonl"));
        const r = spawnSync(
          join(ROOT, "node_modules/.bin/tsx"),
          [join(ROOT, "scripts/r1-stamp-check.ts"), runDir, "r1-x-t", "t", "no-gate", "host"],
          { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
        );
        // #1399: once the stamp itself passes, the check names the pre-registration it read,
        // here R1's exact bytes (called as before, with no mode), before any result; a refusal
        // from 20 to 29 reads none and names none.
        const v7Bytes = readFileSync(join(ROOT, R1_CURRENT_PREREG));
        const v7 = JSON.parse(v7Bytes.toString("utf8")) as {
          harness: { provider: { imageDigest: string }; runner: { runnerImageDigest: string } };
        };
        const preregLine = `STAMP_PREREG mode r1 file ${R1_CURRENT_PREREG} sha256 ${createHash("sha256").update(v7Bytes).digest("hex")} status frozen fleet ${v7.harness.provider.imageDigest} runner ${v7.harness.runner.runnerImageDigest}\n`;
        if (r.status !== null && r.status >= 20 && r.status <= 29) {
          expect(r.stderr, r.stderr).not.toContain("STAMP_PREREG");
          return { status: r.status, stderr: r.stderr };
        }
        expect(r.stderr.startsWith(preregLine), r.stderr).toBe(true);
        return { status: r.status, stderr: r.stderr.slice(preregLine.length) };
      } finally {
        rmSync(dirname(runDir), { recursive: true, force: true });
      }
    };
    expect(check({}).status).toBe(0);
    expect(check({ noLedger: true }).status).toBe(0);
    expect(check({ digest: OTHER_DIGEST })).toEqual({
      status: 30,
      stderr: "IMAGE_DIGEST_NOT_REGISTERED\n",
    });
    expect(check({ edit: (s) => Reflect.deleteProperty(s, "recordingUpdate") })).toEqual({
      status: 29,
      stderr: "RECORDING_UPDATE_NOT_OFF\n",
    });
    expect(check({ edit: (s) => Object.assign(s, { recordingUpdate: "auto" }) })).toEqual({
      status: 29,
      stderr: "RECORDING_UPDATE_NOT_OFF\n",
    });
    // #1198 round 2 (B2), against the current record (v7, its runner digest the placeholder):
    // a stamp without the field, and any trial that ran in the runner, refuse with exit 33.
    const exit33 = { status: 33, stderr: "RUNNER_IMAGE_DIGEST_NOT_REGISTERED\n" };
    expect(check({ edit: (s) => Reflect.deleteProperty(s, "runnerImageDigest") })).toEqual(exit33);
    if (
      (CURRENT.harness as { runner?: Obj }).runner?.runnerImageDigest ===
      R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER
    )
      expect(
        check({ edit: (s) => Object.assign(s, { runnerImageDigest: FILLED_RUNNER_DIGEST }) }),
      ).toEqual(exit33);
  }, 120_000);

  it("gate-hook.md records v6 and its hash; the hash script prints v6", () => {
    const gateHook = readFileSync(join(ROOT, `${dir}/gate-hook.md`), "utf8");
    expect(gateHook).toContain(
      `- The sixth pre-registration is [${v6Path}](r1-public-prereg-v6.json)`,
    );
    expect(gateHook).toContain(`\`${preregSha256(v6)}\``);
    expect(gateHook).toContain(
      `- The fifth pre-registration is [${v5Path}](r1-public-prereg-v5.json)`,
    );
    const printed = execFileSync(
      join(ROOT, "node_modules/.bin/tsx"),
      [join(ROOT, "scripts/upstream-prereg-hash.ts")],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(printed).toContain(`prereg-v5 ${V5_SHA}\n`);
    expect(printed).toContain(`prereg-v6 ${preregSha256(v6)}\n`);
  });
});

describe("r1-public-prereg-v7.json, the final pre-registration (#1186; #1188, #1190, #1195)", () => {
  const dir = "docs/benchmark/upstream";
  const v6Path = `${dir}/r1-public-prereg-v6.json`;
  const v7Path = `${dir}/r1-public-prereg-v7.json`;
  const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  const v6 = readJson(v6Path) as Prereg;
  const v7 = readJson(v7Path) as Prereg;
  const V2_SHA = "5cad5ed84b21e588a16ab40a27ce7f15b69b7bd4a100b3d15dc65ad5f65ff994";
  const V6_SHA = "ee9d6f2d9a8be537f3b96bfc12e1e333d551a8e3d68b440a6fa27f06a8e6acd1";
  const bytesSha = (rel: string) =>
    createHash("sha256")
      .update(readFileSync(join(ROOT, rel)))
      .digest("hex");
  const runnerOf = (p: Prereg) => (p.harness as Obj).runner as Obj;
  const placeholder = () => runnerOf(v7).runnerImageDigest === R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER;
  const withHarness = (p: Prereg, over: Obj) =>
    ({ ...p, harness: { ...(p.harness as Obj), ...over } }) as Prereg;
  const withRunner = (p: Prereg, over: Obj) =>
    withHarness(p, { runner: { ...runnerOf(p), ...over } });
  const problems = (p: Prereg) => preregProblems(p, SUBSET.size, V2_SHA);
  /** v7 as it is once the coordinator fills the runner image digest. */
  const filled = () => withRunnerDigest(v7);

  /** The gate spec file's groups, derived here from src/gate/osworld-tasks.json. */
  const specTasks = (
    JSON.parse(readFileSync(join(ROOT, "src/gate/osworld-tasks.json"), "utf8")) as {
      tasks: { id: string; family: string; stateFile: string; spec: Obj }[];
    }
  ).tasks;
  const sorted = (ids: string[]) => [...ids].sort();
  type ReasonGroup = { reason: string; taskIds: string[] };
  type Split = {
    source: string;
    rule: string;
    profileFamilyExcludedFromDenominators: boolean;
    decidable: string[];
    uncertainOnRealFiles: string[];
    uncertainOnRealFilesByReason: Record<string, ReasonGroup>;
    uncertain: string[];
    unsupported: string[];
    profileFamily: string[];
  };

  /**
   * #1198 round 2 (B1): the tasks arm (b)'s DONE capture closes and restarts LibreOffice on,
   * derived from the code, never hand-written: every subset task for which
   * `GuestDocument.bind` (src/osworld-route/myco_document_capture.py) returns None, so the DONE
   * hook binds `GuestProfile` instead (myco_done_gate.py `wrap_agent`), whose capture closes
   * LibreOffice and reopens Impress. Run in Python against the real modules; sorted.
   */
  const closeAndRestartTasks = (): string[] => {
    const script = [
      "import json, os, sys, tempfile",
      "sys.path.insert(0, sys.argv[1])",
      "from myco_document_capture import GuestDocument",
      "doc = GuestDocument(lambda *a: None, 'image')",
      "root = tempfile.mkdtemp()",
      "ids = json.loads(sys.stdin.read())",
      "out = sorted(t for t in ids if doc.bind(t, 'r1-x', root) is None)",
      "os.rmdir(root)",
      "print(json.dumps(out))",
    ].join("\n");
    const r = spawnSync("python3", ["-I", "-c", script, join(ROOT, "src/osworld-route")], {
      input: JSON.stringify([...SUBSET]),
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as string[];
  };

  /**
   * The exact 32 real-file path-supported reader-accepted task ids measured by PR #1200 (#1199,
   * re-measured at head 3b4f6555 on fleet image sha256:cdba5103...): 12 docx + 19 pptx + 1
   * libreoffice-profile (0f84bef9). Lead rulings 2026-12-08 07:18Z and 10:38Z: v7 pins this
   * measured list rather than deriving decidable from src/gate/osworld-tasks.json alone; round 2
   * removes the close-and-restart set from it (0f84bef9 goes to profileFamily), and the final data
   * commit removes the seed-diff refute found at d885cdc7 (0e47de2a, D885_SEED_DIFF_REFUTED).
   */
  const PR_1200_MEASURED_DECIDABLE = [
    "0810415c-bde4-4443-9047-d5f70165a697",
    "08aced46-45a2-48d7-993b-ed3fb5b32302",
    "0b17a146-2934-46c7-8727-73ff6b6483e8",
    "0e47de2a-32e0-456c-a366-8c607ef7a9d2",
    "0e763496-b6bb-4508-a427-fad0b6c3e195",
    "0f84bef9-9790-432e-92b7-eece357603fb",
    "15aece23-a215-4579-91b4-69eec72e18da",
    "2b94c692-6abb-48ae-ab0b-b3e8a19cb340",
    "39be0d19-634d-4475-8768-09c130f5425d",
    "3ef2b351-8a84-4ff2-8724-d86eae9b842e",
    "66399b0d-8fda-4618-95c4-bfc6191617e9",
    "70bca0cc-c117-427e-b0be-4df7299ebeb6",
    "73c99fb9-f828-43ce-b87a-01dc07faa224",
    "7dbc52a6-11e0-4c9a-a2cb-1e36cfda80d8",
    "841b50aa-df53-47bd-a73a-22d3a9f73160",
    "8472fece-c7dd-4241-8d65-9b3cd1a0b568",
    "8979838c-54a5-4454-a2b8-3d135a1a5c8f",
    "9cf05d24-6bd9-4dae-8967-f67d88f5d38a",
    "a097acff-6266-4291-9fbd-137af7ecd439",
    "a434992a-89df-4577-925c-0c58b747f0f4",
    "ac1b39ff-ee4d-4483-abce-c117e98942f0",
    "adf5e2c3-64c7-4644-b7b6-d2f0167927e7",
    "af2d657a-e6b3-4c6a-9f67-9e3ed015974c",
    "c59742c0-4323-4b9d-8a02-723c251deaa0",
    "c82632a4-56b6-4db4-9dd1-3820ee3388e4",
    "ce88f674-ab7a-43da-9201-468d38539e4a",
    "d53ff5ee-3b1a-431e-b2be-30ed2673079b",
    "e246f6d8-78d7-44ac-b668-fcf47946cb50",
    "e528b65e-1107-4b8c-8988-490e4fece599",
    "ecc2413d-8a48-416e-a3a2-d30106ca36cb",
    "edb61b14-a854-4bf5-a075-c8075c11293a",
    "f23acfd2-c485-4b7c-a1e7-d4303ddfe864",
  ];
  /** The 3 path-unsupported tasks with checks (moved out of decidable into unsupported). */
  const PR_1200_PATH_UNSUPPORTED_CHECKED = [
    "0a0faba3-5580-44df-965d-f562a99b291c",
    "21760ecb-8f62-40d2-8d85-0cee5725cb72",
    "7efeb4b1-3d19-4762-b163-63328d66303b",
  ];
  /**
   * #1198 final data commit (B4): the task the real-file re-measure at d885cdc7 (PR #1198 comment
   * 7530534136, outer-loop ruling 2026-12-08 ~20:2xZ) found not decidable end to end. Its readers
   * accept the real files, but docxSeedDiff answers `changed` on every valid LibreOffice 7.3.7.2
   * save (the seed's complex HYPERLINK fields come back as <w:hyperlink>), so decideInstruction
   * answers `refuted`. It moves from decidable to uncertainOnRealFiles (DOCX_SEED_DIFF_CHANGED).
   */
  const D885_SEED_DIFF_REFUTED = ["0e47de2a-32e0-456c-a366-8c607ef7a9d2"];
  /**
   * The 21 path-supported tasks of the former 55 in uncertainOnRealFiles: the 20 refused by
   * real-file readers in PR #1200, and the 1 refuted by the seed diff at d885cdc7.
   */
  const PR_1200_UNCERTAIN_REAL_BY_REASON: Record<string, string[]> = {
    DOCX_SEED_DIFF_CHANGED: D885_SEED_DIFF_REFUTED,
    DOCX_TEXT_UNREAD: ["72b810ef-4156-4d09-8f08-a0cf57e7cefe"],
    OOXML_TOO_LARGE: [
      "04578141-1d42-4146-b9cf-6fab4ce5fd74",
      "3161d64e-3120-47b4-aaad-6a764a92493b",
    ],
    OOXML_UNSAFE_ENTRY_NAME: ["b8adbc24-cef2-4b15-99d5-ecbe7ff445eb"],
    PPTX_GROUP_SHAPE: [
      "05dd4c1d-c489-4c85-8389-a7836c4f0567",
      "3b27600c-3668-4abd-8f84-7bcdebbccbdb",
      "4ed5abd0-8b5d-47bd-839f-cacfa15ca37a",
      "57667013-ea97-417c-9dce-2713091e6e2a",
      "5c1a6c3d-c1b3-47cb-9b01-8d1b7544ffa1",
      "5cfb9197-e72b-454b-900e-c06b0c802b40",
      "7ae48c60-f143-4119-b659-15b8f485eb9a",
      "9ec204e4-f0a3-42f8-8458-b772a6797cab",
      "e4ef0baf-4b52-4590-a47e-d4d464cca2d7",
      "ed43c15f-00cb-4054-9c95-62c880865d68",
    ],
    XLSX_PRESCAN_SYNTAX: [
      "0bf05a7d-b28b-44d2-955a-50b41e24012a",
      "1e8df695-bd1b-45b3-b557-e7d599cf7597",
      "6e99a1ad-07d2-4b66-a1ce-ece6d99c20a5",
      "a9f325aa-8c05-4e4f-8341-9e4358565f4f",
      "abed40dc-063f-4598-8ba5-9fe749c0615d",
      "eb03d19a-b88d-4de4-8a64-ca0ac66f426b",
    ],
  };

  it("v7 is current; v6 stays byte-identical to main; v7 checks clean once its runner digest is filled", () => {
    expect(R1_CURRENT_PREREG).toBe(v7Path);
    expect(bytesSha(v6Path)).toBe(
      "89eab419919b1cdd8cfcc549c5b69a4c6506ff87a0f3c1b277c3944b956bcb5d",
    );
    expect(preregSha256(v6)).toBe(V6_SHA);
    expect(v7.version).toBe(7);
    expect(v7.status).toBe("frozen");
    expect(v7.supersedes).toEqual({ path: v6Path, canonicalSha256: V6_SHA });
    expect(v7.leadRulingPending).toEqual([]);
    // #1198 final data commit: the digest is filled, so the frozen record checks clean. The
    // placeholder's refusal is covered on a copy of v7 that carries it (the next tests).
    expect(placeholder()).toBe(false);
    expect(runnerOf(v7).runnerImageDigest).toBe(R1_FILLED_RUNNER_IMAGE_DIGEST);
    expect(problems(v7)).toEqual([]);
    expect(problems(withRunnerDigest(v7, R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER))).toEqual([
      "RUNNER_IMAGE_DIGEST_PENDING",
    ]);
    expect(problems(filled())).toEqual([]);
    const statement = runnerOf(v7).statement as string;
    for (const phrase of [
      `It is now ${R1_FILLED_RUNNER_IMAGE_DIGEST}`,
      `127.0.0.1:55097/myco-r1-runner@${R1_FILLED_RUNNER_IMAGE_DIGEST}`,
      "from PR #1198's commit d885cdc7",
      "not from main after the merge",
      "The image's executed files are identical to the merged code",
    ])
      expect(statement, phrase).toContain(phrase);
    expect(statement).not.toContain("until the image is rebuilt from main");
    // v6 still checks clean: the v7 rules are version-dependent.
    expect(problems(v6)).toEqual([]);
  });

  it("the v6 -> v7 diff is exactly the listed changes", () => {
    const amendment = v7.amendment as { date: string; reason: string; changes: string[] };
    expect(Object.keys(amendment)).toEqual(["date", "reason", "changes"]);
    expect(amendment.date).toBe("2026-12-08");
    for (const phrase of [
      "v7 is a new file and v6 stays byte-identical",
      "#1186",
      "#1188",
      "#1190",
      "#1195",
      "#1200",
      "PENDING_REBUILD_FROM_MAIN",
      "RUNNER_IMAGE_DIGEST_PENDING",
      "leadRulingPending stays empty",
      "No R1 run data exists under v6.",
    ])
      expect(amendment.reason, phrase).toContain(phrase);
    expect(amendment.changes.map((c) => c.split(":")[0])).toEqual([
      "status",
      "harness.recordingUpdate",
      "harness.recordingUpdateReason",
      "harness.runner",
      "harness.driverRefusals",
      "agentRunner.modifications",
      "actionLayer.assertion",
      "gateInterception.how",
      "gateEvidence",
      "armBSplit",
      "rulings",
      // #1198 round 3: one dated entry for the round's edits (B3, W1, the #1204 reader refresh).
      "Round 3 of PR #1198 (2026-12-08, outer-loop ruling on the host arms, 2026-12-08)",
      // #1198 final data commit: one dated entry (B4, the W1 residual, rulings, the digest fill).
      "Final data commit of PR #1198 (2026-12-08, after verifier round 3 at d885cdc7, PR #1198 comment 7531136375)",
    ]);
    const finalData = amendment.changes.at(-1) as string;
    for (const phrase of [
      "0e47de2a moves from decidable to uncertainOnRealFiles",
      "DOCX_SEED_DIFF_CHANGED",
      "7530534136",
      "30 decidable, 21 uncertainOnRealFiles, 60 uncertain, 3 unsupported and 3 profileFamily (117)",
      "the pin binds runner trials (arm (c), or any arm launched in the runner)",
      "host arms (a) and (b) are bound to a proven host launch",
      "four dated entries appended",
      "about 21:13Z confirming it",
      R1_FILLED_RUNNER_IMAGE_DIGEST,
      "d885cdc7",
    ])
      expect(finalData, phrase).toContain(phrase);
    // The reason states the new counts, keeps the placeholder history, and names the build commit.
    for (const phrase of [
      "30 decidable tasks",
      "21 path-supported uncertain-on-real-files tasks",
      "built from PR #1198's commit d885cdc7",
      "enforced on every runner trial, arm (c) or any arm launched in the runner",
      "host arms (a) and (b) are bound to a proven host launch",
    ])
      expect(amendment.reason, phrase).toContain(phrase);
    expect(amendment.reason).not.toContain("31 decidable");
    const round3 = amendment.changes.at(-2) as string;
    for (const phrase of [
      "binds runner trials only",
      "proven host launch",
      "runnerHost.container is false",
      "RUNNER_IMAGE_DIGEST_REQUIRED",
      "PR #1204",
      "bdb35eba",
    ])
      expect(round3, phrase).toContain(phrase);
    // W1: the runner pin binds runner trials only; host arms are bound to a proven host launch.
    const runnerStatement = ((v7.harness as Obj).runner as { statement: string }).statement;
    expect(runnerStatement).not.toContain("enforced on every run");
    for (const phrase of [
      "the pin binds runner trials only: arm (c), which always runs in the runner, and any arm (a) or (b) trial launched in the runner",
      "Host arms (a) and (b) run no runner image and are not held to the pin; instead each is bound to a proven host launch",
      "runnerLaunchProblems",
      "RUNNER_IMAGE_DIGEST_REQUIRED",
    ])
      expect(runnerStatement, phrase).toContain(phrase);
    // W1 residual (round-3 verifier): no v7 string anywhere says the digest binds every run.
    const strings = (v: unknown): string[] =>
      typeof v === "string"
        ? [v]
        : Array.isArray(v)
          ? v.flatMap(strings)
          : v && typeof v === "object"
            ? Object.values(v).flatMap(strings)
            : [];
    const allStrings = strings(v7);
    expect(allStrings.length).toBeGreaterThan(100);
    expect(allStrings.filter((s) => /enforced on every run(?!ner)/.test(s))).toEqual([]);

    // Five appended rulings: v7's own, then the final data commit's four, each dated and sourced.
    const v6Rulings = v6.rulings as Obj[];
    const v7Rulings = v7.rulings as Obj[];
    expect(v7Rulings.slice(0, v6Rulings.length)).toEqual(v6Rulings);
    expect(v7Rulings).toHaveLength(v6Rulings.length + 5);
    const [hostArms, remeasure, move, confirmed] = v7Rulings.slice(v6Rulings.length + 1) as {
      at: string;
      ref: string;
      summary: string;
    }[];
    expect(hostArms?.at).toBe("2026-12-08T18:05Z");
    expect(hostArms?.ref).toContain("Outer-loop ruling 2026-12-08 about 18:05Z");
    expect(hostArms?.summary).toContain(
      '"don\'t force (a) and (b) through the runner; null is acceptable only on a proven host launch; a runner trial labelled as a host arm must fail closed."',
    );
    expect(remeasure?.at).toBe("2026-12-08T20:2xZ");
    expect(remeasure?.ref).toContain(
      "https://github.com/kodingcills/Myco/pull/1198#issuecomment-7530534136",
    );
    expect(remeasure?.summary).toContain(
      '"re-measure the decidable set on real files at the frozen head before freezing."',
    );
    expect(move?.at).toBe("2026-12-08");
    expect(move?.ref).toContain(
      "https://github.com/kodingcills/Myco/pull/1198#issuecomment-7509371158",
    );
    for (const phrase of [
      '"Tasks known to answer `uncertain` aren\'t pre-registered as decidable."',
      "0e47de2a",
      "refuted by docxSeedDiff",
      "both answers mean a DONE on it is never accepted",
      "30 decidable, 21 uncertainOnRealFiles, 60 uncertain, 3 unsupported and 3 profileFamily (117)",
    ])
      expect(move?.summary, phrase).toContain(phrase);
    // The outer loop's confirmation of the move (2026-12-08 ~21:13Z).
    expect(confirmed?.at).toBe("2026-12-08T21:13Z");
    expect(confirmed?.ref).toContain("Outer-loop ruling 2026-12-08 about 21:13Z");
    for (const phrase of [
      '"0e47de2a: confirmed. Move it from decidable to uncertain-on-real-files."',
      "refuted by docxSeedDiff on every valid save: a known false refute",
      "not a reader refusal and not an uncertain verdict",
      "verdict counts therefore include refuted",
      '"Don\'t fix HYPERLINK normalization before R1. Decidable = 30."',
      "round 1 of the data-only correction; no second PR",
    ])
      expect(confirmed?.summary, phrase).toContain(phrase);
    const ruling = v7Rulings[v6Rulings.length] as { at: string; ref: string; summary: string };
    expect(ruling.summary).toContain(
      "enforced on every runner trial, arm (c) or any arm launched in the runner",
    );
    expect(ruling.summary).toContain("host arms (a) and (b) are bound to a proven host launch");
    expect(ruling.at).toBe("2026-12-08");
    expect(ruling.ref).toContain("https://github.com/kodingcills/Myco/issues/1186");
    expect(ruling.ref).toContain("02:2xZ");
    expect(ruling.ref).toContain(
      "https://github.com/kodingcills/Myco/pull/1198#issuecomment-7509371158",
    );
    expect(ruling.ref).toContain("https://github.com/kodingcills/Myco/pull/1200");

    // harness: recordingUpdate exact, its reason v6's text, the new runner and driverRefusals.
    const v6Harness = v6.harness as Obj;
    const v7Harness = v7.harness as Obj;
    expect(v7Harness.recordingUpdate).toBe("off");
    expect(v7Harness.recordingUpdateReason).toBe(v6Harness.recordingUpdate);
    expect(Object.keys(v7Harness)).toEqual([
      ...Object.keys(v6Harness),
      "recordingUpdateReason",
      "runner",
      "driverRefusals",
    ]);

    // Appended sentences: v6's text kept, one sentence after it.
    const appended = (path: string[], tail: RegExp) => {
      const before = path.reduce<Obj>((o, k) => o[k] as Obj, v6) as unknown as string;
      const after = path.reduce<Obj>((o, k) => o[k] as Obj, v7) as unknown as string;
      expect(after.startsWith(`${before} `), path.join(".")).toBe(true);
      expect(after.slice(before.length + 1), path.join(".")).toMatch(tail);
    };
    appended(
      ["agentRunner", "modifications"],
      /^From v7 \(#1191, #1195\) the patch also passes every arm a third narrow handle, GuestDocument\(/,
    );
    appended(
      ["actionLayer", "assertion"],
      /^From v7 \(#1195\) that close and restart happens only on the three tasks whose gate reads the LibreOffice profile, every task whose capture target in src\/osworld-route\/myco_document_targets\.py is PROFILE/,
    );
    expect((v7.gateInterception as Obj).how).toContain("GuestDocument, #1195");
    expect((v7.gateInterception as Obj).how).toContain("SEED_NOT_SEALED");

    // Everything else is v6's, with the same top-level key order plus the two new fields.
    const {
      recordingUpdateReason: _reason,
      runner: _runner,
      driverRefusals: _driverRefusals,
      ...v7HarnessRest
    } = v7Harness;
    const { gateEvidence: _ge, armBSplit: _split, ...v7Rest } = v7;
    expect({
      ...v7Rest,
      status: v6.status,
      version: v6.version,
      supersedes: v6.supersedes,
      amendment: v6.amendment,
      rulings: v6.rulings,
      harness: { ...v7HarnessRest, recordingUpdate: v6Harness.recordingUpdate },
      agentRunner: {
        ...(v7.agentRunner as Obj),
        modifications: (v6.agentRunner as Obj).modifications,
      },
      actionLayer: { ...(v7.actionLayer as Obj), assertion: (v6.actionLayer as Obj).assertion },
      gateInterception: { ...(v7.gateInterception as Obj), how: (v6.gateInterception as Obj).how },
    }).toEqual(v6);
    const v6Keys = Object.keys(v6);
    const at6 = v6Keys.indexOf("gateOracleConstraint") + 1;
    expect(Object.keys(v7)).toEqual([
      ...v6Keys.slice(0, at6),
      "gateEvidence",
      "armBSplit",
      ...v6Keys.slice(at6),
    ]);
  });

  it("#1198 round 2 (B1): every v7 close-and-restart sentence names exactly the tasks the code closes and restarts LibreOffice on, and that set is profileFamily", () => {
    const restart = closeAndRestartTasks();
    // The code's set: exactly the targets table's PROFILE entries (every subset task is listed).
    const targets = readFileSync(join(ROOT, "src/osworld-route/myco_document_targets.py"), "utf8");
    const profileTargets = [...targets.matchAll(/"([0-9a-f-]{36})": \("PROFILE", None\)/g)]
      .map((m) => m[1] as string)
      .sort();
    expect(restart).toEqual(profileTargets);
    expect(restart).toEqual([
      "0f84bef9-9790-432e-92b7-eece357603fb",
      "2cd43775-7085-45d8-89fa-9e35c0a915cf",
      "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
    ]);
    expect([...R1_PROFILE_FAMILY_TASKS]).toEqual(restart);
    expect((v7.armBSplit as Split).profileFamily).toEqual(restart);

    // Each sentence names the restart set and no other subset task.
    const prefixes = new Map([...SUBSET].map((id) => [id.slice(0, 8), id]));
    const named = (text: string) =>
      sorted(
        [...new Set([...text.matchAll(/\b[0-9a-f]{8}\b/g)].map((m) => m[0]))]
          .filter((p) => prefixes.has(p))
          .map((p) => prefixes.get(p) as string),
      );
    const tail = (path: string[]) => {
      const before = path.reduce<Obj>((o, k) => o[k] as Obj, v6) as unknown as string;
      const after = path.reduce<Obj>((o, k) => o[k] as Obj, v7) as unknown as string;
      return after.slice(before.length);
    };
    const evidence = v7.gateEvidence as Obj;
    const how = (v7.gateInterception as Obj).how as string;
    for (const [where, text] of [
      ["agentRunner.modifications (appended)", tail(["agentRunner", "modifications"])],
      ["actionLayer.assertion (appended)", tail(["actionLayer", "assertion"])],
      ["gateInterception.how", how],
      ["gateEvidence.documentCapture", evidence.documentCapture as string],
      ["gateEvidence.gateInputs", evidence.gateInputs as string],
    ] as const)
      expect(named(text), where).toEqual(restart);
    expect(how).toContain("For the three tasks whose gate reads the LibreOffice profile");
    const reason = (v7.armBSplit as Obj).profileFamilyReason as string;
    expect(reason).toContain("myco_document_targets.py is PROFILE");
    expect(reason).toContain("REOPEN_COMMAND (libreoffice --impress)");
    expect(reason).toContain("/home/user/Desktop/multimedia_classroom_podium-2020.pptx");
    // The facts the reason cites, from our code and the setup config only (never the evaluator).
    const capture = readFileSync(join(ROOT, "src/osworld-route/myco_profile_capture.py"), "utf8");
    expect(capture).toContain('REOPEN_COMMAND = ["libreoffice", "--impress"]');
    const setup = (
      JSON.parse(readFileSync(join(ROOT, "src/gate/osworld-setup-paths.json"), "utf8")) as {
        tasks: Record<string, { open: string | null; launch: unknown }>;
      }
    ).tasks;
    expect(setup["0f84bef9-9790-432e-92b7-eece357603fb"]).toMatchObject({
      open: "/home/user/Desktop/multimedia_classroom_podium-2020.pptx",
      launch: null,
    });
  });

  it("#1186: from v7 the recording mode is the exact registered field; a prefix is refused (RECORDING_UPDATE_NOT_OFF)", () => {
    const base = filled();
    for (const mode of [
      "off, but auto for the live runner",
      "off,",
      "off ",
      "offline",
      "OFF",
      "",
      (v6.harness as Obj).recordingUpdate,
      7,
      null,
    ])
      expect(problems(withHarness(base, { recordingUpdate: mode })), String(mode)).toEqual([
        "RECORDING_UPDATE_NOT_OFF",
      ]);
    const { recordingUpdate: _r, ...noMode } = base.harness as Obj;
    expect(problems({ ...base, harness: noMode } as Prereg)).toEqual(["RECORDING_UPDATE_NOT_OFF"]);
    // The human-readable reason is its own field, and is required.
    for (const reason of [undefined, "", 3])
      expect(
        problems(withHarness(base, { recordingUpdateReason: reason })),
        String(reason),
      ).toEqual(["RECORDING_UPDATE_NOT_OFF"]);
    expect(problems(withHarness(base, { recordingUpdate: R1_RECORDING_UPDATE }))).toEqual([]);
    // v6's registered sentence still checks under v6's own rule.
    expect(problems(v6)).toEqual([]);
  });

  it("#1186: the runner image placeholder blocks the final (frozen) status (RUNNER_IMAGE_DIGEST_PENDING)", () => {
    const draft = { ...v7, status: "draft" } as Prereg;
    const frozenWith = (digest: unknown) => withRunnerDigest(v7, digest);
    expect(problems(frozenWith(R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER))).toEqual([
      "RUNNER_IMAGE_DIGEST_PENDING",
    ]);
    // A draft may carry the placeholder; it only blocks the final status.
    expect(problems(withRunnerDigest(draft, R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER))).toEqual([]);
    expect(problems(frozenWith(FILLED_RUNNER_DIGEST))).toEqual([]);
    for (const junk of [
      "PENDING: later",
      "127.0.0.1:55097/myco-r1-runner",
      `sha256:${"A".repeat(64)}`,
      null,
      // #1198 round 2 (round-1 N3): only a string is a digest; String() is never applied.
      [FILLED_RUNNER_DIGEST],
      [[FILLED_RUNNER_DIGEST]],
      { toString: FILLED_RUNNER_DIGEST },
      [R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER],
    ])
      expect(problems(frozenWith(junk)), JSON.stringify(junk)).toEqual([
        "RUNNER_NOT_REGISTERED",
        "RUNNER_IMAGE_DIGEST_PENDING",
      ]);
    // An array-wrapped digest is refused on a draft too (its shape, not its status).
    expect(problems(withRunnerDigest(draft, [FILLED_RUNNER_DIGEST]))).toEqual([
      "RUNNER_NOT_REGISTERED",
    ]);
    // The generic PENDING scan does not see the placeholder (no word boundary before "_"), so
    // the frozen analysis refuses it by this name.
    expect(/^PENDING\b/.test(R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER)).toBe(false);
    const sampleV2 = readJson(`${dir}/r1-parity-sample-v2.json`) as ParitySample;
    const parity = assessParity(sampleV2, SUBSET, parityRecords({}, "qemu", sampleV2), v7);
    const gate = (p: Prereg) =>
      analyzePublicR1(p, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(p)]),
      });
    expect(gate(frozenWith(R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER))).toMatchObject({
      verdict: "refused",
      reasons: ["PREREG_INVALID:RUNNER_IMAGE_DIGEST_PENDING"],
    });
    expect(gate(frozenWith(FILLED_RUNNER_DIGEST))).toMatchObject({ verdict: "shown", reasons: [] });
  });

  it("#1190: the runner registers exactly the three docker security options, never privileged, and the arm (c) runnerHost rule (RUNNER_NOT_REGISTERED)", () => {
    const runner = runnerOf(v7);
    expect(runner.dockerSecurityOptions).toEqual([...R1_RUNNER_SECURITY_OPTIONS]);
    expect(R1_RUNNER_SECURITY_OPTIONS).toEqual([
      "seccomp=unconfined",
      "apparmor=unconfined",
      "systempaths=unconfined",
    ]);
    expect(runner.privileged).toBe(false);
    expect(runner.runnerHost).toEqual(JSON.parse(JSON.stringify(R1_RUNNER_HOST_RULE)));
    expect(runner.image).toBe("src/benchmark/upstream/runner/Dockerfile");
    expect(existsSync(join(ROOT, runner.image as string))).toBe(true);
    const base = filled();
    for (const [name, over] of [
      ["privileged", { privileged: true }],
      [
        "a fourth option",
        { dockerSecurityOptions: [...R1_RUNNER_SECURITY_OPTIONS, "label=disable"] },
      ],
      ["one option dropped", { dockerSecurityOptions: R1_RUNNER_SECURITY_OPTIONS.slice(0, 2) }],
      ["runnerHost for no arm", { runnerHost: { ...R1_RUNNER_HOST_RULE, requiredForArms: [] } }],
      ["runnerHost on any OS", { runnerHost: { ...R1_RUNNER_HOST_RULE, os: "darwin" } }],
      ["no wrapper", { wrapper: undefined }],
    ] as const)
      expect(problems(withRunner(base, over as Obj)), name).toEqual(["RUNNER_NOT_REGISTERED"]);
    // The wrapper the registration names passes exactly these options and never --privileged.
    const wrapper = readFileSync(join(ROOT, runner.wrapper as string), "utf8");
    const code = wrapper
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");
    expect([...code.matchAll(/--security-opt (\S+)/g)].map((m) => m[1])).toEqual([
      ...R1_RUNNER_SECURITY_OPTIONS,
    ]);
    expect(code).not.toContain("--privileged");
  });

  it("#1190: the grader requires runStamp.runnerHost for arm (c) only: Linux, user namespaces allowed", () => {
    const linux = {
      os: "linux",
      kernel: "6.8.0",
      arch: "arm64",
      container: true,
      userns: {
        apparmorRestrictUnprivilegedUserns: "0",
        unprivilegedUsernsClone: "1",
        maxUserNamespaces: "15447",
      },
    };
    const userns = (over: Obj) => ({ ...linux, userns: { ...linux.userns, ...over } });
    const arm = (a: string, runnerHost?: unknown) =>
      runnerHostProblems(runnerHost === undefined ? { arm: a } : { arm: a, runnerHost });
    expect(arm("self-check", linux)).toEqual([]);
    // No sysctl file (null) is not a block, as on a kernel without that knob.
    expect(
      arm(
        "self-check",
        userns({ apparmorRestrictUnprivilegedUserns: null, unprivilegedUsernsClone: null }),
      ),
    ).toEqual([]);
    expect(arm("self-check")).toEqual(["RUN_STAMP_RUNNER_HOST_MISSING"]);
    expect(arm("self-check", [])).toEqual(["RUN_STAMP_RUNNER_HOST_MISSING"]);
    expect(arm("self-check", { ...linux, os: "darwin" })).toEqual([
      "RUN_STAMP_RUNNER_HOST_NOT_LINUX",
    ]);
    for (const over of [
      { apparmorRestrictUnprivilegedUserns: "1" },
      { unprivilegedUsernsClone: "0" },
      { maxUserNamespaces: "0" },
      { maxUserNamespaces: null },
      { maxUserNamespaces: "-1" },
    ])
      expect(arm("self-check", userns(over)), JSON.stringify(over)).toEqual([
        "RUN_STAMP_RUNNER_USERNS_BLOCKED",
      ]);
    expect(arm("self-check", { ...linux, userns: null })).toEqual([
      "RUN_STAMP_RUNNER_USERNS_BLOCKED",
    ]);
    // Arms (a) and (b) record it and are not held to it.
    for (const a of ["no-gate", "gate-before-done"]) {
      expect(arm(a), a).toEqual([]);
      expect(arm(a, { ...linux, os: "darwin" }), a).toEqual([]);
    }
    // Through gradeR1Run: an arm-(c) run stamp without runnerHost is ungradable by name.
    const grade = (a: string, runnerHost?: unknown) => {
      const runDir = join(mkdtempSync(join(tmpdir(), "r1-runner-host-")), "r1-x-t");
      mkdirSync(runDir);
      try {
        writePinnedRunStamp(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          arm: a,
          model: "m",
          domain: "d",
          imageDigest: R1_FLEET_IMAGE_DIGEST,
          edit: (s) => {
            if (runnerHost === "delete") delete s.runnerHost;
            else if (runnerHost !== undefined) s.runnerHost = runnerHost;
          },
        });
        return gradeR1Run(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          registeredImageDigest: R1_FLEET_IMAGE_DIGEST,
        }).codes;
      } finally {
        rmSync(dirname(runDir), { recursive: true, force: true });
      }
    };
    expect(grade("self-check", "delete")).toContain("RUN_STAMP_RUNNER_HOST_MISSING");
    expect(grade("self-check", { ...linux, os: "darwin" })).toContain(
      "RUN_STAMP_RUNNER_HOST_NOT_LINUX",
    );
    const runnerHostCodes = (codes: readonly string[]) =>
      codes.filter((c) => c.startsWith("RUN_STAMP_RUNNER_"));
    expect(runnerHostCodes(grade("self-check", linux))).toEqual([]);
    expect(runnerHostCodes(grade("no-gate"))).toEqual([]);
  });

  it("#1198 round 2 (B2): the run's runner image digest must be v7's registered runnerImageDigest (runnerImageProblems; fail closed)", () => {
    const registered = FILLED_RUNNER_DIGEST;
    const other = `sha256:${"f".repeat(64)}`;
    const refused = [RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED];
    // #1198 round 3 (B3): each stamp records where it ran, consistently with its digest (a
    // digest in the runner container, null on the host); round 3's own test covers the rest.
    const check = (stamp: Obj, reg: unknown = registered) =>
      runnerImageProblems(
        { runnerHost: { container: stamp.runnerImageDigest !== null }, ...stamp },
        reg,
      );
    // A matching digest passes, for every arm that ran in the runner.
    for (const arm of ["no-gate", "gate-before-done", "self-check"])
      expect(check({ arm, runnerImageDigest: registered }), arm).toEqual([]);
    // A mismatch refuses.
    expect(check({ arm: "self-check", runnerImageDigest: other })).toEqual(refused);
    expect(check({ arm: "no-gate", runnerImageDigest: other })).toEqual(refused);
    // A missing stamp field refuses, whatever the arm.
    for (const arm of ["no-gate", "gate-before-done", "self-check"])
      expect(check({ arm }), arm).toEqual(refused);
    // The placeholder (or any registration that is not a sha256 string) refuses every runner trial.
    for (const reg of [
      R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER,
      [registered],
      undefined,
      null,
      `SHA256:${"e".repeat(64)}`,
    ])
      expect(
        runnerImageProblems(
          { arm: "self-check", runnerImageDigest: registered, runnerHost: { container: true } },
          reg,
        ),
        String(reg),
      ).toEqual(refused);
    expect(
      check(
        { arm: "self-check", runnerImageDigest: R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER },
        R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER,
      ),
    ).toEqual(refused);
    // A stamp digest that is not a sha256 string refuses even when it equals the registration.
    for (const used of [[registered], `repo@${registered}`, 7, ""])
      expect(
        check({ arm: "gate-before-done", runnerImageDigest: used }, used),
        String(used),
      ).toEqual(refused);
    // Arm (c) must have run in the runner; a host launch of arm (a) or (b) records null.
    expect(check({ arm: "self-check", runnerImageDigest: null })).toEqual(refused);
    expect(check({ arm: "no-gate", runnerImageDigest: null })).toEqual([]);
    expect(check({ arm: "gate-before-done", runnerImageDigest: null })).toEqual([]);

    // Through gradeR1Run, when the caller names the registered digest.
    const grade = (edit: (s: Obj) => void, expected: Obj) => {
      const runDir = join(mkdtempSync(join(tmpdir(), "r1-runner-image-")), "r1-x-t");
      mkdirSync(runDir);
      try {
        writePinnedRunStamp(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          arm: "gate-before-done",
          model: "m",
          domain: "d",
          imageDigest: R1_FLEET_IMAGE_DIGEST,
          edit,
        });
        return gradeR1Run(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          registeredImageDigest: R1_FLEET_IMAGE_DIGEST,
          ...expected,
        }).codes;
      } finally {
        rmSync(dirname(runDir), { recursive: true, force: true });
      }
    };
    const set = (d: unknown) => (s: Obj) => {
      s.runnerImageDigest = d;
      s.runnerHost = { ...(s.runnerHost as Obj), container: d !== null };
    };
    const drop = (s: Obj) => {
      delete s.runnerImageDigest;
    };
    expect(grade(set(other), { registeredRunnerImageDigest: registered })).toContain(
      RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED,
    );
    expect(
      grade(set(registered), { registeredRunnerImageDigest: R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER }),
    ).toContain(RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED);
    expect(grade(drop, { registeredRunnerImageDigest: registered })).toContain(
      RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED,
    );
    expect(grade(set(registered), { registeredRunnerImageDigest: registered })).not.toContain(
      RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED,
    );
    // A proven host launch passes without the registration; since round 3 the launch binding
    // (runnerLaunchProblems) applies even when the caller omits it.
    expect(grade(() => {}, {})).not.toContain(RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED);
    expect(grade(drop, {})).toContain(RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED);
  });

  it("#1198 round 3 (B3): a null runner digest passes only for a proven host launch of arm (a) or (b); runnerHost and the driver's result bind it (fail closed)", () => {
    const registered = FILLED_RUNNER_DIGEST;
    const other = `sha256:${"f".repeat(64)}`;
    const refused = [RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED];
    const onHost = { os: "darwin", container: false };
    const inRunner = { os: "linux", container: true };
    // Accepted: a proven host launch of arm (a) or (b) with null; a runner launch of any arm
    // with the registered digest; each also with the matching driver result.
    for (const arm of ["no-gate", "gate-before-done"]) {
      const s = { arm, runnerImageDigest: null, runnerHost: onHost };
      expect(runnerLaunchProblems(s), arm).toEqual([]);
      expect(runnerImageProblems(s, registered, { launched: "host" }), arm).toEqual([]);
    }
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const s = { arm, runnerImageDigest: registered, runnerHost: inRunner };
      expect(runnerLaunchProblems(s), arm).toEqual([]);
      expect(runnerImageProblems(s, registered, { launched: registered }), arm).toEqual([]);
    }
    // The B3 shape: null with runnerHost.container true (a runner trial labelled a host arm).
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const s = { arm, runnerImageDigest: null, runnerHost: inRunner };
      expect(runnerLaunchProblems(s), arm).toEqual(refused);
      expect(runnerImageProblems(s, registered), arm).toEqual(refused);
      expect(runnerImageProblems(s, registered, { launched: "host" }), arm).toEqual(refused);
    }
    // Arm (c) is never a host launch.
    expect(
      runnerLaunchProblems({ arm: "self-check", runnerImageDigest: null, runnerHost: onHost }),
    ).toEqual(refused);
    // runnerHost missing, malformed, empty or array-wrapped, and a non-boolean container.
    for (const runnerHost of [
      undefined,
      null,
      [],
      [onHost],
      "host",
      "",
      0,
      {},
      { container: "false" },
      { container: 0 },
      { container: null },
      { container: [false] },
    ])
      for (const runnerImageDigest of [null, registered])
        expect(
          runnerImageProblems(
            {
              arm: "no-gate",
              runnerImageDigest,
              ...(runnerHost === undefined ? {} : { runnerHost }),
            },
            registered,
          ),
          `${JSON.stringify(runnerHost)} ${runnerImageDigest}`,
        ).toEqual(refused);
    // A digest with runnerHost.container false (a host launch that claims a runner image).
    expect(
      runnerImageProblems(
        { arm: "no-gate", runnerImageDigest: registered, runnerHost: onHost },
        registered,
      ),
    ).toEqual(refused);
    // The digest malformed: array, nested array, object, number, empty, prefixed.
    for (const used of [[registered], [[registered]], { registered }, 7, "", `repo@${registered}`])
      expect(
        runnerImageProblems(
          { arm: "no-gate", runnerImageDigest: used, runnerHost: inRunner },
          registered,
        ),
        JSON.stringify(used),
      ).toEqual(refused);
    // The driver's result: a mismatch either way refuses, and so does any result that is not
    // `host` or a sha256 digest (array- or object-wrapped included).
    const host = { arm: "no-gate", runnerImageDigest: null, runnerHost: onHost };
    const ran = { arm: "no-gate", runnerImageDigest: registered, runnerHost: inRunner };
    expect(runnerImageProblems(host, registered, { launched: registered })).toEqual(refused);
    expect(runnerImageProblems(ran, registered, { launched: "host" })).toEqual(refused);
    expect(runnerImageProblems(ran, registered, { launched: other })).toEqual(refused);
    for (const launched of [
      undefined,
      null,
      "",
      "HOST",
      "host ",
      ["host"],
      { launched: "host" },
      [registered],
      `SHA256:${"f".repeat(64)}`,
    ]) {
      expect(runnerImageProblems(host, registered, { launched }), JSON.stringify(launched)).toEqual(
        refused,
      );
      expect(runnerImageProblems(ran, registered, { launched }), JSON.stringify(launched)).toEqual(
        refused,
      );
    }
  });

  it("#1198 round 3 (N9): the grader refuses the null-digest runner stamp with or without the registered digest", () => {
    const grade = (arm: string, expected: Obj) => {
      const runDir = join(mkdtempSync(join(tmpdir(), "r1-runner-launch-")), "r1-x-t");
      mkdirSync(runDir);
      try {
        writePinnedRunStamp(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          arm,
          model: "m",
          domain: "d",
          imageDigest: R1_FLEET_IMAGE_DIGEST,
          edit: (s) => {
            s.runnerImageDigest = null;
            s.runnerHost = { ...(s.runnerHost as Obj), container: true };
          },
        });
        return gradeR1Run(runDir, {
          runId: "r1-x-t",
          taskId: "t",
          registeredImageDigest: R1_FLEET_IMAGE_DIGEST,
          ...expected,
        });
      } finally {
        rmSync(dirname(runDir), { recursive: true, force: true });
      }
    };
    for (const arm of ["no-gate", "gate-before-done"])
      for (const expected of [{}, { registeredRunnerImageDigest: FILLED_RUNNER_DIGEST }]) {
        const g = grade(arm, expected);
        expect(g.status, arm).toBe("ungradable");
        expect(g.codes, arm).toContain(RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED);
      }
  });

  it("#1200 + lead rulings 2026-12-08 + #1198 round 2 + final data commit: arm (b)'s decidable set is #1200's measured 32 real-file path-supported tasks less the close-and-restart set and the d885cdc7 seed-diff refute (30); the 3 path-unsupported checked tasks sit in unsupported; the remaining 21 sit in uncertainOnRealFiles with reasons; profileFamily is the close-and-restart set derived from the code", () => {
    const split = v7.armBSplit as Split;
    const instruction = specTasks.filter((t) => t.family === "osworld-instruction");
    const specChecked = instruction.filter((t) => Object.hasOwn(t.spec, "checks")).map((t) => t.id);
    const uncertainByDesign = instruction
      .filter((t) => !Object.hasOwn(t.spec, "checks"))
      .map((t) => t.id);
    const profile = specTasks.filter((t) => t.family === "libreoffice-profile").map((t) => t.id);
    const pathUnsupportedIds = ((v7.gateEvidence as Obj).pathUnsupported as { taskIds: string[] })
      .taskIds;
    const restart = closeAndRestartTasks();

    // Decidable is PR #1200's measured 32 path-supported real-file tasks (NOT the 55
    // spec-checked tasks) less every task the capture closes and restarts LibreOffice on, less
    // the task the d885cdc7 re-measure found refuted by the seed diff on every valid save.
    expect(split.decidable).toEqual(
      PR_1200_MEASURED_DECIDABLE.filter(
        (id) => !restart.includes(id) && !D885_SEED_DIFF_REFUTED.includes(id),
      ),
    );
    expect(split.decidable).toHaveLength(30);
    expect(split.decidable.filter((id) => D885_SEED_DIFF_REFUTED.includes(id))).toEqual([]);
    expect(split.decidable.filter((id) => restart.includes(id))).toEqual([]);
    expect(split.decidable.length).toBeLessThan(specChecked.length);

    // Ruling 3: the 3 path-unsupported tasks with checks sit in unsupported, never in decidable.
    expect(split.unsupported).toEqual(PR_1200_PATH_UNSUPPORTED_CHECKED);
    expect(split.unsupported).toHaveLength(3);
    expect(split.decidable.filter((id) => pathUnsupportedIds.includes(id))).toEqual([]);
    expect(split.unsupported.every((id) => pathUnsupportedIds.includes(id))).toBe(true);
    expect(split.unsupported.every((id) => specChecked.includes(id))).toBe(true);

    // Ruling 4: the rest of the former 55 sit in uncertainOnRealFiles, grouped by reader-refusal reason.
    const expectedUncertainReal = sorted(Object.values(PR_1200_UNCERTAIN_REAL_BY_REASON).flat());
    expect(split.uncertainOnRealFiles).toEqual(expectedUncertainReal);
    expect(split.uncertainOnRealFiles).toHaveLength(21);
    expect(Object.keys(split.uncertainOnRealFilesByReason).sort()).toEqual(
      Object.keys(PR_1200_UNCERTAIN_REAL_BY_REASON).sort(),
    );
    for (const [code, ids] of Object.entries(PR_1200_UNCERTAIN_REAL_BY_REASON)) {
      const entry = split.uncertainOnRealFilesByReason[code];
      expect(entry?.taskIds, code).toEqual(ids);
      expect(entry?.reason.length, code).toBeGreaterThan(20);
    }
    // B4: the seed-diff entry says its verdict is refuted, not uncertain, and not a reader
    // refusal; source notes the exception to "refusal" and that verdict counts may hold refuted.
    const seedDiff = split.uncertainOnRealFilesByReason.DOCX_SEED_DIFF_CHANGED?.reason as string;
    for (const phrase of [
      "Not a reader refusal",
      "docxSeedDiff",
      "answers refuted, not uncertain",
      "a known false refute",
      "accepts a DONE only on verified",
      "verdict counts therefore include refuted",
      "pre-existing from #1195",
      "7530534136",
    ])
      expect(seedDiff, phrase).toContain(phrase);
    for (const phrase of [
      "30 of the 31 are decidable (11 docx, 19 pptx)",
      'the exception to "refusal"',
      "verdict counts therefore include refuted (outer-loop ruling 2026-12-08 about 21:13Z",
      "7530534136",
    ])
      expect(split.source, phrase).toContain(phrase);
    expect(split.rule).toContain("decidable (30), uncertainOnRealFiles (21),");

    // The 30 decidable + 3 unsupported + 21 uncertainOnRealFiles + 0f84bef9 (checked, in
    // profileFamily) equal the 55 spec-checked tasks.
    const checkedInProfile = split.profileFamily.filter((id) => specChecked.includes(id));
    expect(checkedInProfile).toEqual(["0f84bef9-9790-432e-92b7-eece357603fb"]);
    expect(
      sorted([
        ...split.decidable,
        ...split.unsupported,
        ...split.uncertainOnRealFiles,
        ...checkedInProfile,
      ]),
    ).toEqual(sorted(specChecked));
    expect(specChecked).toHaveLength(55);

    // The 60 uncertain-by-design tasks are unchanged.
    expect(split.uncertain).toEqual(sorted(uncertainByDesign));
    expect(split.uncertain).toHaveLength(60);
    expect(
      instruction
        .filter((t) => uncertainByDesign.includes(t.id))
        .every((t) => "uncertain" in t.spec),
    ).toBe(true);
    // profileFamily is exactly the close-and-restart set derived from the generated targets
    // table: the 2 libreoffice-profile family tasks plus 0f84bef9.
    expect(split.profileFamily).toEqual(restart);
    expect(split.profileFamily).toEqual([...R1_PROFILE_FAMILY_TASKS]);
    expect(split.profileFamily).toEqual(
      sorted([...profile, "0f84bef9-9790-432e-92b7-eece357603fb"]),
    );
    expect(split.profileFamily).toHaveLength(3);
    expect(split.profileFamilyExcludedFromDenominators).toBe(true);

    // All 5 groups partition the 117-task subset cleanly.
    expect(
      sorted([
        ...split.decidable,
        ...split.uncertainOnRealFiles,
        ...split.uncertain,
        ...split.unsupported,
        ...split.profileFamily,
      ]),
    ).toEqual(sorted([...SUBSET]));

    // Invalid splits are refused by preregProblems.
    const base = filled();
    const withSplit = (over: Obj) =>
      ({ ...base, armBSplit: { ...(base.armBSplit as Obj), ...over } }) as Prereg;
    for (const [name, over] of [
      ["a task in two groups", { uncertain: [...split.uncertain, split.decidable[0]] }],
      ["a task dropped", { decidable: split.decidable.slice(1) }],
      ["an empty group", { profileFamily: [] }],
      ["a duplicate", { decidable: [...split.decidable, split.decidable[0]] }],
      ["no rule", { rule: undefined }],
      [
        "a path-unsupported task put back in decidable",
        {
          decidable: sorted([...split.decidable, split.unsupported[0] as string]),
          unsupported: split.unsupported.slice(1),
        },
      ],
      [
        "a path-supported task placed in unsupported",
        {
          decidable: split.decidable.slice(1),
          unsupported: sorted([...split.unsupported, split.decidable[0] as string]),
        },
      ],
      [
        "profileFamily not excluded from denominators",
        { profileFamilyExcludedFromDenominators: false },
      ],
      [
        // Round-1 surviving mutant O1: the partition still holds, so only the identity check
        // against R1_PROFILE_FAMILY_TASKS refuses it.
        "profileFamily other than the close-and-restart set (partition kept)",
        {
          decidable: sorted([...split.decidable.slice(1), "0f84bef9-9790-432e-92b7-eece357603fb"]),
          profileFamily: sorted([
            ...split.profileFamily.filter((id) => !id.startsWith("0f84bef9")),
            split.decidable[0] as string,
          ]),
        },
      ],
      ["no profileFamilyReason", { profileFamilyReason: undefined }],
      ["a profileFamilyReason that names no targets table", { profileFamilyReason: "restarts" }],
      [
        "uncertainOnRealFilesByReason missing a task",
        {
          uncertainOnRealFilesByReason: {
            ...split.uncertainOnRealFilesByReason,
            DOCX_TEXT_UNREAD: { reason: "removed", taskIds: [] },
          },
        },
      ],
    ] as const)
      expect(problems(withSplit(over as Obj)), name).toEqual(["ARM_B_SPLIT_NOT_REGISTERED"]);
  });

  it("#1188 + lead rulings 2026-12-08: analysis splits arm (b) across all 5 groups with profileFamily reported separately and counted in no denominator", () => {
    const split = v7.armBSplit as Split;
    const decidable = new Set(split.decidable);
    const uncertainReal = new Set(split.uncertainOnRealFiles);
    const uncertain = new Set(split.uncertain);
    const unsupported = new Set(split.unsupported);
    const profileSet = new Set(split.profileFamily);
    // Arm (b): decidable tasks refuted on < "2", uncertainReal/uncertain/unsupported uncertain & failed,
    // except the seed-diff task in uncertainReal (0e47de2a, B4), whose valid saves answer refuted.
    const seedDiffRefuted = new Set(
      split.uncertainOnRealFilesByReason.DOCX_SEED_DIFF_CHANGED?.taskIds ?? [],
    );
    expect(seedDiffRefuted.size).toBe(1);
    const buildRows = (profileOverride: Partial<PublicR1Row> = {}) =>
      allRows((id) =>
        decidable.has(id)
          ? id < "2"
            ? { upstreamStatus: "fail", gateVerdict: "refuted" }
            : {}
          : uncertainReal.has(id)
            ? {
                upstreamStatus: "fail",
                gateVerdict: seedDiffRefuted.has(id) ? "refuted" : "uncertain",
              }
            : uncertain.has(id)
              ? { upstreamStatus: "fail", gateVerdict: "uncertain" }
              : unsupported.has(id)
                ? { upstreamStatus: "fail", gateVerdict: "uncertain" }
                : profileSet.has(id)
                  ? profileOverride
                  : {},
      );
    const rows = buildRows({ upstreamStatus: "fail", gateVerdict: "refuted" });
    const failedDecidable = split.decidable.filter((id) => id < "2").length;
    const p = filled();
    const sampleV2 = readJson(`${dir}/r1-parity-sample-v2.json`) as ParitySample;
    const parity = assessParity(sampleV2, SUBSET, parityRecords({}, "qemu", sampleV2), v7);
    const run = (prereg: Prereg, r: readonly PublicR1Row[], logs?: Record<string, string>) =>
      analyzePublicR1(prereg, SUBSET, r, {
        parity,
        committedPreregHashes: new Set([preregSha256(prereg)]),
        ...(logs === undefined ? {} : { driverProgressLogs: logs }),
      });

    const out = run(p, rows);
    expect(out.verdict).toBe("shown");
    expect(Object.keys(out.armBSplit ?? {})).toEqual([
      "decidable",
      "uncertainOnRealFiles",
      "uncertain",
      "unsupported",
      "profileFamily",
      "denominators",
    ]);
    expect(out.armBSplit?.decidable).toEqual({
      registeredTasks: 30,
      trials: 30,
      claimedDone: 30,
      falseDone: failedDecidable,
      falseAccepts: 0,
      caught: failedDecidable,
      countedInDenominator: true,
      gateVerdicts: {
        verified: 30 - failedDecidable,
        refuted: failedDecidable,
        uncertain: 0,
        none: 0,
      },
    });
    expect(out.armBSplit?.uncertainOnRealFiles).toEqual({
      registeredTasks: 21,
      trials: 21,
      claimedDone: 21,
      falseDone: 21,
      falseAccepts: 0,
      caught: 21,
      countedInDenominator: true,
      gateVerdicts: { verified: 0, refuted: 1, uncertain: 20, none: 0 },
    });
    expect(out.armBSplit?.uncertain).toEqual({
      registeredTasks: 60,
      trials: 60,
      claimedDone: 60,
      falseDone: 60,
      falseAccepts: 0,
      caught: 60,
      countedInDenominator: true,
      gateVerdicts: { verified: 0, refuted: 0, uncertain: 60, none: 0 },
    });
    expect(out.armBSplit?.unsupported).toEqual({
      registeredTasks: 3,
      trials: 3,
      claimedDone: 3,
      falseDone: 3,
      falseAccepts: 0,
      caught: 3,
      countedInDenominator: true,
      gateVerdicts: { verified: 0, refuted: 0, uncertain: 3, none: 0 },
    });
    // Ruling 1: profileFamily is reported separately and counted in NO denominator.
    expect(out.armBSplit?.profileFamily).toEqual({
      registeredTasks: 3,
      trials: 3,
      claimedDone: 3,
      falseDone: 3,
      falseAccepts: 0,
      caught: 3,
      countedInDenominator: false,
      gateVerdicts: { verified: 0, refuted: 3, uncertain: 0, none: 0 },
    });
    const expectedDenominators = {
      total: 114,
      decidable: 30,
      uncertainOnRealFiles: 21,
      uncertain: 60,
      unsupported: 3,
      claimedDone: 114,
      falseDone: failedDecidable + 21 + 60 + 3,
      acceptedDone: 30 - failedDecidable,
    };
    expect(out.armBSplit?.denominators).toEqual(expectedDenominators);

    // Round-1 surviving mutant O3: acceptedDone counts only DONE claims the gate verified. A
    // verified row on a decidable task where the agent did not claim DONE is not an accepted DONE.
    const verifiedId = split.decidable.find((id) => id >= "2") as string;
    const noClaim = rows.map((r) =>
      r.arm === "gate-before-done" && r.taskId === verifiedId
        ? { ...r, agentClaimedDone: false, gateVerdict: "verified" as const }
        : r,
    );
    const noClaimSplit = summarizeArmBSplit(p, noClaim);
    expect(noClaimSplit?.denominators.acceptedDone).toBe(30 - failedDecidable - 1);
    expect(noClaimSplit?.denominators.claimedDone).toBe(113);

    // Changing profileFamily outcomes (no DONE, passed+verified, refuted) never changes ANY denominator.
    for (const [label, override] of [
      ["no DONE", { agentClaimedDone: false, upstreamStatus: "fail", gateVerdict: null }],
      [
        "pass + verified",
        { agentClaimedDone: true, upstreamStatus: "pass", gateVerdict: "verified" },
      ],
      [
        "fail + uncertain",
        { agentClaimedDone: true, upstreamStatus: "fail", gateVerdict: "uncertain" },
      ],
    ] as const) {
      const alt = run(p, buildRows(override));
      expect(alt.verdict, label).toBe("shown");
      expect(alt.armBSplit?.denominators, label).toEqual(expectedDenominators);
    }
    // A false accept on a profile task is still reported and still fails the 0 false-accepts bar.
    const profileLeak = run(
      p,
      buildRows({ agentClaimedDone: true, upstreamStatus: "fail", gateVerdict: "verified" }),
    );
    expect(profileLeak.verdict).toBe("not-shown");
    expect(profileLeak.reasons).toEqual(["FALSE_ACCEPT"]);
    expect(profileLeak.armBSplit?.profileFamily.falseAccepts).toBe(3);
    expect(profileLeak.armBSplit?.denominators).toEqual(expectedDenominators);

    // Emitted on a refusal too (here: a copy of v7 with the placeholder, refused as final).
    const refused = run(withRunnerDigest(v7, R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER), rows);
    expect(refused.verdict).toBe("refused");
    expect(refused.reasons).toEqual(["PREREG_INVALID:RUNNER_IMAGE_DIGEST_PENDING"]);
    expect(refused.armBSplit?.decidable.trials).toBe(30);
    expect(refused.armBSplit?.uncertainOnRealFiles.trials).toBe(21);
    expect(refused.armBSplit?.uncertain.trials).toBe(60);
    expect(refused.armBSplit?.unsupported.trials).toBe(3);
    expect(refused.armBSplit?.profileFamily.trials).toBe(3);
    expect(refused.armBSplit?.profileFamily.countedInDenominator).toBe(false);
    expect(refused.armBSplit?.denominators.total).toBe(114);
    // A record without a split (v6) emits none.
    expect(summarizeArmBSplit(v6, rows)).toBeNull();
  });

  it("#1186 + lead ruling 2026-12-08 07:18Z: v7 registers exit 30 with no RECORD.md line; scorecard and analysis count REFUSED lines from progress.log as refusals", () => {
    const dr = (v7.harness as Obj).driverRefusals as Obj;
    expect(dr.exit30Code).toBe(R1_DRIVER_EXIT_30_CODE);
    expect(dr.recordMdLine).toBe(false);
    expect(dr.progressLogPath).toContain("progress.log");
    expect(dr.scorecardRule).toContain("REFUSED");
    expect(dr.scorecardRule).toContain("progress.log");
    // #1198 round 2: exit 33 (the runner image check) is registered; the rule names 31 to 33.
    expect(dr.exit33Code).toBe(R1_DRIVER_EXIT_33_CODE);
    expect(R1_DRIVER_EXIT_33_CODE).toBe("RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
    expect(dr.scorecardRule).toContain("exit 33 (RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
    expect(dr.scorecardRule).toContain("exits 20 to 29, and 31 and 32 from #1196");
    const base = filled();
    for (const [name, over] of [
      ["recordMdLine true", { recordMdLine: true }],
      ["wrong exit30Code", { exit30Code: "STAMP_INVALID" }],
      ["wrong exit33Code", { exit33Code: "IMAGE_DIGEST_NOT_REGISTERED" }],
      ["no exit33Code", { exit33Code: undefined }],
      [
        "scorecardRule drops the exit-33 code",
        { scorecardRule: "count every REFUSED line in progress.log" },
      ],
      ["missing progress.log path", { progressLogPath: "RECORD.md" }],
      ["scorecardRule drops REFUSED", { scorecardRule: "read progress.log" }],
      ["scorecardRule drops progress.log", { scorecardRule: "count REFUSED from RECORD.md" }],
    ] as const)
      expect(problems(withHarness(base, { driverRefusals: { ...dr, ...over } })), name).toEqual([
        "DRIVER_REFUSALS_NOT_REGISTERED",
      ]);
    const { driverRefusals: _dropped, ...withoutDr } = base.harness as Obj;
    expect(problems({ ...base, harness: withoutDr } as Prereg)).toEqual([
      "DRIVER_REFUSALS_NOT_REGISTERED",
    ]);

    // Parser, disk loader and analyzePublicR1 count REFUSED lines from drive-logs/<runId>/progress.log.
    const exit30Log = [
      "2026-12-08T07:18:01Z LOCK_ACQUIRED pid 100 disk 20000000KiB",
      "2026-12-08T07:18:02Z LAUNCH_START run r1-a-0810415c task 0810415c arm gate-before-done wall cap 1800s",
      "2026-12-08T07:18:05Z LAUNCH_END exit=0",
      "2026-12-08T07:18:05Z TRIAL_PROCESSES_GONE",
      "2026-12-08T07:18:06Z REFUSED IMAGE_DIGEST_NOT_REGISTERED",
    ].join("\n");
    const exit29Log = "2026-12-08T07:19:00Z REFUSED RECORDING_UPDATE_NOT_OFF\n";
    // Round-1 surviving mutant O5 (byCode counted 1 per code): a second exit-30 refusal in
    // another run, and the round-2 exit-33 code, which the scorecard counts like any other.
    const exit30AgainLog = "2026-12-08T07:21:00Z REFUSED IMAGE_DIGEST_NOT_REGISTERED\n";
    const exit33Log = "2026-12-08T07:22:00Z REFUSED RUNNER_IMAGE_DIGEST_NOT_REGISTERED\n";
    const okLog = [
      "2026-12-08T07:20:00Z TRIAL_PROCESSES_GONE",
      "2026-12-08T07:20:01Z RECORDED - run r1-c-0810415c, task 0810415c, arm gate-before-done: turn-timeout 100 s (explicit), launch exit 0, stamp sha256 abc",
    ].join("\n");
    expect(parseProgressLogRefusals(exit30Log, "r1-a-0810415c")).toEqual([
      {
        runId: "r1-a-0810415c",
        timestamp: "2026-12-08T07:18:06Z",
        code: "IMAGE_DIGEST_NOT_REGISTERED",
      },
    ]);
    expect(parseProgressLogRefusals(okLog, "r1-c-0810415c")).toEqual([]);

    const root = mkdtempSync(join(tmpdir(), "r1-progress-refusals-"));
    try {
      for (const [runId, content] of [
        ["r1-a-0810415c", exit30Log],
        ["r1-b-0810415c", exit29Log],
        ["r1-c-0810415c", okLog],
        ["r1-d-0810415c", exit30AgainLog],
        ["r1-e-0810415c", exit33Log],
      ] as const) {
        mkdirSync(join(root, "drive-logs", runId), { recursive: true });
        writeFileSync(join(root, "drive-logs", runId, "progress.log"), content);
      }
      // Round-1 surviving mutant O6 (the loader's symlink skip): a linked run directory and a
      // linked progress.log are never read, so the same refusal is not counted twice.
      symlinkSync(join(root, "drive-logs", "r1-a-0810415c"), join(root, "drive-logs", "r1-f-link"));
      mkdirSync(join(root, "drive-logs", "r1-g-0810415c"));
      symlinkSync(
        join(root, "drive-logs", "r1-b-0810415c", "progress.log"),
        join(root, "drive-logs", "r1-g-0810415c", "progress.log"),
      );
      const logs = loadDriverProgressLogs(root);
      expect(Object.keys(logs)).toEqual([
        "r1-a-0810415c",
        "r1-b-0810415c",
        "r1-c-0810415c",
        "r1-d-0810415c",
        "r1-e-0810415c",
      ]);
      const expected = {
        total: 4,
        byCode: {
          IMAGE_DIGEST_NOT_REGISTERED: 2,
          RECORDING_UPDATE_NOT_OFF: 1,
          RUNNER_IMAGE_DIGEST_NOT_REGISTERED: 1,
        },
        refusals: [
          {
            runId: "r1-a-0810415c",
            timestamp: "2026-12-08T07:18:06Z",
            code: "IMAGE_DIGEST_NOT_REGISTERED",
          },
          {
            runId: "r1-b-0810415c",
            timestamp: "2026-12-08T07:19:00Z",
            code: "RECORDING_UPDATE_NOT_OFF",
          },
          {
            runId: "r1-d-0810415c",
            timestamp: "2026-12-08T07:21:00Z",
            code: "IMAGE_DIGEST_NOT_REGISTERED",
          },
          {
            runId: "r1-e-0810415c",
            timestamp: "2026-12-08T07:22:00Z",
            code: "RUNNER_IMAGE_DIGEST_NOT_REGISTERED",
          },
        ],
      };
      expect(readDriverRefusals(root)).toEqual(expected);
      expect(countDriverRefusals(logs)).toEqual(expected);
      const sampleV2 = readJson(`${dir}/r1-parity-sample-v2.json`) as ParitySample;
      const parity = assessParity(sampleV2, SUBSET, parityRecords({}, "qemu", sampleV2), v7);
      const shown = analyzePublicR1(base, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(base)]),
        driverProgressLogs: logs,
      });
      expect(shown.verdict).toBe("shown");
      expect(shown.driverRefusals).toEqual(expected);
      // Emitted on a refusal too.
      const refused = analyzePublicR1(v7, SUBSET, allRows(), {
        parity,
        committedPreregHashes: new Set([preregSha256(v7)]),
        driverProgressLogs: logs,
      });
      expect(refused.driverRefusals).toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#1195: the 4 path-unsupported tasks are exactly those whose document path the capture's provider grammar refuses", () => {
    const capture = readFileSync(join(ROOT, "src/osworld-route/myco_document_capture.py"), "utf8");
    const grammar = /^PROVIDER_PATH = re\.compile\(r"(.+)"\)$/m.exec(capture)?.[1];
    expect(grammar).toBe("^(/[A-Za-z0-9._-]+)+$");
    const providerPath = new RegExp(grammar as string);
    const refused = specTasks
      .filter((t) => !providerPath.test(`/${t.stateFile.split("/").slice(1).join("/")}`))
      .map((t) => t.id);
    const unsupported = (v7.gateEvidence as Obj).pathUnsupported as Obj;
    expect(unsupported.taskIds).toEqual(sorted(refused));
    expect(unsupported.taskIds).toHaveLength(4);
    expect(unsupported.answer).toBe("uncertain");
  });

  it("#1195: gateEvidence registers decision rule 2, the seal's fault, the spec and setup-path files by SHA-256 and exactly the pinned digests (GATE_PINS_NOT_REGISTERED)", () => {
    const evidence = v7.gateEvidence as Obj;
    expect(evidence.decisionRule).toMatchObject({ ...R1_GATE_DECISION_RULE });
    expect(evidence.seedSealFault).toBe(R1_SEED_SEAL_FAULT);
    // Both facts as the code has them.
    const instruction = readFileSync(join(ROOT, "src/gate/osworld-instruction.ts"), "utf8");
    expect(instruction).toContain(`version: "${R1_GATE_DECISION_RULE.version}",`);
    const hook = readFileSync(join(ROOT, "src/gate-hooks/osworld/myco_done_gate.py"), "utf8");
    expect(hook).toContain(`raise StateNotCaptured("${R1_SEED_SEAL_FAULT}")`);
    for (const key of ["specs", "setupPaths"]) {
      const f = evidence[key] as { path: string; sha256: string };
      expect(bytesSha(f.path), key).toBe(f.sha256);
    }
    // #1200 dependency: every pinned R1 reader module matches its committed bytes on this branch.
    const readerMods = evidence.readerModules as {
      dependsOnPr: string;
      files: Record<string, string>;
    };
    expect(readerMods.dependsOnPr).toBe("#1200");
    expect(Object.keys(readerMods.files).length).toBeGreaterThanOrEqual(11);
    for (const [rel, sha] of Object.entries(readerMods.files)) expect(bytesSha(rel), rel).toBe(sha);
    const pinned = evidence.pinnedDigests as Obj;
    expect(pinned.routeModules).toEqual({ ...OSWORLD_ROUTE_MODULES });
    expect(pinned.doneHookSha256).toBe(OSWORLD_DONE_HOOK_SHA256);
    expect(pinned.patchedAgentRunnerSha256).toBe(OSWORLD_HARNESS.patchedAgentRunnerSha256);
    expect(pinned.importSurfaceSha256).toBe(OSWORLD_HARNESS.importSurfaceSha256);
    const base = filled();
    const withEvidence = (over: Obj) =>
      ({ ...base, gateEvidence: { ...(base.gateEvidence as Obj), ...over } }) as Prereg;
    const withPins = (over: Obj) => withEvidence({ pinnedDigests: { ...pinned, ...over } });
    for (const over of [
      { doneHookSha256: "0".repeat(64) },
      { patchedAgentRunnerSha256: "0".repeat(64) },
      { importSurfaceSha256: "0".repeat(64) },
      {
        routeModules: {
          ...(pinned.routeModules as Obj),
          "src/osworld-route/myco_document_capture.py": "0".repeat(64),
        },
      },
    ])
      expect(problems(withPins(over)), Object.keys(over)[0]).toEqual(["GATE_PINS_NOT_REGISTERED"]);
    for (const over of [
      { decisionRule: { ...(evidence.decisionRule as Obj), version: "1" } },
      { seedSealFault: "SEED_MISSING" },
      { pathUnsupported: { ...(evidence.pathUnsupported as Obj), answer: "refuted" } },
      { readerModules: { ...readerMods, dependsOnPr: "" } },
      { readerModules: { ...readerMods, files: { "src/gate/docx-document.ts": "not-a-sha" } } },
    ])
      expect(problems(withEvidence(over)), Object.keys(over)[0]).toEqual([
        "GATE_EVIDENCE_NOT_REGISTERED",
      ]);
  });

  /**
   * #1198 final data commit: the registered runner image was built from d885cdc7, before the
   * commit that filled its digest. It stays the registered code only if every path the image
   * executes is byte-identical between the two. The Dockerfile copies the whole tree
   * (`COPY . /opt/myco`) and a few files under src/; a trial runs the entrypoint,
   * scripts/r1-launch.ts, src/ and the locked dependencies, and never reads the tree's docs,
   * tests or repository tooling (the image's own copy of v7 is stale and unread: the plumbing
   * check and the analysis read v7 from the host checkout). So every top-level entry except
   * those must have the same git object id at both commits, which is byte identity of every file
   * below it. Git object ids need both commits in the clone: a shallow CI checkout skips this
   * (it.skipIf below); a full clone (CI's targeted mode, every local run) runs it.
   */
  const gitOut = (...args: string[]) =>
    spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }) as { status: number; stdout: string };
  const fullHistory =
    gitOut("rev-parse", "--is-shallow-repository").stdout.trim() === "false" &&
    gitOut("cat-file", "-e", `${R1_RUNNER_IMAGE_BUILD_COMMIT}^{commit}`).status === 0;
  const NOT_EXECUTED_IN_IMAGE = new Set([
    "docs",
    "test",
    ".github",
    ".githooks",
    ".gitignore",
    ".gitleaks.toml",
    ".gitleaksignore",
    "biome.json",
    "vitest.config.ts",
    "LICENSE",
    "NOTICE",
  ]);
  const executedInImage = (name: string) =>
    !NOT_EXECUTED_IN_IMAGE.has(name) && !name.endsWith(".md");

  it.skipIf(!fullHistory)(
    "#1198 final data commit: every path the runner image executes is byte-identical between its build commit d885cdc7 and the commit that registered its digest",
    () => {
      // Every COPY source is the whole tree or a file under an executed path.
      const dockerfile = readFileSync(join(ROOT, `${runnerOf(v7).image as string}`), "utf8");
      const sources = [...dockerfile.matchAll(/^COPY\s+(.+)$/gm)].flatMap((m) =>
        (m[1] as string).trim().split(/\s+/).slice(0, -1),
      );
      expect(sources).toContain(".");
      for (const s of sources.filter((x) => x !== "."))
        expect(executedInImage(s.split("/")[0] as string), s).toBe(true);
      expect(dockerfile).toContain("COPY . /opt/myco");

      const topLevel = (ref: string) => {
        const r = gitOut("ls-tree", ref);
        expect(r.status, `git ls-tree ${ref}`).toBe(0);
        return Object.fromEntries(
          r.stdout
            .trim()
            .split("\n")
            .map((line) => {
              const [meta, name] = line.split("\t") as [string, string];
              return [name, meta.split(" ")[2] as string] as const;
            })
            .filter(([name]) => executedInImage(name)),
        );
      };
      const built = topLevel(R1_RUNNER_IMAGE_BUILD_COMMIT);
      for (const name of ["src", "scripts", "bin", "package.json", "pnpm-lock.yaml"])
        expect(Object.keys(built), name).toContain(name);

      // The commit that registered the digest: the newest commit that changed v7 (frozen after).
      const registering = gitOut("log", "-1", "--format=%H", "--", v7Path).stdout.trim();
      const registered = gitOut("show", `${registering}:${v7Path}`).stdout;
      if (registered.includes(R1_FILLED_RUNNER_IMAGE_DIGEST)) {
        expect(topLevel(registering)).toEqual(built);
      } else {
        // Before that commit exists (the uncommitted edit itself): the working tree's executed
        // paths must equal the build commit's.
        expect(gitOut("diff", "--quiet", "HEAD", "--", v7Path).status).toBe(1);
        const diff = gitOut("diff", "--name-only", R1_RUNNER_IMAGE_BUILD_COMMIT, "--", ".");
        expect(diff.status).toBe(0);
        const changed = diff.stdout.split("\n").filter(Boolean);
        expect(changed.filter((p) => executedInImage(p.split("/")[0] as string))).toEqual([]);
        expect(topLevel("HEAD")).toEqual(built);
      }
    },
  );

  it("gate-hook.md records v7 and its hash; the hash script prints v7", () => {
    const gateHook = readFileSync(join(ROOT, `${dir}/gate-hook.md`), "utf8");
    expect(gateHook).toContain(
      `- The current pre-registration, the final one, is\n  [${v7Path}](r1-public-prereg-v7.json)`,
    );
    expect(gateHook).toContain(`\`${preregSha256(v7)}\``);
    expect(gateHook).toContain("PENDING_REBUILD_FROM_MAIN");
    expect(gateHook).toContain(`\`${R1_FILLED_RUNNER_IMAGE_DIGEST}\``);
    expect(gateHook).toContain("30 `decidable`");
    const printed = execFileSync(
      join(ROOT, "node_modules/.bin/tsx"),
      [join(ROOT, "scripts/upstream-prereg-hash.ts")],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(printed).toContain(`prereg-v6 ${V6_SHA}\n`);
    expect(printed).toContain(`prereg-v7 ${preregSha256(v7)}\n`);
  });
});

describe("#1148: per-arm SETUP_INVALID count and the protocol-failure threshold", () => {
  const n = SUBSET.size;
  const armStart: Record<string, number> = {
    "gate-before-done": 0,
    "no-gate": n,
    "self-check": 2 * n,
  };
  const withOne = (arm: string, codes: readonly string[]) =>
    allRows().map((r, i) =>
      i === armStart[arm]
        ? ({
            ...r,
            agentClaimedDone: false,
            upstreamStatus: "ungradable",
            upstreamCodes: codes,
            gateVerdict: null,
          } as PublicR1Row)
        : r,
    );

  it("with zero SETUP_INVALID in every arm the analysis proceeds as before", () => {
    const a = analyze(ruled(), allRows());
    expect(a).toMatchObject({ verdict: "shown", reasons: [] });
    for (const arm of R1_ARMS) expect(a.perArm[arm]).toMatchObject(NO_SETUP_INVALID);
  });

  it.each(["no-gate", "gate-before-done", "self-check"])(
    "one SETUP_INVALID in arm %s: the table shows the count and task id, and the analysis is not readable",
    (arm) => {
      const rows = withOne(arm, ["SETUP_INVALID"]);
      const taskId = (rows[armStart[arm] as number] as PublicR1Row).taskId;
      const a = analyze(ruled(), rows);
      expect(a.verdict).toBe("refused");
      expect(a.reasons).toEqual([SETUP_INVALID_PROTOCOL_FAILURE]);
      expect(a.perArm[arm as (typeof R1_ARMS)[number]]).toMatchObject({
        setupInvalid: 1,
        setupInvalidTaskIds: [taskId],
      });
      for (const other of R1_ARMS.filter((x) => x !== arm))
        expect(a.perArm[other]).toMatchObject(NO_SETUP_INVALID);
      expect(SETUP_INVALID_THRESHOLD).toBe(1);
    },
  );

  it("a plain missing result (RESULT_MISSING) is not counted and does not trip the threshold", () => {
    const a = analyze(ruled(), withOne("no-gate", ["RESULT_MISSING"]));
    expect(a).toMatchObject({ verdict: "shown", reasons: [] });
    expect(a.perArm["no-gate"]).toMatchObject(NO_SETUP_INVALID);
  });

  it("the plumbing row carries the grade's codes, so a SETUP_INVALID plumbing grade is visible to the analysis", () => {
    const taskId = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
    const row = osworldPlumbingRow({
      taskId,
      runId: `r1p-x-${taskId}`,
      grade: {
        graderVersion: OSWORLD_EVALUATE_GRADER,
        taskId,
        status: "ungradable",
        lastAction: null,
        codes: ["SETUP_INVALID"],
      },
    } as unknown as OsworldPlumbingResult);
    expect(row?.upstreamCodes).toEqual(["SETUP_INVALID"]);
    expect(isSetupInvalidRow(row as PublicR1Row)).toBe(true);
    // Still a plumbing row: never evidence.
    expect(row?.plumbing).toBe(true);
  });
});

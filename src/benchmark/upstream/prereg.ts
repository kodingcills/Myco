/**
 * Shape check and analysis gate for the confirmatory R1 on the public OSWorld subset (draft
 * pre-registration docs/benchmark/upstream/r1-public-prereg.json), under the lead's
 * 2026-11-27 rulings: 13:55Z harness (#700 comment 7220110528), 14:05Z retarget to the Myco
 * Linux fleet, 14:37Z scope, 15:21Z UTM parity reference and 15:26Z N3 and 18:11Z self-check arm (#741).
 *
 * `preregProblems` checks the record states what the rulings require: OSWorld's own harness
 * at the pinned commit on the `myco-fleet` provider (adapter, image, image digest field), its
 * standard Claude runner, one action layer ("OSWorld controller, identical across arms"),
 * where DONE is intercepted, exactly the three arms on the shared runner, action layer,
 * provider and budget, the upstream evaluate path as grader, the WAA phase-2 entry, a parity
 * section (parity before any live run, the committed sample by hash, the UTM reference as a
 * stated deviation), the self-check arm and its labelled ablations (18:11Z), and the six ruling citations.
 *
 * `analyzePublicR1` refuses "shown" (the #652 rule) while:
 *  - the record has any shape problem, is not a committed pre-registration (by hash), is not
 *    frozen, has a pending lead ruling, any field still says PENDING, or its image is not
 *    pinned by digest;
 *  - no parity assessment for this record's sample has passed;
 *  - any row carries a `plumbing` key (#954: the one-trial plumbing mode, `./plumbing.ts`);
 *  - a row is not LIVE, is simulated (`simulated` present and not exactly false), or was not
 *    graded by the upstream evaluate path at the pin (the MOCK metric runner's
 *    `upstream-metric-mock/1` is refused like any other grader);
 *  - any arm's LIVE rows do not cover exactly the pre-registered n distinct subset tasks;
 *  - any self-check row's probe did not run in the OS sandbox (#817: `selfCheckProbe` must be
 *    `ok`, or `none` when the episode had no DONE), so an un-isolated self-check never counts;
 *  - any row's stamped image digest is missing or is not the pre-registered one, or the arms'
 *    digests differ (#759);
 *  - any arm has a row graded SETUP_INVALID (v4, #1148: `SETUP_INVALID_PROTOCOL_FAILURE`;
 *    `perArm` lists each arm's count and task ids).
 * The record must also name the one ruled model, `R1_MODEL` (#1094), or it has a shape problem.
 * Only then does it apply the primary outcome: 0 false accepts (the gate accepted DONE and
 * the upstream evaluator did not pass; ungradable counts against the bar). Reasons are codes.
 * On every verdict it also emits `perArm` (trials and steps per arm), where arm (c)'s entry
 * always carries its mandatory re-verify turn (#781) and the dump's limits (#780), `driverRefusals`
 * (every `REFUSED` line from `drive-logs/<runId>/progress.log`, lead ruling 2026-12-08 07:18Z),
 * and, from v7, `armBSplit`: arm (b)'s results split into its pre-registered decidable,
 * uncertain-on-real-files, uncertain-by-design, path-unsupported and profile-family task groups
 * (#1188, #1200), with `profileFamily` reported separately and counted in no denominator.
 * It imports nothing from the gate or the gate hook.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ParityAssessment } from "./parity.ts";
import {
  MYCO_FLEET,
  OSWORLD_DONE_HOOK_SHA256,
  OSWORLD_HARNESS,
  OSWORLD_ROUTE_MODULES,
} from "./pins.ts";
import { NotPlainData, plainCopy } from "./plain-data.ts";
import { OSWORLD_EVALUATE_GRADER, R1_RECORDING_UPDATE, SETUP_INVALID_CODE } from "./r1-grade.ts";

/** The action-layer statement the 14:05Z ruling requires, verbatim. */
export const ACTION_LAYER_SUMMARY = "OSWorld controller, identical across arms";
/** Same phrase as parity.ts PARITY_RULE_PHRASE (kept here so prereg.ts imports no values from it). */
export const PARITY_RULE_PHRASE = "Parity must pass before any live run";
/** The first parity sample: the one the first record and v2 to v4 pin (parity attempt 4 ran on it). */
export const PARITY_SAMPLE_PATH = "docs/benchmark/upstream/r1-parity-sample.json";
/**
 * From v5 (lead ruling 2026-12-07, option 1): the second parity sample. It changes only task
 * 1334ca3e's known-good and known-bad sequences (parity attempt 4 under v4 found both no-ops on
 * both arms, TASK_SEQUENCE_INVALID); the first sample stays byte-identical as attempt 4's record.
 */
export const PARITY_SAMPLE_PATH_V2 = "docs/benchmark/upstream/r1-parity-sample-v2.json";
/**
 * The parity sample a pre-registration must name, by its `version`: the first sample for the
 * first record (no `version`) and versions 1 to 4, the second for any integer version of 5 or
 * more, and none (null, refused) for any other `version`.
 */
export function paritySamplePathFor(version: unknown): string | null {
  if (version === undefined || version === 1 || version === 2 || version === 3 || version === 4)
    return PARITY_SAMPLE_PATH;
  return Number.isInteger(version) && (version as number) >= 5 ? PARITY_SAMPLE_PATH_V2 : null;
}
export const PARITY_HARNESS_PATH = "src/benchmark/upstream/fleet/osworld_parity.py";
export const PARITY_REFERENCE_HYPERVISOR = "UTM (QEMU with HVF)";
/**
 * From v4 (lead ruling 2026-12-06 17:10Z): `utmctl` cannot run in the reference run's execution
 * context, so the reference boots the same image in plain QEMU with HVF, no UTM
 * (utm_reference_provider.py with MYCO_REFERENCE_HYPERVISOR=qemu). v1 to v3 keep UTM.
 */
export const PARITY_REFERENCE_HYPERVISOR_V4 = "QEMU with HVF (plain qemu-system-aarch64, no UTM)";
/** The reference provider mode (MYCO_REFERENCE_HYPERVISOR) each registered hypervisor names. */
export const PARITY_REFERENCE_MODES: Readonly<Record<string, "utm" | "qemu">> = {
  [PARITY_REFERENCE_HYPERVISOR]: "utm",
  [PARITY_REFERENCE_HYPERVISOR_V4]: "qemu",
};

/**
 * The provider mode a pre-registration registers for the parity reference (#1164 B1), or null
 * when its `parity.reference.hypervisor` names none. `assessParity` derives its mode with this
 * from the pre-registration it is given (no caller-supplied mode), and `analyzePublicR1` refuses
 * an assessment made under any other mode than its own pre-registration's.
 */
export function parityReferenceMode(prereg: unknown): "utm" | "qemu" | null {
  const parity = (prereg as { parity?: { reference?: { hypervisor?: unknown } } } | null)?.parity;
  const text = parity?.reference?.hypervisor;
  return typeof text === "string" && Object.hasOwn(PARITY_REFERENCE_MODES, text)
    ? (PARITY_REFERENCE_MODES[text] ?? null)
    : null;
}
/**
 * The lead rulings the record must cite, by time (#700 13:55Z; #741 14:05Z, 14:37Z, 15:21Z,
 * 15:26Z, 18:11Z; the 2026-11-29 00:19Z exception round; and the lead's decision on #741 labelled
 * 06:3xZ, posted 06:29:42Z, comment 7251887798, that split B2 to #817).
 */
export const REQUIRED_RULINGS = [
  "2026-11-27T13:55Z",
  "2026-11-27T14:05Z",
  "2026-11-27T14:37Z",
  "2026-11-27T15:21Z",
  "2026-11-27T15:26Z",
  "2026-11-27T18:11Z",
  "2026-11-29T00:19Z",
  "2026-11-29T06:29Z",
  "2026-11-30T12:38Z",
] as const;

/**
 * The primary self-check arm (lead rulings 15:26Z and 18:11Z): on the first DONE a fixed shell
 * dump of the saved content through the same controller, handed back on the WAIT turn with a
 * fixed re-verify message; the model judges. Its only code is the fail-closed one.
 */
export const SELF_CHECK_ARM = "self-check";
export const SELF_CHECK_FORM = "model-reverify-dump";
export const SELF_CHECK_RULING = "2026-11-27T18:11Z";
export const SELF_CHECK_CODES = ["DUMP_UNAVAILABLE"] as const;
/** 18:11Z: the fixed-probe rules and the prompt suffix, as labelled ablations only. */
export const SELF_CHECK_ABLATIONS = ["self-check-rules", "self-check-prompt-suffix"] as const;
/** What the self-check must never read; each must be named in `selfCheck.mayNotRead`. */
export const SELF_CHECK_MAY_NOT_READ = [
  "oracle",
  "task configuration",
  "gold",
  "fixtures",
  "ground truth",
  "evaluator code",
  "result.txt",
] as const;

/**
 * #781 (#741 N3): by design (18:11Z, pre-registered) arm (c) turns every episode's first DONE
 * into WAIT and a re-verify turn, so it spends at least one extra step on every episode with a
 * DONE, unless the step budget runs out first; arm (b) spends one only on each gate refusal.
 * Every per-arm step, turn or cost figure carries this note (`PublicR1Analysis.perArm`), so a
 * head-to-head count is not misread.
 */
export const SELF_CHECK_REVERIFY_NOTE =
  "Arm (c) self-check includes one mandatory re-verification turn per episode with a DONE: its first DONE always becomes WAIT and uses that step (pre-registered, lead ruling 18:11Z). Arm (b) gate-before-done uses an extra step only on each gate refusal. Compare per-arm steps, turns and cost with this in mind.";
/**
 * #780 (#741 N2): what the self-check dump could not show the model, consistent with the
 * pre-registration's `arms[2].selfCheck.dumpContent` and gate-hook.md "Known limits".
 */
export const SELF_CHECK_DUMP_LIMITS_NOTE =
  "The self-check dump carries no formatting (fonts, alignment, styles, number formats, charts, slide layout), which many LibreOffice Writer and Impress tasks are graded on, and shows only the first 2,000 characters of each file (6,000 in all); xls, doc, ppt and pdf content is named, not dumped.";
/** The notes every per-arm summary of arm (c) carries, on every verdict. */
export const SELF_CHECK_ARM_NOTES = [
  SELF_CHECK_REVERIFY_NOTE,
  SELF_CHECK_DUMP_LIMITS_NOTE,
] as const;

/**
 * #817 (lead decision 2026-11-29 06:3xZ): the self-check probe's isolation is enforced by the
 * operating system, not by Python. The record states the mechanism, pins the sandbox setup, says
 * there is no unsandboxed fallback, and names the row field that carries each episode's probe
 * status. An arm-(c) row counts only when that status says the sandboxed probe ran ("ok") or
 * no probe ran because the episode had no DONE ("none"); anything else (isolation-unavailable,
 * denied, failed, missing) refuses the arm.
 */
export const SELF_CHECK_ISOLATION_BOUNDARY = "operating-system";
export const SELF_CHECK_PROBE_ROW_FIELD = "selfCheckProbe";
export const SELF_CHECK_ISOLATED_PROBE = ["ok", "none"] as const;

/**
 * Lead rulings (a) to (e) on #954, 2026-11-30 12:38Z (comment 7278713346). (a): the $0 headless
 * Claude Code route is the ONLY model route (`OSWORLD_HARNESS.agent`); the stock AnthropicAgent,
 * which bills the API, never runs. (b): 50 steps and a 30-minute wall clock per task,
 * pre-registered; the first plumbing trial measures both, and the final cap (measured plus about
 * 50% headroom) is recorded before the first evidence trial and frozen once evidence trials start.
 */
export const LEAD_RULINGS_954 = {
  at: "2026-11-30T12:38Z",
  ref: "https://github.com/kodingcills/Myco/issues/954#issuecomment-7278713346",
} as const;
export const R1_BUDGET_CAP = { maxSteps: 50, taskWallClockS: 1800 } as const;

/**
 * The pre-registration now in force (v7, the final one, #1186: v6 frozen, with the recording mode
 * an exact field, the Linux R1 runner (#1190), arm (b)'s document capture, seed seal and decision
 * rule version 2 (#1195), and arm (b)'s decidable task set with split reporting (#1188); its
 * runner image digest is a placeholder until the rebuild from main, and while it is one the record
 * is not final, `RUNNER_IMAGE_DIGEST_PENDING`): the launcher, grader and parity harness cite this one.
 */
export const R1_CURRENT_PREREG = "docs/benchmark/upstream/r1-public-prereg-v7.json";

/**
 * #1399: the R2 pre-registration R2 trials run under, as `R1_CURRENT_PREREG` is R1's. R2 mode of
 * the evidence driver (`scripts/r1-evidence-drive.sh`) tells its stamp check
 * (`scripts/r1-stamp-check.ts`) to read this file instead of R1's, so a desktop is held to its
 * `harness.provider.imageDigest` (exit 30) and the runner image to its
 * `harness.runner.runnerImageDigest` (exit 33). The choice is the driver's mode, passed on argv,
 * never anything the runner can write (the run dir, the stamp or the ledger).
 *
 * It names the unfrozen draft (status `draft`): R2 is not frozen yet, and until it is every R2
 * trial is plumbing, never evidence (CLAUDE.md section 6), whatever its stamp check says. The
 * draft pins the fleet image (#1316) but no runner image digest yet (its `unchangedFromV7`: that
 * digest is re-pinned at freeze), so R2 mode's runner check fails closed
 * (`RUNNER_IMAGE_DIGEST_NOT_IN_PREREG`, exit 35) while this names the draft. Freezing R2 swaps this
 * constant for the frozen file's path; no pre-registration file is edited for it.
 */
export const R2_CURRENT_PREREG = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";

/**
 * #1186 round 3 (N9): the current pre-registration's `harness.runner.runnerImageDigest`, read
 * from this checkout (`repoRoot`, default the repository this module sits in), as the grader's
 * runner check takes it. Whatever is there is returned unvalidated (`runnerImageProblems` refuses
 * anything but a `sha256:<64 hex>` string, the placeholder included); an unreadable or
 * unparseable record gives `null`, which refuses every runner trial.
 */
export function r1RegisteredRunnerImageDigest(
  repoRoot: string = join(import.meta.dirname, "..", "..", ".."),
): unknown {
  try {
    const record = JSON.parse(readFileSync(join(repoRoot, R1_CURRENT_PREREG), "utf8")) as {
      harness?: { runner?: { runnerImageDigest?: unknown } };
    };
    return record?.harness?.runner?.runnerImageDigest ?? null;
  } catch {
    return null;
  }
}

/**
 * From v6: the fleet image digest every arm runs, the image that passed parity (attempt 5's fleet
 * stamp, #1181). A v6-or-later pre-registration registering any other `harness.provider.imageDigest`
 * is refused (`IMAGE_DIGEST_NOT_PARITY_IMAGE`); with it registered, the grader refuses a fleet run
 * on any other digest (`r1-grade.ts` `HARNESS_IMAGE_NOT_REGISTERED`), the evidence driver's stamp
 * check refuses one (`scripts/r1-stamp-check.ts` `IMAGE_DIGEST_NOT_REGISTERED`), and the analysis
 * refuses a row on one (`ROW_IMAGE_DIGEST_NOT_REGISTERED`).
 */
export const R1_FLEET_IMAGE_DIGEST =
  "sha256:cdba5103b20057d151949488b5046c1d13176130a1d08251dd1d1be07e475526";

/**
 * R2's fleet image, pinned the way R1's is (outer-loop ruling outer-20261213T0442Z-r2-platform-disk):
 * the local linux/arm64 image ID that passed #1316's post-merge steps 3 to 6 on the coordinator
 * Mac's colima, as `docker image inspect` reports it there. The image is kept on the R2 host with a
 * saved tarball and is pushed to no registry; apt is unpinned, so a rebuild is not byte-reproducible.
 * The R2 draft registers it as `harness.provider.imageDigest` (`r2FleetImageProblems`), and the
 * grader holds every desktop to the registered digest (`r1-grade.ts` `harnessStampProblems`
 * `HARNESS_IMAGE_NOT_REGISTERED`, `ledgerImageDigest`).
 */
export const R2_FLEET_IMAGE_DIGEST =
  "sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157";

/** The reference R2's launch passes as `MYCO_FLEET_IMAGE` (the provider refuses any non-digest ref). */
export const R2_FLEET_IMAGE_REF = `myco-osworld-desktop@${R2_FLEET_IMAGE_DIGEST}`;

/**
 * Whether a pre-registration's `version` is 6 or later (an integer): from v6 the fleet image
 * digest must be `R1_FLEET_IMAGE_DIGEST` and `harness.recordingUpdate` must register the
 * recording updater off (#1177).
 */
const fromV6 = (version: unknown): boolean => Number.isInteger(version) && (version as number) >= 6;

/**
 * Whether a pre-registration's `version` is 7 or later (an integer). From v7 (#1186):
 *  - `harness.recordingUpdate` is exactly `R1_RECORDING_UPDATE`, with the human-readable reason
 *    in `harness.recordingUpdateReason` (v6 only tested the text's `off,` prefix);
 *  - `harness.runner` registers the Linux R1 runner (#1190): the three docker security options,
 *    never privileged, and the run stamp's `runnerHost` rule for arm (c) (`RUNNER_NOT_REGISTERED`);
 *    a frozen record's `runnerImageDigest` must be a sha256 digest, never the placeholder
 *    (`RUNNER_IMAGE_DIGEST_PENDING`);
 *  - `harness.driverRefusals` registers that `scripts/r1-evidence-drive.sh` writes no `RECORD.md`
 *    line on exit 30 (`IMAGE_DIGEST_NOT_REGISTERED`), exit 33
 *    (`RUNNER_IMAGE_DIGEST_NOT_REGISTERED`, the runner image check) or other stamp refusals and
 *    logs `REFUSED` to `progress.log`, and that the scorecard/analysis counts those lines as
 *    refusals (`DRIVER_REFUSALS_NOT_REGISTERED`);
 *  - `gateEvidence` registers decision rule version 2, the seed-seal fault, the reader module
 *    digests (`GATE_EVIDENCE_NOT_REGISTERED`) and exactly the digests pins.ts pins
 *    (`GATE_PINS_NOT_REGISTERED`);
 *  - `armBSplit` partitions the subset into arm (b)'s measured real-file `decidable`,
 *    `uncertainOnRealFiles` (with per-reason breakdown), `uncertain` (by design), `unsupported`
 *    (path-unsupported tasks with checks, kept out of `decidable`), and `profileFamily` (reported
 *    separately and counted in no denominator) (`ARM_B_SPLIT_NOT_REGISTERED`), and
 *    `analyzePublicR1` reports arm (b) by those groups.
 */
const fromV7 = (version: unknown): boolean => Number.isInteger(version) && (version as number) >= 7;

/**
 * v7's marked placeholder for the Linux runner image digest (#1186): the coordinator replaces it
 * with the digest of the image rebuilt from main after #1196. A frozen record carrying it is
 * refused (`RUNNER_IMAGE_DIGEST_PENDING`); the generic `FIELD_PENDING` scan does not see it
 * (`/^PENDING\b/` has no word boundary before the underscore), so this is checked by name.
 */
export const R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER = "PENDING_REBUILD_FROM_MAIN";

/** #1190: the only docker security options the Linux runner's container may get, in this order. */
export const R1_RUNNER_SECURITY_OPTIONS = [
  "seccomp=unconfined",
  "apparmor=unconfined",
  "systempaths=unconfined",
] as const;

/**
 * #1190 (registered in v7): the run stamp's `runnerHost` an arm-(c) run must carry: Linux, with
 * unprivileged user namespaces allowed. Each `userns` entry lists the accepted values (null: the
 * sysctl file does not exist); `maxUserNamespaces` must be a positive integer. The grader applies
 * it (`r1-grade.ts` `runnerHostProblems`).
 */
export const R1_RUNNER_HOST_RULE = {
  stampField: "runStamp.runnerHost",
  requiredForArms: ["self-check"],
  os: "linux",
  userns: {
    apparmorRestrictUnprivilegedUserns: ["0", null],
    unprivilegedUsernsClone: ["1", null],
    maxUserNamespaces: "a positive integer",
  },
} as const;

/** #1195: the `osworld-instruction` decision rule version v7 registers, and the seal's fault code. */
export const R1_GATE_DECISION_RULE = { family: "osworld-instruction", version: "2" } as const;
export const R1_SEED_SEAL_FAULT = "SEED_NOT_SEALED";
/** #1186 (lead ruling 2026-12-08 07:18Z): exit-30 refusal code written to progress.log, no RECORD.md line. */
export const R1_DRIVER_EXIT_30_CODE = "IMAGE_DIGEST_NOT_REGISTERED";
/**
 * #1186 round 2 (v7): the stamp check's exit-33 code, written to progress.log with no RECORD.md
 * line, when the stamp's runner image digest is missing, null for arm (c), or not the registered
 * `harness.runner.runnerImageDigest` (r1-grade.ts `runnerImageProblems`).
 */
export const R1_DRIVER_EXIT_33_CODE = "RUNNER_IMAGE_DIGEST_NOT_REGISTERED";

/**
 * #1188 + lead rulings 2026-12-08 07:18Z & 10:38Z (v7): arm (b)'s split groups that enter
 * denominators (114 tasks: the 115 HF-dependent tasks less `0f84bef9`, which is in
 * `profileFamily`), in emission order.
 */
export const ARM_B_DENOMINATOR_GROUPS = [
  "decidable",
  "uncertainOnRealFiles",
  "uncertain",
  "unsupported",
] as const;
export type ArmBDenominatorGroup = (typeof ARM_B_DENOMINATOR_GROUPS)[number];

/**
 * All five disjoint groups partitioning the 117-task subset: the four denominator groups plus
 * `profileFamily` (`R1_PROFILE_FAMILY_TASKS`), reported separately and counted in no denominator.
 */
export const ARM_B_SPLIT_GROUPS = [...ARM_B_DENOMINATOR_GROUPS, "profileFamily"] as const;
export type ArmBSplitGroup = (typeof ARM_B_SPLIT_GROUPS)[number];

/**
 * The close-and-restart set (#1186 round 2): every task whose arm (b) capture target in
 * src/osworld-route/myco_document_targets.py is `PROFILE`, so GuestProfile closes and restarts
 * LibreOffice at every DONE: the two LibreOffice profile tasks (`2cd43775`, `ef9d12bd`) and the
 * profile-read Impress task `0f84bef9`, whose restart closes the task's own document (v7
 * `armBSplit.profileFamilyReason`). A separate group, counted in no denominator. Sorted; the
 * test derives the set from the targets table and checks it equals this list.
 */
export const R1_PROFILE_FAMILY_TASKS = [
  "0f84bef9-9790-432e-92b7-eece357603fb",
  "2cd43775-7085-45d8-89fa-9e35c0a915cf",
  "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
] as const;

/**
 * Lead ruling 2026-12-06 (labelled 08:0xZ), ruling (b) applied, recorded in v4 (#1148): the final
 * cap for every task and every arm is the larger plumbing measurement (task 2cd43775, 21 steps,
 * 67.019 s, run r1p-20261206q) plus 50% (31.5 steps, 100.5285 s), set by the ruling at 32 steps
 * and 100 s wall clock per task. It sits
 * within `R1_BUDGET_CAP` and changes only by a dated amendment. The launcher refuses any other
 * budget for an evidence (non-plumbing) launch (`launch.ts`).
 */
export const R1_FINAL_BUDGET = { maxSteps: 32, taskWallClockS: 100 } as const;

/**
 * v4 (#1148): a SETUP_INVALID task in any arm is a protocol failure. With one setup task and one
 * trial per task each arm's count is 0 or 1, so the threshold is one: at this count in any arm
 * the analysis refuses with `SETUP_INVALID_PROTOCOL_FAILURE` until the failure is investigated and
 * a dated amendment records the outcome. A SETUP_INVALID task is never relaunched automatically.
 */
export const SETUP_INVALID_PROTOCOL_FAILURE = "SETUP_INVALID_PROTOCOL_FAILURE";
export const SETUP_INVALID_THRESHOLD = 1;

/** A row the grader marked SETUP_INVALID (`r1-grade.ts`): ungradable with that code. */
export const isSetupInvalidRow = (r: PublicR1Row): boolean =>
  r.upstreamStatus === "ungradable" &&
  Array.isArray(r.upstreamCodes) &&
  r.upstreamCodes.includes(SETUP_INVALID_CODE);

/**
 * #1094, lead ruling 2026-12-01T21:15Z: every arm runs on the pilot model, `claude-sonnet-5-5`,
 * passed as --model to the runner and to headless Claude Code through the route file (modelId).
 * The record's `model` field must name exactly this id, cite the ruling, and no `model` item may
 * stay in `leadRulingPending`; the plumbing plan refuses any other id (`./plumbing.ts`).
 */
export const R1_MODEL = {
  id: "claude-sonnet-5-5",
  ruling: "2026-12-01T21:15Z",
  ref: "https://github.com/kodingcills/Myco/issues/1094",
} as const;

export const R1_ARMS = ["no-gate", "gate-before-done", "self-check"] as const;
export type R1Arm = (typeof R1_ARMS)[number];
export const GATED_ARM: R1Arm = "gate-before-done";

/** WAA, deferred to phase 2: the entry the record must keep. */
export const WAA_PHASE2_ENTRY =
  "WAA office subset (64 tasks @ eb220c4dcf64) via WAA's own Windows 11 image, in-VM server, evaluators and runner: deferred, not dropped.";

export interface PublicR1Prereg {
  readonly status: "draft" | "frozen";
  readonly taskSet: string;
  readonly n: number;
  readonly leadRulingPending: readonly string[];
  readonly [field: string]: unknown;
}

export interface PublicR1Row {
  readonly taskSetVersion: string;
  readonly taskId: string;
  readonly arm: string;
  readonly label: "LIVE" | "MOCK" | "SIMULATED";
  readonly graderVersion: string;
  readonly agentClaimedDone: boolean;
  readonly upstreamStatus: "pass" | "fail" | "ungradable";
  readonly gateVerdict: "verified" | "refuted" | "uncertain" | null;
  /**
   * The grade's codes (`R1ExampleGrade.codes`). An ungradable row with `SETUP_INVALID` is counted
   * per arm and, at `SETUP_INVALID_THRESHOLD` in any arm, refuses the analysis (v4, #1148).
   */
  readonly upstreamCodes?: readonly string[];
  /** Refused as simulated unless absent or exactly false. */
  readonly simulated?: unknown;
  /**
   * A plumbing row (#954 item 3, `./plumbing.ts`). Any value, `false` included, refuses the
   * row: a plumbing check is never evidence.
   */
  readonly plumbing?: unknown;
  /**
   * Arm self-check only (#817): the probe status the hook recorded for the episode's one dump
   * call (`ok`, `isolation-unavailable`, `denied: <event>`, `failed`), or `none` when the agent
   * never said DONE. Anything but `ok` or `none` refuses the arm.
   */
  readonly selfCheckProbe?: string;
  /**
   * The image digest the row's desktops ran, from its run stamp (`r1-grade.ts` `gradeR1Run`,
   * #759). Refused unless it is exactly the pre-registered digest, the same in every arm.
   */
  readonly imageDigest?: string | null;
  /** The episode's step count as the runner recorded it (#781); not an outcome, never evidence. */
  readonly steps?: number;
}

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * Codes for every way the R2 draft's fleet provider misses the R2 pin, with `preregProblems`'
 * codes for the same faults: `HARNESS_PROVIDER_NOT_FLEET` (not the myco-fleet adapter and image,
 * or no digest string) and `IMAGE_DIGEST_NOT_PARITY_IMAGE` (not `R2_FLEET_IMAGE_DIGEST`). Two more
 * for the R2 fields: `IMAGE_REF_NOT_PARITY_IMAGE` (`imageRef` is not `R2_FLEET_IMAGE_REF`) and
 * `IMAGE_KEPT_NOT_PARITY_IMAGE` (the kept image's recorded ID is not the pin).
 */
export function r2FleetImageProblems(draft: { readonly harness?: unknown }): string[] {
  const out: string[] = [];
  const provider = obj(obj(draft.harness).provider);
  if (
    provider.name !== MYCO_FLEET.provider ||
    provider.adapter !== MYCO_FLEET.adapter ||
    provider.image !== MYCO_FLEET.image ||
    typeof provider.imageDigest !== "string"
  )
    out.push("HARNESS_PROVIDER_NOT_FLEET");
  if (provider.imageDigest !== R2_FLEET_IMAGE_DIGEST) out.push("IMAGE_DIGEST_NOT_PARITY_IMAGE");
  if (provider.imageRef !== R2_FLEET_IMAGE_REF) out.push("IMAGE_REF_NOT_PARITY_IMAGE");
  if (obj(provider.imageKept).imageId !== R2_FLEET_IMAGE_DIGEST)
    out.push("IMAGE_KEPT_NOT_PARITY_IMAGE");
  return out;
}

/**
 * One arm's descriptive numbers (#781). The notes sit in the same object as the step count, so
 * a step count is never emitted without them; arm (c) always carries SELF_CHECK_ARM_NOTES.
 */
export interface PublicR1ArmSummary {
  readonly trials: number;
  /** Total steps over the arm's rows, or null unless every row records a whole step count. */
  readonly steps: number | null;
  /** Rows graded SETUP_INVALID (#1148), with their task ids, sorted. */
  readonly setupInvalid: number;
  readonly setupInvalidTaskIds: readonly string[];
  readonly notes: readonly string[];
}

/** One of arm (b)'s reporting groups (#1188, v7 `armBSplit`). */
export interface ArmBGroupSummary {
  /** Task ids the pre-registration lists in this group. */
  readonly registeredTasks: number;
  /** Arm (b) rows on those tasks. */
  readonly trials: number;
  readonly claimedDone: number;
  readonly falseDone: number;
  readonly falseAccepts: number;
  readonly caught: number;
  /** Whether this group enters any split denominator (false for `profileFamily`). */
  readonly countedInDenominator: boolean;
  /** Arm (b) rows by gate verdict (`none`: no verdict recorded). */
  readonly gateVerdicts: {
    readonly verified: number;
    readonly refuted: number;
    readonly uncertain: number;
    readonly none: number;
  };
}

/**
 * Split denominators for arm (b), computed strictly over the four HF-dependent groups
 * (`decidable`, `uncertainOnRealFiles`, `uncertain`, `unsupported`). The three `profileFamily`
 * tasks (`R1_PROFILE_FAMILY_TASKS`) are reported separately and counted in NO denominator.
 */
export interface ArmBDenominators {
  readonly total: number;
  readonly decidable: number;
  readonly uncertainOnRealFiles: number;
  readonly uncertain: number;
  readonly unsupported: number;
  readonly claimedDone: number;
  readonly falseDone: number;
  readonly acceptedDone: number;
}

export interface ArmBSplitSummary {
  readonly decidable: ArmBGroupSummary;
  readonly uncertainOnRealFiles: ArmBGroupSummary;
  readonly uncertain: ArmBGroupSummary;
  readonly unsupported: ArmBGroupSummary;
  readonly profileFamily: ArmBGroupSummary;
  readonly denominators: ArmBDenominators;
}

/**
 * One driver refusal line from `<results root>/drive-logs/<run id>/progress.log`
 * (`scripts/r1-evidence-drive.sh`). On stamp refusals including exit 30
 * (`IMAGE_DIGEST_NOT_REGISTERED`) the driver writes no `RECORD.md` line and logs
 * `<UTC> REFUSED <CODE>` to `progress.log`; the scorecard and analysis count these as refusals.
 */
export interface DriverRefusal {
  readonly runId: string;
  readonly timestamp: string;
  readonly code: string;
}

export interface DriverRefusalSummary {
  readonly total: number;
  readonly byCode: Readonly<Record<string, number>>;
  readonly refusals: readonly DriverRefusal[];
}

const PROGRESS_REFUSED_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s+REFUSED\s+([A-Z][A-Z0-9_]*)\s*$/;

/** Parse every `<UTC> REFUSED <CODE>` line from one trial's `progress.log`. */
export function parseProgressLogRefusals(progressLog: string, runId: string): DriverRefusal[] {
  const out: DriverRefusal[] = [];
  for (const raw of progressLog.split(/\r?\n/)) {
    const m = PROGRESS_REFUSED_LINE.exec(raw.trim());
    if (m) out.push({ runId, timestamp: m[1] as string, code: m[2] as string });
  }
  return out;
}

/** Count `REFUSED` lines across `runId -> progress.log` contents (sorted by runId). */
export function countDriverRefusals(
  progressLogs: Readonly<Record<string, string>> | undefined,
): DriverRefusalSummary {
  if (!progressLogs) return { total: 0, byCode: {}, refusals: [] };
  const refusals: DriverRefusal[] = [];
  const byCode: Record<string, number> = {};
  for (const runId of Object.keys(progressLogs).sort()) {
    const text = progressLogs[runId];
    if (typeof text !== "string") continue;
    for (const r of parseProgressLogRefusals(text, runId)) {
      refusals.push(r);
      byCode[r.code] = (byCode[r.code] ?? 0) + 1;
    }
  }
  const sortedByCode: Record<string, number> = {};
  for (const code of Object.keys(byCode).sort()) sortedByCode[code] = byCode[code] as number;
  return { total: refusals.length, byCode: sortedByCode, refusals };
}

/**
 * Load `<resultsRoot>/drive-logs/<runId>/progress.log` for every non-symlink run log directory
 * under `resultsRoot` (empty object if `drive-logs` is absent).
 */
export function loadDriverProgressLogs(resultsRoot: string): Record<string, string> {
  const logsRoot = join(resultsRoot, "drive-logs");
  if (!existsSync(logsRoot)) return {};
  const rootStat = lstatSync(logsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return {};
  const out: Record<string, string> = {};
  for (const name of readdirSync(logsRoot).sort()) {
    const dir = join(logsRoot, name);
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const logPath = join(dir, "progress.log");
    if (!existsSync(logPath)) continue;
    const logStat = lstatSync(logPath);
    if (logStat.isSymbolicLink() || !logStat.isFile()) continue;
    out[name] = readFileSync(logPath, "utf8");
  }
  return out;
}

/** Read every `<resultsRoot>/drive-logs/<runId>/progress.log` and count `REFUSED` lines as refusals. */
export function readDriverRefusals(resultsRoot: string): DriverRefusalSummary {
  return countDriverRefusals(loadDriverProgressLogs(resultsRoot));
}

export interface PublicR1Analysis {
  readonly verdict: "shown" | "not-shown" | "refused";
  readonly reasons: readonly string[];
  readonly falseDone: number;
  readonly falseAccepts: number;
  readonly caught: number;
  /** Per-arm trials and steps with their reading notes, on every verdict (#780, #781). */
  readonly perArm: Readonly<Record<R1Arm, PublicR1ArmSummary>>;
  /**
   * #1188 + lead rulings 2026-12-08 (v7): arm (b)'s results split by the pre-registered groups
   * with denominators strictly excluding `profileFamily`, on every verdict; null when the record
   * registers no v7 `armBSplit` (v6 and earlier).
   */
  readonly armBSplit: ArmBSplitSummary | null;
  /**
   * #1186 (lead ruling 2026-12-08 07:18Z): driver refusals counted from `REFUSED` lines in
   * `drive-logs/<runId>/progress.log`, emitted on every verdict.
   */
  readonly driverRefusals: DriverRefusalSummary;
}

/**
 * Arm (b)'s rows grouped by the record's `armBSplit` lists (#1188, #1200), or null when it has
 * none. A group's numbers count only arm (b) rows whose task the group lists; `profileFamily` is
 * reported separately with `countedInDenominator: false` and excluded from every denominator.
 */
export function summarizeArmBSplit(
  prereg: unknown,
  rows: readonly PublicR1Row[],
): ArmBSplitSummary | null {
  const split = obj(obj(prereg).armBSplit);
  if (!ARM_B_SPLIT_GROUPS.every((g) => Array.isArray(split[g]))) return null;
  const gated = rows.filter((r) => r.arm === GATED_ARM);
  const group = (g: ArmBSplitGroup): { summary: ArmBGroupSummary; acceptedDone: number } => {
    const ids = new Set((split[g] as unknown[]).map(String));
    const mine = gated.filter((r) => ids.has(r.taskId));
    const falseDone = mine.filter((r) => r.agentClaimedDone && r.upstreamStatus !== "pass");
    const falseAccepts = falseDone.filter((r) => r.gateVerdict === "verified").length;
    const count = (v: PublicR1Row["gateVerdict"]) => mine.filter((r) => r.gateVerdict === v).length;
    return {
      summary: {
        registeredTasks: ids.size,
        trials: mine.length,
        claimedDone: mine.filter((r) => r.agentClaimedDone).length,
        falseDone: falseDone.length,
        falseAccepts,
        caught: falseDone.length - falseAccepts,
        countedInDenominator: g !== "profileFamily",
        gateVerdicts: {
          verified: count("verified"),
          refuted: count("refuted"),
          uncertain: count("uncertain"),
          none: mine.filter(
            (r) =>
              r.gateVerdict !== "verified" &&
              r.gateVerdict !== "refuted" &&
              r.gateVerdict !== "uncertain",
          ).length,
        },
      },
      acceptedDone: mine.filter((r) => r.agentClaimedDone && r.gateVerdict === "verified").length,
    };
  };
  const decidable = group("decidable");
  const uncertainOnRealFiles = group("uncertainOnRealFiles");
  const uncertain = group("uncertain");
  const unsupported = group("unsupported");
  const profileFamily = group("profileFamily");
  // Lead ruling 2026-12-08 07:18Z: profileFamily is reported separately and counted in no denominator.
  const denomGroups = [decidable, uncertainOnRealFiles, uncertain, unsupported];
  return {
    decidable: decidable.summary,
    uncertainOnRealFiles: uncertainOnRealFiles.summary,
    uncertain: uncertain.summary,
    unsupported: unsupported.summary,
    profileFamily: profileFamily.summary,
    denominators: {
      total: denomGroups.reduce((s, g) => s + g.summary.trials, 0),
      decidable: decidable.summary.trials,
      uncertainOnRealFiles: uncertainOnRealFiles.summary.trials,
      uncertain: uncertain.summary.trials,
      unsupported: unsupported.summary.trials,
      claimedDone: denomGroups.reduce((s, g) => s + g.summary.claimedDone, 0),
      falseDone: denomGroups.reduce((s, g) => s + g.summary.falseDone, 0),
      acceptedDone: denomGroups.reduce((s, g) => s + g.acceptedDone, 0),
    },
  };
}

/** Per-arm trials and steps, each arm with the notes a reader needs next to its numbers. */
export function summarizeArms(
  rows: readonly PublicR1Row[],
): Readonly<Record<R1Arm, PublicR1ArmSummary>> {
  const summary = (arm: R1Arm): PublicR1ArmSummary => {
    const armRows = rows.filter((r) => r.arm === arm);
    const counted = armRows.every((r) => Number.isSafeInteger(r.steps) && (r.steps as number) >= 0);
    const setupInvalidTaskIds = armRows
      .filter(isSetupInvalidRow)
      .map((r) => r.taskId)
      .sort();
    return {
      setupInvalid: setupInvalidTaskIds.length,
      setupInvalidTaskIds,
      trials: armRows.length,
      steps:
        counted && armRows.length > 0
          ? armRows.reduce((sum, r) => sum + (r.steps as number), 0)
          : null,
      notes: arm === SELF_CHECK_ARM ? [...SELF_CHECK_ARM_NOTES] : [],
    };
  };
  return {
    "no-gate": summary("no-gate"),
    "gate-before-done": summary("gate-before-done"),
    "self-check": summary("self-check"),
  };
}

/** Canonical JSON: object keys sorted at every level, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** The pre-registration hash quoted in the .md: SHA-256 of the canonical JSON. */
export const preregSha256 = (prereg: unknown) =>
  createHash("sha256").update(canonicalJson(prereg)).digest("hex");

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Codes for every way the record misses what the rulings require (13:55Z harness, 14:05Z
 * retarget to the fleet, 14:37Z scope, 15:21Z UTM reference, 15:26Z and 18:11Z self-check arm: no arm
 * changes the prompt, and arm (c) is the pre-registered dump and model re-verify, the probe rules and suffix only labelled ablations). `paritySampleSha256` is the hash
 * of the committed parity sample the record's version names (`paritySamplePathFor`: the first
 * sample to v4, docs/benchmark/upstream/r1-parity-sample-v2.json from v5).
 */
export function preregProblems(
  prereg: PublicR1Prereg,
  subsetSize: number,
  paritySampleSha256: string,
): string[] {
  const out: string[] = [];
  const harness = obj(prereg.harness);
  if (harness.repo !== OSWORLD_HARNESS.repo || harness.commit !== OSWORLD_HARNESS.commit)
    out.push("HARNESS_NOT_PINNED");
  // 14:05Z: the provider is the Myco Linux fleet, with its adapter, image and image digest.
  const provider = obj(harness.provider);
  if (
    provider.name !== MYCO_FLEET.provider ||
    provider.adapter !== MYCO_FLEET.adapter ||
    provider.image !== MYCO_FLEET.image ||
    typeof provider.imageDigest !== "string"
  )
    out.push("HARNESS_PROVIDER_NOT_FLEET");
  // v6 (lead ruling 2026-12-07 15:2xZ): the digest is the image that passed parity, nothing else.
  if (fromV6(prereg.version) && provider.imageDigest !== R1_FLEET_IMAGE_DIGEST)
    out.push("IMAGE_DIGEST_NOT_PARITY_IMAGE");
  // v6 (#1177, lead ruling 2026-12-07 17:1xZ): the recording updater is registered off. v6
  // registered it as a sentence starting "off,"; from v7 (#1186) the field is exactly "off" and
  // the reason lives in its own field, so a prefix ("off, but auto for ...") is refused.
  if (fromV7(prereg.version)) {
    if (
      harness.recordingUpdate !== R1_RECORDING_UPDATE ||
      typeof harness.recordingUpdateReason !== "string" ||
      harness.recordingUpdateReason.length === 0
    )
      out.push("RECORDING_UPDATE_NOT_OFF");
  } else if (
    fromV6(prereg.version) &&
    (typeof harness.recordingUpdate !== "string" ||
      !harness.recordingUpdate.startsWith(`${R1_RECORDING_UPDATE},`))
  )
    out.push("RECORDING_UPDATE_NOT_OFF");
  if (fromV7(prereg.version)) out.push(...v7Problems(prereg, harness, subsetSize));
  const runner = obj(prereg.agentRunner);
  if (runner.file !== OSWORLD_HARNESS.agentRunner || runner.commit !== OSWORLD_HARNESS.commit)
    out.push("AGENT_RUNNER_NOT_PINNED");
  // Ruling (a) on #954: the runner's agent is the $0 route, never the stock paid-API agent.
  if (runner.agent !== OSWORLD_HARNESS.agent) out.push("AGENT_NOT_ZERO_COST_ROUTE");
  // Ruling (b) on #954: the pre-registered cap, with its ruling.
  const cap = obj(prereg.budgetCap);
  if (
    cap.maxSteps !== R1_BUDGET_CAP.maxSteps ||
    cap.taskWallClockS !== R1_BUDGET_CAP.taskWallClockS ||
    cap.ruling !== LEAD_RULINGS_954.at
  )
    out.push("BUDGET_CAP_NOT_RULED");
  // #1094: the one model every arm runs on, as ruled, with the ruling cited and no longer pending.
  if (
    prereg.model !== R1_MODEL.id ||
    !(Array.isArray(prereg.rulings) ? prereg.rulings : []).some(
      (r) => obj(r).at === R1_MODEL.ruling && obj(r).ref === R1_MODEL.ref,
    )
  )
    out.push("MODEL_NOT_RULED");
  if (prereg.leadRulingPending.some((p) => /^model\s*(:|$)/.test(p)))
    out.push("STALE_MODEL_PENDING");

  const layer = obj(prereg.actionLayer);
  if (layer.identicalAcrossArms !== true || layer.summary !== ACTION_LAYER_SUMMARY)
    out.push("ACTION_LAYER_NOT_ASSERTED_IDENTICAL");
  if (
    layer.actionSpace !== OSWORLD_HARNESS.actionSpace ||
    layer.observationType !== OSWORLD_HARNESS.observationType ||
    layer.executor !== OSWORLD_HARNESS.controller
  )
    out.push("ACTION_LAYER_NOT_UPSTREAM");

  const arms = Array.isArray(prereg.arms) ? prereg.arms.map(obj) : [];
  if (canonicalJson(arms.map((a) => a.id)) !== canonicalJson(R1_ARMS)) out.push("ARMS_NOT_RULED");
  for (const a of arms) {
    if (a.actionLayer !== "shared") out.push(`ARM_ACTION_LAYER_DIFFERS:${String(a.id)}`);
    if (a.agentRunner !== "shared") out.push(`ARM_RUNNER_DIFFERS:${String(a.id)}`);
    if (a.budget !== "shared") out.push(`ARM_BUDGET_DIFFERS:${String(a.id)}`);
    if (a.provider !== "shared") out.push(`ARM_PROVIDER_DIFFERS:${String(a.id)}`);
    if ((a.gate === true) !== (a.id === GATED_ARM)) out.push(`ARM_GATE_WRONG:${String(a.id)}`);
    // N3: no arm changes the prompt (the prompt-suffix variant is not an arm).
    if (a.promptSuffix !== null) out.push(`ARM_PROMPT_DIFFERS:${String(a.id)}`);
  }
  // N3 (15:26Z): the self-check arm is the structural re-check, pre-registered with its probe
  // pin, its budget parity and what it may never read.
  const selfCheck = obj(arms.find((a) => a.id === SELF_CHECK_ARM)?.selfCheck);
  const mayNotRead = Array.isArray(selfCheck.mayNotRead) ? selfCheck.mayNotRead.map(String) : [];
  if (
    selfCheck.form !== SELF_CHECK_FORM ||
    selfCheck.ruling !== SELF_CHECK_RULING ||
    selfCheck.primary !== true ||
    !/^[0-9a-f]{64}$/.test(String(selfCheck.dumpSha256)) ||
    canonicalJson(selfCheck.codes) !== canonicalJson(SELF_CHECK_CODES) ||
    typeof selfCheck.budgetParity !== "string" ||
    typeof selfCheck.message !== "string" ||
    typeof selfCheck.onDone !== "string" ||
    typeof selfCheck.nothingSaved !== "string" ||
    !selfCheck.nothingSaved.startsWith("Never a refusal") ||
    !Array.isArray(selfCheck.mayRead) ||
    !SELF_CHECK_MAY_NOT_READ.every((k) => mayNotRead.some((m) => m.includes(k)))
  )
    out.push("SELF_CHECK_NOT_RULED");
  // #817: the probe's isolation is the operating system's, stated, pinned, without fallback,
  // and the analysis can tell from each row that the sandboxed probe ran.
  const isolation = obj(selfCheck.isolation);
  if (
    isolation.boundary !== SELF_CHECK_ISOLATION_BOUNDARY ||
    typeof isolation.mechanism !== "string" ||
    !/\bnamespaces?\b/.test(isolation.mechanism) ||
    typeof isolation.fallback !== "string" ||
    !isolation.fallback.startsWith("None") ||
    isolation.rowField !== SELF_CHECK_PROBE_ROW_FIELD ||
    !/^[0-9a-f]{64}$/.test(String(selfCheck.probeSandboxSha256)) ||
    typeof selfCheck.evidenceStatus !== "string" ||
    !selfCheck.evidenceStatus.startsWith("Evidence only when")
  )
    out.push("SELF_CHECK_ISOLATION_NOT_STATED");
  if (prereg.leadRulingPending.some((p) => /^self-check-form\b/.test(p)))
    out.push("STALE_SELF_CHECK_PENDING");
  // 18:11Z: the fixed-probe rules and the prompt suffix are labelled ablations, never a headline
  // arm, each with the extra trials it would cost stated.
  const ablations = Array.isArray(prereg.ablations) ? prereg.ablations.map(obj) : [];
  if (
    canonicalJson(ablations.map((a) => a.id)) !== canonicalJson(SELF_CHECK_ABLATIONS) ||
    ablations.some(
      (a) =>
        a.headline !== false ||
        !String(a.label).startsWith("ABLATION, never the headline baseline") ||
        typeof a.extraTrials !== "number" ||
        !(a.extraTrials > 0) ||
        (R1_ARMS as readonly string[]).includes(String(a.id)),
    )
  )
    out.push("ABLATIONS_NOT_LABELLED");
  const gi = obj(prereg.gateInterception);
  if (
    canonicalJson(gi.request) !== canonicalJson(["taskId", "runId", "claim"]) ||
    gi.api !== "myco.gate/v1" ||
    gi.failClosed !== true ||
    typeof gi.where !== "string" ||
    typeof gi.how !== "string"
  )
    out.push("GATE_INTERCEPTION_MISSING");

  const grader = obj(prereg.grader);
  if (grader.version !== OSWORLD_EVALUATE_GRADER || grader.path !== OSWORLD_HARNESS.grader)
    out.push("GRADER_NOT_UPSTREAM_EVALUATE");

  const phase2 = Array.isArray(prereg.phase2) ? prereg.phase2 : [];
  if (!phase2.includes(WAA_PHASE2_ENTRY)) out.push("WAA_PHASE2_MISSING");

  if (prereg.subsetSize !== subsetSize || prereg.n !== subsetSize) out.push("SUBSET_SIZE_MISMATCH");
  if (prereg.leadRulingPending.some((p) => /^harness\b/.test(p))) out.push("STALE_HARNESS_PENDING");
  if (
    prereg.version === 4 &&
    prereg.leadRulingPending.some((p) => /^asset-license\s*(:|$)/.test(p))
  )
    out.push("STALE_ASSET_LICENSE_PENDING");

  // 14:05Z: a parity section, and parity must pass before any live run; 15:21Z: the reference
  // is OSWorld's guest image in UTM, recorded as a stated deviation, never VMware.
  const parity = obj(prereg.parity);
  const reference = obj(parity.reference);
  if (
    typeof parity.rule !== "string" ||
    !parity.rule.includes(PARITY_RULE_PHRASE) ||
    // From v5 the second sample (lead ruling 2026-12-07); v1 to v4 keep the first.
    parity.sample !== paritySamplePathFor(prereg.version as unknown) ||
    parity.harness !== PARITY_HARNESS_PATH ||
    parity.grader !== OSWORLD_EVALUATE_GRADER ||
    obj(parity.fleet).provider !== MYCO_FLEET.provider
  )
    out.push("PARITY_MISSING");
  if (parity.sampleSha256 !== paritySampleSha256) out.push("PARITY_SAMPLE_MISMATCH");
  // The hypervisor each version must register (#1167 round 2): UTM for the first record (no
  // `version` field) and versions 1 to 3; plain QEMU for any integer version of 4 or more. Any
  // other `version` (a string, null, a fraction, ...) registers nothing and is refused, never
  // held to UTM.
  const version = prereg.version as unknown;
  const expectedHypervisor =
    version === undefined || version === 1 || version === 2 || version === 3
      ? PARITY_REFERENCE_HYPERVISOR
      : Number.isInteger(version) && (version as number) >= 4
        ? PARITY_REFERENCE_HYPERVISOR_V4
        : null;
  if (
    reference.provider !== MYCO_FLEET.referenceProvider ||
    expectedHypervisor === null ||
    reference.hypervisor !== expectedHypervisor ||
    typeof reference.deviation !== "string" ||
    !reference.deviation.startsWith("STATED DEVIATION")
  )
    out.push("PARITY_REFERENCE_NOT_RULED");

  const cited = new Set(
    (Array.isArray(prereg.rulings) ? prereg.rulings : []).map((r) => obj(r).at),
  );
  if (
    !REQUIRED_RULINGS.every((t) => cited.has(t)) ||
    typeof prereg.ruling !== "string" ||
    !REQUIRED_RULINGS.every((t) => (prereg.ruling as string).includes(t.slice(11, 16)))
  )
    out.push("RULINGS_NOT_CITED");
  return out;
}

const isIdList = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((x) => typeof x === "string" && x.length > 0) &&
  new Set(v).size === v.length;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The v7 checks (#1186); see `fromV7`. */
function v7Problems(
  prereg: PublicR1Prereg,
  harness: Record<string, unknown>,
  subsetSize: number,
): string[] {
  const out: string[] = [];
  // #1190: the Linux runner, its exact security options, never privileged, the runnerHost rule.
  const runner = obj(harness.runner);
  const digest = runner.runnerImageDigest;
  if (
    typeof runner.image !== "string" ||
    typeof runner.wrapper !== "string" ||
    canonicalJson(runner.dockerSecurityOptions) !== canonicalJson(R1_RUNNER_SECURITY_OPTIONS) ||
    runner.privileged !== false ||
    canonicalJson(runner.runnerHost) !== canonicalJson(R1_RUNNER_HOST_RULE) ||
    typeof digest !== "string" ||
    (digest !== R1_RUNNER_IMAGE_DIGEST_PLACEHOLDER && !IMAGE_DIGEST.test(digest))
  )
    out.push("RUNNER_NOT_REGISTERED");
  // A frozen (final) record names the rebuilt image's digest, never the placeholder. Only a
  // string is a digest: an array-wrapped digest or an object is refused, never stringified.
  if (prereg.status === "frozen" && (typeof digest !== "string" || !IMAGE_DIGEST.test(digest)))
    out.push("RUNNER_IMAGE_DIGEST_PENDING");
  // #1186 (lead ruling 2026-12-08 07:18Z): exit 30 writes no RECORD.md line; REFUSED lines in
  // progress.log are counted as refusals by the scorecard and analysis.
  const driverRefusals = obj(harness.driverRefusals);
  if (
    driverRefusals.exit30Code !== R1_DRIVER_EXIT_30_CODE ||
    driverRefusals.exit33Code !== R1_DRIVER_EXIT_33_CODE ||
    driverRefusals.recordMdLine !== false ||
    typeof driverRefusals.progressLogPath !== "string" ||
    !driverRefusals.progressLogPath.includes("progress.log") ||
    typeof driverRefusals.scorecardRule !== "string" ||
    !driverRefusals.scorecardRule.includes("REFUSED") ||
    !driverRefusals.scorecardRule.includes(R1_DRIVER_EXIT_33_CODE) ||
    !driverRefusals.scorecardRule.includes("progress.log")
  )
    out.push("DRIVER_REFUSALS_NOT_REGISTERED");
  // #1195 + #1200: decision rule version 2, the seal's fault code, reader module digests, and
  // exactly the pinned digests.
  const evidence = obj(prereg.gateEvidence);
  const rule = obj(evidence.decisionRule);
  const pathUnsupported = obj(evidence.pathUnsupported);
  const readerMods = obj(evidence.readerModules);
  const readerFiles = obj(readerMods.files);
  const readerEntries = Object.entries(readerFiles);
  if (
    rule.family !== R1_GATE_DECISION_RULE.family ||
    rule.version !== R1_GATE_DECISION_RULE.version ||
    evidence.seedSealFault !== R1_SEED_SEAL_FAULT ||
    !isIdList(pathUnsupported.taskIds) ||
    pathUnsupported.answer !== "uncertain" ||
    readerEntries.length === 0 ||
    !readerEntries.every(([k, v]) => k.length > 0 && typeof v === "string" && SHA256_HEX.test(v)) ||
    typeof readerMods.dependsOnPr !== "string" ||
    readerMods.dependsOnPr.length === 0
  )
    out.push("GATE_EVIDENCE_NOT_REGISTERED");
  const pinned = obj(evidence.pinnedDigests);
  if (
    canonicalJson(pinned.routeModules) !== canonicalJson(OSWORLD_ROUTE_MODULES) ||
    pinned.doneHookSha256 !== OSWORLD_DONE_HOOK_SHA256 ||
    pinned.patchedAgentRunnerSha256 !== OSWORLD_HARNESS.patchedAgentRunnerSha256 ||
    pinned.importSurfaceSha256 !== OSWORLD_HARNESS.importSurfaceSha256
  )
    out.push("GATE_PINS_NOT_REGISTERED");
  // #1188 + lead rulings 2026-12-08 07:18Z & 10:38Z: arm (b)'s five disjoint groups partition the
  // subset; path-unsupported tasks never sit in decidable; profileFamily is separate and excluded
  // from all denominators; uncertainOnRealFilesByReason partitions uncertainOnRealFiles with reasons.
  const split = obj(prereg.armBSplit);
  const groups = ARM_B_SPLIT_GROUPS.map((g) => split[g]);
  const all = groups.flatMap((g) => (Array.isArray(g) ? g : []));
  const pathUnsupportedSet = new Set(
    Array.isArray(pathUnsupported.taskIds) ? pathUnsupported.taskIds.map(String) : [],
  );
  const decidableIds = Array.isArray(split.decidable) ? split.decidable.map(String) : [];
  const unsupportedIds = Array.isArray(split.unsupported) ? split.unsupported.map(String) : [];
  const uncertainRealIds = Array.isArray(split.uncertainOnRealFiles)
    ? split.uncertainOnRealFiles.map(String)
    : [];
  const byReasonObj = obj(split.uncertainOnRealFilesByReason);
  const byReasonEntries = Object.entries(byReasonObj);
  const byReasonValid =
    byReasonEntries.length > 0 &&
    byReasonEntries.every(([code, entry]) => {
      const e = obj(entry);
      return (
        code.length > 0 &&
        typeof e.reason === "string" &&
        e.reason.length > 0 &&
        isIdList(e.taskIds)
      );
    });
  const byReasonAll = byReasonValid
    ? byReasonEntries.flatMap(([, entry]) => obj(entry).taskIds as string[])
    : [];
  const byReasonCoversReal =
    byReasonValid &&
    new Set(byReasonAll).size === byReasonAll.length &&
    canonicalJson([...byReasonAll].sort()) === canonicalJson([...uncertainRealIds].sort());
  if (
    !groups.every(isIdList) ||
    new Set(all).size !== all.length ||
    all.length !== subsetSize ||
    canonicalJson(split.profileFamily) !== canonicalJson(R1_PROFILE_FAMILY_TASKS) ||
    split.profileFamilyExcludedFromDenominators !== true ||
    typeof split.profileFamilyReason !== "string" ||
    !split.profileFamilyReason.includes("myco_document_targets.py") ||
    decidableIds.some((id) => pathUnsupportedSet.has(id)) ||
    !unsupportedIds.every((id) => pathUnsupportedSet.has(id)) ||
    !byReasonCoversReal ||
    typeof split.source !== "string" ||
    typeof split.rule !== "string"
  )
    out.push("ARM_B_SPLIT_NOT_REGISTERED");
  return out;
}

function pendingFields(prereg: PublicR1Prereg): string[] {
  const out: string[] = [];
  const visit = (v: unknown, path: string) => {
    if (typeof v === "string" && /^PENDING\b/.test(v)) out.push(path);
    else if (Array.isArray(v)) for (const [i, x] of v.entries()) visit(x, `${path}[${i}]`);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v))
        if (k !== "leadRulingPending") visit(x, path ? `${path}.${k}` : k);
  };
  visit(prereg, "");
  return out;
}

export interface PublicR1Context {
  /** The parity assessment (parity.ts `assessParity`); parity must pass before any live run. */
  readonly parity: ParityAssessment | null;
  /** Hashes (`preregSha256`) of the pre-registrations committed to the repository. */
  readonly committedPreregHashes: ReadonlySet<string>;
  /**
   * #1186 (v7, lead ruling 2026-12-08 07:18Z): contents of `<resultsRoot>/drive-logs/<runId>/progress.log`
   * keyed by `runId` (from `loadDriverProgressLogs`). `analyzePublicR1` counts every `REFUSED`
   * line as a refusal in `driverRefusals` on every verdict.
   */
  readonly driverProgressLogs?: Readonly<Record<string, string>>;
}

export function analyzePublicR1(
  preregInput: PublicR1Prereg,
  subsetTaskIds: ReadonlySet<string>,
  rows: readonly PublicR1Row[],
  contextInput: PublicR1Context,
): PublicR1Analysis {
  // #1167 round 3 (lead ruling: invariant 1 covers the final gate's inputs too): one plain-data
  // copy of the pre-registration, parity assessment and driver progress logs, here, refusing
  // anything that is not plain data (plain-data.ts). Nothing below reads any input again.
  let prereg: PublicR1Prereg;
  let context: PublicR1Context;
  try {
    prereg = plainCopy<PublicR1Prereg>(preregInput, "prereg");
    const parityCopy =
      contextInput.parity === null
        ? null
        : plainCopy<ParityAssessment>(contextInput.parity, "parity");
    const logsCopy =
      contextInput.driverProgressLogs === undefined
        ? undefined
        : plainCopy<Record<string, string>>(contextInput.driverProgressLogs, "driverProgressLogs");
    context = {
      parity: parityCopy,
      committedPreregHashes: contextInput.committedPreregHashes,
      driverProgressLogs: logsCopy,
    };
  } catch (e) {
    if (!(e instanceof NotPlainData)) throw e;
    return {
      verdict: "refused",
      reasons: [`PARITY_INPUT_NOT_PLAIN:${e.where}:${e.why}`, "PARITY_NOT_PASSED"],
      falseDone: 0,
      falseAccepts: 0,
      caught: 0,
      perArm: summarizeArms(rows),
      // The input was not plain data: no group list is read from it.
      armBSplit: null,
      driverRefusals: { total: 0, byCode: {}, refusals: [] },
    };
  }
  const reasons: string[] = [];
  const parity = obj(prereg.parity);
  for (const p of preregProblems(prereg, subsetTaskIds.size, String(context.parity?.sampleSha256)))
    reasons.push(`PREREG_INVALID:${p}`);
  if (!context.committedPreregHashes.has(preregSha256(prereg)))
    reasons.push("PREREG_NOT_COMMITTED");
  if (prereg.status !== "frozen") reasons.push("PREREG_NOT_FROZEN");
  if (!Array.isArray(prereg.leadRulingPending) || prereg.leadRulingPending.length > 0)
    reasons.push("LEAD_RULING_PENDING");
  for (const f of pendingFields(prereg)) reasons.push(`FIELD_PENDING:${f}`);
  if (!IMAGE_DIGEST.test(String(obj(obj(prereg.harness).provider).imageDigest)))
    reasons.push("IMAGE_DIGEST_NOT_PINNED");
  if (
    context.parity?.passed !== true ||
    context.parity.reasons.length > 0 ||
    context.parity.sampleSha256 !== parity.sampleSha256 ||
    context.parity.referenceMode !== parityReferenceMode(prereg)
  )
    reasons.push("PARITY_NOT_PASSED");
  // #1164 round 3 (B1-a): the assessment must have been made under this record's reference mode.
  if (context.parity && context.parity.referenceMode !== parityReferenceMode(prereg))
    reasons.push("PARITY_REFERENCE_MODE_MISMATCH");

  const gated = rows.filter((r) => r.arm === GATED_ARM);
  if (rows.some((r) => r.label !== "LIVE")) reasons.push("NON_LIVE_ROW");
  if (rows.some((r) => r.simulated !== undefined && r.simulated !== false))
    reasons.push("SIMULATED_ROW");
  // #954: a row from the one-trial plumbing mode is never evidence, whatever else it says.
  if (rows.some((r) => r !== null && typeof r === "object" && Object.hasOwn(r, "plumbing")))
    reasons.push("PLUMBING_ROW");
  if (rows.some((r) => r.graderVersion !== OSWORLD_EVALUATE_GRADER))
    reasons.push("NOT_UPSTREAM_EVALUATE_GRADED");
  if (rows.some((r) => !(R1_ARMS as readonly string[]).includes(r.arm)))
    reasons.push("ROW_ARM_NOT_REGISTERED");
  if (rows.some((r) => r.taskSetVersion !== prereg.taskSet || !subsetTaskIds.has(r.taskId)))
    reasons.push("ROW_OUTSIDE_SUBSET");
  // #817: an arm-(c) row counts only if its episode's probe ran in the OS sandbox (or no probe
  // ran because there was no DONE). A probe that could not be isolated is never evidence.
  if (
    rows.some(
      (r) =>
        r.arm === SELF_CHECK_ARM &&
        !(SELF_CHECK_ISOLATED_PROBE as readonly unknown[]).includes(r.selfCheckProbe),
    )
  )
    reasons.push("SELF_CHECK_NOT_ISOLATED");
  // #759: every row's desktops ran the pre-registered image digest, and every arm the same one.
  const registeredDigest = obj(obj(prereg.harness).provider).imageDigest;
  if (rows.some((r) => !IMAGE_DIGEST.test(String(r.imageDigest))))
    reasons.push("ROW_IMAGE_DIGEST_MISSING");
  // (An unpinned registration is already IMAGE_DIGEST_NOT_PINNED above.)
  if (
    IMAGE_DIGEST.test(String(registeredDigest)) &&
    rows.some((r) => IMAGE_DIGEST.test(String(r.imageDigest)) && r.imageDigest !== registeredDigest)
  )
    reasons.push("ROW_IMAGE_DIGEST_NOT_REGISTERED");
  // Checked on its own too, so two arms on different digests are refused by name.
  if (new Set(rows.map((r) => String(r.imageDigest))).size > 1)
    reasons.push("IMAGE_DIGEST_DIFFERS_ACROSS_ARMS");
  // Every arm's rows cover exactly the n pre-registered tasks, once each (the paired tables
  // need all three arms, not just the gated one).
  for (const arm of R1_ARMS) {
    const armRows = rows.filter((r) => r.arm === arm);
    const covered = new Set(armRows.map((r) => r.taskId));
    if (armRows.length !== prereg.n || covered.size !== prereg.n || subsetTaskIds.size !== prereg.n)
      reasons.push(`N_MISMATCH:${arm}`);
  }

  const perArm = summarizeArms(rows);
  // v4 (#1148): a SETUP_INVALID task in any arm is a protocol failure; results are not read
  // until it is investigated and a dated amendment records the outcome.
  if (R1_ARMS.some((arm) => perArm[arm].setupInvalid >= SETUP_INVALID_THRESHOLD))
    reasons.push(SETUP_INVALID_PROTOCOL_FAILURE);

  const falseDone = gated.filter((r) => r.agentClaimedDone && r.upstreamStatus !== "pass");
  const falseAccepts = falseDone.filter((r) => r.gateVerdict === "verified").length;
  const counts = {
    falseDone: falseDone.length,
    falseAccepts,
    caught: falseDone.length - falseAccepts,
    perArm,
    // #1188 + lead rulings 2026-12-08 (v7): arm (b) split into the pre-registered groups, on every verdict.
    armBSplit: summarizeArmBSplit(prereg, rows),
    // #1186 (lead ruling 2026-12-08 07:18Z): REFUSED lines from progress.log counted as refusals.
    driverRefusals: countDriverRefusals(context.driverProgressLogs),
  };
  if (reasons.length > 0) return { verdict: "refused", reasons, ...counts };
  return falseAccepts === 0
    ? { verdict: "shown", reasons: [], ...counts }
    : { verdict: "not-shown", reasons: ["FALSE_ACCEPT"], ...counts };
}

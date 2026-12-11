/**
 * The live C1 desktop for `myco plan run --live` (capability track V, #1224, slice 5b-1).
 *
 * A live step acts on the C1 Windows guest: the Cua channel the C1 baseline arm drives (one Calc
 * window, screenshots, pixel actions) and the myco-agent file reader. The connection comes
 * through the `PlanRunLive.guest` seam: from the shell, `scripts/myco-plan.ts` fills it with
 * the real guest connection (`c1ShellGuest`, slice 5b-2); tests fill it with fakes. Rulings
 * (#1224, outer loop 2026-12-11 04:20Z and 06:02Z; coordinator 2026-12-11):
 *
 * - **Calc only.** The guest runs the Calc done-checks (`C1_DONE_CHECK_KINDS`). `myco plan run`
 *   refuses a live plan with any other step before approval (exit 3); `c1WatchList` refuses one
 *   here too. There is no Windows-to-OSWorld mapping.
 * - **The fixed guest folder.** A step's working copy is its state file under
 *   `C:\myco\plan-runs\<runId>\`, `/` written as `\` (`c1GuestPath`). The run id and every path
 *   segment are safe ids, so a guest path never leaves that folder. The model never names a path.
 *   Every segment must also name exactly itself on Windows (round 2, B1): a trailing dot or
 *   space (Win32 strips them, so `fixture.csv.` is `fixture.csv`) or a device name (`NUL`,
 *   `COM1.csv`) is refused by `c1GuestPath` and, before approval, by `c1PlanRefusal`, which
 *   also refuses a step whose state file is another step's sealed fixture.
 * - **Policed.** Every `execute` goes through `policedPlanDesktop` (`src/policy/actuators.ts`,
 *   actuator `plan-desktop.execute`), with one policy guard per step from `startPolicy`, bound to
 *   `{ runId, taskId: stepId }`. The unpoliced desktop below is private to this module: the only
 *   desktop it hands out is the policed one. A refusal throws, the guest never sees the action,
 *   and the step ends `AGENT_FAILED`.
 * - **The policy scope (ruling 2).** `documentDir` is the guest run folder, judged through its
 *   host side: the run directory `<evidenceRoot>/<runId>/`, where every captured file lands at the
 *   same relative path. `originalDocument` is the step's sealed fixture there; with none, it is
 *   `C1_NO_ORIGINAL`, an empty file in the run directory whose name is not a safe id, so no state
 *   file, no landed write and no Save can name it. A Save writes the working copy (allowed by a
 *   `write-scope` rule); a Save whose working copy is the sealed fixture is refused by
 *   `no-overwrite-original`.
 * - **The watch list** is the APPROVED step's state file (`c1WatchList`, from the registry the
 *   operator approved), never anything a model reply says. After each forwarded action that does
 *   not end the trial, the desktop reads exactly those files back from the guest, each capped at
 *   `C1_READ_MAX_BYTES`. A read that fails, answers anything but bytes, or is over the cap throws,
 *   so the step ends `AGENT_FAILED` and nothing of that action lands. The bytes are reported as
 *   the action's writes, and the adapter lands them through `landWrites` under the approved
 *   registry's write guard (`real-agent.ts`). The desktop never writes the evidence, never seals
 *   and never decides; the gate decides.
 *
 * Known limits: nothing on the guest reads the control under a point or with focus, so every
 * click is `uncertain` (an `irreversible-action` rule holds it) and every typed text may be a
 * credential (a `no-credential-input` rule holds it). So a live Calc config cannot declare
 * either rule, and menu clicks (File, Save As) go unjudged; the watch list and the landing
 * guard still protect the host evidence. `no-credential-input` covers `type_text` only: the
 * same characters entered one `press_key` at a time are not held (as `keyFacts` on main). The
 * agent protocol has no ranged read, so the cap is checked on the bytes the reader returns,
 * after the transfer.
 */
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CuaOutcome, DeliveryMode, Screenshot } from "../baseline/c1.ts";
import { outcomeEndsTrial } from "../baseline/hcu-shell/loop-policy.ts";
import type { Action } from "../baseline/index.ts";
import { isSafeId } from "../gate/api.ts";
import { FAMILIES } from "../gate/families.ts";
import type { GateTask, TaskRegistry } from "../gate/gate.ts";
import { NO_APPROVALS, policedPlanDesktop } from "../policy/actuators.ts";
import type { TrialScope } from "../policy/engine.ts";
import { type PolicyGuard, type PolicyRecord, startPolicy } from "../policy/guard.ts";
import { win32PathKey, win32SegmentProblem } from "../policy/win32-name.ts";
import { isSafeRelative } from "./agents.ts";
import { type DesktopEffect, type PlanDesktop, RealAgentRefused } from "./real-agent.ts";
import type { AgentStep } from "./run.ts";

/** The done-check kinds a live step on the C1 guest may have: the Calc checks. */
export const C1_DONE_CHECK_KINDS = ["calc-record-edit", "calc-multi-step"] as const;

export function isC1DoneCheckKind(family: string): boolean {
  return (C1_DONE_CHECK_KINDS as readonly string[]).includes(family);
}

/** The guest folder every plan run's working copies live under (coordinator ruling 1). */
export const C1_GUEST_RUN_ROOT = "C:\\myco\\plan-runs\\";

/** The most bytes one watched file read back from the guest may hold. */
export const C1_READ_MAX_BYTES = 8 * 1024 * 1024;

/** The stand-in for the original document when a step has no sealed fixture. Not a safe id. */
export const C1_NO_ORIGINAL = ".myco-plan-no-original";

/**
 * Whether `rel` names exactly itself in the guest folder: a safe relative path whose every
 * segment is a plain Windows file name (`win32SegmentProblem`: no trailing dot or space, no
 * device name). Win32 would open `fixture.csv.` as `fixture.csv` and `NUL` as a device.
 */
export function isC1GuestRelative(rel: unknown): rel is string {
  return (
    isSafeRelative(rel) && rel.split("/").every((seg) => win32SegmentProblem(seg) === undefined)
  );
}

/** `C:\myco\plan-runs\<runId>\`. */
export function c1GuestRunDir(runId: string): string {
  if (!isSafeId(runId) || win32SegmentProblem(runId) !== undefined)
    throw new RealAgentRefused("the run id is not a safe id the guest keeps as written");
  return `${C1_GUEST_RUN_ROOT}${runId}\\`;
}

/**
 * The guest path of `rel` (a safe relative path under the run), `/` written as `\`. A segment
 * Win32 would rewrite or read as a device is refused (`isC1GuestRelative`), so the path the
 * guest opens is the path the host judged.
 */
export function c1GuestPath(runId: string, rel: string): string {
  if (!isC1GuestRelative(rel))
    throw new RealAgentRefused(
      "a guest path must be a safe relative path the guest keeps as written",
    );
  return `${c1GuestRunDir(runId)}${rel.split("/").join("\\")}`;
}

/** The plan fields `c1PlanRefusal` reads: each step's id and done-check. */
export interface C1PlanStep {
  readonly id: string;
  readonly doneCheck: {
    readonly family: string;
    readonly stateFile: string;
    readonly spec: unknown;
  };
}

/**
 * Why a live plan's file names cannot run on the C1 guest, or undefined. `myco plan run` checks
 * it before approval (exit 3), so no key is read and the guest never opens:
 *
 * - the run id, every step's state file and every step's sealed fixture must each name exactly
 *   itself on the guest (`isC1GuestRelative`): no trailing dot or space, no device name;
 * - no step's state file may be another step's sealed fixture, compared as the guest names
 *   files (`win32PathKey`: letter case and trailing dots and spaces fold). Otherwise that
 *   step's Save would overwrite the other step's fixture on the guest before the landing guard
 *   refused the read-back. A step whose state file is its OWN fixture is left to the policy
 *   (`no-overwrite-original`) and the landing guard, which hold it.
 *
 * The message names a step id and never a path.
 */
export function c1PlanRefusal(runId: string, steps: readonly C1PlanStep[]): string | undefined {
  if (!isSafeId(runId) || win32SegmentProblem(runId) !== undefined)
    return "the run id is not a name the Windows guest keeps as written";
  const fixtures = new Map<string, string>();
  for (const step of steps) {
    const { family, stateFile, spec } = step.doneCheck;
    if (!isC1GuestRelative(stateFile))
      return `step "${step.id}": its state file is not a name the Windows guest keeps as written (a trailing dot or space, or a device name)`;
    const fixture = FAMILIES.get(family)?.sealedFixture?.(spec)?.file;
    if (fixture === undefined) continue;
    if (!isC1GuestRelative(fixture))
      return `step "${step.id}": its sealed fixture is not a name the Windows guest keeps as written (a trailing dot or space, or a device name)`;
    fixtures.set(win32PathKey(fixture), step.id);
  }
  for (const step of steps) {
    const owner = fixtures.get(win32PathKey(step.doneCheck.stateFile));
    if (owner !== undefined && owner !== step.id)
      return `step "${step.id}": its state file is the sealed fixture of step "${owner}" on the Windows guest`;
  }
  return undefined;
}

/** The files a step's desktop reads back after each action: the approved state file. */
export function c1WatchList(task: GateTask): readonly string[] {
  if (!isC1DoneCheckKind(task.family.id))
    throw new RealAgentRefused("the C1 guest runs Calc done-checks only");
  return Object.freeze([task.stateFile]);
}

/** The Cua channel to the guest's Calc window, as the C1 baseline arm's channel has it. */
export interface C1Channel {
  screenshot(): Promise<Screenshot>;
  execute(action: Action): Promise<{
    readonly outcome: CuaOutcome;
    readonly deliveryMode?: DeliveryMode;
    readonly escalated?: boolean;
    readonly verified?: boolean;
  }>;
}

/** The guest file reader (myco-agent `read_file`, as `AgentClient.readFile`). */
export interface C1GuestFiles {
  readFile(path: string): Promise<Uint8Array>;
}

/** One step's connection to the guest. */
export interface C1GuestConnection {
  readonly channel: C1Channel;
  readonly files: C1GuestFiles;
}

/** What the connector is opened on: the step and its working copy in the fixed guest folder. */
export interface C1StepTarget {
  readonly runId: string;
  readonly stepId: string;
  /** `C:\myco\plan-runs\<runId>\`. */
  readonly guestDir: string;
  /** The step's working copy: its state file under `guestDir`. */
  readonly guestStateFile: string;
  /** The approved step's state file, relative to the run (slice 5b-2). */
  readonly stateFile: string;
  /**
   * The same file on the host: `<evidenceRoot>/<runId>/<stateFile>` at the run directory's
   * real path. The real connector stages these bytes to `guestStateFile` (slice 5b-2).
   */
  readonly hostStateFile: string;
  /** `--guest-vm`, absolute and checked: the operator's VM folder (slice 5b-2). */
  readonly guestVm: string;
}

/**
 * Opens a step's guest connection. From the shell, `scripts/myco-plan.ts` passes the real one
 * (`c1ShellGuest`, `src/planner/c1-guest.ts`, slice 5b-2); tests pass fakes.
 */
export type C1GuestConnector = (
  target: C1StepTarget,
) => C1GuestConnection | Promise<C1GuestConnection>;

const CUA_OUTCOMES: readonly string[] = [
  "routing-refused",
  "delivered",
  "delivered-stalled",
  "save-failed",
];

async function readCapped(
  files: C1GuestFiles,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  let bytes: unknown;
  try {
    bytes = await files.readFile(path);
  } catch {
    throw new RealAgentRefused(
      "a watched file could not be read back from the guest; the step ended",
    );
  }
  if (!(bytes instanceof Uint8Array))
    throw new RealAgentRefused("the guest answered a watched file with no bytes; the step ended");
  if (bytes.byteLength > maxBytes)
    throw new RealAgentRefused(
      "a watched file read back from the guest is over the size cap; the step ended",
    );
  return new Uint8Array(bytes);
}

/**
 * The unpoliced desktop over one step's connection. Private: `c1DesktopFactory` hands it out
 * only inside `policedPlanDesktop`.
 */
function c1Desktop(
  connection: Promise<C1GuestConnection>,
  runId: string,
  watch: readonly string[],
): PlanDesktop {
  return {
    async screenshot() {
      return (await connection).channel.screenshot();
    },
    async execute(action: Action): Promise<DesktopEffect> {
      const { channel, files } = await connection;
      const delivered = await channel.execute(action);
      const outcome: unknown = delivered?.outcome;
      if (typeof outcome !== "string" || !CUA_OUTCOMES.includes(outcome))
        throw new RealAgentRefused("the guest channel answered with no known outcome");
      // The step ends on this outcome before anything lands, so nothing is read back.
      if (outcomeEndsTrial(outcome)) return { outcome: outcome as CuaOutcome, writes: [] };
      const writes = [];
      for (const to of watch)
        writes.push({
          to,
          bytes: await readCapped(files, c1GuestPath(runId, to), C1_READ_MAX_BYTES),
        });
      return { outcome: outcome as CuaOutcome, writes };
    },
  };
}

/** The run directory, created if missing, at its real path. */
function realRunDir(evidenceRoot: string, runId: string): string {
  const dir = join(evidenceRoot, runId);
  try {
    mkdirSync(dir, { recursive: true });
    return realpathSync.native(dir);
  } catch {
    throw new RealAgentRefused("the run directory could not be opened");
  }
}

/** The policy scope of a step (ruling 2): the run directory and the step's original document. */
export function planStepScope(runDir: string, task: GateTask): TrialScope {
  const fixture = task.family.sealedFixture?.(task.spec)?.file;
  if (fixture !== undefined)
    return { documentDir: runDir, originalDocument: join(runDir, ...fixture.split("/")) };
  const standIn = join(runDir, C1_NO_ORIGINAL);
  try {
    writeFileSync(standIn, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST")
      throw new RealAgentRefused("the stand-in for the original document could not be made");
  }
  const stat = lstatSync(standIn, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile() || stat.size !== 0)
    throw new RealAgentRefused(
      "the stand-in for the original document is not an empty regular file",
    );
  return { documentDir: runDir, originalDocument: standIn };
}

export interface C1DesktopOptions {
  /** The approved registry: the watch list and the scope come from it, never from a reply. */
  readonly tasks: TaskRegistry;
  readonly evidenceRoot: string;
  readonly runId: string;
  /** The host policy config (`--policy-config`), absolute, already checked once. */
  readonly policyConfig: string;
  /** The digest of the config as it was checked: a step whose guard reads other bytes is refused. */
  readonly policySha256: string;
  /** `--guest-vm`, absolute and checked; handed to the connector in each step's target. */
  readonly guestVm: string;
  readonly connect: C1GuestConnector;
}

/**
 * The live desktop factory for the C1 guest: per step, the watch list, a policy guard and the
 * guest connection, and the policed desktop over them. `records()` is each started guard's
 * decision log, in step order, for the run trace.
 */
export function c1DesktopFactory(options: C1DesktopOptions): {
  desktop(step: AgentStep): PlanDesktop;
  records(): readonly PolicyRecord[];
} {
  const { tasks, evidenceRoot, runId, policyConfig, policySha256, guestVm, connect } = options;
  const guards: PolicyGuard[] = [];
  return {
    records: () => guards.map((guard) => guard.record()),
    desktop(step) {
      const task = tasks.get(step.id);
      if (task === undefined) throw new RealAgentRefused("the step has no registered done-check");
      const watch = c1WatchList(task);
      const runDir = realRunDir(evidenceRoot, runId);
      const started = startPolicy({
        configPath: policyConfig,
        scope: planStepScope(runDir, task),
        trial: { runId, taskId: step.id },
        // The live model is given no tool; it acts only through this desktop.
        grantedTools: [],
        agentRoots: [evidenceRoot],
      });
      if (!started.ok)
        throw new RealAgentRefused(
          `the step's policy guard did not start (${started.code}); nothing ran`,
        );
      if (started.guard.configSha256 !== policySha256)
        throw new RealAgentRefused("the policy config changed after it was checked; nothing ran");
      guards.push(started.guard);
      const workingCopy = join(runDir, ...task.stateFile.split("/"));
      const target: C1StepTarget = Object.freeze({
        runId,
        stepId: step.id,
        guestDir: c1GuestRunDir(runId),
        guestStateFile: c1GuestPath(runId, task.stateFile),
        stateFile: task.stateFile,
        hostStateFile: workingCopy,
        guestVm,
      });
      const connection = Promise.resolve().then(() => connect(target));
      // Awaited by the first screenshot; this only keeps a refusal from going unhandled.
      connection.catch(() => {});
      return policedPlanDesktop(c1Desktop(connection, runId, watch), started.guard, {
        trigger: NO_APPROVALS,
        workingCopy,
        // Nothing on the guest reads what has focus, so a credential field cannot be ruled out:
        // a config that declares `no-credential-input` holds every typed text (fail closed).
        focusIsCredential: () => true,
      });
    },
  };
}

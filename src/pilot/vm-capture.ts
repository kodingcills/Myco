/**
 * The live driver's VM step (TIF-274): per trial attempt, a cold reset of the trial VM, the
 * in-guest agent deployed into the reset guest (#691: the trial snapshot holds no agent, so the
 * M1 sweep's verified deploy runs after every reset, before the channel opens), the
 * task's document seeded at a harness-fixed guest path, headless Claude Code on the operator's
 * subscription (`claudeDriver`), and, after the agent stopped, the HOST's own copy of the
 * persisted document read back from the guest over the existing SSH channel (the in-guest
 * agent's `read_file`, reached through `SshTunnel`). That copy is what `runGatedTrial` puts in
 * the sealed vault (#484: `markAgentStopped`, then `vault.capture`, then the harness's own
 * post-stop check). The agent never supplies evidence:
 *
 *  - the guest path is derived by the harness from the trial key alone (`guestTrialPaths`); the
 *    agent cannot name it, and nothing the agent writes on the host (its trial directory, its
 *    transcript, the gate's evidence root) is read by the capture;
 *  - the gate keeps its contract: `myco.gate/v1` takes taskId/runId/claim only, bound to this
 *    one trial; every mid-run call stays `uncertain` (the capture happens after the stop);
 *  - every failure of the VM step (reset, deploy, channel, seed, the pre-agent HCU check, read-back) is a `HarnessFault` with a
 *    fixed, code-only message, never an agent outcome. The read-back never substitutes bytes:
 *    an unreadable document is a fault, not an empty document;
 *  - HCU lost AFTER the agent started (#743, `assertHcuHeld`) is the same kind of fault,
 *    raised after the agent stopped and before the capture, so the partial run is never scored.
 *
 * The reset's boot class (#546's cold-boot guard: `reset-trial-vm: boot class=<cold|fast>`) is
 * reported on the agent report as `resetBootClass`, so the corrections A/B's sticky boot-class
 * halt (#563) sees exactly what the reset measured (null when the line is missing).
 *
 * The optional trial-start CPU reading (#575, TIF-98): about 3 minutes after the reset reported
 * the guest ready (`TRIAL_START_CPU_DELAY_MS`), the step reads the QEMU guest process's
 * cumulative CPU seconds once (`VmBackend.qemuCpuSeconds`) and records it with the seconds since
 * ready on `host-capture.json` (`trialStartCpu`). It is a measurement only: it never delays,
 * fails or faults a trial and is never an agent outcome. A reading that could not be taken is
 * recorded as `missing` with a code (`TRIAL_START_CPU_MISSING`). It is not the reset's
 * first-ssh guest CPU (#546's boot class), which stays as it was.
 *
 * Tests never build `realVmBackend` (it refuses under vitest): they inject a fake `VmBackend`.
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GATE_STATE_FILE } from "../benchmark/gated-rows.ts";
import type { BenchmarkTask } from "../benchmark/taskset.ts";
import { resolveRunLiveToken } from "../integration/run-live-token.ts";
import type { CaptureInput } from "../integrity/vault.ts";
import { AgentClient, SshTunnel } from "../win/agent-client.ts";
import { type ClaudeDriverOptions, claudeDriver, type SpawnFn } from "./claude-transport.ts";
import { checkTrialSnapshot } from "./config.ts";
import type { TokenUsage } from "./cost.ts";
import { HCU_GUEST_COMMAND } from "./hcu-actuator.ts";
import { readActuatorRecord } from "./hcu-actuator-record.ts";
import {
  confirmHcuDesktop,
  HCU_PROBE_TIMEOUT_MS,
  type HcuSpawn,
  openHcuSession,
  probeHcuDesktop,
} from "./hcu-ssh.ts";
import { NO_TRANSPORT_PHASES, type TransportPhases } from "./phase-timing.ts";
import {
  type AgentReport,
  type AttemptContext,
  HarnessFault,
  type PilotDriver,
  type PilotTransport,
} from "./runner.ts";

/** The host's channel to the guest: the in-guest agent over the SSH tunnel. */
export interface GuestChannel {
  writeFile(guestPath: string, bytes: Buffer): Promise<number>;
  readFile(guestPath: string): Promise<Buffer>;
  /**
   * Open the seeded document in Calc on the interactive desktop, and resolve only once Calc
   * answers (#734): the agent starts on an open document, as in hcu+shell's prepare. Rejects
   * if Calc does not open or does not answer within the bound, and promptly once `signal` (the
   * trial deadline's) aborts (#749 item 3).
   */
  openInCalc(guestPath: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export type BootClass = "cold" | "fast";

export interface VmBackend {
  /**
   * Cold-reset the trial VM onto `snapshot`, the plan's `trialSnapshot`, named explicitly
   * (#770: never the script's default); resolves with the boot class the reset printed.
   */
  reset(snapshot: string): Promise<{ readonly bootClass: BootClass | null }>;
  /**
   * Deploy the in-guest agent into the freshly reset guest (TIF-274, #691): the trial snapshot
   * holds no agent, so every reset wipes it. The real backend runs the M1 sweep's verified
   * deploy (`agent/bootstrap/deploy-to-vm.sh`: verified copy, install, scheduled task, a fresh
   * per-deploy token written to the host token file, ping check). Resolves only once that
   * deploy reported success; any failure rejects.
   */
  deploy(): Promise<void>;
  /** Open the guest channel (after a reset the old one is gone with the guest). */
  open(): Promise<GuestChannel>;
  /**
   * The pre-agent HCU check (lead ruling 13:38Z, B1): resolves only once HCU in the reset guest
   * answered over the actuator's channel command line (its attach command) AND produced one
   * screenshot of the interactive desktop, after at most `HCU_WARMUP_ATTEMPTS` screenshot
   * attempts (the bounded warm-up, lead ruling 15:44Z). Any other result rejects. `log` is the
   * harness log; every line written to it is a code. The real backend runs `probeHcuDesktop`
   * (`src/pilot/hcu-ssh.ts`).
   */
  probeHcu(log: (line: string) => void): Promise<void>;
  /**
   * The POST-AGENT HCU backstop (#743 round 2, B1): after the agent stopped, resolves only once
   * HCU answered over a NEW session with the actuator's command line and produced ONE
   * screenshot (no warm-up). It does not check the agent's own session: the actuator's record
   * does (#743 round 3, `assertHcuHeld`). Any other result rejects, and `assertHcuHeld` turns
   * that into a harness fault. `log` lines are codes. The real backend runs
   * `confirmHcuDesktop` (`src/pilot/hcu-ssh.ts`).
   */
  confirmHcu(log: (line: string) => void): Promise<void>;
  /**
   * Optional (#575): the QEMU guest process's cumulative CPU seconds on the host now, or null
   * when it cannot be read. Never consulted for anything but the trial-start CPU reading; a
   * backend without it records the reading as `missing` (`no-sampler`). The real backend reads
   * `ps` (`readQemuCpuSeconds`).
   */
  qemuCpuSeconds?(): Promise<number | null>;
}

/** #575: how long after ready the trial-start CPU reading is taken (about 3 minutes). */
export const TRIAL_START_CPU_DELAY_MS = 180_000;

/** #575: why a trial-start CPU reading is missing. Codes only. */
export const TRIAL_START_CPU_MISSING = ["no-sampler", "unreadable", "trial-ended-first"] as const;
export type TrialStartCpuMissing = (typeof TRIAL_START_CPU_MISSING)[number];

/**
 * #575 (TIF-98): the optional trial-start CPU reading. `read`: the QEMU guest process's
 * cumulative CPU seconds, taken `secondsSinceReady` seconds after the reset reported ready.
 * `missing`: no reading, with the code saying why. Never an agent outcome, never a fault.
 */
export type TrialStartCpu =
  | { readonly status: "read"; readonly qemuCpuS: number; readonly secondsSinceReady: number }
  | { readonly status: "missing"; readonly reason: TrialStartCpuMissing };

/** The harness-log line for the trial-start CPU reading (#575). Codes and numbers only. */
export function trialStartCpuLog(r: TrialStartCpu): string {
  return r.status === "read"
    ? `trial-start-cpu: read qemu_cpu_s=${r.qemuCpuS} seconds_since_ready=${r.secondsSinceReady}`
    : `trial-start-cpu: missing ${r.reason}`;
}

export const DEFAULT_GUEST_ROOT = "C:\\myco\\pilot";
export const HOST_CAPTURE_FILE = "host-capture.json";
export const HOST_CAPTURE_SCHEMA = "myco.pilot.host-capture/1" as const;

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * The trial's guest directory and persisted document, from the trial key alone. Both parts are
 * checked so no value can climb out of the root (no `..`, no separators in the key).
 */
export function guestTrialPaths(
  guestRoot: string,
  trialKey: string,
): { readonly dir: string; readonly persisted: string } {
  if (
    !/^[A-Za-z]:\\(?:[A-Za-z0-9_.-]+\\)*[A-Za-z0-9_-]+$/.test(guestRoot) ||
    guestRoot.includes("..")
  )
    throw new Error(`bad guest root ${JSON.stringify(guestRoot)}: a plain absolute Windows path`);
  if (!/^[a-z0-9][a-z0-9-]{0,95}$/.test(trialKey))
    throw new Error(`bad trial key ${JSON.stringify(trialKey)} for a guest path`);
  const dir = `${guestRoot}\\${trialKey}`;
  return { dir, persisted: `${dir}\\${GATE_STATE_FILE}` };
}

/** The boot class from `reset-trial-vm.sh`'s stderr (the last boot line wins); null if absent. */
export function parseBootClass(stderr: string): BootClass | null {
  let found: BootClass | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const m = /^reset-trial-vm: boot class=(cold|fast) /.exec(line);
    if (m !== null) found = m[1] as BootClass;
  }
  return found;
}

/** The task's committed fixture, checked against the task's `fixtureSha256`. */
export function taskFixtureBytes(repoRoot: string, task: BenchmarkTask): Buffer {
  if (!/^fixtures\/[0-9a-f]{64}\.csv$/.test(task.fixtureFile))
    throw new Error(`${task.taskId}: unexpected fixture path ${task.fixtureFile}`);
  const bytes = readFileSync(
    join(repoRoot, "benchmark", "false-completion", task.taskSetVersion, task.fixtureFile),
  );
  if (sha256(bytes) !== task.fixtureSha256)
    throw new Error(`${task.taskId}: the fixture's sha256 is not the task's fixtureSha256`);
  return bytes;
}

export interface VmStepOptions {
  readonly backend: VmBackend;
  readonly repoRoot: string;
  /** The plan's `trialSnapshot` (#770), passed to every reset as an explicit argument. */
  readonly trialSnapshot: string;
  readonly guestRoot?: string;
  readonly now?: () => number;
  /** The harness log (the run's log). Lines are codes, prefixed with the trial key. */
  readonly log?: (line: string) => void;
  /** #575: the trial-start CPU reading's delay after ready. Default `TRIAL_START_CPU_DELAY_MS`. */
  readonly trialStartCpuDelayMs?: number;
}

/** Fixed, code-only fault messages: the same failure always reads the same (repeat rule). */
export const VM_FAULT = {
  reset: "the trial VM reset failed",
  timeout: "the trial deadline passed during the VM reset",
  deploy: "the in-guest agent deploy failed after the reset",
  deployTimeout: "the trial deadline passed during the in-guest agent deploy",
  open: "the guest channel did not open after the reset",
  calc: "the seeded document did not open in Calc before the agent started",
  calcTimeout: "the trial deadline passed while the seeded document opened in Calc",
  seed: "the task document could not be seeded in the guest",
  seedReadBack: "the seeded task document did not read back intact",
  read: "the persisted document could not be read back from the guest",
  hcu: "hcu-unreachable: HCU produced no screenshot of the interactive desktop before the agent",
  hcuTimeout: "the trial deadline passed before the HCU check",
  hcuLost: "hcu-lost: HCU was lost after the agent started",
  actuatorRecord: "hcu-lost: the actuator left no session record in the trial directory",
} as const;

/** The harness-log line for a mid-trial HCU loss (#743). Codes only. */
export const HCU_LOSS_LOG = (cause: string) => `hcu-loss: ${cause}`;

/** The harness-log cause of a failed post-agent HCU check (#743 round 2, B1). */
export const HCU_FINAL_CHECK_CAUSE = "final-check";

/**
 * The harness-log cause of a record that says `unconfirmed` (#743 round 3): something was sent
 * on the agent's own session and that session never showed a screenshot after it.
 */
export const HCU_UNCONFIRMED_CAUSE = "unconfirmed";

/**
 * #743: after the agent stopped, and before anything is captured or scored, the actuator's
 * session record (`./hcu-actuator-record.ts`) decides whether the agent's outcome can stand.
 * HCU lost mid-trial is a HARNESS fault, `transport-error` with a fixed code-only message, the
 * same mechanism as the pre-agent check: the attempt is kept and re-runs in place under the
 * runner's attempt and abort rules, and the agent's claim is never scored. The agent's token
 * usage is kept on the fault for cost accounting.
 *
 * #743 round 3, B1: the record is checked against the agent's OWN session. Accepted only:
 *  - `held`: the agent's own session (the actuator's one `ssh` child) produced a screenshot
 *    after the last thing sent on it, and it never ended while the actuator served (an end is
 *    latched `lost`/`session-exit` at once); or
 *  - `idle`: the actuator never opened a session (the agent touched no GUI tool), so there was
 *    no session of the agent's to lose.
 * Everything else is the fault: `lost` (any cause, including `session-exit`), `unconfirmed`
 * (logged `unconfirmed`: the actuator died or was stopped between sending something and its
 * session showing a screenshot), a missing record (`VM_FAULT.actuatorRecord`: loss could not
 * have been reported) or an unreadable one. Fail closed.
 *
 * Then, for `held` and `idle` alike, the fresh-session backstop (`VmBackend.confirmHcu`, round
 * 2): one screenshot over a NEW session with the same command line. It cannot vouch for the
 * agent's session (that is the record's job); it catches an HCU dead for everyone. A failure is
 * the same fault (`VM_FAULT.hcuLost`, logged `final-check`).
 */
export async function assertHcuHeld(
  trialDir: string,
  usage: TokenUsage | null,
  backend: Pick<VmBackend, "confirmHcu">,
  log: (line: string) => void,
): Promise<void> {
  const record = readActuatorRecord(trialDir);
  if (record.state !== "held" && record.state !== "idle") {
    log(
      HCU_LOSS_LOG(
        record.state === "lost"
          ? record.cause
          : record.state === "unconfirmed"
            ? HCU_UNCONFIRMED_CAUSE
            : "no-record",
      ),
    );
    throw new HarnessFault(
      "transport-error",
      record.state === "missing" ? VM_FAULT.actuatorRecord : VM_FAULT.hcuLost,
      usage,
    );
  }
  try {
    await backend.confirmHcu(log);
  } catch {
    log(HCU_LOSS_LOG(HCU_FINAL_CHECK_CAUSE));
    throw new HarnessFault("transport-error", VM_FAULT.hcuLost, usage);
  }
}

/** One attempt's VM step: `prepare` before the agent, `capture` after it stopped. */
export class VmTrialStep {
  private channel: GuestChannel | null = null;
  private bootClass: BootClass | null = null;
  private seededSha256: string | null = null;
  /** #575: the trial-start CPU reading once settled; null while pending or before the reset. */
  private cpuReading: TrialStartCpu | null = null;
  private cpuTimer: ReturnType<typeof setTimeout> | null = null;
  private cpuLogged = false;
  private readonly paths: { readonly dir: string; readonly persisted: string };
  /** #751, measurement only: each pre-agent phase's duration, set once the phase completed. */
  private readonly timing: {
    resetMs: number | null;
    deployMs: number | null;
    openMs: number | null;
    seedMs: number | null;
  } = { resetMs: null, deployMs: null, openMs: null, seedMs: null };

  constructor(
    private readonly opts: VmStepOptions,
    private readonly ctx: AttemptContext,
  ) {
    this.paths = guestTrialPaths(opts.guestRoot ?? DEFAULT_GUEST_ROOT, ctx.trialKey);
  }

  get resetBootClass(): BootClass | null {
    return this.bootClass;
  }

  /** #575: the trial-start CPU reading; null while it is pending or before the reset. */
  get trialStartCpu(): TrialStartCpu | null {
    return this.cpuReading;
  }

  /**
   * Settle the reading once (the first settlement wins). `log`: write it to the harness log now
   * (as a code); `close()` settles silently, since it also runs on a fault's path, and
   * `capture()` logs it then.
   */
  private settleCpu(r: TrialStartCpu, log: boolean): void {
    if (this.cpuReading !== null) return;
    this.cpuReading = r;
    if (log) this.logCpu();
  }

  /** Log the settled reading once. A throwing log never escapes: the reading is optional. */
  private logCpu(): void {
    const r = this.cpuReading;
    if (r === null || this.cpuLogged) return;
    this.cpuLogged = true;
    try {
      (this.opts.log ?? (() => {}))(`${this.ctx.trialKey}: ${trialStartCpuLog(r)}`);
    } catch {
      // The reading is a measurement only; a log that fails changes nothing about the trial.
    }
  }

  /**
   * #575: schedule the one trial-start CPU reading, `trialStartCpuDelayMs` after ready. Nothing
   * here throws or awaits: a sampler that throws, rejects or answers anything but a finite,
   * non-negative number settles `missing` (`unreadable`). The timer never holds the process.
   */
  private scheduleTrialStartCpu(readyAt: number): void {
    const backend = this.opts.backend;
    if (backend.qemuCpuSeconds === undefined) {
      this.settleCpu({ status: "missing", reason: "no-sampler" }, true);
      return;
    }
    const now = this.opts.now ?? Date.now;
    const timer = setTimeout(() => {
      this.cpuTimer = null;
      const at = now();
      let sample: Promise<number | null>;
      try {
        sample = Promise.resolve(backend.qemuCpuSeconds?.() ?? null);
      } catch {
        sample = Promise.resolve(null);
      }
      void sample
        .then(
          (v) => v,
          () => null,
        )
        .then((v) => {
          this.settleCpu(
            typeof v === "number" && Number.isFinite(v) && v >= 0
              ? {
                  status: "read",
                  qemuCpuS: v,
                  secondsSinceReady: Math.max(0, Math.round((at - readyAt) / 1000)),
                }
              : { status: "missing", reason: "unreadable" },
            true,
          );
        });
    }, this.opts.trialStartCpuDelayMs ?? TRIAL_START_CPU_DELAY_MS);
    timer.unref?.();
    this.cpuTimer = timer;
  }

  /** #751: the pre-agent phases measured so far (null: not reached or not completed). */
  get phases(): Pick<TransportPhases, "resetMs" | "deployMs" | "openMs" | "seedMs"> {
    return { ...this.timing };
  }

  async prepare(): Promise<void> {
    // A harness bug (a missing or altered fixture) is not a fault to retry: it throws plainly.
    const doc = taskFixtureBytes(this.opts.repoRoot, this.ctx.task);
    const now = this.opts.now ?? Date.now;
    let at = now();
    /** Close the phase that started at `at`: its duration, and the next phase starts now. */
    const lap = (): number => {
      const t = now();
      const ms = t - at;
      at = t;
      return ms;
    };
    try {
      this.bootClass = (await this.opts.backend.reset(this.opts.trialSnapshot)).bootClass;
    } catch (error) {
      if (error instanceof HarnessFault) throw error;
      throw new HarnessFault("spawn-failed", VM_FAULT.reset);
    }
    this.timing.resetMs = lap();
    // #575: ready is when the reset resolved; the optional reading runs beside the trial.
    this.scheduleTrialStartCpu(at);
    if (this.ctx.signal.aborted) throw new HarnessFault("timeout", VM_FAULT.timeout);
    // The reset wiped the in-guest agent (the trial snapshot holds none; TIF-274, #691), so it
    // is deployed again before the channel opens, on every attempt. A failed deploy is a fault
    // of the harness (re-run in place under the runner's rules), never an agent outcome, and
    // the channel is not opened after it.
    try {
      await this.opts.backend.deploy();
    } catch {
      throw new HarnessFault("transport-error", VM_FAULT.deploy);
    }
    this.timing.deployMs = lap();
    if (this.ctx.signal.aborted) throw new HarnessFault("timeout", VM_FAULT.deployTimeout);
    try {
      this.channel = await this.opts.backend.open();
    } catch {
      throw new HarnessFault("transport-error", VM_FAULT.open);
    }
    this.timing.openMs = lap();
    let back: Buffer;
    try {
      const written = await this.channel.writeFile(this.paths.persisted, doc);
      if (written !== doc.length) throw new Error("short write");
      back = await this.channel.readFile(this.paths.persisted);
    } catch {
      await this.close();
      throw new HarnessFault("transport-error", VM_FAULT.seed);
    }
    if (sha256(back) !== sha256(doc)) {
      await this.close();
      throw new HarnessFault("transport-error", VM_FAULT.seedReadBack);
    }
    // #734: the agent starts on the document open in Calc (as hcu+shell's prepare). A failure
    // here is a harness fault, re-run in place under the runner's rules, never an agent outcome.
    // The open gets the trial deadline's signal and stops promptly when it aborts; a deadline
    // that passed during the open is a `timeout`, not a `transport-error` (#749 item 3).
    try {
      await this.channel.openInCalc(this.paths.persisted, this.ctx.signal);
    } catch {
      await this.close();
      if (this.ctx.signal.aborted) throw new HarnessFault("timeout", VM_FAULT.calcTimeout);
      throw new HarnessFault("transport-error", VM_FAULT.calc);
    }
    // A deadline that passed while Calc opened is caught by the check right before the HCU probe.
    this.seededSha256 = sha256(doc);
    // The pre-agent HCU check (lead ruling 13:38Z, B1; hcu+shell's `hcu-unreachable`): after
    // reset, deploy and seed, and before the agent starts, HCU must answer on the actuator's
    // own channel and produce ONE screenshot of the interactive desktop. An unreachable HCU,
    // or one that answers but cannot screenshot the desktop (e.g. a session-0 HCU), is a
    // HARNESS fault with a fixed code-only message: the attempt is kept and re-runs in place
    // under the runner's attempt and abort rules. It is never the agent's NOT DONE, nothing is
    // counted, and the agent is never started.
    if (this.ctx.signal.aborted) {
      await this.close();
      throw new HarnessFault("timeout", VM_FAULT.hcuTimeout);
    }
    // A freshly booted guest's first screenshot can time out (VM-owner findings on #733): the
    // probe allows a bounded warm-up (3 attempts, 10 s apart, fixed), each attempt logged as a
    // code. Only all attempts failing is the fault below; the agent starts only after one
    // screenshot succeeded.
    const log = this.opts.log ?? (() => {});
    const trialKey = this.ctx.trialKey;
    try {
      await this.opts.backend.probeHcu((line) => log(`${trialKey}: ${line}`));
    } catch {
      await this.close();
      throw new HarnessFault("transport-error", VM_FAULT.hcu);
    }
    // #751 `seedMs`: the seed write and read-back, Calc open and the HCU check, until the agent.
    this.timing.seedMs = lap();
  }

  /** The host's copy of the persisted document, read from the guest; never the agent's. */
  async capture(): Promise<CaptureInput> {
    const channel = this.channel;
    if (channel === null) throw new HarnessFault("transport-error", VM_FAULT.read);
    let bytes: Buffer;
    try {
      bytes = await channel.readFile(this.paths.persisted);
    } catch {
      throw new HarnessFault("transport-error", VM_FAULT.read);
    } finally {
      await this.close();
    }
    const persisted = new Uint8Array(bytes);
    this.logCpu(); // #575: a reading `close()` settled is logged here, on the capture's path
    const provenance = {
      schema: HOST_CAPTURE_SCHEMA,
      trialKey: this.ctx.trialKey,
      source: "host read of the guest file over the SSH tunnel (in-guest agent read_file)",
      guestPath: this.paths.persisted,
      persistedSha256: sha256(persisted),
      persistedBytes: persisted.length,
      seededSha256: this.seededSha256,
      resetBootClass: this.bootClass,
      // #575: settled by `close()` above; `missing` (with its code) when it was not taken.
      trialStartCpu: this.cpuReading ?? { status: "missing", reason: "trial-ended-first" },
      capturedAt: new Date((this.opts.now ?? Date.now)()).toISOString(),
    };
    return {
      [`persisted/${GATE_STATE_FILE}`]: persisted,
      [HOST_CAPTURE_FILE]: new TextEncoder().encode(`${JSON.stringify(provenance)}\n`),
    };
  }

  async close(): Promise<void> {
    // #575: the trial is over; a reading not yet taken never will be (the reset happened, so
    // the timer was scheduled or the reading already settled).
    if (this.cpuTimer !== null) {
      clearTimeout(this.cpuTimer);
      this.cpuTimer = null;
    }
    if (this.timing.resetMs !== null)
      this.settleCpu({ status: "missing", reason: "trial-ended-first" }, false);
    const c = this.channel;
    this.channel = null;
    if (c !== null) await c.close().catch(() => {});
  }
}

/**
 * The live driver: `claudeDriver` (subscription only; API-key paths refused) with the VM step
 * around it. Per attempt: reset, deploy, open, seed, the pre-agent HCU check, run the agent,
 * the mid-trial HCU check (#743, `assertHcuHeld`), then capture from the guest. The report
 * carries the reset's boot class.
 */
export function liveVmDriver(
  claude: Omit<ClaudeDriverOptions, "capture">,
  vm: VmStepOptions,
): PilotDriver {
  const steps = new Map<string, VmTrialStep>();
  const inner = claudeDriver({
    ...claude,
    capture: (ctx) => {
      const step = steps.get(ctx.trialKey);
      if (step === undefined) throw new HarnessFault("transport-error", VM_FAULT.read);
      return step.capture();
    },
  });
  return {
    simulated: false,
    transport(ctx: AttemptContext): PilotTransport {
      const step = new VmTrialStep(vm, ctx);
      steps.set(ctx.trialKey, step);
      const t = inner.transport(ctx);
      return {
        async runAgent(plan, gate) {
          try {
            await step.prepare();
            await t.runAgent(plan, gate);
            // #743: HCU lost after the agent started is a harness fault, never its outcome:
            // the actuator's record, then (round 2, B1) one fresh harness screenshot.
            const log = vm.log ?? (() => {});
            await assertHcuHeld(ctx.trialDir, t.report().usage, vm.backend, (line) =>
              log(`${ctx.trialKey}: ${line}`),
            );
          } catch (error) {
            await step.close();
            steps.delete(ctx.trialKey);
            throw error;
          }
        },
        async captureAfterStop() {
          try {
            return await t.captureAfterStop();
          } finally {
            steps.delete(ctx.trialKey);
          }
        },
        report(): AgentReport {
          const r = t.report();
          const boot = step.resetBootClass;
          return boot === null ? r : { ...r, resetBootClass: boot };
        },
        phases(): TransportPhases {
          return { ...(t.phases?.() ?? NO_TRANSPORT_PHASES), ...step.phases };
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The real backend: the trial reset script and the SSH tunnel. Never built by a test.
// ---------------------------------------------------------------------------------------------

/** The M1 sweep's verified deploy, relative to the repository root (`scripts/m1-sweep.sh`). */
export const DEPLOY_SCRIPT = ["agent", "bootstrap", "deploy-to-vm.sh"] as const;
/** The line `deploy-to-vm.sh` prints only after the ping check and the host token write. */
export const DEPLOY_OK_LINE = "DEPLOY OK";
/** The deploy's bound: the M1 sweep's `alarm 400` around the same script. */
export const DEFAULT_DEPLOY_TIMEOUT_MS = 400_000;

/**
 * The ONE host token file path a trial uses: the deploy writes the fresh token there
 * (`MYCO_TOKEN_OUT`) and `open()` reads it from there (`--token-file`). A path only; the token
 * is never read here. The operator's `--token-file`, else their `MYCO_TOKEN_OUT`, else the
 * deploy's default `~/.myco-token`. Pinning `open()` to that file keeps a stale exported
 * `MYCO_AGENT_TOKEN` from winning over the token the deploy just rotated.
 */
export function agentTokenFile(
  tokenFile: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  if (tokenFile !== undefined) return tokenFile;
  const out = env.MYCO_TOKEN_OUT;
  return out !== undefined && out !== "" ? out : join(home, ".myco-token");
}

export interface DeployRunOptions {
  readonly repoRoot: string;
  readonly spawn: SpawnFn;
  /** Where the deploy writes the fresh token (`agentTokenFile`); passed as a path. */
  readonly tokenOut: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Where the deploy's own output goes (default: the host's stderr, as the reset's). */
  readonly echo?: (chunk: Buffer) => void;
}

/**
 * Run `agent/bootstrap/deploy-to-vm.sh` once. Resolves only when it exited 0 AND printed
 * `DEPLOY OK`; a non-zero exit, a missing success line, a spawn error or the bound (killed)
 * rejects. The token never passes through here: the script writes it to `tokenOut` itself.
 */
export function runDeploy(o: DeployRunOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const echo = o.echo ?? ((d: Buffer) => process.stderr.write(d));
    let child: ChildProcess;
    try {
      child = o.spawn("bash", [join(o.repoRoot, ...DEPLOY_SCRIPT)], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...o.env, MYCO_TOKEN_OUT: o.tokenOut },
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let timedOut = false;
    let stdout = "";
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error === null) resolve();
      else reject(error);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      finish(new Error("deploy-to-vm.sh exceeded its bound and was killed"));
    }, o.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS);
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      echo(d);
    });
    child.stderr?.on("data", (d: Buffer) => echo(d));
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (timedOut) return;
      if (code !== 0) finish(new Error(`deploy-to-vm.sh exited ${String(code)}`));
      else if (!stdout.split(/\r?\n/).includes(DEPLOY_OK_LINE))
        finish(new Error(`deploy-to-vm.sh exited 0 without ${DEPLOY_OK_LINE}`));
      else finish(null);
    });
  });
}

/** Calc's UNO socket for the readiness check (hcu+shell uses the same port and argv shape). */
export const R1_CALC_UNO_PORT = "2002";
/** How long the real backend waits for Calc to answer over UNO after launching it. */
export const DEFAULT_CALC_OPEN_TIMEOUT_MS = 60_000;
const SOFFICE = "C:\\Program Files\\LibreOffice\\program\\soffice.exe";

/**
 * The guest argv that opens the seeded document in Calc (#734): hcu+shell's openCalc argv. A
 * `.csv` seed (the R1 gate state file) gets an explicit CSV import filter, so Calc opens it
 * straight away instead of stopping at the Text Import dialog.
 */
export function calcOpenArgv(guestPath: string): readonly string[] {
  const csv = /\.csv$/i.test(guestPath) ? ["--infilter=CSV:44,34,76,1"] : [];
  return [
    SOFFICE,
    `--accept=socket,host=127.0.0.1,port=${R1_CALC_UNO_PORT};urp;`,
    "--norestore",
    "--nologo",
    ...csv,
    guestPath,
  ];
}

/** The guest-agent calls `openInCalc` needs; the real channel passes its AgentClient. */
export interface CalcClient {
  launch(argv: readonly string[]): Promise<number>;
  unoEval(params: { call: string; cell?: string; socket?: string }): Promise<unknown>;
}

/** Thrown by `openInCalcVia` once its signal aborted (the trial deadline passed). */
export class CalcOpenAborted extends Error {
  constructor() {
    super("calc-open-aborted");
    this.name = "CalcOpenAborted";
  }
}

/** `p`, or a `CalcOpenAborted` rejection as soon as `signal` aborts, whichever comes first. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return p;
  if (signal.aborted) {
    p.catch(() => {}); // the in-flight call is abandoned; its later rejection is not unhandled
    return Promise.reject(new CalcOpenAborted());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      p.catch(() => {});
      reject(new CalcOpenAborted());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Launch Calc on the document, then poll UNO until it answers or the bound passes. With
 * `signal` (the trial deadline's, #749 item 3), every step (the launch, each UNO call, each
 * wait) stops as soon as it aborts, rejecting with `CalcOpenAborted`: the open never runs past
 * the trial deadline.
 */
export async function openInCalcVia(
  client: CalcClient,
  guestPath: string,
  o: {
    timeoutMs?: number;
    pollMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const signal = o.signal;
  if (signal?.aborted) throw new CalcOpenAborted(); // nothing is launched past the deadline
  await untilAborted(client.launch(calcOpenArgv(guestPath)), signal);
  const deadline = now() + (o.timeoutMs ?? DEFAULT_CALC_OPEN_TIMEOUT_MS);
  for (;;) {
    try {
      await untilAborted(
        client.unoEval({ call: "get_string", cell: "A1", socket: R1_CALC_UNO_PORT }),
        signal,
      );
      return;
    } catch (error) {
      if (error instanceof CalcOpenAborted) throw error;
      if (now() >= deadline) throw error;
      await untilAborted(sleep(o.pollMs ?? 500), signal);
    }
  }
}

/** The real channel's `openInCalc` over a guest-agent client: the step's signal passed through. */
export function openInCalcOver(client: CalcClient): GuestChannel["openInCalc"] {
  return (guestPath, signal) =>
    openInCalcVia(client, guestPath, signal === undefined ? {} : { signal });
}

export interface RealVmBackendOptions {
  readonly repoRoot: string;
  /** `--token-file PATH` for the in-guest agent's token (a path; read at point of use). */
  readonly tokenFile?: string;
  /** The per-trial deploy's bound. Default `DEFAULT_DEPLOY_TIMEOUT_MS`. */
  readonly deployTimeoutMs?: number;
  /** Inherit FD 9 (the `scripts/vm-session.sh` lock) into the reset, so it accepts the lock. */
  readonly inheritLockFd: boolean;
  readonly spawn?: SpawnFn;
  /** Guest agent ping attempts after a reset, `pingIntervalMs` apart. Default 24 x 5 s. */
  readonly pingAttempts?: number;
  readonly pingIntervalMs?: number;
}

/**
 * The real backend's pre-agent HCU check (#733 B1): the actuator's own SSH channel
 * (`openHcuSession`), command (`ACTUATOR_SERVER_TEMPLATE` carries the same `HCU_GUEST_COMMAND`;
 * pinned equal by test) and `ssh` environment (#750: `openHcuSession` gives `ssh` only the
 * allowlisted names, `hcuSshEnv`, the same names the actuator's `ssh` gets under Claude Code's
 * child allowlist; pinned by `test/pilot/hcu-ssh-env.test.ts`), so the probe sees what the
 * agent will see. Connect, initialise, the bounded screenshot warm-up, all inside one bound.
 * `envSource` is the harness's environment (default: this process's); tests pass a fake one.
 * Exported so a test drives it through a fake `ssh` (`test/pilot/hcu-ssh.test.ts`).
 */
export function realHcuProbe(
  spawn: HcuSpawn,
  home: string,
  log: (line: string) => void,
  timeoutMs: number = HCU_PROBE_TIMEOUT_MS,
  sleep?: (ms: number) => Promise<void>,
  envSource?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  return probeHcuDesktop(
    () => openHcuSession(spawn, HCU_GUEST_COMMAND, home, envSource),
    timeoutMs,
    {
      log,
      ...(sleep === undefined ? {} : { sleep }),
    },
  );
}

/**
 * The real backend's post-agent HCU check (#743 round 2, B1): the same channel, command and
 * `ssh` environment as the probe and the actuator (`openHcuSession`), one screenshot, no
 * warm-up (`confirmHcuDesktop`). Exported so a test drives it through a fake `ssh`.
 */
export function realHcuConfirm(
  spawn: HcuSpawn,
  home: string,
  log: (line: string) => void,
  timeoutMs: number = HCU_PROBE_TIMEOUT_MS,
  envSource?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  return confirmHcuDesktop(
    () => openHcuSession(spawn, HCU_GUEST_COMMAND, home, envSource),
    timeoutMs,
    log,
  );
}

/**
 * The reset's `bash` argv (#770): the script and the plan's snapshot as its one explicit
 * argument, so neither the script's default nor `MYCO_TRIAL_SNAPSHOT` picks the base.
 */
export function resetTrialVmArgs(repoRoot: string, snapshot: string): string[] {
  return [join(repoRoot, "scripts", "reset-trial-vm.sh"), checkTrialSnapshot(snapshot)];
}

/**
 * The real backend's reset: `bash reset-trial-vm.sh <snapshot>` (`resetTrialVmArgs`), the
 * script's stderr echoed and parsed for the boot class. Exported so a test drives it through
 * a fake `spawn`.
 */
export function runReset(o: {
  readonly repoRoot: string;
  readonly snapshot: string;
  readonly spawn: SpawnFn;
  /** Inherit FD 9 (the `scripts/vm-session.sh` lock) into the reset, so it accepts the lock. */
  readonly inheritLockFd: boolean;
  readonly env: NodeJS.ProcessEnv;
}): Promise<{ readonly bootClass: BootClass | null }> {
  return new Promise((resolve, reject) => {
    // stdio[9] = 9 passes the session's lock descriptor through; nothing else is inherited.
    const stdio = o.inheritLockFd
      ? ([
          "ignore",
          "inherit",
          "pipe",
          "ignore",
          "ignore",
          "ignore",
          "ignore",
          "ignore",
          "ignore",
          9,
        ] as const)
      : (["ignore", "inherit", "pipe"] as const);
    let child: ChildProcess;
    try {
      child = o.spawn("bash", resetTrialVmArgs(o.repoRoot, o.snapshot), {
        stdio: [...stdio],
        env: o.env,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
      process.stderr.write(d);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`reset-trial-vm.sh exited ${String(code)}`));
      else resolve({ bootClass: parseBootClass(stderr) });
    });
  });
}

/**
 * #575: the guest's QEMU process, as `scripts/load-gate-sample.sh` identifies it: the
 * executable's basename (`ps -o comm=`) is `QEMULauncher`.
 */
export const QEMU_EXECUTABLE = "QEMULauncher";
/** #575: the `ps` argv for the reading: pid, cumulative CPU time and executable, every process. */
export const QEMU_PS_ARGS = ["-Ao", "pid=,time=,comm="] as const;
/** #575: the `ps` call's bound; past it the reading is `unreadable`. */
export const QEMU_PS_TIMEOUT_MS = 5_000;

/**
 * A `ps -o time=` value as whole seconds, or null when it is not one: `[[DD-]HH:]MM:SS[.cc]`
 * (macOS prints `M:SS.cc` with minutes past 59; Linux `[DD-]HH:MM:SS`). Fractions are dropped.
 */
export function parsePsCpuTime(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)(?:\.\d+)?$/.exec(text.trim());
  if (m === null) return null;
  const [days, hours, minutes, seconds] = [m[1], m[2], m[3], m[4]].map((v) =>
    v === undefined ? 0 : Number(v),
  ) as [number, number, number, number];
  if (seconds >= 60) return null;
  if (m[2] !== undefined && minutes >= 60) return null;
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/**
 * The QEMU guest process's cumulative CPU seconds from `ps -Ao pid=,time=,comm=` output, or
 * null: exactly one process whose executable basename is `QEMULauncher` (none, or more than
 * one, cannot name the trial guest's process), with a readable time.
 */
export function qemuCpuSecondsFromPs(out: string): number | null {
  const times: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*\d+\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (m === null) continue;
    const comm = m[2] as string;
    if (comm.slice(comm.lastIndexOf("/") + 1) === QEMU_EXECUTABLE) times.push(m[1] as string);
  }
  return times.length === 1 ? parsePsCpuTime(times[0] as string) : null;
}

/**
 * #575: run `ps` once (`QEMU_PS_ARGS`) and read the QEMU guest's CPU seconds. Never rejects: a
 * spawn error, a non-zero exit, the bound or unreadable output all resolve null.
 */
export function readQemuCpuSeconds(
  spawn: SpawnFn,
  timeoutMs: number = QEMU_PS_TIMEOUT_MS,
): Promise<number | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: ChildProcess | undefined;
    const timer = setTimeout(() => {
      child?.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    try {
      child = spawn("ps", [...QEMU_PS_ARGS], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      finish(null);
      return;
    }
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? qemuCpuSecondsFromPs(out) : null));
  });
}

export function realVmBackend(opts: RealVmBackendOptions): VmBackend {
  // A test must never reach the VM (brief: fakes only). Refused, not skipped.
  if (process.env.VITEST !== undefined)
    throw new Error("realVmBackend is never built under a test runner: inject a fake VmBackend");
  const spawn = opts.spawn ?? (nodeSpawn as unknown as SpawnFn);
  const tokenOut = agentTokenFile(opts.tokenFile, process.env, homedir());
  return {
    deploy() {
      return runDeploy({
        repoRoot: opts.repoRoot,
        spawn,
        tokenOut,
        env: process.env,
        ...(opts.deployTimeoutMs === undefined ? {} : { timeoutMs: opts.deployTimeoutMs }),
      });
    },
    reset: (snapshot) =>
      runReset({
        repoRoot: opts.repoRoot,
        snapshot,
        spawn,
        inheritLockFd: opts.inheritLockFd,
        env: process.env,
      }),
    probeHcu: (log) => realHcuProbe(spawn, homedir(), log),
    confirmHcu: (log) => realHcuConfirm(spawn, homedir(), log),
    qemuCpuSeconds: () => readQemuCpuSeconds(spawn),
    async open() {
      // The file the deploy just wrote (`agentTokenFile`), read at the point of use.
      const token = resolveRunLiveToken(["--token-file", tokenOut], process.env, homedir());
      const tunnel = new SshTunnel();
      await tunnel.start();
      const client = AgentClient.overTunnel(tunnel, { token, timeoutMs: 60_000 });
      const attempts = opts.pingAttempts ?? 24;
      for (let i = 1; ; i++) {
        try {
          await client.ping();
          break;
        } catch (error) {
          if (i >= attempts) {
            await tunnel.stop();
            throw error;
          }
          await new Promise((r) => setTimeout(r, opts.pingIntervalMs ?? 5000));
        }
      }
      return {
        writeFile: (p, b) => client.writeFile(p, b),
        readFile: (p) => client.readFile(p),
        openInCalc: openInCalcOver(client),
        close: () => tunnel.stop(),
      };
    },
  };
}

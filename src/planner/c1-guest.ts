/**
 * The real C1 guest connection for `myco plan run --live` from the shell (capability track V,
 * #1224, slice 5b-2). `scripts/myco-plan.ts` builds it with Node's own process functions and
 * passes it as the `PlanRunLive.guest` seam; `c1DesktopFactory` (`c1-desktop.ts`) opens it once
 * per step and polices every action. Tests build it with a fake shell and a fake transport:
 * nothing here starts a process or opens a socket by itself.
 *
 * It reuses the C1 sweep's guest set-up (`src/baseline/c1-guest.ts`), step for step:
 *
 * - Once per run, on the first step: the Cua driver check (refused when the driver never
 *   answers; the sweep only records it), the myco-agent in the run's checkout deployed over the
 *   snapshot's (#1354: `deploy-to-vm.sh --agent-only`), myco-agent started in Session 1, the
 *   agent token read from the guest over `vssh`, the ssh tunnel, the agent ping, and the agent's
 *   identity: the manifest hash it reports must equal the hash of `agent/myco_agent/**` in the
 *   run's checkout, or the run halts `guest-setup-agent-identity` (C1 r9 ran the snapshot's
 *   2026-11-22 agent, without #1351's `foreground()`). Both hashes go in the run trace
 *   (`agentIdentity`).
 * - Per step: the previous step's Cua channel closed and its Calc ended (`cleanupTrialGuest`
 *   with no folder to remove, so it only kills `soffice`; a kill it reports in `errors` or a
 *   throw halts `guest-setup-cleanup` before Calc is launched again), the step's working copy staged from
 *   the host run directory to `C:\myco\plan-runs\<runId>\<stateFile>` and read back to check
 *   it landed byte for byte, the plan run's Calc profile written to
 *   `C:\myco\plan-profiles\<runId>\` and read back the same way (format warning off, so the
 *   model's Save writes the working copy; #1224 run c1-live-001-r5), Calc launched on both with
 *   the UNO socket (a `.csv` working copy with the CSV import filter, so Calc opens it without
 *   its Text Import dialog), its window found,
 *   UNO readiness, and the Cua MCP channel over `ssh` (`connectC1`).
 *
 * Every stage that fails throws the harness fault of that stage (`guest-setup-<stage>`,
 * `C1_GUEST_SETUP_STAGES` in `c1-desktop.ts`), never its error text: the run halts
 * `HARNESS_HALT`, never `AGENT_FAILED` (CLAUDE.md section 6).
 *
 * Not here: the VM reset. The plan run acts on the guest as the operator left it; it never
 * resets, snapshots or restarts the VM (#1224 5b-2 ruling: the reset stays in the sweep).
 *
 * The agent token (outer-loop ruling 3, option (b)): read from the guest by the sweep's own
 * read, held in this closure, and handed only to the agent client. No host token file, no
 * token-file flag, and never in env, argv, a log line, the run trace or the repo.
 *
 * The VM folder (`--guest-vm`, `checkGuestVm`) is the folder the sweep uses as
 * `~/VMs/myco-win11`: `scripts/vssh` and `ssh_config` (host `myco-win11`). It is checked
 * before anything else is read, and refused unless it is an absolute path to a real directory
 * outside the evidence root holding both files as regular files.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { agentManifestHash, reportedAgentManifest } from "../baseline/agent-manifest.ts";
import { connectC1 } from "../baseline/c1.ts";
import {
  agentNotUnique,
  agentsNotStopped,
  C1_UNO_SOCKET,
  type C1AgentSource,
  type C1GuestAgent,
  type C1GuestShell,
  c1AgentSource,
  c1GuestVm,
  cuaDriverPipeReachable,
  cuaMcpChannel,
  deployMycoAgent,
  findCalcWindow,
  launchCalc,
  pingAgent,
  readAgentToken,
  readMycoAgents,
  startMycoAgent,
  waitUnoReady,
} from "../baseline/c1-guest.ts";
import { cleanupTrialGuest } from "../integration/guest-health.ts";
import { parseGuestChord } from "../policy/chord.ts";
import type { AgentClient, SshTunnel } from "../win/agent-client.ts";
import {
  C1_GUEST_SHOT_ROOT,
  C1_READ_MAX_BYTES,
  type C1GuestConnection,
  type C1GuestConnector,
  type C1GuestSetupStage,
  type C1StepTarget,
  c1GuestRunDir,
  c1GuestSetupFault,
} from "./c1-desktop.ts";
import { RealAgentRefused } from "./real-agent.ts";

/** The cell the UNO readiness check reads: any cell answers once Calc has the document. */
export const C1_PLAN_UNO_CELL = "A1";

/** The label on the guest set-up's log lines. */
export const C1_PLAN_LOG_LABEL = "[plan]";

/**
 * The guest folder each plan run's Calc user profile lives in: `C:\myco\plan-profiles\<runId>`.
 * Outside `C:\myco\plan-runs\`, so no state file, sealed fixture or Save can name it.
 */
export const C1_PLAN_PROFILE_ROOT = "C:\\myco\\plan-profiles\\";

/**
 * `C:\myco\plan-profiles\<runId>`. The run id must be one the guest keeps as written, as for
 * the run folder (`c1GuestRunDir` refuses any other).
 */
export function c1PlanProfileDir(runId: string): string {
  c1GuestRunDir(runId);
  return `${C1_PLAN_PROFILE_ROOT}${runId}`;
}

/** The profile's settings file, as LibreOffice reads it at start. */
export function c1PlanProfileXcu(runId: string): string {
  return `${c1PlanProfileDir(runId)}\\user\\registrymodifications.xcu`;
}

/**
 * The plan run's Calc settings (#1224, runs c1-live-001-r3 and r5; ruling
 * outer-20261213T1018Z-r5-copy). On the guest image's own profile a Save on the `.csv` working
 * copy stopped at Calc's "Keep Current Format" prompt and wrote nothing: r5's working copy was
 * byte-identical to the seed after three Save chords. So each step's Calc starts on this
 * profile, which turns that warning off (`WarnAlienFormat`), and every way the model can save
 * writes the document in its own format. The profile is new, so the first-start wizard and the
 * tip-of-the-day dialog are turned off too, or they would stand in front of the document. These
 * are the same three settings as the fleet desktop's profile (`src/benchmark/upstream/fleet/
 * registrymodifications.xcu`). The harness still never saves: the model's Save does.
 *
 * #1428: Calc's AutoInput is off (`Calc/Input/AutoInput`). C1's CSV filter reads every
 * column as Text (`C1_CSV_INFILTER`, #1426), and with AutoInput on, Calc completes typed text
 * that is a strict prefix of another entry in its column: a local headless LibreOffice 24.2
 * with this profile, typing through VCL then Ctrl+S, saved `60` in qty as `606`, `2020` in
 * joined as `2020-0` and `Ada` in name as `Ada ` (`scripts/c1-autoinput-repro.ts`). A correct
 * edit was then refuted. With AutoInput off each typed value saves as typed.
 */
export const C1_PLAN_CALC_PROFILE_XCU = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  '<item oor:path="/org.openoffice.Setup/Office"><prop oor:name="FirstStartWizardCompleted" oor:op="fuse"><value>true</value></prop></item>',
  '<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="ShowTipOfTheDay" oor:op="fuse"><value>false</value></prop></item>',
  '<item oor:path="/org.openoffice.Office.Common/Save/Document"><prop oor:name="WarnAlienFormat" oor:op="fuse"><value>false</value></prop></item>',
  '<item oor:path="/org.openoffice.Office.Calc/Input"><prop oor:name="AutoInput" oor:op="fuse"><value>false</value></prop></item>',
  "</oor:items>",
  "",
].join("\n");

/** The agent calls the plan run makes (a subset of `AgentClient`). */
export type C1PlanAgent = C1GuestAgent &
  Pick<AgentClient, "readFile" | "writeFile" | "kill" | "foreground" | "keyTrace" | "screenshotTo">;

const NAMED_VK: Readonly<Record<string, number>> = {
  enter: 0x0d,
  escape: 0x1b,
  backspace: 0x08,
  tab: 0x09,
  space: 0x20,
  delete: 0x2e,
  insert: 0x2d,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
};

/**
 * Punctuation the harness sends (#1418), by the virtual key key probe 4's guest hook saw for it
 * on the guest's layout (`-`: VK_OEM_MINUS). Only keys `cuaKey` maps: other punctuation varies by
 * layout and is never sent.
 */
const CHAR_VK: Readonly<Record<string, number>> = {
  "-": 0xbd,
};

/**
 * The Windows virtual-key code of a key's own key (`ctrl+s` → `S`, 0x53), for the guest's key
 * trace (#1359), or null when it has no single code here (punctuation varies by layout).
 */
export function c1KeyVk(key: string): number | null {
  const chord = parseGuestChord(key);
  if (chord === null) return null;
  const named = NAMED_VK[chord.key];
  if (named !== undefined) return named;
  const f = /^f([0-9]+)$/.exec(chord.key);
  if (f !== null) return Number(f[1]) >= 1 && Number(f[1]) <= 24 ? 0x6f + Number(f[1]) : null;
  const c = chord.key.startsWith("char:") ? chord.key.slice("char:".length) : "";
  if (/^[a-z]$/.test(c)) return c.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(c)) return c.charCodeAt(0);
  if (Object.hasOwn(CHAR_VK, c)) return CHAR_VK[c] as number;
  return null;
}

/** Where a step's `n`-th chord screenshot is saved on the guest (#1359). */
export function c1GuestShotPath(runId: string, stepId: string, n: number): string {
  c1GuestRunDir(runId);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(stepId) || stepId.includes(".."))
    throw new RealAgentRefused("not a safe step id");
  return `${C1_GUEST_SHOT_ROOT}${runId}\\${stepId}-k${n}.png`;
}

/** The tunnel and the agent client over it. `scripts/myco-plan.ts` passes the real ones. */
export interface C1GuestTransport {
  newTunnel(options: { configFile: string }): Pick<SshTunnel, "start" | "stop">;
  overTunnel(tunnel: Pick<SshTunnel, "start" | "stop">, config: { token: string }): C1PlanAgent;
}

export interface C1ShellGuestOptions {
  readonly shell: C1GuestShell;
  readonly transport: C1GuestTransport;
  /** `Date.now`, for the UNO deadline. */
  readonly now?: () => number;
  /**
   * The agent tree the run deploys and checks the guest's agent against (#1354). Default: this
   * checkout's `agent/` (`C1_RUN_AGENT_SOURCE`), the agent in the run's checkout.
   */
  readonly agentSource?: C1AgentSource;
}

/** This checkout's agent tree: the myco-agent in the run's checkout (#1354). */
export const C1_RUN_AGENT_SOURCE: C1AgentSource = c1AgentSource(
  join(import.meta.dirname, "..", "..", "agent"),
);

/**
 * Which myco-agent the run met (#1354, run c1-live-001-r9), for the run trace and the preflight
 * output: `expected` is the manifest hash of `agent/myco_agent/**` in the run's checkout,
 * `reported` the hash the guest's agent answered its ping with (null when it answered none, a
 * value that is not a hash, or was never reached), and `match` whether they are equal. Hashes
 * only: nothing the guest sends is kept unless it is 64 lowercase hex.
 */
export interface C1AgentIdentity {
  readonly expected: string;
  readonly reported: string | null;
  readonly match: boolean;
}

/**
 * Why `--guest-vm` cannot be used, or undefined. Fail closed: a value that looks like JSON (an
 * array-wrapped or quoted path), a relative path, anything but a real directory (a symlink, a
 * file, a missing path), a folder inside the evidence root, or a folder without
 * `scripts/vssh` and `ssh_config` as regular files is refused. The reason quotes no path.
 */
export function guestVmProblem(value: string, evidenceRoot: string): string | undefined {
  if (/^\s*[[{"']/.test(value))
    return "--guest-vm must be one plain absolute path, not an array, object or quoted value";
  if (!isAbsolute(value)) return "--guest-vm must be an absolute path";
  const stat = lstatSync(value, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory())
    return "--guest-vm must be an existing directory, not a symlink or a file";
  let real: string;
  let root: string;
  try {
    real = realpathSync.native(value);
    root = realpathSync.native(evidenceRoot);
  } catch {
    return "--guest-vm could not be resolved";
  }
  const rel = relative(root, real);
  if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)))
    return "--guest-vm must be outside the evidence root";
  const vm = c1GuestVm(real);
  for (const file of [vm.vssh, vm.sshConfig]) {
    const f = lstatSync(file, { throwIfNoEntry: false });
    if (f === undefined || !f.isFile())
      return "--guest-vm must hold scripts/vssh and ssh_config as regular files";
  }
  return undefined;
}

/** The step's working copy on the host, as the run directory holds it: a regular file, capped. */
function hostWorkingCopy(path: string): Buffer {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile())
    throw new RealAgentRefused("the step's working copy is not a regular file on the host");
  if (stat.size > C1_READ_MAX_BYTES)
    throw new RealAgentRefused("the step's working copy is over the size cap");
  const bytes = readFileSync(path);
  if (bytes.byteLength !== stat.size)
    throw new RealAgentRefused("the step's working copy changed while it was read");
  return bytes;
}

/**
 * The once-per-run guest set-up's stages, in order (`myco plan preflight` reports them). Each
 * is a fixed name: a failure is reported by its stage, never by its error text.
 */
export const C1_PREFLIGHT_STAGES = [
  "driver",
  "agent-deploy",
  "agent-stopped",
  "agent-start",
  "token",
  "tunnel",
  "ping",
  "agent-unique",
  "agent-identity",
] as const;
export type C1PreflightStage = (typeof C1_PREFLIGHT_STAGES)[number];

/**
 * What `preflight` found: the stages that passed, the first that failed (or null), and which
 * agent it met (#1354; null only if the run's own agent tree could not be hashed).
 */
export interface C1PreflightReport {
  readonly passed: readonly C1PreflightStage[];
  readonly failed: C1PreflightStage | null;
  readonly agent: C1AgentIdentity | null;
}

/** The run's preflight seam: the once-per-run set-up on `vmDir`, then the tunnel closed. */
export type C1GuestPreflight = (vmDir: string) => Promise<C1PreflightReport>;

/**
 * The once-per-run guest set-up, shared by a run's first `connect` and by `preflight`, so the
 * preflight checks exactly what the run will do: the Cua driver check, the agent in the run's
 * checkout deployed (#1354), myco-agent started in Session 1, the agent token read, the ssh
 * tunnel, the agent ping, and the agent's identity checked. `onTunnel` receives the tunnel
 * before it starts, so the caller can close it whatever happens next; `onStage` is told each
 * stage as it begins; `onIdentity` is told which agent the set-up expects as soon as it knows,
 * and again with what the agent reported.
 *
 * #1354 (run c1-live-001-r9): the agent the guest runs must be the agent in the run's checkout.
 * The run hashes its own `agent/myco_agent/**`, deploys that tree over the snapshot's, and
 * after the ping compares the hash the agent reports with its own. An agent that reports
 * another hash, none, or a value that is not a hash fails the `agent-identity` stage (fail
 * closed: `guest-setup-agent-identity` in a run), and a deploy that fails, or a tree that
 * cannot be hashed, fails `agent-deploy`. Both are harness faults, never an agent outcome.
 *
 * #1365 (run c1-live-001-r11): the agent starts with no window (`C1_AGENT_START_COMMAND`), and
 * exactly one runs. After the deploy's stop the guest must show no myco-agent process and
 * nothing listening on port 8765, or `agent-stopped` fails; after the ping it must show one
 * agent tree, and that agent alone listening on the port, or `agent-unique` fails. A read that
 * fails or answers anything else fails its stage too (fail closed). Harness faults, as above.
 */
async function openGuestAgent(
  shell: C1GuestShell,
  transport: C1GuestTransport,
  source: C1AgentSource,
  dir: string,
  onTunnel: (tunnel: Pick<SshTunnel, "start" | "stop">) => void,
  onStage: (stage: C1PreflightStage) => void,
  onIdentity: (identity: C1AgentIdentity) => void,
): Promise<C1PlanAgent> {
  const label = C1_PLAN_LOG_LABEL;
  const vm = c1GuestVm(dir);
  onStage("driver");
  shell.log(`${label} Checking the Cua driver on the guest...`);
  if (!(await cuaDriverPipeReachable(shell, vm)))
    throw new RealAgentRefused("the Cua driver on the guest did not answer");
  onStage("agent-deploy");
  const expected = agentManifestHash(join(source.dir, "myco_agent"));
  onIdentity({ expected, reported: null, match: false });
  shell.log(`${label} Deploying myco-agent in the run's checkout (${expected})...`);
  deployMycoAgent(shell, vm, source);
  // #1365 (run c1-live-001-r11): the deploy's stop must leave no myco-agent and a free port,
  // or the agent started next is not the only one (r11 found two agent trees on port 8765).
  onStage("agent-stopped");
  const left = agentsNotStopped(readMycoAgents(shell, vm));
  if (left !== null) throw new RealAgentRefused(left);
  onStage("agent-start");
  shell.log(`${label} Starting myco-agent in Session 1...`);
  startMycoAgent(shell, vm);
  onStage("token");
  // Held here and handed to the client only (ruling 3(b)).
  const token = await readAgentToken(shell, vm);
  onStage("tunnel");
  shell.log(`${label} Opening SSH tunnel for myco-agent...`);
  const tunnel = transport.newTunnel({ configFile: vm.sshConfig });
  onTunnel(tunnel);
  await tunnel.start();
  onStage("ping");
  const client = transport.overTunnel(tunnel, { token });
  const pong = await pingAgent(client, shell, label);
  // #1365: exactly one agent answers on the port: one agent tree, and it alone listens.
  onStage("agent-unique");
  const extra = agentNotUnique(readMycoAgents(shell, vm));
  if (extra !== null) throw new RealAgentRefused(extra);
  onStage("agent-identity");
  const reported = reportedAgentManifest(pong);
  const match = reported === expected;
  onIdentity({ expected, reported, match });
  shell.log(
    `${label} myco-agent in the run's checkout ${expected}; the guest's agent reports ${reported ?? "no hash"}`,
  );
  if (!match)
    throw new RealAgentRefused("the guest's myco-agent is not the agent in the run's checkout");
  return client;
}

/**
 * The real guest connector, its `close`, and the operator's `preflight`. One VM folder per run:
 * a step whose target names another folder is refused. A failed run set-up is not retried;
 * every later step fails the same way (the plan run has already ended on the first).
 *
 * `preflight(vmDir)` runs the same once-per-run set-up and stops after the agent's identity
 * check: it deploys the agent package as the run does (#1354), but stages no working copy,
 * launches no Calc and opens no Cua channel. It closes the tunnel it opened, ready or not, and
 * never throws for a guest that is not ready: the first stage that failed is reported by name,
 * with the agent hashes it met. It shares no state with `connect`.
 */
export function c1ShellGuest(options: C1ShellGuestOptions): {
  readonly connect: C1GuestConnector;
  readonly preflight: C1GuestPreflight;
  /**
   * Which myco-agent this run met (#1354), for the run trace: null until the run's set-up has
   * hashed the agent tree in its checkout. `scripts/myco-plan.ts` passes it as the `agentIdentity`
   * seam. Preflight's identity is in its own report, never here.
   */
  readonly agentIdentity: () => C1AgentIdentity | null;
  close(): Promise<void>;
} {
  const { shell, transport } = options;
  const source = options.agentSource ?? C1_RUN_AGENT_SOURCE;
  const now = options.now ?? Date.now;
  const label = C1_PLAN_LOG_LABEL;
  let vmDir: string | undefined;
  let agent: Promise<C1PlanAgent> | undefined;
  let identity: C1AgentIdentity | null = null;
  let tunnel: Pick<SshTunnel, "start" | "stop"> | undefined;
  let channel: { closeTransport(): Promise<void> } | undefined;

  /** The once-per-run set-up; a failure is the harness fault of the stage it failed at. */
  function openAgent(dir: string): Promise<C1PlanAgent> {
    let current: C1PreflightStage = "driver";
    return openGuestAgent(
      shell,
      transport,
      source,
      dir,
      (opened) => {
        tunnel = opened;
      },
      (stage) => {
        current = stage;
      },
      (met) => {
        identity = Object.freeze({ ...met });
      },
    ).catch(() => {
      throw c1GuestSetupFault(current);
    });
  }

  async function preflight(dir: string): Promise<C1PreflightReport> {
    const passed: C1PreflightStage[] = [];
    let current: C1PreflightStage | undefined;
    let opened: Pick<SshTunnel, "start" | "stop"> | undefined;
    let met: C1AgentIdentity | null = null;
    try {
      await openGuestAgent(
        shell,
        transport,
        source,
        dir,
        (t) => {
          opened = t;
        },
        (stage) => {
          if (current !== undefined) passed.push(current);
          current = stage;
        },
        (found) => {
          met = Object.freeze({ ...found });
        },
      );
      if (current !== undefined) passed.push(current);
      return { passed, failed: null, agent: met };
    } catch {
      return { passed, failed: current ?? "driver", agent: met };
    } finally {
      if (opened !== undefined) await opened.stop().catch(() => {});
    }
  }

  async function closeChannel(): Promise<void> {
    const open = channel;
    channel = undefined;
    if (open) await open.closeTransport();
  }

  /**
   * One stage of `connect`: any throw becomes the harness fault for `stage`
   * (`c1GuestSetupFault`), its error text dropped. A set-up fault is never an agent outcome.
   */
  async function at<T>(stage: C1GuestSetupStage, run: () => T | Promise<T>): Promise<T> {
    try {
      return await run();
    } catch {
      throw c1GuestSetupFault(stage);
    }
  }

  async function connect(target: C1StepTarget): Promise<C1GuestConnection> {
    await at("vm", () => {
      if (vmDir === undefined) vmDir = target.guestVm;
      else if (vmDir !== target.guestVm)
        throw new RealAgentRefused("a plan run reaches one guest VM folder only");
    });
    const dir = vmDir as string;
    agent ??= openAgent(dir);
    const client = await agent;
    const vm = c1GuestVm(dir);
    await at("cleanup", () => closeChannel());

    const bytes = await at("working-copy", () => hostWorkingCopy(target.hostStateFile));
    shell.log(`${label} Step ${target.stepId}: ending any Calc left open...`);
    // `cleanupTrialGuest` reports a kill that failed in `errors` rather than throwing; a Calc
    // that may still hold the previous document must halt the run before the working copy is
    // staged and before the next launch. Any reported error halts, even beside killed pids.
    await at("cleanup", async () => {
      const ended = await cleanupTrialGuest({
        client: client as AgentClient,
        runRoot: target.guestDir,
      });
      if (ended.errors.length > 0)
        throw new RealAgentRefused("the Calc left open could not be ended");
    });
    shell.log(`${label} Step ${target.stepId}: staging the working copy...`);
    await at("stage", async () => {
      await client.writeFile(target.guestStateFile, bytes);
      const back = await client.readFile(target.guestStateFile);
      if (!Buffer.from(back).equals(bytes))
        throw new RealAgentRefused("the working copy did not land on the guest byte for byte");
    });
    // The step's Calc profile, written fresh before every launch so each step's Calc starts
    // with the same settings: the format warning off, so a Save writes the working copy
    // (#1224, run c1-live-001-r5).
    const profile = Buffer.from(C1_PLAN_CALC_PROFILE_XCU, "utf8");
    await at("stage", async () => {
      const xcu = c1PlanProfileXcu(target.runId);
      await client.writeFile(xcu, profile);
      const back = await client.readFile(xcu);
      if (!Buffer.from(back).equals(profile))
        throw new RealAgentRefused("the Calc profile did not land on the guest byte for byte");
    });

    shell.log(`${label} Step ${target.stepId}: launching Calc on the working copy...`);
    // A `.csv` working copy opens with the CSV import filter (`launchCalc`), so Calc does not
    // stop at its Text Import dialog and UNO answers (#1224, run c1-live-001-r2); and on the
    // plan run's own profile, so a Save does not stop at Keep Current Format (run r5).
    await at("launch", () =>
      launchCalc(client, target.guestStateFile, undefined, {
        userInstallation: c1PlanProfileDir(target.runId),
      }),
    );
    const window = await at("window", () => findCalcWindow(shell, vm, label));
    await at("uno", () => waitUnoReady(client, C1_PLAN_UNO_CELL, shell, label, now));

    const mcp = cuaMcpChannel(shell, vm);
    channel = mcp;
    const opened = await at("mcp", () => mcp.connect());
    // #1350 (run c1-live-001-r8): a foreground escalation raises Calc's window by its handle
    // through myco-agent and verifies the foreground before the key (`connectC1`). myco-agent
    // runs in the interactive session that holds the foreground (its own console did in r8), so
    // Windows lets it raise Calc.
    // #1359 (run c1-live-001-r10): around each foreground key, myco-agent traces the key events
    // the guest processes and reads the active cell over UNO, and saves a guest screenshot
    // after it (the host's screenshot cannot see the guest display). Observations only.
    let shots = 0;
    // Calc's modified flag over UNO, as the agent answers it (`{call, value}`; the host shape
    // `{is_modified}` too): a boolean, or no reading.
    const isModified = async (): Promise<unknown> => {
      const raw: unknown = await client.unoEval({ call: "is_modified", socket: C1_UNO_SOCKET });
      if (raw === null || typeof raw !== "object") return undefined;
      const answer = raw as { readonly is_modified?: unknown; readonly value?: unknown };
      return typeof answer.is_modified === "boolean" ? answer.is_modified : answer.value;
    };
    const keyTrace = {
      start: async (key: string) => {
        const vk = c1KeyVk(key);
        if (vk === null) throw new Error("no virtual-key code for the key");
        return client.keyTrace({ phase: "start", vk });
      },
      stop: () => client.keyTrace({ phase: "stop" }),
      cell: () => client.unoEval({ call: "active_cell", socket: C1_UNO_SOCKET }),
      shot: async () => {
        shots += 1;
        const path = c1GuestShotPath(target.runId, target.stepId, shots);
        const answer: unknown = await client.screenshotTo(path);
        const saved = answer !== null && typeof answer === "object" ? answer : {};
        return { path: (saved as { path?: unknown }).path === path ? path : null };
      },
      // #1344 rule 3: Calc's flag before and after the key, beside the hook (which key probe 3
      // found blind to keys that landed).
      modified: isModified,
    };
    const c1 = await at("channel", () =>
      connectC1(opened, window, {
        foreground: (raise) => client.foreground(raise ?? {}),
        keyTrace,
      }),
    );
    return {
      channel: c1,
      files: { readFile: (path) => client.readFile(path) },
      // The guest log's read of Calc's modified flag (#1339): `uno_eval is_modified` on the
      // socket Calc was launched with. The deployed agent answers `{call, value}`; the host
      // shape names it `is_modified` (as `unoResultModified` reads both). The desktop logs a
      // failure or any non-boolean as null.
      documentModified: isModified,
      // The save check's wait between reads (#1344): the shell's own sleep.
      settle: async (ms) => {
        await shell.sleep(ms);
      },
    };
  }

  return {
    connect,
    preflight,
    agentIdentity: () => identity,
    async close() {
      await closeChannel();
      const open = tunnel;
      tunnel = undefined;
      if (open) await open.stop();
    },
  };
}

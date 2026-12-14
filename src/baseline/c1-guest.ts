/**
 * C1 guest set-up, lifted out of `scripts/c1-sweep.ts` `prepare()` (#1224, Track V slice 5b-2),
 * so the C1 baseline sweep and `myco plan run --live` open the guest the same way.
 *
 * Each function is one step of the sweep's `prepare()`, with the same commands, arguments,
 * options, retry counts, waits and log lines it had inline. Every process and every wait goes
 * through the injected `C1GuestShell`, so tests drive the steps against a fake that never
 * spawns `ssh` or `vssh` (test/setup/no-ssh.ts refuses both in every test file). The sweep
 * passes Node's own `execFileSync`, `spawn` and `sleep` (`scripts/c1-sweep-prepare.ts`), and
 * `test/baseline/c1-sweep-prepare.test.ts` pins its whole step sequence.
 *
 * Not here: the VM reset and the power and load readings (sweep only, they stay in
 * `scripts/c1-sweep-prepare.ts`), the fixture conversion, the judge and the reap.
 *
 * The agent token (outer-loop ruling 3, option (b)): `readAgentToken` reads it from the guest
 * over `vssh` and returns it in memory. It is never written to a host file, an environment
 * variable, an argv or a log line. `deployMycoAgent` (#1354) never touches it: the agent-only
 * deploy leaves the guest's token file as it is, and is handed no token.
 */
import type { ChildProcess, ExecFileSyncOptions } from "node:child_process";
import { join } from "node:path";
import type { Mcp } from "./c1.ts";
import { mcpStdio } from "./mcp-stdio.ts";

/**
 * Per-command budget for a guest round trip. SET FROM MEASUREMENT (TIF-186). Moved here from
 * `scripts/c1-sweep.ts` unchanged.
 *
 * These calls had NO timeout: execFileSync waits forever, so a wedged guest
 * hangs the sweep instead of failing it, and the arm reports nothing at all.
 * On 2026-11-22 a guest round trip measured 6-11s under sweep load, which is
 * why an unbounded call is a real hazard rather than a theoretical one. This
 * is a liveness budget, not a performance target: a slow guest costs seconds,
 * a dead one fails.
 *
 * WHY 150s AND NOT 45s. The old 45s cap was BELOW the measured cost of the
 * thing it bounds, so it had to fire. arm-003d r5 lost trials 2 and 3 to
 * "Connection timed out during banner exchange" and burned $0.61 of cap each.
 * Three back-to-back reset->SSH-ready timings on this host measured:
 *
 *     237s, 206s, 203s
 *
 * DECREASING, so that is the host's steady state rather than escalating
 * thermal/disk/memory pressure. r3's reset was 152s for the same snapshot and
 * script, so the reset itself accounts for ~150-200s of each figure above.
 *
 * 150s is therefore deliberately generous rather than tight. The readiness gate
 * (wait-guest-ready.sh) only declares the guest up AFTER a real ssh round trip
 * succeeds, so by the time the sweep issues its first guest command the
 * transport is already warm and commands take the 6-11s measured under sweep
 * load - NOT the ~85s difference between these timings and r3's reset. The
 * budget is set to absorb a cold or slow guest without failing the arm, and it
 * stays far below the 600s SSH_WAIT_TIMEOUT reset-trial-vm.sh already uses for
 * this same guest.
 *
 * TIF-187: an earlier version of this comment claimed the ~85s was live SSH
 * latency the budget had to cover. It is not reachable in the sweep, so the
 * reasoning overstated the risk. The VALUE is unchanged and still right.
 */
export const C1_GUEST_TIMEOUT_MS = 150_000;

/** The UNO accept socket Calc is launched with. */
export const C1_UNO_SOCKET = "2002";

/** The ssh host alias of the C1 guest in the VM folder's `ssh_config`. */
export const C1_VM_HOST = "myco-win11";

/** The sweep's VM folder under the operator's home directory. */
export const C1_SWEEP_VM_SUBDIR = "VMs/myco-win11";

/** Every process start and wait the guest set-up makes. Tests pass a fake. */
export interface C1GuestShell {
  execFileSync(file: string, args: string[], options?: ExecFileSyncOptions): string | Buffer;
  spawn(command: string, args: string[]): ChildProcess;
  sleep(ms: number): Promise<unknown>;
  log(...args: unknown[]): void;
}

/** The two operator files in the VM folder the guest is reached through. */
export interface C1GuestVm {
  /** `<vm>/scripts/vssh`: one guest PowerShell command per call. */
  readonly vssh: string;
  /** `<vm>/ssh_config`: names the `myco-win11` host. */
  readonly sshConfig: string;
}

export function c1GuestVm(vmDir: string): C1GuestVm {
  return { vssh: join(vmDir, "scripts/vssh"), sshConfig: join(vmDir, "ssh_config") };
}

/** The sweep's VM folder, `~/VMs/myco-win11`. */
export function c1SweepVmDir(homedir: string): string {
  return join(homedir, C1_SWEEP_VM_SUBDIR);
}

/** The agent calls the set-up makes (a subset of `AgentClient`). */
export interface C1GuestAgent {
  /** `agent_manifest`: the hash of the agent's own sources (#1354, `agent-manifest.ts`). */
  ping(): Promise<{ backend?: unknown; agent_manifest?: unknown }>;
  launch(argv: string[]): Promise<unknown>;
  /** `cell` is required by the reads that name one (`get_string`), not by `is_modified`. */
  unoEval(params: { call: string; cell?: string; socket: string }): Promise<unknown>;
}

/** Step 3: whether the Cua driver daemon answers, six tries two seconds apart. */
export async function cuaDriverPipeReachable(shell: C1GuestShell, vm: C1GuestVm): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    await shell.sleep(2000);
    try {
      const statusCheck = shell.execFileSync(vm.vssh, ["C:\\myco\\bin\\cua-driver.exe status"], {
        encoding: "utf8",
        timeout: C1_GUEST_TIMEOUT_MS,
      });
      if (String(statusCheck).includes("Cua Driver daemon is running")) return true;
    } catch {}
  }
  return false;
}

/**
 * The per-run deploy's budget (#1354). It copies the deploy helper `guest-deploy.ps1` and the
 * agent package (no wheels, no pip, no task registration), but `deploy-to-vm.sh` may redo the copy up to three times with 10 s and
 * 20 s of backoff (TIF-220), and it first runs the guest egress check (TIF-275).
 */
export const C1_AGENT_DEPLOY_TIMEOUT_MS = 300_000;

/** Where the run's own agent tree is, and the script that copies it to the guest. */
export interface C1AgentSource {
  /** `<repo>/agent`: holds `myco_agent/` and `bootstrap/`. */
  readonly dir: string;
  /** `<repo>/agent/bootstrap/deploy-to-vm.sh`. */
  readonly deployScript: string;
}

/**
 * The agent tree of the run's checkout (#1354): its working tree as it is on disk, uncommitted
 * edits included, not the commit. The deploy copies this tree and the manifest hash covers it.
 */
export function c1AgentSource(repoAgentDir: string): C1AgentSource {
  return {
    dir: repoAgentDir,
    deployScript: join(repoAgentDir, "bootstrap", "deploy-to-vm.sh"),
  };
}

/**
 * Step 4, first (#1354): copy the agent package in the run's checkout into the guest, replacing
 * the snapshot's, before the agent is started. `deploy-to-vm.sh --agent-only` reuses the full
 * deploy's egress check, copy and manifest verification (TIF-220, TIF-275). On the guest it
 * writes two things: the deploy helper `C:\Users\myco\guest-deploy.ps1` (copied first, as a
 * full deploy does) and the package `C:\Program Files\Myco\agent\myco_agent`. Before the
 * package copy it stops any running myco-agent and removes the old package. It never touches
 * the token, the wheels or the scheduled task. It is handed no token and no environment of its
 * own: the VM folder's `ssh_config` goes in as an argument. Its stdout is dropped; its stderr
 * reaches the operator.
 * Throws if the deploy fails.
 */
export function deployMycoAgent(shell: C1GuestShell, vm: C1GuestVm, source: C1AgentSource): void {
  shell.execFileSync("bash", [source.deployScript, "--agent-only", source.dir, vm.sshConfig], {
    stdio: ["ignore", "ignore", "inherit"],
    timeout: C1_AGENT_DEPLOY_TIMEOUT_MS,
  });
}

/** Step 4: start myco-agent in the guest's interactive Session 1. */
export function startMycoAgent(shell: C1GuestShell, vm: C1GuestVm): void {
  shell.execFileSync(
    vm.vssh,
    [
      "& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\myco\\bin\\run-interactive.ps1' -Exe 'C:\\Program Files\\LibreOffice\\program\\python.exe' -ArgList '-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows' -Name 'myco-agent' -WorkDir 'C:\\Program Files\\Myco\\agent'",
    ],
    { stdio: "ignore", timeout: C1_GUEST_TIMEOUT_MS },
  );
}

/**
 * Step 4, continued: the agent token, read from the guest (ruling 3(b)), ten tries a second
 * apart, kept as soon as it is longer than 20 characters. Returned in memory only. Throws when
 * no read returned anything.
 */
export async function readAgentToken(shell: C1GuestShell, vm: C1GuestVm): Promise<string> {
  let token = "";
  for (let i = 0; i < 10; i++) {
    await shell.sleep(1000);
    try {
      token = String(
        shell.execFileSync(vm.vssh, ["Get-Content C:\\ProgramData\\Myco\\agent.token"], {
          encoding: "utf8",
          timeout: C1_GUEST_TIMEOUT_MS,
        }),
      ).trim();
      if (token.length > 20) break;
    } catch {}
  }
  if (!token) throw new Error("myco-agent token could not be read");
  return token;
}

/** Step 5, continued: ping myco-agent, fifteen tries a second apart. Returns its answer. */
export async function pingAgent(
  client: Pick<C1GuestAgent, "ping">,
  shell: C1GuestShell,
  label: string,
): Promise<Awaited<ReturnType<C1GuestAgent["ping"]>>> {
  for (let i = 0; i < 15; i++) {
    try {
      const pong = await client.ping();
      shell.log(`${label} myco-agent ping verified:`, pong.backend);
      return pong;
    } catch {
      await shell.sleep(1000);
    }
  }
  throw new Error("myco-agent did not answer ping");
}

/**
 * The CSV import filter a `.csv` document is opened with: comma-separated, `"` quoted, UTF-8
 * (76), from row 1. The R1 capture path's filter (`calcOpenArgv`, `src/pilot/vm-capture.ts`).
 * Without it Calc stops at its "Text Import" dialog, so UNO never answers (#1224, run
 * c1-live-001-r2).
 */
export const C1_CSV_INFILTER = "--infilter=CSV:44,34,76,1";

/** Where Calc keeps its user profile for one launch. Only the plan run names one. */
export interface CalcLaunchOptions {
  /**
   * A guest folder (`C:\...`) Calc uses as its user profile, passed as
   * `-env:UserInstallation=file:///C:/...`. Absent: the guest image's own profile, as the C1
   * sweep (the API arm) has always launched it.
   */
  readonly userInstallation?: string;
}

/**
 * The argv `launchCalc` starts: a `.csv` document (any case) gets `C1_CSV_INFILTER`; a named
 * user profile goes in as `-env:UserInstallation`, before the filter.
 */
export function calcLaunchArgv(
  document: string,
  unoSocket: string = C1_UNO_SOCKET,
  options: CalcLaunchOptions = {},
): string[] {
  const csv = /\.csv$/i.test(document) ? [C1_CSV_INFILTER] : [];
  const profile =
    options.userInstallation === undefined
      ? []
      : [`-env:UserInstallation=file:///${options.userInstallation.split("\\").join("/")}`];
  return [
    "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
    `--accept=socket,host=127.0.0.1,port=${unoSocket};urp;`,
    "--norestore",
    "--nologo",
    ...profile,
    ...csv,
    document,
  ];
}

/**
 * Step 7: launch Calc on a guest document with the UNO accept socket. A `.csv` document opens
 * with the CSV import filter (`calcLaunchArgv`); the sweep's `.xlsx` argv is unchanged, and so
 * is any argv that names no user profile.
 */
export async function launchCalc(
  client: Pick<C1GuestAgent, "launch">,
  document: string,
  unoSocket: string = C1_UNO_SOCKET,
  options: CalcLaunchOptions = {},
): Promise<void> {
  await client.launch(calcLaunchArgv(document, unoSocket, options));
}

interface CuaWindow {
  app_name?: string;
  title?: string;
  pid: number;
  window_id: number;
}

function listWindows(shell: C1GuestShell, vm: C1GuestVm): { windows?: CuaWindow[] } {
  const resJson = shell.execFileSync(
    vm.vssh,
    ["C:\\myco\\bin\\cua-driver.exe call list_windows '{}'"],
    { input: "", encoding: "utf8", timeout: C1_GUEST_TIMEOUT_MS },
  );
  return JSON.parse(String(resJson));
}

const looksLikeCalc = (w: CuaWindow) =>
  w.app_name?.toLowerCase().includes("soffice") ||
  w.app_name?.toLowerCase().includes("calc") ||
  w.title?.toLowerCase().includes("calc");

/** Step 8: find the Calc window through Cua, thirty tries a second apart. */
export async function findCalcWindow(
  shell: C1GuestShell,
  vm: C1GuestVm,
  label: string,
): Promise<{ pid: number; window_id: number }> {
  for (let attempt = 0; attempt < 30; attempt++) {
    await shell.sleep(1000);
    try {
      const parsed = listWindows(shell, vm);
      const win = parsed.windows?.find(looksLikeCalc);
      if (win) {
        shell.log(`${label} Found Calc window: pid=${win.pid}, window_id=${win.window_id}`);
        return { pid: win.pid, window_id: win.window_id };
      }
    } catch {}
  }
  throw new Error("Calc window not found after launch");
}

/** Step 9: wait until the UNO socket reads `cell`, for at most 60 seconds, every 500 ms. */
export async function waitUnoReady(
  client: Pick<C1GuestAgent, "unoEval">,
  cell: string,
  shell: C1GuestShell,
  label: string,
  now: () => number = Date.now,
  unoSocket: string = C1_UNO_SOCKET,
): Promise<void> {
  const unoDeadline = now() + 60_000;
  while (now() < unoDeadline) {
    try {
      await client.unoEval({ call: "get_string", cell, socket: unoSocket });
      shell.log(`${label} UNO socket ready (initial ${cell} readable)`);
      return;
    } catch {
      await shell.sleep(500);
    }
  }
  throw new Error("UNO socket timed out before becoming ready");
}

/** The guest's MCP command: the Cua driver over its named pipe. */
export const C1_CUA_MCP_COMMAND =
  "C:\\myco\\bin\\cua-driver.exe mcp --socket \\\\.\\pipe\\cua-driver";

/** The argv of the `ssh` child that carries the Cua MCP channel. */
export function cuaMcpArgs(vm: C1GuestVm): string[] {
  return ["-F", vm.sshConfig, "-o", "LogLevel=ERROR", C1_VM_HOST, C1_CUA_MCP_COMMAND];
}

/** Step 10: the Cua MCP channel over `ssh`, opened on `connect` and killed on `closeTransport`. */
export function cuaMcpChannel(
  shell: C1GuestShell,
  vm: C1GuestVm,
): { connect(): Promise<Mcp>; closeTransport(): Promise<void> } {
  let mcpProc: ChildProcess | undefined;
  return {
    async connect() {
      mcpProc = shell.spawn("ssh", cuaMcpArgs(vm));
      const { stdin, stdout } = mcpProc;
      if (!stdin || !stdout) throw new Error("the Cua MCP channel has no stdio");
      return mcpStdio(stdin, stdout);
    },
    async closeTransport() {
      if (mcpProc) {
        mcpProc.kill();
        mcpProc = undefined;
      }
    },
  };
}

/** The sweep judge's view of the Calc document: open, a dialog, closed, or unavailable. */
export function calcDocumentState(
  shell: C1GuestShell,
  vm: C1GuestVm,
  window: { pid: number } | undefined,
): () => Promise<"open" | "dialog" | "closed" | "unavailable"> {
  return async () => {
    try {
      const parsed = listWindows(shell, vm);
      const win = parsed.windows?.find((w) => looksLikeCalc(w) || w.pid === window?.pid);
      if (!win) return "closed";
      const dialog = parsed.windows?.find(
        (w) =>
          (w.pid === window?.pid || w.app_name === win.app_name) &&
          (w.title?.toLowerCase().includes("save") ||
            w.title?.toLowerCase().includes("confirm") ||
            w.title?.toLowerCase().includes("error")),
      );
      if (dialog) return "dialog";
      return "open";
    } catch {
      return "unavailable";
    }
  };
}

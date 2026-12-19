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

/** LibreOffice's bundled Python, the only one that imports pyuno (`guest-deploy.ps1`). */
export const C1_AGENT_PYTHON = "C:\\Program Files\\LibreOffice\\program\\python.exe";

/** myco-agent's own arguments, as every start on the guest passes them. */
export const C1_AGENT_ARGS =
  "-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows";

/** Where the agent package lives on the guest, and the agent's working directory. */
export const C1_AGENT_WORKDIR = "C:\\Program Files\\Myco\\agent";

/** The guest port myco-agent listens on (loopback only). */
export const C1_AGENT_PORT = 8765;

/** Windows PowerShell on the guest, by its full path. */
export const C1_GUEST_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * #1365 (run c1-live-001-r11): what the scheduled task runs to start myco-agent with no
 * visible window. LibreOffice's `python.exe` is a console program (the bundle has no
 * `pythonw.exe` that the repo documents; its `python.exe` is a stub that re-runs the bundled
 * `python-core` interpreter as a child, docs/coordination/m1-state.md), so started directly by
 * the task it opened a console window in Session 1, and in r11 that console held the
 * foreground when the Save chord was due (`atChord: {kind: other, windowClass: console}`).
 *
 * Now the task runs Windows PowerShell with its own window hidden, and it starts the agent
 * with `Start-Process -WindowStyle Hidden`: the agent's console is created hidden, so it cannot
 * take the foreground. The PowerShell then waits on the started process alone
 * (`-PassThru` and `Wait-Process -Id`), so the task stays Running while that process lives
 * (a task whose process ends has its process tree torn down, `guest-deploy.ps1`) and ends when
 * the deploy's stop kills it.
 *
 * Never `Start-Process -Wait` (#1367 round 1, B2): in Windows PowerShell 5.1 it waits on a job
 * object holding every descendant of the agent, Calc included (Calc is launched through the
 * agent's `launch` op), so with Calc left open after a run the task would stay Running after
 * the deploy's stop, `run-interactive.ps1`'s `-MultipleInstances IgnoreNew` start would be
 * ignored, and every later run would halt at the ping.
 */
export const C1_AGENT_HIDDEN_START = `$p = Start-Process -FilePath '${C1_AGENT_PYTHON}' -ArgumentList '${C1_AGENT_ARGS}' -WorkingDirectory '${C1_AGENT_WORKDIR}' -WindowStyle Hidden -PassThru; Wait-Process -Id $p.Id`;

/** A script as PowerShell's `-EncodedCommand` takes it: base64 of its UTF-16LE text. */
export function powershellEncoded(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * The guest command that starts myco-agent in Session 1 (#1365): the guest's own
 * `run-interactive.ps1` (it registers a task with an interactive principal, so the agent runs
 * on the user's desktop), handed hidden PowerShell as the program and the hidden start as an
 * encoded command, so no quoting survives three shells. Still `& powershell` first, as before.
 */
export const C1_AGENT_START_COMMAND = `& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\myco\\bin\\run-interactive.ps1' -Exe '${C1_GUEST_POWERSHELL}' -ArgList '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${powershellEncoded(C1_AGENT_HIDDEN_START)}' -Name 'myco-agent' -WorkDir '${C1_AGENT_WORKDIR}'`;

/** Step 4: start myco-agent in the guest's interactive Session 1, with no window (#1365). */
export function startMycoAgent(shell: C1GuestShell, vm: C1GuestVm): void {
  shell.execFileSync(vm.vssh, [C1_AGENT_START_COMMAND], {
    stdio: "ignore",
    timeout: C1_GUEST_TIMEOUT_MS,
  });
}

/**
 * #1392 (C1 r12): how a myco-agent is recognised by its command line, as .NET regex text for
 * PowerShell's `-match`: `-m myco_agent`, each of the two arguments bare or wrapped in double
 * quotes, then whitespace or the end. LibreOffice's `python.exe` stub carries them bare
 * (`… python.exe" -m myco_agent --host …`); the `python-core` interpreter it starts gets every
 * argument quoted (`… python-core-3.13.18" "-m" "myco_agent" "--host" …`). r12 matched only
 * the bare form, so the child, the port's only listener, was not counted as the agent.
 * A double quote is written `\x22`: the guest read may hold none. The one definition: the
 * deploy's stop (`guest-deploy.ps1 -Stage prepare-agent`) holds the same text, which
 * `test/baseline/c1-agent-match.test.ts` pins.
 */
export const C1_AGENT_COMMAND_LINE_MATCH =
  "\\s(\\x22-m\\x22|-m)\\s+(\\x22myco_agent\\x22|myco_agent)(\\s|$)";

/**
 * #1365: the guest read of every running myco-agent and of what listens on its port. An agent
 * is a `python.exe` or `pythonw.exe` process whose command line matches
 * `C1_AGENT_COMMAND_LINE_MATCH` (#1392; the same match the deploy's stop uses,
 * `guest-deploy.ps1 -Stage prepare-agent`). One agent is one process tree:
 * LibreOffice's stub and the `python-core` child it starts. So `roots` are the agent processes
 * whose parent is not an agent process. `listeners` are the processes listening on port 8765.
 * No double quote anywhere: the guest's sshd hands the command to PowerShell as one argument.
 * Answers one line, `pids=<ids> roots=<ids> listeners=<ids>`, each a comma-separated list of
 * process ids (empty when there are none). Plain text, not `ConvertTo-Json`, whose arrays
 * Windows PowerShell 5.1 can wrap as `{value, Count}`.
 */
export const C1_AGENT_PROCESS_QUERY = [
  `$a = @(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'python.exe' -or $_.Name -eq 'pythonw.exe') -and $_.CommandLine -match '${C1_AGENT_COMMAND_LINE_MATCH}' })`,
  "$p = @($a | ForEach-Object { [int]$_.ProcessId })",
  "$r = @($a | Where-Object { $p -notcontains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })",
  `$l = @(Get-NetTCPConnection -LocalPort ${C1_AGENT_PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique)`,
  "Write-Output ('pids=' + ($p -join ',') + ' roots=' + ($r -join ',') + ' listeners=' + ($l -join ','))",
].join("; ");

/** What `C1_AGENT_PROCESS_QUERY` found on the guest. */
export interface C1AgentProcesses {
  /** Every myco-agent process (stubs and their interpreters). */
  readonly pids: readonly number[];
  /** One per agent process tree: the number of agents running. */
  readonly roots: readonly number[];
  /** The processes listening on port 8765. */
  readonly listeners: readonly number[];
}

const PROCESS_READ =
  /^pids=((?:[1-9][0-9]{0,9})(?:,[1-9][0-9]{0,9})*)? roots=((?:[1-9][0-9]{0,9})(?:,[1-9][0-9]{0,9})*)? listeners=((?:[1-9][0-9]{0,9})(?:,[1-9][0-9]{0,9})*)?$/;

function pidList(text: string | undefined): number[] {
  if (text === undefined) return [];
  return [...new Set(text.split(",").map(Number))];
}

/**
 * Parse the guest's answer to `C1_AGENT_PROCESS_QUERY`. Fail closed: anything but exactly one
 * line of that shape throws (a guest that answers nothing, or something else, cannot show
 * there is one agent). Never echoes what it was given.
 */
export function parseAgentProcesses(answer: string): C1AgentProcesses {
  const match = PROCESS_READ.exec(answer.replace(/\r?\n$/, ""));
  if (match === null) throw new Error("the agent process read has not the expected shape");
  const found = { pids: pidList(match[1]), roots: pidList(match[2]), listeners: pidList(match[3]) };
  // Every root is an agent process (the query picks roots from the agent pids); an answer
  // where one is not is inconsistent, so it cannot show how many agents run (#1367 round 1).
  if (!found.roots.every((root) => found.pids.includes(root)))
    throw new Error("the agent process read is not consistent");
  return found;
}

/** Read the guest's myco-agent processes and port listeners (#1365). Throws on any failure. */
export function readMycoAgents(shell: C1GuestShell, vm: C1GuestVm): C1AgentProcesses {
  const answer = shell.execFileSync(vm.vssh, [C1_AGENT_PROCESS_QUERY], {
    encoding: "utf8",
    timeout: C1_GUEST_TIMEOUT_MS,
  });
  return parseAgentProcesses(String(answer));
}

/**
 * #1365: after the deploy's stop, before the agent is started. Null when no myco-agent process
 * is left and nothing listens on port 8765; otherwise why not. In r11 the guest held two agent
 * trees on the port after the deploy, so the agent the run started was not the only one.
 */
export function agentsNotStopped(found: C1AgentProcesses): string | null {
  if (found.pids.length > 0) return "a myco-agent survived the deploy's stop";
  if (found.listeners.length > 0) return "something still listens on the agent port";
  return null;
}

/**
 * #1365: after the agent answers its ping. Null when exactly one agent tree runs and exactly
 * one process listens on port 8765, and that process is one of the agent's; otherwise why not.
 */
export function agentNotUnique(found: C1AgentProcesses): string | null {
  if (found.roots.length !== 1) return "not exactly one myco-agent runs";
  if (found.listeners.length !== 1) return "not exactly one process listens on the agent port";
  if (!found.pids.includes(found.listeners[0] as number))
    return "the agent port is held by a process that is not the myco-agent";
  return null;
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
 * The CSV filter a `.csv` document is opened with. Without one Calc stops at its "Text
 * Import" dialog, so UNO never answers (#1224, run c1-live-001-r2). A Save ("Keep Current
 * Format") reuses these options for the export, so they decide the saved text too (#1425).
 * The tokens, in LibreOffice's CSV filter order:
 *
 *  1-4. `44,34,76,1`: comma-separated, `"` quoted, UTF-8, from row 1 (the R1 capture path's
 *       four tokens, `calcOpenArgv`, `src/pilot/vm-capture.ts`).
 *  5.   `1/2/2/2/3/2/4/2/5/2`: columns 1 to 5 (every fixture column) imported as Text, so each
 *       cell keeps the seed's text and Calc does not reformat a value typed into it. Without
 *       it Calc read the salary column as currency numbers and saved `$47632.76` as
 *       `"$47,632.76"` (#1425, run r15). Text columns are open to Calc's AutoInput, though:
 *       with it on, typed text that is a strict prefix of another entry in its column is
 *       completed (`60` in qty saved `606`, `2020` in joined saved `2020-0`). A typed value
 *       stays the text typed only because the plan run's Calc profile turns AutoInput off
 *       (`C1_PLAN_CALC_PROFILE_XCU`, src/planner/c1-guest.ts, #1428). A Calc launched without
 *       that profile would still auto-complete.
 *  6.   `1033`: English (USA), so nothing depends on the guest's locale.
 *  7.   `false`: export does not quote every text cell. Unset, Calc quoted them all (r15).
 *  8.   `false`: no special-number detection (Text columns detect nothing anyway).
 *  9.   `true`: export cell content as shown (Text cells: the text as stored).
 *
 * With it, a local headless LibreOffice 24.2 round trip (this argv's filter, edits typed
 * through `.uno:EnterString`, then `store()`) saves the seed with only the edited cells
 * changed, byte for byte apart from the platform's line ends (test/gate/c1-calc-resave.test.ts).
 */
export const C1_CSV_INFILTER =
  "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true";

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

/**
 * #1365 (C1 r11): the tests' own copy of the guest command that starts myco-agent with no
 * window, and of the guest read of its processes, written out here rather than imported from
 * `src/baseline/c1-guest.ts`, so a test that compares against them pins the exact text.
 */

/**
 * What the hidden PowerShell runs: the agent, started hidden, and that process alone waited on
 * (#1367 round 1, B2: never `Start-Process -Wait`, which waits on every descendant, Calc too).
 */
export const PINNED_HIDDEN_START =
  "$p = Start-Process -FilePath 'C:\\Program Files\\LibreOffice\\program\\python.exe' -ArgumentList '-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows' -WorkingDirectory 'C:\\Program Files\\Myco\\agent' -WindowStyle Hidden -PassThru; Wait-Process -Id $p.Id";

/** The hidden start round 1 sent (b6e94a5e): `Start-Process -Wait`, a job-object wait (B2). */
export const ROUND1_JOB_WAIT_START =
  "Start-Process -FilePath 'C:\\Program Files\\LibreOffice\\program\\python.exe' -ArgumentList '-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows' -WorkingDirectory 'C:\\Program Files\\Myco\\agent' -WindowStyle Hidden -Wait";

/** The guest command that starts myco-agent (#1365): hidden PowerShell, the start encoded. */
export const PINNED_AGENT_START = `& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\myco\\bin\\run-interactive.ps1' -Exe 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -ArgList '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(PINNED_HIDDEN_START, "utf16le").toString("base64")}' -Name 'myco-agent' -WorkDir 'C:\\Program Files\\Myco\\agent'`;

/** The start command main sent: LibreOffice's console `python.exe` as the task's program. */
export const MAIN_CONSOLE_START =
  "& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\myco\\bin\\run-interactive.ps1' -Exe 'C:\\Program Files\\LibreOffice\\program\\python.exe' -ArgList '-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows' -Name 'myco-agent' -WorkDir 'C:\\Program Files\\Myco\\agent'";

/**
 * #1392 (C1 r12): the command-line match for a myco-agent, as .NET regex text. `-m myco_agent`
 * with or without double quotes around each of the two arguments (LibreOffice's `python.exe`
 * stub leaves them bare; the `python-core` interpreter it starts gets every argument quoted).
 * A double quote is written `\x22`: the query may hold no double quote.
 */
export const PINNED_AGENT_MATCH =
  "\\s(\\x22-m\\x22|-m)\\s+(\\x22myco_agent\\x22|myco_agent)(\\s|$)";

/** The match main used (984c02b5): the bare form only. */
export const MAIN_AGENT_MATCH = "-m\\s+myco_agent(\\s|$)";

/** The guest read of every myco-agent process and what listens on port 8765. */
export const PINNED_AGENT_PROCESS_QUERY =
  `$a = @(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'python.exe' -or $_.Name -eq 'pythonw.exe') -and $_.CommandLine -match '${PINNED_AGENT_MATCH}' }); ` +
  "$p = @($a | ForEach-Object { [int]$_.ProcessId }); " +
  "$r = @($a | Where-Object { $p -notcontains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId }); " +
  "$l = @(Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique); " +
  "Write-Output ('pids=' + ($p -join ',') + ' roots=' + ($r -join ',') + ' listeners=' + ($l -join ','))";

/** The read main sent (984c02b5), which answered r12 with `pids=3976 roots=3976 listeners=4152`. */
export const MAIN_AGENT_PROCESS_QUERY =
  "$a = @(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'python.exe' -or $_.Name -eq 'pythonw.exe') -and $_.CommandLine -match '-m\\s+myco_agent(\\s|$)' }); " +
  "$p = @($a | ForEach-Object { [int]$_.ProcessId }); " +
  "$r = @($a | Where-Object { $p -notcontains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId }); " +
  "$l = @(Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique); " +
  "Write-Output ('pids=' + ($p -join ',') + ' roots=' + ($r -join ',') + ' listeners=' + ($l -join ','))";

/**
 * A fake guest's agents, as the process read answers them: each agent is LibreOffice's stub
 * and its `python-core` child, the child listening on the port (r11's pid 5892 → 7628).
 */
export function agentProcessAnswer(agents: number, extraListeners: readonly number[] = []): string {
  const pids: number[] = [];
  const roots: number[] = [];
  const listeners: number[] = [];
  for (let i = 0; i < agents; i++) {
    const stub = 5892 + i * 100;
    pids.push(stub, stub + 1);
    roots.push(stub);
    listeners.push(stub + 1);
  }
  const all = [...listeners, ...extraListeners];
  return `pids=${pids.join(",")} roots=${roots.join(",")} listeners=${all.join(",")}\r\n`;
}

/** One row of a fake guest's `Win32_Process` table (#1392). */
export interface GuestProcess {
  readonly pid: number;
  readonly ppid: number;
  /** `Win32_Process.Name`: the image's file name. */
  readonly name: string;
  readonly commandLine: string;
}

/**
 * #1392 (C1 r12, 2026-12-16): LibreOffice's `python.exe` stub as the hidden start runs it, its
 * arguments bare. Issue #1392 quotes it up to `--port 8765 …`; the rest is the agent's own
 * arguments (`C1_AGENT_ARGS`).
 */
export const R12_STUB_COMMAND_LINE =
  '"C:\\Program Files\\LibreOffice\\program\\python.exe" -m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows';

/**
 * #1392 (C1 r12): the `python-core` interpreter the stub starts, every argument quoted (and the
 * stub's doubled backslash before `python-core`), as issue #1392 quotes it up to `"8765" …`.
 */
export const R12_CHILD_COMMAND_LINE =
  '"C:\\Program Files\\LibreOffice\\program\\\\python-core-3.13.18" "-m" "myco_agent" "--host" "127.0.0.1" "--port" "8765" "--token-file" "C:\\ProgramData\\Myco\\agent.token" "--backend" "windows"';

/** r12's agent tree: the task's hidden PowerShell 3248, the stub 3976, its child 4152. */
export const R12_PROCESSES: readonly GuestProcess[] = [
  {
    pid: 1200,
    ppid: 700,
    name: "svchost.exe",
    commandLine: "C:\\Windows\\system32\\svchost.exe -k netsvcs -p -s Schedule",
  },
  {
    pid: 3248,
    ppid: 1200,
    name: "powershell.exe",
    commandLine:
      '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand JABwACAAPQAgAFMAdABhAHIAdAAtAFAAcgBvAGMAZQBzAHMA',
  },
  { pid: 3976, ppid: 3248, name: "python.exe", commandLine: R12_STUB_COMMAND_LINE },
  { pid: 4152, ppid: 3976, name: "python.exe", commandLine: R12_CHILD_COMMAND_LINE },
];

/** r12: the only listener on 127.0.0.1:8765 is the child. */
export const R12_LISTENERS: readonly number[] = [4152];

/** What main's read answered on r12's guest, exactly (one line, CRLF). */
export const R12_MAIN_ANSWER = "pids=3976 roots=3976 listeners=4152\r\n";

const QUERY_HEAD =
  /^\$a = @\(Get-CimInstance Win32_Process \| Where-Object \{ \(((?:\$_\.Name -eq '[^']+')(?: -or \$_\.Name -eq '[^']+')*)\) -and \$_\.CommandLine -match '([^']+)' \}\); /;
const QUERY_TAIL = MAIN_AGENT_PROCESS_QUERY.slice(MAIN_AGENT_PROCESS_QUERY.indexOf("$p = "));

/**
 * The regex text a PowerShell `-match '<text>'` holds, as JavaScript runs it: `-match` is
 * case-insensitive, and the texts here use only syntax both engines read alike.
 */
export function powershellMatch(text: string): RegExp {
  return new RegExp(text, "i");
}

/**
 * #1392: a fake guest's answer to the agent process read, worked out from the query's own
 * name filter and command-line match over `processes`, as Windows PowerShell 5.1 would, so a
 * test runs whatever match the code under test sends. Throws on a query of any other shape.
 */
export function answerAgentProcessQuery(
  query: string,
  processes: readonly GuestProcess[],
  listeners: readonly number[],
): string {
  const head = QUERY_HEAD.exec(query);
  if (head === null || query.slice(head[0].length) !== QUERY_TAIL)
    throw new Error("not the agent process read");
  const names = [...(head[1] as string).matchAll(/'([^']+)'/g)].map((m) =>
    (m[1] as string).toLowerCase(),
  );
  const match = powershellMatch(head[2] as string);
  const agents = processes.filter(
    (p) => names.includes(p.name.toLowerCase()) && match.test(p.commandLine),
  );
  const pids = agents.map((p) => p.pid);
  const roots = agents.filter((p) => !pids.includes(p.ppid)).map((p) => p.pid);
  const ports = [...new Set(listeners)].sort((a, b) => a - b);
  return `pids=${pids.join(",")} roots=${roots.join(",")} listeners=${ports.join(",")}\r\n`;
}

/** #1392: whether a guest command is the agent process read, of whatever match. */
export function isAgentProcessRead(command: string): boolean {
  return command.startsWith("$a = @(Get-CimInstance Win32_Process ");
}

/**
 * #1392: a fake guest shaped like r12's, answering the agent process read sent to it: r12's
 * agent tree (stub, quoted child, the child listening) once started, nothing before.
 */
export function r12GuestAnswer(query: string, started: boolean): string {
  return started
    ? answerAgentProcessQuery(query, R12_PROCESSES, R12_LISTENERS)
    : answerAgentProcessQuery(query, R12_PROCESSES.slice(0, 1), []);
}

/**
 * #1392: the processes `guest-deploy.ps1 -Stage prepare-agent` stops, worked out from the
 * script's own `Win32_Process` filter and command-line match. Throws if the stop is not of
 * that shape.
 */
export function deployStopSelects(script: string, processes: readonly GuestProcess[]): number[] {
  const stop =
    /\$running = @\(Get-CimInstance Win32_Process -Filter "Name = '([^']+)'" \|\s+Where-Object \{ \$_\.CommandLine -match '([^']+)' \}\)/.exec(
      script,
    );
  if (stop === null) throw new Error("not the deploy's stop");
  const name = (stop[1] as string).toLowerCase();
  const match = powershellMatch(stop[2] as string);
  return processes
    .filter((p) => p.name.toLowerCase() === name && match.test(p.commandLine))
    .map((p) => p.pid);
}

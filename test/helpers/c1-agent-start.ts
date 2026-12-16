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

/** The guest read of every myco-agent process and what listens on port 8765. */
export const PINNED_AGENT_PROCESS_QUERY =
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

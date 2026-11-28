# guest-identity.ps1: the read-only instance identity read for MYCO_TRIAL_BASE_RESUME_FROM=5b
# (#749 items 1 and 2). It is NEVER copied into the guest: build-trial-base.sh prepends
# `$ExpectPid = <pid from 14b>` and sends the text as `powershell -EncodedCommand`, so nothing is
# written to the guest before the instance is proven. It only reads: one process and Windows'
# last boot time. It compares nothing with host time; the host compares what it prints, for
# EQUALITY, with the markers 5b's verify stage recorded in 14b (guest-hcu.ps1 verify prints the
# same values with the same expressions):
#   alive      ExpectPid is computer-use.exe in a session other than 0
#   pid_start  that process's own start time, as a Windows FILETIME (100 ns ticks, UTC)
#   boot_utc   Windows' last boot, Unix seconds
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id $ExpectPid -ErrorAction SilentlyContinue
$alive = [int]($null -ne $p -and $p.ProcessName -eq 'computer-use' -and $p.SessionId -ne 0)
$session = if ($p) { $p.SessionId } else { 'none' }
$start = if ($alive -eq 1) { $p.StartTime.ToFileTimeUtc() } else { 'none' }
$boot = [DateTimeOffset]::new((Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToUnixTimeSeconds()
"identity: pid=$ExpectPid alive=$alive session=$session pid_start=$start boot_utc=$boot"
exit 0

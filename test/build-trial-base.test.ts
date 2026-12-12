/**
 * TIF-98 follow-up: scripts/build-trial-base.sh builds trial-base-v2 from
 * clean-base. These tests pin the properties the brief makes non-negotiable:
 *   - it runs only under scripts/vm-session.sh (the VM held for the whole build);
 *   - it never overwrites an existing trial base and never touches clean-base
 *     beyond restoring it (no snapshot of it, no delete of anything);
 *   - egress is opened only for the maintenance window, re-denied before the
 *     snapshot, proven denied by the probe, and re-denied on any failure;
 *   - nothing but the maintenance script is copied into the guest;
 *   - a failed Defender check or a reachable probe target stops the build
 *     before the snapshot.
 *
 * Everything is stubbed: vm.sh, vssh, scp, the egress/reset/gate scripts. The
 * session wrapper is the real scripts/vm-session.sh on a private lock path.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const BUILD = join(ROOT, "scripts", "build-trial-base.sh");
const SESSION = join(ROOT, "scripts", "vm-session.sh");
const IDENTITY_PS = join(ROOT, "scripts", "trial-base", "guest-identity.ps1");
const HCU_PS = join(ROOT, "scripts", "trial-base", "guest-hcu.ps1");
/** The 5b record's instance markers in the resume fixtures (#749 item 1): guest-side values. */
const PID_START = "134088312345678901";
const BOOT_UTC = "1764257893";

interface Sandbox {
  readonly dir: string;
  readonly log: string;
  fixturePins: { cu: string; provider: string };
}
const sandboxes = new AsyncLocalStorage<Sandbox>();
const sb = (): Sandbox => {
  const s = sandboxes.getStore();
  if (!s) throw new Error("test sandbox not initialized");
  return s;
};
function withSandbox<T>(fn: () => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "myco-base-v2-"));
  const state: Sandbox = {
    dir,
    log: join(dir, "calls.log"),
    fixturePins: { cu: "", provider: "" },
  };
  return Promise.resolve(sandboxes.run(state, fn)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}
function sha256Sums(d: string, files: readonly string[]): string {
  return files
    .map(
      (f) =>
        `${createHash("sha256")
          .update(readFileSync(join(d, f)))
          .digest("hex")}  ${f}\n`,
    )
    .join("");
}

function stub(path: string, body: string): void {
  writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

interface Opts {
  existing?: string[];
  checkFails?: boolean;
  probeReachable?: boolean;
  /** TIF-734: stubbed guest answers for the optional HCU stage. */
  hcu?: {
    installFails?: boolean;
    verifyFails?: boolean;
    noGui?: boolean;
    noAx?: boolean;
    noImage?: boolean;
    /** The image block's data: "" (empty) or base64 of bytes that are not an image. */
    imageData?: string;
    /** Per MCP session, in order: o = screenshot ok, f = screenshot runtime error. */
    shots?: string;
    /**
     * The read-only identity read's answer (resume, #749): defaults match the evidence that
     * `resumeEnv` writes (pid 5364, session 1, PID_START, BOOT_UTC).
     */
    identityAlive?: boolean;
    identityPid?: number;
    identitySession?: string;
    pidStart?: string;
    bootUtc?: string;
    /** Replace the identity read's whole output (e.g. no line, two lines). */
    identityRaw?: string;
    identityFails?: boolean;
  };
  /** A `sleep` on PATH that only records its argument (#760 N3: the spacing, behaviourally). */
  fakeSleep?: boolean;
  /** vm.sh status answer (default stopped). */
  vmStatus?: string;
  egressOpen?: boolean;
  egressVerifyFails?: boolean;
  /** `utm network config:` line(s) the status stub prints (default the allowlist; null: none). */
  egressConfig?: string | string[] | null;
  /** The live line the status stub prints while the VM is stopped (default guest-egress.sh's). */
  egressLiveStopped?: string;
  /** vm.sh stops reporting stopped as `egress status` runs (the VM started again under the build). */
  vmStartsAtStatus?: boolean;
  /** The exact bytes `guest-egress.sh status` prints, in place of the lines built above (#791). */
  egressStatusRaw?: string;
  /** vm.sh status's answer once `egress status` has run (the snapshot-time read, #791 S4/N1). */
  vmStatusAfterEgressStatus?: string;
  /** The fake ssh appends `ssh session <n> begin|end` to boot-classes.log around each session. */
  sshMarks?: boolean;
  /** Real seconds the fake ssh takes per session (#791 S6/S7). */
  sshDelayS?: string;
}

/** guest-egress.sh's EXPECTED_UTM, the port-forward allowlist (#772 F3). */
const ALLOWLIST_UTM = "nics=1;mode=emulated;isolate=true;pfs=1;pf=TCP|127.0.0.1|2222||22";
/** What `guest-egress.sh status` prints for the live check when no guest is running. */
const STOPPED_LIVE = "running guest network: FAIL: expected exactly one running guest, found 0";

function install(opts: Opts = {}): Record<string, string> {
  const { dir, log } = sb();
  const vm = join(dir, "vm");
  const bin = join(dir, "bin");
  mkdirSync(vm);
  mkdirSync(bin);
  const snaps = join(dir, "snapshots");
  writeFileSync(snaps, ["clean-base", "clean-base-live", ...(opts.existing ?? [])].join(", "));
  stub(
    join(vm, "vm.sh"),
    `echo "vm.sh $*" >> "${log}"
case "$1" in
  status) ${
    opts.vmStatusAfterEgressStatus !== undefined
      ? `if [ -f "${join(dir, "egress-status-ran")}" ]; then printf '%s\\n' '${opts.vmStatusAfterEgressStatus}'; exit 0; fi`
      : ":"
  }
    if [ -f "${join(dir, "guest-shut-down")}" ]; then echo stopped; else echo ${opts.vmStatus ?? "stopped"}; fi ;;
  snapshots) cat "${snaps}" ;;
  snapshot) printf ', %s' "$2" >> "${snaps}" ;;
esac
exit 0`,
  );
  stub(
    join(vm, "vssh"),
    `echo "vssh $*" >> "${log}"
case "$*" in
  *"-Stage state"*) echo '{"state":"recorded"}' ;;
  *"-Stage check"*) ${opts.checkFails ? 'echo "check: FAIL"; exit 1' : 'echo "check: ok"'} ;;
  *"myco-hcu.ps1 -Stage install"*) ${opts.hcu?.installFails ? 'echo "install: FAIL computer-use.exe sha256"; exit 1' : 'echo "install: MycoHCU task registered"'} ;;
  *"shutdown.exe"*) touch "${join(dir, "guest-shut-down")}"; echo ok ;;
  *"-EncodedCommand"*) ${
    opts.hcu?.identityFails
      ? 'echo "powershell: cannot run"; exit 1'
      : opts.hcu?.identityRaw !== undefined
        ? `printf '%s' '${opts.hcu.identityRaw}'`
        : `echo "identity: pid=${opts.hcu?.identityPid ?? 5364} alive=${opts.hcu?.identityAlive === false ? 0 : 1} session=${opts.hcu?.identitySession ?? "1"} pid_start=${opts.hcu?.pidStart ?? PID_START} boot_utc=${opts.hcu?.bootUtc ?? BOOT_UTC}"`
  } ;;
  *"myco-hcu.ps1 -Stage verify"*) ${opts.hcu?.verifyFails ? 'echo "verify: FAIL no computer-use.exe in an interactive session"; exit 1' : 'echo "verify: computer-use.exe pid 7 session 1"; echo "socket=C:\\Users\\myco\\AppData\\Local\\Temp\\hcu--1\\desktop-default.sock"'} ;;
  *) echo ok ;;
esac
exit 0`,
  );
  stub(join(bin, "scp"), `echo "scp $*" >> "${log}"\nexit 0`);
  if (opts.fakeSleep) {
    stub(join(bin, "sleep"), `echo "sleep $*" >> "${log}"\nexit 0`);
  } else {
    // clean_shutdown() polls our stubbed vm.sh status twice with `sleep 3` between reads (6 s of
    // idle wall clock per full build). Skip only that 3 s poll wait so every other sleep (such as
    // real HCU retry spacing) still runs the real `sleep` binary unchanged. The `"sleep 3"` line
    // itself is pinned by the N3 test below.
    stub(
      join(bin, "sleep"),
      `if [ "$1" = 3 ]; then exit 0; else PATH=/usr/bin:/bin exec sleep "$@"; fi`,
    );
  }
  // #746 B1: GNU coreutils semantics for \`stat -f\` (prints the filesystem block, exits 1), so the
  // macOS run exercises what broke on Linux. The script must not depend on stat at all.
  stub(
    join(bin, "stat"),
    `if [ "$1" = -f ]; then printf '  File: "%s"\\n    ID: 0 Namelen: 255 Type: apfs\\nBlock size: 4096\\n' "\${3:-x}"; exit 1; fi
exec /usr/bin/stat "$@"`,
  );
  // TIF-734: the MCP probe over ssh (computer-use.exe mcp --attach); answers by request id.
  const tools = opts.hcu?.noGui
    ? '[{"name":"AX"}]'
    : opts.hcu?.noAx
      ? '[{"name":"GUI"}]'
      : '[{"name":"AX"},{"name":"GUI"}]';
  const data = opts.hcu?.imageData ?? "iVBORw0KGgo="; // base64 of the 8 PNG magic bytes
  const okShot = opts.hcu?.noImage
    ? '{"isError":false,"content":[{"type":"text","text":"{}"}]}'
    : `{"isError":false,"content":[{"type":"text","text":"{}"},{"type":"image","mimeType":"image/png","data":"${data}"}]}`;
  const badShot =
    '{"isError":true,"content":[{"type":"text","text":"{\\"ok\\":false,\\"code\\":\\"runtime_error\\"}"}]}';
  const shots = opts.hcu?.shots ?? "ooo";
  const counter = join(dir, "ssh-sessions");
  stub(
    join(bin, "ssh"),
    `echo "ssh $*" >> "${log}"
cat > /dev/null
n=$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 )); echo $n > "${counter}"
${opts.sshMarks ? `echo "ssh session $n begin" >> "${join(dir, "evidence", "boot-classes.log")}"` : ":"}
${opts.sshDelayS ? `/bin/sleep ${opts.sshDelayS}` : ":"}
${opts.sshMarks ? `echo "ssh session $n end" >> "${join(dir, "evidence", "boot-classes.log")}"` : ":"}
s="${shots}"; c="\${s:$((n-1)):1}"
echo '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"computer-use","version":"1.0.1"}}}'
echo '{"jsonrpc":"2.0","id":2,"result":{"tools":${tools}}}'
if [ "$c" = f ]; then echo '{"jsonrpc":"2.0","id":3,"result":${badShot}}'; else echo '{"jsonrpc":"2.0","id":3,"result":${okShot}}'; fi
exit 0`,
  );
  const egress = join(dir, "egress.sh");
  stub(
    egress,
    `echo "egress $1" >> "${log}"
case "$1" in
  probe) ${
    opts.probeReachable
      ? `echo '{"dns_pypi_org":"timeout","tcp_1_1_1_1_443":"ok"}'`
      : `echo '{"dns_pypi_org":"timeout","tcp_1_1_1_1_443":"SocketException"}'`
  } ;;
  status) touch "${join(dir, "egress-status-ran")}"
    ${opts.egressStatusRaw !== undefined ? `cat "${join(dir, "egress-status.raw")}"; exit 0` : ":"}
    echo "utm isolate-from-host: ${opts.egressOpen ? "false" : "true"}"
    ${
      opts.egressConfig === null
        ? ":"
        : [opts.egressConfig ?? ALLOWLIST_UTM]
            .flat()
            .map((c) => `echo "utm network config: ${c}"`)
            .join("; ")
    }
    if [ -f "${join(dir, "guest-shut-down")}" ] || [ "${opts.vmStatus ?? "stopped"}" = stopped ]; then
      echo "${opts.egressLiveStopped ?? STOPPED_LIVE}"
    else
      echo "running guest network: ok: user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22"
    fi
    ${opts.vmStartsAtStatus ? `rm -f "${join(dir, "guest-shut-down")}"` : ":"} ;;
  verify) ${opts.egressVerifyFails ? "exit 1" : "true"} ;;
esac
exit 0`,
  );
  if (opts.egressStatusRaw !== undefined)
    writeFileSync(join(dir, "egress-status.raw"), opts.egressStatusRaw);
  const reset = join(dir, "reset.sh");
  // The real reset prints its boot class (TIF-98 cold-boot check); a cold boot here.
  stub(
    reset,
    `echo "reset $* egress=\${MYCO_GUEST_EGRESS:-closed}" >> "${log}"\necho "reset-trial-vm: boot class=cold first_ssh_s=140 guest_cpu_first_ssh_s=280 attempts=1" >&2\nexit 0`,
  );
  const gate = join(dir, "gate.sh");
  // The real gate prints its first-ssh line with the guest CPU; a cold boot here.
  stub(
    gate,
    `echo "gate $*" >> "${log}"\necho "wait-guest-ready: first ssh answer after 140s (guest CPU 280s)" >&2\nexit 0`,
  );
  return {
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: dir,
    MYCO_VM_LOCK_PATH: join(dir, "vm.lock"),
    MYCO_VM_SCRIPTS: vm,
    MYCO_EGRESS_SCRIPT: egress,
    MYCO_RESET_SCRIPT: reset,
    MYCO_GATE_SCRIPT: gate,
    VM_SSH_CONFIG: join(dir, "ssh_config"),
  };
}

function run(env: Record<string, string>, underSession = true) {
  const { dir, log } = sb();
  const out = join(dir, "evidence");
  const args = underSession ? [SESSION, "--", "bash", BUILD, out] : [BUILD, out];
  return new Promise<{ status: number | null; stderr: string; calls: string[] }>((resolve) => {
    const child = spawn("bash", args, { env });
    let stderr = "";
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString();
    });
    child.stdout.on("data", () => {});
    child.on("close", (status) => {
      const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      resolve({ status, stderr, calls });
    });
  });
}

/** Index of the first call containing `needle`, or -1. */
const at = (calls: string[], needle: string) => calls.findIndex((c) => c.includes(needle));

const SLOW = 60_000;
/** Run an async test in its own isolated temp directory, concurrently with sibling tests. */
const itSandbox = (name: string, fn: () => Promise<void>) =>
  it.concurrent(name, { timeout: SLOW }, () => withSandbox(fn));

describe("build-trial-base.sh", () => {
  itSandbox("refuses to run outside scripts/vm-session.sh", async () => {
    const r = await run(install(), false);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("run me under scripts/vm-session.sh");
    expect(r.calls).toEqual([]);
  });

  itSandbox(
    "builds in order: open window, maintain, disable, check, deny, prove, snapshot",
    async () => {
      const r = await run(install());
      expect(r.stderr).not.toContain("build-trial-base: ");
      expect(r.status).toBe(0);
      const c = r.calls;
      const order = [
        "egress allow",
        "reset clean-base egress=open",
        "scp ",
        "-Stage state",
        "-Stage signatures",
        "-Stage ngen",
        "-Stage idle",
        "-Stage scan",
        "-Stage disable",
        "-Stage check",
        "Remove-Item",
        "egress deny",
        "vm.sh start",
        "gate ",
        "egress verify",
        "egress probe",
        "egress status",
        "vm.sh snapshot trial-base-v2",
      ];
      const idx = order.map((n) => at(c, n));
      for (const [i, n] of order.entries()) expect(idx[i], n).toBeGreaterThanOrEqual(0);
      for (let i = 1; i < idx.length; i++)
        expect(idx[i], order[i]).toBeGreaterThan(idx[i - 1] ?? -1);
      // The only file copied into the guest is the maintenance script.
      const copies = c.filter((x) => x.startsWith("scp "));
      expect(copies).toHaveLength(1);
      expect(copies[0]).toContain("guest-maintenance.ps1");
      // clean-base: restored once, never snapshotted or deleted; no restore after the work.
      expect(c.filter((x) => x.startsWith("reset "))).toHaveLength(1);
      expect(c.some((x) => x.includes("delete-snapshot"))).toBe(false);
      expect(c.some((x) => x.includes("vm.sh snapshot clean-base"))).toBe(false);
      expect(c.some((x) => x.includes("vm.sh restore"))).toBe(false);
      // Egress denied before the snapshot and not re-opened after.
      expect(c.filter((x) => x === "egress allow")).toHaveLength(1);
    },
  );

  itSandbox("refuses to overwrite an existing trial base, before opening egress", async () => {
    const r = await run(install({ existing: ["trial-base-v2"] }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("already exists");
    expect(r.calls.some((x) => x.startsWith("egress"))).toBe(false);
    expect(r.calls.some((x) => x.includes("vm.sh snapshot "))).toBe(false);
  });

  itSandbox(
    "stops before the snapshot when Defender is off or has exclusions, and re-denies egress",
    async () => {
      const r = await run(install({ checkFails: true }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("Defender check failed");
      expect(r.calls.some((x) => x.includes("vm.sh snapshot "))).toBe(false);
      expect(r.calls.at(-1)).toBe("egress deny");
    },
  );

  itSandbox("stops before the snapshot when any probe target is reachable after deny", async () => {
    const r = await run(install({ probeReachable: true }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("reachable with egress denied");
    expect(r.calls.some((x) => x.includes("vm.sh snapshot "))).toBe(false);
  });
});

/**
 * The guest half cannot run here (no PowerShell on the host or in CI), so this
 * pins the `signatures` stage's retry contract in its source (run 1 on
 * 2026-11-26 failed on HRESULT 0x80070652, another install in progress):
 * retry only on that HRESULT, rethrow anything else, stop early when the
 * signature version moves, and fail closed (exit 1) at a deadline of 20-30 min.
 */
describe("guest-maintenance.ps1 signatures stage", () => {
  const ps = readFileSync(join(ROOT, "scripts", "trial-base", "guest-maintenance.ps1"), "utf8");
  const start = ps.indexOf("if ($Stage -eq 'signatures') {");
  const end = ps.indexOf("if ($Stage -eq", start + 1);
  const stage = ps
    .slice(start, end)
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");
  const catchBlock = stage.slice(stage.indexOf("catch {"), stage.indexOf("Start-Sleep"));

  it("is found", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it("retries Update-MpSignature in a loop, only on 0x80070652, rethrowing anything else", () => {
    expect(stage).toMatch(/while \(\$true\) \{[\s\S]*try \{ Update-MpSignature; break \}/);
    expect(catchBlock).toContain("'HRESULT 0x80070652,*'");
    expect(catchBlock).toContain("-eq -2147023278");
    expect(catchBlock).toMatch(/if \(-not \$busy\) \{ throw \}/);
    expect(stage).toMatch(/Start-Sleep -Seconds \d+/);
  });

  // Round 2 (verifier D1, mutants S1 and S2b): pin the exact busy test and the whole retry loop,
  // so "every HRESULT is busy" and "the busy branch exits instead of waiting" both fail.
  const lines = stage
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  it("classifies busy by exactly the two 0x80070652 forms, nothing else", () => {
    expect(lines).toContain(
      "$busy = ($_.FullyQualifiedErrorId -like 'HRESULT 0x80070652,*') -or ($_.Exception.HResult -eq -2147023278)",
    );
    expect(lines.filter((l) => l.startsWith("$busy")).length).toBe(1);
  });

  it("the busy branch logs and falls through to the deadline-then-wait path: no exit or break in catch", () => {
    const from = lines.indexOf("catch {");
    const to = lines.indexOf("}", from);
    const body = lines.slice(from, to + 1);
    expect(body.some((l) => /\bexit\b|\bbreak\b|\breturn\b/.test(l))).toBe(false);
  });

  it("the retry loop is exactly: try, catch (busy or rethrow), deadline exit 1, wait 60 s, version check", () => {
    const from = lines.indexOf("while ($true) {");
    expect(from).toBeGreaterThan(0);
    expect(lines.slice(from, from + 14)).toEqual([
      "while ($true) {",
      "$attempt++",
      "try { Update-MpSignature; break }",
      "catch {",
      "$busy = ($_.FullyQualifiedErrorId -like 'HRESULT 0x80070652,*') -or ($_.Exception.HResult -eq -2147023278)",
      "if (-not $busy) { throw }",
      // PowerShell's ${attempt}, split so it is not read as a JS template placeholder.
      '"signatures: attempt $' + '{attempt}: another install is in progress (HRESULT 0x80070652)"',
      "}",
      'if ((Get-Date) -gt $deadline) { "signatures: FAIL still 0x80070652 after 25 min ($attempt attempts); version $before"; exit 1 }',
      "Start-Sleep -Seconds 60",
      "$now = (Get-MpComputerStatus).AntivirusSignatureVersion",
      'if ($now -ne $before) { "signatures: the other install moved the version to $now"; break }',
      "}",
      "$after = Get-MpComputerStatus",
    ]);
  });

  it("stops waiting when the signature version moves", () => {
    const loop = stage.slice(stage.indexOf("Start-Sleep"));
    expect(loop).toMatch(/\$now = \(Get-MpComputerStatus\)\.AntivirusSignatureVersion/);
    expect(loop).toMatch(/if \(\$now -ne \$before\) \{[^}]*break \}/);
  });

  it("fails closed at a bounded deadline of 20-30 minutes", () => {
    const m = stage.match(/\$deadline = \(Get-Date\)\.AddMinutes\((\d+)\)/);
    expect(m).not.toBeNull();
    const minutes = Number(m?.[1]);
    expect(minutes).toBeGreaterThanOrEqual(20);
    expect(minutes).toBeLessThanOrEqual(30);
    expect(stage).toMatch(/if \(\(Get-Date\) -gt \$deadline\) \{[^}]*exit 1 \}/);
  });
});

/**
 * Idle stage (lead ruling 2026-11-26 05:37Z): exactly three not-counted tasks (two always-running, plus WDI\\ResolutionHost on cold boots, lead ruling 20:3xZ)
 * are not counted, matched by full path with no wildcards. Build run 2 had them
 * running in all 115 samples (and the deadline line). Every other \Microsoft\Windows task still has to
 * be idle, and the stage fails closed (exit 1) at the 60 min deadline.
 */
describe("guest-maintenance.ps1 idle stage", () => {
  const ps = readFileSync(join(ROOT, "scripts", "trial-base", "guest-maintenance.ps1"), "utf8");
  const start = ps.indexOf("if ($Stage -eq 'idle') {");
  const end = ps.indexOf("if ($Stage -eq", start + 1);
  const stage = ps
    .slice(start, end)
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

  it("is found", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it("does not count exactly the three tasks, by full path, with no wildcards", () => {
    const m = stage.match(/\$notCounted = @\(([^)]*)\)/);
    expect(m).not.toBeNull();
    const paths = [...(m?.[1] ?? "").matchAll(/'([^']*)'/g)].map((x) => x[1]);
    expect(paths).toEqual([
      "\\Microsoft\\Windows\\Multimedia\\SystemSoundsService",
      "\\Microsoft\\Windows\\Wininet\\CacheTask",
      // Lead ruling 2026-11-26 20:3xZ (trial-base-v3, cold boot): see the script comment.
      "\\Microsoft\\Windows\\WDI\\ResolutionHost",
    ]);
    // Nothing else between the parentheses (no unquoted or extra entries).
    expect((m?.[1] ?? "").replace(/'[^']*'/g, "").replace(/[\s,]/g, "")).toBe("");
    for (const p of paths) expect(p).not.toMatch(/[*?[\]]/);
    // Exact matching only: no -like / -match family anywhere in the stage.
    expect(stage).not.toMatch(/-(not)?(i|c)?(like|match)\b/i);
    expect(stage).toContain("Where-Object { $notCounted -notcontains $_ }");
  });

  it("still requires every other task to be idle", () => {
    expect(stage).toMatch(/\$running = RunningWindowsTasks/);
    expect(stage).toMatch(/\$counted = @\(\$running \| Where-Object/);
    expect(stage).toMatch(/if \(\$counted\.Count -eq 0 -and \$cpu -lt 15\) \{ \$quiet\+\+ \}/);
  });

  // Round 2 (verifier D1, mutant I8): the counted set is exactly "running minus the not-counted tasks", with no
  // further filter that could drop every task.
  it("counts exactly the running tasks minus the not-counted tasks, with no extra filter", () => {
    const lines = stage
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const counted = lines.filter((l) => l.startsWith("$counted"));
    expect(counted).toEqual([
      "$counted = @($running | Where-Object { $notCounted -notcontains $_ })",
    ]);
    const from = lines.indexOf("while ($quiet -lt 3) {");
    expect(lines.slice(from + 2, from + 5)).toEqual([
      "Start-Sleep -Seconds 30",
      "$running = RunningWindowsTasks",
      "$counted = @($running | Where-Object { $notCounted -notcontains $_ })",
    ]);
  });

  it("fails closed at the 60 min deadline", () => {
    expect(stage).toContain("$deadline = (Get-Date).AddMinutes(60)");
    expect(stage).toMatch(/if \(\(Get-Date\) -gt \$deadline\) \{[^}]*exit 1 \}/);
  });
});

/**
 * Round 3 (verifier round-2 D3): the error mode every stage relies on, and the idle loop pinned
 * line for line. Under 'Continue', a failed Update-MpSignature would skip `catch` and the stage
 * would exit 0 with stale signatures (R6, R8). Without `else { $quiet = 0 }` the gate would take
 * 3 cumulative quiet samples instead of 3 consecutive ones (I6). An inserted reassignment of
 * $counted after its computation would empty it before the test (I4, I5).
 */
describe("guest-maintenance.ps1 error mode and idle loop (exact)", () => {
  const ps = readFileSync(join(ROOT, "scripts", "trial-base", "guest-maintenance.ps1"), "utf8");
  const code = ps
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  it("sets $ErrorActionPreference = 'Stop' script-wide, before any stage", () => {
    const first = code.findIndex((l) => l.includes("ErrorActionPreference"));
    expect(code[first]).toBe("$ErrorActionPreference = 'Stop'");
    expect(first).toBeLessThan(code.findIndex((l) => l.startsWith("if ($Stage -eq")));
  });

  it("changes the error mode nowhere else except inside the Native helper (which restores it)", () => {
    expect(code.filter((l) => /ErrorActionPreference/i.test(l))).toEqual([
      "$ErrorActionPreference = 'Stop'",
      "$saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'",
      "try { & $b } finally { $ErrorActionPreference = $saved }",
    ]);
    // Those two helper lines sit inside `function Native(...) { ... }`.
    const fn = code.indexOf("function Native([scriptblock]$b) {");
    expect(code.slice(fn + 1, fn + 4)).toEqual([
      "$saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'",
      "try { & $b } finally { $ErrorActionPreference = $saved }",
      "}",
    ]);
  });

  it("the signatures and check stages override the error mode per command nowhere", () => {
    for (const name of ["signatures", "check"]) {
      const start = code.indexOf(`if ($Stage -eq '${name}') {`);
      const end = code.findIndex((l, i) => i > start && l.startsWith("if ($Stage -eq"));
      const body = code.slice(start, end < 0 ? undefined : end);
      expect(start).toBeGreaterThan(0);
      expect(body.filter((l) => /-ErrorAction\b|-EA\b/i.test(l))).toEqual([]);
    }
  });

  it("the idle loop is exactly: deadline exit 1, wait 30 s, running, counted, cpu, log, consecutive-quiet test", () => {
    const from = code.indexOf("while ($quiet -lt 3) {");
    expect(from).toBeGreaterThan(0);
    expect(code.slice(from, from + 10)).toEqual([
      "while ($quiet -lt 3) {",
      `if ((Get-Date) -gt $deadline) { "idle: not quiet after 60 min; running: $((RunningWindowsTasks) -join ', ')"; exit 1 }`,
      "Start-Sleep -Seconds 30",
      "$running = RunningWindowsTasks",
      "$counted = @($running | Where-Object { $notCounted -notcontains $_ })",
      "$cpu = [math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average, 0)",
      `"idle: $(Get-Date -Format HH:mm:ss) cpu=$cpu% running=$($running.Count) counted=$($counted.Count) $($running -join ', ')"`,
      "if ($counted.Count -eq 0 -and $cpu -lt 15) { $quiet++ } else { $quiet = 0 }",
      "}",
      '"idle: quiet for 3 samples"',
    ]);
  });

  it("nothing in the script reassigns $counted or its variable besides its one computation", () => {
    const writes = code.filter(
      (l) => /\$counted\s*(\+|-)?=(?!=)/.test(l) || /(Set|New|Clear|Remove)-Variable\b/i.test(l),
    );
    expect(writes).toEqual([
      "$counted = @($running | Where-Object { $notCounted -notcontains $_ })",
    ]);
  });
});

/**
 * #571 (TIF-98, #494 round-3 verdict D4 and SPLITTABLE S-a/S-b/S-c). The round-3 pins stopped at the
 * loop bodies, so edits next to them still defeated the contracts the loops carry:
 *   - M1/M1b: `$PSDefaultParameterValues[...:ErrorAction] = 'SilentlyContinue'` turns a failed
 *     Update-MpSignature into a non-terminating error that skips `catch`, so the stage exits 0 with
 *     stale signatures; M2 (`trap { continue }`) swallows the rethrow of any other HRESULT.
 *   - M5/M6/M15: `$quiet` starting at 3 or 2 (or set by an alias) lets the idle gate pass at once.
 *   - M7/M8: RunningWindowsTasks changed or redefined to return nothing, so only the CPU is gated.
 *   - M9: `$before = $null` makes the first wait look like a version move.
 *   - M10/M11/M16: a deadline pushed out by a suffix or a later reassignment.
 *   - M12/M13 (check), M3 (scan), M4 (disable), M14 (ngen): stages that were never pinned.
 * Each stage runs as its own `powershell -File ... -Stage <name>` process and exits at its end, so
 * only the code before the first stage runs for every stage; it is pinned exactly here too. #886
 * round 1 D1: the read-only `state` stage is the first stage, so code placed in its region after an
 * early closing brace would run for every later stage; it is pinned exactly as well. With the preamble
 * and all seven stages pinned, every comment-stripped code line of the script is pinned.
 * #886 round 2 D1: "code line" means a line as PowerShell splits them. A lone carriage return ends a
 * line (and a `#` comment) in PowerShell, so `# text<CR>code` is a comment plus a line of code. The
 * lines are split on CR, LF and CRLF here, and the script must be plain ASCII with LF line ends only,
 * so nothing can hide behind a comment. A `#requires` comment is a directive, so it is banned too.
 * What this proves: no code line can be added, removed or changed (beyond leading and trailing
 * whitespace) without failing a test. Comment lines that start with `#` are still free text.
 */
describe("guest-maintenance.ps1 preambles, helpers and every build stage (exact, #571)", () => {
  const ps = readFileSync(join(ROOT, "scripts", "trial-base", "guest-maintenance.ps1"), "utf8");
  const code = ps
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const isStage = (l: string) => l.startsWith("if ($Stage -eq");
  /** The comment-stripped lines of one stage: its `if` line through the line before the next stage. */
  const stageLines = (name: string): string[] => {
    const start = code.indexOf(`if ($Stage -eq '${name}') {`);
    expect(start).toBeGreaterThan(0);
    const next = code.findIndex((l, i) => i > start && isStage(l));
    return code.slice(start, next < 0 ? undefined : next);
  };

  const IDLE_LOOP = [
    "while ($quiet -lt 3) {",
    `if ((Get-Date) -gt $deadline) { "idle: not quiet after 60 min; running: $((RunningWindowsTasks) -join ', ')"; exit 1 }`,
    "Start-Sleep -Seconds 30",
    "$running = RunningWindowsTasks",
    "$counted = @($running | Where-Object { $notCounted -notcontains $_ })",
    "$cpu = [math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average, 0)",
    `"idle: $(Get-Date -Format HH:mm:ss) cpu=$cpu% running=$($running.Count) counted=$($counted.Count) $($running -join ', ')"`,
    "if ($counted.Count -eq 0 -and $cpu -lt 15) { $quiet++ } else { $quiet = 0 }",
    "}",
  ];

  it("the script is plain ASCII with LF line ends only and has no #requires directive (#886 round 2 D1)", () => {
    // A lone CR is a PowerShell line terminator: `#<CR>code` would hide code from the `#` filter.
    expect(ps).not.toMatch(/\r/);
    // Only tab, LF and printable ASCII, so no other line or space character can hide code either.
    expect(ps).not.toMatch(/[^\t\n\x20-\x7e]/);
    const requires = ps
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^#\s*requires/i.test(l));
    expect(requires).toEqual([]);
  });

  it("the stages are exactly the seven, in order, and each ends with its exit and closing brace", () => {
    expect(code.filter(isStage)).toEqual(
      ["state", "signatures", "ngen", "idle", "scan", "disable", "check"].map(
        (s) => `if ($Stage -eq '${s}') {`,
      ),
    );
    // Each stage region ends with its own exit and closing brace. This alone does not stop code from
    // closing a stage early and sitting before that tail; the exact pin of each of the seven stages
    // below does, so together with the preamble pin every code line of the script is pinned.
    for (const name of ["state", "signatures", "idle", "scan", "disable", "check"]) {
      expect(stageLines(name).slice(-2)).toEqual(["exit 0", "}"]);
    }
    expect(stageLines("ngen").slice(-2)).toEqual(["exit $rc", "}"]);
  });

  // D4 item 5 (M1, M1b, M2) together with everything else that runs for every stage.
  it("before the first stage there is exactly: param, Stop, the paths, and the four helpers", () => {
    expect(code.slice(0, code.findIndex(isStage))).toEqual([
      "param([Parameter(Mandatory = $true)]",
      "[ValidateSet('state', 'signatures', 'ngen', 'idle', 'scan', 'disable', 'check')] [string]$Stage)",
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      String.raw`$maintKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\Maintenance'`,
      String.raw`$wuPolicy = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'`,
      "function Native([scriptblock]$b) {",
      "$saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'",
      "try { & $b } finally { $ErrorActionPreference = $saved }",
      "}",
      "function NgenExes {",
      String.raw`Get-ChildItem 'C:\Windows\Microsoft.NET' -Directory -Filter 'Framework*' |`,
      String.raw`ForEach-Object { Join-Path $_.FullName 'v4.0.30319\ngen.exe' } |`,
      "Where-Object { Test-Path -LiteralPath $_ }",
      "}",
      "function RunningWindowsTasks {",
      String.raw`@(Get-ScheduledTask -TaskPath '\Microsoft\Windows\*' -ErrorAction SilentlyContinue |`,
      "Where-Object State -eq 'Running' | ForEach-Object { $_.TaskPath + $_.TaskName })",
      "}",
      "function Iso($d) { if ($d) { ([datetime]$d).ToUniversalTime().ToString('o') } else { $null } }",
    ]);
  });

  it("D4.5: no code line mentions $PSDefaultParameterValues or sets a trap", () => {
    expect(code.filter((l) => /PSDefaultParameterValues/i.test(l))).toEqual([]);
    expect(code.filter((l) => /(^|[;{}(]\s*)trap\b/i.test(l))).toEqual([]);
  });

  // D4 item 4 (M7, M8): the helper that feeds the idle gate.
  it("D4.4: RunningWindowsTasks has exactly its 3-line body and is defined exactly once, with no alias over it", () => {
    const fn = code.indexOf("function RunningWindowsTasks {");
    expect(fn).toBeGreaterThan(0);
    expect(code.slice(fn + 1, fn + 4)).toEqual([
      String.raw`@(Get-ScheduledTask -TaskPath '\Microsoft\Windows\*' -ErrorAction SilentlyContinue |`,
      "Where-Object State -eq 'Running' | ForEach-Object { $_.TaskPath + $_.TaskName })",
      "}",
    ]);
    expect(
      code.filter((l) => /\b(function|filter|workflow)\s+(\w+:)?RunningWindowsTasks\b/i.test(l)),
    ).toEqual(["function RunningWindowsTasks {"]);
    // An alias wins over a function of the same name, and the function: drive redefines one.
    expect(
      code.filter((l) => /\b(Set|New)-Alias\b|(?<![\w$:-])(sal|nal)(?![\w-])/i.test(l)),
    ).toEqual([]);
    expect(code.filter((l) => /\b(function|alias|variable):/i.test(l))).toEqual([]);
  });

  // D4 item 1 (M9, M10, M16).
  it("D4.1: the signatures preamble is exactly $before, the 25 min $deadline and $attempt = 0", () => {
    const stage = stageLines("signatures");
    expect(stage.slice(0, stage.indexOf("while ($true) {"))).toEqual([
      "if ($Stage -eq 'signatures') {",
      "$before = (Get-MpComputerStatus).AntivirusSignatureVersion",
      "$deadline = (Get-Date).AddMinutes(25)",
      "$attempt = 0",
    ]);
  });

  // D4 item 2 (M5, M6, M11, M15).
  it("D4.2: the idle preamble line is exactly $quiet = 0 and the 60 min $deadline, right before the loop", () => {
    const stage = stageLines("idle");
    const loop = stage.indexOf("while ($quiet -lt 3) {");
    expect(loop).toBeGreaterThan(0);
    expect(stage[loop - 1]).toBe("$quiet = 0; $deadline = (Get-Date).AddMinutes(60)");
  });

  // D4 item 3 (M5, M6, M9, M10, M11, M15, M16): the loop state has no other writer, under any spelling.
  it("D4.3: $quiet, $deadline and $before are written only on their preamble lines and in the idle loop", () => {
    const v = String.raw`\$(?:(?:script|local|global|private):)?\{?(?:quiet|deadline|before)\}?`;
    const write = new RegExp(
      String.raw`${v}\s*(?:\+\+|--|[-+*/%]?=(?!=))|(?:\+\+|--)\s*${v}(?!\w)`,
      "i",
    );
    expect(code.filter((l) => write.test(l))).toEqual([
      "$before = (Get-MpComputerStatus).AntivirusSignatureVersion",
      "$deadline = (Get-Date).AddMinutes(25)",
      "$quiet = 0; $deadline = (Get-Date).AddMinutes(60)",
      "if ($counted.Count -eq 0 -and $cpu -lt 15) { $quiet++ } else { $quiet = 0 }",
    ]);
  });

  // D4 item 3, aliases. N10: like the round-3 $counted test, this ban is deliberately script-wide (any
  // variable): a variable cmdlet can name its target indirectly (`sv ('qu'+'iet') 3`), so a per-name ban
  // would miss it. A future legitimate use has to update this pin on purpose.
  it("D4.3: no variable cmdlet, alias or reflective write anywhere (sv, set, nv, clv, rv, gv, [ref], PSVariable)", () => {
    const cmdlet = /\b(Set|New|Clear|Remove|Get)-Variable\b/i;
    const alias = /(?<![\w$:.-])(sv|set|nv|clv|rv|gv)(?![\w-])/i;
    const reflective = /\[ref\]|\bPSVariable\b|\$ExecutionContext\b|\b(Invoke-Expression|iex)\b/i;
    expect(code.filter((l) => cmdlet.test(l) || alias.test(l) || reflective.test(l))).toEqual([]);
  });

  // #886 D1: the read-only diagnostics stage. It is the first stage, so a line added to its region (a
  // function shadowing a cmdlet, `$Stage = ...`, an `if ($Stage -ne 'state') { exit 0 }`) would run for
  // every later stage; pinning it exactly leaves no code line of the script unpinned.
  it("state stage is exactly this (read-only diagnostics JSON)", () => {
    expect(stageLines("state")).toEqual([
      "if ($Stage -eq 'state') {",
      "$mp = Get-MpComputerStatus",
      "$pref = Get-MpPreference",
      "$os = Get-CimInstance Win32_OperatingSystem",
      String.raw`$tasks = @(Get-ScheduledTask -TaskPath '\Microsoft\Windows\*' -ErrorAction SilentlyContinue)`,
      "$info = $tasks | ForEach-Object { $_ | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue }",
      "$neverRun = @($info | Where-Object { -not $_.LastRunTime -or $_.LastRunTime.Year -lt 2000 }).Count",
      "$ngen = foreach ($n in NgenExes) {",
      "$out = (Native { & $n queue status 2>&1 } | Out-String).Trim()",
      "[ordered]@{ ngen = $n.Substring(11); queue_status = $out }",
      "}",
      "$mk = Get-ItemProperty -LiteralPath $maintKey -ErrorAction SilentlyContinue",
      "$wp = Get-ItemProperty -LiteralPath $wuPolicy -ErrorAction SilentlyContinue",
      "[ordered]@{",
      "taken_utc = (Get-Date).ToUniversalTime().ToString('o')",
      "uptime_s = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds",
      "os_build = $os.BuildNumber",
      "defender = [ordered]@{",
      "am_service_enabled = $mp.AMServiceEnabled",
      "realtime_protection_enabled = $mp.RealTimeProtectionEnabled",
      "antivirus_enabled = $mp.AntivirusEnabled",
      "signature_version = $mp.AntivirusSignatureVersion",
      "signature_last_updated_utc = Iso $mp.AntivirusSignatureLastUpdated",
      "quick_scan_end_utc = Iso $mp.QuickScanEndTime",
      "full_scan_end_utc = Iso $mp.FullScanEndTime",
      "disable_realtime_monitoring_pref = $pref.DisableRealtimeMonitoring",
      "exclusion_path = @($pref.ExclusionPath | Where-Object { $_ })",
      "exclusion_process = @($pref.ExclusionProcess | Where-Object { $_ })",
      "exclusion_extension = @($pref.ExclusionExtension | Where-Object { $_ })",
      "}",
      "ngen = @($ngen)",
      "scheduled_tasks = [ordered]@{",
      "windows_tasks = $tasks.Count",
      "running = RunningWindowsTasks",
      "never_run = $neverRun",
      "disabled = @($tasks | Where-Object State -eq 'Disabled').Count",
      "}",
      "automatic_maintenance = [ordered]@{",
      "maintenance_disabled = $mk.MaintenanceDisabled",
      "last_start_raw = if ($mk.LastStartTime) { $mk.LastStartTime } else { $null }",
      "}",
      "windows_update = [ordered]@{",
      "wuauserv_start_type = (Get-Service wuauserv).StartType.ToString()",
      "wuauserv_status = (Get-Service wuauserv).Status.ToString()",
      "policy_no_auto_update = $wp.NoAutoUpdate",
      "}",
      "} | ConvertTo-Json -Depth 5",
      "exit 0",
      "}",
    ]);
  });

  it("signatures stage is exactly this (preamble, retry loop, report)", () => {
    expect(stageLines("signatures")).toEqual([
      "if ($Stage -eq 'signatures') {",
      "$before = (Get-MpComputerStatus).AntivirusSignatureVersion",
      "$deadline = (Get-Date).AddMinutes(25)",
      "$attempt = 0",
      "while ($true) {",
      "$attempt++",
      "try { Update-MpSignature; break }",
      "catch {",
      "$busy = ($_.FullyQualifiedErrorId -like 'HRESULT 0x80070652,*') -or ($_.Exception.HResult -eq -2147023278)",
      "if (-not $busy) { throw }",
      // PowerShell's ${attempt}, split so it is not read as a JS template placeholder.
      '"signatures: attempt $' + '{attempt}: another install is in progress (HRESULT 0x80070652)"',
      "}",
      'if ((Get-Date) -gt $deadline) { "signatures: FAIL still 0x80070652 after 25 min ($attempt attempts); version $before"; exit 1 }',
      "Start-Sleep -Seconds 60",
      "$now = (Get-MpComputerStatus).AntivirusSignatureVersion",
      'if ($now -ne $before) { "signatures: the other install moved the version to $now"; break }',
      "}",
      "$after = Get-MpComputerStatus",
      '"signatures: $before -> $($after.AntivirusSignatureVersion) (last updated $(Iso $after.AntivirusSignatureLastUpdated))"',
      "exit 0",
      "}",
    ]);
  });

  it("idle stage is exactly this (not-counted set, maintenance start, preamble, loop)", () => {
    expect(stageLines("idle")).toEqual([
      "if ($Stage -eq 'idle') {",
      String.raw`$notCounted = @('\Microsoft\Windows\Multimedia\SystemSoundsService', '\Microsoft\Windows\Wininet\CacheTask', '\Microsoft\Windows\WDI\ResolutionHost')`,
      String.raw`$msched = "$env:windir\System32\MSchedExe.exe"`,
      'if (Test-Path -LiteralPath $msched) { Native { & $msched Start }; "idle: Automatic Maintenance started" } else { "idle: MSchedExe.exe not present; idle tasks only" }',
      String.raw`Native { & "$env:windir\System32\rundll32.exe" advapi32.dll,ProcessIdleTasks }`,
      "$quiet = 0; $deadline = (Get-Date).AddMinutes(60)",
      ...IDLE_LOOP,
      '"idle: quiet for 3 samples"',
      "exit 0",
      "}",
    ]);
  });

  // S-a (M12, M13): the last guard on the Defender ruling before the snapshot. The host test stubs this
  // script, so these lines are the only pin on what the guest checks.
  it("S-a: check stage is exactly this: real-time on and pref not disabling it, else exit 1; any exclusion, exit 1", () => {
    expect(stageLines("check")).toEqual([
      "if ($Stage -eq 'check') {",
      "$mp = Get-MpComputerStatus",
      "$pref = Get-MpPreference",
      "$ex = @($pref.ExclusionPath) + @($pref.ExclusionProcess) + @($pref.ExclusionExtension) | Where-Object { $_ }",
      'if (-not $mp.RealTimeProtectionEnabled -or $pref.DisableRealtimeMonitoring) { "check: FAIL Defender real-time protection is not on"; exit 1 }',
      `if (@($ex).Count -gt 0) { "check: FAIL Defender has exclusions: $($ex -join ', ')"; exit 1 }`,
      '"check: Defender real-time on, no exclusions"',
      "exit 0",
      "}",
    ]);
  });

  // S-b (M3): a failed full scan is a terminating error under Stop, so the stage exits non-zero.
  it("S-b: scan stage is exactly this: Start-MpScan with no error override", () => {
    expect(stageLines("scan")).toEqual([
      "if ($Stage -eq 'scan') {",
      "$t = Get-Date",
      "Start-MpScan -ScanType FullScan",
      "$mp = Get-MpComputerStatus",
      '"scan: full scan finished in $([int]((Get-Date) - $t).TotalSeconds)s; FullScanEndTime=$(Iso $mp.FullScanEndTime)"',
      "$threats = @(Get-MpThreatDetection -ErrorAction SilentlyContinue)",
      '"scan: threat detections on record: $($threats.Count)"',
      "exit 0",
      "}",
    ]);
  });

  // S-b (M4): every write that disables maintenance and Windows Update fails closed; only the
  // Stop-Service of an already-stopped service is tolerated.
  it("S-b: disable stage is exactly this: the two policy writes and the service, failing closed", () => {
    expect(stageLines("disable")).toEqual([
      "if ($Stage -eq 'disable') {",
      "New-Item -Path $maintKey -Force | Out-Null",
      "Set-ItemProperty -LiteralPath $maintKey -Name MaintenanceDisabled -Value 1 -Type DWord",
      "New-Item -Path $wuPolicy -Force | Out-Null",
      "Set-ItemProperty -LiteralPath $wuPolicy -Name NoAutoUpdate -Value 1 -Type DWord",
      "Stop-Service wuauserv -Force -ErrorAction SilentlyContinue",
      "Set-Service wuauserv -StartupType Disabled",
      '"disable: MaintenanceDisabled=1, AU NoAutoUpdate=1, wuauserv $((Get-Service wuauserv).StartType)"',
      "exit 0",
      "}",
    ]);
  });

  // S-b (M14): any ngen.exe exit code other than 0 makes the stage exit 1.
  it("S-b: ngen stage is exactly this: $rc starts at 0 and any non-zero ngen exit sets it to 1", () => {
    expect(stageLines("ngen")).toEqual([
      "if ($Stage -eq 'ngen') {",
      "$rc = 0",
      "foreach ($n in NgenExes) {",
      '"== $n executeQueuedItems"',
      "Native { & $n executeQueuedItems 2>&1 } | Out-String | Write-Output",
      "$code = $LASTEXITCODE",
      '"exit=$code"',
      "if ($code -ne 0) { $rc = 1 }",
      '"== $n queue status (after)"',
      "Native { & $n queue status 2>&1 } | Out-String | Write-Output",
      "}",
      "exit $rc",
      "}",
    ]);
  });
});

/** The stubbed test's explicit flag: short HCU timings and pins matching the fixture's files. */
const testFlag = () => ({
  MYCO_BUILD_TRIAL_BASE_TEST: "1",
  MYCO_TEST_HCU_RETRY_S: "0",
  MYCO_TEST_HCU_PROBE_WAIT_S: "0",
  MYCO_TEST_HCU_PIN_CU: sb().fixturePins.cu,
  MYCO_TEST_HCU_PIN_PROVIDER: sb().fixturePins.provider,
});

/** A host HCU directory as build-trial-base.sh expects it, with a matching SHA256SUMS. */
function hcuDir(tamper = false): string {
  const d = join(sb().dir, "hcu");
  mkdirSync(d);
  const files = [
    "computer-use.exe",
    "computer-use-windows-provider.exe",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
  ];
  for (const f of files) writeFileSync(join(d, f), `bytes of ${f}`);
  const sums = sha256Sums(d, files);
  writeFileSync(join(d, "SHA256SUMS"), sums);
  const pin = (f: string) =>
    (sums.split("\n").find((l) => l.endsWith(`  ${f}`)) ?? "").slice(0, 64);
  sb().fixturePins = {
    cu: pin("computer-use.exe"),
    provider: pin("computer-use-windows-provider.exe"),
  };
  if (tamper) writeFileSync(join(d, "computer-use.exe"), "tampered");
  return d;
}

describe("build-trial-base.sh with HCU (TIF-734)", () => {
  const hcuEnv = (opts: Opts = {}, tamper = false) => ({
    ...install({ ...opts, hcu: opts.hcu ?? {} }),
    MYCO_TRIAL_BASE_NAME: "trial-base-v4",
    MYCO_TRIAL_BASE_HCU_DIR: hcuDir(tamper),
    ...testFlag(),
  });

  itSandbox("without MYCO_TRIAL_BASE_HCU_DIR nothing HCU runs or is copied", async () => {
    const r = await run(install());
    expect(r.status).toBe(0);
    expect(r.calls.filter((c) => /myco-hcu|computer-use|hcu-staging/.test(c))).toEqual([]);
    expect(r.calls.filter((c) => c.startsWith("ssh "))).toEqual([]);
  });

  itSandbox(
    "installs in the maintenance window, proves HCU on the cold boot in place with egress denied, then snapshots",
    async () => {
      const r = await run(hcuEnv());
      expect(r.status).toBe(0);
      const install_ = at(r.calls, "myco-hcu.ps1 -Stage install");
      const verify = at(r.calls, "myco-hcu.ps1 -Stage verify");
      const mcp = at(r.calls, "mcp --attach");
      // Install: after the Defender check, before the tidy-up shutdown and the deny.
      expect(install_).toBeGreaterThan(at(r.calls, "-Stage check"));
      expect(install_).toBeLessThan(at(r.calls, "egress deny"));
      // Verify and the MCP probe: after deny, the boot in place and the denied probe; before the snapshot.
      expect(verify).toBeGreaterThan(at(r.calls, "egress probe"));
      expect(mcp).toBeGreaterThan(verify);
      expect(mcp).toBeLessThan(at(r.calls, "vm.sh snapshot trial-base-v4"));
      expect(r.calls[mcp]).toContain(
        "C:\\myco\\bin\\computer-use.exe mcp --attach C:\\Users\\myco\\AppData\\Local\\Temp\\hcu--1\\desktop-default.sock",
      );
      // Exactly the pinned files and the guest script are copied in for HCU.
      const scps = r.calls.filter((c) => c.startsWith("scp ") && /hcu|myco-hcu/.test(c));
      expect(scps.join(" ")).toContain("computer-use.exe");
      expect(scps.join(" ")).toContain("computer-use-windows-provider.exe");
      expect(scps.join(" ")).toContain("SHA256SUMS");
      expect(scps.join(" ")).toContain("myco-win11:C:/myco/bin/myco-hcu.ps1");
      const probe = JSON.parse(
        readFileSync(join(sb().dir, "evidence", "14c-hcu-mcp-probe.json"), "utf8"),
      );
      expect(probe.tools).toContain("GUI");
      expect(probe.screenshot_images).toEqual([{ mimeType: "image/png", base64Length: 12 }]);
      expect(existsSync(join(sb().dir, "evidence", "14c-hcu-mcp.raw"))).toBe(false);
      expect(existsSync(join(sb().dir, "evidence", "10b-hcu-sha256sums.txt"))).toBe(true);
    },
  );

  itSandbox(
    "refuses an HCU directory that does not match its SHA256SUMS before touching the VM",
    async () => {
      const r = await run(hcuEnv({}, true));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("does not match its SHA256SUMS");
      expect(r.calls.filter((c) => c.startsWith("egress") || c.startsWith("reset"))).toEqual([]);
    },
  );

  for (const [name, hcu, msg] of [
    ["the guest install fails", { installFails: true }, "HCU install failed"],
    ["HCU is not in an interactive session", { verifyFails: true }, "HCU verify failed"],
    ["the MCP server lists no GUI tool", { noGui: true }, "HCU MCP probe failed"],
    ["the screenshot returns no image", { noImage: true }, "HCU MCP probe failed"],
  ] as const)
    itSandbox(`${name}: no snapshot, egress denied`, async () => {
      const r = await run(hcuEnv({ hcu }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(msg);
      expect(r.calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);
      expect(r.calls.filter((c) => c === "egress deny").length).toBeGreaterThan(0);
    });
});

describe("build-trial-base.sh: HCU warm-up (TIF-734, lead ruling 15:44Z)", () => {
  const env = (hcu: NonNullable<Opts["hcu"]>) => ({
    ...install({ hcu }),
    MYCO_TRIAL_BASE_NAME: "trial-base-v4",
    MYCO_TRIAL_BASE_HCU_DIR: hcuDir(),
    ...testFlag(),
  });
  const sessions = (calls: string[]) =>
    calls.filter((c) => c.startsWith("ssh ") && c.includes("mcp --attach"));

  itSandbox(
    "a first screenshot that times out is retried; the second succeeds; every attempt is recorded",
    async () => {
      const r = await run(env({ shots: "fo" }));
      expect(r.status).toBe(0);
      expect(sessions(r.calls)).toHaveLength(2);
      const a1 = JSON.parse(
        readFileSync(join(sb().dir, "evidence", "14c-hcu-mcp-probe-attempt-1.json"), "utf8"),
      );
      const a2 = JSON.parse(
        readFileSync(join(sb().dir, "evidence", "14c-hcu-mcp-probe-attempt-2.json"), "utf8"),
      );
      expect(a1.screenshot_is_error).toBe(true);
      expect(a2.screenshot_images).toHaveLength(1);
      const boots = readFileSync(join(sb().dir, "evidence", "boot-classes.log"), "utf8");
      expect(boots).toContain("step 5b: HCU MCP probe attempt 1 of 3: failed");
      expect(boots).toContain("step 5b: HCU MCP probe attempt 2 of 3: ok");
      expect(at(r.calls, "vm.sh snapshot trial-base-v4")).toBeGreaterThan(-1);
    },
  );

  itSandbox("at most 3 attempts; three failed screenshots mean no snapshot", async () => {
    // V3: the bound is fixed in code; an environment value asking for more is ignored.
    const r = await run({ ...env({ shots: "fffffffff" }), MYCO_HCU_PROBE_ATTEMPTS: "9" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("HCU MCP probe failed on all 3 attempts");
    expect(sessions(r.calls)).toHaveLength(3);
    expect(r.calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);
  });

  itSandbox("both tools must be listed: GUI without AX is not HCU", async () => {
    const r = await run(env({ noAx: true }));
    expect(r.status).toBe(1);
    expect(r.calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);
  });
});

describe("build-trial-base.sh: resume from 5b (TIF-734, lead ruling 15:44Z)", () => {
  /** The evidence a build leaves when it stopped at 5b, and the resume's environment. */
  /** A 14b record as guest-hcu.ps1 verify writes it, with the #749 instance markers. */
  const v14b = (
    o: { session?: string; pid?: string; pidStart?: string | null; boot?: string | null } = {},
  ) =>
    [
      `verify: computer-use.exe pid 5364 session ${o.session ?? "1"}`,
      "verify: daemon answers from session 0; socket C:\\x.sock",
      "socket=C:\\x.sock",
      `pid=${o.pid ?? "5364"}`,
      ...(o.pidStart === null ? [] : [`pid_start=${o.pidStart ?? PID_START}`]),
      ...(o.boot === null ? [] : [`boot_utc=${o.boot ?? BOOT_UTC}`]),
      "",
    ].join("\n");
  const resumeEnv = (
    opts: Opts = {},
    evidence: { marker?: boolean; coldBoot?: boolean; markMtime?: number; v14b?: string } = {},
  ) => {
    const out = join(sb().dir, "evidence");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "11-egress-deny.log"), "deny ok\n");
    writeFileSync(join(out, "13-egress-verify.log"), "egress closed\n");
    writeFileSync(join(out, "14-probe-denied.json"), '{"tcp_1_1_1_1_443":"SocketException"}\n');
    writeFileSync(
      join(out, "14b-hcu-verify.log"),
      evidence.marker === false ? "verify: daemon answers\n" : (evidence.v14b ?? v14b()),
    );
    if (evidence.markMtime !== undefined)
      utimesSync(join(out, "14b-hcu-verify.log"), evidence.markMtime, evidence.markMtime);
    writeFileSync(join(out, "14c-hcu-mcp-probe.json"), '{"screenshot_is_error":true}\n');
    writeFileSync(
      join(out, "boot-classes.log"),
      evidence.coldBoot === false
        ? "step 1 reset: cold\n"
        : "step 1 reset: cold\nstep 5 boot in place: class=cold guest_cpu_first_ssh_s=274\n",
    );
    return {
      ...install({ vmStatus: "started", ...opts, hcu: opts.hcu ?? {} }),
      MYCO_TRIAL_BASE_NAME: "trial-base-v4",
      MYCO_TRIAL_BASE_HCU_DIR: hcuDir(),
      MYCO_TRIAL_BASE_RESUME_FROM: "5b",
      ...testFlag(),
    };
  };
  const noSnapshot = (calls: string[]) =>
    expect(calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);

  itSandbox(
    "same instance, egress denied: re-proves egress and HCU, then snapshots; no restore, no egress change, no maintenance",
    async () => {
      const r = await run(resumeEnv());
      expect(r.status).toBe(0);
      for (const never of [
        "reset ",
        "egress allow",
        "egress deny",
        "-Stage signatures",
        "-Stage idle",
        "-Stage install",
        "vm.sh start",
      ])
        expect(r.calls.filter((c) => c.includes(never))).toEqual([]);
      const order = [
        "egress status",
        "-EncodedCommand",
        "scp ",
        "egress verify",
        "egress probe",
        "myco-hcu.ps1 -Stage verify",
        "mcp --attach",
        "vm.sh snapshot trial-base-v4",
      ].map((n) => at(r.calls, n));
      expect(order.every((i) => i >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      // The re-proofs come after the identity check and immediately before the shutdown and snapshot.
      expect(at(r.calls, "egress verify")).toBeGreaterThan(at(r.calls, "-EncodedCommand"));
      expect(existsSync(join(sb().dir, "evidence", "before-resume", "14b-hcu-verify.log"))).toBe(
        true,
      );
      expect(readFileSync(join(sb().dir, "evidence", "boot-classes.log"), "utf8")).toContain(
        `resume from 5b: same instance (computer-use.exe pid 5364 alive in session 1; pid_start ${PID_START} and boot_utc ${BOOT_UTC} equal the 5b record)\n`,
      );
    },
  );

  // #749 item 2: no guest write before identity is proven.
  itSandbox(
    "identity is the first guest contact: no vssh or scp call before it, and the only copy comes after it",
    async () => {
      const r = await run(resumeEnv());
      expect(r.status).toBe(0);
      const id = at(r.calls, "-EncodedCommand");
      expect(id).toBeGreaterThan(-1);
      expect(
        r.calls.slice(0, id).filter((c) => c.startsWith("vssh ") || c.startsWith("scp ")),
      ).toEqual([]);
      const scps = r.calls.filter((c) => c.startsWith("scp "));
      expect(scps).toHaveLength(1);
      expect(scps[0]).toContain("myco-win11:C:/myco/bin/myco-hcu.ps1");
      expect(r.calls.indexOf(scps[0] ?? "")).toBeGreaterThan(id);
      // The identity read uses no copied script at all.
      expect(r.calls[id]).not.toContain(".ps1");
    },
  );

  itSandbox(
    "the identity read is guest-identity.ps1 itself, sent encoded with the marker pid prepended",
    async () => {
      const r = await run(resumeEnv());
      const call = r.calls[at(r.calls, "-EncodedCommand")] ?? "";
      const m =
        /^vssh powershell -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(call);
      expect(m).not.toBeNull();
      const decoded = Buffer.from(m?.[1] ?? "", "base64").toString("utf16le");
      const code = readFileSync(IDENTITY_PS, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(#|$)/.test(l));
      expect(decoded).toBe(`$ExpectPid = 5364\n${code.join("\n")}\n`);
    },
  );

  for (const [name, hcu, msg] of [
    [
      "a different process under the same pid (pid_start differs)",
      { pidStart: "134088312345678902" },
      `has pid_start 134088312345678902, not the 5b record's ${PID_START}: not the same process`,
    ],
    [
      "a rebooted guest (boot_utc later than the record)",
      { bootUtc: "1764257894" },
      `the guest's boot_utc 1764257894 is not the 5b record's ${BOOT_UTC}: not the same boot`,
    ],
    [
      "a boot_utc earlier than the record (no ordering rule: only equality passes)",
      { bootUtc: "1764257892" },
      `the guest's boot_utc 1764257892 is not the 5b record's ${BOOT_UTC}: not the same boot`,
    ],
    [
      "the marker pid not alive in an interactive session",
      { identityAlive: false, pidStart: "none" },
      "not alive in an interactive session: not the same guest instance",
    ],
    [
      "alive=1 reported for session 0",
      { identitySession: "0" },
      "not alive in an interactive session: not the same guest instance",
    ],
    [
      "an answer for another pid",
      { identityPid: 77 },
      "the identity read answered for pid 77, not the marker pid 5364",
    ],
    ["an identity read that does not run", { identityFails: true }, "identity read failed to run"],
    ["no identity line", { identityRaw: "nothing\n" }, "printed no single identity line"],
    [
      "two identity lines",
      {
        identityRaw: `identity: pid=5364 alive=1 session=1 pid_start=${PID_START} boot_utc=${BOOT_UTC}\nidentity: pid=5364 alive=1 session=1 pid_start=${PID_START} boot_utc=${BOOT_UTC}\n`,
      },
      "printed no single identity line",
    ],
    [
      "an identity line in an old shape (no pid_start)",
      { identityRaw: `identity: pid=5364 alive=1 session=1 boot_utc=${BOOT_UTC}\n` },
      "unreadable identity line",
    ],
  ] as const)
    itSandbox(`refuses ${name}: no guest write, no re-proof, no snapshot`, async () => {
      const r = await run(resumeEnv({ hcu }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(msg);
      expect(at(r.calls, "-EncodedCommand")).toBeGreaterThan(-1);
      expect(r.calls.filter((c) => c.startsWith("scp "))).toEqual([]);
      expect(at(r.calls, "egress verify")).toBe(-1);
      expect(at(r.calls, "mcp --attach")).toBe(-1);
      noSnapshot(r.calls);
    });

  // The live failure on #749: the guest clock drifts, so host time must never enter the decision.
  for (const mtime of [1, 9_999_999_999])
    itSandbox(
      `the 14b file's host mtime plays no part (mtime ${mtime}): equal guest markers resume`,
      async () => {
        const r = await run(resumeEnv({}, { markMtime: mtime }));
        expect(r.stderr).not.toContain("build-trial-base: resume");
        expect(r.status).toBe(0);
      },
    );

  it("the resume reads no host time: no mtime, stat, date or python in the resume block", () => {
    const src = readFileSync(BUILD, "utf8");
    const from = src.indexOf("# Resume from 5b: the same running guest");
    const to = src.indexOf("# Egress proof, right before HCU and the snapshot", from);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const block = src.slice(from, to);
    expect(block).not.toMatch(/mtime|\bstat\b|\bdate\b|python|-lt "\$MARK|-gt "\$MARK|touch/);
    // The three markers are compared for string equality, each against its own record.
    expect(block).toContain('[ "$ID_START" = "$MARK_START" ]');
    expect(block).toContain('[ "$ID_BOOT" = "$MARK_BOOT" ]');
    expect(block).toContain('[ "$ID_PID" = "$MARK_PID" ]');
  });

  for (const [name, record] of [
    ["no boot_utc", v14b({ boot: null })],
    [
      "the pre-#749 record shape (pid= and boot_utc= only, as the live 2026-11-27 attempt had)",
      v14b({ pidStart: null }),
    ],
    ["two boot_utc lines", `${v14b()}boot_utc=1\n`],
    ["two pid_start lines", `${v14b()}pid_start=1\n`],
    ["a non-numeric pid_start", v14b({ pidStart: "x1" })],
    ["pid= disagreeing with the session line", v14b({ pid: "5365" })],
    ["two computer-use.exe session lines", `verify: computer-use.exe pid 9 session 1\n${v14b()}`],
    // Only the line count refuses this one: the session-0 line matches no marker pattern.
    [
      "a second computer-use.exe line, in session 0",
      `verify: computer-use.exe pid 9 session 0\n${v14b()}`,
    ],
    // #760 N4 (mutant M9): a session-0 computer-use.exe is not an instance marker.
    ["the marker in session 0", v14b({ session: "0" })],
  ] as const)
    itSandbox(
      `refuses a 14b with ${name}: no instance marker, before any guest contact`,
      async () => {
        const r = await run(resumeEnv({}, { v14b: record }));
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("holds no instance marker");
        expect(r.calls.filter((c) => c.startsWith("vssh ") || c.startsWith("scp "))).toEqual([]);
        noSnapshot(r.calls);
      },
    );

  itSandbox("refuses with egress open, before touching the guest", async () => {
    const r = await run(resumeEnv({ egressOpen: true }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("resume: egress is not denied");
    expect(at(r.calls, "-EncodedCommand")).toBe(-1);
    expect(r.calls.filter((c) => c.startsWith("scp ") || c.startsWith("vssh "))).toEqual([]);
    noSnapshot(r.calls);
  });

  itSandbox("refuses a stopped VM (not the running instance)", async () => {
    const r = await run(resumeEnv({ vmStatus: "stopped" }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("resume: the VM is not running");
    noSnapshot(r.calls);
  });

  itSandbox("refuses without the earlier run's instance marker or cold boot record", async () => {
    const a = await run(resumeEnv({}, { marker: false }));
    expect(a.status).toBe(1);
    expect(a.stderr).toContain("no instance marker");
    noSnapshot(a.calls);
    rmSync(join(sb().dir, "evidence"), { recursive: true, force: true });
    rmSync(sb().log, { force: true });
  });

  itSandbox("refuses without a recorded cold boot in place", async () => {
    const r = await run(resumeEnv({}, { coldBoot: false }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("records no cold boot in place");
    noSnapshot(r.calls);
  });

  itSandbox(
    "the re-proofs gate the snapshot: a failed egress verify on resume means no snapshot",
    async () => {
      const r = await run(resumeEnv({ egressVerifyFails: true }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("egress verify failed");
      noSnapshot(r.calls);
    },
  );

  itSandbox(
    "the re-proofs gate the snapshot: a reachable probe target on resume means no snapshot",
    async () => {
      const r = await run(resumeEnv({ probeReachable: true }));
      expect(r.status).toBe(1);
      // The right reason: past identity, stopped by the probe (#746 B1).
      expect(r.stderr).toContain("a probe target was reachable with egress denied");
      expect(at(r.calls, "-EncodedCommand")).toBeGreaterThan(-1);
      noSnapshot(r.calls);
    },
  );

  itSandbox(
    "the HCU re-proof gates the snapshot on resume (three failed screenshots)",
    async () => {
      const r = await run(resumeEnv({ hcu: { shots: "fff" } }));
      expect(r.status).toBe(1);
      // The right reason: past identity and the egress re-proofs, stopped by HCU (#746 B1).
      expect(r.stderr).toContain("HCU MCP probe failed on all 3 attempts");
      expect(at(r.calls, "egress probe")).toBeGreaterThan(-1);
      noSnapshot(r.calls);
    },
  );

  itSandbox("accepts only 5b as a resume point", async () => {
    const r = await run({ ...resumeEnv(), MYCO_TRIAL_BASE_RESUME_FROM: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("accepts only 5b");
    noSnapshot(r.calls);
  });
});

describe("build-trial-base.sh: #746 round 2 (pins, real images, the test flag)", () => {
  it("the 10 s spacing, 25 s wait and pins are fixed: every MYCO_TEST_ read sits inside the test-flag block", () => {
    // A live run never sets the flag, and without it the pins refuse any test fixture, so this is
    // pinned on the source: the only reads of the test overrides are inside that one block.
    const src = readFileSync(BUILD, "utf8");
    const open = 'if [ "$' + '{MYCO_BUILD_TRIAL_BASE_TEST:-}" = 1 ]; then';
    const start = src.indexOf(open);
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("\n  fi\n", start);
    const block = src.slice(start, end);
    const outside = src.slice(0, start) + src.slice(end);
    expect(outside).not.toMatch(/MYCO_TEST_/);
    expect(block).toContain("HCU_RETRY_S=$" + "{MYCO_TEST_HCU_RETRY_S:-$HCU_RETRY_S}");
    expect(src).toMatch(/^HCU_RETRY_S=10$/m);
    expect(src).toMatch(/^HCU_PROBE_WAIT_S=25$/m);
    expect(src).toMatch(/^HCU_PROBE_ATTEMPTS=3$/m);
  });

  const hcuOn = (opts: Opts = {}): Record<string, string> => ({
    ...install({ ...opts, hcu: opts.hcu ?? {} }),
    MYCO_TRIAL_BASE_NAME: "trial-base-v4",
    MYCO_TRIAL_BASE_HCU_DIR: hcuDir(),
    ...testFlag(),
  });
  const noSnapshot = (calls: string[]) =>
    expect(calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);

  itSandbox(
    "refuses a self-consistent HCU build that is not the pinned one, before any VM call",
    async () => {
      // The fixture's SHA256SUMS matches its files; without the test pins, the script's own pins apply.
      const vars: Record<string, string> = hcuOn();
      delete vars.MYCO_TEST_HCU_PIN_CU;
      delete vars.MYCO_TEST_HCU_PIN_PROVIDER;
      const r = await run(vars);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "computer-use.exe is not the pinned HCU build (368345290f6979fbd6dc0e5aaaa3c41064c976f722768de7b99a2c52f6943800)",
      );
      expect(r.calls.filter((c) => c.startsWith("egress") || c.startsWith("reset"))).toEqual([]);
    },
  );

  itSandbox("refuses a provider that is not the pinned one", async () => {
    const r = await run({ ...hcuOn(), MYCO_TEST_HCU_PIN_PROVIDER: "0".repeat(64) });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("computer-use-windows-provider.exe is not the pinned HCU build");
    expect(r.calls.filter((c) => c.startsWith("egress") || c.startsWith("reset"))).toEqual([]);
  });

  itSandbox("the test flag is refused when the VM scripts are the real default path", async () => {
    const vars = hcuOn();
    const real = join(sb().dir, "VMs", "myco-win11", "scripts");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "vm.sh"), readFileSync(join(vars.MYCO_VM_SCRIPTS ?? "", "vm.sh")), {
      mode: 0o755,
    });
    const r = await run({ ...vars, MYCO_VM_SCRIPTS: real });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("MYCO_BUILD_TRIAL_BASE_TEST=1 is for the stubbed host test only");
  });

  for (const [name, imageData] of [
    ["V9: an image block with empty data", ""],
    ["image data that decodes to neither a PNG nor a JPEG", "aGVsbG8gd29ybGQ="],
  ] as const)
    itSandbox(`${name} is not a screenshot: no snapshot`, async () => {
      const r = await run(hcuOn({ hcu: { imageData } }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("HCU MCP probe failed on all 3 attempts");
      noSnapshot(r.calls);
    });

  itSandbox("a JPEG screenshot counts as a real image", async () => {
    const r = await run(hcuOn({ hcu: { imageData: "/9j/4AAQSkZJRgABAQ==" } }));
    expect(r.status).toBe(0);
  });
});

/** The guest scripts' identity half (#749 items 1 and 2), pinned on the source (no PowerShell here). */
describe("guest-identity.ps1 and guest-hcu.ps1 verify: the instance markers (#749)", () => {
  const code = (path: string) =>
    readFileSync(path, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  const identity = code(IDENTITY_PS);
  const hcu = code(HCU_PS);

  it("the identity read only reads: no cmdlet or operator that writes, starts or stops anything", () => {
    for (const l of identity)
      expect(l).not.toMatch(
        /\b(Set|New|Remove|Add|Clear|Copy|Move|Rename|Start|Stop|Restart|Register|Unregister|Enable|Disable|Invoke|Out)-|>|\bwrite|\bdel\b|\bshutdown\b|\breg\b/i,
      );
    // It needs $ExpectPid from the host and defines no param block that would ignore it.
    expect(identity.some((l) => l.startsWith("param("))).toBe(false);
    expect(identity).toContain(
      '"identity: pid=$ExpectPid alive=$alive session=$session pid_start=$start boot_utc=$boot"',
    );
  });

  it("alive means computer-use.exe in a session other than 0; pid_start is read only for a live marker", () => {
    expect(identity).toContain(
      "$alive = [int]($null -ne $p -and $p.ProcessName -eq 'computer-use' -and $p.SessionId -ne 0)",
    );
    expect(identity).toContain(
      "$start = if ($alive -eq 1) { $p.StartTime.ToFileTimeUtc() } else { 'none' }",
    );
  });

  it("verify records pid_start and boot_utc with exactly the expressions the identity read uses", () => {
    const bootExpr =
      "[DateTimeOffset]::new((Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToUnixTimeSeconds()";
    expect(identity).toContain(`$boot = ${bootExpr}`);
    expect(hcu).toContain(`$boot = ${bootExpr}`);
    expect(identity.join("\n")).toContain("$p.StartTime.ToFileTimeUtc()");
    expect(hcu).toContain("$start = $proc.StartTime.ToFileTimeUtc()");
    const tail = hcu.slice(hcu.indexOf('"socket=$socket"'));
    expect(tail).toEqual([
      '"socket=$socket"',
      '"pid=$($proc.Id)"',
      "$start = $proc.StartTime.ToFileTimeUtc()",
      '"pid_start=$start"',
      `$boot = ${bootExpr}`,
      '"boot_utc=$boot"',
      "exit 0",
    ]);
  });

  it("guest-hcu.ps1 no longer has an identity stage (identity never runs from a copied script)", () => {
    expect(hcu[0]).toBe(
      "param([Parameter(Mandatory)][ValidateSet('install', 'verify')][string]$Stage,",
    );
    expect(hcu.some((l) => l.includes("'identity'"))).toBe(false);
  });
});

describe("build-trial-base.sh: #760 follow-ups (pins, test flag, spacing, base64)", () => {
  const hcuOn = (opts: Opts = {}, d: string = hcuDir()): Record<string, string> => ({
    ...install({ ...opts, hcu: opts.hcu ?? {} }),
    MYCO_TRIAL_BASE_NAME: "trial-base-v4",
    MYCO_TRIAL_BASE_HCU_DIR: d,
    ...testFlag(),
  });
  const noSnapshot = (calls: string[]) =>
    expect(calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");

  /**
   * N1: an HCU dir whose SHA256SUMS lists a decoy first (`<name with X for the dot>`, holding the
   * pinned bytes), then the real file, which is a different build. `shasum -c` passes.
   */
  function decoyDir(target: "computer-use.exe" | "computer-use-windows-provider.exe"): string {
    const d = join(sb().dir, "hcu-decoy");
    mkdirSync(d);
    const pinned = `pinned bytes of ${target}`;
    const decoy = target.replace(/\.exe$/, "Xexe");
    const files = [
      "computer-use.exe",
      "computer-use-windows-provider.exe",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
    ];
    for (const f of files) writeFileSync(join(d, f), `bytes of ${f}`);
    writeFileSync(join(d, target), "a different build");
    writeFileSync(join(d, decoy), pinned);
    const sums = sha256Sums(d, [decoy, ...files]);
    writeFileSync(join(d, "SHA256SUMS"), sums);
    expect(sums.split("\n")[0]).toBe(`${sha(pinned)}  ${decoy}`);
    sb().fixturePins = {
      cu: target === "computer-use.exe" ? sha(pinned) : sha("bytes of computer-use.exe"),
      provider:
        target === "computer-use.exe"
          ? sha("bytes of computer-use-windows-provider.exe")
          : sha(pinned),
    };
    return d;
  }

  for (const target of ["computer-use.exe", "computer-use-windows-provider.exe"] as const)
    itSandbox(
      `N1: a decoy SHA256SUMS line holding the pinned digest does not pass ${target}`,
      async () => {
        const d = decoyDir(target);
        const r = await run(hcuOn({}, d));
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`${target} is not the pinned HCU build`);
        expect(r.calls.filter((c) => c.startsWith("egress") || c.startsWith("reset"))).toEqual([]);
      },
    );

  itSandbox(
    "N1: the pin is the binary's own sha256, so the right bytes pass whatever SHA256SUMS lists first",
    async () => {
      const d = decoyDir("computer-use.exe");
      writeFileSync(join(d, "computer-use.exe"), "pinned bytes of computer-use.exe");
      const sums = sha256Sums(d, [
        "computer-useXexe",
        "computer-use.exe",
        "computer-use-windows-provider.exe",
        "LICENSE",
        "THIRD_PARTY_NOTICES.md",
      ]);
      writeFileSync(join(d, "SHA256SUMS"), sums);
      const r = await run(hcuOn({}, d));
      expect(r.stderr).not.toContain("is not the pinned HCU build");
      expect(r.status).toBe(0);
    },
  );

  /** N2: the real default VM-scripts dir, holding a copy of the stub vm.sh. */
  const realDefault = (vars: Record<string, string>) => {
    const real = join(sb().dir, "VMs", "myco-win11", "scripts");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "vm.sh"), readFileSync(join(vars.MYCO_VM_SCRIPTS ?? "", "vm.sh")), {
      mode: 0o755,
    });
    return real;
  };

  for (const [name, spell] of [
    ["with a trailing slash", (real: string) => `${real}/`],
    ["with a doubled separator", (real: string) => real.replace("/myco-win11/", "/myco-win11//")],
    [
      "through a symlink",
      (real: string) => {
        const link = join(sb().dir, "vm-link");
        symlinkSync(real, link);
        return link;
      },
    ],
    [
      "through a symlinked parent",
      (real: string) => {
        const link = join(sb().dir, "vms-link");
        symlinkSync(join(real, "..", ".."), link);
        return join(link, "myco-win11", "scripts");
      },
    ],
  ] as const)
    itSandbox(`N2: the test flag is refused for the real VM scripts spelled ${name}`, async () => {
      const vars = hcuOn();
      const r = await run({ ...vars, MYCO_VM_SCRIPTS: spell(realDefault(vars)) });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("MYCO_BUILD_TRIAL_BASE_TEST=1 is for the stubbed host test only");
      expect(r.calls.filter((c) => c.startsWith("egress") || c.startsWith("reset"))).toEqual([]);
    });

  itSandbox("N2: stubs elsewhere are still accepted (the resolved paths differ)", async () => {
    const vars = hcuOn();
    realDefault(vars);
    const r = await run({ ...vars, MYCO_VM_SCRIPTS: `${vars.MYCO_VM_SCRIPTS}/` });
    expect(r.status).toBe(0);
  });

  const hcuSleeps = (calls: string[]) =>
    calls.filter((c) => c.startsWith("sleep ") && c !== "sleep 3"); // sleep 3: clean_shutdown's poll

  itSandbox(
    "N3: the warm-up spacing and the per-session wait come only from the constants or the test-flag block (fake sleep)",
    async () => {
      // Decoy variables a mutant could read outside the block (M10 read MYCO_HCU_RETRY_S).
      const r = await run({
        ...hcuOn({ fakeSleep: true, hcu: { shots: "ffo" } }),
        MYCO_TEST_HCU_RETRY_S: "7",
        MYCO_TEST_HCU_PROBE_WAIT_S: "4",
        MYCO_HCU_RETRY_S: "0",
        MYCO_HCU_PROBE_WAIT_S: "0",
        HCU_RETRY_S: "0",
        HCU_PROBE_WAIT_S: "0",
        MYCO_RETRY_S: "0",
      });
      expect(r.status).toBe(0);
      expect(hcuSleeps(r.calls)).toEqual(["sleep 4", "sleep 7", "sleep 4", "sleep 7", "sleep 4"]);
    },
  );

  itSandbox(
    "N3: with no test override the spacing is the ruled 10 s and the wait 25 s (fake sleep)",
    async () => {
      const vars: Record<string, string> = {
        ...hcuOn({ fakeSleep: true, hcu: { shots: "fo" } }),
        MYCO_HCU_RETRY_S: "0",
        MYCO_HCU_PROBE_WAIT_S: "0",
      };
      delete vars.MYCO_TEST_HCU_RETRY_S;
      delete vars.MYCO_TEST_HCU_PROBE_WAIT_S;
      const r = await run(vars);
      expect(r.status).toBe(0);
      expect(hcuSleeps(r.calls)).toEqual(["sleep 25", "sleep 10", "sleep 25"]);
    },
  );

  it("N3: the script's sleep lines and the spacing assignments are exactly these", () => {
    const code = readFileSync(BUILD, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    expect(code.filter((l) => /\bsleep\b/.test(l))).toEqual([
      "sleep 3",
      'sleep "$HCU_PROBE_WAIT_S"; } \\',
      '[ "$n" -lt "$HCU_PROBE_ATTEMPTS" ] && sleep "$HCU_RETRY_S"',
    ]);
    expect(code.filter((l) => /\bHCU_(RETRY|PROBE_WAIT)_S=/.test(l))).toEqual([
      "HCU_RETRY_S=10",
      "HCU_PROBE_WAIT_S=25",
      "HCU_RETRY_S=$" + "{MYCO_TEST_HCU_RETRY_S:-$HCU_RETRY_S}",
      "HCU_PROBE_WAIT_S=$" + "{MYCO_TEST_HCU_PROBE_WAIT_S:-$HCU_PROBE_WAIT_S}",
    ]);
  });

  // N5 (mutant M17): strict base64 only. Non-strict decoding drops the stray character and
  // would read these as the 8 PNG magic bytes.
  for (const [name, imageData] of [
    ["a stray '!' inside the base64", "iVBO!Rw0KGgo="],
    ["a space inside the base64", "iVBO Rw0KGgo="],
    ["a trailing junk character", "iVBORw0KGgo=*"],
  ] as const)
    itSandbox(`N5: non-canonical base64 (${name}) is not a screenshot: no snapshot`, async () => {
      const r = await run(hcuOn({ hcu: { imageData } }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("HCU MCP probe failed on all 3 attempts");
      noSnapshot(r.calls);
    });
});

describe("build-trial-base.sh: #772 F3, the status record at snapshot time", () => {
  const s15 = () =>
    readFileSync(join(sb().dir, "evidence", "15-egress-status-at-snapshot.log"), "utf8");
  const noSnapshot = (calls: string[]) =>
    expect(calls.filter((c) => c.startsWith("vm.sh snapshot "))).toEqual([]);
  const ALLOW_MSG =
    "the recorded UTM network config is not the port-forward allowlist at snapshot time";
  const LIVE_MSG = "the live line does not show a stopped VM at snapshot time";

  itSandbox(
    "a stopped VM is recorded as 'stopped (expected)', the config line is the allowlist, and the snapshot is taken",
    async () => {
      const r = await run(install());
      expect(r.status).toBe(0);
      expect(s15()).toBe(
        [
          "utm isolate-from-host: true",
          `utm network config: ${ALLOWLIST_UTM}`,
          "running guest network: stopped (expected)",
          "",
        ].join("\n"),
      );
      expect(s15()).not.toContain("FAIL");
      // The record is read after the clean shutdown and before the snapshot.
      expect(at(r.calls, "egress status")).toBeGreaterThan(at(r.calls, "shutdown.exe"));
      expect(at(r.calls, "vm.sh snapshot trial-base-v2")).toBeGreaterThan(
        at(r.calls, "egress status"),
      );
    },
  );

  for (const [name, egressConfig] of [
    [
      "a second port forward",
      "nics=1;mode=emulated;isolate=true;pfs=2;pf=TCP|127.0.0.1|2222||22;pf=TCP|0.0.0.0|8080||80",
    ],
    [
      "the SSH forward on every host address",
      "nics=1;mode=emulated;isolate=true;pfs=1;pf=TCP|0.0.0.0|2222||22",
    ],
    [
      "isolate=false in the config line",
      "nics=1;mode=emulated;isolate=false;pfs=1;pf=TCP|127.0.0.1|2222||22",
    ],
    [
      "a second NIC",
      `nics=2;mode=emulated;isolate=true;pfs=1;pf=TCP|127.0.0.1|2222||22;mode=shared`,
    ],
    ["the allowlist with trailing text", `${ALLOWLIST_UTM};pf=UDP|127.0.0.1|53||53`],
    ["an unreadable config", "unreadable"],
    ["no config line at all", null],
    ["the allowlist line plus a second config line", [ALLOWLIST_UTM, "nics=0"]],
  ] as const)
    itSandbox(`refuses the snapshot on an allowlist mismatch: ${name}`, async () => {
      const r = await run(install({ egressConfig: egressConfig as string | string[] | null }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(ALLOW_MSG);
      noSnapshot(r.calls);
    });

  itSandbox(
    "refuses the snapshot on an allowlist mismatch with HCU too (the trial-base-v4 path)",
    async () => {
      const r = await run({
        ...install({ hcu: {}, egressConfig: `${ALLOWLIST_UTM.replace("2222", "2223")}` }),
        MYCO_TRIAL_BASE_NAME: "trial-base-v4",
        MYCO_TRIAL_BASE_HCU_DIR: hcuDir(),
        ...testFlag(),
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(ALLOW_MSG);
      noSnapshot(r.calls);
    },
  );

  for (const [name, live] of [
    [
      "one guest still running",
      "running guest network: FAIL: expected exactly one running guest, found 1",
    ],
    [
      "a live netdev answering",
      "running guest network: ok: user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22",
    ],
    [
      "another live failure",
      "running guest network: FAIL: hostfwd is not exactly tcp:127.0.0.1:2222-:22",
    ],
  ] as const)
    itSandbox(
      `any live line but the stopped one is recorded verbatim and refuses the snapshot: ${name}`,
      async () => {
        const r = await run(install({ egressLiveStopped: live }));
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(LIVE_MSG);
        expect(s15()).toContain(live);
        expect(s15()).not.toContain("stopped (expected)");
        noSnapshot(r.calls);
      },
    );

  itSandbox(
    "the found-0 live line is 'stopped (expected)' only while vm.sh reports stopped",
    async () => {
      const r = await run(install({ vmStatus: "started", vmStartsAtStatus: true }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(LIVE_MSG);
      expect(s15()).toContain(STOPPED_LIVE);
      expect(s15()).not.toContain("stopped (expected)");
      noSnapshot(r.calls);
    },
  );

  for (const vm of ["started", "paused", "", "Stopped"])
    itSandbox(
      `the found-0 line is not 'stopped (expected)' while vm.sh status says ${JSON.stringify(vm)}`,
      async () => {
        const r = await run(install({ vmStatusAfterEgressStatus: vm }));
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(LIVE_MSG);
        expect(s15()).toContain(STOPPED_LIVE);
        expect(s15()).not.toContain("stopped (expected)");
        noSnapshot(r.calls);
      },
    );

  // #791: the record as exact bytes. ISO, CFG and STOPPED_LIVE are each guest-egress.sh's own line.
  const ISO = "utm isolate-from-host: true";
  const CFG = `utm network config: ${ALLOWLIST_UTM}`;
  const ISO_MSG = "egress flag not true at snapshot time";
  const bytes = (...lines: string[]) => `${lines.join("\n")}\n`;

  itSandbox("the exact record (as bytes) is accepted and snapshots", async () => {
    const r = await run(install({ egressStatusRaw: bytes(ISO, CFG, STOPPED_LIVE) }));
    expect(r.status).toBe(0);
    expect(s15()).toBe(bytes(ISO, CFG, "running guest network: stopped (expected)"));
    expect(at(r.calls, "vm.sh snapshot trial-base-v2")).toBeGreaterThan(-1);
  });

  for (const [name, raw, msg] of [
    ["lowercase tcp in the config", bytes(ISO, CFG.replace("TCP", "tcp"), STOPPED_LIVE), ALLOW_MSG],
    ["CRLF on the config line", `${ISO}\n${CFG}\r\n${STOPPED_LIVE}\n`, ALLOW_MSG],
    ["a trailing space on the config line", bytes(ISO, `${CFG} `, STOPPED_LIVE), ALLOW_MSG],
    ["a trailing tab on the config line", bytes(ISO, `${CFG}\t`, STOPPED_LIVE), ALLOW_MSG],
    ["CR on the live line", `${ISO}\n${CFG}\n${STOPPED_LIVE}\r\n`, LIVE_MSG],
    ["a trailing space on the live line", bytes(ISO, CFG, `${STOPPED_LIVE} `), LIVE_MSG],
    ["CRLF on every line", `${ISO}\r\n${CFG}\r\n${STOPPED_LIVE}\r\n`, ISO_MSG],
    ["a trailing space on the isolate line", bytes(`${ISO} `, CFG, STOPPED_LIVE), ISO_MSG],
    ["the found-0 line twice", bytes(ISO, CFG, STOPPED_LIVE, STOPPED_LIVE), LIVE_MSG],
    [
      "the found-0 line and an ok live line",
      bytes(
        ISO,
        CFG,
        STOPPED_LIVE,
        "running guest network: ok: user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22",
      ),
      LIVE_MSG,
    ],
    ["found 00", bytes(ISO, CFG, `${STOPPED_LIVE}0`), LIVE_MSG],
    [
      "the source printing 'stopped (expected)' itself (vm.sh stopped)",
      bytes(ISO, CFG, "running guest network: stopped (expected)"),
      LIVE_MSG,
    ],
    [
      "isolate true and isolate false both",
      bytes(ISO, "utm isolate-from-host: false", CFG, STOPPED_LIVE),
      ISO_MSG,
    ],
  ] as const)
    itSandbox(`refuses the snapshot on an inexact record: ${name}`, async () => {
      const r = await run(install({ egressStatusRaw: raw }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(msg);
      noSnapshot(r.calls);
    });

  itSandbox(
    "a source printing 'stopped (expected)' itself is refused while vm.sh says started (#791 N1)",
    async () => {
      const r = await run(
        install({
          egressStatusRaw: bytes(ISO, CFG, "running guest network: stopped (expected)"),
          vmStatusAfterEgressStatus: "started",
        }),
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(LIVE_MSG);
      noSnapshot(r.calls);
    },
  );

  it("the allowlist and the stopped live line are guest-egress.sh's own", () => {
    const build = readFileSync(BUILD, "utf8");
    const egress = readFileSync(join(ROOT, "scripts", "guest-egress.sh"), "utf8");
    const check = readFileSync(join(ROOT, "scripts", "guest_egress_check.py"), "utf8");
    const expected = /^EXPECTED_UTM='([^']*)'$/m.exec(egress)?.[1];
    const allow = /^ALLOWLIST_UTM_CONFIG='([^']*)'$/m.exec(build)?.[1];
    expect(expected).toBe(ALLOWLIST_UTM);
    expect(allow).toBe(expected);
    expect(/^STOPPED_LIVE_LINE='([^']*)'$/m.exec(build)?.[1]).toBe(STOPPED_LIVE);
    expect(egress).toContain('echo "running guest network: $live"');
    expect(check).toContain('f"expected exactly one running guest, found {len(guests)}"');
  });
});

describe("build-trial-base.sh: #772 F4, timestamped warm-up attempts", () => {
  const ATTEMPT =
    /^step 5b: HCU MCP probe attempt (\d) of 3: (?:started_utc=(\S+)|(ok|failed) ended_utc=(\S+)(?: \(see 14c-hcu-mcp-probe-attempt-\d\.json\))?)$/;
  const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  const env = (
    hcu: NonNullable<Opts["hcu"]>,
    extra: Record<string, string> = {},
    more: Opts = {},
  ) => ({
    ...install({ ...more, hcu }),
    MYCO_TRIAL_BASE_NAME: "trial-base-v4",
    MYCO_TRIAL_BASE_HCU_DIR: hcuDir(),
    ...testFlag(),
    ...extra,
  });
  /** The attempt lines of boot-classes.log, parsed: [attempt, "start" | result, epoch ms]. */
  const attempts = () =>
    readFileSync(join(sb().dir, "evidence", "boot-classes.log"), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("step 5b: HCU MCP probe attempt "))
      .map((l) => {
        const m = ATTEMPT.exec(l);
        expect(m, l).not.toBeNull();
        const ts = (m?.[2] ?? m?.[4]) as string;
        expect(ts, l).toMatch(UTC);
        return [Number(m?.[1]), m?.[3] ?? "start", Date.parse(ts)] as const;
      });

  itSandbox("every attempt has a UTC start and a UTC end with its result, in order", async () => {
    const r = await run(env({ shots: "ffo" }));
    expect(r.status).toBe(0);
    const a = attempts();
    expect(a.map(([n, what]) => `${n} ${what}`)).toEqual([
      "1 start",
      "1 failed",
      "2 start",
      "2 failed",
      "3 start",
      "3 ok",
    ]);
    for (let i = 1; i < a.length; i++) expect(a[i]?.[2]).toBeGreaterThanOrEqual(a[i - 1]?.[2] ?? 0);
  });

  itSandbox("three failed attempts are all timestamped too (no snapshot)", async () => {
    const r = await run(env({ shots: "fff" }));
    expect(r.status).toBe(1);
    expect(attempts().map(([n, what]) => `${n} ${what}`)).toEqual([
      "1 start",
      "1 failed",
      "2 start",
      "2 failed",
      "3 start",
      "3 failed",
    ]);
  });

  itSandbox(
    "the spacing is readable from the record: the next start is at least the spacing after the last end (real sleep)",
    async () => {
      const r = await run(env({ shots: "fo" }, { MYCO_TEST_HCU_RETRY_S: "2" }));
      expect(r.status).toBe(0);
      const a = attempts();
      const end1 = a.find(([n, what]) => n === 1 && what === "failed")?.[2] ?? Number.NaN;
      const start2 = a.find(([n, what]) => n === 2 && what === "start")?.[2] ?? Number.NaN;
      // Whole seconds: floor(b) - floor(a) >= floor(b - a), so 2 s of real sleep shows as >= 2 s.
      expect(start2 - end1).toBeGreaterThanOrEqual(2000);
    },
  );

  itSandbox(
    "each start is written before its session and each end after it (a 1.2 s session shows as >= 1 s)",
    async () => {
      const r = await run(env({ shots: "fo" }, {}, { sshMarks: true, sshDelayS: "1.2" }));
      expect(r.status).toBe(0);
      const order = readFileSync(join(sb().dir, "evidence", "boot-classes.log"), "utf8")
        .split("\n")
        .map((l) => {
          const s = /^ssh session (\d) (begin|end)$/.exec(l);
          if (s) return `ssh ${s[1]} ${s[2]}`;
          const m = ATTEMPT.exec(l);
          return m ? `attempt ${m[1]} ${m[3] ?? "start"}` : null;
        })
        .filter(Boolean);
      expect(order).toEqual([
        "attempt 1 start",
        "ssh 1 begin",
        "ssh 1 end",
        "attempt 1 failed",
        "attempt 2 start",
        "ssh 2 begin",
        "ssh 2 end",
        "attempt 2 ok",
      ]);
      // The end stamp is its own read after the session, not the start's: floor(b) - floor(a) >=
      // floor(b - a) = 1 s for a session of 1.2 s.
      const a = attempts();
      for (const n of [1, 2]) {
        const start = a.find(([k, what]) => k === n && what === "start")?.[2] ?? Number.NaN;
        const end = a.find(([k, what]) => k === n && what !== "start")?.[2] ?? Number.NaN;
        expect(end - start, `attempt ${n}`).toBeGreaterThanOrEqual(1000);
      }
    },
  );

  itSandbox(
    "the stamps are UTC whatever the host's time zone (TZ=Asia/Kolkata, +05:30)",
    async () => {
      const before = Math.floor(Date.now() / 1000) * 1000;
      const r = await run(env({ shots: "fo" }, { TZ: "Asia/Kolkata" }));
      const after = Date.now();
      expect(r.status).toBe(0);
      const a = attempts();
      expect(a).toHaveLength(4);
      for (const [n, what, ts] of a) {
        expect(ts, `attempt ${n} ${what}`).toBeGreaterThanOrEqual(before);
        expect(ts, `attempt ${n} ${what}`).toBeLessThanOrEqual(after);
      }
    },
  );
});

describe("scripts/trial-base/clock-capture.sh: #772 F4, the read-only clock capture", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "myco-clock-capture-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const CAPTURE = join(ROOT, "scripts", "trial-base", "clock-capture.sh");
  const READ_ONLY_GUEST = [
    "Get-Date -Format o",
    "(Get-Date).ToUniversalTime().ToString('o')",
    "w32tm /query /status",
  ];
  /** Anything that sets time, touches a service or writes a file. */
  const WRITES_OR_SETS =
    /\bSet-|\bw32tm\b(?!\s+\/query\b)|\/(resync|config|register|unregister|update)\b|\b(Start|Stop|Restart|Suspend|Resume)-Service\b|\bnet(\.exe)?\s+(start|stop)\b|\bsc(\.exe)?\s|\btzutil\b|\b(New|Remove|Copy|Move|Rename|Clear)-|Out-File|Add-Content|Tee-Object|>|\|/i;

  /** What the `date` stub appends to the capture's own stdout (the log) at each host clock read. */
  const READ_MARK = "[date stub: host clock read]";
  /** The ssh warning the capture filters out of every guest read. */
  const PQ_WARNING =
    "** WARNING: connection is not using a post-quantum key exchange algorithm. See https://openssh.com/pq.html";

  /**
   * Runs the capture (or `script`, a mutated copy of it) with a fake vssh. `failOn`: guest
   * commands whose read fails (no output, exit 255). `answers`: a guest command's whole stub
   * answer, overriding the default. `onlyStubs`: PATH holds only recording stubs for date, tr and
   * grep, and a BASH_ENV sentinel records every simple command the shell runs (`ran`), whether it
   * was found on PATH or not, given by absolute path, or silenced (#840 item 1). `markReads`: the
   * capture's stdout is a log file and the `date` stub appends READ_MARK to that same file at each
   * read, so the log shows where each read really happened (#840 item 2).
   */
  function capture(
    o: {
      failOn?: string[];
      answers?: Record<string, string>;
      onlyStubs?: boolean;
      markReads?: boolean;
      script?: string;
    } = {},
  ) {
    const vm = join(dir, "vm");
    const bin = join(dir, "bin");
    const cwd = join(dir, "cwd");
    for (const d of [vm, bin, cwd]) mkdirSync(d);
    const guestCalls = join(dir, "guest-calls");
    const hostCalls = join(dir, "host-calls");
    const toolCalls = join(dir, "tool-calls");
    const ran = join(dir, "ran");
    const sentinel = join(dir, "sentinel.bash");
    const logFile = join(dir, "capture-stdout.log");
    const answer = (cmd: string, ok: string) =>
      o.answers?.[cmd] ?? (o.failOn?.includes(cmd) ? "exit 255" : ok);
    stub(
      join(vm, "vssh"),
      `[ "$#" = 1 ] || { echo "vssh: want exactly one argument, got $#" >&2; exit 2; }
printf '%s\\n' "$1" >> "${guestCalls}"
case "$1" in
  "Get-Date -Format o") ${answer("Get-Date -Format o", 'echo "2026-11-27T15:36:43.2153723-05:00"')} ;;
  "(Get-Date).ToUniversalTime().ToString('o')") ${answer("(Get-Date).ToUniversalTime().ToString('o')", 'echo "2026-11-27T20:36:43.4453463Z"')} ;;
  "w32tm /query /status") ${answer("w32tm /query /status", 'echo "The following error occurred: The service has not been started. (0x80070426)"; exit 1')} ;;
  *) echo "unexpected" ;;
esac`,
    );
    stub(
      join(bin, "date"),
      `printf '%s\\n' "$*" >> "${hostCalls}"\n${
        // The read's own stdout goes into the capture's $(...); the mark goes past it, straight
        // into the log, at the moment of the read.
        o.markReads ? `printf '%s\\n' '${READ_MARK}' >> "${logFile}"\n` : ""
      }PATH=/usr/bin:/bin exec date "$@"`,
    );
    if (o.onlyStubs) {
      for (const tool of ["tr", "grep"])
        stub(
          join(bin, tool),
          `printf '%s\\n' "${tool} $*" >> "${toolCalls}"\nPATH=/usr/bin:/bin exec ${tool} "$@"`,
        );
      // Bash sources BASH_ENV before the script. The DEBUG trap runs before every simple command
      // and, with `set -T`, in command substitutions and pipeline subshells too; it is not
      // inherited by the stubs, and unsetting BASH_ENV keeps them from sourcing it.
      writeFileSync(
        sentinel,
        `unset BASH_ENV\nset -T\ntrap 'printf "%s\\n" "$BASH_COMMAND" >> "${ran}"' DEBUG\n`,
      );
    }
    const out = o.markReads ? openSync(logFile, "a") : "pipe";
    const r = spawnSync("/bin/bash", [o.script ?? CAPTURE, "start (step 2)"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", out, "pipe"],
      env: {
        PATH: o.onlyStubs ? bin : `${bin}:/usr/bin:/bin`,
        HOME: dir,
        MYCO_VM_SCRIPTS: vm,
        ...(o.onlyStubs ? { BASH_ENV: sentinel } : {}),
      },
    });
    if (typeof out === "number") closeSync(out);
    const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : []);
    return {
      r,
      guest: lines(guestCalls),
      host: lines(hostCalls),
      tools: lines(toolCalls),
      ran: lines(ran),
      log: o.markReads ? readFileSync(logFile, "utf8") : "",
      cwd,
    };
  }

  /**
   * The command word of one recorded simple command, after any leading assignments. Splits on
   * whitespace outside quotes, (...), $(...) and ${...}.
   */
  function commandWord(rec: string): { assigns: string[]; word: string | undefined } {
    const words: string[] = [];
    const stack: string[] = [];
    let cur = "";
    for (let i = 0; i < rec.length; i++) {
      const ch = rec[i] as string;
      const next = rec[i + 1];
      const top = stack.at(-1);
      if (top === "'") {
        if (ch === "'") stack.pop();
      } else if (ch === "\\") {
        cur += ch + (next ?? "");
        i++;
        continue;
      } else if (top === '"' && ch === '"') stack.pop();
      else if (ch === "$" && (next === "(" || next === "{")) {
        stack.push(next === "(" ? ")" : "}");
        cur += ch + next;
        i++;
        continue;
      } else if (top !== '"' && (ch === "'" || ch === '"')) stack.push(ch);
      else if (top !== '"' && ch === "(") stack.push(")");
      else if (ch === top) stack.pop();
      else if (stack.length === 0 && /\s/.test(ch)) {
        if (cur) words.push(cur);
        cur = "";
        continue;
      }
      cur += ch;
    }
    if (cur) words.push(cur);
    const assigns: string[] = [];
    while (words.length > 0 && /^[A-Za-z_]\w*=/.test(words[0] as string))
      assigns.push((words.shift() as string).split("=")[0] as string);
    return { assigns, word: words[0] };
  }
  /** The names the capture assigns and the commands it runs: builtins, the vssh stub and its tools. */
  const ASSIGNED = ["LABEL", "VM", "VSSH", "HOST_DATE", "GUEST_COMMANDS", "EXPECTED_TO_FAIL"]
    .concat(["failed", "rc"])
    .sort();
  const HOST_READ = `"${["$", "{"].join("")}HOST_DATE[@]}"`;
  const COMMAND_WORDS = ["set", "echo", "for", "[", '"$VSSH"', "tr", "grep", HOST_READ].sort();
  /** The recorded commands outside those names and command words: each one a stray host command. */
  const strays = (ran: string[]) =>
    ran.filter((rec) => {
      const { assigns, word } = commandWord(rec);
      return (
        assigns.some((a) => !ASSIGNED.includes(a)) ||
        (word !== undefined && !COMMAND_WORDS.includes(word) && word !== "exit")
      );
    });

  it("the matcher flags commands that set time, touch a service or write", () => {
    for (const bad of [
      "Set-Date -Date '2026-11-27'",
      "w32tm /resync",
      "w32tm /config /syncfromflags:manual /update",
      "w32tm /register",
      "net start w32time",
      "Start-Service w32time",
      "sc.exe config w32time start= auto",
      "tzutil /s UTC",
      "Get-Date > C:\\x.txt",
      "Get-Date | Out-File C:\\x.txt",
      "New-Item C:\\x",
    ])
      expect(bad, bad).toMatch(WRITES_OR_SETS);
    for (const ok of READ_ONLY_GUEST) expect(ok).not.toMatch(WRITES_OR_SETS);
  });

  it("runs exactly the three read-only guest reads and host `date -u` reads, nothing that sets or writes", () => {
    const { r, guest, host, cwd } = capture();
    expect(r.status).toBe(0);
    expect(guest).toEqual(READ_ONLY_GUEST);
    for (const c of guest) expect(c).not.toMatch(WRITES_OR_SETS);
    expect(host.length).toBeGreaterThan(0);
    for (const h of host) expect(h).toBe("-u +%Y-%m-%dT%H:%M:%SZ");
    // No file written on the host either: the capture's only output is stdout.
    expect(spawnSync("ls", ["-A", cwd], { encoding: "utf8" }).stdout).toBe("");
  });

  it("echoes every command it runs into the log, verbatim, before its output: the host command once, first; each guest command just before its own", () => {
    const { r, guest } = capture();
    const out = r.stdout.split("\n");
    const echoed = out
      .filter((l) => l.startsWith("guest command (vssh): "))
      .map((l) => l.slice("guest command (vssh): ".length));
    expect(echoed).toEqual(guest);
    expect(out[0]).toBe("host command: date -u +%Y-%m-%dT%H:%M:%SZ");
    expect(out.filter((l) => l.startsWith("host command: "))).toHaveLength(1);
    expect(out[1]).toMatch(/^== start \(step 2\), host \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(out.filter(Boolean).at(-1)).toMatch(/^== host after \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    const i = out.indexOf("guest command (vssh): w32tm /query /status");
    expect(out[i + 1]).toContain("0x80070426");
    expect(out.indexOf("guest command (vssh): Get-Date -Format o") + 1).toBe(
      out.indexOf("2026-11-27T15:36:43.2153723-05:00"),
    );
  });

  for (const failed of [
    ["Get-Date -Format o"],
    ["(Get-Date).ToUniversalTime().ToString('o')"],
    READ_ONLY_GUEST,
  ])
    it(`exits 1 when a Get-Date read fails, after printing every line (${failed.join(", ")}) (#791 N3)`, () => {
      const { r, guest } = capture({ failOn: failed });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("clock-capture: FAIL: a guest clock read failed");
      expect(guest).toEqual(READ_ONLY_GUEST);
      expect(r.stdout.trim().split("\n").at(-1)).toMatch(/^== host after /);
    });

  it("a failed w32tm query alone is expected: exit 0 and nothing on stderr", () => {
    const { r } = capture();
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  });

  it("with only recording stubs on PATH it runs date -u, tr and grep and no other host command", () => {
    const { r, host, tools, ran } = capture({ onlyStubs: true });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    // The sentinel saw the run (#840 item 1): every simple command is an assignment to one of the
    // capture's own names or one of its command words, the vssh pipeline ran once per guest read,
    // and the host clock was read exactly twice. A stray command shows up here whether or not it
    // prints anything, and whether it is given by name or by absolute path.
    expect(strays(ran)).toEqual([]);
    const words = ran.map((rec) => commandWord(rec).word).filter((w) => w !== undefined);
    expect([...new Set(words)].sort()).toEqual(COMMAND_WORDS);
    expect(words.filter((w) => w === HOST_READ)).toHaveLength(2);
    for (const w of ['"$VSSH"', "tr", "grep"])
      expect(words.filter((x) => x === w)).toHaveLength(READ_ONLY_GUEST.length);
    expect(host).toEqual(["-u +%Y-%m-%dT%H:%M:%SZ", "-u +%Y-%m-%dT%H:%M:%SZ"]);
    // A pipeline's members start together, so tr and grep log in either order: compare sorted.
    expect([...tools].sort()).toEqual(
      READ_ONLY_GUEST.flatMap(() => [
        "grep -v -e post-quantum -e openssh.com/pq.html",
        "tr -d \\r",
      ]).sort(),
    );
  });

  // The sentinel itself, on copies of the capture with one extra host command each: silenced, by
  // absolute path, inside a command substitution, or behind an assignment. None prints anything
  // or changes the exit status, so only the sentinel can see them (#840 item 1; #791 S8, V12).
  for (const [extra, expected] of [
    ["sntp -sS time.apple.com >/dev/null 2>&1", ["sntp"]],
    ["/usr/bin/true >/dev/null 2>&1", ["/usr/bin/true"]],
    // Recorded twice: the assignment (x is not one of the capture's names) and what it runs.
    ["x=$(/usr/bin/true)", ["x=", "/usr/bin/true"]],
    ["failed=0 /usr/bin/true", ["/usr/bin/true"]],
  ] as const)
    it(`the sentinel records an extra host command that stderr and the exit status miss: ${extra}`, () => {
      const source = readFileSync(CAPTURE, "utf8");
      const mutated = source.replace("\nfailed=0\n", `\nfailed=0\n${extra}\n`);
      expect(mutated).not.toBe(source);
      const script = join(dir, "clock-capture.mutated.sh");
      writeFileSync(script, mutated);
      const { r, ran } = capture({ onlyStubs: true, script });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      const names = strays(ran).map((rec) => {
        const { assigns, word } = commandWord(rec);
        return word ?? `${assigns.join(" ")}=`;
      });
      expect(names).toEqual(expected);
    });

  it("reads the host clock only after echoing the host command, and again only after the last guest read: the date stub marks each read in the log itself (#840 item 2)", () => {
    const { r, log } = capture({ markReads: true });
    expect(r.status).toBe(0);
    const out = log.split("\n").filter(Boolean);
    expect(out.slice(0, 3)).toEqual([
      "host command: date -u +%Y-%m-%dT%H:%M:%SZ",
      READ_MARK,
      expect.stringMatching(/^== start \(step 2\), host \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    ]);
    expect(out.filter((l) => l === READ_MARK)).toHaveLength(2);
    expect(out.slice(-3)).toEqual([
      "The following error occurred: The service has not been started. (0x80070426)",
      READ_MARK,
      expect.stringMatching(/^== host after \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    ]);
  });

  // M6 (#840 item 3): with pipefail the pipeline's status is grep's 1 when a read prints nothing,
  // so only the vssh status itself (PIPESTATUS[0]) tells a read that succeeded with no output
  // from a failed one. Both cases leave the read's echo line followed directly by the next line.
  for (const [what, body] of [
    ["no output at all", "exit 0"],
    ["only the ssh post-quantum warning", `echo '${PQ_WARNING}'; exit 0`],
  ] as const)
    for (const read of READ_ONLY_GUEST.slice(0, 2))
      it(`a Get-Date read that succeeds with ${what} is not a failed read: exit 0, every line printed (${read})`, () => {
        const { r, guest } = capture({ answers: { [read]: body } });
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(guest).toEqual(READ_ONLY_GUEST);
        const out = r.stdout.split("\n");
        const i = out.indexOf(`guest command (vssh): ${read}`);
        expect(i).toBeGreaterThan(0);
        expect(out[i + 1]).toMatch(/^guest command \(vssh\): /);
        expect(r.stdout).not.toContain("post-quantum");
        expect(out.filter(Boolean).at(-1)).toMatch(/^== host after /);
      });

  it("its executable lines are exactly these (reads, echoes and the exit status only)", () => {
    const code = readFileSync(CAPTURE, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
    // Bash's "${" is written "$<" below (the linter reads "${" in a string as a template slip).
    const OPEN = ["$", "{"].join("");
    const expected = [
      "set -uo pipefail",
      "LABEL=$<1:?usage: clock-capture.sh <label>}",
      "VM=$<MYCO_VM_SCRIPTS:-$HOME/VMs/myco-win11/scripts}",
      'VSSH="$VM/vssh"',
      "HOST_DATE=(date -u +%Y-%m-%dT%H:%M:%SZ)",
      "GUEST_COMMANDS=(",
      "  'Get-Date -Format o'",
      `  "(Get-Date).ToUniversalTime().ToString('o')"`,
      "  'w32tm /query /status'",
      ")",
      "EXPECTED_TO_FAIL='w32tm /query /status'",
      'echo "host command: $<HOST_DATE[*]}"',
      'echo "== $LABEL, host $("$<HOST_DATE[@]}")"',
      "failed=0",
      'for c in "$<GUEST_COMMANDS[@]}"; do',
      '  echo "guest command (vssh): $c"',
      `  "$VSSH" "$c" 2>&1 | tr -d '\\r' | grep -v -e 'post-quantum' -e 'openssh.com/pq.html'`,
      "  rc=$<PIPESTATUS[0]}",
      '  if [ "$rc" != 0 ] && [ "$c" != "$EXPECTED_TO_FAIL" ]; then',
      "    failed=1",
      "  fi",
      "done",
      'echo "== host after $("$<HOST_DATE[@]}")"',
      'if [ "$failed" != 0 ]; then',
      '  echo "clock-capture: FAIL: a guest clock read failed (see above)" >&2',
      "  exit 1",
      "fi",
    ].map((l) => l.replaceAll("$<", OPEN));
    expect(code).toEqual(expected);
  });
});

describe("tif-734 evidence README: #772 F5, b70cd4ff is a commit, 915fbba8's tree is 1461b803", () => {
  const readme = () =>
    readFileSync(
      join(
        ROOT,
        "docs",
        "research",
        "experiments",
        "tif-734-hcu-trial-base-2026-11-27",
        "README.md",
      ),
      "utf8",
    );

  it("never calls b70cd4ff a tree, and names it a commit (#746's round-2 head)", () => {
    const text = readme();
    expect(text).not.toMatch(/\btree\s+`?b70cd4ff/i);
    // Every mention of the hash is either "commit `b70cd4ff`" or the sentence quoting
    // progress.log's label and correcting it.
    const mentions = text.match(/.{0,12}`b70cd4ff[^`]*`/g) ?? [];
    expect(mentions.length).toBeGreaterThan(0);
    for (const m of mentions) expect(m, m).toMatch(/commit `b70cd4ff`|labels `b70cd4ff…`/);
    expect(text).toContain("commit `b70cd4ff`, #746's round-2 head");
    expect(text).toContain("it is that commit, not a tree (#772 F5)");
  });

  it("gives 915fbba8's tree as 1461b803", () => {
    expect(readme()).toContain("commit `915fbba8`, whose tree is `1461b803`");
  });

  it("never calls 461525c7 a tree: attempt 1 ran on commit 461525c7, whose tree is 53af7f9f (#840 item 4)", () => {
    const text = readme();
    expect(text).not.toMatch(/\btree\s+`?461525c7/i);
    // Every mention of the hash is "commit `461525c7`" or the sentence quoting the logs' label
    // and correcting it.
    const mentions = text.match(/.{0,12}`?461525c7\b`?/g) ?? [];
    expect(mentions.length).toBeGreaterThan(0);
    for (const m of mentions) expect(m, m).toMatch(/commit `461525c7`|label `461525c7`/);
    expect(text).toContain("commit `461525c7`\n(whose tree is `53af7f9f`)");
    expect(text).toContain("it is that commit, not a tree (#840)");
  });
});

import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { tmpdir } from "node:os";

/**
 * Shared test helper for spawning a child in its own process group (#1225).
 *
 * Contract:
 * 1. Always spawns with `detached: true` so the child leads its own process group (`pgid === pid`).
 * 2. Always passes `TMPDIR` through to children (defaulting to `process.env.TMPDIR || os.tmpdir()`
 *    when the caller passes a scrubbed `env` without `TMPDIR`), while preserving an explicit
 *    non-empty `TMPDIR` (such as a short `socketTempDir(...)`).
 * 3. Waits (bounded) until the child leads its own process group before signaling `-pid`.
 * 4. Never signals `-pid` after the child and its process group have already been reaped
 *    (preventing PID-reuse signals), and in `reap()` always signals the group BEFORE waiting
 *    to reap the child.
 * 5. Reaps the child and every member of its process group with a bounded wait, failing closed
 *    if the bound expires while the child or group is still alive.
 */

export const DEFAULT_GROUP_WAIT_TIMEOUT_MS = 5_000;
export const DEFAULT_LEADER_POLL_MS = 5;
export const DEFAULT_REAP_TIMEOUT_MS = 10_000;
export const DEFAULT_REAP_POLL_MS = 20;

export interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface ProcessGroupOps {
  /**
   * Check whether any process exists in process group `pgid` (`process.kill(-pgid, 0)`).
   * Returns `true` on success or `EPERM` (conservative for reap draining: never treat a
   * dying/zombie group as gone until the kernel reports `ESRCH`).
   */
  readonly groupAlive: (pgid: number) => boolean;
  /**
   * Check whether our child is actively leading process group `pgid` and ready to receive
   * signals (`process.kill(-pgid, 0)` succeeds with no error, rejecting transient `ESRCH`/`EPERM`).
   * Defaults to `groupAlive` when a custom `ops.groupAlive` seam is injected without `groupReady`.
   */
  readonly groupReady: (pgid: number) => boolean;
  /** Send a signal to a PID (> 0) or process group (< 0). */
  readonly kill: (target: number, signal: NodeJS.Signals | 0) => void;
  /** Current timestamp in milliseconds. */
  readonly now: () => number;
  /** Sleep for `ms` milliseconds. */
  readonly sleep: (ms: number) => Promise<void>;
  /** Resolve the fallback `TMPDIR` when the caller's `env` omits `TMPDIR`. */
  readonly tmpdir: () => string;
}

export interface SpawnInGroupOptions extends Omit<SpawnOptions, "detached"> {
  /** Bounded wait (ms) for the child to lead its own process group. Default: 5_000. */
  readonly groupWaitTimeoutMs?: number;
  /** Poll interval (ms) while awaiting group leadership. Default: 5. */
  readonly leaderPollMs?: number;
  /** Register this handle in the shared active registry for `reapAllGroups()`. Default: true. */
  readonly track?: boolean;
  /** Syscall seam for deterministic race and mutation tests. */
  readonly ops?: Partial<ProcessGroupOps>;
}

export interface WaitForGroupLeaderOptions {
  /** Bounded wait (ms) for the child to lead its own process group. */
  readonly timeoutMs?: number;
  /** Poll interval (ms) while awaiting group leadership. */
  readonly pollIntervalMs?: number;
}

export interface SignalGroupOptions {
  /** Bounded wait (ms) for group leadership before sending the signal. */
  readonly waitTimeoutMs?: number;
  /** Poll interval (ms) while awaiting group leadership. */
  readonly pollIntervalMs?: number;
}

export interface SignalGroupResult {
  readonly sent: boolean;
  readonly reason?: "already-reaped" | "no-pid" | "esrch";
}

export interface ReapOptions {
  /** Initial signal sent to the process group when still alive. Default: `"SIGKILL"`. */
  readonly signal?: NodeJS.Signals;
  /** Bounded total wait (ms) for child exit and empty process group. Default: 10_000. */
  readonly timeoutMs?: number;
  /**
   * When `signal !== "SIGKILL"`, escalate to `"SIGKILL"` after this many milliseconds if the
   * child or process group is still alive. When omitted, no automatic escalation is performed.
   */
  readonly escalateAfterMs?: number;
  /** Bounded wait (ms) for group leadership before signaling. Default: `Math.min(timeoutMs, 5_000)`. */
  readonly groupWaitTimeoutMs?: number;
  /** Poll interval (ms) while waiting for the group to drain. Default: 20. */
  readonly pollIntervalMs?: number;
}

export interface ProcessGroupHandle {
  readonly child: ChildProcess;
  /** The child's PID and PGID (`undefined` only if spawn failed before allocating a PID). */
  readonly pid: number | undefined;
  /** Resolves when the child emits `"exit"` (or `"error"`). */
  readonly exited: Promise<ExitStatus>;
  /** Resolves when the child emits `"close"` (stdio drained) or `"error"`. */
  readonly closed: Promise<ExitStatus>;
  /** True once `"exit"` (or `"error"`) has fired. */
  readonly hasExited: boolean;
  /** True once `reap()` (or early exit without survivors) has confirmed the group is gone. */
  readonly isReaped: boolean;
  /** True once `pid` has been observed leading its own process group. */
  readonly isGroupLeaderConfirmed: boolean;
  /**
   * Wait (bounded) until `pid` leads its own process group (`groupAlive(pid)`).
   * Returns `true` once confirmed, `false` if the child already exited with no surviving
   * group members. Throws if `timeoutMs` expires while the child is still alive and not leader.
   */
  waitForGroupLeader(opts?: WaitForGroupLeaderOptions): Promise<boolean>;
  /**
   * Wait (bounded) until the child leads its group, then signal `-pid`.
   * Never signals `-pid` after the child and group have already been reaped.
   */
  signalGroup(signal: NodeJS.Signals, opts?: SignalGroupOptions): Promise<SignalGroupResult>;
  /**
   * Signal `-pid` (if alive and not reaped) BEFORE waiting, then wait (bounded) until both
   * the child has exited and no process remains in group `pid`. Throws if still alive past
   * `timeoutMs`.
   */
  reap(opts?: ReapOptions): Promise<ExitStatus>;
}

/** True iff at least one process currently belongs to process group `pgid`. */
export function isGroupAlive(pgid: number): boolean {
  if (!(pgid > 0) || !Number.isInteger(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True iff `process.kill(-pgid, 0)` succeeds with no error (group exists and is signalable). */
export function isGroupReady(pgid: number): boolean {
  if (!(pgid > 0) || !Number.isInteger(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_OPS: ProcessGroupOps = {
  groupAlive: isGroupAlive,
  groupReady: isGroupReady,
  kill: (target, signal) => {
    process.kill(target, signal);
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  tmpdir: () => process.env.TMPDIR || tmpdir(),
};

/**
 * Return a copy of `env` (or `process.env` when omitted) guaranteed to carry `TMPDIR`.
 * Preserves an explicit non-empty `env.TMPDIR`; injects `fallbackTmpdir()` otherwise so
 * scrubbed child environments inherit the test sandbox `TMPDIR` (#1212 / #1225).
 */
export function withTmpdirEnv(
  env: NodeJS.ProcessEnv | undefined,
  fallbackTmpdir: () => string = DEFAULT_OPS.tmpdir,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = env === undefined ? { ...process.env } : { ...env };
  if (merged.TMPDIR === undefined || merged.TMPDIR === "") {
    merged.TMPDIR = fallbackTmpdir();
  }
  return merged;
}

interface ActiveEntry {
  readonly handle: ProcessGroupHandle;
  readonly killSyncBestEffort: () => void;
}

const activeGroups = new Set<ActiveEntry>();
let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Synchronous last resort if the test worker exits before hooks run.
  process.on("exit", () => {
    for (const entry of activeGroups) {
      entry.killSyncBestEffort();
    }
  });
}

function assertPositiveFinite(name: string, value: number): void {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw new RangeError(`${name} must be a positive finite number, got ${String(value)}`);
  }
}

/**
 * Spawn `command` with `args` in its own process group (`detached: true`) and `TMPDIR`
 * preserved/injected, returning a handle for bounded leader wait, safe group signaling,
 * and bounded reaping.
 */
export function spawnInGroup(
  command: string,
  args: readonly string[] = [],
  options: SpawnInGroupOptions = {},
): ProcessGroupHandle {
  const {
    groupWaitTimeoutMs = DEFAULT_GROUP_WAIT_TIMEOUT_MS,
    leaderPollMs = DEFAULT_LEADER_POLL_MS,
    track = true,
    ops: opsOverride,
    env: rawEnv,
    ...spawnRest
  } = options;

  assertPositiveFinite("groupWaitTimeoutMs", groupWaitTimeoutMs);
  assertPositiveFinite("leaderPollMs", leaderPollMs);

  const ops: ProcessGroupOps = {
    ...DEFAULT_OPS,
    ...opsOverride,
    groupReady:
      opsOverride?.groupReady ??
      (opsOverride?.groupAlive !== undefined ? opsOverride.groupAlive : DEFAULT_OPS.groupReady),
  };

  const env = withTmpdirEnv(rawEnv, ops.tmpdir);
  const child = spawn(command, [...args], {
    ...spawnRest,
    env,
    detached: true,
  });

  const pid = child.pid;
  let exitStatus: ExitStatus | null = null;
  let leaderConfirmed = false;
  let reaped = pid === undefined;

  let resolveExited: (status: ExitStatus) => void = () => {};
  const exited = new Promise<ExitStatus>((resolve) => {
    resolveExited = resolve;
  });
  let resolveClosed: (status: ExitStatus) => void = () => {};
  const closed = new Promise<ExitStatus>((resolve) => {
    resolveClosed = resolve;
  });

  const markExited = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitStatus !== null) return;
    exitStatus = { code, signal };
    resolveExited(exitStatus);
  };
  let closeSettled = false;
  const markClosed = (code: number | null, signal: NodeJS.Signals | null) => {
    markExited(code, signal);
    if (closeSettled) return;
    closeSettled = true;
    resolveClosed({ code, signal });
  };

  child.once("exit", (code, signal) => {
    markExited(code, signal);
  });
  child.once("close", (code, signal) => {
    markClosed(code, signal);
  });
  child.once("error", () => {
    markClosed(null, null);
  });

  let entry: ActiveEntry | undefined;

  const markReaped = (): void => {
    reaped = true;
    if (entry !== undefined) activeGroups.delete(entry);
  };

  async function waitForGroupLeader(opts: WaitForGroupLeaderOptions = {}): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? groupWaitTimeoutMs;
    const pollIntervalMs = opts.pollIntervalMs ?? leaderPollMs;
    assertPositiveFinite("timeoutMs", timeoutMs);
    assertPositiveFinite("pollIntervalMs", pollIntervalMs);

    if (pid === undefined) return false;
    if (leaderConfirmed) return true;
    if (reaped) return false;

    const deadline = ops.now() + timeoutMs;
    for (;;) {
      if (ops.groupReady(pid)) {
        leaderConfirmed = true;
        return true;
      }
      if (exitStatus !== null) {
        // Child exited and was reaped by libuv with no surviving members in group `pid`.
        markReaped();
        return false;
      }
      if (ops.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs} ms waiting for child pid ${pid} to lead its process group`,
        );
      }
      await ops.sleep(pollIntervalMs);
    }
  }

  async function signalGroup(
    signal: NodeJS.Signals,
    opts: SignalGroupOptions = {},
  ): Promise<SignalGroupResult> {
    if (pid === undefined) return { sent: false, reason: "no-pid" };
    if (reaped) return { sent: false, reason: "already-reaped" };

    const ready = await waitForGroupLeader({
      timeoutMs: opts.waitTimeoutMs ?? groupWaitTimeoutMs,
      pollIntervalMs: opts.pollIntervalMs ?? leaderPollMs,
    });
    if (!ready || reaped) {
      return { sent: false, reason: "already-reaped" };
    }
    if (exitStatus !== null && !ops.groupAlive(pid)) {
      markReaped();
      return { sent: false, reason: "already-reaped" };
    }

    try {
      ops.kill(-pid, signal);
      return { sent: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        return { sent: false, reason: "esrch" };
      }
      throw err;
    }
  }

  async function reap(opts: ReapOptions = {}): Promise<ExitStatus> {
    const signal = opts.signal ?? "SIGKILL";
    const timeoutMs = opts.timeoutMs ?? DEFAULT_REAP_TIMEOUT_MS;
    const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_REAP_POLL_MS;
    const escalateAfterMs = opts.escalateAfterMs;
    const leaderTimeoutMs = opts.groupWaitTimeoutMs ?? Math.min(timeoutMs, groupWaitTimeoutMs);

    assertPositiveFinite("timeoutMs", timeoutMs);
    assertPositiveFinite("pollIntervalMs", pollIntervalMs);
    if (escalateAfterMs !== undefined) assertPositiveFinite("escalateAfterMs", escalateAfterMs);

    if (pid === undefined || reaped) {
      markReaped();
      return exitStatus ?? { code: null, signal: null };
    }

    const startMs = ops.now();
    const deadline = startMs + timeoutMs;
    const escalateAt =
      escalateAfterMs !== undefined && signal !== "SIGKILL" ? startMs + escalateAfterMs : undefined;

    // Signal the process group BEFORE waiting for the child to exit/be reaped.
    const childAlive = exitStatus === null;
    const grpAlive = ops.groupAlive(pid);
    if (childAlive || grpAlive) {
      let leaderReady = leaderConfirmed || ops.groupReady(pid);
      if (!leaderReady) {
        try {
          leaderReady = await waitForGroupLeader({
            timeoutMs: leaderTimeoutMs,
            pollIntervalMs: Math.min(pollIntervalMs, leaderPollMs),
          });
        } catch (err) {
          // Last-resort direct kill so a child that never became group leader is not leaked.
          try {
            ops.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
          throw err;
        }
      }
      if (leaderReady) {
        leaderConfirmed = true;
        try {
          ops.kill(-pid, signal);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          // On macOS, kill(-pgid, SIGKILL) can transiently return EPERM while a dying
          // child in the group is being torn down before waitpid completes.
          if (code !== "ESRCH" && !(signal === "SIGKILL" && code === "EPERM")) throw err;
        }
      }
    }

    // Bounded wait until both the child has exited and the process group is empty.
    let escalated = signal === "SIGKILL";
    for (;;) {
      if (reaped) return exitStatus ?? { code: null, signal: null };
      const groupStillAlive = ops.groupAlive(pid);
      if (exitStatus !== null && !groupStillAlive) {
        markReaped();
        return exitStatus;
      }
      const now = ops.now();
      if (now >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs} ms reaping process group ${pid} (exited=${String(exitStatus !== null)}, groupAlive=${String(groupStillAlive)})`,
        );
      }
      if (escalateAt !== undefined && !escalated && now >= escalateAt) {
        escalated = true;
        try {
          ops.kill(-pid, "SIGKILL");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "ESRCH" && code !== "EPERM") throw err;
        }
      } else if (escalated && groupStillAlive) {
        try {
          ops.kill(-pid, "SIGKILL");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "ESRCH" && code !== "EPERM") throw err;
        }
      }
      await ops.sleep(pollIntervalMs);
    }
  }

  const handle: ProcessGroupHandle = {
    child,
    pid,
    exited,
    closed,
    get hasExited() {
      return exitStatus !== null;
    },
    get isReaped() {
      return reaped;
    },
    get isGroupLeaderConfirmed() {
      return leaderConfirmed;
    },
    waitForGroupLeader,
    signalGroup,
    reap,
  };

  if (track && pid !== undefined) {
    ensureExitHook();
    entry = {
      handle,
      killSyncBestEffort: () => {
        if (reaped) return;
        const aliveNow = exitStatus === null || ops.groupAlive(pid);
        if (!aliveNow) return;
        if (!leaderConfirmed && !ops.groupAlive(pid)) return;
        try {
          ops.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      },
    };
    activeGroups.add(entry);
  }

  return handle;
}

/** Reap every tracked active process group in parallel with a bounded wait. */
export async function reapAllGroups(opts: ReapOptions = {}): Promise<void> {
  const snapshot = [...activeGroups];
  const errors: unknown[] = [];
  await Promise.all(
    snapshot.map(async (entry) => {
      try {
        await entry.handle.reap(opts);
      } catch (err) {
        errors.push(err);
      }
    }),
  );
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `failed to reap ${errors.length} process group(s)`);
  }
}

/** Number of currently tracked, unreaped process groups (for helper tests). */
export function activeGroupCount(): number {
  return activeGroups.size;
}

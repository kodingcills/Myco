/**
 * #1417 live check: a no-model loop of guest screenshots, the exact op C1 takes per key
 * (`AgentClient.screenshotTo`, `src/planner/c1-guest.ts` `shot()`).
 *
 * Key probe 4 (#1409) lost 6 of 19 per-key shots to `OP_FAILED` `ArgumentError: argument 1:
 * OverflowError: int too long to convert`. The cause was an undeclared ctypes call that a 64-bit
 * handle overflows once uiautomation is loaded in the agent (`agent/myco_agent/win32.py`). So the
 * loop first runs one key trace (start, then stop: it hooks the keyboard and sends nothing),
 * which loads uiautomation in the agent exactly as a C1 key does, and then takes `count` shots.
 *
 * Passes only when every shot answers a saved path with bytes, and the first and last saved
 * files read back as PNGs. No model, no key, no click: the guest's input is untouched.
 *
 * Entry point and operator steps: `scripts/c1-shot-loop.ts`.
 */
import type { AgentClient } from "../src/win/agent-client.ts";

export const SHOT_LOOP_COUNT = 30;

/** The key the trace watches: F15, which nothing sends. The trace itself sends no input. */
export const SHOT_LOOP_TRACE_VK = 0x7e;

const PNG_MAGIC = "89504e470d0a1a0a";

export type ShotLoopClient = Pick<AgentClient, "ping" | "keyTrace" | "screenshotTo" | "readFile">;

export interface ShotResult {
  n: number;
  ok: boolean;
  bytes?: number;
  /** The agent's error code (or `UNREACHABLE`, `BAD_ANSWER`), with its short message. */
  code?: string;
  message?: string;
}

export interface ShotLoopReport {
  runId: string;
  count: number;
  agentVersion: string | null;
  agentManifest: string | null;
  /** Whether the key trace ran (its focus reading imports uiautomation in the agent). */
  keyTraceRan: boolean;
  shots: ShotResult[];
  ok: number;
  failed: number;
  /** Whether the first and last saved shots read back with the PNG signature. */
  pngReadBack: boolean;
  pass: boolean;
}

/** A guest path the agent's `save_to` check accepts (`agent/myco_agent/ops.py`). */
export function shotLoopPath(runId: string, n: number): string {
  return `C:\\myco\\plan-shots\\${runId}\\shot-${String(n).padStart(2, "0")}.png`;
}

/** A run id of the characters `save_to` allows, from a time. */
export function shotLoopRunId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[^0-9]/g, "")
    .slice(0, 14);
  return `shot-loop-${stamp}`;
}

function failure(error: unknown): { code: string; message: string } {
  const code =
    error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "UNREACHABLE";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

function savedBytes(answer: unknown, path: string): number | null {
  if (answer === null || typeof answer !== "object") return null;
  const { path: saved, bytes } = answer as { path?: unknown; bytes?: unknown };
  return saved === path && typeof bytes === "number" && bytes > 8 ? bytes : null;
}

async function isPng(client: ShotLoopClient, path: string): Promise<boolean> {
  try {
    const data = await client.readFile(path);
    return data.subarray(0, 8).toString("hex") === PNG_MAGIC;
  } catch {
    return false;
  }
}

export async function runShotLoop(
  client: ShotLoopClient,
  options: { runId: string; count?: number },
): Promise<ShotLoopReport> {
  const count = options.count ?? SHOT_LOOP_COUNT;
  const ping = (await client.ping()) as Record<string, unknown>;
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

  let keyTraceRan = false;
  try {
    await client.keyTrace({ phase: "start", vk: SHOT_LOOP_TRACE_VK });
    await client.keyTrace({ phase: "stop" });
    keyTraceRan = true;
  } catch {
    keyTraceRan = false;
  }

  const shots: ShotResult[] = [];
  for (let n = 1; n <= count; n++) {
    const path = shotLoopPath(options.runId, n);
    try {
      const bytes = savedBytes(await client.screenshotTo(path), path);
      shots.push(
        bytes === null
          ? { n, ok: false, code: "BAD_ANSWER", message: "no saved path and size" }
          : { n, ok: true, bytes },
      );
    } catch (error) {
      shots.push({ n, ok: false, ...failure(error) });
    }
  }

  const ok = shots.filter((s) => s.ok).length;
  const pngReadBack =
    count > 0 &&
    (await isPng(client, shotLoopPath(options.runId, 1))) &&
    (await isPng(client, shotLoopPath(options.runId, count)));
  return {
    runId: options.runId,
    count,
    agentVersion: text(ping.agent_version),
    agentManifest: text(ping.agent_manifest),
    keyTraceRan,
    shots,
    ok,
    failed: count - ok,
    pngReadBack,
    pass: count > 0 && ok === count && keyTraceRan && pngReadBack,
  };
}

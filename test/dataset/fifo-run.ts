/**
 * Parent side of the container FIFO tests (#587 item 2). This process creates the child's work
 * directory, runs `fifo-child.ts` with a hard timeout, and removes the directory in `finally`,
 * so a child killed by the timeout (which never runs its own cleanup) leaves nothing behind.
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type FifoMode = "planted" | "swap-fifo" | "swap-file" | "swap-symlink" | "hold";

export interface FifoRun {
  readonly child: SpawnSyncReturns<string>;
  /** The work directory this process made for the child (already removed on return). */
  readonly workDir: string;
  readonly ms: number;
}

export interface FifoRunOptions {
  readonly timeoutMs?: number;
  /** Where the work directory is made (default: the OS temp dir). */
  readonly base?: string;
  /** Extra environment for the child (merged over this process's). */
  readonly env?: Readonly<Record<string, string>>;
}

export function runFifoChild(
  mode: FifoMode,
  name: "records.jsonl" | "manifest.json",
  opts: FifoRunOptions = {},
): FifoRun {
  const workDir = mkdtempSync(join(opts.base ?? tmpdir(), "myco-u-fifo-"));
  const started = Date.now();
  try {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", join(import.meta.dirname, "fifo-child.ts"), workDir, mode, name],
      {
        cwd: join(import.meta.dirname, "..", ".."),
        encoding: "utf8",
        timeout: opts.timeoutMs ?? 8_000,
        killSignal: "SIGKILL",
        env: { ...process.env, ...opts.env },
      },
    );
    return { child, workDir, ms: Date.now() - started };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

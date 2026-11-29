/**
 * #604 F1: the agent's login check, run on EVERY live launch path before any VM reset, guest
 * channel, run directory or trial (`m2-r1-pilot.ts launch` and `plumbing`,
 * `m2-corrections-ab-run.ts launch --stage N` and `stage0`, `m2-hcu-shell-run.ts launch`).
 *
 * `claude auth status` runs under the agent's allowlisted environment, with a timeout. Exit 0
 * within the timeout passes (null); anything else is a code. stdio is ignored, so the CLI's
 * output is never read, kept or printed, and no credential value is ever read here: the check
 * asks only whether the CLI is logged in. A failed check is a harness refusal (exit 3, nothing
 * written), never an agent outcome.
 */
import type { ChildProcess } from "node:child_process";
import { childEnv, type SpawnFn } from "./claude-cli.ts";

export const AUTH_PREFLIGHT_TIMEOUT_MS = 30_000;

/** #604 F1's refusal codes (the only text the auth preflight ever produces). */
export type AuthPreflightCode =
  | "AUTH_PREFLIGHT_NOT_LOGGED_IN"
  | "AUTH_PREFLIGHT_TIMEOUT"
  | "AUTH_PREFLIGHT_SPAWN_FAILED";

export function claudeAuthPreflight(o: {
  readonly spawn: SpawnFn;
  readonly command: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly envAllowlist: readonly string[];
  readonly timeoutMs: number;
}): Promise<AuthPreflightCode | null> {
  return new Promise((done) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: AuthPreflightCode | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(code);
    };
    let child: ChildProcess;
    try {
      child = o.spawn(o.command, ["auth", "status"], {
        env: childEnv(o.env, o.envAllowlist),
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      finish("AUTH_PREFLIGHT_SPAWN_FAILED");
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone: the code below is the answer either way.
      }
      finish("AUTH_PREFLIGHT_TIMEOUT");
    }, o.timeoutMs);
    child.once("error", () => finish("AUTH_PREFLIGHT_SPAWN_FAILED"));
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code === 0 && signal === null ? null : "AUTH_PREFLIGHT_NOT_LOGGED_IN"),
    );
  });
}

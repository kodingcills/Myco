/**
 * The live pilot transport: one headless Claude Code process per attempt, on the subscription.
 *
 * NOT exercised against a real `claude` in this repo's tests: `spawn` is injected, and the
 * tests hand it a fake that checks the argv and environment and returns canned output. Its
 * `capture` is the VM step's host-side read of the guest document (`src/pilot/vm-capture.ts`,
 * `liveVmDriver`); the runner CLIs build it only after every launch precondition holds
 * (`src/pilot/live-launch.ts`).
 *
 * Subscription only (TIF-274): an API-path credential name in the agent's environment
 * allowlist refuses the driver (`apiKeyPathRefusal`), and an `apiKeySource` other than `none`
 * in the CLI's output is an `ApiKeyPathFault` that stops the run (code `api-key`). Credit,
 * billing and quota errors are class `billing` and, like a lost login (`auth`) and the
 * subscription's usage limit (`usage-limit`, its own code, for the lead), stop the run at once
 * with a code: never a back-off or retry loop. Only a transient 429 / 529 / overloaded backs off.
 *
 * What it does, in the order the gated harness requires (`GatedTrialTransport`):
 *  - writes `mcpConfigJson(plan)` to `plan.mcpConfigPath` (the audit pinned the argv to that
 *    path but does not read the file);
 *  - spawns `claude` with exactly `plan.argv` and an environment of allowlisted NAMES only
 *    (`childEnv`): no API key can reach it, and the harness never logs the environment;
 *  - resolves only after the process exited; on the trial deadline it sends SIGTERM, then
 *    SIGKILL after `killGraceMs` if the process is still there, and throws
 *    `HarnessFault("timeout")`;
 *  - reads the final `--output-format json` result and classifies it (`interpretResult`).
 *    Only a clean result (no error flag, subtype `success`, exit 0, no structured error, no
 *    reported `errors[]`) is
 *    the agent's outcome: the claim from the last line of the final message (`DONE` /
 *    `NOT DONE`, anything else is no claim) and the token usage; a clean result with no claim
 *    whose text names the usage quota is `usage-limit` instead. Everything else is a harness
 *    fault, classified from structured fields first (the assistant message's `error` class,
 *    `api_error_status`, the result `subtype`, `is_error`, exit status) and from a tested
 *    text vocabulary only as a fallback; an error the classifier cannot name is
 *    `HarnessFault("error-result")` (re-run in place), never an agent outcome. A failure to
 *    start is `spawn-failed`; unparseable output is `transport-error`.
 *  - reads the `myco-hcu` actuator's state record (#742 round 2, B1; `readActuatorStateFile`)
 *    and the agent's tool calls from the `--verbose` transcript (#742 round 3,
 *    `transcriptToolCalls`) into the report, so the runner can apply the shared loop policy
 *    (`rowClaim`, `gateArmLoopEnd`); no valid record, no message list, or a record that does
 *    not account for every actuator call in the transcript is `transport-error`.
 */
import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AgentLaunchPlan, mcpConfigJson } from "../integrity/launch.ts";
import type { CaptureInput } from "../integrity/vault.ts";
import {
  API_CREDENTIAL_NAMES,
  childEnv,
  HarnessFault,
  interpretResult,
  parseApiDurationMs,
  type SpawnFn,
} from "./claude-cli.ts";
import { GATE_GRANT } from "./config.ts";
import {
  ACTUATOR_GRANTS,
  ACTUATOR_STATE_FILE,
  type ActuatorState,
  parseActuatorState,
  type TranscriptToolCall,
} from "./hcu-actuator.ts";
import { NO_TRANSPORT_PHASES } from "./phase-timing.ts";
import type { AgentReport, AttemptContext, PilotDriver, PilotTransport } from "./runner.ts";

// The classifier and the spawn type live in `claude-cli.ts` (dependency-free, TIF-268: the
// hcu+shell arm imports the very same classifier from there without loading the pilot runner)
// and are re-exported here unchanged, so every existing importer keeps working.
export {
  AUTH_TEXT,
  apiKeySourceProblem,
  BILLING_TEXT,
  CLEAN_RESULT_AUTH_TEXT,
  CLEAN_RESULT_BILLING_TEXT,
  classOfClaimlessCleanResult,
  classOfFailure,
  classOfStatus,
  classOfText,
  classOfUncleanRun,
  interpretResult,
  namesUsageLimit,
  parseClaim,
  parseUsage,
  RATE_LIMIT_TEXT,
  rawApiKeySourceProblem,
  type SpawnFn,
  structuredClass,
  USAGE_LIMIT_TEXT,
  vocabularyForms,
} from "./claude-cli.ts";

export interface ClaudeDriverOptions {
  readonly spawn: SpawnFn;
  /** The `claude` executable. */
  readonly command: string;
  /** The parent environment, read only for the allowlisted names. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly envAllowlist: readonly string[];
  /** Host copy of the saved document after the agent stopped (the VM step supplies it). */
  readonly capture: (ctx: AttemptContext) => Promise<CaptureInput>;
  /** After SIGTERM on the deadline, wait this long, then SIGKILL. Default 10 s. */
  readonly killGraceMs?: number;
  /** The clock for #751's `agentMs` (spawn until exit). Default `Date.now`. */
  readonly now?: () => number;
}

export const DEFAULT_KILL_GRACE_MS = 10_000;

/**
 * Why `claudeDriver` refuses to build: an API-path credential NAME in the agent's environment
 * allowlist, which is the only way one could reach the `claude` process (names only; no value
 * is read). A name in the parent environment is stripped by `childEnv` and refused earlier by
 * the CLI preflight (`subscriptionPreflight`).
 */
export function apiKeyPathRefusal(opts: Pick<ClaudeDriverOptions, "envAllowlist">): string | null {
  const named = API_CREDENTIAL_NAMES.filter((n) => opts.envAllowlist.includes(n));
  if (named.length === 0) return null;
  return `refusing the live driver: API-path credential name(s) ${named.join(", ")} in the agent's environment allowlist; the pilot runs on the Claude subscription only`;
}

/**
 * The actuator's state after the agent stopped (#742 round 2, B1). The actuator writes it
 * before it answers anything and before each action is sent, so a clean run always leaves
 * one. Missing or not a valid record: the harness cannot apply the shared step-budget rule,
 * so the attempt is a harness fault (re-run in place), never an agent outcome.
 */
export function readActuatorStateFile(
  path: string,
  usage: AgentReport["usage"] = null,
): ActuatorState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new HarnessFault("transport-error", "the actuator left no state record", usage);
  }
  const state = parseActuatorState(text);
  if (state === null)
    throw new HarnessFault("transport-error", "the actuator's state record is not valid", usage);
  return state;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Every tool call the agent made, in order (#742 round 3), from the `--verbose` output: the
 * `tool_use` blocks of the assistant messages. A call to one of the actuator's four grants
 * reached the actuator; the gate grant reached the gate; any other name was answered by the
 * CLI itself (round-2 verdict B2) and ends the trial (`gateArmLoopEnd`). Output that is not
 * the message array `--verbose` prints means the harness cannot see the calls: a harness fault
 * (re-run in place), never an agent outcome.
 */
export function transcriptToolCalls(
  stdout: string,
  usage: AgentReport["usage"] = null,
): TranscriptToolCall[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed) || !parsed.some((m) => isObj(m) && m.type === "result"))
    throw new HarnessFault(
      "transport-error",
      "the CLI output is not the --verbose message list; the agent's tool calls cannot be checked",
      usage,
    );
  const calls: TranscriptToolCall[] = [];
  for (const m of parsed) {
    if (!isObj(m) || m.type !== "assistant") continue;
    const content = isObj(m.message) ? m.message.content : undefined;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!isObj(part) || part.type !== "tool_use") continue;
      calls.push(
        typeof part.name === "string" && ACTUATOR_GRANTS.includes(part.name)
          ? "actuator"
          : part.name === GATE_GRANT
            ? "gate"
            : "other",
      );
    }
  }
  return calls;
}

/**
 * The actuator's record must account for exactly the actuator calls the transcript shows
 * (#742 round 3, verdict B1 item 2). Fewer means a write was lost (the end of the trial may be
 * missing from the record) or the CLI dropped a call to a granted actuator tool: the harness
 * cannot tell which, so the attempt is a harness fault, never a row whose claim might count.
 */
export function checkActuatorAccount(
  state: ActuatorState,
  calls: readonly TranscriptToolCall[],
  usage: AgentReport["usage"] = null,
): void {
  const actuatorCalls = calls.filter((c) => c === "actuator").length;
  if (
    state.calls !== actuatorCalls ||
    state.sentAt.some((n) => n > state.calls) ||
    (state.endedAt !== null && state.endedAt > state.calls)
  )
    throw new HarnessFault(
      "transport-error",
      `the actuator's record accounts for ${state.calls} call(s), the transcript shows ${actuatorCalls}`,
      usage,
    );
}

export function claudeDriver(opts: ClaudeDriverOptions): PilotDriver {
  const refusal = apiKeyPathRefusal(opts);
  if (refusal !== null) throw new Error(refusal);
  return {
    simulated: false,
    transport(ctx: AttemptContext): PilotTransport {
      let report: AgentReport | null = null;
      const now = opts.now ?? Date.now;
      // #751, measurement only: the agent process's own time and the model's share of it.
      let agentMs: number | null = null;
      let modelMs: number | null = null;
      return {
        async runAgent(plan: AgentLaunchPlan) {
          writeFileSync(plan.mcpConfigPath, mcpConfigJson(plan));
          // #742 round 2, B1: the actuator's state record (the launch audit pins it next to
          // mcp.json). A stale one is removed first, so only this attempt's actuator can write it.
          const statePath = join(dirname(plan.mcpConfigPath), ACTUATOR_STATE_FILE);
          rmSync(statePath, { force: true });
          const env = childEnv(opts.env, opts.envAllowlist);
          let agentStdout = "";
          const agent = await new Promise<AgentReport>((resolve, reject) => {
            let child: ChildProcess;
            const spawnedAt = now();
            try {
              child = opts.spawn(opts.command, plan.argv, {
                cwd: ctx.trialDir,
                env,
                stdio: ["ignore", "pipe", "pipe"],
              });
            } catch (error) {
              reject(new HarnessFault("spawn-failed", String(error)));
              return;
            }
            let stdout = "";
            let stderr = "";
            let timedOut = false;
            let exited = false;
            let killTimer: ReturnType<typeof setTimeout> | undefined;
            const onAbort = () => {
              timedOut = true;
              child.kill("SIGTERM");
              // A process that ignores SIGTERM must not hang the runner.
              killTimer = setTimeout(() => {
                if (!exited) child.kill("SIGKILL");
              }, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
              killTimer.unref?.();
            };
            if (ctx.signal.aborted) onAbort();
            else ctx.signal.addEventListener("abort", onAbort, { once: true });
            child.stdout?.on("data", (d: Buffer) => {
              stdout += d.toString("utf8");
            });
            child.stderr?.on("data", (d: Buffer) => {
              stderr += d.toString("utf8");
            });
            child.on("error", (error) => {
              exited = true;
              clearTimeout(killTimer);
              ctx.signal.removeEventListener("abort", onAbort);
              reject(new HarnessFault("spawn-failed", error.message));
            });
            child.on("close", (code) => {
              exited = true;
              agentMs = now() - spawnedAt;
              modelMs = parseApiDurationMs(stdout);
              clearTimeout(killTimer);
              ctx.signal.removeEventListener("abort", onAbort);
              writeFileSync(join(ctx.trialDir, "transcript.json"), stdout);
              agentStdout = stdout;
              if (timedOut) {
                reject(
                  new HarnessFault("timeout", "the trial deadline passed; claude was stopped"),
                );
                return;
              }
              try {
                resolve(interpretResult(stdout, stderr, code));
              } catch (error) {
                reject(error);
              }
            });
          });
          const actuator = readActuatorStateFile(statePath, agent.usage);
          const toolCalls = transcriptToolCalls(agentStdout, agent.usage);
          checkActuatorAccount(actuator, toolCalls, agent.usage);
          report = { ...agent, actuator, toolCalls };
        },
        captureAfterStop() {
          return opts.capture(ctx);
        },
        report() {
          if (report === null)
            throw new Error(`${ctx.trialKey}: no agent report (the agent did not finish)`);
          return report;
        },
        phases() {
          return { ...NO_TRANSPORT_PHASES, agentMs, modelMs };
        },
      };
    },
  };
}

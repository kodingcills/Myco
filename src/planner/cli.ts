/**
 * `myco plan run` (capability track V, #1224, slice 3): the operator command that runs a plan
 * through operator approval and then the real gate. An operator CLI, never an agent tool. No
 * model call: a plan comes from a file, or from a recorded model response (`RecordedProposer`).
 *
 *   myco plan run (--plan <file> | --recorded <file> --goal <text>)
 *                 --evidence-root <dir> --run <runId>
 *                 (--agent scripted:<file>
 *                  | --agent real --agent-kind <kind> --model <id> --replay <trace>
 *                  | --agent real --agent-kind <kind> --model <id> --live
 *                    --secrets-file <path> --spend-cap-usd <n> --policy-config <file>
 *                    --guest-vm <dir>)
 *                 (--approve-all | --approvals <file>) --trace <file> [--max-rounds <n>]
 *                 [--parallel <n>] [--first-run] [--events <file>]
 *
 * `--agent real` (#1224, Track V) drives the real-agent adapter (`real-agent.ts`) from a
 * recorded agent trace. It is never a default: without it the scripted agent runs exactly as
 * before. The agent kind and model are named explicitly and must be the ones the trace was
 * recorded with. Replay never makes a live model call and never reads a key.
 *
 * `--live` (slice 5a) swaps the recorded replies for the live model (`live-agent.ts`): the
 * baseline `createPlanner`, its key read from `--secrets-file` only once the plan is approved,
 * every call metered against `--spend-cap-usd`. The desktop comes only through the
 * `PlanRunLive` seam; `planRunMain` called without it refuses `--live` (exit 3).
 *
 * Slice 5b-1 adds the live C1 desktop (`c1-desktop.ts`): with the seam's guest connection,
 * each step acts on the C1 Windows guest, every action judged by a per-step policy guard built
 * from `--policy-config` (required with `--live`; a missing, malformed or array-wrapped config
 * exits 3). Such a run takes Calc done-checks only: a plan with any other step exits 3 once it
 * is loaded, before approval.
 *
 * Slice 5b-2 wires the real guest connection from the shell: `scripts/myco-plan.ts` passes
 * `c1ShellGuest` (`c1-guest.ts`) as the seam's `guest`, never a `desktop`. A guest run needs
 * `--guest-vm <dir>`, the operator's VM folder (`scripts/vssh`, `ssh_config`), checked at the
 * arguments before any input file is read: missing, malformed or array-wrapped exits 3.
 *
 * `--first-run` is the operator's statement that the run directory is as the task set-up left
 * it and was never run: only such a run writes the run directory's first seal (see
 * `sealReferences`). Without it, a plan that reads reference evidence verifies only against a
 * first seal already in the seal store.
 *
 * Order, each stage stopping the command before the next:
 *  1. Arguments (exit 3). Approval is never implicit: without `--approve-all` or
 *     `--approvals` the command refuses before reading anything. The agent script, the
 *     approvals file, the plan file and the recording are read here, so one that cannot be
 *     read is usage on every agent path (#1279), and a bad one is refused before any step runs.
 *  2. The plan: slice 1's `parsePlan` and `validatePlan` (exit 7), or the proposer's
 *     refusal (exit 10). No gate is built and the agent is never called. With `--agent real`,
 *     a trace that names a step the plan does not have is then refused (exit 3, no trace).
 *  3. Operator approval: slice 2's `approvePlan` (exit 6 on a rejection). Nothing is
 *     registered and nothing runs.
 *  4. The run: slice 2's `runPlan` against the real gate (`createGate` over
 *     `fileEvidenceReader(<evidence-root>)`, via `planGate`), one exit code per outcome. A
 *     refused seal (`sealReferences`) stops the run first, before the worker acts (#1266):
 *     exit 2 with a `seal` refusal in the trace.
 *
 * From stage 2 on, the trace document (`myco.planner.run-trace/1`) is printed to stdout and
 * written to `--trace` (which must not exist yet). It holds no timestamp and no host path, so
 * the same plan, approvals, agent script and starting state give a byte-identical file.
 * Messages are fixed text and never quote a path.
 *
 * `myco plan propose` (slice 6, `planProposeMain`) is the one subcommand that calls a model to
 * get a plan: `LiveProposer` (`live-proposer.ts`), its key read from `--secrets-file`, one call
 * metered against `--spend-cap-usd`. Its only output is a `myco.planner.recording/1` file at
 * `--out` and a `myco.planner.propose-result/1` document on stdout; nothing is approved,
 * registered, sealed or run, and `run` is unchanged by it.
 *
 * `myco plan preflight` (`planPreflightMain`) checks the guest end of `run --live` on its own:
 * `--guest-vm` as `run` checks it, then the run's own once-per-run guest set-up through the
 * `PlanRunLive.preflight` seam (`c1ShellGuest(...).preflight`), then the tunnel closed. It reads
 * no key, plan, approvals or policy config, writes nothing on the host, and runs no step. It is
 * not read-only on the guest (#1354): its `agent-deploy` stage stops any running
 * `python.exe -m myco_agent`, copies the deploy helper `C:\Users\myco\guest-deploy.ps1`, and
 * replaces the guest's agent package with this checkout's.
 * Exit 0 ready, 11 when the set-up fails (the stage named), 3 usage.
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PlannerHalt } from "../baseline/hcu-shell-live/planner.ts";
import { isSafeId } from "../gate/api.ts";
import { fileEvidenceReader, type TaskRegistry } from "../gate/gate.ts";
import type { SpawnFn } from "../pilot/claude-cli.ts";
import { loadPolicyConfig } from "../policy/config.ts";
import type { PolicyEffectRecord } from "../policy/guard.ts";
import { type AgentScript, AgentScriptRefused, loadAgentScript, scriptedAgent } from "./agents.ts";
import {
  C1_DONE_CHECK_KINDS,
  type C1AfterSaveShotRecord,
  type C1GuestConnector,
  type C1GuestLog,
  c1DesktopFactory,
  c1PlanRefusal,
  isC1DoneCheckKind,
} from "./c1-desktop.ts";
import { type C1AgentIdentity, type C1GuestPreflight, guestVmProblem } from "./c1-guest.ts";
import { type RunEventsIo, type RunEventsWriter, runEventsWriter } from "./events.ts";
import {
  LIVE_MODEL,
  type LiveClientFactory,
  type LiveDesktopFactory,
  LiveKeyUnavailable,
  type LiveSpend,
  liveBackend,
  openLiveModel,
  parseSpendCapUsd,
} from "./live-agent.ts";
import { LiveProposer, type PlanTextModelFactory } from "./live-proposer.ts";
import { type DoneCheck, duplicateKeyIn, type Plan, parsePlan, validatePlan } from "./plan.ts";
import {
  ProposalRefused,
  type ProposePlanResult,
  proposePlan,
  RECORDING_SCHEMA,
  RecordedProposer,
} from "./propose.ts";
import {
  type AgentDecisionLog,
  type AgentDecisionRecorder,
  type AgentTrace,
  agentDecisionRecorder,
  loadAgentTrace,
  REAL_AGENT_KINDS,
  type RealAgentKind,
  RealAgentRefused,
  realAgent,
  replayBackend,
} from "./real-agent.ts";
import {
  type ApprovalDecision,
  approvePlan,
  type DoneCheckApprover,
  MAX_PARALLEL,
  planGate,
  type RoundTrace,
  type RunObserver,
  type RunOutcome,
  runPlan,
  type StepAgent,
  type StepGate,
} from "./run.ts";
import { agentWriteProblem, sealReferences, sealRefusal } from "./seal.ts";
import {
  MODEL_ROUTE_FLAG_VALUE,
  openSubscriptionModel,
  probeSubscription,
  probeSubscriptionPreflight,
  SUBSCRIPTION_MODEL,
  SUBSCRIPTION_ROUTE,
  type SubscriptionEnv,
  type SubscriptionModel,
  type SubscriptionRouteRecord,
  SubscriptionSeamRefused,
  type SubscriptionWorkdir,
  subscriptionBackend,
  subscriptionEnvRefusal,
  subscriptionSeamProblem,
} from "./subscription-agent.ts";

/** One exit code per outcome; each is distinct. Documented in docs/planner/plan-run.md. */
export const PLAN_RUN_EXIT = {
  ALL_VERIFIED: 0,
  STEP_REFUTED: 1,
  STEP_UNCERTAIN: 2,
  USAGE: 3,
  NO_PROGRESS: 4,
  ROUND_LIMIT: 5,
  APPROVAL_REJECTED: 6,
  PLAN_INVALID: 7,
  AGENT_FAILED: 8,
  FAILED: 9,
  PROPOSAL_REFUSED: 10,
  /**
   * A harness fault halted the run (#1224), never an agent outcome. Either the subscription
   * route's transport halted it: auth, billing, usage quota, an API-key or unknown auth source,
   * a model mismatch, a timeout, a transport or spawn failure, an error result, retries spent
   * on a transient limit, a model refusal, a reply with no decision that may be cut off at the
   * output ceiling, or a model input that could not be built. Or the harness under the agent
   * failed (`PlanHarnessFault`, either route): the C1 guest or desktop set-up, a screenshot, a
   * delivery or a read-back. `myco plan preflight` exits with it for a guest that is not ready.
   */
  HARNESS_HALT: 11,
} as const;

export type PlanRunExitName = keyof typeof PLAN_RUN_EXIT;

export const TRACE_SCHEMA = "myco.planner.run-trace/1";
export const APPROVALS_SCHEMA = "myco.planner.approvals/1";

/** The one message for a command that failed unexpectedly: it quotes nothing. */
export const PLAN_RUN_FAILED_TEXT = "myco plan run: the command failed; nothing is claimed\n";

/**
 * Why `--live` refuses when `planRunMain` is called without the `PlanRunLive` seam: there is
 * no desktop and no guest connection to act on. The shell never reaches this since slice 5b-2
 * (`scripts/myco-plan.ts` passes the real guest connection). The refusal comes as soon as the
 * agent flags are checked, so no input file (the plan, an approvals file, a recorded proposal,
 * the policy config) and no key has been read, and nothing has run.
 */
export const LIVE_DESKTOP_UNAVAILABLE =
  "--live: no desktop or guest connection was handed in; no plan, approvals, proposal, policy config or key was read, and nothing ran";

/**
 * Why `--model-route subscription` refuses when `planRunMain` is called without the
 * `PlanRunLive.subscription` seam: there is no headless Claude Code to spawn. Refused with the
 * agent flags, before any input file is read.
 */
export const SUBSCRIPTION_SPAWN_UNAVAILABLE =
  "--model-route subscription: no headless Claude Code spawn was handed in; no plan, approvals, proposal or policy config was read, and nothing ran";

/**
 * What a run whose seal is refused tells the operator (#1266 N1). It stopped before the worker
 * acted; the run directory now carries the marker, so the way on is a fresh set-up under a new
 * `--run`, never this run directory again with `--first-run`. Fixed text: it quotes no path.
 */
export const SEAL_REFUSED_TEXT =
  "the run directory's seal was refused, so nothing can be verified and no step ran; set the run up afresh under a new --run and run that with --first-run. Do not re-run this run directory with --first-run.";

export const PLAN_RUN_USAGE = `usage:
  myco plan run (--plan <file> | --recorded <file> --goal <text>)
                --evidence-root <dir> --run <runId>
                (--agent scripted:<file>
                 | --agent real --agent-kind <kind> --model <id> --replay <trace>
                 | --agent real --agent-kind <kind> --model ${LIVE_MODEL} --live
                   --secrets-file <path> --spend-cap-usd <n> --policy-config <file>
                   --guest-vm <dir>
                 | --agent real --agent-kind <kind> --model ${SUBSCRIPTION_MODEL} --live
                   --model-route ${MODEL_ROUTE_FLAG_VALUE} --policy-config <file> --guest-vm <dir>)
                (--approve-all | --approvals <file>) --trace <file> [--max-rounds <n>]
                [--parallel <n>] [--first-run] [--events <file>]

Runs a plan through operator approval, then the real gate. Approval is never implicit.
--parallel: max independent ready steps to run concurrently in each round (1..${MAX_PARALLEL},
        default 1). With 1, behaviour and trace are unchanged (one step per round). With n > 1
        (scripted agent only; refused with --live, --agent real --replay, or --events), each
        round runs up to n ready steps at once. A step whose files (gate reads and script
        writes, case-folded) overlap an earlier unverified step in plan order waits for it, so
        each gate read sees the same writes as at --parallel 1. Each round waits for every step
        in it to finish and (unless its agent threw) be decided before the next round starts.
--max-rounds: max rounds (waves) the run may take (default: number of steps). Under --parallel 1
        each round is one step; under --parallel n > 1 a round is one concurrent wave of up to n
        ready steps.
--first-run: the run directory is fresh from set-up; seal its reference files now.
--events: a new file, outside the evidence root, that gets one line per event as the run
        happens (myco.planner.run-events/1), so the run can be followed live.
--agent real: replay a recorded real-agent trace (kind: ${REAL_AGENT_KINDS.join(", ")}); no live call.
--live: drive the live model instead (the key is read from --secrets-file, never env; every
        call is refused before it is made if it could cross --spend-cap-usd, in dollars),
        on the C1 guest, Calc steps only, every action judged by the host policy in
        --policy-config (myco.policy-config/1).
--guest-vm: with --live, the absolute path of the C1 VM folder holding scripts/vssh and
        ssh_config (host myco-win11), as the C1 sweep's ~/VMs/myco-win11. The guest is used
        as it is: never reset. The agent token is read from the guest and kept in memory.
--model-route ${MODEL_ROUTE_FLAG_VALUE}: with --live, drive the model through headless Claude Code
        on the Claude subscription instead of the Messages API: no key is read, and
        --secrets-file and --spend-cap-usd are refused. Refused if an API-key variable is
        set. The run is labelled ${SUBSCRIPTION_ROUTE} and is not like-for-like
        with the C1 API arm. A transport fault halts the run (exit 11).
exit: 0 all verified, 1 step refuted, 2 step uncertain, 3 usage, 4 no progress,
      5 round limit, 6 approval rejected, 7 invalid plan, 8 agent failed, 9 failed,
      10 proposal refused, 11 harness halt (a subscription-route fault, or a --live guest or
      desktop fault such as a guest set-up stage)
`;

export interface PlanRunIO {
  out(text: string): void;
  err(text: string): void;
}

/** Observers for tests: they see every agent call, gate check and registration, and change nothing. */
export interface PlanRunHooks {
  readonly onAgentStep?: (stepId: string) => void;
  readonly onGateCheck?: (stepId: string) => void;
  readonly onRegister?: (taskIds: readonly string[]) => void;
}

/**
 * The live backend's seams (#1224 slices 5a, 5b-1 and 5b-2). `scripts/myco-plan.ts` passes
 * `guest` (the real C1 guest connection) and nothing else; tests pass fakes. They are used only
 * with `--live`; every other run ignores them. Exactly one of `desktop` and `guest` is given.
 */
export interface PlanRunLive {
  /**
   * Slice 5a's model-half seam: a test desktop handed in as is, for any done-check kind. It is
   * not policed and is never the C1 desktop; the shell can never reach it (the entry script
   * fills `guest` only, pinned by test/planner/c1-guest.test.ts).
   */
  readonly desktop?: LiveDesktopFactory;
  /**
   * The C1 guest connection: the real one from the shell (slice 5b-2), a fake in tests. Each
   * step then acts on the policed C1 desktop (`c1DesktopFactory`), Calc done-checks only, and
   * the run needs `--guest-vm`.
   */
  readonly guest?: C1GuestConnector;
  /**
   * #1354: which myco-agent the guest connection met (`c1ShellGuest(...).agentIdentity`), for
   * the trace's `agent.guestAgent`. Read only with `guest`, when the run ends.
   */
  readonly agentIdentity?: () => C1AgentIdentity | null;
  /** Builds the model client from the key read from `--secrets-file`. Default: `liveModelClient`. */
  readonly client?: LiveClientFactory;
  /**
   * `myco plan preflight`'s guest check: the real one from the shell (`c1ShellGuest(...)
   * .preflight`), a fake in tests. Only `preflight` uses it; `run` never calls it.
   */
  readonly preflight?: C1GuestPreflight;
  /**
   * The subscription route's headless Claude Code (#1224): the real `spawn` from the shell, a
   * fake in tests. Used only with `--live --model-route subscription`; without it that route is
   * refused at the arguments. The API route never reads it.
   */
  readonly subscription?: SubscriptionSeam;
}

/**
 * What the subscription route needs to run headless Claude Code. No key: there is none. Of the
 * parent environment only its NAMES (`envNames`, checked by the preflight) and the child
 * allowlist's values (`childEnv`) cross in; anything else in `childEnv` refuses the route.
 */
export interface SubscriptionSeam extends SubscriptionEnv {
  readonly spawn: SpawnFn;
  /** The `claude` executable. */
  readonly command: string;
  /** Each call's working directory: a fresh empty directory, removed after the call. */
  readonly workdir: SubscriptionWorkdir;
  /** Waits before a transient retry. Default: a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Per-call deadline override (default 180 s). */
  readonly callTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const VALUE_FLAGS = [
  "--plan",
  "--recorded",
  "--goal",
  "--evidence-root",
  "--run",
  "--agent",
  "--approvals",
  "--trace",
  "--max-rounds",
  "--parallel",
  "--agent-kind",
  "--model",
  "--replay",
  "--secrets-file",
  "--spend-cap-usd",
  "--policy-config",
  "--guest-vm",
  "--events",
  "--model-route",
];
const BOOL_FLAGS = ["--approve-all", "--first-run", "--live"];
const PREFLIGHT_BOOL_FLAGS = ["--probe-subscription"];

type Source =
  /** The plan file's text, read at the arguments so a file that cannot be read is usage (#1279). */
  | { readonly kind: "plan-file"; readonly text: string }
  | {
      readonly kind: "recorded-proposer";
      readonly proposer: RecordedProposer;
      readonly goal: string;
    };

type ApprovalMode =
  | { readonly kind: "approve-all" }
  | { readonly kind: "approvals-file"; readonly entries: ReadonlyMap<string, ApprovalEntry> };

type ApprovalEntry =
  | { readonly approved: true; readonly doneCheck: unknown }
  | { readonly approved: false; readonly reason: string };

/** Which adapter performs the steps. Built once the registry exists (its write guard). */
type AgentChoice =
  | { readonly kind: "scripted"; readonly script: AgentScript }
  | { readonly kind: "real"; readonly trace: AgentTrace }
  | {
      readonly kind: "live";
      readonly agentKind: RealAgentKind;
      readonly model: string;
      /**
       * The API route (`--live` alone): the secrets file, read only when the live backend opens,
       * after approval and before anything is sealed, and the spend cap. The subscription route
       * (`--model-route subscription`) has neither: it reads no key and meters no spend.
       */
      readonly route:
        | {
            readonly kind: "api-messages";
            readonly secretsFile: string;
            readonly spendCapMicros: number;
          }
        | { readonly kind: "subscription" };
      /** `--policy-config`, absolute; checked once at stage 1, read again by each step's guard. */
      readonly policyConfig: string;
      /** The checked config's digest; empty until it is checked (after the seam refusal). */
      readonly policySha256: string;
      /** `--guest-vm`, absolute; checked before the policy config. Empty on the 5a test desktop. */
      readonly guestVm: string;
    };

interface Invocation {
  readonly source: Source;
  readonly evidenceRoot: string;
  readonly runId: string;
  readonly agent: AgentChoice;
  readonly approval: ApprovalMode;
  readonly traceFile: string;
  /** `--events`, when given: the live events file (`events.ts`), created at its first event. */
  readonly eventsFile: string | undefined;
  readonly maxRounds: number | undefined;
  /** `--parallel`: max ready steps run concurrently per round (1..MAX_PARALLEL, default 1). */
  readonly parallel: number;
  /** `--first-run`: the operator asks for the run directory's first seal. */
  readonly firstRun: boolean;
}

/**
 * True when `path` is `root` or lies under it. Both must already be real paths. Only `..`
 * itself or a leading `..` path segment goes up, so a folder under the root named `..x` or
 * `...` is under it; a `rel` that is absolute (another drive or root) is outside. The same
 * form as `--guest-vm`'s and `--policy-config`'s checks (`c1-guest.ts`, `policy/config.ts`).
 */
function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  const goesUp = rel === ".." || rel.startsWith(`..${sep}`);
  return rel === "" || (!goesUp && !isAbsolute(rel));
}

/**
 * The real path of a folder taken the way the system takes it: the C library's `realpath` on
 * the path exactly as given, so a symlink is followed before any `..` after it goes up. Never
 * `resolve` first, and never Node's JavaScript `realpathSync`, which itself `resolve`s first:
 * both drop `alias/..` as text and name another folder. Throws when it does not exist.
 */
function systemRealPath(path: string): string {
  return realpathSync.native(path);
}

/** The real folder a path's file lands in (`systemRealPath` of its folder part, as given). */
function realFolderOf(path: string): string {
  return systemRealPath(dirname(path));
}

/**
 * `--events`: a new file (never overwritten or extended), not the `--trace` file, in a folder
 * that exists and is outside the evidence root, so the agent being gated can never write it.
 * Returns the refusal, or the path to open: the real folder that was checked plus the name, so
 * what is checked is what is opened.
 */
function eventsFileProblem(
  eventsFile: string,
  traceFile: string,
  evidenceRoot: string,
): { readonly problem: string } | { readonly open: string } {
  if (lstatExists(eventsFile))
    return { problem: "--events already exists; it is never overwritten" };
  const name = basename(eventsFile);
  if (name === "" || name === "." || name === "..")
    return { problem: "--events must name a file in an existing folder" };
  let folder: string;
  let root: string;
  try {
    folder = realFolderOf(eventsFile);
    if (!statSync(folder).isDirectory())
      return { problem: "--events must be in an existing folder" };
    root = systemRealPath(evidenceRoot);
  } catch {
    return { problem: "--events must be in an existing folder" };
  }
  if (sameFileSpelledTwice(name, folder, traceFile))
    return { problem: "--events must not be the --trace file" };
  if (isWithin(folder, root)) return { problem: "--events must be outside the evidence root" };
  return { open: join(folder, name) };
}

/**
 * A file name compared as a case-insensitive, normalising volume (macOS's default) would, or
 * more broadly: upper case then lower case, so letters `toLowerCase` alone leaves apart (`ſ`
 * and `s`, `ß` and `ss`) fold together. Folding too much only refuses a name; never too little.
 */
function foldedName(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/**
 * True when `--events` and `--trace` can name one file through different spellings: a
 * symlinked folder, `..` (after a symlink or not), `.`, or names that differ only in case or
 * Unicode form. The folders are compared by their real identity, each taken as the system takes
 * it (`realFolderOf`), the names case-folded. Two names that differ only in case are refused
 * even on a case-sensitive volume: the operator picks another name, and nothing is ever lost to
 * a volume this check guessed wrong about.
 */
function sameFileSpelledTwice(
  eventsName: string,
  eventsFolder: string,
  traceFile: string,
): boolean {
  if (foldedName(eventsName) !== foldedName(basename(traceFile))) return false;
  let traceFolder: string;
  try {
    traceFolder = realFolderOf(traceFile);
  } catch {
    // No such folder: the trace cannot land in the events file's (existing) folder.
    return false;
  }
  if (traceFolder === eventsFolder) return true;
  try {
    const a = statSync(eventsFolder);
    const b = statSync(traceFolder);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return true;
  }
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

class Usage extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The approvals file (`myco.planner.approvals/1`), strict. An approval names the done-check
 * it approves, verbatim, so approving one plan never approves a changed one:
 *   { "schema": "myco.planner.approvals/1",
 *     "steps": { "<stepId>": { "approved": true, "doneCheck": { ... } }
 *              | { "approved": false, "reason": "<text>" } } }
 */
export function parseApprovals(text: string): ReadonlyMap<string, ApprovalEntry> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Usage("the approvals file is not valid JSON");
  }
  if (duplicateKeyIn(text) !== undefined) throw new Usage("the approvals file repeats a key");
  if (!isPlainObject(raw)) throw new Usage("the approvals file must be an object");
  if (Object.keys(raw).some((key) => key !== "schema" && key !== "steps"))
    throw new Usage("the approvals file has an unknown field");
  if (raw.schema !== APPROVALS_SCHEMA)
    throw new Usage(`the approvals file's schema must be "${APPROVALS_SCHEMA}"`);
  if (!isPlainObject(raw.steps)) throw new Usage("the approvals file's steps must be an object");
  const entries = new Map<string, ApprovalEntry>();
  for (const [id, entry] of Object.entries(raw.steps)) {
    if (!isSafeId(id)) throw new Usage("an approvals step id is not a safe id");
    if (!isPlainObject(entry)) throw new Usage("an approval must be an object");
    const keys = Object.keys(entry).sort().join(",");
    if (entry.approved === true && keys === "approved,doneCheck")
      entries.set(id, { approved: true, doneCheck: entry.doneCheck });
    else if (
      entry.approved === false &&
      keys === "approved,reason" &&
      typeof entry.reason === "string"
    )
      entries.set(id, { approved: false, reason: entry.reason });
    else
      throw new Usage(
        'an approval must be exactly {"approved":true,"doneCheck":...} or {"approved":false,"reason":"..."}',
      );
  }
  return entries;
}

function readText(file: string, what: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    throw new Usage(`${what} could not be read`);
  }
}

/**
 * `--agent scripted:<file>`, or `--agent real` with `--agent-kind` and `--model` and either
 * `--replay <trace>` or `--live --secrets-file <path> --spend-cap-usd <n>`. The real adapter is
 * never chosen without `--agent real`, the live backend never without `--live`, and each flag is
 * refused where it does not belong, so a stray flag never changes what runs. The secrets file
 * is not read here: only its path is kept.
 */
function parseAgentChoice(
  values: ReadonlyMap<string, string>,
  flags: ReadonlySet<string>,
  parallel: number,
): AgentChoice {
  const agentSpec = values.get("--agent");
  if (agentSpec === undefined) throw new Usage("--agent is required");
  const kind = values.get("--agent-kind");
  const model = values.get("--model");
  const replay = values.get("--replay");
  const live = flags.has("--live");
  const secretsFile = values.get("--secrets-file");
  const capText = values.get("--spend-cap-usd");
  const policyConfig = values.get("--policy-config");
  const guestVm = values.get("--guest-vm");
  const routeText = values.get("--model-route");
  // The route is chosen only by this explicit flag, only with --live, and only by its one value.
  if (!live && routeText !== undefined) throw new Usage("--model-route goes only with --live");
  if (routeText !== undefined && routeText !== MODEL_ROUTE_FLAG_VALUE)
    throw new Usage(
      `--model-route must be ${MODEL_ROUTE_FLAG_VALUE}; the API route is --live without --model-route`,
    );
  if (live && routeText === MODEL_ROUTE_FLAG_VALUE) {
    if (agentSpec !== "real") throw new Usage("--live goes only with --agent real");
    if (replay !== undefined) throw new Usage("give one of --live and --replay, not both");
    if (kind === undefined || model === undefined)
      throw new Usage("--agent real --live needs --agent-kind and --model");
    if (!REAL_AGENT_KINDS.includes(kind as RealAgentKind))
      throw new Usage(`--agent-kind must be one of: ${REAL_AGENT_KINDS.join(", ")}`);
    if (model !== SUBSCRIPTION_MODEL)
      throw new Usage(
        `--model-route ${MODEL_ROUTE_FLAG_VALUE} drives only the subscription transport's model: --model ${SUBSCRIPTION_MODEL}`,
      );
    if (secretsFile !== undefined)
      throw new Usage(
        `--model-route ${MODEL_ROUTE_FLAG_VALUE} reads no key: --secrets-file is refused`,
      );
    if (capText !== undefined)
      throw new Usage(
        `--model-route ${MODEL_ROUTE_FLAG_VALUE} meters no per-call spend: --spend-cap-usd is refused`,
      );
    if (policyConfig === undefined)
      throw new Usage("--live needs --policy-config <file>; every live action is policed");
    if (parallel > 1) throw new Usage("--parallel above 1 is not supported with --live yet");
    return {
      kind: "live",
      agentKind: kind as RealAgentKind,
      model,
      route: { kind: "subscription" },
      policyConfig: resolve(policyConfig),
      policySha256: "",
      guestVm: guestVm ?? "",
    };
  }
  if (
    !live &&
    (secretsFile !== undefined ||
      capText !== undefined ||
      policyConfig !== undefined ||
      guestVm !== undefined)
  )
    throw new Usage(
      "--secrets-file, --spend-cap-usd, --policy-config and --guest-vm go only with --live",
    );
  if (live) {
    if (agentSpec !== "real") throw new Usage("--live goes only with --agent real");
    if (replay !== undefined) throw new Usage("give one of --live and --replay, not both");
    if (kind === undefined || model === undefined)
      throw new Usage("--agent real --live needs --agent-kind and --model");
    if (!REAL_AGENT_KINDS.includes(kind as RealAgentKind))
      throw new Usage(`--agent-kind must be one of: ${REAL_AGENT_KINDS.join(", ")}`);
    if (model !== LIVE_MODEL)
      throw new Usage(`--live drives only the baseline planner's model: --model ${LIVE_MODEL}`);
    if (secretsFile === undefined)
      throw new Usage("--live needs --secrets-file <path>; the key is never read from env");
    if (capText === undefined) throw new Usage("--live needs --spend-cap-usd <n>");
    const spendCapMicros = parseSpendCapUsd(capText);
    if (spendCapMicros === undefined)
      throw new Usage(
        "--spend-cap-usd must be a positive dollar amount, at most 999999.999999, like 1 or 0.5",
      );
    if (policyConfig === undefined)
      throw new Usage("--live needs --policy-config <file>; every live action is policed");
    if (parallel > 1) throw new Usage("--parallel above 1 is not supported with --live yet");
    return {
      kind: "live",
      agentKind: kind as RealAgentKind,
      model,
      route: { kind: "api-messages", secretsFile, spendCapMicros },
      policyConfig: resolve(policyConfig),
      policySha256: "",
      // Kept as given; checked (and refused unless absolute) once the seam is known.
      guestVm: guestVm ?? "",
    };
  }
  if (agentSpec === "real") {
    if (kind === undefined || model === undefined || replay === undefined)
      throw new Usage("--agent real needs --agent-kind, --model and --replay (or --live)");
    if (!REAL_AGENT_KINDS.includes(kind as RealAgentKind))
      throw new Usage(`--agent-kind must be one of: ${REAL_AGENT_KINDS.join(", ")}`);
    if (parallel > 1)
      throw new Usage("--parallel above 1 is not supported with --agent real --replay yet");
    let trace: AgentTrace;
    try {
      trace = loadAgentTrace(replay);
    } catch (error) {
      if (error instanceof RealAgentRefused) throw new Usage(error.message);
      throw error;
    }
    if (trace.kind !== kind || trace.model !== model)
      throw new Usage("the agent trace was recorded with another agent kind or model");
    return { kind: "real", trace };
  }
  if (kind !== undefined || model !== undefined || replay !== undefined)
    throw new Usage("--agent-kind, --model and --replay go only with --agent real");
  const colon = agentSpec.indexOf(":");
  if (colon < 0 || agentSpec.slice(0, colon) !== "scripted")
    throw new Usage("--agent must be scripted:<file> or real");
  try {
    return { kind: "scripted", script: loadAgentScript(agentSpec.slice(colon + 1)) };
  } catch (error) {
    if (error instanceof AgentScriptRefused) throw new Usage(error.message);
    throw error;
  }
}

/**
 * `--policy-config`, checked once before anything else is read or run, by the same loader each
 * step's guard uses (`loadPolicyConfig`): an absolute host path outside the evidence root, a
 * regular file of bounded size, exactly the closed `myco.policy-config/1` schema. A missing or
 * unreadable file, a symlink, a directory, a file inside the evidence root, a file that does not
 * parse to that schema (JSON that is not an object, an array-wrapped config, no rules, an
 * unknown field) are each refused: no run starts on a config that would deny everything. A
 * `flagged-screen` rule is refused too, because the live desktop has no screen sensor. Returns
 * the config's sha256. Messages quote no path.
 */
function checkPolicyConfig(path: string, evidenceRoot: string): string {
  const loaded = loadPolicyConfig(path, { agentRoots: [evidenceRoot] });
  if (!loaded.ok) throw new Usage(`--policy-config was refused (${loaded.code})`);
  if (loaded.config === null)
    throw new Usage("--policy-config does not hold a valid myco.policy-config/1 document");
  if (loaded.config.policies.some((rule) => rule.kind === "flagged-screen"))
    throw new Usage(
      "--policy-config declares flagged-screen, and the live desktop has no screen sensor",
    );
  return loaded.sha256;
}

/** Which `PlanRunLive` seam the caller passed: none, the 5a test desktop, or a C1 guest. */
type LiveSeam = "none" | "desktop" | "guest";

/**
 * `seam` says what was handed in for `--live`. With nothing, `--live` is refused as soon as the
 * agent flags are checked, before the approvals file, the recorded proposal, the plan or the
 * key is read. With a guest, `--guest-vm` is required and checked next, still before any input
 * file is read; with the 5a test desktop it is refused.
 */
function parseArgs(
  argv: readonly string[],
  seam: LiveSeam,
  subscription: SubscriptionSeam | undefined,
): Invocation {
  const [command, ...rest] = argv;
  if (command !== "run") throw new Usage("the subcommands are: run, propose, preflight");
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (BOOL_FLAGS.includes(arg)) {
      if (flags.has(arg)) throw new Usage(`${arg} given twice`);
      flags.add(arg);
      continue;
    }
    if (!VALUE_FLAGS.includes(arg)) {
      if (PREFLIGHT_BOOL_FLAGS.includes(arg))
        throw new Usage(`${arg} goes only with myco plan preflight`);
      throw new Usage("an unknown option or argument was given");
    }
    const value = rest[i + 1];
    if (value === undefined || value === "" || value.startsWith("--"))
      throw new Usage(`${arg} needs a value`);
    if (values.has(arg)) throw new Usage(`${arg} given twice`);
    values.set(arg, value);
    i += 1;
  }

  // Approval first: never implicit, so nothing is read without an explicit choice.
  const approveAll = flags.has("--approve-all");
  const approvalsFile = values.get("--approvals");
  if (!approveAll && approvalsFile === undefined)
    throw new Usage(
      "no approval given: pass --approve-all or --approvals <file>; approval is never implicit",
    );
  if (approveAll && approvalsFile !== undefined)
    throw new Usage("give one of --approve-all and --approvals, not both");

  const planFile = values.get("--plan");
  const recorded = values.get("--recorded");
  const goal = values.get("--goal");
  if ((planFile === undefined) === (recorded === undefined))
    throw new Usage("give exactly one plan source: --plan or --recorded");
  if (recorded !== undefined && goal === undefined) throw new Usage("--recorded needs --goal");
  if (planFile !== undefined && goal !== undefined) throw new Usage("--goal goes with --recorded");

  const evidenceRoot = values.get("--evidence-root");
  if (evidenceRoot === undefined) throw new Usage("--evidence-root is required");
  let isDir = false;
  try {
    isDir = statSync(evidenceRoot).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Usage("--evidence-root is not a directory");

  const runId = values.get("--run");
  if (runId === undefined || !isSafeId(runId)) throw new Usage("--run must be a safe id");

  const traceFile = values.get("--trace");
  if (traceFile === undefined) throw new Usage("--trace is required");
  if (existsSync(traceFile)) throw new Usage("--trace already exists; it is never overwritten");

  const parallelText = values.get("--parallel");
  let parallel = 1;
  if (parallelText !== undefined) {
    if (!/^[1-9][0-9]*$/.test(parallelText))
      throw new Usage(`--parallel must be an integer between 1 and ${MAX_PARALLEL}`);
    const parsed = Number(parallelText);
    if (!Number.isSafeInteger(parsed) || parsed > MAX_PARALLEL)
      throw new Usage(`--parallel must be an integer between 1 and ${MAX_PARALLEL}`);
    parallel = parsed;
  }

  const eventsArg = values.get("--events");
  if (parallel > 1 && eventsArg !== undefined)
    throw new Usage("--parallel above 1 cannot be used with --events yet");
  let eventsFile: string | undefined;
  if (eventsArg !== undefined) {
    const checked = eventsFileProblem(eventsArg, traceFile, evidenceRoot);
    if ("problem" in checked) throw new Usage(checked.problem);
    eventsFile = checked.open;
  }

  const maxText = values.get("--max-rounds");
  let maxRounds: number | undefined;
  if (maxText !== undefined) {
    if (!/^[1-9][0-9]{0,5}$/.test(maxText))
      throw new Usage("--max-rounds must be a positive integer");
    maxRounds = Number(maxText);
  }

  let agent = parseAgentChoice(values, flags, parallel);
  if (parallel > 1 && agent.kind !== "scripted")
    throw new Usage("--parallel above 1 is supported only with --agent scripted:<file>");
  // `--live` with nothing to act on: refused before any input file is read.
  if (agent.kind === "live" && seam === "none") throw new Usage(LIVE_DESKTOP_UNAVAILABLE);
  // The subscription route with no headless Claude Code to spawn: refused just as early.
  if (agent.kind === "live" && agent.route.kind === "subscription") {
    if (subscription === undefined) throw new Usage(SUBSCRIPTION_SPAWN_UNAVAILABLE);
    // The transport's preflight, asked now by name, so an API-path variable refuses before any
    // input file is read; the transport asks it again when it is built (stage 4).
    const refusal = subscriptionEnvRefusal(subscription);
    if (refusal !== undefined)
      throw new Usage(`--model-route ${MODEL_ROUTE_FLAG_VALUE} refused: ${refusal}`);
  }
  if (agent.kind === "live" && seam === "desktop" && agent.guestVm !== "")
    throw new Usage("--guest-vm goes only with the C1 guest connection");
  if (agent.kind === "live" && seam === "guest") {
    if (agent.guestVm === "")
      throw new Usage("--live on the C1 guest needs --guest-vm <dir>, the VM folder");
    const problem = guestVmProblem(agent.guestVm, evidenceRoot);
    if (problem !== undefined) throw new Usage(problem);
    agent = { ...agent, guestVm: resolve(agent.guestVm) };
  }
  if (agent.kind === "live")
    agent = { ...agent, policySha256: checkPolicyConfig(agent.policyConfig, evidenceRoot) };

  const approval: ApprovalMode =
    approvalsFile === undefined
      ? { kind: "approve-all" }
      : {
          kind: "approvals-file",
          entries: parseApprovals(readText(approvalsFile, "the approvals file")),
        };

  let source: Source;
  // Read here, at the arguments, like every other input file: a plan file that cannot be read
  // is a usage error (exit 3, no trace) on every agent path, never an unhandled failure (#1279).
  if (planFile !== undefined)
    source = { kind: "plan-file", text: readText(planFile, "the plan file") };
  else {
    let proposer: RecordedProposer;
    try {
      proposer = RecordedProposer.fromFile(recorded as string);
    } catch (error) {
      if (error instanceof ProposalRefused) throw new Usage(`${error.code}: ${error.detail}`);
      throw error;
    }
    source = { kind: "recorded-proposer", proposer, goal: goal as string };
  }

  return {
    source,
    evidenceRoot,
    runId,
    agent,
    approval,
    traceFile,
    eventsFile,
    maxRounds,
    parallel,
    firstRun: flags.has("--first-run"),
  };
}

// ---------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------

/** JSON with object keys sorted at every level: equal values give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlainObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/**
 * The approver for an approvals file: a step with no entry is rejected, a rejection is
 * passed on, and an approval counts only when its done-check equals the proposed one.
 */
export function fileApprover(entries: ReadonlyMap<string, ApprovalEntry>): DoneCheckApprover {
  return {
    review({ stepId, doneCheck }): ApprovalDecision {
      const entry = entries.get(stepId);
      if (entry === undefined)
        return { approved: false, reason: "no approval recorded for this step" };
      if (!entry.approved) return { approved: false, reason: entry.reason };
      if (canonical(entry.doneCheck) !== canonical(doneCheck satisfies DoneCheck))
        return { approved: false, reason: "the approved done-check is not the proposed one" };
      return { approved: true };
    },
  };
}

const APPROVE_ALL: DoneCheckApprover = { review: () => ({ approved: true }) };

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

interface Refusal {
  readonly stage: string;
  readonly code: string;
  readonly at?: string;
  readonly stepId?: string;
  readonly detail: string;
}

interface TraceDocument {
  readonly schema: typeof TRACE_SCHEMA;
  readonly runId: string;
  readonly source: Source["kind"];
  readonly approval: ApprovalMode["kind"];
  /**
   * Only with `--agent real`: the adapter, the agent kind and model, and the mode (`replay`,
   * or `live` with what the spend meter booked against the cap). A scripted run's trace has no
   * such field, and a replayed run's has no `spend`, so both are byte-identical to before.
   */
  readonly agent?:
    | {
        readonly adapter: "real";
        readonly kind: RealAgentKind;
        readonly model: string;
        readonly mode: "replay";
      }
    | {
        readonly adapter: "real";
        readonly kind: RealAgentKind;
        readonly model: string;
        readonly mode: "live";
        readonly spend: LiveSpend;
        /**
         * On the C1 desktop only (slice 5b-1): each step's policy decision log, in the order the
         * steps opened (`myco.policy.log/2`, #1334: each entry also names its action's class and
         * the destructive operations it spent). Closed values only (`PolicyGuard.effectRecord`).
         */
        readonly policy?: readonly PolicyEffectRecord[];
        /**
         * On the C1 desktop only (#1339): each step's guest log, in the same order. Closed
         * values only (`C1GuestLog`): per forwarded action its tool, chord class, delivery, the
         * working copy against its seed and Calc's modified flag.
         */
        readonly guest?: readonly C1GuestLog[];
        /**
         * On the C1 guest only (#1354): which myco-agent the run met, as hashes (`expected` of
         * the agent tree in the run's checkout, `reported` by the guest's agent, `match`); null when the run never
         * reached the guest's set-up.
         */
        readonly guestAgent?: C1AgentIdentity | null;
        /**
         * On the C1 desktop only (#1430): each step's decision log, in the same order
         * (`AgentDecisionLog`): per turn the decision's closed kind, a `type_text`'s length, the
         * `actionSeq` it became (the policy and guest logs' key) and the screenshot it was shown
         * as sha256 and size. Never the reply, the typed text or the image.
         */
        readonly decisions?: readonly AgentDecisionLog[];
        /**
         * On the C1 desktop only (#1430): each screenshot the agent was shown after a Save, kept
         * next to the trace (`C1AfterSaveShotRecord`), with its file relative to the trace's
         * directory.
         */
        readonly afterSaveShots?: readonly C1AfterSaveShotRecord[];
      }
    | {
        /**
         * The subscription route (#1224): labelled with its route and never like-for-like with
         * the C1 API arm. No `spend`: no key, no meter. `subscription` is what the route measured
         * (served models, calls, retries, tokens, the halt), null if it never opened.
         */
        readonly adapter: "real";
        readonly kind: RealAgentKind;
        readonly model: string;
        readonly mode: "live";
        readonly route: typeof SUBSCRIPTION_ROUTE;
        readonly likeForLikeWithC1ApiArm: false;
        readonly subscription: SubscriptionRouteRecord | null;
        readonly policy?: readonly PolicyEffectRecord[];
        readonly guest?: readonly C1GuestLog[];
        readonly guestAgent?: C1AgentIdentity | null;
        readonly decisions?: readonly AgentDecisionLog[];
        readonly afterSaveShots?: readonly C1AfterSaveShotRecord[];
      };
  readonly exit: { readonly code: number; readonly name: PlanRunExitName };
  readonly outcome: RunOutcome | null;
  readonly refusal: Refusal | null;
  readonly verified: readonly string[];
  readonly rounds: readonly RoundTrace[];
}

const OUTCOME_EXIT: Record<RunOutcome["kind"], PlanRunExitName> = {
  ALL_VERIFIED: "ALL_VERIFIED",
  STEP_REFUTED: "STEP_REFUTED",
  STEP_UNCERTAIN: "STEP_UNCERTAIN",
  NO_PROGRESS: "NO_PROGRESS",
  ROUND_LIMIT: "ROUND_LIMIT",
  AGENT_FAILED: "AGENT_FAILED",
  HARNESS_HALT: "HARNESS_HALT",
};

/** The refusal stage of a run halted by a harness fault under the agent (`PlanHarnessFault`). */
export const HARNESS_FAULT_STAGE = "harness";

/** The refusal detail of such a run: fixed text, so no error message, path or secret is kept. */
export const HARNESS_FAULT_TEXT =
  "the harness under the agent failed (see the code); not an agent outcome (CLAUDE.md section 6)";

async function loadPlan(source: Source): Promise<ProposePlanResult> {
  if (source.kind === "recorded-proposer") return proposePlan(source.proposer, source.goal);
  const parsed = parsePlan(source.text);
  if (!parsed.ok)
    return { ok: false, stage: "parse", code: parsed.code, at: parsed.at, detail: parsed.detail };
  const valid = validatePlan(parsed.plan);
  if (!valid.ok)
    return { ok: false, stage: "validate", code: valid.code, at: valid.at, detail: valid.detail };
  return { ok: true, plan: parsed.plan };
}

/**
 * Every path a parsed agent script writes for a step (`RunDeps.writeTargets`). A step the text
 * guard refuses lands nothing in any order (`landWrites` checks every write before it makes
 * one), so it declares none and costs no parallelism.
 */
function scriptWriteTargets(
  script: AgentScript,
  guard: (stepId: string, to: string) => string | undefined,
): (stepId: string) => readonly string[] {
  return (stepId) => {
    const targets = (script.get(stepId)?.writes ?? []).map((write) => write.to);
    return targets.some((to) => guard(stepId, to) !== undefined) ? [] : targets;
  };
}

function observedAgent(agent: StepAgent, hooks: PlanRunHooks): StepAgent {
  return {
    performStep(step) {
      hooks.onAgentStep?.(step.id);
      return agent.performStep(step);
    },
  };
}

function observedGate(gate: StepGate, hooks: PlanRunHooks): StepGate {
  return {
    check(stepId, claim) {
      hooks.onGateCheck?.(stepId);
      return gate.check(stepId, claim);
    },
  };
}

/** The approved plan's step ids in its order (the order `runPlan` takes them in). */
function runOrder(plan: Plan): string[] {
  const valid = validatePlan(plan);
  return valid.ok ? [...valid.order] : plan.steps.map((step) => step.id);
}

/** Each round into the events file, as it happens. The claim stays in the trace only. */
function eventsObserver(events: RunEventsWriter): RunObserver {
  return {
    stepStarted: (round, stepId) => events.emit({ kind: "step-started", round, stepId }),
    roundDecided: ({ round, stepId, verdict, accepted, reasonCodes, unlocked }) =>
      events.emit({
        kind: "step-decided",
        round,
        stepId,
        verdict,
        accepted,
        reasonCodes,
        unlocked,
      }),
  };
}

/**
 * Run the command. Returns the exit code; throws only on an unexpected failure. `propose`
 * (slice 6) goes to `planProposeMain` with `propose`'s seams; `run` never reads them.
 */
export async function planRunMain(
  argv: readonly string[],
  io: PlanRunIO,
  hooks: PlanRunHooks = {},
  live?: PlanRunLive,
  propose?: PlanProposeSeams,
  eventsIo?: RunEventsIo,
): Promise<number> {
  if (argv[0] === "propose") return planProposeMain(argv.slice(1), io, propose);
  if (argv[0] === "preflight")
    return planPreflightMain(argv.slice(1), io, live?.preflight, live?.subscription);
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.out(PLAN_RUN_USAGE);
    return PLAN_RUN_EXIT.USAGE;
  }
  // A seam with both a test desktop and a guest is a caller's bug: refuse it, never pick one.
  if (live !== undefined && (live.desktop === undefined) === (live.guest === undefined))
    throw new Error("PlanRunLive takes exactly one of desktop and guest");
  let inv: Invocation;
  try {
    inv = parseArgs(
      argv,
      live === undefined ? "none" : live.guest !== undefined ? "guest" : "desktop",
      live?.subscription,
    );
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.err(`myco plan run: ${error.message}\n${PLAN_RUN_USAGE}`);
    return PLAN_RUN_EXIT.USAGE;
  }
  // The events file is created at its first event: a run refused before it reaches the gate or
  // writes a trace leaves none.
  const events =
    inv.eventsFile === undefined
      ? undefined
      : runEventsWriter(inv.eventsFile, inv.runId, eventsIo, {
          source: inv.source.kind,
          approval: inv.approval.kind,
        });
  try {
    return await runInvocation(inv, io, hooks, live, events);
  } finally {
    events?.close();
  }
}

/** Stages 2 to 4 of `run`, for a checked invocation. */
async function runInvocation(
  inv: Invocation,
  io: PlanRunIO,
  hooks: PlanRunHooks,
  live: PlanRunLive | undefined,
  events: RunEventsWriter | undefined,
): Promise<number> {
  /** The live backend, once it opens (after approval); its meter is reported in the trace. */
  let backend: ReturnType<typeof liveBackend> | undefined;
  /** The subscription route's backend, once it opens (after approval); its record is traced. */
  let subBackend: ReturnType<typeof subscriptionBackend> | undefined;
  /** The C1 desktop's per-step policy logs, once it is built (slice 5b-1). */
  let policyRecords: (() => readonly PolicyEffectRecord[]) | undefined;
  /** The C1 desktop's per-step guest logs, once it is built (#1339). */
  let guestRecords: (() => readonly C1GuestLog[]) | undefined;
  /** #1354: which myco-agent the guest connection met, as `{ guestAgent }` for the trace. */
  const guestAgent = (): { guestAgent?: C1AgentIdentity | null } =>
    guestRecords === undefined || live?.agentIdentity === undefined
      ? {}
      : { guestAgent: live.agentIdentity() };
  /** #1430: on the C1 desktop, each step's decision log and the screenshots kept after a Save. */
  let decisions: AgentDecisionRecorder | undefined;
  let afterSaveShots: (() => readonly C1AfterSaveShotRecord[]) | undefined;
  const decisionTrace = (): {
    decisions?: readonly AgentDecisionLog[];
    afterSaveShots?: readonly C1AfterSaveShotRecord[];
  } =>
    decisions === undefined || afterSaveShots === undefined
      ? {}
      : { decisions: decisions.logs(), afterSaveShots: afterSaveShots() };

  const finish = (
    name: PlanRunExitName,
    rest: Pick<TraceDocument, "outcome" | "refusal" | "verified" | "rounds">,
  ): number => {
    const doc: TraceDocument = {
      schema: TRACE_SCHEMA,
      runId: inv.runId,
      source: inv.source.kind,
      approval: inv.approval.kind,
      ...(inv.agent.kind === "real"
        ? {
            agent: {
              adapter: "real",
              kind: inv.agent.trace.kind,
              model: inv.agent.trace.model,
              mode: "replay",
            },
          }
        : {}),
      ...(inv.agent.kind === "live" && inv.agent.route.kind === "api-messages"
        ? {
            agent: {
              adapter: "real",
              kind: inv.agent.agentKind,
              model: inv.agent.model,
              mode: "live",
              spend: backend?.spend() ?? {
                capMicros: inv.agent.route.spendCapMicros,
                spentMicros: 0,
              },
              ...(policyRecords === undefined ? {} : { policy: policyRecords() }),
              ...(guestRecords === undefined ? {} : { guest: guestRecords() }),
              ...guestAgent(),
              ...decisionTrace(),
            },
          }
        : {}),
      ...(inv.agent.kind === "live" && inv.agent.route.kind === "subscription"
        ? {
            agent: {
              adapter: "real",
              kind: inv.agent.agentKind,
              model: inv.agent.model,
              mode: "live",
              route: SUBSCRIPTION_ROUTE,
              likeForLikeWithC1ApiArm: false,
              subscription: subBackend?.record() ?? null,
              ...(policyRecords === undefined ? {} : { policy: policyRecords() }),
              ...(guestRecords === undefined ? {} : { guest: guestRecords() }),
              ...guestAgent(),
              ...decisionTrace(),
            },
          }
        : {}),
      exit: { code: PLAN_RUN_EXIT[name], name },
      ...rest,
    };
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    writeFileSync(inv.traceFile, text, { flag: "wx" });
    // After the trace: a follower that sees run-ended can read it.
    if (events !== undefined) {
      events.emit({
        kind: "run-ended",
        exit: doc.exit,
        outcome: doc.outcome,
        refusal: doc.refusal,
        verified: doc.verified,
      });
      const stopped = events.stoppedAt();
      if (stopped !== undefined)
        io.err(
          `myco plan run: the events file stopped at seq ${stopped}; the trace is the record\n`,
        );
    }
    io.out(text);
    io.err(`myco plan run: ${name} (exit ${PLAN_RUN_EXIT[name]})\n`);
    if (inv.agent.kind === "live" && inv.agent.route.kind === "subscription") {
      const served = subBackend?.record().servedModels ?? [];
      io.err(
        `myco plan run: model route ${SUBSCRIPTION_ROUTE}, model ${served.length === 0 ? `${inv.agent.model} (no call served)` : served.join(", ")}; not like-for-like with the C1 API arm\n`,
      );
    }
    return PLAN_RUN_EXIT[name];
  };
  const refused = (name: PlanRunExitName, refusal: Refusal) =>
    finish(name, { outcome: null, refusal, verified: [], rounds: [] });

  // Stage 2: the plan. Nothing is registered, no gate is built, the agent is not called.
  const loaded = await loadPlan(inv.source);
  if (!loaded.ok)
    return refused(loaded.stage === "propose" ? "PROPOSAL_REFUSED" : "PLAN_INVALID", {
      stage: loaded.stage,
      code: loaded.code,
      at: loaded.at,
      detail: loaded.detail,
    });
  const plan: Plan = loaded.plan;

  // A real-agent trace recorded for another plan is a bad invocation (exit 3, no trace
  // written, nothing registered or run), as a bad trace file is at stage 1. A plan step the
  // trace lacks is not refused here: it ends the run AGENT_FAILED only if that step runs.
  if (inv.agent.kind === "real") {
    const stepIds = new Set(plan.steps.map((step) => step.id));
    if ([...inv.agent.trace.steps.keys()].some((id) => !stepIds.has(id))) {
      io.err(
        `myco plan run: the agent trace names a step this plan does not have\n${PLAN_RUN_USAGE}`,
      );
      return PLAN_RUN_EXIT.USAGE;
    }
  }

  // The C1 guest runs Calc done-checks only (#1224 slice 5b-1, ruling 1). A live plan with any
  // other step is a bad invocation (exit 3, no trace), refused before approval: no key is read,
  // nothing is registered, and the guest is never opened.
  if (inv.agent.kind === "live" && live?.guest !== undefined) {
    const other = plan.steps.find((step) => !isC1DoneCheckKind(step.doneCheck.family));
    if (other !== undefined) {
      io.err(
        `myco plan run: --live drives the C1 guest, which runs Calc done-checks only (${C1_DONE_CHECK_KINDS.join(", ")}); step "${other.id}" is ${other.doneCheck.family}\n${PLAN_RUN_USAGE}`,
      );
      return PLAN_RUN_EXIT.USAGE;
    }
    // Round 2 (B1, N1): every name the guest opens must name exactly itself on Windows, and no
    // step may save over another step's sealed fixture there. Refused here, before approval.
    const names = c1PlanRefusal(inv.runId, plan.steps);
    if (names !== undefined) {
      io.err(`myco plan run: --live on the C1 guest: ${names}\n${PLAN_RUN_USAGE}`);
      return PLAN_RUN_EXIT.USAGE;
    }
  }

  // Stage 3: operator approval. A rejection registers nothing and runs nothing.
  if (inv.approval.kind === "approvals-file") {
    const stepIds = new Set(plan.steps.map((step) => step.id));
    const stray = [...inv.approval.entries.keys()].filter((id) => !stepIds.has(id)).sort();
    if (stray.length > 0)
      return refused("APPROVAL_REJECTED", {
        stage: "approve",
        code: "APPROVALS_FOR_ANOTHER_PLAN",
        stepId: stray[0] as string,
        detail: "the approvals file names a step this plan does not have",
      });
  }
  const approver =
    inv.approval.kind === "approve-all" ? APPROVE_ALL : fileApprover(inv.approval.entries);
  const approval = await approvePlan(plan, approver);
  if (!approval.ok)
    return refused(approval.code === "PLAN_INVALID" ? "PLAN_INVALID" : "APPROVAL_REJECTED", {
      stage: "approve",
      code: approval.code,
      ...(approval.stepId === undefined ? {} : { stepId: approval.stepId }),
      detail: approval.detail,
    });

  // Stage 4: the run, against the real gate over the evidence root. The reference files are
  // sealed before the agent acts, and the agent may not write them or another step's files.
  // The live backend opens here, at the point of use: the key is read from the secrets file
  // only now, after approval and before anything is registered or sealed. A secrets file that
  // cannot be read or holds no key is a bad invocation (exit 3, no trace): there is no fallback.
  // The subscription route reads no key: its transport's preflight runs here instead, and an
  // API-path variable named in the environment refuses the same way (exit 3, no trace).
  if (inv.agent.kind === "live" && live !== undefined) {
    const route = inv.agent.route;
    let client: ReturnType<typeof openLiveModel> | undefined;
    let subscription: SubscriptionModel | undefined;
    if (route.kind === "api-messages") {
      try {
        client = openLiveModel(route.secretsFile, live.client);
      } catch (error) {
        if (!(error instanceof LiveKeyUnavailable)) throw error;
        io.err(`myco plan run: ${error.message}\n${PLAN_RUN_USAGE}`);
        return PLAN_RUN_EXIT.USAGE;
      }
    } else {
      const seam = live.subscription;
      if (seam === undefined) throw new Error("the subscription seam was checked at the arguments");
      try {
        subscription = openSubscriptionModel({
          spawn: seam.spawn,
          command: seam.command,
          envNames: seam.envNames,
          childEnv: seam.childEnv,
          workdir: seam.workdir,
          ...(seam.sleep === undefined ? {} : { sleep: seam.sleep }),
        });
      } catch (error) {
        if (!(error instanceof PlannerHalt) && !(error instanceof SubscriptionSeamRefused))
          throw error;
        io.err(
          `myco plan run: --model-route subscription refused: ${error.message}\n${PLAN_RUN_USAGE}`,
        );
        return PLAN_RUN_EXIT.USAGE;
      }
    }
    let desktop: LiveDesktopFactory;
    if (live.guest !== undefined) {
      // Slice 5b-1: the policed C1 desktop, its watch list and scope from the approved registry.
      const c1 = c1DesktopFactory({
        tasks: approval.tasks,
        evidenceRoot: inv.evidenceRoot,
        runId: inv.runId,
        policyConfig: inv.agent.policyConfig,
        policySha256: inv.agent.policySha256,
        guestVm: inv.agent.guestVm,
        connect: live.guest,
        // #1430: next to the trace, so the operator finds what the agent saw after each Save.
        afterSaveShotDir: `${resolve(inv.traceFile)}.after-save`,
      });
      desktop = c1.desktop;
      policyRecords = c1.records;
      guestRecords = c1.guestRecords;
      afterSaveShots = c1.afterSaveShots;
      decisions = agentDecisionRecorder();
    } else if (live.desktop !== undefined) desktop = live.desktop;
    else throw new Error("PlanRunLive takes exactly one of desktop and guest");
    if (route.kind === "api-messages" && client !== undefined)
      backend = liveBackend({
        kind: inv.agent.agentKind,
        model: inv.agent.model,
        client,
        desktop,
        spendCapMicros: route.spendCapMicros,
      });
    else if (subscription !== undefined)
      subBackend = subscriptionBackend({
        kind: inv.agent.agentKind,
        model: inv.agent.model,
        client: subscription,
        desktop,
      });
  }

  const tasks: TaskRegistry = approval.tasks;
  hooks.onRegister?.([...tasks.keys()].sort());
  const reader = fileEvidenceReader(inv.evidenceRoot);
  // Tied to the run directory's first seal in the seal store, outside the evidence root, so a
  // retry on the same run directory never takes a seed an earlier worker changed (B2-R3).
  // Only `--first-run` writes that first seal; a run without it never falls through to one.
  const references = await sealReferences(tasks, reader, inv.runId, {
    evidenceRoot: inv.evidenceRoot,
    firstRun: inv.firstRun,
  });
  // A refused seal verifies nothing, so the run stops here, before the worker acts (#1266 N1).
  // Its worker would otherwise act on a run directory no later run can trust: it could forge a
  // reference file and remove the marker, and a later `--first-run` would seal the forgery.
  const sealRefused = sealRefusal(references);
  if (sealRefused !== undefined) {
    io.err(`myco plan run: ${SEAL_REFUSED_TEXT}\n`);
    return refused("STEP_UNCERTAIN", {
      stage: "seal",
      code: sealRefused.code,
      detail: sealRefused.detail,
    });
  }
  const guard = (stepId: string, to: string) => agentWriteProblem(tasks, stepId, to);
  // Every adapter lands its writes through `landWrites` under the same guard; none seals.
  let agent: StepAgent;
  if (inv.agent.kind === "live") {
    const opened = inv.agent.route.kind === "subscription" ? subBackend : backend;
    if (opened === undefined) throw new Error("the live backend did not open");
    agent = realAgent(opened, inv.evidenceRoot, inv.runId, {
      guard,
      ...(decisions === undefined ? {} : { decisions }),
    });
  } else if (inv.agent.kind === "real")
    agent = realAgent(replayBackend(inv.agent.trace), inv.evidenceRoot, inv.runId, { guard });
  else agent = scriptedAgent(inv.agent.script, inv.evidenceRoot, inv.runId, { guard });
  const gate = planGate({ tasks, reader, runId: inv.runId, references });
  events?.emit({ kind: "plan-approved", steps: runOrder(approval.plan) });
  const run = await runPlan(approval.plan, {
    agent: observedAgent(agent, hooks),
    gate: observedGate(gate, hooks),
    maxRounds: inv.maxRounds ?? approval.plan.steps.length,
    parallel: inv.parallel,
    // The scripted agent's writes are known before the run: hand them to the scheduler, so a
    // write outside the step's registered files (one nested under another step's file, say) is
    // ordered like a gate read under --parallel n > 1. Unused at --parallel 1.
    ...(inv.agent.kind === "scripted"
      ? { writeTargets: scriptWriteTargets(inv.agent.script, guard) }
      : {}),
    runId: inv.runId,
    ...(events === undefined ? {} : { observer: eventsObserver(events) }),
  });
  // A subscription-route halt ends the step by throwing, which `runPlan` records as
  // AGENT_FAILED. It is a harness fault, never an agent outcome (CLAUDE.md section 6): the run
  // exits HARNESS_HALT with no outcome, the halt as its refusal, and the rounds before it.
  // Checked first: a halted model makes no further call, so no later fault can follow it.
  const halt = subBackend?.halted();
  if (halt !== undefined)
    return finish("HARNESS_HALT", {
      outcome: null,
      refusal: {
        stage: "model-route",
        code: halt.code,
        ...(run.outcome.kind === "AGENT_FAILED" ? { stepId: run.outcome.stepId } : {}),
        detail: halt.message,
      },
      verified: run.verified,
      rounds: run.trace,
    });
  // A harness fault under the agent (`PlanHarnessFault`: the guest or desktop set-up, a
  // screenshot, a delivery, a read-back) is never an agent outcome either: HARNESS_HALT, no
  // outcome, its closed code as the refusal, fixed detail text, and the rounds before it.
  if (run.outcome.kind === "HARNESS_HALT")
    return finish("HARNESS_HALT", {
      outcome: null,
      refusal: {
        stage: HARNESS_FAULT_STAGE,
        code: run.outcome.code,
        stepId: run.outcome.stepId,
        detail: HARNESS_FAULT_TEXT,
      },
      verified: run.verified,
      rounds: run.trace,
    });
  return finish(OUTCOME_EXIT[run.outcome.kind], {
    outcome: run.outcome,
    refusal: null,
    verified: run.verified,
    rounds: run.trace,
  });
}

// ---------------------------------------------------------------------------
// myco plan propose (slice 6)
// ---------------------------------------------------------------------------

export const PROPOSE_RESULT_SCHEMA = "myco.planner.propose-result/1";

/** `propose`'s exit codes: the same numbers as `run`'s for the same meaning. */
export const PLAN_PROPOSE_EXIT = {
  PROPOSED: 0,
  USAGE: PLAN_RUN_EXIT.USAGE,
  PLAN_INVALID: PLAN_RUN_EXIT.PLAN_INVALID,
  PROPOSAL_REFUSED: PLAN_RUN_EXIT.PROPOSAL_REFUSED,
} as const;

export type PlanProposeExitName = keyof typeof PLAN_PROPOSE_EXIT;

export const PLAN_PROPOSE_USAGE = `usage:
  myco plan propose --goal <text> --out <file> --model ${LIVE_MODEL}
                    --secrets-file <path> --spend-cap-usd <n>

Asks the live model, once, for a plan for the goal and writes its raw reply to --out as a
myco.planner.recording/1 file (--out must not exist; it is never overwritten). Nothing is
approved, registered or run: run it with myco plan run --recorded <out> --goal <same text>.
The key is read from --secrets-file, never env; the call is refused before it is made if it
could cross --spend-cap-usd, in dollars. No retry, no fallback.
exit: 0 proposed, 3 usage, 7 invalid plan (the recording is still written), 9 failed,
      10 proposal refused
`;

/** Test seams for `propose`. The shell passes none: the client is `createPlanTextModel`. */
export interface PlanProposeSeams {
  readonly client?: PlanTextModelFactory;
}

const PROPOSE_FLAGS = ["--goal", "--out", "--model", "--secrets-file", "--spend-cap-usd"];

interface ProposeInvocation {
  readonly goal: string;
  readonly out: string;
  readonly secretsFile: string;
  readonly spendCapMicros: number;
}

/** Every flag required, once each; `run`'s flags refused; `--out` must not exist. Reads nothing. */
function parseProposeArgs(argv: readonly string[]): ProposeInvocation {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!PROPOSE_FLAGS.includes(arg)) {
      if (VALUE_FLAGS.includes(arg) || BOOL_FLAGS.includes(arg))
        throw new Usage(`${arg} goes only with myco plan run`);
      if (PREFLIGHT_BOOL_FLAGS.includes(arg))
        throw new Usage(`${arg} goes only with myco plan preflight`);
      throw new Usage("an unknown option or argument was given");
    }
    const value = argv[i + 1];
    if (value === undefined || value === "" || value.startsWith("--"))
      throw new Usage(`${arg} needs a value`);
    if (values.has(arg)) throw new Usage(`${arg} given twice`);
    values.set(arg, value);
    i += 1;
  }
  const missing = PROPOSE_FLAGS.find((flag) => !values.has(flag));
  if (missing !== undefined) throw new Usage(`${missing} is required`);
  const goal = values.get("--goal") as string;
  if (goal.trim() === "") throw new Usage("--goal must not be blank");
  if (values.get("--model") !== LIVE_MODEL)
    throw new Usage(`propose calls only the baseline planner's model: --model ${LIVE_MODEL}`);
  const spendCapMicros = parseSpendCapUsd(values.get("--spend-cap-usd") as string);
  if (spendCapMicros === undefined)
    throw new Usage(
      "--spend-cap-usd must be a positive dollar amount, at most 999999.999999, like 1 or 0.5",
    );
  const out = values.get("--out") as string;
  let exists = true;
  try {
    lstatSync(out);
  } catch {
    exists = false;
  }
  if (exists) throw new Usage("--out already exists; it is never overwritten");
  let parentIsDir = false;
  try {
    parentIsDir = statSync(dirname(resolve(out))).isDirectory();
  } catch {
    parentIsDir = false;
  }
  if (!parentIsDir) throw new Usage("--out's folder is not a directory");
  return { goal, out, secretsFile: values.get("--secrets-file") as string, spendCapMicros };
}

/**
 * `myco plan propose`: arguments (exit 3), the key from `--secrets-file` (exit 3, no request),
 * one metered model call (exit 10 on a refusal), the raw reply written to `--out` exclusively,
 * then `parsePlan` and `validatePlan` over the written recording (exit 7, recording kept, or
 * 0). Prints one `myco.planner.propose-result/1` document from the call on. Nothing is
 * approved, registered, sealed or run.
 */
export async function planProposeMain(
  argv: readonly string[],
  io: PlanRunIO,
  seams: PlanProposeSeams = {},
): Promise<number> {
  const usage = (message: string): number => {
    io.err(`myco plan propose: ${message}\n${PLAN_PROPOSE_USAGE}`);
    return PLAN_PROPOSE_EXIT.USAGE;
  };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.out(PLAN_PROPOSE_USAGE);
    return PLAN_PROPOSE_EXIT.USAGE;
  }
  let inv: ProposeInvocation;
  try {
    inv = parseProposeArgs(argv);
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    return usage(error.message);
  }
  let proposer: LiveProposer;
  try {
    proposer = new LiveProposer({
      secretsFile: inv.secretsFile,
      spendCapMicros: inv.spendCapMicros,
      ...(seams.client === undefined ? {} : { client: seams.client }),
    });
  } catch (error) {
    if (!(error instanceof LiveKeyUnavailable)) throw error;
    return usage(error.message);
  }
  const finish = (
    name: PlanProposeExitName,
    refusal: { stage: string; code: string; detail: string } | null,
    steps: number | null,
  ): number => {
    const doc = {
      schema: PROPOSE_RESULT_SCHEMA,
      exit: { code: PLAN_PROPOSE_EXIT[name], name },
      refusal: refusal === null ? null : { stage: refusal.stage, code: refusal.code },
      steps,
      spend: proposer.spend(),
    };
    io.out(`${JSON.stringify(doc, null, 2)}\n`);
    if (refusal !== null) io.err(`myco plan propose: ${refusal.code}: ${refusal.detail}\n`);
    io.err(`myco plan propose: ${name} (exit ${PLAN_PROPOSE_EXIT[name]})\n`);
    return PLAN_PROPOSE_EXIT[name];
  };

  let reply: string;
  try {
    reply = await proposer.propose(inv.goal);
  } catch (error) {
    if (!(error instanceof ProposalRefused)) throw error;
    return finish(
      "PROPOSAL_REFUSED",
      { stage: "propose", code: error.code, detail: error.detail },
      null,
    );
  }
  // The raw reply, byte for byte, in a recording `plan run --recorded` replays. Created
  // exclusively: a path that appeared during the call is left as it is (exit 3).
  const recordingText = `${JSON.stringify({ schema: RECORDING_SCHEMA, goal: inv.goal, response: reply }, null, 2)}\n`;
  try {
    writeFileSync(inv.out, recordingText, { flag: "wx" });
  } catch {
    const { spentMicros } = proposer.spend();
    return usage(
      `--out could not be created (it is never overwritten); the call was made and booked ${spentMicros} microdollars`,
    );
  }
  // Checked through the written recording, so the verdict is the one `plan run --recorded` gives.
  const checked = await proposePlan(new RecordedProposer(recordingText), inv.goal);
  if (!checked.ok) return finish("PLAN_INVALID", checked, null);
  return finish("PROPOSED", null, checked.plan.steps.length);
}

// ---------------------------------------------------------------------------
// myco plan preflight
// ---------------------------------------------------------------------------

export const PREFLIGHT_RESULT_SCHEMA = "myco.planner.preflight-result/1";

/**
 * `preflight`'s exit codes: the same numbers as `run`'s for the same meaning. A guest whose
 * set-up fails here is one on which `run --live` would halt its first step `HARNESS_HALT`
 * (`guest-setup-<stage>`): a guest that is not ready is a harness fault, never an agent outcome
 * (CLAUDE.md section 6), and no agent runs in a preflight at all.
 */
export const PLAN_PREFLIGHT_EXIT = {
  READY: 0,
  USAGE: PLAN_RUN_EXIT.USAGE,
  GUEST_NOT_READY: PLAN_RUN_EXIT.HARNESS_HALT,
  SUBSCRIPTION_NOT_READY: PLAN_RUN_EXIT.HARNESS_HALT,
} as const;

export type PlanPreflightExitName = keyof typeof PLAN_PREFLIGHT_EXIT;

export const PLAN_PREFLIGHT_USAGE = `usage:
  myco plan preflight --guest-vm <dir> --evidence-root <dir> [--probe-subscription]

Checks the C1 guest for myco plan run --live without running a step: --guest-vm as run
checks it, then run's own guest set-up (the Cua driver, the myco-agent in this checkout deployed
and started in Session 1, the agent token read and kept in memory, the ssh tunnel, the agent
ping, the agent's manifest hash checked against this checkout's), then the tunnel closed. No key,
plan, approvals or policy config is read; nothing is staged and no Calc is launched. Without
--probe-subscription, no model call is made.
--probe-subscription: opt-in; also checks the parent environment for API-key variables by name
        and makes one headless Claude Code subscription probe call verifying apiKeySource "none"
        and served model ${SUBSCRIPTION_MODEL} (exit 11 with a closed halt code on any fault).
It is not read-only on the guest. The deploy stops any running myco-agent and writes two things: the
deploy helper C:\\Users\\myco\\guest-deploy.ps1 and the agent package
C:\\Program Files\\Myco\\agent\\myco_agent (the old package removed first, and its folder
created if it is missing). It writes no token,
installs no wheels and registers no task. The agent start, unchanged, runs through
run-interactive.ps1, which registers a scheduled task (myco-agent) to launch the agent. The VM
is never reset. Prints one myco.planner.preflight-result/1
document, with both agent hashes.
exit: 0 ready, 3 usage, 9 failed, 11 guest or subscription not ready (a harness fault; the
      failed stage or subscription halt code is named)
`;

const PREFLIGHT_FLAGS = ["--guest-vm", "--evidence-root"];

/** Both flags required, once each; optional `--probe-subscription`; every `run` and `propose` flag refused. Reads no file. */
function parsePreflightArgs(argv: readonly string[]): {
  guestVm: string;
  probeSubscription: boolean;
} {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (PREFLIGHT_BOOL_FLAGS.includes(arg)) {
      if (flags.has(arg)) throw new Usage(`${arg} given twice`);
      flags.add(arg);
      continue;
    }
    if (!PREFLIGHT_FLAGS.includes(arg)) {
      if (VALUE_FLAGS.includes(arg) || BOOL_FLAGS.includes(arg) || PROPOSE_FLAGS.includes(arg))
        throw new Usage(`${arg} does not go with myco plan preflight`);
      throw new Usage("an unknown option or argument was given");
    }
    const value = argv[i + 1];
    if (value === undefined || value === "" || value.startsWith("--"))
      throw new Usage(`${arg} needs a value`);
    if (values.has(arg)) throw new Usage(`${arg} given twice`);
    values.set(arg, value);
    i += 1;
  }
  const missing = PREFLIGHT_FLAGS.find((flag) => !values.has(flag));
  if (missing !== undefined) throw new Usage(`${missing} is required`);
  const evidenceRoot = values.get("--evidence-root") as string;
  let isDir = false;
  try {
    isDir = statSync(evidenceRoot).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Usage("--evidence-root is not a directory");
  const guestVm = values.get("--guest-vm") as string;
  const problem = guestVmProblem(guestVm, evidenceRoot);
  if (problem !== undefined) throw new Usage(problem);
  return { guestVm: resolve(guestVm), probeSubscription: flags.has("--probe-subscription") };
}

/**
 * `myco plan preflight`: arguments (exit 3, no guest call), then the seam's guest check. When
 * `--probe-subscription` is passed (#1321 item 3), also checks the parent environment by name
 * and performs one headless Claude Code subscription probe call verifying `apiKeySource: "none"`
 * and served model `SUBSCRIPTION_MODEL`. Prints one `myco.planner.preflight-result/1` document:
 * closed fields only, never quoting an error, an env value, a path, reply text or the agent token.
 */
export async function planPreflightMain(
  argv: readonly string[],
  io: PlanRunIO,
  preflight: C1GuestPreflight | undefined,
  subscription?: SubscriptionSeam,
): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.out(PLAN_PREFLIGHT_USAGE);
    return PLAN_PREFLIGHT_EXIT.USAGE;
  }
  let guestVm: string;
  let probeSubscriptionFlag: boolean;
  try {
    if (preflight === undefined)
      throw new Usage("no guest connection was handed in; nothing was checked");
    ({ guestVm, probeSubscription: probeSubscriptionFlag } = parsePreflightArgs(argv));
    if (probeSubscriptionFlag) {
      if (subscription === undefined)
        throw new Usage(
          "--probe-subscription: no headless Claude Code spawn was handed in; nothing was checked",
        );
      const shape = subscriptionSeamProblem(subscription);
      if (shape !== undefined) throw new Usage(`--probe-subscription refused: ${shape}`);
    }
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.err(`myco plan preflight: ${error.message}\n${PLAN_PREFLIGHT_USAGE}`);
    return PLAN_PREFLIGHT_EXIT.USAGE;
  }
  if (!probeSubscriptionFlag) {
    const report = await preflight(guestVm);
    const name: PlanPreflightExitName = report.failed === null ? "READY" : "GUEST_NOT_READY";
    const code = PLAN_PREFLIGHT_EXIT[name];
    const doc = {
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code, name },
      passed: [...report.passed],
      failed: report.failed,
      // #1354: which myco-agent the guest runs, as hashes (null if the run's tree could not be read).
      agent: report.agent,
    };
    io.out(`${JSON.stringify(doc, null, 2)}\n`);
    io.err(
      report.failed === null
        ? `myco plan preflight: ${name} (exit ${code})\n`
        : `myco plan preflight: ${name} at ${report.failed} (exit ${code})\n`,
    );
    return code;
  }
  const subSeam = subscription as SubscriptionSeam;
  const envFailure = probeSubscriptionPreflight(subSeam.envNames);
  if (envFailure !== null) {
    const name: PlanPreflightExitName = "SUBSCRIPTION_NOT_READY";
    const code = PLAN_PREFLIGHT_EXIT[name];
    const doc = {
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code, name },
      passed: [] as string[],
      failed: "subscription-probe",
      agent: null,
      subscription: envFailure,
    };
    io.out(`${JSON.stringify(doc, null, 2)}\n`);
    io.err(
      `myco plan preflight: ${name} at subscription-probe (${envFailure.haltCode}) (exit ${code})\n`,
    );
    return code;
  }
  const report = await preflight(guestVm);
  if (report.failed !== null) {
    const name: PlanPreflightExitName = "GUEST_NOT_READY";
    const code = PLAN_PREFLIGHT_EXIT[name];
    const doc = {
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code, name },
      passed: [...report.passed],
      failed: report.failed,
      agent: report.agent,
      subscription: null,
    };
    io.out(`${JSON.stringify(doc, null, 2)}\n`);
    io.err(`myco plan preflight: ${name} at ${report.failed} (exit ${code})\n`);
    return code;
  }
  const probe = await probeSubscription({
    spawn: subSeam.spawn,
    command: subSeam.command,
    envNames: subSeam.envNames,
    childEnv: subSeam.childEnv,
    workdir: subSeam.workdir,
    ...(subSeam.callTimeoutMs === undefined ? {} : { callTimeoutMs: subSeam.callTimeoutMs }),
  });
  const name: PlanPreflightExitName = probe.ok ? "READY" : "SUBSCRIPTION_NOT_READY";
  const code = PLAN_PREFLIGHT_EXIT[name];
  const doc = {
    schema: PREFLIGHT_RESULT_SCHEMA,
    exit: { code, name },
    passed: probe.ok ? [...report.passed, "subscription-probe"] : [...report.passed],
    failed: probe.ok ? null : "subscription-probe",
    agent: report.agent,
    subscription: probe,
  };
  io.out(`${JSON.stringify(doc, null, 2)}\n`);
  io.err(
    probe.ok
      ? `myco plan preflight: ${name} (exit ${code})\n`
      : `myco plan preflight: ${name} at subscription-probe (${probe.haltCode}) (exit ${code})\n`,
  );
  return code;
}

/**
 * The process entry: never rejects; an unexpected failure is exit 9 with fixed text.
 * `scripts/myco-plan.ts` passes `{ guest }`, the real C1 guest connection (slice 5b-2).
 */
export async function planRunProcess(
  argv: readonly string[],
  proc: {
    exitCode?: number | string | undefined;
    stdout: NodeJS.WritableStream;
    stderr: NodeJS.WritableStream;
  },
  live?: PlanRunLive,
): Promise<void> {
  try {
    proc.exitCode = await planRunMain(
      argv,
      {
        out: (text) => proc.stdout.write(text),
        err: (text) => proc.stderr.write(text),
      },
      {},
      live,
    );
  } catch {
    try {
      proc.stderr.write(PLAN_RUN_FAILED_TEXT);
    } catch {
      // Nothing left to report to.
    }
    proc.exitCode = PLAN_RUN_EXIT.FAILED;
  }
}

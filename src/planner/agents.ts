/**
 * Agent adapters for `myco plan run` (capability track V, #1224, slice 3). No model call.
 *
 * The one adapter shipped is `scripted`: a JSON script that says, per step id, which fixture
 * files to copy into the run's persisted state and what to claim. It acts on the environment
 * the way a scripted worker would and it always reports a claim, but the claim decides
 * nothing: the gate reads the state the script left. It is how an operator rehearses a plan
 * end to end against fixture state, and how the tests drive the command.
 *
 * Script file (`myco.planner.agent-script/1`), strict: no unknown field, no repeated key.
 *
 *   { "schema": "myco.planner.agent-script/1",
 *     "steps": { "<stepId>": { "claim": "done",
 *                              "writes": [ { "to": "<state path>", "from": "<fixture path>" } ] } } }
 *
 * `to` is relative to `<evidenceRoot>/<runId>/`; `from` is relative to the script file's own
 * directory. Both are relative paths of safe segments (`isSafeId`: no `..`, no absolute
 * path). Fixture bytes are read when the script is loaded, so a missing fixture is refused
 * before any step runs. The agent is told only a step's id and instruction (slice 2's split);
 * asked for a step the script does not have, it throws, and the run ends AGENT_FAILED.
 */
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isSafeId } from "../gate/api.ts";
import { duplicateKeyIn } from "./plan.ts";
import { type AgentReport, type AgentStep, PlanHarnessFault, type StepAgent } from "./run.ts";

/**
 * The harness fault of a host filesystem error while checking or landing writes (`lstatSync`,
 * `mkdirSync`, `writeFileSync`, `renameSync`: a full disk, EACCES, EIO, a landing temporary
 * already present). A refusal by the guard or the disk check (`runPathProblem`), and an error
 * the worker's own path caused (`WORKER_PATH_ERRNOS`), stay the worker's.
 */
export const HOST_LANDING_IO = "host-landing-io";

/**
 * The filesystem errors that come from the path the worker chose, not from the host: a
 * component of the path is a file (ENOTDIR), or the path or a name in it is too long for the
 * host (ENAMETOOLONG). Every other error while checking or landing a write is the host's
 * (CLAUDE.md section 6), except ENOENT at the disk check, where it only means "not there yet".
 */
const WORKER_PATH_ERRNOS: ReadonlySet<string> = new Set(["ENOTDIR", "ENAMETOOLONG"]);

/** Why a write's path is the worker's problem, for a filesystem error it caused. */
export const WORKER_PATH_PROBLEM = "a write's path cannot exist on this host";

function errnoOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** A filesystem error the worker's path caused (`WORKER_PATH_ERRNOS`). */
function isWorkerPathError(error: unknown): boolean {
  const code = errnoOf(error);
  return code !== undefined && WORKER_PATH_ERRNOS.has(code);
}

export const AGENT_SCRIPT_SCHEMA = "myco.planner.agent-script/1";

/** The adapters `--agent <kind>:<file>` accepts. */
export const AGENT_ADAPTER_KINDS = ["scripted"] as const;

/** A script, or an agent built from one, that cannot be used. The message quotes no path. */
export class AgentScriptRefused extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "AgentScriptRefused";
  }
}

interface ScriptedWrite {
  readonly to: string;
  readonly bytes: Uint8Array;
}

interface ScriptedStep {
  readonly claim: string;
  readonly writes: readonly ScriptedWrite[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyFields(value: Record<string, unknown>, allowed: readonly string[], what: string) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new AgentScriptRefused(`${what} has an unknown field`);
}

/** A relative path of safe segments: never absolute, never `..`, never empty. */
export function isSafeRelative(path: unknown): path is string {
  return typeof path === "string" && path.split("/").every((segment) => isSafeId(segment));
}

/**
 * Parse a script's text. `readFixture` resolves a `from` path (already checked safe) to its
 * bytes; `scriptedAgentFromFile` reads it relative to the script file.
 */
export function parseAgentScript(
  text: string,
  readFixture: (from: string) => Uint8Array,
): ReadonlyMap<string, ScriptedStep> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AgentScriptRefused("the agent script is not valid JSON");
  }
  if (duplicateKeyIn(text) !== undefined)
    throw new AgentScriptRefused("the agent script repeats a key");
  if (!isPlainObject(raw)) throw new AgentScriptRefused("the agent script must be an object");
  onlyFields(raw, ["schema", "steps"], "the agent script");
  if (raw.schema !== AGENT_SCRIPT_SCHEMA)
    throw new AgentScriptRefused(`the agent script's schema must be "${AGENT_SCRIPT_SCHEMA}"`);
  if (!isPlainObject(raw.steps)) throw new AgentScriptRefused("steps must be an object");
  const steps = new Map<string, ScriptedStep>();
  for (const [id, entry] of Object.entries(raw.steps)) {
    if (!isSafeId(id)) throw new AgentScriptRefused("a script step id is not a safe id");
    if (!isPlainObject(entry)) throw new AgentScriptRefused("a script step must be an object");
    onlyFields(entry, ["claim", "writes"], "a script step");
    if (typeof entry.claim !== "string")
      throw new AgentScriptRefused("a script step's claim must be a string");
    if (!Array.isArray(entry.writes))
      throw new AgentScriptRefused("a script step's writes must be an array");
    const writes = entry.writes.map((write): ScriptedWrite => {
      if (!isPlainObject(write)) throw new AgentScriptRefused("a write must be an object");
      onlyFields(write, ["to", "from"], "a write");
      if (!isSafeRelative(write.to) || !isSafeRelative(write.from))
        throw new AgentScriptRefused("a write's to and from must be safe relative paths");
      let bytes: Uint8Array;
      try {
        bytes = readFixture(write.from);
      } catch {
        throw new AgentScriptRefused("a fixture named by the agent script could not be read");
      }
      return { to: write.to, bytes };
    });
    steps.set(id, { claim: entry.claim, writes });
  }
  return steps;
}

export interface RecordingAgent extends StepAgent {
  /** The step ids the agent was asked to perform, in order. */
  readonly calls: readonly string[];
}

/** A parsed agent script: per step id, what to write and what to claim. */
export type AgentScript = ReadonlyMap<string, ScriptedStep>;

export interface ScriptedAgentOptions {
  /**
   * Why the worker performing `stepId` may not write `to`, or undefined. Every write of a step
   * is checked before any of them is made, by this text guard and by `runPathProblem` on the
   * disk (always, guard or not); one refusal makes the step throw with nothing written.
   * `myco plan run` builds it from the approved registry (`agentWriteProblem`).
   */
  readonly guard?: (stepId: string, to: string) => string | undefined;
}

// ---------------------------------------------------------------------------
// Landing a worker's writes (shared by every adapter)
// ---------------------------------------------------------------------------

/** One file a worker saves: `to` relative to the run directory, and its bytes. */
export interface WorkerWrite {
  readonly to: string;
  readonly bytes: Uint8Array;
}

/**
 * Why writing `to` (already a safe relative path) under `runDir` could land anywhere other than
 * the directory entry the path names, or undefined. The text guard (`agentWriteProblem`)
 * decides on the path's TEXT; this decides on the disk, so a link cannot make an allowed text
 * reach a guarded file.
 *
 * Refused: any component under the run directory that is a symbolic link, wherever it points
 * (an intermediate directory, the final file, a dangling link); a final component that exists
 * and is not a regular file (renaming over it would fail after other files had landed); and
 * any component that cannot be inspected because of the path itself (`WORKER_PATH_ERRNOS`: a
 * component that is a file, a name too long). A component that does not exist yet is fine: the
 * landing creates real directories and a regular file there. Any other error inspecting a
 * component (EIO, EACCES, ...) is the host's: it throws `PlanHarnessFault` (`HOST_LANDING_IO`),
 * never a refusal, and the error's text is dropped.
 *
 * Why refuse every link rather than resolve it and compare the target with the protected set:
 * a refusal needs no knowledge of where a link points, so a link retargeted later, a target
 * spelled in other letter case on a case-insensitive disk, or a target outside every protected
 * path list can never slip through. The run directory itself may be a link; only components
 * under it are inspected.
 */
export function runPathProblem(runDir: string, to: string): string | undefined {
  const segments = to.split("/");
  let at = runDir;
  for (const [i, segment] of segments.entries()) {
    at = join(at, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(at);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return undefined;
      if (isWorkerPathError(error)) return "a path under the run directory could not be inspected";
      throw new PlanHarnessFault(HOST_LANDING_IO);
    }
    if (stat.isSymbolicLink())
      return "the worker may not write through a symbolic link in the run directory";
    // A parent that is not a directory needs no check here: creating it fails, and the
    // landing removes what it staged.
    if (i === segments.length - 1 && !stat.isFile())
      return "a write's target exists and is not a regular file";
  }
  return undefined;
}

let staged = 0;

/**
 * Land one action's (or one scripted step's) writes under `runDir`, all or nothing on a
 * refusal: every write is checked first (a safe relative path, `guard`, `runPathProblem`, and
 * no write inside another write of the same batch), and one problem throws `refuse(problem)`
 * with nothing written. Each file is then written to a fresh temporary entry beside its target
 * and renamed over it, so a target hard-linked to another file (a seed, say) is replaced, never
 * written through. A write that fails removes the temporaries already made, so a failure
 * before the renames lands nothing either; a rename that fails removes the temporaries not yet
 * renamed (the renames before it have landed). Those removals are best-effort: a removal that
 * fails too never replaces the classification below.
 *
 * A failure while staging or renaming is classified by its errno: one the worker's path
 * caused (`WORKER_PATH_ERRNOS`) throws `refuse(WORKER_PATH_PROBLEM)`; any other is the host's
 * and throws `PlanHarnessFault` (`HOST_LANDING_IO`), so the run halts `HARNESS_HALT`. The raw
 * error never leaves this function.
 */
export function landWrites(
  runDir: string,
  stepId: string,
  writes: readonly WorkerWrite[],
  guard: ((stepId: string, to: string) => string | undefined) | undefined,
  refuse: (detail: string) => Error,
): void {
  for (const write of writes) {
    if (!isSafeRelative(write.to)) throw refuse("a write's target is not a safe relative path");
    const problem = guard?.(stepId, write.to) ?? runPathProblem(runDir, write.to);
    if (problem !== undefined) throw refuse(problem);
  }
  const folded = writes.map((write) => write.to.toLowerCase());
  for (const a of folded)
    if (folded.some((b) => b.startsWith(`${a}/`)))
      throw refuse("one write's target is inside another write's target");
  // From here on a failure is the host filesystem's unless the worker's path caused it
  // (`WORKER_PATH_ERRNOS`): a harness fault (CLAUDE.md section 6), its error text dropped.
  const temps: [temp: string, target: string][] = [];
  try {
    for (const write of writes) {
      const target = join(runDir, ...write.to.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      staged += 1;
      const temp = join(dirname(target), `.myco-landing-${process.pid}-${staged}`);
      writeFileSync(temp, write.bytes, { flag: "wx" });
      temps.push([temp, target]);
    }
  } catch (error) {
    removeBestEffort(temps.map(([temp]) => temp));
    throw landingFailure(error, refuse);
  }
  let renamed = 0;
  try {
    for (const [temp, target] of temps) {
      renameSync(temp, target);
      renamed += 1;
    }
  } catch (error) {
    removeBestEffort(temps.slice(renamed).map(([temp]) => temp));
    throw landingFailure(error, refuse);
  }
}

/** The error a failed landing throws: the worker's refusal for its own path, else the host's fault. */
function landingFailure(error: unknown, refuse: (detail: string) => Error): Error {
  return isWorkerPathError(error)
    ? refuse(WORKER_PATH_PROBLEM)
    : new PlanHarnessFault(HOST_LANDING_IO);
}

/** Remove each path, ignoring every failure: a removal never decides how a landing ends. */
function removeBestEffort(paths: readonly string[]): void {
  for (const path of paths) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Best-effort: the landing's own failure is what the run reports.
    }
  }
}

/** A `StepAgent` that performs a parsed script against `<evidenceRoot>/<runId>/`. */
export function scriptedAgent(
  steps: AgentScript,
  evidenceRoot: string,
  runId: string,
  options: ScriptedAgentOptions = {},
): RecordingAgent {
  if (!isSafeId(runId)) throw new AgentScriptRefused("the run id is not a safe id");
  const calls: string[] = [];
  return {
    calls,
    performStep(step: AgentStep): AgentReport {
      calls.push(step.id);
      const entry = steps.get(step.id);
      if (entry === undefined) throw new AgentScriptRefused("the agent script has no such step");
      landWrites(
        join(evidenceRoot, runId),
        step.id,
        entry.writes,
        options.guard,
        (detail) => new AgentScriptRefused(detail),
      );
      return { claim: entry.claim };
    },
  };
}

/** Load a script file; fixture paths resolve against the script file's directory. */
export function loadAgentScript(scriptFile: string): AgentScript {
  let text: string;
  try {
    text = readFileSync(scriptFile, "utf8");
  } catch {
    throw new AgentScriptRefused("the agent script could not be read");
  }
  const base = dirname(scriptFile);
  return parseAgentScript(text, (from) => readFileSync(join(base, ...from.split("/"))));
}

/** `loadAgentScript`, then `scriptedAgent`. */
export function scriptedAgentFromFile(
  scriptFile: string,
  evidenceRoot: string,
  runId: string,
  options: ScriptedAgentOptions = {},
): RecordingAgent {
  return scriptedAgent(loadAgentScript(scriptFile), evidenceRoot, runId, options);
}

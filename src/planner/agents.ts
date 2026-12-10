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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isSafeId } from "../gate/api.ts";
import { duplicateKeyIn } from "./plan.ts";
import type { AgentReport, AgentStep, StepAgent } from "./run.ts";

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
   * is checked before any of them is made; one refusal makes the step throw with nothing
   * written. `myco plan run` builds it from the approved registry (`agentWriteProblem`).
   */
  readonly guard?: (stepId: string, to: string) => string | undefined;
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
      for (const write of entry.writes) {
        const problem = options.guard?.(step.id, write.to);
        if (problem !== undefined) throw new AgentScriptRefused(problem);
      }
      for (const write of entry.writes) {
        const target = join(evidenceRoot, runId, ...write.to.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, write.bytes);
      }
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

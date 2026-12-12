/**
 * #1311 part A: `myco plan run --events <file>` writes the run's events while it runs, so an
 * operator (and the `#/plan` view, part B) can follow a running plan live. Every run here is
 * scripted against the real gate over a temp evidence root: no model, no network, no VM.
 *
 * The test reads the events file from inside the run, at the agent and gate hooks, so it sees
 * exactly what a follower would see at that moment: each step's `step-started` before the step
 * is decided, no `step-decided` before the gate is asked, and `run-ended` only after the trace
 * exists. An interrupted run has no `run-ended`; a write that fails stops the file at that
 * `seq`, never leaving a gap or a made-up end.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLAN_RUN_EXIT, type PlanRunHooks, planRunMain } from "../../src/planner/cli.ts";
import { RUN_EVENTS_SCHEMA, runEventsWriter } from "../../src/planner/events.ts";

const REPO = join(import.meta.dirname, "..", "..");
const FIX = join(import.meta.dirname, "fixtures", "plan-run");
const EXAMPLES = join(REPO, "examples", "planner");
const RUN_ID = "run-1";
const DIAMOND_ORDER = ["root", "m-right", "z-left", "sink"];

process.env.MYCO_PLANNER_SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-events-seals-"));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seededRoot(steps: readonly string[] = DIAMOND_ORDER): string {
  const root = tempDir("myco-plan-events-evidence-");
  mkdirSync(join(root, RUN_ID));
  for (const id of steps)
    copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
  return root;
}

const outPath = (name: string) => join(tempDir("myco-plan-events-out-"), name);

type Event = Record<string, unknown> & { seq: number; kind: string; runId: string };

/** The events written so far. Each line must be whole JSON; a torn line fails the test. */
function readEvents(path: string): Event[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  if (text === "") return [];
  expect(text.endsWith("\n")).toBe(true);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as Event);
}

const kindsOf = (events: readonly Event[]) =>
  events.map((e) => (e.stepId === undefined ? e.kind : `${e.kind}:${e.stepId}`));

interface Moment {
  readonly at: string;
  readonly kinds: string[];
}

/** Run the CLI, reading the events file at every agent and gate hook (mid-run). */
async function follow(argv: readonly string[], failAt?: string) {
  const events = flagValue(argv, "--events");
  const moments: Moment[] = [];
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => {
      moments.push({ at: `agent:${id}`, kinds: kindsOf(readEvents(events)) });
      if (id === failAt) throw new Error("the agent failed");
    },
    onGateCheck: (id) => {
      moments.push({ at: `gate:${id}`, kinds: kindsOf(readEvents(events)) });
    },
  };
  let out = "";
  let err = "";
  const code = await planRunMain(argv, { out: (t) => (out += t), err: (t) => (err += t) }, hooks);
  return { code, out, err, moments };
}

function args(over: Record<string, string | null> = {}): string[] {
  const base: Record<string, string | null> = {
    "--plan": join(FIX, "diamond.plan.json"),
    "--evidence-root": seededRoot(),
    "--run": RUN_ID,
    "--agent": `scripted:${join(FIX, "agent-right.json")}`,
    "--approve-all": "",
    "--trace": outPath("trace.json"),
    "--events": outPath("events.jsonl"),
    ...over,
  };
  const out = ["run"];
  for (const [flag, value] of Object.entries(base)) {
    if (value === null) continue;
    out.push(flag);
    if (value !== "") out.push(value);
  }
  return out;
}

const flagValue = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1] as string;
const readTrace = (argv: readonly string[]) =>
  JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8"));

/** Every follower-visible prefix: seq from 0, no gap, every line about this run. */
function expectWellFormed(events: readonly Event[], runId = RUN_ID) {
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  for (const e of events) expect(e.runId).toBe(runId);
  expect(events[0]).toMatchObject({ schema: RUN_EVENTS_SCHEMA, kind: "run-started" });
}

/** The decided events must say exactly what the trace's rounds say. */
function expectDecidedMatchTrace(events: readonly Event[], trace: { rounds: unknown[] }) {
  const decided = events
    .filter((e) => e.kind === "step-decided")
    .map(({ round, stepId, verdict, accepted, reasonCodes, unlocked }) => ({
      round,
      stepId,
      verdict,
      accepted,
      reasonCodes,
      unlocked,
    }));
  expect(decided).toEqual(
    trace.rounds.map((r) => {
      const { claim: _claim, ...rest } = r as Record<string, unknown>;
      return rest;
    }),
  );
}

describe("#1311 A: the events file follows a running plan, in order, while it runs", () => {
  it("a run starts, each step is started before it is decided, and it ends ALL_VERIFIED", async () => {
    const argv = args();
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    // What a follower saw at each moment of the run, not only after it ended.
    expect(r.moments).toEqual([
      { at: "agent:root", kinds: ["run-started", "plan-approved", "step-started:root"] },
      { at: "gate:root", kinds: ["run-started", "plan-approved", "step-started:root"] },
      {
        at: "agent:m-right",
        kinds: [
          "run-started",
          "plan-approved",
          "step-started:root",
          "step-decided:root",
          "step-started:m-right",
        ],
      },
      {
        at: "gate:m-right",
        kinds: [
          "run-started",
          "plan-approved",
          "step-started:root",
          "step-decided:root",
          "step-started:m-right",
        ],
      },
      {
        at: "agent:z-left",
        kinds: [
          "run-started",
          "plan-approved",
          "step-started:root",
          "step-decided:root",
          "step-started:m-right",
          "step-decided:m-right",
          "step-started:z-left",
        ],
      },
      {
        at: "gate:z-left",
        kinds: [
          "run-started",
          "plan-approved",
          "step-started:root",
          "step-decided:root",
          "step-started:m-right",
          "step-decided:m-right",
          "step-started:z-left",
        ],
      },
      {
        at: "agent:sink",
        kinds: [
          "run-started",
          "plan-approved",
          "step-started:root",
          "step-decided:root",
          "step-started:m-right",
          "step-decided:m-right",
          "step-started:z-left",
          "step-decided:z-left",
          "step-started:sink",
        ],
      },
      {
        at: "gate:sink",
        kinds: [
          "run-started",
          "plan-approved",
          "step-started:root",
          "step-decided:root",
          "step-started:m-right",
          "step-decided:m-right",
          "step-started:z-left",
          "step-decided:z-left",
          "step-started:sink",
        ],
      },
    ]);

    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(kindsOf(events).at(-1)).toBe("run-ended");
    const trace = readTrace(argv);
    expectDecidedMatchTrace(events, trace);
    expect(events[1]).toMatchObject({ kind: "plan-approved", steps: DIAMOND_ORDER });
    for (const e of events.filter((x) => x.kind === "step-decided"))
      expect(e).toMatchObject({ verdict: "verified", accepted: true, unlocked: true });
    expect(events.at(-1)).toMatchObject({
      kind: "run-ended",
      exit: { code: 0, name: "ALL_VERIFIED" },
      outcome: { kind: "ALL_VERIFIED" },
      refusal: null,
      verified: DIAMOND_ORDER,
    });
  });

  it("the documented example plan (examples/planner) is followed the same way", async () => {
    const root = tempDir("myco-plan-events-example-");
    const argv = args({
      "--plan": join(EXAMPLES, "plan.json"),
      "--agent": `scripted:${join(EXAMPLES, "agent.json")}`,
      "--evidence-root": root,
      "--run": "example",
    });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events, "example");
    expect(kindsOf(events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:milk",
      "step-decided:milk",
      "step-started:bread",
      "step-decided:bread",
      "step-started:eggs",
      "step-decided:eggs",
      "run-ended",
    ]);
    const trace = readTrace(argv);
    expectDecidedMatchTrace(events, trace);
    expect(events[1]).toMatchObject({ kind: "plan-approved", steps: trace.verified });
    // Each step was announced before the agent acted on it.
    for (const m of r.moments.filter((x) => x.at.startsWith("agent:")))
      expect(m.kinds.at(-1)).toBe(`step-started:${m.at.slice("agent:".length)}`);
  });

  it("a step refuted: the decided event says refuted, never verified, and the run ends STEP_REFUTED", async () => {
    const argv = args({ "--agent": `scripted:${join(FIX, "agent-claim-only-m-right.json")}` });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(kindsOf(events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:root",
      "step-decided:root",
      "step-started:m-right",
      "step-decided:m-right",
      "run-ended",
    ]);
    expectDecidedMatchTrace(events, readTrace(argv));
    expect(events[5]).toMatchObject({
      stepId: "m-right",
      verdict: "refuted",
      accepted: false,
      unlocked: false,
    });
    expect(events.at(-1)).toMatchObject({
      exit: { code: 1, name: "STEP_REFUTED" },
      outcome: { kind: "STEP_REFUTED", stepId: "m-right" },
      verified: ["root"],
    });
  });

  it("refuted, then retried on the same run directory with a new events file: the retry ends ALL_VERIFIED and the first file is unchanged", async () => {
    const first = args({ "--agent": `scripted:${join(FIX, "agent-claim-only-m-right.json")}` });
    expect((await follow(first)).code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    const firstBytes = readFileSync(flagValue(first, "--events"));

    const retry = args({
      "--evidence-root": flagValue(first, "--evidence-root"),
      "--trace": outPath("trace.json"),
      "--events": outPath("events.jsonl"),
    });
    expect((await follow(retry)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readFileSync(flagValue(first, "--events")).equals(firstBytes)).toBe(true);
    const events = readEvents(flagValue(retry, "--events"));
    expectWellFormed(events);
    expect(events.at(-1)).toMatchObject({ kind: "run-ended", exit: { name: "ALL_VERIFIED" } });
    expectDecidedMatchTrace(events, readTrace(retry));

    // The same --events path again is refused: an events file is never overwritten or extended.
    const again = args({
      "--evidence-root": flagValue(first, "--evidence-root"),
      "--events": flagValue(first, "--events"),
    });
    expect((await follow(again)).code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(readFileSync(flagValue(first, "--events")).equals(firstBytes)).toBe(true);
  });

  it("interrupted mid-run: where a kill lands, the file holds whole lines up to the running step, no run-ended and no trace", async () => {
    const argv = args();
    const trace = flagValue(argv, "--trace");
    const events = flagValue(argv, "--events");
    let atKill: { events: Event[]; traceExists: boolean } | undefined;
    await planRunMain(
      argv,
      { out: () => {}, err: () => {} },
      {
        onAgentStep: (id) => {
          // Every line is fsynced before the agent acts: this is what a process killed now leaves.
          if (id === "m-right")
            atKill = { events: readEvents(events), traceExists: existsSync(trace) };
        },
      },
    );
    expect(atKill).toBeDefined();
    const seen = atKill?.events ?? [];
    expectWellFormed(seen);
    expect(kindsOf(seen)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:root",
      "step-decided:root",
      "step-started:m-right",
    ]);
    expect(atKill?.traceExists).toBe(false);
  });

  it("an agent that fails is an end, not an interruption: run-ended says AGENT_FAILED", async () => {
    const argv = args();
    const r = await follow(argv, "m-right");
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(kindsOf(events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:root",
      "step-decided:root",
      "step-started:m-right",
      "run-ended",
    ]);
    expect(events.at(-1)).toMatchObject({
      exit: { name: "AGENT_FAILED" },
      outcome: { kind: "AGENT_FAILED", stepId: "m-right" },
      verified: ["root"],
    });
  });

  it("run-ended is written only after the trace file exists", async () => {
    const argv = args();
    const trace = flagValue(argv, "--trace");
    const traceAtEnd: boolean[] = [];
    const code = await planRunMain(
      argv,
      { out: () => {}, err: () => {} },
      {},
      undefined,
      undefined,
      {
        append: (fd, line) => {
          if ((JSON.parse(line) as Event).kind === "run-ended") traceAtEnd.push(existsSync(trace));
          writeFileSync(fd, line);
        },
      },
    );
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(traceAtEnd).toEqual([true]);
    const events = readEvents(flagValue(argv, "--events"));
    expect(events.filter((e) => e.kind === "run-ended")).toHaveLength(1);
  });

  it("a refusal that writes a trace also ends the events file, with no step events", async () => {
    const argv = args({
      "--approve-all": null,
      "--approvals": join(FIX, "approvals-reject-z-left.json"),
    });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.APPROVAL_REJECTED);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(kindsOf(events)).toEqual(["run-started", "run-ended"]);
    expect(events[1]).toMatchObject({
      exit: { name: "APPROVAL_REJECTED" },
      outcome: null,
      refusal: { stage: "approve" },
    });
  });

  it("the events name no host path and hold no timestamp", async () => {
    const argv = args();
    await follow(argv);
    const text = readFileSync(flagValue(argv, "--events"), "utf8");
    for (const path of [flagValue(argv, "--evidence-root"), FIX, REPO, tmpdir()])
      expect(text).not.toContain(path);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    for (const e of readEvents(flagValue(argv, "--events")))
      expect(Object.keys(e).some((k) => /time|date|at$/i.test(k))).toBe(false);
  });

  it("without --events a run writes no events file and its trace is byte-identical", async () => {
    const withEvents = args();
    const without = args({ "--events": null });
    await follow(withEvents);
    const r = await follow(without);
    expect(r.code).toBe(0);
    expect(
      readFileSync(flagValue(withEvents, "--trace")).equals(
        readFileSync(flagValue(without, "--trace")),
      ),
    ).toBe(true);
  });
});

describe("#1311 A: --events is checked before anything runs", () => {
  it("an existing file, the --trace path, a path inside the evidence root, or a missing folder is usage (exit 3)", async () => {
    const existing = outPath("events.jsonl");
    writeFileSync(existing, "");
    const trace = outPath("trace.json");
    const root = seededRoot();
    const cases = [
      args({ "--events": existing }),
      args({ "--trace": trace, "--events": trace }),
      args({ "--evidence-root": root, "--events": join(root, "events.jsonl") }),
      args({ "--evidence-root": root, "--events": join(root, RUN_ID, "events.jsonl") }),
      args({ "--events": join(tempDir("myco-plan-events-x-"), "missing", "events.jsonl") }),
    ];
    for (const argv of cases) {
      const r = await follow(argv);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.moments).toEqual([]);
      expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
    }
    expect(readFileSync(existing, "utf8")).toBe("");
    expect(existsSync(join(root, "events.jsonl"))).toBe(false);
  });
});

describe("#1311 A: a failed write is never swallowed", () => {
  it("the writer stops at the failed seq: no gap, no later event, and it says where it stopped", () => {
    const path = outPath("events.jsonl");
    let calls = 0;
    const writer = runEventsWriter(path, RUN_ID, {
      append: (fd, line) => {
        calls += 1;
        if (calls === 3) throw new Error("disk full");
        writeFileSync(fd, line);
      },
    });
    writer.emit({ kind: "plan-approved", steps: ["a", "b"] });
    writer.emit({ kind: "step-started", round: 1, stepId: "a" });
    writer.emit({
      kind: "step-decided",
      round: 1,
      stepId: "a",
      verdict: "verified",
      accepted: true,
      reasonCodes: [],
      unlocked: true,
    });
    expect(writer.stoppedAt()).toBe(2);
    const events = readEvents(path);
    expect(kindsOf(events)).toEqual(["run-started", "plan-approved"]);
    expectWellFormed(events);
  });

  it("through the CLI: a stopped events file is reported on stderr and the run and its trace still finish", async () => {
    const argv = args();
    let calls = 0;
    let err = "";
    const code = await planRunMain(
      argv,
      { out: () => {}, err: (t) => (err += t) },
      {},
      undefined,
      undefined,
      {
        append: (fd, line) => {
          calls += 1;
          if (calls === 4) throw new Error("disk full");
          writeFileSync(fd, line);
        },
      },
    );
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(err).toContain("myco plan run: the events file stopped at seq 3");
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(events).toHaveLength(3);
    expect(kindsOf(events)).not.toContain("run-ended");
    expect(readTrace(argv).exit.name).toBe("ALL_VERIFIED");
  });
});

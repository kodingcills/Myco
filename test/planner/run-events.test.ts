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
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { PLAN_RUN_EXIT, type PlanRunHooks, planRunMain } from "../../src/planner/cli.ts";
import { RUN_EVENTS_SCHEMA, runEventsWriter } from "../../src/planner/events.ts";
import { MAX_PLAN_STEPS } from "../../src/planner/plan.ts";
import { SEALED_MARKER } from "../../src/planner/seal.ts";
import {
  INSTRUCTION,
  LOG_STEP,
  PLAN as OFFICE_PLAN,
  RUN_ID as OFFICE_RUN_ID,
  put,
  putFixtures,
  REPLAY_SCENARIOS,
  seedEvidence,
} from "./office-plan.ts";
import { expectRunEndedEqualsTrace } from "./run-ended.ts";

const REPO = join(import.meta.dirname, "..", "..");
const FIX = join(import.meta.dirname, "fixtures", "plan-run");
const EXAMPLES = join(REPO, "examples", "planner");
const RUN_ID = "run-1";
const DIAMOND_ORDER = ["root", "m-right", "z-left", "sink"];

const SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-events-seals-"));
const previousStore = process.env.MYCO_PLANNER_SEAL_STORE;
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;
afterAll(() => {
  rmSync(SEAL_STORE, { recursive: true, force: true });
  if (previousStore === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
  else process.env.MYCO_PLANNER_SEAL_STORE = previousStore;
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seededRoot(steps: readonly string[] = DIAMOND_ORDER, runId = RUN_ID): string {
  const root = tempDir("myco-plan-events-evidence-");
  mkdirSync(join(root, runId));
  for (const id of steps)
    copyFileSync(join(FIX, "state", "empty.json"), join(root, runId, `${id}.json`));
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
    expectRunEndedEqualsTrace(events, trace);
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
    expectRunEndedEqualsTrace(events, readTrace(argv));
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

  it("a crash (the command throws, exit 9 at the shell) leaves whole lines and no run-ended", async () => {
    // The trace cannot be written (its folder is missing), so the command fails after the run.
    const argv = args({ "--trace": join(tempDir("myco-plan-events-x-"), "missing", "trace.json") });
    await expect(follow(argv)).rejects.toThrow();
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(kindsOf(events).at(-1)).toBe("step-decided:sink");
    expect(kindsOf(events)).not.toContain("run-ended");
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
    // P4: equal to the trace, field by field (exit code and name, outcome, refusal, verified).
    expectRunEndedEqualsTrace(events, readTrace(argv));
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
    // P1: equal to the trace, field by field (refusal code and step id, exit code).
    expectRunEndedEqualsTrace(events, readTrace(argv));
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

  it("a folder outside the evidence root that is a symlink into it is refused (exit 3) and the root gains nothing", async () => {
    const root = seededRoot();
    const link = join(tempDir("myco-plan-events-link-"), "into-root");
    symlinkSync(join(root, RUN_ID), link, "dir");
    const before = readdirSync(join(root, RUN_ID)).sort();
    const argv = args({ "--evidence-root": root, "--events": join(link, "events.jsonl") });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.moments).toEqual([]);
    expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
    expect(readdirSync(join(root, RUN_ID)).sort()).toEqual(before);
  });

  it("a folder under the evidence root whose name starts with `..` (`..x`, `..x/y`, `...`) is inside it: exit 3, nothing acts, the root gains nothing", async () => {
    for (const sub of ["..x", "..x/y", "..."]) {
      const root = seededRoot();
      const folder = join(root, ...sub.split("/"));
      mkdirSync(folder, { recursive: true });
      const argv = args({ "--evidence-root": root, "--events": join(folder, "events.jsonl") });
      await expectRefusedAtArgs(argv, [root, folder, join(root, RUN_ID)]);
      const r = await follow(argv);
      expect(r.err).toContain("--events must be outside the evidence root");
      expect(existsSync(join(folder, "events.jsonl"))).toBe(false);
    }
  });

  it("a folder named `..x` or `...` next to the evidence root (outside it) still runs, and the events land there", async () => {
    for (const name of ["..x", "..."]) {
      const base = tempDir("myco-plan-events-dots-");
      const root = join(base, "root");
      mkdirSync(join(root, RUN_ID), { recursive: true });
      for (const id of DIAMOND_ORDER)
        copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
      mkdirSync(join(base, name));
      const events = join(base, name, "events.jsonl");
      const argv = args({ "--evidence-root": root, "--events": events });
      const r = await follow(argv);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const written = readEvents(events);
      expectWellFormed(written);
      expect(written.at(-1)).toMatchObject({ kind: "run-ended" });
      expect(readdirSync(root).sort()).toEqual([RUN_ID]);
    }
  });

  it("an empty value, a flag as the value, or --events given twice is usage (exit 3)", async () => {
    const base = args();
    const at = base.indexOf("--events");
    const events = flagValue(base, "--events");
    const variants = [
      [...base.slice(0, at + 1), "", ...base.slice(at + 2)],
      [...base.slice(0, at + 1), "--first-run", ...base.slice(at + 2)],
      [...base, "--events", `${events}.2`],
    ];
    for (const argv of variants) {
      const r = await follow(argv);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.moments).toEqual([]);
      expect(existsSync(events)).toBe(false);
      expect(existsSync(flagValue(base, "--trace"))).toBe(false);
    }
  });
});

/** True when the temp volume treats names that differ only in case as one file. */
function tmpIsCaseInsensitive(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "myco-plan-events-case-"));
  try {
    writeFileSync(join(dir, "Case-Probe"), "");
    return existsSync(join(dir, "case-probe"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASE_INSENSITIVE_TMP = tmpIsCaseInsensitive();

/** A refused invocation: exit 3, nothing ran, no trace, and nothing written to `untouched`. */
async function expectRefusedAtArgs(argv: readonly string[], untouched: readonly string[]) {
  const before = untouched.map((dir) => readdirSync(dir).sort());
  const r = await follow(argv);
  expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
  expect(r.err).toContain("--events");
  expect(r.moments).toEqual([]);
  expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
  expect(untouched.map((dir) => readdirSync(dir).sort())).toEqual(before);
}

describe("#1311 A: --events naming the --trace file through another spelling is refused", () => {
  it("through a symlinked folder: exit 3 before anything acts, and the trace folder stays empty", async () => {
    const base = tempDir("myco-plan-events-alias-");
    const out = join(base, "out");
    mkdirSync(out);
    symlinkSync(out, join(base, "alias"), "dir");
    const root = seededRoot();
    const argv = args({
      "--evidence-root": root,
      "--trace": join(out, "trace.json"),
      "--events": join(base, "alias", "trace.json"),
    });
    await expectRefusedAtArgs(argv, [out, join(root, RUN_ID)]);
    // The same files without the alias would run: the refusal is about the spelling only.
    const fine = args({ "--evidence-root": root, "--trace": join(out, "trace.json") });
    expect((await follow(fine)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("through a symlinked folder the other way round (the --trace folder is the alias)", async () => {
    const base = tempDir("myco-plan-events-alias-");
    const out = join(base, "out");
    mkdirSync(out);
    symlinkSync(out, join(base, "alias"), "dir");
    const argv = args({
      "--trace": join(base, "alias", "trace.json"),
      "--events": join(out, "trace.json"),
    });
    await expectRefusedAtArgs(argv, [out]);
  });

  // `..` and `.` are written into the strings by hand: `join` would drop them as text, which is
  // exactly the reading these tests rule out. The system follows `alias` first, then goes up.

  it("(a) --events is `alias/..` (alias a symlinked folder) for the --trace file: exit 3, nothing acts", async () => {
    const base = tempDir("myco-plan-events-dotdot-");
    const deep = join(base, "deep");
    mkdirSync(join(deep, "out"), { recursive: true });
    symlinkSync(join(deep, "out"), join(base, "alias"), "dir");
    const root = seededRoot();
    const argv = args({
      "--evidence-root": root,
      "--trace": join(deep, "trace.json"),
      "--events": `${base}/alias/../trace.json`,
    });
    await expectRefusedAtArgs(argv, [base, deep, join(deep, "out"), root, join(root, RUN_ID)]);
  });

  it("(b) --trace is `alias/..` (alias a symlinked folder) for the --events file: exit 3, nothing acts", async () => {
    const base = tempDir("myco-plan-events-dotdot-");
    const deep = join(base, "deep");
    mkdirSync(join(deep, "out"), { recursive: true });
    symlinkSync(join(deep, "out"), join(base, "alias"), "dir");
    const root = seededRoot();
    const argv = args({
      "--evidence-root": root,
      "--trace": `${base}/alias/../trace.json`,
      "--events": join(deep, "trace.json"),
    });
    await expectRefusedAtArgs(argv, [base, deep, join(deep, "out"), root, join(root, RUN_ID)]);
  });

  it("(c) --events is `alias/..` where alias is a symlink to a folder inside the evidence root: exit 3, the root gains nothing", async () => {
    const root = seededRoot();
    mkdirSync(join(root, "sub"));
    const base = tempDir("myco-plan-events-dotdot-");
    symlinkSync(join(root, "sub"), join(base, "alias"), "dir");
    const argv = args({ "--evidence-root": root, "--events": `${base}/alias/../events.jsonl` });
    await expectRefusedAtArgs(argv, [base, root, join(root, "sub"), join(root, RUN_ID)]);
    const r = await follow(argv);
    expect(r.err).toContain("--events must be outside the evidence root");
  });

  it("`..` and `.` with no symlink: the --trace file through them is refused (exit 3)", async () => {
    const base = tempDir("myco-plan-events-dotdot-");
    const out = join(base, "out");
    mkdirSync(join(out, "sub"), { recursive: true });
    const trace = join(out, "trace.json");
    for (const events of [
      `${out}/sub/../trace.json`,
      `${out}/./trace.json`,
      `${base}/./out/sub/.././trace.json`,
    ])
      await expectRefusedAtArgs(args({ "--trace": trace, "--events": events }), [out]);
    const other = args({ "--trace": `${out}/sub/../trace.json`, "--events": trace });
    await expectRefusedAtArgs(other, [out]);
  });

  it("--evidence-root spelled `alias/..` is taken as the system takes it: --events inside the real root is refused (exit 3)", async () => {
    const root = seededRoot();
    mkdirSync(join(root, "sub"));
    const base = tempDir("myco-plan-events-dotdot-");
    symlinkSync(join(root, "sub"), join(base, "alias"), "dir");
    const argv = args({
      "--evidence-root": `${base}/alias/..`,
      "--events": join(root, "events.jsonl"),
    });
    await expectRefusedAtArgs(argv, [base, root, join(root, "sub"), join(root, RUN_ID)]);
  });

  it("`..` and `.` naming a distinct file still run, and the events land where the system resolves them", async () => {
    const base = tempDir("myco-plan-events-dotdot-");
    const out = join(base, "out");
    mkdirSync(join(out, "sub"), { recursive: true });
    const trace = join(out, "trace.json");
    for (const [events, lands] of [
      [`${out}/sub/../events.jsonl`, join(out, "events.jsonl")],
      [`${out}/./sub/./events.jsonl`, join(out, "sub", "events.jsonl")],
    ] as const) {
      rmSync(trace, { force: true });
      const argv = args({ "--trace": trace, "--events": events });
      const r = await follow(argv);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      const written = readEvents(lands);
      expectWellFormed(written);
      expect(written.at(-1)).toMatchObject({ kind: "run-ended" });
    }
    // After a symlinked folder, `..` goes up from where the link points, not from the link.
    const deep = join(base, "deep");
    mkdirSync(join(deep, "target"), { recursive: true });
    symlinkSync(join(deep, "target"), join(base, "alias"), "dir");
    const argv = args({ "--trace": join(out, "t2.json"), "--events": `${base}/alias/../e2.jsonl` });
    expect((await follow(argv)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readEvents(join(deep, "e2.jsonl")).at(-1)).toMatchObject({ kind: "run-ended" });
    expect(existsSync(join(base, "e2.jsonl"))).toBe(false);
  });

  it.skipIf(!CASE_INSENSITIVE_TMP)(
    "a case-only difference on a case-insensitive volume: exit 3 (skipped where the temp volume is case-sensitive, as on Linux CI, since the two names are then two files)",
    async () => {
      const base = tempDir("myco-plan-events-case-");
      const out = join(base, "out");
      mkdirSync(out);
      for (const events of [join(out, "TRACE.json"), join(base, "OUT", "trace.json")]) {
        const argv = args({ "--trace": join(out, "trace.json"), "--events": events });
        await expectRefusedAtArgs(argv, [out]);
      }
    },
  );

  it.skipIf(!CASE_INSENSITIVE_TMP)(
    "--evidence-root spelled in another case on a case-insensitive volume: --events inside the real root is refused (exit 3) (skipped where the temp volume is case-sensitive)",
    async () => {
      const base = tempDir("myco-plan-events-case-");
      const root = join(base, "root");
      mkdirSync(join(root, RUN_ID), { recursive: true });
      for (const id of DIAMOND_ORDER)
        copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
      mkdirSync(join(root, "sub"));
      const argv = args({
        "--evidence-root": join(base, "ROOT"),
        "--events": join(root, "sub", "events.jsonl"),
      });
      await expectRefusedAtArgs(argv, [root, join(root, "sub"), join(root, RUN_ID)]);
    },
  );

  it("names that only full case folding equates (`ſ` and `s`, `ß` and `ss`) in the same folder are refused (exit 3) on any volume", async () => {
    const base = tempDir("myco-plan-events-fold-");
    const out = join(base, "out");
    mkdirSync(out);
    for (const [trace, events] of [
      ["trace.json", "trace.jſon"],
      ["straße.json", "STRASSE.json"],
    ] as const) {
      const argv = args({ "--trace": join(out, trace), "--events": join(out, events) });
      await expectRefusedAtArgs(argv, [out]);
      expect((await follow(argv)).err).toContain("--events must not be the --trace file");
    }
  });
});

/** Compare every step event with the trace: each round's started and decided lines, in order. */
function expectStepEventsEqualTrace(events: readonly Event[], trace: { rounds: unknown[] }) {
  const steps = events.filter((e) => e.kind === "step-started" || e.kind === "step-decided");
  const expected = (trace.rounds as Array<Record<string, unknown>>).flatMap((r) => [
    { kind: "step-started", round: r.round, stepId: r.stepId },
    {
      kind: "step-decided",
      round: r.round,
      stepId: r.stepId,
      verdict: r.verdict,
      accepted: r.accepted,
      reasonCodes: r.reasonCodes,
      unlocked: r.unlocked,
    },
  ]);
  const strip = ({ seq: _s, runId: _r, ...rest }: Event) => rest;
  // A run that ends AGENT_FAILED has one more step-started, with no trace round.
  expect(steps.map(strip).slice(0, expected.length)).toEqual(expected);
  expect(steps.length).toBe(expected.length);
}

/** An agent script, in its own folder, whose `zLeft` write lands corrupt state. */
function corruptZLeftAgent(): string {
  const dir = tempDir("myco-plan-events-agent-");
  mkdirSync(join(dir, "state"));
  for (const id of ["root", "m-right", "sink"])
    copyFileSync(join(FIX, "state", `${id}.done.json`), join(dir, "state", `${id}.done.json`));
  writeFileSync(join(dir, "state", "z-left.corrupt.json"), "{ not json");
  const write = (id: string, from: string) => ({
    claim: "done",
    writes: [{ to: `${id}.json`, from: `state/${from}` }],
  });
  const file = join(dir, "agent.json");
  writeFileSync(
    file,
    JSON.stringify({
      schema: "myco.planner.agent-script/1",
      steps: {
        root: write("root", "root.done.json"),
        "m-right": write("m-right", "m-right.done.json"),
        "z-left": write("z-left", "z-left.corrupt.json"),
        sink: write("sink", "sink.done.json"),
      },
    }),
  );
  return file;
}

describe("#1311 A: the events file says what the trace says, field by field", () => {
  it("an uncertain step (corrupt state) is shown uncertain, never verified, and the run ends STEP_UNCERTAIN", async () => {
    const argv = args({ "--agent": `scripted:${corruptZLeftAgent()}` });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    const trace = readTrace(argv);
    expectStepEventsEqualTrace(events, trace);
    const zLeft = events.filter((e) => e.kind === "step-decided" && e.stepId === "z-left");
    expect(zLeft).toHaveLength(1);
    expect(zLeft[0]).toMatchObject({ verdict: "uncertain", accepted: false, unlocked: false });
    expect(zLeft[0]?.reasonCodes).toContain("STATE_CORRUPT");
    expect(events.at(-1)).toMatchObject({
      kind: "run-ended",
      exit: { code: PLAN_RUN_EXIT.STEP_UNCERTAIN, name: "STEP_UNCERTAIN" },
      outcome: trace.outcome,
      verified: trace.verified,
    });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("an uncertain step (the gate adapter throws) is shown uncertain, never verified", async () => {
    const argv = args();
    let err = "";
    const code = await planRunMain(
      argv,
      { out: () => {}, err: (t) => (err += t) },
      {
        onGateCheck: (id) => {
          if (id === "m-right") throw new Error("the gate adapter broke");
        },
      },
    );
    expect(code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    const events = readEvents(flagValue(argv, "--events"));
    const trace = readTrace(argv);
    expectStepEventsEqualTrace(events, trace);
    expect(events.find((e) => e.kind === "step-decided" && e.stepId === "m-right")).toMatchObject({
      verdict: "uncertain",
      accepted: false,
      unlocked: false,
    });
    expect(err).not.toContain("stopped at seq");
    expectRunEndedEqualsTrace(events, trace);
  });

  it("every step event carries the round and step id of its trace round, across each ending", async () => {
    const runs = [
      args(),
      args({ "--agent": `scripted:${join(FIX, "agent-claim-only-m-right.json")}` }),
      args({ "--max-rounds": "2" }),
      args({ "--approve-all": null, "--approvals": join(FIX, "approvals-all.json") }),
    ];
    const codes = [];
    for (const argv of runs) {
      codes.push((await follow(argv)).code);
      const events = readEvents(flagValue(argv, "--events"));
      expectWellFormed(events);
      expectStepEventsEqualTrace(events, readTrace(argv));
      expect(events.at(-1)?.kind).toBe("run-ended");
      expectRunEndedEqualsTrace(events, readTrace(argv));
    }
    expect(codes).toEqual([
      PLAN_RUN_EXIT.ALL_VERIFIED,
      PLAN_RUN_EXIT.STEP_REFUTED,
      PLAN_RUN_EXIT.ROUND_LIMIT,
      PLAN_RUN_EXIT.ALL_VERIFIED,
    ]);
  });

  it("ROUND_LIMIT: run-ended carries the trace's outcome and exit", async () => {
    const argv = args({ "--max-rounds": "2" });
    expect((await follow(argv)).code).toBe(PLAN_RUN_EXIT.ROUND_LIMIT);
    const events = readEvents(flagValue(argv, "--events"));
    const trace = readTrace(argv);
    expect(events.at(-1)).toEqual({
      seq: events.length - 1,
      runId: RUN_ID,
      kind: "run-ended",
      exit: trace.exit,
      outcome: trace.outcome,
      refusal: trace.refusal,
      verified: trace.verified,
    });
    expect(trace.outcome).toMatchObject({ kind: "ROUND_LIMIT", maxRounds: 2 });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("PLAN_INVALID with a trace (a cycle): run-started and run-ended only, equal to the trace", async () => {
    const argv = args({ "--plan": join(FIX, "cycle.plan.json") });
    expect((await follow(argv)).code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    const trace = readTrace(argv);
    expect(kindsOf(events)).toEqual(["run-started", "run-ended"]);
    expect(events[1]).toMatchObject({
      exit: trace.exit,
      outcome: null,
      refusal: trace.refusal,
      verified: [],
    });
    expect(trace.refusal).toMatchObject({ stage: "validate" });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("--recorded and --approvals: run-started names the source and approval, and the run is followed to its end", async () => {
    const recorded = join(FIX, "recorded-valid.json");
    const goal = JSON.parse(readFileSync(recorded, "utf8")).goal as string;
    const argv = args({
      "--plan": null,
      "--recorded": recorded,
      "--goal": goal,
      "--approve-all": null,
      "--approvals": join(FIX, "approvals-all.json"),
    });
    expect((await follow(argv)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    const trace = readTrace(argv);
    expect(events[0]).toMatchObject({ source: trace.source, approval: "approvals-file" });
    expect(trace.source).toBe("recorded-proposer");
    expectStepEventsEqualTrace(events, trace);
    expectRunEndedEqualsTrace(events, trace);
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

  it("a run that does not end ALL_VERIFIED reports the stop on stderr too (STEP_REFUTED)", async () => {
    const argv = args({ "--agent": `scripted:${join(FIX, "agent-claim-only-m-right.json")}` });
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
          if (calls === 3) throw new Error("disk full");
          writeFileSync(fd, line);
        },
      },
    );
    expect(code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(err).toContain(
      "myco plan run: the events file stopped at seq 2; the trace is the record",
    );
    expect(kindsOf(readEvents(flagValue(argv, "--events")))).toEqual([
      "run-started",
      "plan-approved",
    ]);
    expect(readTrace(argv).exit.name).toBe("STEP_REFUTED");
  });
});

/** Run the CLI with the given hooks; the evidence root's run directory is listed after. */
async function runWithHooks(argv: readonly string[], hooks: PlanRunHooks) {
  const agent: string[] = [];
  let out = "";
  let err = "";
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    {
      ...hooks,
      onAgentStep: (id) => {
        agent.push(id);
        hooks.onAgentStep?.(id);
      },
    },
  );
  return { code, out, err, agent };
}

describe("#1311 A round 2 (B2): the fail-closed checks on --events, each pinned by behaviour", () => {
  it("T1: a file that appears at the --events path after the argument check is never overwritten: it keeps its bytes and the stop is reported at seq 0", async () => {
    const argv = args();
    const events = flagValue(argv, "--events");
    const theirs = "someone else's bytes\n";
    const r = await runWithHooks(argv, { onRegister: () => writeFileSync(events, theirs) });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readFileSync(events, "utf8")).toBe(theirs);
    expect(r.err).toContain(
      "myco plan run: the events file stopped at seq 0; the trace is the record",
    );
    expect(readTrace(argv).exit.name).toBe("ALL_VERIFIED");
  });

  it("T2: the events land in the folder that was checked, even if its spelling is re-pointed into the evidence root before the first event", async () => {
    const base = tempDir("myco-plan-events-repoint-");
    const safe = join(base, "safe");
    const alias = join(base, "alias");
    mkdirSync(safe);
    symlinkSync(safe, alias, "dir");
    const root = seededRoot();
    const runDir = join(root, RUN_ID);
    const before = readdirSync(runDir).sort();
    const argv = args({ "--evidence-root": root, "--events": join(alias, "events.jsonl") });
    const r = await runWithHooks(argv, {
      onRegister: () => {
        unlinkSync(alias);
        symlinkSync(runDir, alias, "dir");
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.err).not.toContain("the events file stopped");
    expect(readdirSync(runDir)).not.toContain("events.jsonl");
    // The run directory gains nothing but its seal marker.
    expect(readdirSync(runDir).sort()).toEqual([...before, SEALED_MARKER].sort());
    const written = readEvents(join(safe, "events.jsonl"));
    expectWellFormed(written);
    expect(written.at(-1)).toMatchObject({ kind: "run-ended" });
  });

  it("T3: a dangling symlink at the --events path counts as existing: exit 3, nothing acts, and its target is not created", async () => {
    const base = tempDir("myco-plan-events-dangling-");
    const target = join(base, "target.jsonl");
    const link = join(base, "events.jsonl");
    symlinkSync(target, link);
    const argv = args({ "--events": link });
    const r = await runWithHooks(argv, {});
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain("--events already exists");
    expect(r.agent).toEqual([]);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
  });

  it("T4: a --events whose folder part is a file is usage: exit 3, nothing acts, no trace", async () => {
    const base = tempDir("myco-plan-events-notdir-");
    writeFileSync(join(base, "file.txt"), "a file\n");
    const argv = args({ "--events": join(base, "file.txt", "events.jsonl") });
    const r = await runWithHooks(argv, {});
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain("--events must be in an existing folder");
    expect(r.agent).toEqual([]);
    expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
    expect(readFileSync(join(base, "file.txt"), "utf8")).toBe("a file\n");
  });

  it("T5: --events and --trace that differ only in Unicode form (NFC against NFD, both ways round) are refused: exit 3, the folder stays empty", async () => {
    const nfc = "tracé.json";
    const nfd = "tracé.json";
    expect(nfc).not.toBe(nfd);
    expect(nfc.normalize("NFC")).toBe(nfd.normalize("NFC"));
    for (const [trace, events] of [
      [nfc, nfd],
      [nfd, nfc],
    ] as const) {
      const out = tempDir("myco-plan-events-nfc-");
      const argv = args({ "--trace": join(out, trace), "--events": join(out, events) });
      const r = await runWithHooks(argv, {});
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toContain("--events must not be the --trace file");
      expect(r.agent).toEqual([]);
      expect(readdirSync(out)).toEqual([]);
    }
  });

  it("T6: the folder directly above the evidence root is outside it: the run goes on and the events end in run-ended", async () => {
    const base = tempDir("myco-plan-events-above-");
    const root = join(base, "root");
    mkdirSync(join(root, RUN_ID), { recursive: true });
    for (const id of DIAMOND_ORDER)
      copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
    const events = join(base, "events.jsonl");
    const argv = args({ "--evidence-root": root, "--events": events });
    const r = await runWithHooks(argv, {});
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const written = readEvents(events);
    expectWellFormed(written);
    expect(written.at(-1)).toMatchObject({
      kind: "run-ended",
      exit: { code: 0, name: "ALL_VERIFIED" },
    });
    expect(readdirSync(root)).toEqual([RUN_ID]);
  });
});

// ---------------------------------------------------------------------------
// Round 3: every ending and every return after the writer exists, pinned with one helper
// ---------------------------------------------------------------------------

/** Run the CLI with the `append` seam given (and hooks), collecting stdout and stderr. */
async function runWithAppend(
  argv: readonly string[],
  append: (fd: number, line: string) => void,
  hooks: PlanRunHooks = {},
) {
  let out = "";
  let err = "";
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    undefined,
    undefined,
    { append },
  );
  return { code, out, err };
}

describe("#1311 A round 3 (B1): a failed write is reported wherever it lands, and never retried", () => {
  it("P7: the run-ended line itself fails to write: exit 0, stderr says where the file stopped, no run-ended, the trace says ALL_VERIFIED", async () => {
    // A clean run first, to count its lines.
    const clean = args();
    expect((await follow(clean)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const total = readEvents(flagValue(clean, "--events")).length;
    expect(total).toBe(2 + 2 * DIAMOND_ORDER.length + 1);

    const argv = args();
    let calls = 0;
    const r = await runWithAppend(argv, (fd, line) => {
      calls += 1;
      if (calls === total) throw new Error("disk full");
      writeFileSync(fd, line);
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(calls).toBe(total);
    expect(r.err).toContain(
      `myco plan run: the events file stopped at seq ${total - 1}; the trace is the record`,
    );
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(events).toHaveLength(total - 1);
    expect(kindsOf(events)).not.toContain("run-ended");
    expect(kindsOf(events).at(-1)).toBe("step-decided:sink");
    expect(readTrace(argv).exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
  });

  it("P8: the first write fails once: it is never retried, the file stays empty, and stderr says seq 0", async () => {
    const argv = args();
    let calls = 0;
    const r = await runWithAppend(argv, (fd, line) => {
      calls += 1;
      if (calls === 1) throw new Error("disk full");
      writeFileSync(fd, line);
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(calls).toBe(1);
    expect(readFileSync(flagValue(argv, "--events"), "utf8")).toBe("");
    expect(r.err).toContain(
      "myco plan run: the events file stopped at seq 0; the trace is the record",
    );
    expect(readTrace(argv).exit.name).toBe("ALL_VERIFIED");
  });

  it("P9: the trace cannot be written at the end (a file planted at --trace mid-run): the command throws, no run-ended, the planted bytes are kept", async () => {
    const argv = args();
    const trace = flagValue(argv, "--trace");
    const planted = "someone else's trace\n";
    await expect(
      planRunMain(
        argv,
        { out: () => {}, err: () => {} },
        {
          onAgentStep: (id) => {
            if (id === "sink") writeFileSync(trace, planted);
          },
        },
      ),
    ).rejects.toThrow();
    const events = readEvents(flagValue(argv, "--events"));
    expectWellFormed(events);
    expect(kindsOf(events).at(-1)).toBe("step-decided:sink");
    expect(kindsOf(events)).not.toContain("run-ended");
    expect(readFileSync(trace, "utf8")).toBe(planted);
  });

  it("P10: the events file is closed when the command returns", async () => {
    const argv = args();
    const fds = new Set<number>();
    const r = await runWithAppend(argv, (fd, line) => {
      fds.add(fd);
      writeFileSync(fd, line);
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(fds.size).toBe(1);
    const [fd] = [...fds];
    expect(() => fstatSync(fd as number)).toThrow(expect.objectContaining({ code: "EBADF" }));
  });
});

describe("#1311 A round 3 (B2): run-ended equals the trace on every refusal that writes one", () => {
  it("P2: an approvals file naming a step the plan lacks: exit 6 APPROVALS_FOR_ANOTHER_PLAN, run-started and run-ended only, equal to the trace", async () => {
    const approvals = JSON.parse(readFileSync(join(FIX, "approvals-all.json"), "utf8"));
    approvals.steps["not-in-plan"] = approvals.steps.root;
    const file = outPath("approvals-stray.json");
    writeFileSync(file, JSON.stringify(approvals));
    const argv = args({ "--approve-all": null, "--approvals": file });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.APPROVAL_REJECTED);
    expect(r.moments).toEqual([]);
    const events = readEvents(flagValue(argv, "--events"));
    expect(kindsOf(events)).toEqual(["run-started", "run-ended"]);
    const trace = readTrace(argv);
    expect(trace.refusal).toMatchObject({
      stage: "approve",
      code: "APPROVALS_FOR_ANOTHER_PLAN",
      stepId: "not-in-plan",
    });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("P3: a recorded plan for another goal: exit 10 PROPOSAL_REFUSED, run-started and run-ended only, equal to the trace", async () => {
    const argv = args({
      "--plan": null,
      "--recorded": join(FIX, "recorded-valid.json"),
      "--goal": "another goal",
    });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
    expect(r.code).toBe(10);
    expect(r.moments).toEqual([]);
    const events = readEvents(flagValue(argv, "--events"));
    expect(kindsOf(events)).toEqual(["run-started", "run-ended"]);
    const trace = readTrace(argv);
    expect(trace.exit).toEqual({ code: 10, name: "PROPOSAL_REFUSED" });
    expect(trace.refusal).toMatchObject({ stage: "propose" });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("P3b: a recorded plan that does not parse: exit 7 PLAN_INVALID at the parse stage, equal to the trace", async () => {
    const recorded = join(FIX, "recorded-malformed.json");
    const goal = JSON.parse(readFileSync(recorded, "utf8")).goal as string;
    const argv = args({ "--plan": null, "--recorded": recorded, "--goal": goal });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
    expect(r.moments).toEqual([]);
    const events = readEvents(flagValue(argv, "--events"));
    expect(kindsOf(events)).toEqual(["run-started", "run-ended"]);
    const trace = readTrace(argv);
    expect(trace.refusal).toMatchObject({ stage: "parse" });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("P3c: a --plan file that does not parse (an unknown done-check family): exit 7 at the parse stage, equal to the trace", async () => {
    const argv = args({ "--plan": join(FIX, "unknown-kind.plan.json") });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
    expect(r.moments).toEqual([]);
    const events = readEvents(flagValue(argv, "--events"));
    expect(kindsOf(events)).toEqual(["run-started", "run-ended"]);
    const trace = readTrace(argv);
    expect(trace.refusal).toMatchObject({ stage: "parse" });
    expectRunEndedEqualsTrace(events, trace);
  });

  it("P5: STEP_REFUTED and the plain run: run-ended equal to the trace (refusal null on both)", async () => {
    for (const [agent, code] of [
      ["agent-claim-only-m-right.json", PLAN_RUN_EXIT.STEP_REFUTED],
      ["agent-right.json", PLAN_RUN_EXIT.ALL_VERIFIED],
    ] as const) {
      const argv = args({ "--agent": `scripted:${join(FIX, agent)}` });
      expect((await follow(argv)).code).toBe(code);
      const trace = readTrace(argv);
      expect(trace.refusal).toBeNull();
      expectRunEndedEqualsTrace(readEvents(flagValue(argv, "--events")), trace);
    }
  });
});

describe("#1311 A round 3 (notes): the --events folder checks in the passing direction", () => {
  it("P11: a name that folds like the --trace name, in another folder, still runs", async () => {
    const argv = args({ "--trace": outPath("run.json"), "--events": outPath("RUN.JSON") });
    expect((await follow(argv)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expectRunEndedEqualsTrace(readEvents(flagValue(argv, "--events")), readTrace(argv));
  });

  it.skipIf(CASE_INSENSITIVE_TMP)(
    "P12: a sibling of the evidence root that differs only in case is outside it and still runs (case-sensitive volumes only)",
    async () => {
      const base = tempDir("myco-plan-events-case-");
      const root = join(base, "root");
      mkdirSync(join(root, RUN_ID), { recursive: true });
      for (const id of DIAMOND_ORDER)
        copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
      mkdirSync(join(base, "ROOT"));
      const argv = args({
        "--evidence-root": root,
        "--events": join(base, "ROOT", "events.jsonl"),
      });
      expect((await follow(argv)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expectRunEndedEqualsTrace(readEvents(flagValue(argv, "--events")), readTrace(argv));
      expect(readdirSync(root)).toEqual([RUN_ID]);
    },
  );

  it("P13: an evidence root with a non-ASCII (NFD) name still contains its folders: exit 3 for --events in it or under it", async () => {
    const base = tempDir("myco-plan-events-nfd-");
    const name = "résultats".normalize("NFD");
    expect(name).not.toBe(name.normalize("NFC"));
    const root = join(base, name);
    mkdirSync(join(root, RUN_ID), { recursive: true });
    for (const id of DIAMOND_ORDER)
      copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
    mkdirSync(join(root, "sub"));
    for (const events of [join(root, "events.jsonl"), join(root, "sub", "events.jsonl")]) {
      const argv = args({ "--evidence-root": root, "--events": events });
      await expectRefusedAtArgs(argv, [root, join(root, "sub"), join(root, RUN_ID)]);
      expect((await follow(argv)).err).toContain("--events must be outside the evidence root");
    }
  });

  it("P14: an --events path ending in `.` or `..` (folder present or missing) is usage: exit 3, nothing acts", async () => {
    const base = tempDir("myco-plan-events-dots-");
    for (const events of [`${base}/.`, `${base}/..`, `${base}/missing/..`, `${base}/missing/.`]) {
      const argv = args({ "--events": events });
      await expectRefusedAtArgs(argv, [base]);
    }
  });
});

describe("#1311 A round 3 (B3): --agent real --replay with --events", () => {
  /** A replay workspace for the office plan; `stray` adds a step the plan does not have. */
  function replayArgs(scenario: string, stray = false): string[] {
    const turns = REPLAY_SCENARIOS[scenario];
    if (turns === undefined) throw new Error(`no scenario ${scenario}`);
    const work = tempDir("myco-plan-events-replay-");
    put(work, "plan.json", JSON.stringify(OFFICE_PLAN));
    putFixtures(work);
    put(
      work,
      "agent-trace.json",
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: { kind: "computer-use", model: "claude-sonnet-5-5" },
        steps: {
          "title-note": { instruction: INSTRUCTION, turns: turns["title-note"] },
          "log-done": LOG_STEP,
          ...(stray ? { "not-in-plan": LOG_STEP } : {}),
        },
      }),
    );
    seedEvidence(join(work, "evidence"));
    return [
      "run",
      "--plan",
      join(work, "plan.json"),
      "--evidence-root",
      join(work, "evidence"),
      "--run",
      OFFICE_RUN_ID,
      "--agent",
      "real",
      "--agent-kind",
      "computer-use",
      "--model",
      "claude-sonnet-5-5",
      "--replay",
      join(work, "agent-trace.json"),
      "--approve-all",
      "--trace",
      outPath("trace.json"),
      "--events",
      outPath("events.jsonl"),
      "--first-run",
    ];
  }

  it.each([
    ["verified", PLAN_RUN_EXIT.ALL_VERIFIED],
    ["title-refuted", PLAN_RUN_EXIT.STEP_REFUTED],
    ["action-refused", PLAN_RUN_EXIT.AGENT_FAILED],
  ] as const)(
    "P15 %s: every step followed, step-decided equal to the trace rounds, run-ended equal to the trace",
    async (scenario, exit) => {
      const argv = replayArgs(scenario);
      let out = "";
      const code = await planRunMain(argv, { out: (t) => (out += t), err: () => {} });
      expect(code).toBe(exit);
      const events = readEvents(flagValue(argv, "--events"));
      const trace = readTrace(argv);
      expect(JSON.parse(out)).toEqual(trace);
      expect(events[1]).toMatchObject({ kind: "plan-approved", steps: ["title-note", "log-done"] });
      expect(kindsOf(events)[2]).toBe("step-started:title-note");
      expectDecidedMatchTrace(events, trace);
      expectRunEndedEqualsTrace(events, trace);
    },
  );

  it("P16: a replay trace recorded for another plan (exit 3, after the writer exists): no trace and no events file", async () => {
    const argv = replayArgs("verified", true);
    let err = "";
    const code = await planRunMain(argv, { out: () => {}, err: (t) => (err += t) });
    expect(code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(err).toContain("the agent trace names a step this plan does not have");
    expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
    expect(existsSync(flagValue(argv, "--events"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #1328: test gaps split from #1317 (B1, B3, B4; B2 is in run-ended.ts)
// ---------------------------------------------------------------------------

describe("#1328 B1 (V6): when run-ended arrives, the trace parses and equals the final trace", () => {
  it.each([
    ["ALL_VERIFIED (exit 0)", PLAN_RUN_EXIT.ALL_VERIFIED, {}, true],
    [
      "APPROVAL_REJECTED (exit 6)",
      PLAN_RUN_EXIT.APPROVAL_REJECTED,
      { "--approve-all": null, "--approvals": join(FIX, "approvals-reject-z-left.json") },
      false,
    ],
    [
      "PLAN_INVALID (exit 7)",
      PLAN_RUN_EXIT.PLAN_INVALID,
      { "--plan": join(FIX, "cycle.plan.json") },
      false,
    ],
  ] as readonly [string, number, Record<string, string | null>, boolean][])(
    "V6 %s: trace is readable and complete at run-ended, absent on intermediate lines",
    async (_label, expectedExit, over, hasMidLines) => {
      const argv = args(over);
      const tracePath = flagValue(argv, "--trace");
      const traceAtRunEnded: unknown[] = [];
      const traceOnMidLines: { kind: string; exists: boolean }[] = [];
      const r = await runWithAppend(argv, (fd, line) => {
        const parsed = JSON.parse(line) as Event;
        if (parsed.kind === "run-ended") {
          traceAtRunEnded.push(JSON.parse(readFileSync(tracePath, "utf8")));
        } else if (parsed.kind !== "run-started") {
          traceOnMidLines.push({ kind: parsed.kind, exists: existsSync(tracePath) });
        }
        writeFileSync(fd, line);
      });
      expect(r.code).toBe(expectedExit);
      const finalTrace = readTrace(argv);
      expect(traceAtRunEnded).toEqual([finalTrace]);
      if (hasMidLines) expect(traceOnMidLines.length).toBeGreaterThan(0);
      for (const seen of traceOnMidLines) expect(seen.exists, seen.kind).toBe(false);
      expectRunEndedEqualsTrace(readEvents(flagValue(argv, "--events")), finalTrace);
    },
  );
});

describe("#1328 B3 (V7): a stopped events file never changes the exit code, stdout, or trace", () => {
  const STOP_LINE = "myco plan run: the events file stopped at seq 0; the trace is the record\n";

  const cases: readonly [string, number, () => Record<string, string | null>, PlanRunHooks][] = [
    [
      "STEP_UNCERTAIN (exit 2)",
      PLAN_RUN_EXIT.STEP_UNCERTAIN,
      () => ({ "--agent": `scripted:${corruptZLeftAgent()}` }),
      {},
    ],
    ["ROUND_LIMIT (exit 5)", PLAN_RUN_EXIT.ROUND_LIMIT, () => ({ "--max-rounds": "2" }), {}],
    [
      "APPROVAL_REJECTED (exit 6)",
      PLAN_RUN_EXIT.APPROVAL_REJECTED,
      () => ({ "--approve-all": null, "--approvals": join(FIX, "approvals-reject-z-left.json") }),
      {},
    ],
    [
      "PLAN_INVALID (exit 7)",
      PLAN_RUN_EXIT.PLAN_INVALID,
      () => ({ "--plan": join(FIX, "cycle.plan.json") }),
      {},
    ],
    [
      "AGENT_FAILED (exit 8)",
      PLAN_RUN_EXIT.AGENT_FAILED,
      () => ({}),
      {
        onAgentStep: (id) => {
          if (id === "m-right") throw new Error("the agent failed");
        },
      },
    ],
    [
      "PROPOSAL_REFUSED (exit 10)",
      PLAN_RUN_EXIT.PROPOSAL_REFUSED,
      () => ({
        "--plan": null,
        "--recorded": join(FIX, "recorded-valid.json"),
        "--goal": "another goal",
      }),
      {},
    ],
  ];

  it.each(cases)(
    "V7 %s: first write throws -> 1 call, empty events file, same exit/stdout/trace, stop line + stderr",
    async (_label, expectedExit, makeOver, hooks) => {
      const over = makeOver();
      const withEvents = args(over);
      let calls = 0;
      const r = await runWithAppend(
        withEvents,
        () => {
          calls += 1;
          throw new Error("disk full");
        },
        hooks,
      );

      const without = args({ ...over, "--events": null });
      let plainOut = "";
      let plainErr = "";
      const plainCode = await planRunMain(
        without,
        { out: (t) => (plainOut += t), err: (t) => (plainErr += t) },
        hooks,
      );

      expect(calls).toBe(1);
      expect(readFileSync(flagValue(withEvents, "--events"), "utf8")).toBe("");
      expect(r.code).toBe(expectedExit);
      expect(r.code).toBe(plainCode);
      expect(r.out).toBe(plainOut);
      expect(r.err).toBe(`${STOP_LINE}${plainErr}`);
      expect(
        readFileSync(flagValue(withEvents, "--trace")).equals(
          readFileSync(flagValue(without, "--trace")),
        ),
      ).toBe(true);
    },
  );
});

describe("#1328 B4 (V2, V3): long chains (seq up to 130) and non-lowercase / 128-char runIds", () => {
  it.each([
    ["mixed-case runId", "Run-A.b_C9"],
    ["128-character runId", `R${"x".repeat(127)}`],
  ])("V3 %s: every event line preserves runId verbatim", async (_label, runId) => {
    const root = seededRoot(DIAMOND_ORDER, runId);
    const argv = args({ "--evidence-root": root, "--run": runId });
    const r = await follow(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    const events = readEvents(flagValue(argv, "--events"));
    expect(events.length).toBe(2 + 2 * DIAMOND_ORDER.length + 1);
    for (const e of events) expect(e.runId).toBe(runId);
    expectWellFormed(events, runId);
    expectRunEndedEqualsTrace(events, readTrace(argv));
  });

  it("V2: a 64-step chain in reverse plan order reaches seq 130 (131 lines) with plan-approved in run order", async () => {
    expect(MAX_PLAN_STEPS).toBe(64);
    const order = Array.from(
      { length: MAX_PLAN_STEPS },
      (_, i) => `step-${String(i + 1).padStart(2, "0")}`,
    );
    const dir = tempDir("myco-plan-events-64-");
    mkdirSync(join(dir, "state"));

    const planSteps = order
      .slice()
      .reverse()
      .map((id) => {
        const idx = order.indexOf(id);
        return {
          id,
          instruction: `add item-${id} to the list`,
          dependsOn: idx === 0 ? [] : [order[idx - 1]],
          doneCheck: {
            family: "todo-items",
            stateFile: `${id}.json`,
            spec: { items: [`item-${id}`] },
          },
        };
      });
    const planFile = join(dir, "chain64.plan.json");
    writeFileSync(planFile, JSON.stringify({ schema: "myco.planner.plan/1", steps: planSteps }));

    const agentSteps: Record<string, unknown> = {};
    for (const id of order) {
      writeFileSync(
        join(dir, "state", `${id}.done.json`),
        JSON.stringify({ items: [`item-${id}`] }),
      );
      agentSteps[id] = {
        claim: "done",
        writes: [{ to: `${id}.json`, from: `state/${id}.done.json` }],
      };
    }
    const agentFile = join(dir, "agent64.json");
    writeFileSync(
      agentFile,
      JSON.stringify({ schema: "myco.planner.agent-script/1", steps: agentSteps }),
    );

    const root = seededRoot(order);
    const argv = args({
      "--plan": planFile,
      "--evidence-root": root,
      "--agent": `scripted:${agentFile}`,
    });
    const code = await planRunMain(argv, { out: () => {}, err: () => {} });
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    const events = readEvents(flagValue(argv, "--events"));
    expect(events).toHaveLength(131);
    for (const e of events) expect(typeof e.seq).toBe("number");
    expect(events.at(-1)?.seq).toBe(130);
    expectWellFormed(events);
    expect(events[1]).toEqual({
      seq: 1,
      runId: RUN_ID,
      kind: "plan-approved",
      steps: order,
    });
    const trace = readTrace(argv);
    expectStepEventsEqualTrace(events, trace);
    expectRunEndedEqualsTrace(events, trace);
  });
});

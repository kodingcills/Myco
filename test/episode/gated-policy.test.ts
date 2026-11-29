/**
 * #600: the host guard's decision log reaches the run record (`runGatedTrial`'s `decided`
 * outcome, `policy`) and the episode (`harness.policy`, `myco.episode/2`) from the guard itself.
 *
 * - The run record's field is one checked snapshot of the guard, read after the agent stopped
 *   and the gate decided; without a guard there is no field, and the verdict is the same either
 *   way.
 * - Round 2, D2: the guard and its record are bound to their trial's `{ runId, taskId }`. A
 *   guard of another trial is refused before anything is sealed, and a record of another trial
 *   after the decision, by code (`POLICY_GUARD_WRONG_TRIAL`): one run never carries another
 *   run's decisions.
 * - Round 2, D3: the record is checked before it reaches the run record (closed lists, the cap,
 *   consistency). A malformed, off-list or oversized record is refused by code, never a raw
 *   throw and never the value, and the harness-fault episode is still written, without the log.
 * - The episode writer takes the log from the guard (via the outcome, or the guard itself when
 *   the trial threw or was refused), never from the caller's capture, and the policy flag
 *   follows the guard, never the caller.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EPISODE_POLICY_MAX_DECISIONS, EPISODE_POLICY_MAX_ENTRIES } from "../../schemas/episode.ts";
import { runGatedTrialWithEpisode } from "../../src/episode/gated.ts";
import { EpisodeStore, readStoreDir } from "../../src/episode/store.ts";
import type { Episode } from "../../src/episode/types.ts";
import {
  GATED_POLICY_REFUSALS,
  type GatedPolicyRefusal,
  GatedTrialPolicyError,
  readGatedPolicy,
  runGatedTrial,
} from "../../src/gate/gated-trial.ts";
import type { ActionFacts } from "../../src/policy/engine.ts";
import type { PolicyGuard } from "../../src/policy/guard.ts";
import { ALL_RULES, fixture, guardFor, MARKER } from "../policy/helpers.ts";
import {
  captureFor,
  fakeKey,
  HOST,
  honestDoc,
  ORACLE_SOURCES,
  POLICY_RECORD,
  plan,
  registry,
  scratch,
  task,
  vaultIn,
} from "./helpers.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dir = (p: string) => {
  const d = scratch(p);
  made.push(d);
  return d;
};

const NONE: ActionFacts = {
  writes: [],
  deletes: [],
  launches: [],
  credentialInput: false,
  destructive: 0,
};

const T = task("none");
const RUN = "run-pol";
const TRIAL = { runId: RUN, taskId: T.taskId };
/** POLICY_RECORD as a guard bound to this trial writes it. */
const REC = { ...POLICY_RECORD, runId: RUN, taskId: T.taskId };

/** A structural guard bound to `trial` whose `record()` is `record`. */
function structural(record: () => unknown, trial = TRIAL) {
  return { runId: trial.runId, taskId: trial.taskId, record: record as never };
}

function boundGuard(trial = TRIAL): PolicyGuard {
  return guardFor(fixture(), ALL_RULES, { trial });
}

function only(store: EpisodeStore): Episode {
  const { episodes } = readStoreDir(store.root);
  expect(episodes).toHaveLength(1);
  return episodes[0] as Episode;
}

/** The agent's actions during the run, as the policed wrappers would put them to the guard. */
function act(guard: PolicyGuard): void {
  guard.decide("linux-actuator.act", () => NONE);
  guard.decide("app-adapter.act", () => ({ ...NONE, credentialInput: true }));
  guard.decide("desktop-transport.act", () => ({ ...NONE, launches: [MARKER] }));
}

function trialOptions(
  base: string,
  calls: string[],
  over: {
    guard?: PolicyGuard;
    runId?: string;
    runAgent?: () => Promise<void>;
    act?: (g: PolicyGuard) => void;
  } = {},
) {
  const t = T;
  const guard = over.guard;
  return {
    t,
    opts: {
      vault: vaultIn(base),
      runId: over.runId ?? RUN,
      taskId: t.taskId,
      tasks: registry(t),
      plan: plan(base),
      oracleSources: ORACLE_SOURCES,
      onDecision: () => {
        calls.push("gate");
      },
      ...(guard
        ? {
            policy: {
              runId: guard.runId,
              taskId: guard.taskId,
              record: () => {
                calls.push("record");
                return guard.record();
              },
            },
          }
        : {}),
      transport: {
        async runAgent() {
          calls.push("runAgent");
          if (guard) (over.act ?? act)(guard);
          await over.runAgent?.();
          calls.push("agent-stopped");
        },
        async captureAfterStop(): Promise<Record<string, Uint8Array>> {
          return { "persisted/doc.csv": honestDoc(t) };
        },
      },
    },
  };
}

/** The coded refusal `runGatedTrial` threw, or a failure naming what it threw instead. */
async function refusal(p: Promise<unknown>): Promise<GatedPolicyRefusal> {
  try {
    await p;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(GatedTrialPolicyError);
    const err = e as GatedTrialPolicyError;
    expect(GATED_POLICY_REFUSALS).toContain(err.code);
    expect(err.message).toBe(err.code);
    return err.code;
  }
  throw new Error("runGatedTrial did not refuse");
}

describe("the run record: runGatedTrial's decided outcome carries the guard's log", () => {
  it("one snapshot, read after the agent stopped and the gate decided; frozen", async () => {
    const calls: string[] = [];
    const guard = boundGuard();
    const { opts } = trialOptions(dir("rr"), calls, { guard });
    const outcome = await runGatedTrial(opts);
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(calls.filter((c) => c === "record")).toHaveLength(1);
    expect(calls.indexOf("record")).toBeGreaterThan(calls.indexOf("agent-stopped"));
    expect(calls.indexOf("record")).toBeGreaterThan(calls.lastIndexOf("gate"));
    expect(outcome.policy).toEqual(guard.record());
    expect({ runId: outcome.policy?.runId, taskId: outcome.policy?.taskId }).toEqual(TRIAL);
    expect(outcome.policy?.entries.map((e) => e.code)).toEqual([
      "POLICY_ALLOWED",
      "POLICY_CREDENTIAL_INPUT",
      "POLICY_APP_NOT_ALLOWED",
    ]);
    expect(JSON.stringify(outcome.policy).includes(MARKER)).toBe(false);
    // A decision after the trial does not reach the record already taken.
    guard.decide("linux-actuator.act", () => NONE);
    expect(outcome.policy?.entries).toHaveLength(3);
    expect(Object.isFrozen(outcome.policy)).toBe(true);
    expect(Object.isFrozen(outcome.policy?.decisions)).toBe(true);
    expect(Object.isFrozen(outcome.policy?.entries)).toBe(true);
    expect(Object.isFrozen(outcome.policy?.entries[0])).toBe(true);
  });

  it("a copy: the run record never holds the object the guard returned", async () => {
    const { opts } = trialOptions(dir("rr-copy"), []);
    const given = structuredClone(REC);
    const outcome = await runGatedTrial({ ...opts, policy: structural(() => given) });
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(outcome.policy).toEqual(REC);
    expect(outcome.policy).not.toBe(given);
    expect(outcome.policy?.entries).not.toBe(given.entries);
    (given.entries as unknown as object[])[0] = {
      ...given.entries[0],
      code: "POLICY_ENGINE_ERROR",
    };
    expect(outcome.policy?.entries[0]?.code).toBe("POLICY_ALLOWED");
  });

  it("no guard: no policy field, and the verdict is the policed run's verdict", async () => {
    const a: string[] = [];
    const b: string[] = [];
    const plain = await runGatedTrial(trialOptions(dir("rr-plain"), a).opts);
    const policed = await runGatedTrial(
      trialOptions(dir("rr-pol"), b, { guard: boundGuard() }).opts,
    );
    if (plain.status !== "decided" || policed.status !== "decided") throw new Error("not decided");
    expect("policy" in plain).toBe(false);
    const decision = (r: typeof plain.result) => ({
      verdict: r.verdict,
      accepted: r.accepted,
      reasonCodes: r.reasonCodes,
      oracle: r.oracle,
    });
    expect(decision(policed.result)).toEqual(decision(plain.result));
    expect(plain.result.verdict).toBe("verified");
    expect(a.includes("record")).toBe(false);
  });
});

describe("round 2, D2: the guard is bound to its trial", () => {
  it("one guard, two trials: run B refuses the guard before anything runs and carries none of run A's decisions", async () => {
    const guard = boundGuard({ runId: "run-A", taskId: T.taskId });
    const denyTwice = (g: PolicyGuard) => {
      g.decide("app-adapter.act", () => ({ ...NONE, credentialInput: true }));
      g.decide("app-adapter.act", () => ({ ...NONE, credentialInput: true }));
    };
    // Run A: two denied decisions, on its own record.
    const callsA: string[] = [];
    const a = trialOptions(dir("two-a"), callsA, { guard, runId: "run-A", act: denyTwice });
    const outA = await runGatedTrial(a.opts);
    if (outA.status !== "decided") throw new Error("not decided");
    expect(outA.policy?.decisions).toEqual({ allow: 0, deny: 2, requireApproval: 0 });
    expect(outA.policy?.runId).toBe("run-A");

    // Run B, same guard: refused by code, before the vault is sealed or the agent started.
    const callsB: string[] = [];
    const b = trialOptions(dir("two-b"), callsB, { guard, runId: "run-B", act: () => {} });
    expect(await refusal(runGatedTrial(b.opts))).toBe("POLICY_GUARD_WRONG_TRIAL");
    expect(callsB).toEqual([]);
    expect(() => b.opts.vault.markAgentStopped("run-B")).toThrow();

    // And through the episode writer: a harness-fault episode for run B, coded, with no log.
    const base = dir("two-b-ep");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const b2 = trialOptions(base, [], { guard, runId: "run-B", act: () => {} });
    await expect(runGatedTrialWithEpisode(b2.opts, captureFor(store, T))).rejects.toThrow(
      GatedTrialPolicyError,
    );
    const ep = only(store);
    expect(ep.provenance.runId).toBe("run-B");
    expect(ep.outcome).toBe("harness-fault");
    expect(ep.harness.fault).toEqual({ class: "harness-error", code: "POLICY_GUARD_WRONG_TRIAL" });
    expect(ep.schema).toBe("myco.episode/1");
    expect("policy" in ep.harness).toBe(false);
    expect(JSON.stringify(ep)).not.toContain("POLICY_CREDENTIAL_INPUT");
  });

  it("a guard of the same run but another task is refused too", async () => {
    const guard = boundGuard({ runId: RUN, taskId: "another-task" });
    const calls: string[] = [];
    const { opts } = trialOptions(dir("other-task"), calls, { guard });
    expect(await refusal(runGatedTrial(opts))).toBe("POLICY_GUARD_WRONG_TRIAL");
    // Refused before the agent started, not after the decision.
    expect(calls).toEqual([]);
  });

  it("readGatedPolicy checks the guard's own binding, not only its record's", () => {
    // A guard claiming another trial whose record claims this one is still not this trial's.
    const lying = structural(() => REC, { runId: "run-A", taskId: T.taskId });
    expect(readGatedPolicy(lying, TRIAL)).toEqual({
      ok: false,
      code: "POLICY_GUARD_WRONG_TRIAL",
    });
  });

  it("a record of another trial is refused after the decision, even from a guard claiming this one", async () => {
    for (const other of [
      { ...REC, runId: "run-A" },
      { ...REC, taskId: "another-task" },
    ]) {
      const { opts } = trialOptions(dir("rec-other"), []);
      const code = await refusal(runGatedTrial({ ...opts, policy: structural(() => other) }));
      expect(code).toBe("POLICY_GUARD_WRONG_TRIAL");
    }
  });

  it("a binding that throws or is not a string is not this trial's", async () => {
    const throwing = {
      get runId(): string {
        throw new Error(MARKER);
      },
      taskId: T.taskId,
      record: () => REC,
    };
    const { opts } = trialOptions(dir("bind-throw"), []);
    expect(await refusal(runGatedTrial({ ...opts, policy: throwing }))).toBe(
      "POLICY_GUARD_WRONG_TRIAL",
    );
    const numeric = { runId: 7 as never, taskId: T.taskId, record: () => REC };
    expect(await refusal(runGatedTrial({ ...opts, policy: numeric }))).toBe(
      "POLICY_GUARD_WRONG_TRIAL",
    );
  });
});

describe("round 2, D3: the run record takes only a checked log, refused by code", () => {
  const home = ["/home/", "qzplant", "/policy.json"].join("");
  const hostName = ["build-", "qzplant", ".corp.example"].join("");
  const key = fakeKey();

  it("the verifier's planted home path, host name and key are refused, and none reaches the outcome or the error", async () => {
    const planted = {
      ...REC,
      configSha256: home,
      entries: REC.entries.map((e, i) =>
        i === 1 ? { ...e, policyId: hostName, code: key, actionSeq: -7 } : e,
      ),
    };
    const { opts } = trialOptions(dir("planted"), []);
    let thrown: unknown;
    try {
      await runGatedTrial({ ...opts, policy: structural(() => planted) });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(GatedTrialPolicyError);
    const text = `${String(thrown)} ${JSON.stringify(thrown)} ${(thrown as Error).stack ?? ""}`;
    for (const s of [home, hostName, key, "qzplant"]) expect(text.includes(s), s).toBe(false);
    expect((thrown as GatedTrialPolicyError).code).toBe("POLICY_RECORD_INVALID");
    // One planted value at a time, each refused alone.
    const one = [
      { ...REC, configSha256: home },
      { ...REC, entries: REC.entries.map((e, i) => (i === 1 ? { ...e, policyId: hostName } : e)) },
      { ...REC, entries: REC.entries.map((e, i) => (i === 1 ? { ...e, code: key } : e)) },
      { ...REC, entries: REC.entries.map((e, i) => (i === 1 ? { ...e, actuator: home } : e)) },
      { ...REC, entries: REC.entries.map((e, i) => (i === 1 ? { ...e, decision: key } : e)) },
      { ...REC, entries: REC.entries.map((e, i) => (i === 1 ? { ...e, actionSeq: -7 } : e)) },
    ];
    for (const [i, r] of one.entries())
      expect(
        readGatedPolicy(
          structural(() => r),
          TRIAL,
        ),
        `case ${i}`,
      ).toEqual({
        ok: false,
        code: "POLICY_RECORD_INVALID",
      });
  });

  it("the 5000-entry record is refused by code, without iterating it", async () => {
    const entries = Array.from({ length: 5000 }, (_, i) => ({
      actionSeq: i + 1,
      actuator: "linux-actuator.act",
      policyId: null,
      decision: "allow",
      code: "POLICY_ALLOWED",
    }));
    const big = {
      ...REC,
      truncated: false,
      decisions: { allow: 5000, deny: 0, requireApproval: 0 },
      entries,
    };
    const { opts } = trialOptions(dir("big"), []);
    expect(await refusal(runGatedTrial({ ...opts, policy: structural(() => big) }))).toBe(
      "POLICY_RECORD_TOO_LARGE",
    );
    // Never iterated: an entry that would throw on read is never touched.
    const trap = [...entries];
    Object.defineProperty(trap, 0, {
      get() {
        throw new Error(MARKER);
      },
    });
    expect(
      readGatedPolicy(
        structural(() => ({ ...big, entries: trap })),
        TRIAL,
      ),
    ).toEqual({
      ok: false,
      code: "POLICY_RECORD_TOO_LARGE",
    });
    // A log counting past the bound on decisions is refused the same way.
    const counted = { ...REC, decisions: { allow: 1_000_001, deny: 3, requireApproval: 1 } };
    expect(
      readGatedPolicy(
        structural(() => counted),
        TRIAL,
      ),
    ).toEqual({
      ok: false,
      code: "POLICY_RECORD_TOO_LARGE",
    });
  });

  it("every malformed shape is a coded refusal, never a raw TypeError", async () => {
    const getter = { ...REC };
    Object.defineProperty(getter, "configSha256", {
      enumerable: true,
      get() {
        throw new Error(MARKER);
      },
    });
    // A well-behaved accessor is refused too: the record is plain data, read once.
    let reads = 0;
    const accessor = { ...REC };
    Object.defineProperty(accessor, "configSha256", {
      enumerable: true,
      get() {
        reads += 1;
        return REC.configSha256;
      },
    });
    const entryAccessor = {
      ...REC,
      entries: REC.entries.map((x, i) => {
        if (i !== 0) return x;
        const o = { ...x };
        Object.defineProperty(o, "code", { enumerable: true, get: () => x.code });
        return o;
      }),
    };
    // An accessor element in `entries` (round 2 finisher): read through its descriptor, never run.
    const elementAccessor = { ...REC, entries: [...REC.entries] };
    Object.defineProperty(elementAccessor.entries, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return REC.entries[0];
      },
    });
    // A proxy that throws when inspected (round 2 finisher): a code, never the proxy's error.
    const throwingProxy = (trap: "getPrototypeOf" | "ownKeys") =>
      new Proxy(
        { ...REC },
        {
          [trap]() {
            throw new TypeError(MARKER);
          },
        },
      );
    class Rec {
      constructor() {
        Object.assign(this, REC);
      }
    }
    const { decisions: _d, ...noDecisions } = REC;
    const cases: [string, () => unknown, GatedPolicyRefusal][] = [
      ["null", () => null, "POLICY_RECORD_INVALID"],
      ["a string", () => "myco.policy.log/1", "POLICY_RECORD_INVALID"],
      ["an array", () => [REC], "POLICY_RECORD_INVALID"],
      ["a class instance", () => new Rec(), "POLICY_RECORD_INVALID"],
      [
        "a non-array entries",
        () => ({ ...REC, entries: { 0: REC.entries[0] } }),
        "POLICY_RECORD_INVALID",
      ],
      ["entries a string", () => ({ ...REC, entries: "x" }), "POLICY_RECORD_INVALID"],
      ["no decisions", () => noDecisions, "POLICY_RECORD_INVALID"],
      ["decisions null", () => ({ ...REC, decisions: null }), "POLICY_RECORD_INVALID"],
      ["an extra field", () => ({ ...REC, rules: ["keep-original"] }), "POLICY_RECORD_INVALID"],
      ["a throwing getter", () => getter, "POLICY_RECORD_INVALID"],
      ["an accessor", () => accessor, "POLICY_RECORD_INVALID"],
      ["an accessor in an entry", () => entryAccessor, "POLICY_RECORD_INVALID"],
      ["an accessor element in entries", () => elementAccessor, "POLICY_RECORD_INVALID"],
      [
        "a proxy whose prototype throws",
        () => throwingProxy("getPrototypeOf"),
        "POLICY_RECORD_INVALID",
      ],
      ["a proxy whose keys throw", () => throwingProxy("ownKeys"), "POLICY_RECORD_INVALID"],
      [
        "record() throws",
        () => {
          throw new TypeError(MARKER);
        },
        "POLICY_RECORD_UNREADABLE",
      ],
    ];
    for (const [name, record, code] of cases) {
      const { opts } = trialOptions(dir("malformed"), []);
      expect(await refusal(runGatedTrial({ ...opts, policy: structural(record) })), name).toBe(
        code,
      );
      // The shape is checked before any value is read: no getter ever runs.
      expect(reads, name).toBe(0);
    }
  });

  it("round 3, D5: a proxy that swaps a field from its Nth read never lands a value other than the one checked", async () => {
    // The verifier's probe, widened: one field of the record, of its decisions or of its
    // entries list answers every read (a `get` or a descriptor read) from the Nth on with a
    // value that fails the check on its own. A checker that reads each field once either sees
    // the swap (refused) or never does (the record as given). A checker that reads a field again
    // after checking it lands the swapped value on the decided outcome.
    type R = Record<PropertyKey, unknown>;
    const home = "/home/qzplant/policy.json";
    function swapping<T extends object>(
      target: T,
      field: PropertyKey,
      swapped: unknown,
      from: number,
    ): T {
      let reads = 0;
      const pick = () => {
        reads += 1;
        return reads >= from ? swapped : (target as R)[field];
      };
      return new Proxy(target, {
        get(t, k, r) {
          return k === field ? pick() : Reflect.get(t, k, r);
        },
        getOwnPropertyDescriptor(t, k) {
          const desc = Reflect.getOwnPropertyDescriptor(t, k);
          return k === field && desc !== undefined ? { ...desc, value: pick() } : desc;
        },
      });
    }
    const entries = () => REC.entries.map((x) => ({ ...x }));
    const top: [string, unknown][] = [
      ["schema", "myco.policy.log/2"],
      ["runId", "run-OTHER"],
      ["taskId", home],
      ["configSha256", home],
      ["truncated", true],
      ["decisions", { allow: 99, deny: 0, requireApproval: 0 }],
      ["entries", []],
    ];
    const decisions: [string, unknown][] = [
      ["allow", REC.decisions.allow + 7],
      ["deny", REC.decisions.deny + 7],
      ["requireApproval", REC.decisions.requireApproval + 7],
    ];
    const list: [PropertyKey, unknown][] = [
      ["length", REC.entries.length - 1],
      ["0", { ...REC.entries[0], code: home }],
    ];
    const cases: [string, number, () => unknown][] = [];
    for (let n = 1; n <= 6; n++) {
      for (const [f, v] of top)
        cases.push([`record.${f}`, n, () => swapping({ ...REC, entries: entries() }, f, v, n)]);
      for (const [f, v] of decisions)
        cases.push([
          `decisions.${f}`,
          n,
          () => ({
            ...REC,
            entries: entries(),
            decisions: swapping({ ...REC.decisions }, f, v, n),
          }),
        ]);
      for (const [f, v] of list)
        cases.push([
          `entries.${String(f)}`,
          n,
          () => ({ ...REC, entries: swapping(entries(), f, v, n) }),
        ]);
    }
    let landed = 0;
    for (const [name, n, make] of cases) {
      const label = `${name} from read ${n}`;
      const { opts } = trialOptions(dir("swap"), []);
      let outcome: Awaited<ReturnType<typeof runGatedTrial>>;
      try {
        outcome = await runGatedTrial({ ...opts, policy: structural(make) });
      } catch (e) {
        expect(e, label).toBeInstanceOf(GatedTrialPolicyError);
        expect(GATED_POLICY_REFUSALS, label).toContain((e as GatedTrialPolicyError).code);
        expect(String((e as Error).stack), label).not.toContain("qzplant");
        // Swapped from the first read: the checker can only ever have seen the swap.
        continue;
      }
      expect(n, `${label}: the swap from the first read was admitted`).toBeGreaterThan(1);
      if (outcome.status !== "decided") throw new Error(`${label}: not decided`);
      // What is stored is what was checked: the record as given, never the swapped value.
      expect(outcome.policy, label).toEqual(REC);
      expect(JSON.stringify(outcome.policy).includes("qzplant"), label).toBe(false);
      landed += 1;
    }
    // The clean reads did land (the probe is not refusing everything).
    expect(landed).toBeGreaterThan(0);
  });

  it("round 3, non-blocking 2: a null-prototype record is plain data and is admitted, copied onto Object.prototype", async () => {
    const bare = <T extends object>(o: T): T => Object.assign(Object.create(null), o);
    const rec = bare({
      ...REC,
      decisions: bare({ ...REC.decisions }),
      entries: REC.entries.map((x) => bare({ ...x })),
    });
    const { opts } = trialOptions(dir("nullproto"), []);
    const outcome = await runGatedTrial({ ...opts, policy: structural(() => rec) });
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(outcome.policy).toEqual(REC);
    expect(Object.getPrototypeOf(outcome.policy)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(outcome.policy?.decisions)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(outcome.policy?.entries[0])).toBe(Object.prototype);
  });

  it("round 3, non-blocking 1: once the trial refused the log, the fault episode never reads the guard again", async () => {
    // Invalid on the first read, valid on any later one: the trial's refusal stands, and the
    // harness-fault episode is v1 without the log.
    let calls = 0;
    const record = () => {
      calls += 1;
      return calls === 1 ? { ...REC, configSha256: "/home/qzplant/policy.json" } : REC;
    };
    const base = dir("hf-once");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const { opts } = trialOptions(base, []);
    await expect(
      runGatedTrialWithEpisode({ ...opts, policy: structural(record) }, captureFor(store, T)),
    ).rejects.toThrow(GatedTrialPolicyError);
    expect(calls).toBe(1);
    const ep = only(store);
    expect(ep.outcome).toBe("harness-fault");
    expect(ep.harness.fault).toEqual({ class: "harness-error", code: "POLICY_RECORD_INVALID" });
    expect(ep.schema).toBe("myco.episode/1");
    expect("policy" in ep.harness).toBe(false);
    expect(ep.harness.flags.policy).toBe(true);
  });

  it("the closed shape, field by field: each check refuses alone", () => {
    type R = Record<string, unknown>;
    const e = (i: number, over: R) => ({
      ...REC,
      entries: REC.entries.map((x, k) => (k === i ? { ...x, ...over } : x)),
    });
    const sparse = [...REC.entries];
    delete (sparse as unknown[])[2];
    class Entries extends Array {}
    const cases: [string, unknown][] = [
      ["schema", { ...REC, schema: "myco.policy.log/2" }],
      ["runId not a string", { ...REC, runId: 7 }],
      ["taskId missing", (({ taskId: _t, ...r }) => r)(REC)],
      ["configSha256 short", { ...REC, configSha256: "9".repeat(63) }],
      ["configSha256 upper", { ...REC, configSha256: "A".repeat(64) }],
      // A regular expression would coerce these through toString: refused as not strings.
      ["configSha256 an object", { ...REC, configSha256: { toString: () => "9".repeat(64) } }],
      ["policyId an object", e(1, { policyId: { toString: () => "pol-0123456789ab" } })],
      ["truncated not boolean", { ...REC, truncated: "false" }],
      ["truncated a falsy number", { ...REC, truncated: 0 }],
      ["decisions extra key", { ...REC, decisions: { ...REC.decisions, other: 0 } }],
      ["decisions negative", { ...REC, decisions: { ...REC.decisions, allow: -1 } }],
      ["decisions fractional", { ...REC, decisions: { ...REC.decisions, deny: 2.5 } }],
      ["decisions a string", { ...REC, decisions: { ...REC.decisions, deny: "3" } }],
      ["entries an Array subclass", { ...REC, entries: Entries.from(REC.entries) }],
      ["entries with a hole", { ...REC, entries: sparse }],
      ["entry not an object", { ...REC, entries: [1, ...REC.entries.slice(1)] }],
      ["entry extra key", e(0, { text: "typed by the agent" })],
      ["entry missing key", { ...REC, entries: [{ actionSeq: 1 }, ...REC.entries.slice(1)] }],
      ["actionSeq gap", e(2, { actionSeq: 4 })],
      ["actionSeq a string", e(0, { actionSeq: "1" })],
      ["actuator off the list", e(0, { actuator: "myco-rt.act" })],
      ["policyId a rule name", e(1, { policyId: "keep-original" })],
      ["policyId upper hex", e(1, { policyId: "pol-0123456789AB" })],
      ["decision off the list", e(1, { decision: "ask" })],
      // Off the list where the tally would not notice (it counts as a require-approval).
      ["decision off the list, tally intact", e(2, { decision: "ask" })],
      ["code off the list", e(1, { code: "POLICY_SOMETHING" })],
      ["allow with an id", e(0, { policyId: "pol-0123456789ab" })],
      ["a rule's code as an allow", e(1, { decision: "allow" })],
      ["a rule's code with no id", e(1, { policyId: null })],
      ["a no-rule code with an id", e(3, { policyId: "pol-0123456789ab" })],
      ["a no-rule code as approval", e(3, { decision: "require-approval" })],
      ["config-invalid with no id", e(4, { policyId: null })],
      // Each entry rule alone, with the counts moved to match, so the tally cannot catch it first
      // (round 2 finisher).
      [
        "POLICY_ALLOWED as a deny, counts matching",
        { ...e(0, { decision: "deny" }), decisions: { allow: 0, deny: 4, requireApproval: 1 } },
      ],
      [
        "a rule's code as an allow, counts matching",
        { ...e(1, { decision: "allow" }), decisions: { allow: 2, deny: 2, requireApproval: 1 } },
      ],
      [
        "a no-rule code as approval, counts matching",
        {
          ...e(3, { decision: "require-approval" }),
          decisions: { allow: 1, deny: 2, requireApproval: 2 },
        },
      ],
      [
        "config-invalid as approval, counts matching",
        {
          ...e(4, { decision: "require-approval" }),
          decisions: { allow: 1, deny: 2, requireApproval: 2 },
        },
      ],
      ["counts off the tally", { ...REC, decisions: { allow: 1, deny: 2, requireApproval: 1 } }],
      ["approval counted off", { ...REC, decisions: { allow: 1, deny: 3, requireApproval: 2 } }],
      ["allow counted off", { ...REC, decisions: { allow: 2, deny: 3, requireApproval: 1 } }],
      [
        "truncated below the cap",
        { ...REC, truncated: true, decisions: { allow: 2000, deny: 3, requireApproval: 1 } },
      ],
    ];
    for (const [name, rec] of cases)
      expect(
        readGatedPolicy(
          structural(() => rec),
          TRIAL,
        ),
        name,
      ).toEqual({
        ok: false,
        code: "POLICY_RECORD_INVALID",
      });
    expect(
      readGatedPolicy(
        structural(() => REC),
        TRIAL,
      ),
    ).toEqual({ ok: true, record: REC });
  });

  it("truncated logs: exactly the cap, more counted, no kind below its tally", () => {
    const cap = 1000;
    const entries = Array.from({ length: cap }, (_, i) =>
      i === cap - 2
        ? {
            actionSeq: i + 1,
            actuator: "linux-actuator.act",
            policyId: null,
            decision: "deny",
            code: "POLICY_ENGINE_ERROR",
          }
        : i === cap - 1
          ? {
              actionSeq: i + 1,
              actuator: "app-adapter.act",
              policyId: "pol-0123456789ab",
              decision: "require-approval",
              code: "POLICY_FLAGGED_SCREEN",
            }
          : {
              actionSeq: i + 1,
              actuator: "linux-actuator.act",
              policyId: null,
              decision: "allow",
              code: "POLICY_ALLOWED",
            },
    );
    const rec = (decisions: R3, truncated = true) => ({ ...REC, truncated, decisions, entries });
    type R3 = { allow: number; deny: number; requireApproval: number };
    const read = (r: unknown) =>
      readGatedPolicy(
        structural(() => r),
        TRIAL,
      );
    expect(read(rec({ allow: cap, deny: 1, requireApproval: 1 })).ok).toBe(true);
    expect(read(rec({ allow: cap - 2, deny: 1, requireApproval: 1 }, false)).ok).toBe(true);
    // Counts that satisfy every inequality but are not whole numbers are refused.
    expect(read(rec({ allow: cap + 0.5, deny: 1, requireApproval: 1 }))).toEqual({
      ok: false,
      code: "POLICY_RECORD_INVALID",
    });
    const bad: [string, R3][] = [
      ["no more counted than shown", { allow: cap - 2, deny: 1, requireApproval: 1 }],
      ["allow below its tally", { allow: cap - 3, deny: 10, requireApproval: 1 }],
      ["deny below its tally", { allow: cap + 5, deny: 0, requireApproval: 1 }],
      ["approval below its tally", { allow: cap + 5, deny: 1, requireApproval: 0 }],
    ];
    for (const [name, d] of bad)
      expect(read(rec(d)), name).toEqual({ ok: false, code: "POLICY_RECORD_INVALID" });
  });

  it("truncated logs: a total of exactly the bound is read, one more is refused as too large (round 2 finisher)", () => {
    const entries = Array.from({ length: EPISODE_POLICY_MAX_ENTRIES }, (_, i) => ({
      actionSeq: i + 1,
      actuator: "linux-actuator.act",
      policyId: null,
      decision: "allow",
      code: "POLICY_ALLOWED",
    }));
    // The total sums every kind, so the claim is spread across them.
    const read = (allow: number) =>
      readGatedPolicy(
        structural(() => ({
          ...REC,
          truncated: true,
          decisions: { allow, deny: 1, requireApproval: 1 },
          entries,
        })),
        TRIAL,
      );
    const atBound = read(EPISODE_POLICY_MAX_DECISIONS - 2);
    expect(atBound.ok && atBound.record.decisions).toEqual({
      allow: EPISODE_POLICY_MAX_DECISIONS - 2,
      deny: 1,
      requireApproval: 1,
    });
    expect(read(EPISODE_POLICY_MAX_DECISIONS - 1)).toEqual({
      ok: false,
      code: "POLICY_RECORD_TOO_LARGE",
    });
  });

  it("the harness-fault episode is still written, without the log, whenever the log cannot be read", async () => {
    const cases: [string, () => unknown, GatedPolicyRefusal][] = [
      ["null", () => null, "POLICY_RECORD_INVALID"],
      [
        "record() throws",
        () => {
          throw new Error(MARKER);
        },
        "POLICY_RECORD_UNREADABLE",
      ],
      [
        "oversized",
        () => ({ ...REC, entries: Array.from({ length: 5000 }, () => REC.entries[0]) }),
        "POLICY_RECORD_TOO_LARGE",
      ],
      ["planted", () => ({ ...REC, configSha256: home }), "POLICY_RECORD_INVALID"],
    ];
    for (const [name, record, code] of cases) {
      const base = dir("hf");
      const root = join(base, "store");
      const store = EpisodeStore.open(root, { simulated: true, host: HOST });
      const { opts } = trialOptions(base, []);
      await expect(
        runGatedTrialWithEpisode({ ...opts, policy: structural(record) }, captureFor(store, T)),
        name,
      ).rejects.toThrow(GatedTrialPolicyError);
      const ep = only(store);
      expect(ep.outcome, name).toBe("harness-fault");
      expect(ep.harness.fault, name).toEqual({ class: "harness-error", code });
      expect(ep.schema, name).toBe("myco.episode/1");
      expect("policy" in ep.harness, name).toBe(false);
      expect(ep.harness.flags.policy, name).toBe(true);
      expect(JSON.stringify(ep).includes("qzplant"), name).toBe(false);
    }
  });

  it("the transport threw and the log cannot be read: the transport's fault episode, without the log", async () => {
    const base = dir("hf-transport");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const { opts } = trialOptions(base, [], {
      runAgent: async () => {
        throw new Error("ssh dropped");
      },
    });
    const policy = structural(() => {
      throw new Error(MARKER);
    });
    await expect(
      runGatedTrialWithEpisode({ ...opts, policy }, captureFor(store, T)),
    ).rejects.toThrow("ssh dropped");
    const ep = only(store);
    expect(ep.outcome).toBe("harness-fault");
    expect(ep.harness.fault).toEqual({ class: "transport-error", code: null });
    expect("policy" in ep.harness).toBe(false);
    expect(readFileSync(join(base, "store", "STORE.json"), "utf8")).not.toContain(MARKER);
  });
});

describe("#918: the policy-record checker in every read order (#809 round-3 verdict, D6)", () => {
  // The round-3 D5 test above swaps a field from its Nth read on. That catches a copy read after
  // the check, never a check read after the copy, and it never swaps a field inside an entry or
  // lies about the list's length. These tests add the other three orders, every entry field, a
  // lying `length` and a list that grows mid-loop, and execute the two claims in
  // `src/gate/policy-record.ts` (`:165` the locals only, `:184` the length read once).
  type Entry = (typeof REC.entries)[number];
  const planted = ["/home/", "qzplant", "/policy.json"].join("");
  const ORDERS = ["from", "until", "only", "except"] as const;
  type Order = (typeof ORDERS)[number];
  const ORDER_TEXT: Record<Order, string> = {
    from: "from its Nth read on",
    until: "on every read up to and including the Nth",
    only: "on its Nth read only",
    except: "on every read but the Nth",
  };
  /** More reads than any checker of this record makes of one field. */
  const MAX_N = 7;

  /** Whether the field's kth read (1-based) answers with the swapped value. */
  function swappedOn(order: Order, n: number, k: number): boolean {
    if (order === "from") return k >= n;
    if (order === "until") return k <= n;
    if (order === "only") return k === n;
    return k !== n;
  }

  /** `target`, except that every read of `field` (a `get` or a descriptor read) is counted and answers with `swapped` in the given order. */
  function swapping<T extends object>(
    target: T,
    field: string,
    swapped: unknown,
    order: Order,
    n: number,
  ): T {
    let reads = 0;
    const pick = () => {
      reads += 1;
      return swappedOn(order, n, reads) ? swapped : (target as Record<string, unknown>)[field];
    };
    return new Proxy(target, {
      get(t, k, r) {
        return k === field ? pick() : Reflect.get(t, k, r);
      },
      getOwnPropertyDescriptor(t, k) {
        const desc = Reflect.getOwnPropertyDescriptor(t, k);
        return k === field && desc !== undefined ? { ...desc, value: pick() } : desc;
      },
    });
  }

  /** A fresh, unshared copy of the record as a guard bound to this trial writes it. */
  const fresh = () => ({
    ...REC,
    decisions: { ...REC.decisions },
    entries: REC.entries.map((x) => ({ ...x })),
  });

  // Each swapped value fails the check on its own (or, for the counts, the consistency rule), so
  // a checker that saw it refuses, and one that never saw it lands the record as given.
  const TOP: [string, unknown][] = [
    ["schema", "myco.policy.log/2"],
    ["runId", "run-OTHER"],
    ["runId", planted],
    ["taskId", "another-task"],
    ["taskId", planted],
    ["configSha256", planted],
    ["configSha256", `${"9".repeat(64)}\n`],
    ["truncated", true],
    ["decisions", { allow: 2, deny: 4, requireApproval: 2 }],
    ["decisions", { allow: 99, deny: 0, requireApproval: 0 }],
    ["decisions", { ...REC.decisions, other: 0 }],
    ["entries", []],
    ["entries", REC.entries.map((x, i) => (i === 1 ? { ...x, code: planted } : { ...x }))],
  ];
  const COUNTS: [string, unknown][] = [
    ["allow", REC.decisions.allow + 1],
    ["deny", REC.decisions.deny + 1],
    ["requireApproval", REC.decisions.requireApproval + 1],
    ["allow", REC.decisions.allow + 7],
    ["deny", REC.decisions.deny + 7],
    ["requireApproval", REC.decisions.requireApproval + 7],
    ["allow", -1],
    ["deny", 2.5],
    ["requireApproval", "1"],
    ["allow", 2_000_000],
  ];
  const LIST: [string, unknown][] = [
    ["length", REC.entries.length - 1],
    ["length", REC.entries.length + 1],
    ["length", 0],
    ["length", 5000],
    ...REC.entries.map((x, i): [string, unknown] => [String(i), { ...x, code: planted }]),
  ];
  const ENTRY: [keyof Entry, unknown][] = [
    ["actionSeq", 99],
    ["actuator", planted],
    ["policyId", planted],
    ["decision", planted],
    ["code", planted],
  ];

  interface Case {
    readonly label: string;
    /** Every read the checker can make of the field is swapped, so it can only refuse. */
    readonly mustRefuse: boolean;
    readonly make: () => unknown;
  }

  function cases(order: Order): Case[] {
    const out: Case[] = [];
    for (let n = 1; n <= MAX_N; n++) {
      const at = `, swapped ${ORDER_TEXT[order]} (N = ${n})`;
      const mustRefuse = (order === "from" && n === 1) || (order === "until" && n === MAX_N);
      for (const [j, [f, v]] of TOP.entries())
        out.push({
          label: `record.${f} #${j}${at}`,
          mustRefuse,
          make: () => swapping(fresh(), f, v, order, n),
        });
      for (const [j, [f, v]] of COUNTS.entries())
        out.push({
          label: `decisions.${f} #${j}${at}`,
          mustRefuse,
          make: () => {
            const r = fresh();
            return { ...r, decisions: swapping(r.decisions, f, v, order, n) };
          },
        });
      for (const [j, [f, v]] of LIST.entries())
        out.push({
          label: `entries.${f} #${j}${at}`,
          mustRefuse,
          make: () => {
            const r = fresh();
            return { ...r, entries: swapping(r.entries, f, v, order, n) };
          },
        });
      for (let i = 0; i < REC.entries.length; i++)
        for (const [f, v] of ENTRY)
          out.push({
            label: `entries[${i}].${f}${at}`,
            mustRefuse,
            make: () => {
              const r = fresh();
              r.entries[i] = swapping(r.entries[i] as Entry, f, v, order, n);
              return r;
            },
          });
    }
    return out;
  }

  type Attempt = { readonly refused: GatedPolicyRefusal } | { readonly policy: unknown };

  /** One trial through `runGatedTrial` whose guard returns `make()`: a listed refusal, or the decided outcome's `policy`. */
  async function attempt(label: string, make: () => unknown): Promise<Attempt> {
    const { opts } = trialOptions(dir("order"), []);
    let outcome: Awaited<ReturnType<typeof runGatedTrial>>;
    try {
      outcome = await runGatedTrial({ ...opts, policy: structural(make) });
    } catch (e) {
      expect(e, label).toBeInstanceOf(GatedTrialPolicyError);
      const err = e as GatedTrialPolicyError;
      expect(GATED_POLICY_REFUSALS, label).toContain(err.code);
      expect(err.message, label).toBe(err.code);
      expect(String(err.stack), label).not.toContain("qzplant");
      return { refused: err.code };
    }
    if (outcome.status !== "decided") throw new Error(`${label}: not decided`);
    expect(outcome.policy, label).toBeDefined();
    return { policy: outcome.policy };
  }

  for (const order of ORDERS)
    it(`scope 1, 2, 4 (X1-X4, X7): a field of the record, its decisions, its list or any entry swapped ${ORDER_TEXT[order]} is refused by a listed code or lands exactly the record as given`, async () => {
      let landed = 0;
      let refused = 0;
      for (const { label, mustRefuse, make } of cases(order)) {
        const r = await attempt(label, make);
        if ("refused" in r) {
          refused += 1;
          continue;
        }
        expect(mustRefuse, `${label}: admitted though every read was swapped`).toBe(false);
        // What is stored is what was checked: the record as given, never the swapped value.
        expect(r.policy, label).toEqual(REC);
        expect(Object.isFrozen(r.policy), label).toBe(true);
        expect(JSON.stringify(r.policy).includes("qzplant"), label).toBe(false);
        landed += 1;
      }
      // The probe is not degenerate: some reads landed and some were refused in this order.
      expect(landed).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    }, 120_000);

  /** A valid allow entry numbered `seq`. */
  const allowAt = (seq: number): Entry => ({
    actionSeq: seq,
    actuator: "linux-actuator.act",
    policyId: null,
    decision: "allow",
    code: "POLICY_ALLOWED",
  });
  const HELD = 1500;
  /** REC's five entries, then valid allow entries numbered 6..HELD. */
  const held = (): Entry[] => [
    ...REC.entries.map((x) => ({ ...x })),
    ...Array.from({ length: HELD - REC.entries.length }, (_, i) =>
      allowAt(i + 1 + REC.entries.length),
    ),
  ];
  /** The tally of `held()`: what a checker that iterated every held entry would count. */
  const HELD_TALLY = {
    allow: REC.decisions.allow + HELD - REC.entries.length,
    deny: REC.decisions.deny,
    requireApproval: REC.decisions.requireApproval,
  };

  /** `list`, except that its `length` descriptor answers `said(k)` on the kth descriptor read; a `get` of `length` is not trapped (the real length). */
  function lyingLength(list: Entry[], said: (k: number) => number): Entry[] {
    let k = 0;
    return new Proxy(list, {
      getOwnPropertyDescriptor(t, key) {
        const desc = Reflect.getOwnPropertyDescriptor(t, key);
        if (key !== "length" || desc === undefined) return desc;
        k += 1;
        return { ...desc, value: said(k) };
      },
    });
  }

  it("scope 3 (X5): a list whose length descriptor says 5 while it holds 1500 valid entries is read as 5 entries, never past the cap", async () => {
    expect(HELD).toBeGreaterThan(EPISODE_POLICY_MAX_ENTRIES);
    // Counts that match all 1500: a checker reading only the 5 the descriptor names refuses.
    const whole = await attempt("whole tally", () => ({
      ...REC,
      truncated: false,
      decisions: { ...HELD_TALLY },
      entries: lyingLength(held(), () => REC.entries.length),
    }));
    expect(whole).toEqual({ refused: "POLICY_RECORD_INVALID" });
    // Counts that match the 5: the record as given, exactly the 5 entries the descriptor names.
    const five = await attempt("five", () => ({
      ...REC,
      decisions: { ...REC.decisions },
      entries: lyingLength(held(), () => REC.entries.length),
    }));
    expect(five).toEqual({ policy: REC });
  });

  it("scope 5, claim :184 (X5): a proxy cannot grow the list mid-loop; the length is read once, before any entry", async () => {
    // The list grows to 1500 valid entries when its first entry is read.
    const growing = () => {
      const target = REC.entries.map((x) => ({ ...x }));
      let grown = false;
      const proxy = new Proxy(target, {
        getOwnPropertyDescriptor(t, key) {
          if (key === "0" && !grown) {
            grown = true;
            t.push(...held().slice(REC.entries.length));
          }
          return Reflect.getOwnPropertyDescriptor(t, key);
        },
      });
      return { target, proxy };
    };
    const g1 = growing();
    const r1 = await attempt("grows, counts of the 5", () => ({
      ...REC,
      decisions: { ...REC.decisions },
      entries: g1.proxy,
    }));
    expect(g1.target).toHaveLength(HELD); // it did grow, mid-loop
    expect(r1).toEqual({ policy: REC });
    const g2 = growing();
    const r2 = await attempt("grows, counts of the 1500", () => ({
      ...REC,
      decisions: { ...HELD_TALLY },
      entries: g2.proxy,
    }));
    expect(g2.target).toHaveLength(HELD);
    expect(r2).toEqual({ refused: "POLICY_RECORD_INVALID" });
    // A length descriptor that answers 5 on its first read and 1500 on every later one.
    let lengthReads = 0;
    const r3 = await attempt("length 5 then 1500", () => ({
      ...REC,
      decisions: { ...REC.decisions },
      entries: lyingLength(held(), (k) => {
        lengthReads = k;
        return k === 1 ? REC.entries.length : HELD;
      }),
    }));
    expect(r3).toEqual({ policy: REC });
    expect(lengthReads).toBe(1);
  });

  type Rec = typeof REC;

  /**
   * One trial whose guard returns `rec` with the record, its decisions, its list and every entry
   * wrapped in a proxy that counts each `get` and each descriptor read. It must land `rec` as
   * given, with no `get` at all and each value read through its descriptor exactly as often as
   * `snapshot` reads it: twice per object field (once by the engine inside `Object.keys`, its
   * enumerability probe, whose value is discarded; once for the copy that every check and the
   * stored record use), once for the list's length and once per element (the list is never passed
   * to `Object.keys`). A third read anywhere is a re-read.
   */
  async function expectLocalsOnly(rec: Rec): Promise<void> {
    const gets: string[] = [];
    const descriptorReads: Record<string, number> = {};
    const counting = <T extends object>(name: string, target: T): T =>
      new Proxy(target, {
        get(t, k, r) {
          gets.push(`${name}.${String(k)}`);
          return Reflect.get(t, k, r);
        },
        getOwnPropertyDescriptor(t, k) {
          const key = `${name}.${String(k)}`;
          descriptorReads[key] = (descriptorReads[key] ?? 0) + 1;
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
      });
    const r = await attempt("counting", () =>
      counting("record", {
        ...rec,
        decisions: counting("decisions", { ...rec.decisions }),
        entries: counting(
          "entries",
          rec.entries.map((x, i) => counting(`entries[${i}]`, { ...x })),
        ),
      }),
    );
    expect(r).toEqual({ policy: rec });
    // No value is ever taken by a `get`: not a field of the record, of its decisions or of an
    // entry, not the list's length and not an element.
    expect(gets).toEqual([]);
    const expected: Record<string, number> = {};
    for (const k of Object.keys(rec)) expected[`record.${k}`] = 2;
    for (const k of Object.keys(rec.decisions)) expected[`decisions.${k}`] = 2;
    expected["entries.length"] = 1;
    for (const [i, x] of rec.entries.entries()) {
      expected[`entries.${i}`] = 1;
      for (const k of Object.keys(x)) expected[`entries[${i}].${k}`] = 2;
    }
    expect(descriptorReads).toEqual(expected);
  }

  it("scope 5, claim :165 on the untruncated record (X1-X5, X7): the field checks, the entry checks, the untruncated arm of the consistency rule and the stored copy take no value by get, and read each value through its descriptor only as often as snapshot does", async () => {
    expect(REC.truncated).toBe(false);
    await expectLocalsOnly(REC);
  });

  // Round 2, D1: every record above is untruncated, so under a proxy the checker only ever took
  // the untruncated arm of the consistency rule. The two records below take the truncated arm:
  // exactly the cap of valid entries (REC's five, which cover every code rule, then allow
  // entries), and counts past the cap with no kind below its tally. Two are needed because one
  // swapped count cannot both keep the total past the cap and drop a kind below its tally, and
  // also bring the total down to exactly the cap with every kind at or above its tally.
  /** The cap of valid entries: REC's five, then allow entries numbered 6..cap. */
  const truncatedEntries = (): Entry[] => [
    ...REC.entries.map((x) => ({ ...x })),
    ...Array.from({ length: EPISODE_POLICY_MAX_ENTRIES - REC.entries.length }, (_, i) =>
      allowAt(i + 1 + REC.entries.length),
    ),
  ];
  /** The tally of `truncatedEntries()`. */
  const T_TALLY = {
    allow: REC.decisions.allow + EPISODE_POLICY_MAX_ENTRIES - REC.entries.length,
    deny: REC.decisions.deny,
    requireApproval: REC.decisions.requireApproval,
  };
  const truncatedRec = (decisions: Rec["decisions"]): Rec => ({
    ...REC,
    truncated: true,
    decisions,
    entries: truncatedEntries(),
  });

  interface Truncated {
    readonly name: string;
    /** A valid truncated record. */
    readonly rec: Rec;
    /** Swapped counts, each refused on its own by the truncated arm (or the size bound). */
    readonly counts: [string, unknown][];
  }
  const TRUNCATED: readonly Truncated[] = [
    {
      // One allow counted past the cap: the total is the cap plus one.
      name: "edge",
      rec: truncatedRec({ ...T_TALLY, allow: T_TALLY.allow + 1 }),
      // A total of exactly the cap, every kind at its tally: nothing was dropped. V13 (a total
      // re-summed from the decisions object) lands this.
      counts: [["allow", T_TALLY.allow]],
    },
    {
      // Ten of each kind counted past the cap: a kind can fall below its tally while the total
      // stays past the cap.
      name: "wide",
      rec: truncatedRec({
        allow: T_TALLY.allow + 10,
        deny: T_TALLY.deny + 10,
        requireApproval: T_TALLY.requireApproval + 10,
      }),
      // A kind counted below its tally. V2 (the three counts re-read from the decisions object)
      // lands these.
      counts: [
        ["allow", T_TALLY.allow - 1],
        ["deny", T_TALLY.deny - 1],
        ["requireApproval", T_TALLY.requireApproval - 1],
        ["allow", EPISODE_POLICY_MAX_DECISIONS],
      ],
    },
  ];
  const freshOf = (rec: Rec) => (): Rec => ({
    ...rec,
    decisions: { ...rec.decisions },
    entries: truncatedEntries(),
  });

  // Each swapped value fails on its own, so a checker that saw it refuses, and one that never saw
  // it lands the record as given.
  const T_TOP: [string, unknown][] = [
    ["truncated", false],
    ["decisions", { ...T_TALLY }],
    ["decisions", { ...T_TALLY, allow: T_TALLY.allow - 1, deny: T_TALLY.deny + 50 }],
  ];
  const T_LIST: [string, unknown][] = [
    // Fewer entries than the cap. V1 (a `get` of the list's length) lands these.
    ["length", REC.entries.length],
    ["length", EPISODE_POLICY_MAX_ENTRIES - 1],
    ["length", 0],
    ["length", EPISODE_POLICY_MAX_ENTRIES + 1],
  ];

  function truncatedCases(t: Truncated, order: Order): Case[] {
    const fresh = freshOf(t.rec);
    const out: Case[] = [];
    for (let n = 1; n <= MAX_N; n++) {
      const at = `, swapped ${ORDER_TEXT[order]} (N = ${n})`;
      const mustRefuse = (order === "from" && n === 1) || (order === "until" && n === MAX_N);
      for (const [j, [f, v]] of T_TOP.entries())
        out.push({
          label: `${t.name}: record.${f} #${j}${at}`,
          mustRefuse,
          make: () => swapping(fresh(), f, v, order, n),
        });
      for (const [j, [f, v]] of t.counts.entries())
        out.push({
          label: `${t.name}: decisions.${f} #${j}${at}`,
          mustRefuse,
          make: () => {
            const r = fresh();
            return { ...r, decisions: swapping(r.decisions, f, v, order, n) };
          },
        });
      for (const [j, [f, v]] of T_LIST.entries())
        out.push({
          label: `${t.name}: entries.${f} #${j}${at}`,
          mustRefuse,
          make: () => {
            const r = fresh();
            return { ...r, entries: swapping(r.entries, f, v, order, n) };
          },
        });
    }
    return out;
  }

  it("round 2, D1: both truncated records are read as given, and every swapped value, given plainly, is refused", () => {
    expect(T_TALLY.deny).toBeGreaterThan(0);
    expect(T_TALLY.requireApproval).toBeGreaterThan(0);
    for (const t of TRUNCATED) {
      expect(t.rec.entries, t.name).toHaveLength(EPISODE_POLICY_MAX_ENTRIES);
      const { allow, deny, requireApproval } = t.rec.decisions;
      expect(allow + deny + requireApproval, t.name).toBeGreaterThan(EPISODE_POLICY_MAX_ENTRIES);
      const fresh = freshOf(t.rec);
      expect(readGatedPolicy(structural(fresh), TRIAL), t.name).toEqual({
        ok: true,
        record: t.rec,
      });
      // The probe below compares like with like: each swap alone is a refusal.
      const plain: [string, () => unknown][] = [
        ...t.counts.map(([f, v]): [string, () => unknown] => [
          `decisions.${f} = ${String(v)}`,
          () => ({ ...fresh(), decisions: { ...t.rec.decisions, [f]: v } }),
        ]),
        ...T_TOP.map(([f, v]): [string, () => unknown] => [
          `record.${f}`,
          () => ({ ...fresh(), [f]: v }),
        ]),
        ...T_LIST.map(([, v]): [string, () => unknown] => [
          `entries.length = ${String(v)}`,
          () => {
            const r = fresh();
            const len = v as number;
            const entries =
              len <= r.entries.length
                ? r.entries.slice(0, len)
                : [...r.entries, allowAt(r.entries.length + 1)];
            return { ...r, entries };
          },
        ]),
      ];
      for (const [label, make] of plain)
        expect(readGatedPolicy(structural(make), TRIAL).ok, `${t.name}: ${label}`).toBe(false);
    }
  });

  for (const order of ORDERS)
    it(`round 2, D1 (V1, V2, V13): on a truncated record, a count, \`truncated\`, the decisions object or the list's length swapped ${ORDER_TEXT[order]} is refused by a listed code or lands exactly the record as given`, async () => {
      for (const t of TRUNCATED) {
        let landed = 0;
        let refused = 0;
        for (const { label, mustRefuse, make } of truncatedCases(t, order)) {
          const r = await attempt(label, make);
          if ("refused" in r) {
            refused += 1;
            continue;
          }
          expect(mustRefuse, `${label}: admitted though every read was swapped`).toBe(false);
          // What is stored is what was checked: the record as given, never the swapped value.
          expect(r.policy, label).toEqual(t.rec);
          expect(Object.isFrozen(r.policy), label).toBe(true);
          landed += 1;
        }
        // The probe is not degenerate: some reads landed and some were refused in this order.
        expect(landed, t.name).toBeGreaterThan(0);
        expect(refused, t.name).toBeGreaterThan(0);
      }
    }, 120_000);

  it("round 2, D1, claim :165 on both truncated records (V1, V2, V13): the field checks, the entry checks, the truncated arm of the consistency rule and the stored copy take no value by get, and read each value through its descriptor only as often as snapshot does", async () => {
    for (const t of TRUNCATED) {
      expect(t.rec.truncated, t.name).toBe(true);
      await expectLocalsOnly(t.rec);
    }
  }, 120_000);
});

describe("the episode: harness.policy comes from the guard, never the caller", () => {
  it("decided: the episode's log is the run record's (without the binding), as a myco.episode/2", async () => {
    const base = dir("ep");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const guard = boundGuard();
    const { opts, t } = trialOptions(base, [], { guard });
    const capture = captureFor(store, t, {
      harness: {
        arm: "myco-gate",
        plannerModelId: "simulated:episode-test",
        outputCeiling: null,
        flags: { policy: null, handoff: null },
      },
    });
    const { outcome, episode } = await runGatedTrialWithEpisode(opts, capture);
    expect(episode.status).toBe("written");
    if (outcome.status !== "decided" || outcome.policy === undefined)
      throw new Error("not decided");
    const ep = only(store);
    expect(ep.outcome).toBe("verified");
    expect(ep.schema).toBe("myco.episode/2");
    const { runId: _r, taskId: _t, ...log } = outcome.policy;
    expect(ep.harness.policy).toEqual(log);
    expect(ep.harness.flags.policy).toBe(true);
    expect(JSON.stringify(ep).includes(MARKER)).toBe(false);
  });

  it("decided: the episode keeps the run record's own snapshot, not a second read of the guard", async () => {
    const base = dir("ep-once");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const { opts, t } = trialOptions(base, []);
    let reads = 0;
    const policy = structural(() => {
      reads += 1;
      // Each read answers differently (as a guard would after another decision).
      return { ...REC, configSha256: String(reads).repeat(64) };
    });
    const { outcome } = await runGatedTrialWithEpisode({ ...opts, policy }, captureFor(store, t));
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(reads).toBe(1);
    expect(only(store).harness.policy?.configSha256).toBe(outcome.policy?.configSha256);
  });

  it("a log the caller smuggles into its capture is dropped; without a guard there is none", async () => {
    const base = dir("ep-smuggle");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const { opts, t } = trialOptions(base, []);
    const capture = captureFor(store, t);
    const smuggling = {
      ...capture,
      harness: { ...capture.harness, policy: POLICY_RECORD },
    } as typeof capture;
    const { episode } = await runGatedTrialWithEpisode(opts, smuggling);
    expect(episode.status).toBe("written");
    const ep = only(store);
    expect(ep.schema).toBe("myco.episode/1");
    expect("policy" in ep.harness).toBe(false);
    expect(ep.harness.flags.policy).toBeNull();
  });

  it("the transport threw: the harness-fault episode still carries the guard's log", async () => {
    const base = dir("ep-throw");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const guard = boundGuard();
    const { opts, t } = trialOptions(base, [], {
      guard,
      runAgent: async () => {
        throw new Error("ssh dropped");
      },
    });
    await expect(runGatedTrialWithEpisode(opts, captureFor(store, t))).rejects.toThrow(
      "ssh dropped",
    );
    const ep = only(store);
    expect(ep.outcome).toBe("harness-fault");
    expect(ep.schema).toBe("myco.episode/2");
    const { runId: _r, taskId: _t, ...log } = guard.record();
    expect(ep.harness.policy).toEqual(log);
    expect(ep.harness.policy?.entries).toHaveLength(3);
    expect(ep.harness.flags.policy).toBe(true);
  });

  it("the launch was refused: the episode carries the guard's (empty) log", async () => {
    const base = dir("ep-refused");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const guard = boundGuard();
    const { opts, t } = trialOptions(base, [], { guard });
    const p = plan(base);
    const { outcome } = await runGatedTrialWithEpisode(
      {
        ...opts,
        plan: {
          ...p,
          mcpServers: { ...p.mcpServers, shell: { command: "bash", args: [], env: {} } },
        },
      },
      captureFor(store, t),
    );
    expect(outcome.status).toBe("refused");
    const ep = only(store);
    expect(ep.outcome).toBe("launch-refused");
    expect(ep.harness.policy).toMatchObject({
      entries: [],
      decisions: { allow: 0, deny: 0, requireApproval: 0 },
      configSha256: guard.configSha256,
    });
  });

  it("a caller claiming policies on without a guard: the flag follows the guard (false), and the outcome is unchanged", async () => {
    const base = dir("ep-claim");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const { opts, t } = trialOptions(base, []);
    const capture = captureFor(store, t, {
      harness: {
        arm: "myco-gate",
        plannerModelId: "simulated:episode-test",
        outputCeiling: null,
        flags: { policy: true },
      },
    });
    const { outcome, episode } = await runGatedTrialWithEpisode(opts, capture);
    expect(outcome.status).toBe("decided");
    if (outcome.status === "decided") expect(outcome.result.verdict).toBe("verified");
    expect(episode.status).toBe("written");
    const ep = only(store);
    expect(ep.harness.flags.policy).toBe(false);
    expect(ep.schema).toBe("myco.episode/1");
  });
});

/**
 * #600: the host guard's decision log reaches the run record (`runGatedTrial`'s `decided`
 * outcome, `policy`) and the episode (`harness.policy`) from the guard itself.
 *
 * - The run record's field is one snapshot of the guard, read after the agent stopped and the
 *   gate decided; without a guard there is no field, and the verdict is the same either way.
 * - The episode writer takes the log from the guard (via the outcome, or the guard itself when
 *   the trial threw or was refused), never from the caller's capture, and the policy flag
 *   follows it. A caller claiming policies on without a guard gets no episode (POLICY), and the
 *   trial's outcome is unchanged.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGatedTrialWithEpisode } from "../../src/episode/gated.ts";
import { EpisodeStore, readStoreDir } from "../../src/episode/store.ts";
import type { Episode } from "../../src/episode/types.ts";
import { runGatedTrial } from "../../src/gate/gated-trial.ts";
import type { ActionFacts } from "../../src/policy/engine.ts";
import type { PolicyGuard } from "../../src/policy/guard.ts";
import { ALL_RULES, fixture, guardFor, MARKER } from "../policy/helpers.ts";
import {
  captureFor,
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
  over: { guard?: PolicyGuard; runAgent?: () => Promise<void> } = {},
) {
  const t = task("none");
  return {
    t,
    opts: {
      vault: vaultIn(base),
      runId: "run-pol",
      taskId: t.taskId,
      tasks: registry(t),
      plan: plan(base),
      oracleSources: ORACLE_SOURCES,
      onDecision: () => {
        calls.push("gate");
      },
      ...(over.guard
        ? {
            policy: {
              record: () => {
                calls.push("record");
                return (over.guard as PolicyGuard).record();
              },
            },
          }
        : {}),
      transport: {
        async runAgent() {
          calls.push("runAgent");
          if (over.guard) act(over.guard);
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

describe("the run record: runGatedTrial's decided outcome carries the guard's log", () => {
  it("one snapshot, read after the agent stopped and the gate decided; frozen", async () => {
    const calls: string[] = [];
    const guard = guardFor(fixture(), ALL_RULES);
    const { opts } = trialOptions(dir("rr"), calls, { guard });
    const outcome = await runGatedTrial(opts);
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(calls.filter((c) => c === "record")).toHaveLength(1);
    expect(calls.indexOf("record")).toBeGreaterThan(calls.indexOf("agent-stopped"));
    expect(calls.indexOf("record")).toBeGreaterThan(calls.lastIndexOf("gate"));
    expect(outcome.policy).toEqual(guard.record());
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
    expect(Object.isFrozen(outcome.policy?.entries[0])).toBe(true);
  });

  it("a copy, field by field: extra fields on the guard's record never ride along", async () => {
    const calls: string[] = [];
    const { opts } = trialOptions(dir("rr-copy"), calls);
    const loud = {
      ...POLICY_RECORD,
      rules: ["keep-original"],
      entries: POLICY_RECORD.entries.map((e) => ({ ...e, text: MARKER })),
    };
    const outcome = await runGatedTrial({ ...opts, policy: { record: () => loud } });
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(outcome.policy).toEqual(POLICY_RECORD);
    expect(JSON.stringify(outcome.policy).includes(MARKER)).toBe(false);
  });

  it("no guard: no policy field, and the verdict is the policed run's verdict", async () => {
    const a: string[] = [];
    const b: string[] = [];
    const plain = await runGatedTrial(trialOptions(dir("rr-plain"), a).opts);
    const policed = await runGatedTrial(
      trialOptions(dir("rr-pol"), b, { guard: guardFor(fixture(), ALL_RULES) }).opts,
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

describe("the episode: harness.policy comes from the guard, never the caller", () => {
  it("decided: the episode's log is the run record's, and the flag follows it", async () => {
    const base = dir("ep");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const guard = guardFor(fixture(), ALL_RULES);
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
    if (outcome.status !== "decided") throw new Error("not decided");
    const ep = only(store);
    expect(ep.outcome).toBe("verified");
    expect(ep.harness.policy).toEqual(outcome.policy);
    expect(ep.harness.flags.policy).toBe(true);
    expect(JSON.stringify(ep).includes(MARKER)).toBe(false);
  });

  it("decided: the episode keeps the run record's own snapshot, not a second read of the guard", async () => {
    const base = dir("ep-once");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const { opts, t } = trialOptions(base, []);
    let reads = 0;
    const policy = {
      record: () => {
        reads += 1;
        // Each read answers differently (as a guard would after another decision).
        return { ...POLICY_RECORD, configSha256: String(reads).repeat(64) };
      },
    };
    const { outcome } = await runGatedTrialWithEpisode({ ...opts, policy }, captureFor(store, t));
    if (outcome.status !== "decided") throw new Error("not decided");
    expect(reads).toBe(1);
    expect(only(store).harness.policy).toEqual(outcome.policy);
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
    expect("policy" in ep.harness).toBe(false);
    expect(ep.harness.flags.policy).toBeNull();
  });

  it("the transport threw: the harness-fault episode still carries the guard's log", async () => {
    const base = dir("ep-throw");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const guard = guardFor(fixture(), ALL_RULES);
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
    expect(ep.harness.policy).toEqual(guard.record());
    expect(ep.harness.policy?.entries).toHaveLength(3);
    expect(ep.harness.flags.policy).toBe(true);
  });

  it("the launch was refused: the episode carries the guard's (empty) log", async () => {
    const base = dir("ep-refused");
    const store = EpisodeStore.open(join(base, "store"), { simulated: true, host: HOST });
    const guard = guardFor(fixture(), ALL_RULES);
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

  it("a caller claiming policies on without a guard gets no episode, and the outcome is unchanged", async () => {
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
    expect(episode.status).toBe("refused");
    expect(readStoreDir(store.root).episodes).toHaveLength(0);
  });
});

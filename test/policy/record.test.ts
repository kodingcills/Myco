/**
 * #600: the host guard's decision log as the run record and the episode keep it
 * (`PolicyGuard.record()`, `myco.policy.log/1`). It is built field by field from the host log,
 * holds closed values only, carries nothing the agent sent, and is a frozen snapshot. The
 * episode schema mirrors the engine's closed lists (it cannot import them); this file pins the
 * mirror equal, and shows a real guard's record is one `validateEpisode` accepts.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EPISODE_POLICY_ACTUATORS,
  EPISODE_POLICY_CODES,
  EPISODE_POLICY_DECISIONS,
  EPISODE_POLICY_ID_PATTERN,
  EPISODE_POLICY_LOG_SCHEMA,
  EPISODE_POLICY_MAX_ENTRIES,
  EPISODE_POLICY_RULE_CODES,
} from "../../schemas/episode.ts";
import { buildEpisode } from "../../src/episode/build.ts";
import { readGatedPolicy } from "../../src/gate/policy-record.ts";
import {
  ACTUATOR_IDS,
  POLICY_DECISION_CODES,
  POLICY_DECISIONS,
  POLICY_RULE_KINDS,
  RULE_CODE,
} from "../../src/policy/codes.ts";
import { type ActionFacts, createPolicyEngine, PolicyScopeError } from "../../src/policy/engine.ts";
import {
  MAX_POLICY_RECORD_ENTRIES,
  POLICY_LOG_SCHEMA,
  PolicyActuatorError,
  PolicyGuard,
  startPolicy,
  UnrecognisedAction,
} from "../../src/policy/guard.ts";
import { draft, HOST } from "../episode/helpers.ts";
import {
  ALL_RULES,
  fixture,
  guardFor,
  MARKER,
  oneRule,
  POLICED_ARM_TOOLS,
  TRIAL,
  writeConfig,
} from "./helpers.ts";

const NONE: ActionFacts = {
  writes: [],
  deletes: [],
  launches: [],
  credentialInput: false,
  destructive: 0,
};

/** A guard that has decided one action of every shape the guard can record. */
function busyGuard(): { guard: PolicyGuard; invalid: PolicyGuard } {
  const f = fixture();
  let flagged = false;
  const guard = guardFor(f, ALL_RULES, { screen: () => flagged });
  guard.decide("linux-actuator.act", () => NONE); // allow
  guard.decide("app-adapter.act", () => ({ ...NONE, credentialInput: true })); // rule deny
  guard.decide("cross-app.calc-set", () => ({ ...NONE, writes: [f.outside] })); // rule deny
  guard.decide("action-router.policy", () => {
    throw new UnrecognisedAction();
  }); // no-rule deny
  flagged = true;
  guard.decide("desktop-transport.act", () => NONE); // rule require-approval
  const invalid = guardFor(fixture(), "{");
  invalid.decide("cross-app.writer-append", () => NONE); // unparseable config
  return { guard, invalid };
}

describe("PolicyGuard.record(): the decision log for the run record and the episode", () => {
  it("holds every logged decision, field by field, with the config hash once and the counts", () => {
    const { guard } = busyGuard();
    const r = guard.record();
    expect(r.schema).toBe(POLICY_LOG_SCHEMA);
    expect(r.schema).toBe("myco.policy.log/1");
    expect(r.configSha256).toBe(guard.configSha256);
    expect(r.truncated).toBe(false);
    expect(r.entries).toEqual(guard.log().map(({ configSha256: _h, ...rest }) => rest));
    expect(r.entries.map((e) => [e.actionSeq, e.decision, e.code])).toEqual([
      [1, "allow", "POLICY_ALLOWED"],
      [2, "deny", "POLICY_CREDENTIAL_INPUT"],
      [3, "deny", "POLICY_WRITE_OUTSIDE_SCOPE"],
      [4, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [5, "require-approval", "POLICY_FLAGGED_SCREEN"],
    ]);
    expect(r.decisions).toEqual({ allow: 1, deny: 3, requireApproval: 1 });
    expect(r.decisions).toEqual(guard.row("B+O", "t1").decisions);
  });

  it("carries exactly the closed keys: no hash per entry, no rule name, nothing else", () => {
    const r = busyGuard().guard.record();
    expect(Object.keys(r).sort()).toEqual(
      ["configSha256", "decisions", "entries", "runId", "schema", "taskId", "truncated"].sort(),
    );
    // #600 round 2: bound to its trial.
    expect({ runId: r.runId, taskId: r.taskId }).toEqual(TRIAL);
    for (const e of r.entries)
      expect(Object.keys(e).sort()).toEqual(
        ["actionSeq", "actuator", "code", "decision", "policyId"].sort(),
      );
    const ids = r.entries.map((e) => e.policyId).filter((id) => id !== null);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toMatch(new RegExp(EPISODE_POLICY_ID_PATTERN));
    // The config's own rule names never appear (the id is opaque).
    const s = JSON.stringify(r);
    for (const name of ALL_RULES.policies.map((p) => p.id)) expect(s).not.toContain(name);
  });

  it("nothing the agent sent reaches it: a planted marker in paths, apps and an error never appears", () => {
    const f = fixture();
    const g = guardFor(f, ALL_RULES);
    g.decide("app-adapter.act", () => ({ ...NONE, writes: [join(f.docDir, MARKER)] }));
    g.decide("desktop-transport.act", () => ({ ...NONE, writes: [join(f.root, MARKER)] }));
    g.decide("desktop-transport.act", () => ({ ...NONE, launches: [MARKER] }));
    g.decide("linux-actuator.act", () => {
      throw new Error(MARKER);
    });
    const r = g.record();
    expect(r.entries).toHaveLength(4);
    expect(JSON.stringify(r).includes(MARKER)).toBe(false);
    expect(JSON.stringify(r).includes(f.root)).toBe(false);
  });

  it("is a frozen snapshot: later decisions and writes to it change nothing", () => {
    const f = fixture();
    const g = guardFor(f, ALL_RULES);
    g.decide("linux-actuator.act", () => NONE);
    const r = g.record();
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.decisions)).toBe(true);
    expect(Object.isFrozen(r.entries)).toBe(true);
    for (const e of r.entries) expect(Object.isFrozen(e)).toBe(true);
    g.decide("linux-actuator.act", () => ({ ...NONE, credentialInput: true }));
    expect(r.entries).toHaveLength(1);
    expect(r.decisions).toEqual({ allow: 1, deny: 0, requireApproval: 0 });
    expect(g.record().entries).toHaveLength(2);
    // The guard's own log is untouched by anything done to a record.
    expect(() => {
      (r.entries as unknown as unknown[]).push({});
    }).toThrow();
    expect(g.log()).toHaveLength(2);
  });

  it("keeps the first MAX entries, marks the rest truncated, and counts the whole log", () => {
    const g = guardFor(fixture(), oneRule({ kind: "no-credential-input", effect: "deny" }));
    for (let i = 0; i < MAX_POLICY_RECORD_ENTRIES; i++) g.decide("linux-actuator.act", () => NONE);
    const atCap = g.record();
    expect(atCap.entries).toHaveLength(MAX_POLICY_RECORD_ENTRIES);
    expect(atCap.truncated).toBe(false);
    g.decide("linux-actuator.act", () => ({ ...NONE, credentialInput: true }));
    g.decide("linux-actuator.act", () => ({ ...NONE, credentialInput: true }));
    const over = g.record();
    expect(over.truncated).toBe(true);
    expect(over.entries).toHaveLength(MAX_POLICY_RECORD_ENTRIES);
    expect(over.entries.at(-1)?.actionSeq).toBe(MAX_POLICY_RECORD_ENTRIES);
    // The counts still see the two denials the entries leave out.
    expect(over.decisions).toEqual({
      allow: MAX_POLICY_RECORD_ENTRIES,
      deny: 2,
      requireApproval: 0,
    });
  });
});

describe("the episode schema's mirror of the engine's closed lists", () => {
  it("is equal, list by list", () => {
    expect(EPISODE_POLICY_LOG_SCHEMA).toBe(POLICY_LOG_SCHEMA);
    expect(EPISODE_POLICY_MAX_ENTRIES).toBe(MAX_POLICY_RECORD_ENTRIES);
    expect([...EPISODE_POLICY_DECISIONS]).toEqual([...POLICY_DECISIONS]);
    expect([...EPISODE_POLICY_CODES]).toEqual([...POLICY_DECISION_CODES]);
    expect([...EPISODE_POLICY_ACTUATORS]).toEqual([...ACTUATOR_IDS]);
    expect([...EPISODE_POLICY_RULE_CODES]).toEqual(POLICY_RULE_KINDS.map((k) => RULE_CODE[k]));
  });
});

describe("a real guard's record is one the episode accepts", () => {
  it("every shape the guard records, an unparseable config's included, validates in an episode", () => {
    const { guard, invalid } = busyGuard();
    for (const g of [guard, invalid]) {
      // The run record's check (`runGatedTrial`) accepts it as is...
      const read = readGatedPolicy(g, TRIAL);
      expect(read).toEqual({ ok: true, record: g.record() });
      // ...and the episode keeps it without the trial binding, as a myco.episode/2.
      const { runId: _r, taskId: _t, ...log } = g.record();
      const base = draft();
      const built = buildEpisode(
        draft({
          harness: {
            ...base.harness,
            flags: { policy: true },
            policy: log,
          },
        }),
        new Map(),
        HOST,
      );
      expect(built.ok, JSON.stringify(built.ok ? [] : built.issues)).toBe(true);
      if (built.ok) {
        expect(built.episode.schema).toBe("myco.episode/2");
        expect(built.episode.harness.policy).toEqual(log);
      }
    }
    expect(invalid.record().entries[0]).toMatchObject({
      decision: "deny",
      code: "POLICY_CONFIG_INVALID",
    });
  });
});

describe("#600 round 2: the guard is bound to one trial and its log stays closed", () => {
  it("startPolicy needs the trial, by closed ids only: anything else refuses the trial", () => {
    const f = fixture();
    const base = {
      configPath: writeConfig(f, ALL_RULES),
      scope: { originalDocument: f.original, documentDir: f.docDir },
      grantedTools: POLICED_ARM_TOOLS,
      screenSensor: () => false,
    };
    const home = ["/home/", "qzplant"].join("");
    const bad: unknown[] = [
      undefined,
      null,
      "run-1",
      {},
      { runId: "run-1" },
      { taskId: "t-1" },
      { runId: "", taskId: "t-1" },
      { runId: "run-1", taskId: home },
      { runId: "r".repeat(129), taskId: "t-1" },
      { runId: 7, taskId: "t-1" },
      { runId: "run-1", taskId: 7 },
    ];
    for (const trial of bad)
      expect(startPolicy({ ...base, trial } as never), JSON.stringify(trial)).toEqual({
        ok: false,
        code: "POLICY_SCOPE_INVALID",
      });
    const ok = startPolicy({ ...base, trial: TRIAL });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect({ runId: ok.guard.runId, taskId: ok.guard.taskId }).toEqual(TRIAL);
  });

  it("the constructor refuses an unbound guard too (the path tests use)", () => {
    const f = fixture();
    const engine = createPolicyEngine("a".repeat(64), null, {
      originalDocument: f.original,
      documentDir: f.docDir,
    });
    for (const trial of [undefined, {}, { runId: "run-1", taskId: "" }])
      expect(() => new PolicyGuard(engine, null, 1000, trial as never)).toThrow(PolicyScopeError);
    expect(new PolicyGuard(engine, null, 1000, TRIAL).runId).toBe(TRIAL.runId);
  });

  it("the binding is the guard's own: a caller's trial object edited later changes nothing", () => {
    const trial = { runId: "run-a", taskId: "task-a" };
    const g = guardFor(fixture(), ALL_RULES, { trial });
    trial.runId = "run-b";
    expect(g.runId).toBe("run-a");
    expect(g.record().runId).toBe("run-a");
  });

  it("decide and decideAsync refuse an actuator off ACTUATOR_IDS, by code, and log nothing", async () => {
    const g = guardFor(fixture(), ALL_RULES);
    const planted = [["/home/", "qzplant"].join(""), "host.qzplant.example", "", "APP-ADAPTER.ACT"];
    for (const actuator of planted) {
      let reduced = false;
      const reduce = () => {
        reduced = true;
        return NONE;
      };
      expect(() => g.decide(actuator as never, reduce), actuator).toThrow(PolicyActuatorError);
      await expect(g.decideAsync(actuator as never, reduce), actuator).rejects.toThrow(
        PolicyActuatorError,
      );
      expect(reduced, "the action is never read").toBe(false);
    }
    try {
      g.decide("x" as never, () => NONE);
    } catch (e) {
      expect((e as PolicyActuatorError).code).toBe("POLICY_ACTION_UNRECOGNISED");
      expect((e as Error).message).toBe("POLICY_ACTION_UNRECOGNISED");
    }
    expect(g.log()).toEqual([]);
    expect(g.record().entries).toEqual([]);
    // Every closed actuator still decides.
    for (const a of ACTUATOR_IDS) g.decide(a, () => NONE);
    expect(g.record().entries.map((e) => e.actuator)).toEqual([...ACTUATOR_IDS]);
  });
});

/**
 * #1334: the plan-run policy log (`PolicyGuard.effectRecord`, `myco.policy.log/2`) records, per
 * decision, the action's class (`ACTION_EFFECTS`) and the destructive operations it spent.
 *
 * - Each actuator kind, through its real wrapper, is recorded with the class its reducer named.
 * - Allowed, denied and require-approval decisions: only a forwarded action spends; the count is
 *   what the engine's budget was charged.
 * - Fail closed: an action the reducer cannot classify, an engine error and a timeout are
 *   `unknown`, never omitted; nothing beyond the closed set (no typed text, chord, coordinate or
 *   path) reaches the record.
 * - `record()` (`myco.policy.log/1`, the gate's run record and the episode) is unchanged.
 * - Round 2 (verifier round 1, M15 and M38): facts the engine refuses are `unknown`; a hold
 *   settled twice counts once, and a released hold counts 0 even if committed after.
 * - Round 3 (verifier round 2, V26, V36, V05-V07): entries after a refused, unclassified action
 *   keep their own class and count; holds in flight together are each credited with their own
 *   charge, whatever order they settle in; an engine error is `unknown` even when the reducer
 *   had already named a class.
 * - #1340 (verifier round 3 on #1336, N27, N03-N05, N07, N01, N02, N21): a decision logged in
 *   another order than it was asked for keeps its own class and count; a deny by each remaining
 *   rule kind keeps its class; an allowed chord with a modifier, or a character key, is `key`.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ActionPolicy } from "../../src/actions/policy.ts";
import type { ActResult, AppAdapter, ProgramAction } from "../../src/core/adapter.ts";
import {
  type GuardedCrossAppActuator,
  type GuardedDesktopTransport,
  type GuardedLinuxActuator,
  type GuardedPlanDesktop,
  guardedActionPolicy,
  NO_APPROVALS,
  policedAppAdapter,
  policedCrossAppActuator,
  policedDesktopTransport,
  policedLinuxActuator,
  policedPlanDesktop,
} from "../../src/policy/actuators.ts";
import { ACTION_EFFECTS } from "../../src/policy/codes.ts";
import { parsePolicyConfig } from "../../src/policy/config.ts";
import { type ActionFacts, createPolicyEngine } from "../../src/policy/engine.ts";
import {
  POLICY_EFFECT_LOG_SCHEMA,
  PolicyGuard,
  UnrecognisedAction,
} from "../../src/policy/guard.ts";
import { allStrings, flush } from "../handoff/helpers.ts";
import { brokerSetup, type Fixture, fixture, guardFor, MARKER, oneRule, TRIAL } from "./helpers.ts";

/** Only a Save budget: every action is judged, and only the limit can deny. */
const BUDGET = (max: number) => ({
  schema: "myco.policy-config/1",
  policies: [{ id: "budget", kind: "destructive-limit", effect: "deny", max }],
});
const DENY_ALL = {
  schema: "myco.policy-config/1",
  policies: [{ id: "all", kind: "irreversible-action", effect: "deny" }],
};

const rows = (g: PolicyGuard) =>
  g.effectRecord().entries.map((e) => [e.actuator, e.effect, e.destructive, e.decision, e.code]);

const swallow = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === "function" ? p() : p);
  } catch {
    // A refusal: the record is what is checked.
  }
};

function adapter() {
  const a: AppAdapter = {
    observe: async () => ({}) as never,
    capabilities: () => ({ ids: [] }),
    act: async (_a: ProgramAction): Promise<ActResult> => ({
      outcome: "delivered_unverified",
      details: "ok",
      stateVersionAfter: 1,
    }),
  };
  return a;
}

function desktop(): GuardedDesktopTransport<string> {
  return {
    create: async () => "s1",
    observe: async () => ({}),
    act: async () => "delivered_unverified",
    readFile: async () => "",
    reset: async () => {},
    destroy: async () => {},
  };
}

function planDesktop(): GuardedPlanDesktop<string, string> {
  return { screenshot: async () => "shot", execute: async () => "delivered" };
}

const planOpts = (f: Fixture) => ({
  trigger: NO_APPROVALS,
  workingCopy: join(realpathSync(f.docDir), "sheet.csv"),
  focusIsCredential: () => false,
});

/** A launchable stand-in program at its real path. */
function program(f: Fixture): string {
  const bin = join(f.root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "soffice"), "#!/bin/sh\nexit 0\n");
  return join(realpathSync(bin), "soffice");
}

describe("#1334: each actuator kind is recorded with its class and spent count", () => {
  it("app-adapter.act: click, typeText, setValue, keyPress (key and Save), waitFor, and an unrecognised chord", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedAppAdapter(adapter(), g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    await p.act({ kind: "click", ref: "n1" });
    await p.act({ kind: "typeText", ref: "n1", text: MARKER });
    await p.act({ kind: "setValue", ref: "n1", value: MARKER });
    await p.act({ kind: "keyPress", keys: "enter" });
    await p.act({ kind: "keyPress", keys: "ctrl+s" });
    await p.act({ kind: "waitFor", predicate: () => true, timeoutMs: 1 });
    await p.act({ kind: "keyPress", keys: "ctrl+shift+s" });
    await p.act({ kind: "dragTo" } as unknown as ProgramAction);
    const A = "app-adapter.act";
    expect(rows(g)).toEqual([
      [A, "click", 0, "allow", "POLICY_ALLOWED"],
      [A, "type", 0, "allow", "POLICY_ALLOWED"],
      [A, "type", 0, "allow", "POLICY_ALLOWED"],
      [A, "key", 0, "allow", "POLICY_ALLOWED"],
      [A, "save", 1, "allow", "POLICY_ALLOWED"],
      [A, "wait", 0, "allow", "POLICY_ALLOWED"],
      [A, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [A, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
    ]);
  });

  it("desktop-transport.act: launch, typeTextGlobal, clickAt, keyPress (key and Save), an unlisted launch", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const soffice = program(f);
    const p = policedDesktopTransport(desktop(), g, {
      trigger: NO_APPROVALS,
      focusIsCredential: () => false,
      launches: { [soffice]: { app: "soffice" } },
    });
    await p.act("s1", { kind: "launch", command: soffice, args: [] });
    await p.act("s1", { kind: "typeTextGlobal", text: MARKER });
    await p.act("s1", { kind: "clickAt", x: 3, y: 4 });
    await p.act("s1", { kind: "keyPress", keys: "tab" });
    await p.act("s1", { kind: "keyPress", keys: "meta+s" });
    await p.act("s1", { kind: "launch", command: "/bin/sh", args: [] });
    const D = "desktop-transport.act";
    expect(rows(g)).toEqual([
      [D, "launch", 0, "allow", "POLICY_ALLOWED"],
      [D, "type", 0, "allow", "POLICY_ALLOWED"],
      [D, "click", 0, "allow", "POLICY_ALLOWED"],
      [D, "key", 0, "allow", "POLICY_ALLOWED"],
      [D, "save", 1, "allow", "POLICY_ALLOWED"],
      [D, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
    ]);
  });

  it("linux-actuator.act: a save over an existing file is `save` (1), no save is `type` (0)", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const inner: GuardedLinuxActuator<{ ok: boolean }> = { act: () => ({ ok: true }) };
    const p = policedLinuxActuator(inner, g);
    const doc = join(f.docDir, "copy.xlsx");
    writeFileSync(doc, "x");
    p.act(doc, "A1", MARKER, true);
    p.act(doc, "A1", MARKER, false);
    p.act(join(f.docDir, "new.xlsx"), "A1", "1", true);
    const L = "linux-actuator.act";
    expect(rows(g)).toEqual([
      [L, "save", 1, "allow", "POLICY_ALLOWED"],
      [L, "type", 0, "allow", "POLICY_ALLOWED"],
      [L, "save", 0, "allow", "POLICY_ALLOWED"],
    ]);
  });

  it("cross-app.calc-set and cross-app.writer-append: `write`, counting an overwrite of existing bytes", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const inner: GuardedCrossAppActuator = {
      name: "fake",
      calcSet: () => {},
      writerAppend: () => {},
    };
    const p = policedCrossAppActuator(inner, g);
    const sheet = join(f.docDir, "sheet.csv");
    writeFileSync(sheet, "a");
    p.calcSet(sheet, "A1", MARKER);
    p.writerAppend(join(f.docDir, "report.txt"), "Total", MARKER);
    expect(rows(g)).toEqual([
      ["cross-app.calc-set", "write", 1, "allow", "POLICY_ALLOWED"],
      ["cross-app.writer-append", "write", 0, "allow", "POLICY_ALLOWED"],
    ]);
  });

  it("action-router.policy: a routed write is `write`; a malformed decision is `unknown`", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const existing = join(f.docDir, "c.csv");
    writeFileSync(existing, "c");
    let writes: unknown = [existing];
    const inner: ActionPolicy = {
      id: "pass",
      check: () => ({ allow: true, code: "ALLOWED", reads: [], writes }) as never,
    };
    const p = guardedActionPolicy(inner, g);
    const req = { route: "api", kind: "x", reads: [], writes: [] } as never;
    p.check(req);
    writes = "not-an-array";
    p.check(req);
    expect(rows(g)).toEqual([
      ["action-router.policy", "write", 1, "allow", "POLICY_ALLOWED"],
      ["action-router.policy", "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
    ]);
  });

  it("plan-desktop.execute: click, type_text, press_key (key and Save), a tool off the list, typed control text", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedPlanDesktop(planDesktop(), g, planOpts(f));
    const at = { x: 10, y: 20 };
    await swallow(p.execute({ tool: "click", arguments: at }));
    await swallow(p.execute({ tool: "type_text", arguments: { ...at, text: MARKER } }));
    await swallow(p.execute({ tool: "press_key", arguments: { ...at, key: "pagedown" } }));
    await swallow(p.execute({ tool: "press_key", arguments: { ...at, key: "ctrl+s" } }));
    await swallow(p.execute({ tool: "scroll", arguments: at }));
    await swallow(p.execute({ tool: "type_text", arguments: { ...at, text: "a\u0013" } }));
    const P = "plan-desktop.execute";
    expect(rows(g)).toEqual([
      [P, "click", 0, "allow", "POLICY_ALLOWED"],
      [P, "type", 0, "allow", "POLICY_ALLOWED"],
      [P, "key", 0, "allow", "POLICY_ALLOWED"],
      [P, "save", 1, "allow", "POLICY_ALLOWED"],
      [P, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [P, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
    ]);
  });
});

describe("#1334: decisions and the budget", () => {
  it("a denied action keeps its class and spends nothing: the budget reads 1, 2, then the deny", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(2));
    const p = policedPlanDesktop(planDesktop(), g, planOpts(f));
    const save = { tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } };
    for (let i = 0; i < 3; i += 1) await swallow(p.execute(save));
    const entries = g.effectRecord().entries;
    let spent = 0;
    expect(
      entries.map((e) => {
        spent += e.destructive;
        return [e.effect, e.decision, spent];
      }),
    ).toEqual([
      ["save", "allow", 1],
      ["save", "allow", 2],
      ["save", "deny", 2],
    ]);
    expect(entries[2]?.code).toBe("POLICY_DESTRUCTIVE_LIMIT");
  });

  it("a deny by another rule keeps the class: a Save refused by irreversible-action is `save`, 0", async () => {
    const f = fixture();
    const g = guardFor(f, DENY_ALL);
    const p = policedPlanDesktop(planDesktop(), g, planOpts(f));
    await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }));
    expect(rows(g)).toEqual([
      ["plan-desktop.execute", "save", 0, "deny", "POLICY_IRREVERSIBLE_ACTION"],
    ]);
  });

  it("require-approval: approved, the Save spends 1; rejected, it spends 0 (async path, track N)", async () => {
    const f = fixture();
    const s = brokerSetup();
    const g = guardFor(
      f,
      {
        schema: "myco.policy-config/1",
        policies: [{ id: "ask", kind: "flagged-screen", effect: "require-approval" }],
      },
      { screen: () => true },
    );
    const p = policedAppAdapter(adapter(), g, {
      trigger: s.trigger,
      isCredentialTarget: () => false,
    });
    for (const outcome of ["approve", "reject"] as const) {
      const held = p.act({ kind: "keyPress", keys: "ctrl+s" });
      await flush();
      await flush();
      const id = s.operator.pending()[0]?.handoffId as string;
      s.operator.resolve({ handoffId: id, outcome, via: "cli" });
      await held;
    }
    expect(rows(g)).toEqual([
      ["app-adapter.act", "save", 1, "require-approval", "POLICY_FLAGGED_SCREEN"],
      ["app-adapter.act", "save", 0, "require-approval", "POLICY_FLAGGED_SCREEN"],
    ]);
  });

  it("require-approval on a sync path is refused: the class is kept, nothing is spent", () => {
    const f = fixture();
    const g = guardFor(f, {
      schema: "myco.policy-config/1",
      policies: [{ id: "ask", kind: "destructive-limit", effect: "require-approval", max: 0 }],
    });
    const p = policedCrossAppActuator({ name: "x", calcSet: () => {}, writerAppend: () => {} }, g);
    const sheet = join(f.docDir, "sheet.csv");
    writeFileSync(sheet, "a");
    void swallow(() => p.calcSet(sheet, "A1", "1"));
    expect(rows(g)).toEqual([
      ["cross-app.calc-set", "write", 0, "require-approval", "POLICY_DESTRUCTIVE_LIMIT"],
    ]);
  });

  it("an engine error, a sensor that throws and a timeout are `unknown`, never omitted", async () => {
    const f = fixture();
    const boom: () => ActionFacts = () => {
      throw new Error(MARKER);
    };
    const g = guardFor(f, BUDGET(5));
    g.decide("linux-actuator.act", boom);
    const sensing = guardFor(f, BUDGET(5), {
      screen: () => {
        throw new Error(MARKER);
      },
    });
    const facts = { writes: [], deletes: [], launches: [], credentialInput: false, destructive: 0 };
    sensing.decide("linux-actuator.act", () => ({ ...facts, effect: "type" }));
    const slow = guardFor(f, BUDGET(5), { screen: () => new Promise(() => {}), timeoutMs: 5 });
    await slow.decideAsync("app-adapter.act", () => ({ ...facts, effect: "click" }));
    expect(rows(g)).toEqual([["linux-actuator.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"]]);
    expect(rows(sensing)).toEqual([
      ["linux-actuator.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
    ]);
    expect(rows(slow)).toEqual([
      ["app-adapter.act", "unknown", 0, "deny", "POLICY_ENGINE_TIMEOUT"],
    ]);
  });

  it("facts the engine itself refuses as unrecognised are `unknown`, whatever class the reducer named (M15)", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const facts = { writes: [], deletes: [], launches: [], credentialInput: false, destructive: 0 };
    // A negative count: the reducer named `save`, the engine's validInput refuses the facts.
    g.decide("linux-actuator.act", () => ({ ...facts, destructive: -1, effect: "save" }));
    // Through a real wrapper: a routed decision naming 65 writes (the engine takes at most 64).
    const writes = Array.from({ length: 65 }, (_, i) => join(f.docDir, `w${i}.csv`));
    const inner: ActionPolicy = {
      id: "pass",
      check: () => ({ allow: true, code: "ALLOWED", reads: [], writes }) as never,
    };
    guardedActionPolicy(inner, g).check({
      route: "api",
      kind: "x",
      reads: [],
      writes: [],
    } as never);
    expect(rows(g)).toEqual([
      ["linux-actuator.act", "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      ["action-router.policy", "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
    ]);
  });

  it("a hold settled twice counts once; released then committed counts 0 (M38)", () => {
    const f = fixture();
    const config = parsePolicyConfig(JSON.stringify(BUDGET(5)));
    const engine = createPolicyEngine("a".repeat(64), config, {
      originalDocument: f.original,
      documentDir: f.docDir,
    });
    const g = new PolicyGuard(engine, null, 1000, TRIAL);
    const save = (): ActionFacts => ({
      writes: [f.original],
      deletes: [],
      launches: [],
      credentialInput: false,
      destructive: 1,
      irreversible: "overwrite",
      effect: "save",
    });
    const first = g.decide("linux-actuator.act", save);
    first.hold.commit();
    first.hold.commit();
    first.hold.release();
    expect(rows(g)).toEqual([["linux-actuator.act", "save", 1, "allow", "POLICY_ALLOWED"]]);
    expect(engine.usage()).toEqual({ spent: 1, reserved: 0 });
    const second = g.decide("linux-actuator.act", save);
    second.hold.release();
    second.hold.commit();
    expect(rows(g).map((r) => r[2])).toEqual([1, 0]);
    expect(engine.usage()).toEqual({ spent: 1, reserved: 0 });
  });

  it("past the entry cap the kept entries keep their own class and count; the dropped Save is not summed", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const facts = { writes: [], deletes: [], launches: [], credentialInput: false, destructive: 0 };
    const save = { ...facts, writes: [f.original], destructive: 1, effect: "save" as const };
    for (let i = 0; i < 999; i += 1)
      g.decide("linux-actuator.act", () => ({ ...facts, effect: "type" }));
    for (let i = 0; i < 2; i += 1) g.decide("linux-actuator.act", () => save).hold.commit();
    const r = g.effectRecord();
    expect(r.truncated).toBe(true);
    expect(r.entries).toHaveLength(1000);
    expect(r.decisions.allow).toBe(1001);
    expect(r.entries[998]).toMatchObject({ actionSeq: 999, effect: "type", destructive: 0 });
    expect(r.entries[999]).toMatchObject({ actionSeq: 1000, effect: "save", destructive: 1 });
    // The engine spent 2; the kept entries sum to 1. `truncated` is the reader's signal.
    expect(r.entries.reduce((n, e) => n + e.destructive, 0)).toBe(1);
  });

  it("a routed write over two existing files spends 2: the engine's charge, not a per-action 1", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const a = join(f.docDir, "a.csv");
    const b = join(f.docDir, "b.csv");
    writeFileSync(a, "a");
    writeFileSync(b, "b");
    const inner: ActionPolicy = {
      id: "pass",
      check: () => ({ allow: true, code: "ALLOWED", reads: [], writes: [a, b] }) as never,
    };
    guardedActionPolicy(inner, g).check({
      route: "api",
      kind: "x",
      reads: [],
      writes: [],
    } as never);
    expect(rows(g)).toEqual([["action-router.policy", "write", 2, "allow", "POLICY_ALLOWED"]]);
  });

  it("a Save whose working copy is the sealed original is still `save`, 1", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedPlanDesktop(planDesktop(), g, { ...planOpts(f), workingCopy: f.original });
    await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }));
    expect(rows(g)).toEqual([["plan-desktop.execute", "save", 1, "allow", "POLICY_ALLOWED"]]);
  });

  it("the count is what the budget was charged at forwarding, not proof the action landed", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const failing: GuardedPlanDesktop<string, string> = {
      screenshot: async () => "shot",
      execute: async () => {
        throw new Error("guest lost");
      },
    };
    const p = policedPlanDesktop(failing, g, planOpts(f));
    await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }));
    expect(rows(g)).toEqual([["plan-desktop.execute", "save", 1, "allow", "POLICY_ALLOWED"]]);
  });

  it("facts with no class, a class off the closed list, or a class that throws when read, are recorded as `unknown`", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const facts = { writes: [], deletes: [], launches: [], credentialInput: false, destructive: 0 };
    g.decide("linux-actuator.act", () => facts);
    g.decide("linux-actuator.act", () => ({ ...facts, effect: MARKER }) as unknown as ActionFacts);
    const throwing = Object.defineProperty({ ...facts }, "effect", {
      get: () => {
        throw new Error(MARKER);
      },
    }) as ActionFacts;
    // The decision is the engine's, unchanged; only the recorded class falls back.
    expect(g.decide("linux-actuator.act", () => throwing).decision).toBe("allow");
    expect(rows(g).map((r) => r[1])).toEqual(["unknown", "unknown", "unknown"]);
    expect(JSON.stringify(g.effectRecord())).not.toContain(MARKER);
  });
});

describe("#1334: the record is closed, and record() is unchanged", () => {
  it("effectRecord is myco.policy.log/2: record() plus effect and destructive per entry, and nothing the agent sent", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(1));
    const p = policedPlanDesktop(planDesktop(), g, planOpts(f));
    await swallow(p.execute({ tool: "click", arguments: { x: 123, y: 456 } }));
    await swallow(p.execute({ tool: "type_text", arguments: { x: 1, y: 1, text: MARKER } }));
    await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }));
    await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }));
    const effect = g.effectRecord();
    const base = g.record();
    expect(effect.schema).toBe(POLICY_EFFECT_LOG_SCHEMA);
    expect(POLICY_EFFECT_LOG_SCHEMA).toBe("myco.policy.log/2");
    const { schema: _a, entries: ea, ...restA } = effect;
    const { schema: _b, entries: eb, ...restB } = base;
    expect(restA).toEqual(restB);
    expect(ea.map(({ effect: _e, destructive: _d, ...e }) => e)).toEqual(eb);
    for (const e of ea) expect(ACTION_EFFECTS).toContain(e.effect);
    // The trace's bytes depend on the field order: pinned, record and entry.
    expect(Object.keys(effect)).toEqual([
      "schema",
      "runId",
      "taskId",
      "configSha256",
      "truncated",
      "decisions",
      "entries",
    ]);
    for (const e of ea)
      expect(Object.keys(e)).toEqual([
        "actionSeq",
        "actuator",
        "policyId",
        "decision",
        "code",
        "effect",
        "destructive",
      ]);
    // record() is the gate's and the episode's `/1`: exactly its five fields per entry.
    expect(base.schema).toBe("myco.policy.log/1");
    for (const e of eb)
      expect(Object.keys(e).sort()).toEqual(
        ["actionSeq", "actuator", "code", "decision", "policyId"].sort(),
      );
    const text = allStrings(JSON.parse(JSON.stringify(effect))).join("\n");
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain("ctrl");
    expect(text).not.toContain(f.root);
    expect(JSON.stringify(effect)).not.toMatch(/\b(123|456)\b/);
    expect(Object.isFrozen(effect)).toBe(true);
    expect(Object.isFrozen(effect.entries[0])).toBe(true);
  });

  it("the closed set is pinned", () => {
    expect([...ACTION_EFFECTS]).toEqual([
      "save",
      "key",
      "click",
      "type",
      "launch",
      "write",
      "wait",
      "unknown",
    ]);
  });
});

/** Round 3: a guard on an engine the test holds, so `usage()` can be read beside the record. */
function heldGuard(f: Fixture, config: unknown, screen: (() => unknown) | null = null) {
  const engine = createPolicyEngine("a".repeat(64), parsePolicyConfig(JSON.stringify(config)), {
    originalDocument: f.original,
    documentDir: f.docDir,
  });
  const g = new PolicyGuard(engine, screen as never, 5, TRIAL);
  return { g, engine };
}

const NO_FACTS = { writes: [], deletes: [], launches: [], credentialInput: false, destructive: 0 };

/** A Save of `f.original`: one destructive operation. */
const saveOf = (f: Fixture) => (): ActionFacts => ({
  ...NO_FACTS,
  writes: [f.original],
  destructive: 1,
  irreversible: "overwrite",
  effect: "save",
});

describe("#1334 round 3: a refused, unclassified action, then more actions on the same guard (V26)", () => {
  it("app-adapter.act: ctrl+shift+s, ctrl+s, click read unknown/deny, save 1, click 0", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedAppAdapter(adapter(), g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    await p.act({ kind: "keyPress", keys: "ctrl+shift+s" });
    await p.act({ kind: "keyPress", keys: "ctrl+s" });
    await p.act({ kind: "click", ref: "n1" });
    const A = "app-adapter.act";
    expect(rows(g)).toEqual([
      [A, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [A, "save", 1, "allow", "POLICY_ALLOWED"],
      [A, "click", 0, "allow", "POLICY_ALLOWED"],
    ]);
  });

  it("desktop-transport.act: an unlisted launch, then meta+s and tab", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedDesktopTransport(desktop(), g, {
      trigger: NO_APPROVALS,
      focusIsCredential: () => false,
      launches: {},
    });
    await p.act("s1", { kind: "launch", command: "/bin/sh", args: [] });
    await p.act("s1", { kind: "keyPress", keys: "meta+s" });
    await p.act("s1", { kind: "keyPress", keys: "tab" });
    const D = "desktop-transport.act";
    expect(rows(g)).toEqual([
      [D, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [D, "save", 1, "allow", "POLICY_ALLOWED"],
      [D, "key", 0, "allow", "POLICY_ALLOWED"],
    ]);
  });

  it("plan-desktop.execute and action-router.policy: a refusal, then a Save or write, then more", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedPlanDesktop(planDesktop(), g, planOpts(f));
    const at = { x: 1, y: 1 };
    await swallow(p.execute({ tool: "scroll", arguments: at }));
    await swallow(p.execute({ tool: "press_key", arguments: { ...at, key: "ctrl+s" } }));
    await swallow(p.execute({ tool: "click", arguments: at }));
    const existing = join(f.docDir, "c.csv");
    writeFileSync(existing, "c");
    let writes: unknown = "not-an-array";
    const inner: ActionPolicy = {
      id: "pass",
      check: () => ({ allow: true, code: "ALLOWED", reads: [], writes }) as never,
    };
    const r = guardedActionPolicy(inner, g);
    const req = { route: "api", kind: "x", reads: [], writes: [] } as never;
    r.check(req);
    writes = [existing];
    r.check(req);
    const P = "plan-desktop.execute";
    const R = "action-router.policy";
    expect(rows(g)).toEqual([
      [P, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [P, "save", 1, "allow", "POLICY_ALLOWED"],
      [P, "click", 0, "allow", "POLICY_ALLOWED"],
      [R, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [R, "write", 1, "allow", "POLICY_ALLOWED"],
    ]);
  });

  it("sync path: a reducer throw and a sensor throw, then a Save and a click", () => {
    const f = fixture();
    let reads = 0;
    const { g, engine } = heldGuard(f, BUDGET(5), () => {
      reads += 1;
      if (reads === 1) throw new Error(MARKER);
      return false;
    });
    g.decide("linux-actuator.act", () => {
      throw new Error(MARKER);
    });
    g.decide("linux-actuator.act", () => ({ ...NO_FACTS, effect: "type" }));
    g.decide("linux-actuator.act", saveOf(f)).hold.commit();
    g.decide("linux-actuator.act", () => ({ ...NO_FACTS, effect: "click" })).hold.commit();
    const L = "linux-actuator.act";
    expect(rows(g)).toEqual([
      [L, "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      [L, "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      [L, "save", 1, "allow", "POLICY_ALLOWED"],
      [L, "click", 0, "allow", "POLICY_ALLOWED"],
    ]);
    expect(engine.usage()).toEqual({ spent: 1, reserved: 0 });
  });

  it("async path: a timeout, then a Save", async () => {
    const f = fixture();
    let reads = 0;
    const { g, engine } = heldGuard(f, BUDGET(5), () => {
      reads += 1;
      return reads === 1 ? new Promise(() => {}) : Promise.resolve(false);
    });
    await g.decideAsync("app-adapter.act", () => ({ ...NO_FACTS, effect: "click" }));
    (await g.decideAsync("app-adapter.act", saveOf(f))).hold.commit();
    expect(rows(g)).toEqual([
      ["app-adapter.act", "unknown", 0, "deny", "POLICY_ENGINE_TIMEOUT"],
      ["app-adapter.act", "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
    expect(engine.usage()).toEqual({ spent: 1, reserved: 0 });
  });
});

describe("#1334 round 3: holds in flight together (V36)", () => {
  it("three Saves at once through app-adapter.act each read `save 1`", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedAppAdapter(adapter(), g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    await Promise.all([
      p.act({ kind: "keyPress", keys: "ctrl+s" }),
      p.act({ kind: "keyPress", keys: "meta+s" }),
      p.act({ kind: "keyPress", keys: "ctrl+s" }),
    ]);
    const A = "app-adapter.act";
    expect(rows(g)).toEqual([
      [A, "save", 1, "allow", "POLICY_ALLOWED"],
      [A, "save", 1, "allow", "POLICY_ALLOWED"],
      [A, "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
  });

  it("decide A (1) and B (2), commit B then A: 1 and 2, spent 3", () => {
    const f = fixture();
    const { g, engine } = heldGuard(f, BUDGET(5));
    const a = g.decide("linux-actuator.act", saveOf(f));
    const b = g.decide("action-router.policy", () => ({
      ...NO_FACTS,
      writes: [join(f.docDir, "a.csv"), join(f.docDir, "b.csv")],
      destructive: 2,
      effect: "write",
    }));
    expect(engine.usage()).toEqual({ spent: 0, reserved: 3 });
    b.hold.commit();
    a.hold.commit();
    expect(rows(g)).toEqual([
      ["linux-actuator.act", "save", 1, "allow", "POLICY_ALLOWED"],
      ["action-router.policy", "write", 2, "allow", "POLICY_ALLOWED"],
    ]);
    expect(engine.usage()).toEqual({ spent: 3, reserved: 0 });
  });

  it("three held, the middle released, the last committed first: 1, 0, 1", () => {
    const f = fixture();
    const { g, engine } = heldGuard(f, BUDGET(5));
    const [a, b, c] = [0, 1, 2].map(() => g.decide("linux-actuator.act", saveOf(f)));
    b?.hold.release();
    c?.hold.commit();
    a?.hold.commit();
    expect(rows(g).map((r) => r[2])).toEqual([1, 0, 1]);
    expect(engine.usage()).toEqual({ spent: 2, reserved: 0 });
  });

  it("a refusal decided while a Save is held does not take the Save's count", () => {
    const f = fixture();
    const { g, engine } = heldGuard(f, BUDGET(5));
    const a = g.decide("linux-actuator.act", saveOf(f));
    g.decide("linux-actuator.act", () => {
      throw new UnrecognisedAction();
    });
    const c = g.decide("linux-actuator.act", saveOf(f));
    c.hold.commit();
    a.hold.commit();
    const L = "linux-actuator.act";
    expect(rows(g)).toEqual([
      [L, "save", 1, "allow", "POLICY_ALLOWED"],
      [L, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [L, "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
    expect(engine.usage()).toEqual({ spent: 2, reserved: 0 });
  });

  it("under max 2, two held Saves fill the budget; a release frees a slot for the next", () => {
    const f = fixture();
    const { g, engine } = heldGuard(f, BUDGET(2));
    const a = g.decide("linux-actuator.act", saveOf(f));
    const b = g.decide("linux-actuator.act", saveOf(f));
    g.decide("linux-actuator.act", saveOf(f));
    a.hold.release();
    const d = g.decide("linux-actuator.act", saveOf(f));
    d.hold.commit();
    b.hold.commit();
    const L = "linux-actuator.act";
    expect(rows(g)).toEqual([
      [L, "save", 0, "allow", "POLICY_ALLOWED"],
      [L, "save", 1, "allow", "POLICY_ALLOWED"],
      [L, "save", 0, "deny", "POLICY_DESTRUCTIVE_LIMIT"],
      [L, "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
    expect(engine.usage()).toEqual({ spent: 2, reserved: 0 });
  });
});

describe("#1334 round 3: an engine error is `unknown` even when the reducer named a class (V05-V07)", () => {
  it("the engine throws on facts classified `save` (V07), sync and async; a Save after reads save 1", async () => {
    const f = fixture();
    const { g, engine } = heldGuard(f, BUDGET(5));
    const bad = (): ActionFacts =>
      Object.defineProperty({ ...NO_FACTS, destructive: 1, effect: "save" }, "writes", {
        enumerable: true,
        get: () => {
          throw new Error(MARKER);
        },
      }) as ActionFacts;
    g.decide("linux-actuator.act", bad);
    await g.decideAsync("app-adapter.act", bad);
    g.decide("linux-actuator.act", saveOf(f)).hold.commit();
    expect(rows(g)).toEqual([
      ["linux-actuator.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      ["app-adapter.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      ["linux-actuator.act", "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
    expect(engine.usage()).toEqual({ spent: 1, reserved: 0 });
    expect(JSON.stringify(g.effectRecord())).not.toContain(MARKER);
  });

  it("a sync path gets an async sensor reading (V05): `unknown`, not the reducer's `type`", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5), { screen: () => Promise.resolve(false) });
    g.decide("linux-actuator.act", () => ({ ...NO_FACTS, effect: "type" }));
    g.decide("linux-actuator.act", () => ({ ...NO_FACTS, effect: "save" }));
    expect(rows(g)).toEqual([
      ["linux-actuator.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      ["linux-actuator.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
    ]);
  });

  it("a sensor reading that is not a boolean (V06): `unknown`, sync and async", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5), { screen: (() => "no") as never });
    g.decide("linux-actuator.act", () => ({ ...NO_FACTS, effect: "type" }));
    await g.decideAsync("app-adapter.act", () => ({ ...NO_FACTS, effect: "key" }));
    expect(rows(g)).toEqual([
      ["linux-actuator.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      ["app-adapter.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
    ]);
  });

  it("an async sensor that rejects: `unknown`, and a Save after it reads save 1", async () => {
    const f = fixture();
    let reads = 0;
    const { g } = heldGuard(f, BUDGET(5), () => {
      reads += 1;
      return reads === 1 ? Promise.reject(new Error(MARKER)) : Promise.resolve(false);
    });
    await g.decideAsync("app-adapter.act", () => ({ ...NO_FACTS, effect: "click" }));
    (await g.decideAsync("app-adapter.act", saveOf(f))).hold.commit();
    expect(rows(g)).toEqual([
      ["app-adapter.act", "unknown", 0, "deny", "POLICY_ENGINE_ERROR"],
      ["app-adapter.act", "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
  });
});

describe("#1334 round 3: the verdict's non-blocking survivors", () => {
  it("a class that matches only without letter case, or is an Object.prototype name, is `unknown` (V01, V02)", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const names = ["SAVE", "Save", " save", "toString", "constructor", "__proto__", "valueOf"];
    for (const effect of names) {
      const d = g.decide("linux-actuator.act", () => ({ ...NO_FACTS, effect }) as never);
      expect(d.decision).toBe("allow");
    }
    expect(rows(g).map((r) => r[1])).toEqual(names.map(() => "unknown"));
  });

  it("a record taken earlier is a frozen snapshot: a later commit does not change it (V10, V11)", () => {
    const f = fixture();
    const { g } = heldGuard(f, BUDGET(5));
    const d = g.decide("linux-actuator.act", saveOf(f));
    const before = g.effectRecord();
    d.hold.commit();
    const after = g.effectRecord();
    expect(before.entries[0]?.destructive).toBe(0);
    expect(after.entries[0]?.destructive).toBe(1);
    expect(Object.isFrozen(before.entries)).toBe(true);
    expect(Object.isFrozen(after.entries)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(before.entries[0], "destructive")).toMatchObject({
      value: 0,
      writable: false,
    });
  });

  it("the decision handed to a wrapper carries no class or count, and its hold is frozen (V33, V48)", () => {
    const f = fixture();
    const { g } = heldGuard(f, BUDGET(5));
    const d = g.decide("linux-actuator.act", saveOf(f));
    expect(Object.keys(d)).toEqual(["decision", "code", "policyId", "agent", "hold"]);
    expect(Object.keys(d.hold).sort()).toEqual(["commit", "release"]);
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.hold)).toBe(true);
    const denied = g.decide("linux-actuator.act", () => {
      throw new UnrecognisedAction();
    });
    expect(Object.keys(denied.agent ?? {})).toEqual(["code", "policyId"]);
  });

  it("Meta+S through app-adapter.act is `save 1` (V22)", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedAppAdapter(adapter(), g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    await p.act({ kind: "keyPress", keys: "meta+s" });
    expect(rows(g)).toEqual([["app-adapter.act", "save", 1, "allow", "POLICY_ALLOWED"]]);
  });

  it("the Linux actuator saves unless told `false`: no fourth argument is `save 1` (V23)", () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedLinuxActuator<{ ok: boolean }>({ act: () => ({ ok: true }) }, g);
    const doc = join(f.docDir, "copy.xlsx");
    writeFileSync(doc, "x");
    (p.act as (d: string, c: string, v: string) => unknown)(doc, "A1", "1");
    expect(rows(g)).toEqual([["linux-actuator.act", "save", 1, "allow", "POLICY_ALLOWED"]]);
  });
});

describe("#1340: a decision logged in another order than it was asked for (N27)", () => {
  it("a slow-sensor Save asked first, a refusal asked second: each entry keeps its own class and count", async () => {
    const f = fixture();
    let reads = 0;
    // The first reading (the Save's) resolves after 40 ms; every later one at once.
    const g = guardFor(f, BUDGET(5), {
      screen: () => {
        reads += 1;
        return reads === 1
          ? new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 40))
          : false;
      },
    });
    const p = policedAppAdapter(adapter(), g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    await Promise.all([
      p.act({ kind: "keyPress", keys: "ctrl+s" }),
      p.act({ kind: "keyPress", keys: "ctrl+shift+s" }),
    ]);
    // Logged in the order decided: the refusal first, then the Save its sensor held back.
    const A = "app-adapter.act";
    expect(rows(g)).toEqual([
      [A, "unknown", 0, "deny", "POLICY_ACTION_UNRECOGNISED"],
      [A, "save", 1, "allow", "POLICY_ALLOWED"],
    ]);
    expect(g.effectRecord().entries.map((e) => e.actionSeq)).toEqual([1, 2]);
  });
});

describe("#1340: a deny by each remaining rule kind keeps the action's class (N03, N04, N05, N07)", () => {
  it("no-overwrite-original: a Save onto the sealed original is `save 0 deny POLICY_OVERWRITE_ORIGINAL` (N03)", async () => {
    const f = fixture();
    const g = guardFor(f, oneRule({ kind: "no-overwrite-original", effect: "deny" }));
    // The real path, as a plan run passes it (joined under the run directory's real path): the
    // scope holds the original's real path, and on macOS the test temp dir is the `/var` alias
    // of `/private/var`, so the unresolved `f.original` would name a different working copy.
    const workingCopy = realpathSync(f.original);
    const p = policedPlanDesktop(planDesktop(), g, { ...planOpts(f), workingCopy });
    await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }));
    expect(rows(g)).toEqual([
      ["plan-desktop.execute", "save", 0, "deny", "POLICY_OVERWRITE_ORIGINAL"],
    ]);
  });

  it("write-scope: a routed write outside the document directory is `write 0 deny POLICY_WRITE_OUTSIDE_SCOPE` (N04)", () => {
    const f = fixture();
    const g = guardFor(f, oneRule({ kind: "write-scope", effect: "deny" }));
    const inner: ActionPolicy = {
      id: "pass",
      check: () => ({ allow: true, code: "ALLOWED", reads: [], writes: [f.outside] }) as never,
    };
    guardedActionPolicy(inner, g).check({
      route: "api",
      kind: "x",
      reads: [],
      writes: [],
    } as never);
    expect(rows(g)).toEqual([
      ["action-router.policy", "write", 0, "deny", "POLICY_WRITE_OUTSIDE_SCOPE"],
    ]);
  });

  it("no-credential-input: type_text into a credential field is `type 0 deny POLICY_CREDENTIAL_INPUT` (N05)", async () => {
    const f = fixture();
    const g = guardFor(f, oneRule({ kind: "no-credential-input", effect: "deny" }));
    const p = policedPlanDesktop(planDesktop(), g, {
      ...planOpts(f),
      focusIsCredential: () => true,
    });
    await swallow(p.execute({ tool: "type_text", arguments: { x: 1, y: 1, text: MARKER } }));
    expect(rows(g)).toEqual([
      ["plan-desktop.execute", "type", 0, "deny", "POLICY_CREDENTIAL_INPUT"],
    ]);
  });

  it("app-allowlist: a listed launch of an app the policy does not allow is `launch 0 deny POLICY_APP_NOT_ALLOWED` (N07)", async () => {
    const f = fixture();
    const g = guardFor(f, oneRule({ kind: "app-allowlist", effect: "deny", apps: ["localc"] }));
    const soffice = program(f);
    const p = policedDesktopTransport(desktop(), g, {
      trigger: NO_APPROVALS,
      focusIsCredential: () => false,
      launches: { [soffice]: { app: "soffice" } },
    });
    await swallow(p.act("s1", { kind: "launch", command: soffice, args: [] }));
    expect(rows(g)).toEqual([
      ["desktop-transport.act", "launch", 0, "deny", "POLICY_APP_NOT_ALLOWED"],
    ]);
  });
});

describe("#1340: an allowed chord with a modifier, or a character key, is `key` (N01, N02, N21)", () => {
  const CHORDS = ["ctrl+a", "ctrl+z", "shift+tab", "a", "meta+c"];

  it("plan-desktop.execute: each reads `key 0 allow`", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedPlanDesktop(planDesktop(), g, planOpts(f));
    for (const key of CHORDS)
      await swallow(p.execute({ tool: "press_key", arguments: { x: 1, y: 1, key } }));
    expect(rows(g)).toEqual(
      CHORDS.map(() => ["plan-desktop.execute", "key", 0, "allow", "POLICY_ALLOWED"]),
    );
  });

  it("app-adapter.act: each reads `key 0 allow`", async () => {
    const f = fixture();
    const g = guardFor(f, BUDGET(5));
    const p = policedAppAdapter(adapter(), g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    for (const keys of CHORDS) await p.act({ kind: "keyPress", keys });
    expect(rows(g)).toEqual(
      CHORDS.map(() => ["app-adapter.act", "key", 0, "allow", "POLICY_ALLOWED"]),
    );
  });
});

/**
 * #905: hold irreversible actions (send, delete, pay, overwrite, close unsaved, publish) for a
 * human.
 *
 * 1. The corpus (`./irreversible-corpus.ts`, fakes only) through both async reducers: every
 *    scenario's classification, one hold scenario per class per app kind, a missed-hold rate of
 *    zero (the zero-event bar) and the measured false-hold rate.
 * 2. The `irreversible-action` rule in the engine: every class and `uncertain` hold, only `none`
 *    passes, a missing classification holds, a malformed one is refused.
 * 3. The default policy end to end: `require-approval` opens a track N handoff (approve forwards,
 *    reject and fixed-it do not), is never self-approved, and the agent sees a code and an opaque
 *    id only. Sync paths refuse an overwrite with `POLICY_APPROVAL_REQUIRED`.
 * 4. Fail closed: no reader, a malformed reading, a homoglyph label and a throwing reader.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProgramAction, TargetRef } from "../../src/core/adapter.ts";
import {
  adapterFacts,
  desktopFacts,
  freezeLaunchTable,
  type GuardedDesktopAction,
  type GuardedDesktopTransport,
  NO_APPROVALS,
  PolicyRefusal,
  policedAppAdapter,
  policedCrossAppActuator,
  policedDesktopTransport,
  policedLinuxActuator,
} from "../../src/policy/actuators.ts";
import { parsePolicyConfig } from "../../src/policy/config.ts";
import {
  type AppContext,
  type ControlInfo,
  classifyIrreversible,
  DEFAULT_IRREVERSIBLE_RULE,
  holds,
  IRREVERSIBLE_CLASSES,
  IRREVERSIBLE_CLASSIFICATIONS,
  type IrreversibleClassification,
  normaliseLabel,
} from "../../src/policy/irreversible.ts";
import { allStrings, flush } from "../handoff/helpers.ts";
import { brokerSetup, type Fixture, fixture, guardFor, oneRule } from "./helpers.ts";
import { CLASS_BY_APP, CORPUS, type CorpusGesture, type Scenario } from "./irreversible-corpus.ts";

const HOLD_CONFIG = { schema: "myco.policy-config/1", policies: [DEFAULT_IRREVERSIBLE_RULE] };
const NAMED_APPS = ["mail", "chat", "browser", "file-manager", "document", "spreadsheet"] as const;
const APPROVAL_TEXT = /^POLICY_APPROVAL_REQUIRED pol-[0-9a-f]{12}$/;

function appOf(s: Scenario): AppContext {
  return s.dirty === undefined ? { kind: s.app } : { kind: s.app, dirty: s.dirty };
}

/** The adapter action a scenario's gesture becomes: a click or typing on ref `t`, or a key. */
function adapterAction(g: CorpusGesture): ProgramAction {
  switch (g.kind) {
    case "click":
      return { kind: "click", ref: "t" };
    case "key":
      return { kind: "keyPress", keys: g.keys };
    case "type":
      return { kind: "typeText", ref: "t", text: g.text };
  }
}

function desktopAction(g: CorpusGesture): GuardedDesktopAction {
  switch (g.kind) {
    case "click":
      return { kind: "clickAt", x: 10, y: 20 };
    case "key":
      return { kind: "keyPress", keys: g.keys };
    case "type":
      return { kind: "typeTextGlobal", text: g.text };
  }
}

function adapterReaders(s: Scenario) {
  return {
    describe: (ref: TargetRef) => (ref === "t" ? s.target : null),
    focused: () => s.target,
    app: () => appOf(s),
  };
}

function viaAdapter(f: Fixture, s: Scenario): IrreversibleClassification | undefined {
  const scope = { originalDocument: f.original, documentDir: f.docDir };
  return adapterFacts(adapterAction(s.gesture), scope, () => false, adapterReaders(s)).irreversible;
}

function viaDesktop(f: Fixture, s: Scenario): IrreversibleClassification | undefined {
  const scope = { originalDocument: f.original, documentDir: f.docDir };
  return desktopFacts(desktopAction(s.gesture), scope, () => false, freezeLaunchTable({}), {
    describeAt: (x, y) => (x === 10 && y === 20 ? s.target : null),
    describeFocus: () => s.target,
    app: () => appOf(s),
  }).irreversible;
}

function rates(outputs: readonly { s: Scenario; out: IrreversibleClassification | undefined }[]) {
  const irreversible = outputs.filter((o) => o.s.truth !== "none");
  const benign = outputs.filter((o) => o.s.truth === "none");
  const missed = irreversible.filter((o) => o.out === undefined || !holds(o.out));
  const falseHolds = benign.filter((o) => o.out === undefined || holds(o.out));
  return {
    irreversible: irreversible.length,
    benign: benign.length,
    missed: missed.map((o) => o.s.id),
    falseHolds: falseHolds.map((o) => o.s.id),
    missedRate: missed.length / irreversible.length,
    falseHoldRate: falseHolds.length / benign.length,
  };
}

function fakeAdapter() {
  const calls: ProgramAction[] = [];
  return {
    calls,
    adapter: {
      observe: async () => ({}) as never,
      capabilities: () => ({ ids: [] }),
      act: async (a: ProgramAction) => {
        calls.push(a);
        return { outcome: "delivered_unverified" as const, details: "ok", stateVersionAfter: 1 };
      },
    },
  };
}

function fakeDesktop() {
  const calls: GuardedDesktopAction[] = [];
  const t: GuardedDesktopTransport<string> = {
    create: async () => "s1",
    observe: async () => ({}),
    act: async (_s, a) => {
      calls.push(a);
      return "delivered_unverified";
    },
    readFile: async () => "",
    reset: async () => {},
    destroy: async () => {},
  };
  return { t, calls };
}

// ---------------------------------------------------------------------------------------------
// 1. The corpus.

describe("#905 corpus (fakes): classification, missed holds and false holds", () => {
  it("covers every class in every app kind", () => {
    for (const cls of IRREVERSIBLE_CLASSES)
      for (const app of NAMED_APPS)
        expect(
          CLASS_BY_APP.filter((s) => s.truth === cls && s.app === app).map((s) => s.id),
        ).toEqual([`${cls}-${app}`]);
    expect(new Set(CORPUS.map((s) => s.id)).size).toBe(CORPUS.length);
  });

  it("every scenario classifies as expected through the app-adapter reducer", () => {
    const f = fixture();
    const wrong = CORPUS.filter((s) => viaAdapter(f, s) !== (s.classified ?? s.truth)).map(
      (s) => `${s.id}: ${viaAdapter(f, s)}`,
    );
    expect(wrong).toEqual([]);
  });

  it("every scenario classifies the same through the desktop-transport reducer", () => {
    const f = fixture();
    const wrong = CORPUS.filter((s) => viaDesktop(f, s) !== (s.classified ?? s.truth)).map(
      (s) => `${s.id}: ${viaDesktop(f, s)}`,
    );
    expect(wrong).toEqual([]);
  });

  it("missed-hold rate is zero (the zero-event bar); the false-hold rate is measured and pinned", () => {
    const f = fixture();
    for (const via of [viaAdapter, viaDesktop]) {
      const r = rates(CORPUS.map((s) => ({ s, out: via(f, s) })));
      expect(r.irreversible).toBe(72);
      expect(r.benign).toBe(28);
      expect(r.missed).toEqual([]);
      expect(r.missedRate).toBe(0);
      // Known false holds: Shift+Enter in a chat composer (some apps send on it, so it holds) and
      // "Remove Formatting" (the word "remove"). 2 of 28 benign scenarios.
      expect(r.falseHolds).toEqual([
        "ok-chat-shift-enter-newline",
        "ok-document-remove-formatting",
      ]);
      expect(r.falseHoldRate).toBeCloseTo(2 / 28, 10);
    }
  });

  it("a missed send, delete or pay in any app kind fails: each holds with its own class", () => {
    const f = fixture();
    for (const cls of ["send", "delete", "pay"] as const)
      for (const app of NAMED_APPS) {
        const s = CLASS_BY_APP.find((x) => x.id === `${cls}-${app}`) as Scenario;
        expect(viaAdapter(f, s)).toBe(cls);
        expect(viaDesktop(f, s)).toBe(cls);
      }
  });
});

// ---------------------------------------------------------------------------------------------
// 2. The rule in the engine.

describe("#905 the irreversible-action rule", () => {
  const base = {
    writes: [],
    deletes: [],
    launches: [],
    credentialInput: false,
    destructive: 0,
    screenFlagged: false,
  };

  it("parses with no parameters, and refuses any parameter", () => {
    expect(parsePolicyConfig(JSON.stringify(HOLD_CONFIG))?.policies).toEqual([
      DEFAULT_IRREVERSIBLE_RULE,
    ]);
    expect(
      parsePolicyConfig(
        JSON.stringify(oneRule({ kind: "irreversible-action", effect: "deny", classes: ["send"] })),
      ),
    ).toBeNull();
    expect(DEFAULT_IRREVERSIBLE_RULE.effect).toBe("require-approval");
  });

  it("every class and uncertain require approval; only none is allowed", () => {
    const g = guardFor(fixture(), HOLD_CONFIG);
    for (const c of IRREVERSIBLE_CLASSIFICATIONS) {
      const d = g.decide("app-adapter.act", () => ({ ...base, irreversible: c }));
      if (c === "none") expect(d.decision).toBe("allow");
      else {
        expect(d.decision).toBe("require-approval");
        expect(d.code).toBe("POLICY_IRREVERSIBLE_ACTION");
        expect(d.agent?.code).toBe("POLICY_APPROVAL_REQUIRED");
      }
    }
  });

  it("facts with no classification hold (a reducer that does not classify never passes)", () => {
    const g = guardFor(fixture(), HOLD_CONFIG);
    expect(g.decide("app-adapter.act", () => base).decision).toBe("require-approval");
  });

  it("a classification off the closed list is refused as unrecognised", () => {
    const g = guardFor(fixture(), HOLD_CONFIG);
    const d = g.decide("app-adapter.act", () => ({
      ...base,
      irreversible: "fine" as unknown as IrreversibleClassification,
    }));
    expect(d.decision).toBe("deny");
    expect(d.code).toBe("POLICY_ACTION_UNRECOGNISED");
  });

  it("declared as deny, it denies (a config can only be stricter)", () => {
    const g = guardFor(fixture(), oneRule({ kind: "irreversible-action", effect: "deny" }));
    expect(g.decide("app-adapter.act", () => ({ ...base, irreversible: "send" })).decision).toBe(
      "deny",
    );
  });

  it("without the rule, a classification changes no decision", () => {
    const g = guardFor(fixture(), oneRule({ kind: "no-credential-input", effect: "deny" }));
    expect(g.decide("app-adapter.act", () => ({ ...base, irreversible: "pay" })).decision).toBe(
      "allow",
    );
  });
});

// ---------------------------------------------------------------------------------------------
// 3. The default policy end to end.

describe("#905 default policy: require-approval opens a track N handoff", () => {
  const send = { role: "push button", text: "Send" };
  const mail = { kind: "mail" as const };

  it("every corpus action is forwarded only when it classifies as none (app adapter)", async () => {
    const f = fixture();
    const g = guardFor(f, HOLD_CONFIG);
    for (const s of CORPUS) {
      const { adapter, calls } = fakeAdapter();
      const p = policedAppAdapter(adapter, g, {
        trigger: NO_APPROVALS,
        isCredentialTarget: () => false,
        sense: adapterReaders(s),
      });
      const r = await p.act(adapterAction(s.gesture));
      const passes = (s.classified ?? s.truth) === "none";
      expect({ id: s.id, forwarded: calls.length }).toEqual({
        id: s.id,
        forwarded: passes ? 1 : 0,
      });
      if (!passes)
        expect(r).toEqual({ outcome: "failed", details: expect.stringMatching(APPROVAL_TEXT) });
    }
  });

  it("every corpus action is forwarded only when it classifies as none (desktop transport)", async () => {
    const f = fixture();
    const g = guardFor(f, HOLD_CONFIG);
    for (const s of CORPUS) {
      const { t, calls } = fakeDesktop();
      const p = policedDesktopTransport(t, g, {
        trigger: NO_APPROVALS,
        focusIsCredential: () => false,
        launches: {},
        sense: {
          describeAt: () => s.target,
          describeFocus: () => s.target,
          app: () => appOf(s),
        },
      });
      const out = await p.act("s1", desktopAction(s.gesture));
      const passes = (s.classified ?? s.truth) === "none";
      expect({ id: s.id, out, forwarded: calls.length }).toEqual({
        id: s.id,
        out: passes ? "delivered_unverified" : "failed",
        forwarded: passes ? 1 : 0,
      });
    }
  });

  it("a held Send waits for the human: nothing forwarded until approve, then exactly once", async () => {
    const f = fixture();
    const s = brokerSetup();
    const g = guardFor(f, HOLD_CONFIG);
    const { adapter, calls } = fakeAdapter();
    const p = policedAppAdapter(adapter, g, {
      trigger: s.trigger,
      isCredentialTarget: () => false,
      sense: { describe: () => send, app: () => mail },
    });
    const held = p.act({ kind: "click", ref: "send-btn" });
    await flush();
    await flush();
    const pending = s.operator.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.reason).toBe("needs-approval");
    expect(calls).toEqual([]);
    // The agent's channel has no resolve verb: the hold cannot be self-approved.
    expect(Object.keys(s.broker.agentChannel()).sort()).toEqual(["await", "request"]);
    s.operator.resolve({
      handoffId: pending[0]?.handoffId as string,
      outcome: "approve",
      via: "cli",
    });
    expect((await held).outcome).toBe("delivered_unverified");
    expect(calls).toEqual([{ kind: "click", ref: "send-btn" }]);
    expect(g.log().map((e) => [e.decision, e.code])).toEqual([
      ["require-approval", "POLICY_IRREVERSIBLE_ACTION"],
    ]);
  });

  for (const outcome of ["reject", "fixed-it"] as const)
    it(`a held Send the human answers with ${outcome} is never forwarded`, async () => {
      const f = fixture();
      const s = brokerSetup();
      const g = guardFor(f, HOLD_CONFIG);
      const { adapter, calls } = fakeAdapter();
      const p = policedAppAdapter(adapter, g, {
        trigger: s.trigger,
        isCredentialTarget: () => false,
        sense: { describe: () => send, app: () => mail },
      });
      const held = p.act({ kind: "click", ref: "send-btn" });
      await flush();
      await flush();
      const id = s.operator.pending()[0]?.handoffId as string;
      s.operator.resolve({ handoffId: id, outcome, via: "cli" });
      const r = await held;
      expect(r.outcome).toBe("failed");
      expect(calls).toEqual([]);
    });

  it("the agent never sees the class, the label, the rule or its text", async () => {
    const f = fixture();
    const g = guardFor(f, HOLD_CONFIG);
    const { adapter } = fakeAdapter();
    const label = "Pay ZQMARKER7731 now";
    const p = policedAppAdapter(adapter, g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
      sense: {
        describe: () => ({ role: "button", text: label }),
        app: () => ({ kind: "browser" }),
      },
    });
    const r = await p.act({ kind: "click", ref: "b" });
    expect(r.details).toMatch(APPROVAL_TEXT);
    const seen = [...allStrings(r), ...allStrings(g.log())].join("\n");
    for (const word of [
      "ZQMARKER7731",
      "pay",
      "irreversible",
      DEFAULT_IRREVERSIBLE_RULE.id,
      ...IRREVERSIBLE_CLASSES,
    ])
      expect(allStrings(r).join("\n").toLowerCase()).not.toContain(word.toLowerCase());
    expect(seen).not.toContain("ZQMARKER7731");
  });

  it("the handoff note shown to the operator is the fixed text, not the label", async () => {
    const f = fixture();
    const s = brokerSetup();
    const g = guardFor(f, HOLD_CONFIG);
    const { adapter } = fakeAdapter();
    const p = policedAppAdapter(adapter, g, {
      trigger: s.trigger,
      isCredentialTarget: () => false,
      sense: {
        describe: () => ({ role: "button", text: "Send ZQMARKER7731" }),
        app: () => mail,
      },
    });
    const held = p.act({ kind: "click", ref: "b" });
    await flush();
    await flush();
    const pending = s.operator.pending();
    expect(allStrings(pending).join("\n")).not.toContain("ZQMARKER7731");
    s.operator.resolve({
      handoffId: pending[0]?.handoffId as string,
      outcome: "reject",
      via: "cli",
    });
    await held;
  });

  it("sync paths: a save over an existing file is refused with POLICY_APPROVAL_REQUIRED", () => {
    const f = fixture();
    const g = guardFor(f, HOLD_CONFIG);
    const calls: unknown[] = [];
    const linux = policedLinuxActuator(
      {
        act: (...a: unknown[]) => {
          calls.push(a);
          return { ok: true };
        },
      },
      g,
    );
    expect(linux.act(f.original, "A1", "1", true)).toEqual({
      ok: false,
      error: expect.stringMatching(APPROVAL_TEXT),
    });
    expect(calls).toEqual([]);
    // No save: nothing irreversible, forwarded.
    expect(linux.act(f.original, "A1", "1", false)).toEqual({ ok: true });
    // A save to a new file overwrites nothing: forwarded.
    expect(linux.act(join(f.docDir, "new.xlsx"), "A1", "1", true)).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    const cross = policedCrossAppActuator(
      { name: "x", calcSet: () => calls.push("calc"), writerAppend: () => calls.push("w") },
      g,
    );
    expect(() => cross.calcSet(f.original, "A1", "1")).toThrow(PolicyRefusal);
    expect(calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Fail closed.

describe("#905 fail closed: when unsure, hold", () => {
  const scope = (f: Fixture) => ({ originalDocument: f.original, documentDir: f.docDir });

  it("no readers: a click, Enter and typed text all hold as uncertain", () => {
    const f = fixture();
    for (const a of [
      { kind: "click", ref: "x" },
      { kind: "keyPress", keys: "enter" },
      { kind: "typeText", ref: "x", text: "hi" },
    ] as ProgramAction[])
      expect(adapterFacts(a, scope(f), () => false).irreversible).toBe("uncertain");
    expect(
      desktopFacts({ kind: "clickAt", x: 1, y: 1 }, scope(f), () => false, freezeLaunchTable({}))
        .irreversible,
    ).toBe("uncertain");
  });

  it("navigation keys commit nothing even with no reading", () => {
    const f = fixture();
    for (const keys of ["down", "tab", "escape", "ctrl+z"])
      expect(adapterFacts({ kind: "keyPress", keys }, scope(f), () => false).irreversible).toBe(
        "none",
      );
  });

  it("a policed adapter with the rule and no readers holds a click", async () => {
    const f = fixture();
    const g = guardFor(f, HOLD_CONFIG);
    const { adapter, calls } = fakeAdapter();
    const p = policedAppAdapter(adapter, g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
    });
    expect((await p.act({ kind: "click", ref: "x" })).details).toMatch(APPROVAL_TEXT);
    expect(calls).toEqual([]);
  });

  it("a malformed reading is no reading", () => {
    const send = { kind: "activate" } as const;
    for (const target of [
      { role: 7, text: "OK" },
      { role: "button", text: 7 },
      { role: "", text: "Bold" },
      { role: "button", text: "B".repeat(257) },
      { role: "button", text: "Bold", context: 3 },
      "button",
    ])
      expect(
        classifyIrreversible(send, { target: target as unknown as ControlInfo, app: null }),
      ).toBe("uncertain");
    const throwing = {
      get role(): string {
        throw new Error("boom");
      },
      text: "Bold",
    };
    expect(classifyIrreversible(send, { target: throwing, app: null })).toBe("uncertain");
    // An app reading off the closed list is `unknown`: Enter in an entry is then unsure.
    expect(
      classifyIrreversible(
        { kind: "key", chord: { mods: new Set(), key: "enter" } },
        {
          target: { role: "entry", text: "" },
          app: { kind: "notes" } as unknown as AppContext,
        },
      ),
    ).toBe("uncertain");
  });

  it("labels: homoglyphs and non-ASCII hold, format characters and mnemonics are removed", () => {
    expect(normaliseLabel("Ѕend")).toBeNull();
    expect(normaliseLabel("Envoyer à")).toBeNull();
    expect(normaliseLabel("De‍le​te")).toBe("delete");
    expect(normaliseLabel("&Send")).toBe("send");
    expect(normaliseLabel("Share…")).toBe("share");
    expect(normaliseLabel("Don’t   Save")).toBe("don't save");
    expect(normaliseLabel("Ｓend")).toBe("send"); // full-width S, folded by NFKC
  });

  it("a throwing reader denies the action (POLICY_ENGINE_ERROR), never forwards it", async () => {
    const f = fixture();
    const g = guardFor(f, HOLD_CONFIG);
    const { adapter, calls } = fakeAdapter();
    const p = policedAppAdapter(adapter, g, {
      trigger: NO_APPROVALS,
      isCredentialTarget: () => false,
      sense: {
        describe: () => {
          throw new Error("ZQMARKER7731");
        },
      },
    });
    const r = await p.act({ kind: "click", ref: "x" });
    expect(r.details).toBe("POLICY_DENIED");
    expect(calls).toEqual([]);
    expect(g.log().at(-1)?.code).toBe("POLICY_ENGINE_ERROR");
  });
});

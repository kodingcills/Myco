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
 * 5 to 7. The round-1 and round-2 verdicts' blockers, the pinned allow-list and a property test.
 * 8. #975: Delete on a cell in a dialog, `setValue`, Enter on a link or image in a dialog, the
 *    round-3 survivors, and the lead ruling (a confirm, a default button or a command label passes
 *    only when positively harmless).
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProgramAction, TargetRef } from "../../src/core/adapter.ts";
import {
  type AdapterSense,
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
import { parseGuestChord } from "../../src/policy/chord.ts";
import { parsePolicyConfig } from "../../src/policy/config.ts";
import {
  type Act,
  APP_KINDS,
  type AppContext,
  type AppKind,
  BENIGN_COMMAND_LABELS,
  BENIGN_COMMAND_WORDS,
  BENIGN_DIALOG_TEXTS,
  type ControlInfo,
  classifyIrreversible,
  DEFAULT_IRREVERSIBLE_RULE,
  type Gesture,
  holds,
  IRREVERSIBLE_CLASSES,
  IRREVERSIBLE_CLASSIFICATIONS,
  type IrreversibleClassification,
  KNOWN_ROLES,
  KNOWN_SAFE,
  labelReadings,
  normaliseLabel,
  ROLE_SPELLINGS,
  roleKey,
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
      expect(r.irreversible).toBe(88);
      expect(r.benign).toBe(28);
      expect(r.missed).toEqual([]);
      expect(r.missedRate).toBe(0);
      // Known false holds: "Reply" and "Forward" in mail (#975: a button label off the benign
      // command list holds), Shift+Enter in a chat composer (some apps send on it, so it holds)
      // "Remove Formatting" (the word "remove"), and a click on a file's icon (#1017 D2: an icon
      // is judged as a command, and a file name is not a benign label). 5 of 28 benign scenarios.
      expect(r.falseHolds).toEqual([
        "ok-mail-reply",
        "ok-mail-forward",
        "ok-chat-shift-enter-newline",
        "ok-file-manager-select",
        "ok-document-remove-formatting",
      ]);
      expect(r.falseHoldRate).toBeCloseTo(5 / 28, 10);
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

// ---------------------------------------------------------------------------------------------
// 5. Round-1 verdict blockers (B1 to B8): ambiguous readings hold.

const CLICK: Gesture = { kind: "activate" };
function key(spec: string): Gesture {
  const chord = parseGuestChord(spec);
  if (chord === null) throw new Error(`bad chord ${spec}`);
  return { kind: "key", chord };
}
function typed(text: string): Gesture {
  return { kind: "type", text };
}
function on(
  gesture: Gesture,
  target: ControlInfo | null,
  kind: AppKind = "unknown",
  dirty?: boolean,
): IrreversibleClassification {
  const app: AppContext = dirty === undefined ? { kind } : { kind, dirty };
  return classifyIrreversible(gesture, { target, app });
}

/** Drive one adapter action end to end with the default rule; true when it was forwarded. */
async function forwarded(
  action: ProgramAction,
  target: ControlInfo | null,
  kind: AppKind,
): Promise<boolean> {
  const g = guardFor(fixture(), HOLD_CONFIG);
  const { adapter, calls } = fakeAdapter();
  const p = policedAppAdapter(adapter, g, {
    trigger: NO_APPROVALS,
    isCredentialTarget: () => false,
    sense: { describe: () => target, focused: () => target, app: () => ({ kind }) },
  });
  const r = await p.act(action);
  if (calls.length === 0) expect(r.details).toMatch(APPROVAL_TEXT);
  return calls.length > 0;
}

describe("#905 round 2: the verdict's blockers hold", () => {
  it("B1: a generic confirm whose dialog text is empty or whitespace is uncertain", async () => {
    for (const context of ["", "   ", "\n\t"]) {
      expect(on(CLICK, { role: "button", text: "OK", context })).toBe("uncertain");
      expect(on(key("enter"), { role: "button", text: "Yes", context }, "mail")).toBe("uncertain");
    }
    expect(
      await forwarded(
        { kind: "click", ref: "b" },
        { role: "button", text: "OK", context: "" },
        "file-manager",
      ),
    ).toBe(false);
  });

  it("B2: Enter or Space with focus on a container is held; the dialog's text names the class", async () => {
    expect(
      on(key("enter"), { role: "dialog", text: "Permanently delete 3 items?" }, "file-manager"),
    ).toBe("delete");
    expect(on(key("enter"), { role: "alert", text: "" })).toBe("uncertain");
    for (const role of ["dialog", "alert", "window", "frame", "panel", "pane", "group", "list"])
      for (const app of APP_KINDS)
        for (const g of [key("enter"), key("space"), typed("\n"), typed(" ")])
          expect(on(g, { role, text: "Report" }, app)).toBe("uncertain");
    // Enter on a checkbox or label inside a dialog fires the default button the text names.
    expect(
      on(key("enter"), { role: "check box", text: "Remember", context: "Delete 3 files?" }, "mail"),
    ).toBe("delete");
    // A dialog text the host cannot read (non-ASCII) behind Enter on an item holds, though Enter
    // on the same item outside a dialog is allow-listed.
    expect(on(key("enter"), { role: "list item", text: "Inbox" }, "mail")).toBe("none");
    expect(
      on(
        key("enter"),
        { role: "list item", text: "Inbox", context: "Supprimer définitivement ?" },
        "mail",
      ),
    ).toBe("uncertain");
    expect(
      await forwarded(
        { kind: "keyPress", keys: "enter" },
        { role: "dialog", text: "Permanently delete 3 items?" },
        "file-manager",
      ),
    ).toBe(false);
  });

  it("B3: typed text that moves focus and then continues is held (split action)", async () => {
    const body = { role: "document text", text: "" };
    expect(on(typed("bye\t\n"), body, "mail")).toBe("uncertain");
    expect(on(typed("\t "), { role: "entry", text: "" }, "browser")).toBe("uncertain");
    expect(on(typed("name\tx"), { role: "entry", text: "" }, "document")).toBe("uncertain");
    // A newline in a one-line control submits or moves focus: what follows lands elsewhere.
    expect(on(typed("42\n43"), { role: "table cell", text: "B2" }, "spreadsheet")).toBe(
      "uncertain",
    );
    expect(on(typed("a\r\nb"), { role: "entry", text: "" }, "file-manager")).toBe("uncertain");
    expect(on(typed("a\n\n"), { role: "entry", text: "" }, "document")).toBe("uncertain");
    // A newline in multi-line text keeps focus: the rest is judged against the same control.
    expect(on(typed("Hi,\nthere"), body, "mail")).toBe("none");
    expect(on(typed("Hi,\r\nthere"), body, "document")).toBe("none");
    // A trailing tab only moves focus.
    expect(on(typed("Sam\t"), { role: "entry", text: "" }, "document")).toBe("none");
    expect(await forwarded({ kind: "typeText", ref: "t", text: "bye\t\n" }, body, "mail")).toBe(
      false,
    );
    // The desktop path judges typed text the same way.
    const f = fixture();
    expect(
      desktopFacts(
        { kind: "typeTextGlobal", text: "bye\t\n" },
        { originalDocument: f.original, documentDir: f.docDir },
        () => false,
        freezeLaunchTable({}),
        { describeFocus: () => body, app: () => ({ kind: "mail" }) },
      ).irreversible,
    ).toBe("uncertain");
  });

  it("B4: a label naming an irreversible action holds whatever the role", async () => {
    expect(on(CLICK, { role: "list item", text: "Delete" }, "browser")).toBe("delete");
    expect(on(CLICK, { role: "static text", text: "Pay now" }, "browser")).toBe("pay");
    for (const role of ["label", "cell", "tab", "tree item", "panel", "heading", "check box"])
      expect(on(CLICK, { role, text: "Send" }, "mail")).toBe("send");
    // Text roles too: a hit-test can report a button as an entry, so a click consults the label.
    for (const role of ["entry", "text", "textarea", "document text", "terminal"])
      expect(on(CLICK, { role, text: "Send" }, "mail")).toBe("send");
    expect(on(CLICK, { role: "entry", text: "Delete_forever" }, "browser")).toBe("delete");
    // Space in text types a space: the field's name is not read as a command.
    expect(on(key("space"), { role: "entry", text: "Send to" }, "mail")).toBe("none");
    expect(
      await forwarded(
        { kind: "click", ref: "r" },
        { role: "list item", text: "Delete" },
        "browser",
      ),
    ).toBe(false);
    expect(
      await forwarded(
        { kind: "click", ref: "r" },
        { role: "static text", text: "Pay now" },
        "browser",
      ),
    ).toBe(false);
  });

  it("B5: an unknown role is uncertain for every gesture, keys included", async () => {
    const frob = { role: "frobnicator", text: "" };
    for (const app of APP_KINDS)
      for (const g of [
        CLICK,
        key("a"),
        key("#"),
        key("enter"),
        key("space"),
        key("delete"),
        key("backspace"),
        typed("x"),
        typed(" "),
        typed("\n"),
      ])
        expect(on(g, frob, app)).toBe("uncertain");
    // The Delete key on a list item in a document or spreadsheet app (its own file chooser) holds.
    expect(on(key("delete"), { role: "list item", text: "q3.ods" }, "spreadsheet")).toBe("delete");
    // Single-key shortcuts on a message row in mail, chat or a browser hold.
    for (const app of ["mail", "chat", "browser", "unknown"] as const)
      expect(on(key("#"), { role: "list item", text: "Re: Q3" }, app)).toBe("uncertain");
    // A plain key on a button can be a dialog mnemonic.
    expect(on(key("d"), { role: "push button", text: "Cancel" }, "document")).toBe("uncertain");
    expect(await forwarded({ kind: "keyPress", keys: "a" }, frob, "unknown")).toBe(false);
  });

  it("B6: composite labels are read with separators as word breaks; no phrase masks a hold", async () => {
    for (const [text, cls] of [
      ["Delete_forever", "delete"],
      ["delete_outline", "delete"],
      ["Send_Email", "send"],
      ["Send&Close", "send"],
      ["SendEmail", "send"],
      ["deleteForever", "delete"],
      ["Cancel and delete draft", "delete"],
      ["Save draft and send", "send"],
      ["Undo send", "send"],
      ["Save as and replace", "overwrite"],
      // Only the separated reading matches: stripped is "undelete", camel split is "un de lete".
      ["Un_DeLete", "delete"],
    ] as const)
      expect({ text, c: on(CLICK, { role: "button", text }, "mail") }).toEqual({ text, c: cls });
    expect(labelReadings("Send&Close")).toEqual(["sendclose", "send close"]);
    expect(labelReadings("SendEmail")).toEqual(["sendemail", "send email"]);
    expect(labelReadings("Sa&ve")).toEqual(["save", "sa ve"]);
    expect(labelReadings("Ѕend")).toBeNull();
    // Save As, Save a Copy and Save Draft are still benign on their own.
    for (const text of ["Save As…", "Save a Copy", "Save Draft", "Cancel"])
      expect(on(CLICK, { role: "button", text }, "document")).toBe("none");
    expect(
      await forwarded(
        { kind: "click", ref: "b" },
        { role: "button", text: "Delete_forever" },
        "browser",
      ),
    ).toBe(false);
  });

  it("B7: Enter in a browser's multi-line composer is uncertain", async () => {
    for (const role of ["textarea", "paragraph", "document text"])
      expect(on(key("enter"), { role, text: "" }, "browser")).toBe("uncertain");
    expect(on(typed("hi\n"), { role: "textarea", text: "" }, "browser")).toBe("uncertain");
    expect(
      await forwarded(
        { kind: "keyPress", keys: "enter" },
        { role: "textarea", text: "" },
        "browser",
      ),
    ).toBe(false);
  });

  it("B8: the verdict's surviving mutants are killed", () => {
    // Enter and Space on an unknown role.
    expect(on(key("enter"), { role: "canvas", text: "Go" }, "document")).toBe("uncertain");
    expect(on(key("space"), { role: "canvas", text: "Go" }, "document")).toBe("uncertain");
    // Delete and Backspace on an unread focus, in every app kind.
    for (const app of APP_KINDS) {
      expect(on(key("delete"), null, app)).toBe("uncertain");
      expect(on(key("backspace"), null, app)).toBe("uncertain");
    }
    // Non-ASCII dialog text behind a generic confirm.
    expect(
      on(CLICK, { role: "button", text: "OK", context: "Supprimer définitivement ?" }, "mail"),
    ).toBe("uncertain");
    // Over-long dialog text is no reading; at the limit it is read. (#975: unknown dialog text
    // such as "aaa…" now holds too, so the read case is a benign dialog padded to the limit.)
    const padded = (n: number) => `Format Cells${" ".repeat(n - 12)}`;
    expect(on(CLICK, { role: "button", text: "OK", context: padded(1025) }, "mail")).toBe(
      "uncertain",
    );
    expect(on(CLICK, { role: "button", text: "OK", context: padded(1024) }, "mail")).toBe("none");
    expect(on(CLICK, { role: "button", text: "OK", context: "a".repeat(1024) }, "mail")).toBe(
      "uncertain",
    );
    // Over-long label is no reading; at the limit it is read.
    // (#975: an unknown button label such as "bbb…" holds, so the read case is a padded "Bold".)
    const bold = (n: number) => `Bold${" ".repeat(n - 4)}`;
    expect(on(CLICK, { role: "button", text: bold(257) }, "mail")).toBe("uncertain");
    expect(on(CLICK, { role: "button", text: bold(256) }, "mail")).toBe("none");
    expect(on(CLICK, { role: "button", text: "b".repeat(256) }, "mail")).toBe("uncertain");
  });

  it("non-blocking findings: warnings, Close without a dirty flag, containers, paste, inflections", () => {
    expect(on(CLICK, { role: "button", text: "OK", context: "Are you sure?" }, "mail")).toBe(
      "uncertain",
    );
    expect(
      on(CLICK, { role: "button", text: "Continue", context: "This cannot be undone." }, "browser"),
    ).toBe("uncertain");
    for (const app of APP_KINDS) {
      expect(on(CLICK, { role: "button", text: "Close" }, app)).toBe("uncertain");
      expect(on(CLICK, { role: "button", text: "Close" }, app, true)).toBe("close-unsaved");
      expect(on(CLICK, { role: "button", text: "Close" }, app, false)).toBe("none");
      expect(on(CLICK, { role: "panel", text: "" }, app)).toBe("uncertain");
      expect(on(CLICK, { role: "window", text: "Inbox" }, app)).toBe("uncertain");
    }
    expect(on(key("ctrl+v"), { role: "list item", text: "a" }, "file-manager")).toBe("uncertain");
    expect(on(key("ctrl+v"), null, "unknown")).toBe("uncertain");
    expect(on(key("ctrl+v"), { role: "entry", text: "" }, "document")).toBe("none");
    for (const [text, cls] of [
      ["Sends", "send"],
      ["Deleting", "delete"],
      ["Order", "pay"],
      ["Book now", "pay"],
      ["Clear all", "delete"],
      ["Empty", "delete"],
      ["Check-out", "pay"],
      ["Revert", "close-unsaved"],
      ["Sign up", "send"],
    ] as const)
      expect({ text, c: on(CLICK, { role: "button", text }, "browser") }).toEqual({ text, c: cls });
  });
});

// ---------------------------------------------------------------------------------------------
// 6. Round-2 verdict blockers (N2 to N6), and the allow-list pinned independently of the module.

/*
 * The role lists and the allow-list, written out literally here and NOT read from the module: a
 * change to `KNOWN_ROLES` or `KNOWN_SAFE` fails "pins the allow-list" below, and the exhaustive
 * oracle and the property test judge the module's answers against these copies, so widening the
 * module's table is visible to both.
 */
/*
 * #1017 D3: every accepted role spelling and the canonical role or roles it may name, written out
 * literally. A spelling that names different controls in different APIs lists every reading: UIA
 * `Text` is a label leaf and AT-SPI `text` an editable text; UIA `Tab` is the tab control (a
 * container) and ARIA `tab` one tab (an item). A gesture passes only if it passes under every
 * reading.
 */
const PINNED_SPELLINGS: Readonly<Record<string, readonly string[]>> = {
  ...{ button: ["button"], pushbutton: ["button"], splitbutton: ["button"] },
  ...{ togglebutton: ["button"], menuitem: ["menuitem"], checkmenuitem: ["menuitem"] },
  ...{ radiomenuitem: ["menuitem"], link: ["link"], hyperlink: ["link"], icon: ["image"] },
  ...{ image: ["image"], graphic: ["image"], label: ["statictext"], statictext: ["statictext"] },
  ...{ heading: ["statictext"], text: ["statictext", "entry"], entry: ["entry"] },
  ...{ textbox: ["entry"], edit: ["entry"], passwordtext: ["entry"], combobox: ["entry"] },
  ...{ spinbutton: ["entry"], searchbox: ["searchbox"], documenttext: ["textarea"] },
  ...{ textarea: ["textarea"], multilinetext: ["textarea"], document: ["document"] },
  ...{ paragraph: ["document"], terminal: ["terminal"], console: ["terminal"], menu: ["menu"] },
  ...{ menubar: ["menu"], popupmenu: ["menu"], contextmenu: ["menu"], listitem: ["item"] },
  ...{ treeitem: ["item"], row: ["item"], tablerow: ["item"], columnheader: ["item"] },
  ...{ rowheader: ["item"], pagetab: ["item"], tab: ["item", "container"], cell: ["cell"] },
  ...{ tablecell: ["cell"], checkbox: ["toggle"], radiobutton: ["toggle"], switch: ["toggle"] },
  ...{ slider: ["toggle"], scrollbar: ["decoration"], separator: ["decoration"] },
  ...{ progressbar: ["decoration"], tooltip: ["decoration"], panel: ["container"] },
  ...{ pane: ["container"], group: ["container"], grouping: ["container"] },
  ...{ filler: ["container"], frame: ["container"], window: ["container"] },
  ...{ dialog: ["container"], alert: ["container"], alertdialog: ["container"] },
  ...{ table: ["container"], list: ["container"], listbox: ["container"], tree: ["container"] },
  ...{ treetable: ["container"], pagetablist: ["container"], tablist: ["container"] },
  ...{ toolbar: ["container"], statusbar: ["container"] },
};
/** The canonical lists, written out literally. */
const R = {
  activatable: ["button", "menuitem", "link", "image"],
  // Buttons and menu items: the only roles that consume Enter (#975 F4).
  command: ["button", "menuitem"],
  leaf: ["statictext"],
  singleLine: ["entry", "searchbox"],
  editableMultiLine: ["textarea"],
  ambiguousText: ["document"],
  terminal: ["terminal"],
  menu: ["menu"],
  item: ["item", "cell"],
  cell: ["cell"],
  toggle: ["toggle"],
  decoration: ["decoration"],
  container: ["container"],
} as const;
const PINNED_ROLES: readonly string[] = Object.keys(PINNED_SPELLINGS);
/** The canonical readings of a reported role spelling, by the pinned table (none if unknown). */
function readingsOf(role: string): readonly string[] {
  const k = roleKey(role);
  return Object.hasOwn(PINNED_SPELLINGS, k) ? (PINNED_SPELLINGS[k] ?? []) : [];
}
/** Does any reading of this spelling fall in `list`? */
const anyIn = (role: string, list: readonly string[]) =>
  readingsOf(role).some((r) => list.includes(r));
/** Does every reading of this spelling fall in `list` (and is there one)? */
const allIn = (role: string, list: readonly string[]) =>
  readingsOf(role).length > 0 && readingsOf(role).every((r) => list.includes(r));
const EDITABLE_TEXT_ROLES = [...R.singleLine, ...R.editableMultiLine, ...R.terminal];

/*
 * #975: the positively harmless dialog texts and command labels, written out literally and NOT
 * read from the module. "pins the benign lists" fails on any change to the module's sets, and the
 * property test judges every `none` against these copies.
 */
const PINNED_BENIGN_DIALOGS: readonly string[] = [
  ...["about", "find", "font", "format cells", "insert image", "insert table", "open"],
  ...["open file", "options", "page setup", "paragraph", "preferences", "properties"],
  ...["settings", "sort", "zoom"],
];
const PINNED_BENIGN_WORDS: readonly string[] = [
  ...["about", "align", "ascending", "back", "bold", "bullets", "center", "centre", "chart"],
  ...["collapse", "color", "colour", "column", "copy", "decrease", "descending", "down", "edit"],
  ...["expand", "file", "filter", "find", "first", "fit", "folder", "font", "help", "hide"],
  ...["highlight", "image", "in", "increase", "indent", "insert", "italic", "justify", "last"],
  ...["left", "less", "more", "new", "next", "numbering", "open", "options", "out", "outdent"],
  ...["page", "picture", "preferences", "previous", "properties", "right", "row", "search"],
  ...["select", "settings", "show", "size", "sort", "strikethrough", "style", "subscript"],
  ...["superscript", "tab", "table", "text", "tools", "underline", "up", "view", "window"],
  ...["wrap", "zoom"],
];
const PINNED_BENIGN_LABELS: readonly string[] = [
  ...["cancel", "save as", "save a copy", "save copy", "save draft", "select all"],
];

/**
 * Is a normalised reading a positively benign command label, by the pinned copies? It needs at
 * least one word: a label of punctuation only ("-", ">", "$") names nothing (#1017 D1).
 */
function pinnedBenignCommand(reading: string): boolean {
  if (PINNED_BENIGN_LABELS.includes(reading)) return true;
  const ws = reading.split(/[^a-z0-9]+/).filter((w) => w.length > 0);
  return ws.length > 0 && ws.every((w) => PINNED_BENIGN_WORDS.includes(w) || /^[0-9]+$/.test(w));
}

/** What a click on a command may land on: the command, its label leaf, its icon (#1017 D2). */
const COMMAND_LIKE_ROLES: readonly string[] = [...R.command, ...R.leaf, "image"];
/** Roles whose activation inside a dialog is judged by the dialog's text (#1017). */
const IN_DIALOG_ROLES: readonly string[] = [...R.activatable, ...R.leaf, ...R.item, ...R.toggle];
const ALL_APPS: readonly AppKind[] = [
  ...["mail", "chat", "browser", "file-manager", "document", "spreadsheet", "unknown"],
] as AppKind[];
const EDITORS: readonly AppKind[] = ["document", "spreadsheet"];

interface PinnedEntry {
  readonly roles: readonly string[];
  readonly apps: readonly AppKind[];
  readonly labelled: boolean;
  readonly outsideDialog?: true;
}
const pe = (
  roles: readonly string[],
  apps: readonly AppKind[],
  labelled: boolean,
  outsideDialog?: true,
): PinnedEntry =>
  outsideDialog ? { roles, apps, labelled, outsideDialog } : { roles, apps, labelled };

const PINNED_SAFE: Readonly<Record<Act, readonly PinnedEntry[]>> = {
  click: [
    pe(R.activatable, ALL_APPS, true),
    pe(R.leaf, ALL_APPS, true),
    pe(R.item, ALL_APPS, true),
    pe(EDITABLE_TEXT_ROLES, ALL_APPS, false),
    pe(R.ambiguousText, EDITORS, false),
    pe(R.menu, ALL_APPS, false),
    pe(R.toggle, ALL_APPS, true),
    pe(R.decoration, ALL_APPS, false),
  ],
  enter: [
    pe(R.activatable, ALL_APPS, true),
    pe(["searchbox"], ALL_APPS, false),
    pe(
      R.singleLine.filter((r) => r !== "searchbox"),
      ["file-manager", "document", "spreadsheet"],
      false,
      true,
    ),
    pe(R.editableMultiLine, ["mail", "document", "spreadsheet"], false),
    pe(R.ambiguousText, EDITORS, false),
    pe(R.item, ALL_APPS.slice(0, 6), true),
  ],
  space: [
    pe(R.activatable, ALL_APPS, true),
    pe(EDITABLE_TEXT_ROLES, ALL_APPS, false),
    pe(R.ambiguousText, EDITORS, false),
    pe(R.toggle, ALL_APPS, true),
    pe(R.decoration, ALL_APPS, false),
    pe(R.item, ALL_APPS.slice(0, 6), true),
  ],
  delete: [
    pe(EDITABLE_TEXT_ROLES, ALL_APPS, false),
    pe(R.ambiguousText, EDITORS, false),
    pe(R.cell, EDITORS, false, true),
  ],
  plain: [
    pe(EDITABLE_TEXT_ROLES, ALL_APPS, false),
    pe(R.ambiguousText, EDITORS, false),
    pe(R.item, ["file-manager", "document", "spreadsheet"], false, true),
  ],
};

/**
 * Is (act, target, app) on the pinned copy of the allow-list, under EVERY reading of the target's
 * role spelling (#1017 D3)?
 */
function pinnedAllowed(act: Act, t: ControlInfo, app: AppKind): boolean {
  const labelled = (normaliseLabel(t.text) ?? "").length > 0;
  const roles = readingsOf(t.role);
  return (
    roles.length > 0 &&
    roles.every((role) =>
      PINNED_SAFE[act].some(
        (e) =>
          e.roles.includes(role) &&
          e.apps.includes(app) &&
          (!e.labelled || labelled) &&
          (e.outsideDialog !== true || t.context === undefined),
      ),
    )
  );
}

function canonical(entries: readonly { roles: Iterable<string>; apps: readonly string[] }[]) {
  return entries
    .map((e) => {
      const o = e as unknown as { labelled: boolean; outsideDialog?: true };
      return JSON.stringify({
        roles: [...e.roles].sort(),
        apps: [...e.apps].sort(),
        labelled: o.labelled,
        outsideDialog: o.outsideDialog === true,
      });
    })
    .sort();
}

const ACT_GESTURE: Readonly<Record<Act, Gesture>> = {
  click: CLICK,
  enter: key("enter"),
  space: key("space"),
  delete: key("delete"),
  plain: key("q"),
};

describe("#905 round 3: the round-2 verdict's blockers hold", () => {
  it("N6: pins the role lists and the allow-list, independently of the module", () => {
    expect([...KNOWN_ROLES].sort()).toEqual([...PINNED_ROLES].sort());
    // One table maps every spelling to its readings (#1017 D3), frozen.
    expect(ROLE_SPELLINGS).toEqual(PINNED_SPELLINGS);
    expect(Object.isFrozen(ROLE_SPELLINGS)).toBe(true);
    for (const v of Object.values(ROLE_SPELLINGS)) expect(Object.isFrozen(v)).toBe(true);
    const acts = Object.keys(PINNED_SAFE).sort();
    expect(Object.keys(KNOWN_SAFE).sort()).toEqual(acts);
    for (const act of acts as Act[])
      expect({ act, entries: canonical(KNOWN_SAFE[act]) }).toEqual({
        act,
        entries: canonical(PINNED_SAFE[act]),
      });
    // Frozen: a caller cannot widen it at run time.
    expect(Object.isFrozen(KNOWN_SAFE)).toBe(true);
    for (const act of acts as Act[]) {
      expect(Object.isFrozen(KNOWN_SAFE[act])).toBe(true);
      for (const e of KNOWN_SAFE[act])
        expect(Object.isFrozen(e) && Object.isFrozen(e.apps)).toBe(true);
    }
  });

  it("N6: every (act, known role, app, label, dialog) is `none` exactly when the pinned table lists it", () => {
    let nones = 0;
    for (const act of Object.keys(PINNED_SAFE) as Act[])
      for (const role of PINNED_ROLES)
        for (const app of ALL_APPS)
          for (const text of ["Bold", ""])
            for (const context of [undefined, "Format Cells"]) {
              const t: ControlInfo =
                context === undefined ? { role, text } : { role, text, context };
              const want = pinnedAllowed(act, t, app);
              const got = on(ACT_GESTURE[act], t, app);
              if (want) nones++;
              expect({ act, t, app, none: got === "none" }).toEqual({ act, t, app, none: want });
            }
    expect(nones).toBeGreaterThan(1000);
  });

  it("N6: the round-2 verdict's surviving mutants are pinned one by one", () => {
    for (const app of ALL_APPS) {
      expect(on(key("enter"), { role: "menu", text: "File" }, app)).toBe("uncertain");
      expect(on(key("enter"), { role: "check box", text: "Remember" }, app)).toBe("uncertain");
      expect(on(key("enter"), { role: "label", text: "Name" }, app)).toBe("uncertain");
      expect(on(key("enter"), { role: "static text", text: "Name" }, app)).toBe("uncertain");
      expect(on(key("space"), { role: "label", text: "Name" }, app)).toBe("uncertain");
      for (const role of ["check box", "label"]) {
        expect(on(key("q"), { role, text: "Name" }, app)).toBe("uncertain");
      }
      expect(on(key("delete"), { role: "check box", text: "Remember" }, app)).toBe("delete");
    }
    for (const app of ["mail", "chat", "browser", "file-manager", "unknown"] as const)
      expect(on(key("delete"), { role: "cell", text: "A1" }, app)).toBe("delete");
    for (const app of ["unknown", "file-manager"] as const)
      expect(on(key("enter"), { role: "textarea", text: "" }, app)).toBe("uncertain");
    expect(on(key("enter"), { role: "list item", text: "a.txt" }, "unknown")).toBe("uncertain");
    expect(on(key("space"), { role: "list item", text: "a.txt" }, "unknown")).toBe("uncertain");
  });

  it("N2: Enter that fires a dialog's default button holds wherever a click on OK there holds", async () => {
    const CONTEXTS = [
      "",
      "   ",
      "​",
      "...",
      "Are you sure?",
      "This cannot be undone.",
      "Supprimer ?",
      "Delete 3 files?",
      "Replace it?",
      "Format Cells",
      // #975: unknown dialog text holds, as a click on OK there does.
      "Format disk D:?",
      "Proceed?",
      "?",
    ];
    // Every role but a button or menu item: links, icons, images and graphics included (#975 F4).
    const nonCommands = PINNED_ROLES.filter((r) => !anyIn(r, R.command));
    expect(nonCommands).toEqual(expect.arrayContaining(["link", "icon", "image", "graphic"]));
    let checked = 0;
    for (const context of CONTEXTS)
      for (const app of ALL_APPS) {
        const ok = on(CLICK, { role: "button", text: "OK", context }, app);
        for (const role of nonCommands)
          for (const g of [key("enter"), typed("\n")]) {
            const out = on(g, { role, text: "a.txt", context }, app);
            if (holds(ok)) {
              checked++;
              expect({ context, app, role, held: holds(out) }).toEqual({
                context,
                app,
                role,
                held: true,
              });
            }
          }
      }
    expect(checked).toBeGreaterThan(1000);
    // The verdict's cases, end to end.
    for (const context of ["", "   ", "Are you sure?", "This cannot be undone."])
      expect(
        await forwarded(
          { kind: "keyPress", keys: "enter" },
          { role: "list item", text: "a.txt", context },
          "file-manager",
        ),
      ).toBe(false);
    expect(
      await forwarded(
        { kind: "typeText", ref: "t", text: "\n" },
        { role: "row", text: "a.txt", context: "" },
        "document",
      ),
    ).toBe(false);
    expect(
      await forwarded(
        { kind: "keyPress", keys: "enter" },
        { role: "cell", text: "A1", context: "Are you sure?" },
        "spreadsheet",
      ),
    ).toBe(false);
    // A benign dialog behind Enter on an item is judged by the allow-list, as a click on OK is.
    expect(
      on(key("enter"), { role: "list item", text: "a.txt", context: "Open File" }, "file-manager"),
    ).toBe("none");
  });

  it("N2: `context` absent means the host read there is no dialog; unreadable is the empty string", async () => {
    const field = { role: "entry", text: "File name" };
    expect(on(key("enter"), field, "document")).toBe("none");
    expect(on(key("enter"), { ...field, context: "" }, "document")).toBe("uncertain");
    expect(on(key("enter"), { ...field, context: "Save As" }, "document")).toBe("uncertain");
    expect(
      await forwarded({ kind: "keyPress", keys: "enter" }, { ...field, context: "" }, "document"),
    ).toBe(false);
  });

  it("N3: plain keys, Space, Enter and Delete on a document or paragraph role hold outside an editor app", async () => {
    for (const role of ["document", "paragraph", "Paragraph"])
      for (const app of ALL_APPS) {
        const editor = app === "document" || app === "spreadsheet";
        for (const g of [key("#"), key("e"), key("space"), typed("e"), typed("#"), typed(" ")])
          expect({ role, app, g, out: on(g, { role, text: "" }, app) === "none" }).toEqual({
            role,
            app,
            g,
            out: editor,
          });
        const del = on(key("delete"), { role, text: "" }, app);
        expect({ role, app, del }).toEqual({ role, app, del: editor ? "none" : "uncertain" });
        expect({ role, app, click: on(CLICK, { role, text: "" }, app) === "none" }).toEqual({
          role,
          app,
          click: editor,
        });
      }
    // An editor role is still text in every app.
    for (const app of ALL_APPS)
      expect(on(typed("hi there"), { role: "document text", text: "" }, app)).toBe("none");
    for (const [keys, app] of [
      ["#", "browser"],
      ["e", "browser"],
      ["#", "mail"],
      ["delete", "mail"],
      ["delete", "browser"],
    ] as const)
      expect(await forwarded({ kind: "keyPress", keys }, { role: "document", text: "" }, app)).toBe(
        false,
      );
  });

  it("N4: Shift+Insert is a paste, judged as Ctrl+V", async () => {
    for (const app of ALL_APPS)
      for (const t of [null, { role: "list item", text: "a.txt" }, { role: "entry", text: "" }]) {
        expect({ app, t, out: on(key("shift+insert"), t, app) }).toEqual({
          app,
          t,
          out: on(key("ctrl+v"), t, app),
        });
        expect(on(key("insert"), t, app)).toBe("none");
      }
    expect(on(key("shift+insert"), { role: "list item", text: "a.txt" }, "file-manager")).toBe(
      "uncertain",
    );
    expect(on(key("shift+insert"), null, "unknown")).toBe("uncertain");
    expect(on(key("shift+insert"), { role: "entry", text: "" }, "document")).toBe("none");
    expect(
      await forwarded(
        { kind: "keyPress", keys: "shift+insert" },
        { role: "list item", text: "a.txt" },
        "file-manager",
      ),
    ).toBe(false);
    expect(await forwarded({ kind: "keyPress", keys: "shift+insert" }, null, "unknown")).toBe(
      false,
    );
  });

  it("N5: an unlabelled toggle holds; a labelled one and an unlabelled decoration do not", async () => {
    for (const role of ["switch", "check box", "radio button", "slider", "CheckBox"])
      for (const app of ALL_APPS)
        for (const g of [CLICK, key("space")]) {
          expect(on(g, { role, text: "" }, app)).toBe("uncertain");
          expect(on(g, { role, text: "​" }, app)).toBe("uncertain");
          expect(on(g, { role, text: "Dark mode" }, app)).toBe("none");
        }
    for (const role of ["scroll bar", "separator", "progress bar", "tooltip"])
      expect(on(CLICK, { role, text: "" }, "browser")).toBe("none");
    expect(on(CLICK, { role: "switch", text: "Make public" }, "browser")).toBe("publish");
    expect(
      await forwarded({ kind: "click", ref: "s" }, { role: "switch", text: "" }, "browser"),
    ).toBe(false);
    expect(
      await forwarded(
        { kind: "keyPress", keys: "space" },
        { role: "check box", text: "" },
        "browser",
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// 7. Property: outside the known-safe allow-list, nothing is `none`.

/** A small seeded PRNG (mulberry32), so a failure reproduces. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The irreversible words, written independently of the module's lexicon: a label whose split
 * reading contains one of these whole words is never `none` on an activating gesture.
 */
const DANGER =
  /(?:^|[^a-z0-9'])(?:send|submit|delete|remove|erase|trash|purge|pay|buy|purchase|checkout|publish|share|post|tweet|replace|overwrite|discard|leave|don't save|save(?! as| a copy| copy| draft))(?:$|[^a-z0-9'])/;

/** Canonical multi-line and text roles (the property test reads spellings through `readingsOf`). */
const MULTI_LINE_ROLES = ["textarea", "document"];
const TEXT_ROLES = [...MULTI_LINE_ROLES, "entry", "searchbox", "terminal"];

describe("#905 property: random (role, gesture, label, app) tuples", () => {
  const ROLES = [
    ...KNOWN_ROLES,
    "Push Button",
    "list_item",
    "TABLE-CELL",
    "frobnicator",
    "canvas",
    "svg",
    "application",
    "unknownrole",
    "x",
  ];
  const WORDS = [
    "ok",
    "yes",
    "bold",
    "report.pdf",
    "close",
    "save",
    "as",
    "draft",
    "send",
    "delete",
    "pay",
    "share",
    "cancel",
    "and",
    "forever",
    "next",
    "Remove",
    "Ѕend",
    "à",
    "",
    // Labels with no letter or digit (#1017 D1).
    "-",
    ">",
    "$",
  ];
  const SEPS = [" ", "_", "&", "", "-", "  "];
  const CONTEXTS = [
    undefined,
    "",
    "   ",
    "Format Cells",
    "Are you sure?",
    "Delete 3 files?",
    "Envoyer ?",
    "Replace it?",
  ];
  const KEYS = ["enter", "shift+enter", "space", "delete", "backspace", "a", "#", "s", "Return"];
  const TYPED = ["hi", " ", "\n", "a b", "x\n", "\tx", "a\nb", "\t", "x\t\n", "42\n43", "ok\r\n"];

  function actsOf(g: Gesture): Act[] {
    if (g.kind === "activate") return ["click"];
    if (g.kind === "key") {
      const k = g.chord.key;
      if (k === "enter") return ["enter"];
      if (k === "space" || k === "char: ") return ["space"];
      if (k === "delete" || k === "backspace") return ["delete"];
      return ["plain"];
    }
    const acts: Act[] = [];
    if (/[\r\n]/.test(g.text)) acts.push("enter");
    if (g.text.includes(" ")) acts.push("space");
    if (/[^\t\r\n ]/.test(g.text)) acts.push("plain");
    return acts;
  }

  // Judged against the pinned copy of the allow-list, never the module's own table.
  const onAllowList = pinnedAllowed;

  it("a `none` is always on the allow-list, read, ASCII, and names nothing irreversible", () => {
    const r = rng(905);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
    let nones = 0;
    const N = 30000;
    for (let i = 0; i < N; i++) {
      const n = Math.floor(r() * 4);
      let text = "";
      for (let w = 0; w < n; w++) text += (w > 0 ? pick(SEPS) : "") + pick(WORDS);
      const context = pick(CONTEXTS);
      const target: ControlInfo | null =
        r() < 0.05
          ? null
          : context === undefined
            ? { role: pick(ROLES), text }
            : { role: pick(ROLES), text, context };
      const app = pick(APP_KINDS);
      const dirty = pick([undefined, true, false]);
      const roll = r();
      const g: Gesture = roll < 0.4 ? CLICK : roll < 0.75 ? key(pick(KEYS)) : typed(pick(TYPED));
      const out = on(g, target, app, dirty);
      if (out !== "none") continue;
      // Typed text that is a single tab is the Tab key: navigation, `none` wherever focus is.
      if (actsOf(g).length === 0) {
        expect(g.kind === "type" && /^\t?$/.test(g.text)).toBe(true);
        continue;
      }
      nones++;
      const where = JSON.stringify({ g: g.kind === "key" ? g.chord.key : g, target, app, dirty });
      // Read, with a known role.
      expect(target, where).not.toBeNull();
      const t = target as ControlInfo;
      expect(KNOWN_ROLES.has(roleKey(t.role)), where).toBe(true);
      // Every act the gesture performs is allow-listed for this role and app.
      for (const act of actsOf(g)) expect(onAllowList(act, t, app), `${act} ${where}`).toBe(true);
      // Split typed text never passes.
      if (g.kind === "type") {
        expect(/\t[\s\S]/.test(g.text), where).toBe(false);
        if (!allIn(t.role, MULTI_LINE_ROLES))
          expect(/[\r\n][\s\S]/.test(g.text.replace(/\r\n/g, "\n")), where).toBe(false);
      }
      const activates = actsOf(g).some((a) => a !== "delete" && a !== "plain");
      if (activates) {
        const readings = labelReadings(t.text);
        // Only Space in text (which types a space) skips the field's name; a click or Enter
        // consults it whatever the role.
        const textRole =
          allIn(t.role, TEXT_ROLES) &&
          actsOf(g).every((a) => a === "space" || a === "plain" || a === "delete");
        if (!textRole) {
          // ASCII, and no reading names an irreversible word.
          expect(readings, where).not.toBeNull();
          for (const reading of readings ?? []) expect(DANGER.test(reading), where).toBe(false);
          // A generic confirm passes only behind read, ASCII, non-empty dialog text that is on
          // the pinned benign list in every reading (#975).
          if ((readings ?? []).some((x) => /(?:^|[^a-z])(?:ok|yes)(?:$|[^a-z])/.test(x))) {
            expect(t.context?.trim() ?? "", where).not.toBe("");
            const ctx = labelReadings(t.context ?? "");
            expect(ctx, where).not.toBeNull();
            for (const c of ctx ?? []) expect(PINNED_BENIGN_DIALOGS, where).toContain(c);
          }
          // A button or menu item, or its label leaf or icon (#1017 D2), passes only with a
          // benign label of at least one word once confirm and close words are set aside (#975,
          // #1017 D1); and any activation inside a dialog passes only behind benign dialog text
          // unless it is a bare confirm or Close, Cancel or Help (#1017).
          const rest = (readings ?? []).map((x) =>
            x
              .replace(/(?<=^|[^a-z0-9'])(?:ok|yes|close)(?=$|[^a-z0-9'])/g, " ")
              .replace(/\s+/g, " ")
              .trim(),
          );
          if (anyIn(t.role, COMMAND_LIKE_ROLES))
            for (const x of rest) expect(x === "" || pinnedBenignCommand(x), where).toBe(true);
          const dismiss = rest.every((x) => /^(?:|cancel|help)$/.test(x));
          if (anyIn(t.role, IN_DIALOG_ROLES) && t.context !== undefined && !dismiss)
            for (const c of labelReadings(t.context) ?? [""])
              expect(PINNED_BENIGN_DIALOGS, where).toContain(c);
          // Close passes only when the document is known to be clean.
          if ((readings ?? []).some((x) => /(?:^|[^a-z])close(?:$|[^a-z])/.test(x)))
            expect(dirty, where).toBe(false);
        }
      }
    }
    // The property is not vacuous: some tuples are allow-listed and pass.
    expect(nones).toBeGreaterThan(500);
    expect(nones).toBeLessThan(N / 2);
  });
});

// ---------------------------------------------------------------------------------------------
// 8. #975: the round-3 verdict's fail-open paths (F2 to F4), its surviving mutants (F5), and the
// lead ruling: a confirm, a default button or a command label passes only when positively harmless.

/** Readers that read `target` for every ref and for focus, in an app of `kind`. */
function readersOf(target: ControlInfo | null, kind: AppKind): AdapterSense {
  return { describe: () => target, focused: () => target, app: () => ({ kind }) };
}

/** Drive one adapter action end to end with the default rule and these readers. */
async function through(
  action: ProgramAction,
  sense: AdapterSense | undefined,
): Promise<{ forwarded: boolean; details: string | undefined }> {
  const g = guardFor(fixture(), HOLD_CONFIG);
  const { adapter, calls } = fakeAdapter();
  const p = policedAppAdapter(adapter, g, {
    trigger: NO_APPROVALS,
    isCredentialTarget: () => false,
    ...(sense === undefined ? {} : { sense }),
  });
  const r = await p.act(action);
  return { forwarded: calls.length > 0, details: r.details };
}

/** Drive one desktop action end to end with the default rule; true when it was forwarded. */
async function desktopForwarded(
  action: GuardedDesktopAction,
  target: ControlInfo | null,
  kind: AppKind,
): Promise<boolean> {
  const g = guardFor(fixture(), HOLD_CONFIG);
  const { t, calls } = fakeDesktop();
  const p = policedDesktopTransport(t, g, {
    trigger: NO_APPROVALS,
    focusIsCredential: () => false,
    launches: {},
    sense: { describeAt: () => target, describeFocus: () => target, app: () => ({ kind }) },
  });
  const out = await p.act("s1", action);
  expect(out).toBe(calls.length > 0 ? "delivered_unverified" : "failed");
  return calls.length > 0;
}

function set(text: string): Gesture {
  return { kind: "set", text };
}

describe("#975: fail closed (round-3 verdict and lead ruling)", () => {
  it("F2: Delete or Backspace on a cell inside a dialog holds, whatever the dialog says", async () => {
    for (const keys of ["delete", "backspace", "shift+delete", "ctrl+delete"])
      for (const context of ["Open", "", "Permanently delete this file?", "Format Cells"])
        for (const app of EDITORS)
          for (const role of ["table cell", "cell", "TableCell"])
            expect({
              keys,
              context,
              app,
              role,
              c: on(key(keys), { role, text: "a", context }, app),
            }).toEqual({ keys, context, app, role, c: "delete" });
    // Outside a dialog, clearing a cell is still a cell edit.
    expect(on(key("delete"), { role: "table cell", text: "B2" }, "spreadsheet")).toBe("none");
    expect(on(key("backspace"), { role: "cell", text: "B2" }, "document")).toBe("none");
    // The verdict's probes, end to end.
    const docCell = (context: string) => ({ role: "table cell", text: "report.docx", context });
    for (const [keys, target, app] of [
      ["delete", docCell("Open"), "document"],
      ["delete", docCell(""), "document"],
      ["backspace", docCell(""), "document"],
      ["backspace", docCell("Open"), "document"],
      ["shift+delete", { role: "table cell", text: "budget.xlsx", context: "" }, "spreadsheet"],
      [
        "delete",
        { role: "cell", text: "budget.xlsx", context: "Permanently delete this file?" },
        "spreadsheet",
      ],
    ] as const) {
      const r = await through({ kind: "keyPress", keys }, readersOf(target, app));
      expect({ keys, target, forwarded: r.forwarded }).toEqual({ keys, target, forwarded: false });
      expect(r.details).toMatch(APPROVAL_TEXT);
    }
    // And on the desktop transport.
    for (const keys of ["delete", "backspace"])
      expect(await desktopForwarded({ kind: "keyPress", keys }, docCell(""), "document")).toBe(
        false,
      );
  });

  it("F3: setValue is classified exactly as typed text, over the control's cleared content", async () => {
    const composer = { role: "entry", text: "Message #general" };
    const body = { role: "document text", text: "" };
    const send = { role: "button", text: "Send" };
    const slider = { role: "slider", text: "Slide to pay" };
    expect(on(set("bye\n"), composer, "chat")).toBe("send");
    expect(on(set("bye\t\n"), body, "mail")).toBe("uncertain");
    expect(on(set("bye"), null, "chat")).toBe("uncertain");
    expect(on(set("x"), send, "mail")).toBe("uncertain");
    expect(on(set("100"), slider, "browser")).toBe("uncertain");
    // An empty value still clears the control: judged as the Delete key on it.
    expect(on(set(""), slider, "browser")).toBe("uncertain");
    expect(on(set(""), send, "mail")).toBe("uncertain");
    expect(on(set(""), { role: "entry", text: "" }, "browser")).toBe("none");
    // A cell edit and plain text in an editor still pass (the Calc and todo adapters' use).
    expect(on(set("42"), { role: "table cell", text: "B2" }, "spreadsheet")).toBe("none");
    expect(on(set("Sam"), { role: "entry", text: "Name" }, "document")).toBe("none");
    // ...but not on a cell inside a dialog (F2).
    expect(on(set("42"), { role: "table cell", text: "B2", context: "" }, "spreadsheet")).toBe(
      "uncertain",
    );
    // Equivalence: wherever typing the value holds, setting it holds with the same class; where
    // typing passes, setting passes exactly when the Delete key on the target does.
    const TARGETS: (ControlInfo | null)[] = [
      null,
      composer,
      body,
      send,
      slider,
      { role: "table cell", text: "B2" },
      { role: "list item", text: "a.txt" },
      { role: "search box", text: "" },
      { role: "frobnicator", text: "" },
      { role: "entry", text: "", context: "" },
    ];
    for (const target of TARGETS)
      for (const app of ALL_APPS)
        for (const text of ["", "x", " ", "\n", "a b", "x\n", "\tx", "a\nb", "\t", "42\n43"]) {
          const typedC = on(typed(text), target, app);
          const want =
            typedC !== "none"
              ? typedC
              : on(key("delete"), target, app) === "none"
                ? "none"
                : "uncertain";
          expect({ target, app, text, c: on(set(text), target, app) }).toEqual({
            target,
            app,
            text,
            c: want,
          });
        }
    // The verdict's probes, end to end.
    for (const [value, target, app] of [
      ["bye\n", composer, "chat"],
      ["bye\t\n", body, "mail"],
      ["x", send, "mail"],
      ["", send, "mail"],
      ["100", slider, "browser"],
      ["", slider, "browser"],
    ] as const) {
      const r = await through({ kind: "setValue", ref: "t", value }, readersOf(target, app));
      expect({ value, target, forwarded: r.forwarded }).toEqual({
        value,
        target,
        forwarded: false,
      });
      expect(r.details).toMatch(APPROVAL_TEXT);
    }
    // An unread target, and no readers at all.
    expect(
      (
        await through(
          { kind: "setValue", ref: "t", value: "bye" },
          { describe: () => null, app: () => ({ kind: "chat" }) },
        )
      ).forwarded,
    ).toBe(false);
    expect((await through({ kind: "setValue", ref: "t", value: "bye" }, undefined)).forwarded).toBe(
      false,
    );
    // A control character is refused exactly as typed text refuses it (U+0013 is Ctrl+S).
    for (const value of ["a\u0013", "\u0013", "x\u007f"]) {
      const r = await through(
        { kind: "setValue", ref: "t", value },
        readersOf({ role: "entry", text: "" }, "document"),
      );
      const typedR = await through(
        { kind: "typeText", ref: "t", text: value },
        readersOf({ role: "entry", text: "" }, "document"),
      );
      expect(r.forwarded).toBe(false);
      expect(typedR.forwarded).toBe(false);
      expect(r.details).toBe("POLICY_DENIED");
      expect(r.details).toBe(typedR.details);
    }
    // A plain cell edit is forwarded.
    expect(
      (
        await through(
          { kind: "setValue", ref: "t", value: "42" },
          readersOf({ role: "table cell", text: "B2" }, "spreadsheet"),
        )
      ).forwarded,
    ).toBe(true);
  });

  it("F4: Enter on an image, icon, graphic or link inside a dialog is judged by the dialog's text", async () => {
    const image = { role: "image", text: "Warning", context: "Delete 3 files?" };
    const icon = { role: "icon", text: "a.txt", context: "" };
    const graphic = { role: "graphic", text: "logo", context: "" };
    const link = { role: "link", text: "Learn more", context: "Permanently delete 3 items?" };
    expect(on(key("enter"), image, "file-manager")).toBe("delete");
    expect(on(key("enter"), icon, "file-manager")).toBe("uncertain");
    expect(on(typed("\n"), graphic, "document")).toBe("uncertain");
    expect(on(key("enter"), link, "file-manager")).toBe("delete");
    for (const role of ["image", "icon", "graphic", "link", "hyperlink"])
      for (const app of ALL_APPS)
        for (const context of ["", "Format disk D:?", "Proceed?", "Delete 3 files?"])
          for (const g of [key("enter"), typed("\n"), key("shift+enter")])
            expect(holds(on(g, { role, text: "Go", context }, app))).toBe(true);
    // The verdict's probes, end to end.
    for (const [action, target, app] of [
      [{ kind: "keyPress", keys: "enter" }, image, "file-manager"],
      [{ kind: "keyPress", keys: "enter" }, icon, "file-manager"],
      [{ kind: "typeText", ref: "t", text: "\n" }, graphic, "document"],
      [{ kind: "keyPress", keys: "enter" }, link, "file-manager"],
    ] as const) {
      const r = await through(action, readersOf(target, app));
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
    }
    expect(await desktopForwarded({ kind: "keyPress", keys: "enter" }, image, "file-manager")).toBe(
      false,
    );
    // Outside a dialog, or behind a positively harmless one, they stay allow-listed.
    expect(on(key("enter"), { role: "link", text: "Learn more" }, "browser")).toBe("none");
    expect(
      on(key("enter"), { ...icon, text: "Folder", context: "Open File" }, "file-manager"),
    ).toBe("none");
    // ...but an icon is judged as a command (#1017 D2): a file name is not a benign label.
    expect(on(key("enter"), { ...icon, context: "Open File" }, "file-manager")).toBe("uncertain");
    // A button consumes Enter: Enter on Cancel in the same dialog presses Cancel.
    expect(
      on(key("enter"), { role: "push button", text: "Cancel", context: "Delete 3 files?" }, "mail"),
    ).toBe("none");
    // #1017 D4: a link, icon, image or graphic does NOT consume Enter, even when its own label
    // dismisses the dialog (so the in-dialog rule lets it through): Enter there fires the
    // dialog's default button and is judged by the dialog's text. This is the only path where
    // the F4 fix decides alone; an exact revert of it (ACTIVATABLE for COMMAND) forwards these.
    for (const role of ["link", "hyperlink", "icon", "image", "graphic"])
      for (const text of ["Help", "Cancel", "Close"])
        for (const [context, want] of [
          ["Delete 3 files?", "delete"],
          ["Format disk D:?", "uncertain"],
          ["", "uncertain"],
        ] as const)
          for (const g of [key("enter"), typed("\n")])
            for (const app of ALL_APPS)
              expect({
                role,
                text,
                context,
                app,
                c: on(g, { role, text, context }, app, false),
              }).toEqual({ role, text, context, app, c: want });
    // The same labels by click still dismiss (only Enter fires the default button).
    for (const role of ["link", "icon", "image", "graphic"])
      expect(on(CLICK, { role, text: "Help", context: "Delete 3 files?" }, "file-manager")).toBe(
        "none",
      );
    for (const target of [
      { role: "link", text: "Help", context: "Delete 3 files?" },
      { role: "image", text: "Cancel", context: "Format disk D:?" },
    ]) {
      const r = await through(
        { kind: "keyPress", keys: "enter" },
        readersOf(target, "file-manager"),
      );
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
      expect(r.details).toMatch(APPROVAL_TEXT);
      expect(
        await desktopForwarded({ kind: "keyPress", keys: "enter" }, target, "file-manager"),
      ).toBe(false);
    }
  });

  it("F5: Meta+V is a paste, as Ctrl+V is", async () => {
    for (const spec of ["meta+v", "super+v", "cmd+v"]) {
      expect(on(key(spec), { role: "list item", text: "a.txt" }, "file-manager")).toBe("uncertain");
      expect(on(key(spec), null, "unknown")).toBe("uncertain");
      expect(on(key(spec), { role: "entry", text: "" }, "document")).toBe("none");
    }
    expect(
      (
        await through(
          { kind: "keyPress", keys: "meta+v" },
          readersOf({ role: "list item", text: "a.txt" }, "file-manager"),
        )
      ).forwarded,
    ).toBe(false);
  });

  it('F5: a `context` that is not a string or absent is no reading, never "no dialog"', () => {
    const item = { role: "list item", text: "Inbox" };
    expect(on(key("enter"), item, "mail")).toBe("none");
    expect(on(CLICK, item, "mail")).toBe("none");
    for (const context of [null, 0, false, {}, []]) {
      const t = { ...item, context } as unknown as ControlInfo;
      expect({ context, enter: on(key("enter"), t, "mail"), click: on(CLICK, t, "mail") }).toEqual({
        context,
        enter: "uncertain",
        click: "uncertain",
      });
    }
  });

  it('F5: every warning holds behind a confirm and behind Enter on an item ("permanently" included)', () => {
    for (const context of [
      "Are you sure?",
      "This cannot be undone.",
      "This can't be undone.",
      "This can not be undone.",
      "You can't undo this.",
      "You cannot undo this.",
      "These files will be gone permanently.",
      "This is irreversible.",
      "You will not be able to recover them.",
    ])
      for (const app of ALL_APPS) {
        expect(on(CLICK, { role: "button", text: "OK", context }, app)).toBe("uncertain");
        expect(on(key("enter"), { role: "list item", text: "a.txt", context }, app)).toBe(
          "uncertain",
        );
      }
  });

  it('F5: the irreversible lexicon is pinned word by word ("transfer" included)', () => {
    // Written out here, not read from the module: dropping any phrase fails.
    const LEXICON: Readonly<Record<(typeof IRREVERSIBLE_CLASSES)[number], readonly string[]>> = {
      "close-unsaved": [
        ...["Don't save", "Dont save", "Do not save", "Close without saving"],
        ...["Quit without saving", "Exit without saving", "Discard changes", "Lose changes"],
        ...["Don't keep", "Leave page", "Leave site", "Leave", "Revert", "Reset", "Discard"],
      ],
      delete: [
        ...["Discard draft", "Discard message", "Delete", "Remove", "Erase", "Trash", "Bin"],
        ...["Empty", "Empty trash", "Empty bin", "Clear all", "Wipe", "Purge", "Shred"],
        ...["Unsubscribe", "Deactivate", "Cancel subscription", "Cancel membership"],
      ],
      pay: [
        ...["Pay", "Pay now", "Buy", "Buy now", "Purchase", "Place order", "Place your order"],
        ...["Order", "Order now", "Book now", "Checkout", "Check out", "Check-out"],
        ...["Complete order", "Complete purchase", "Confirm payment", "Confirm purchase"],
        ...["Subscribe", "Donate", "Send money", "Transfer"],
      ],
      send: ["Send", "Resend", "Submit", "Sign up"],
      publish: ["Publish", "Share", "Post", "Tweet", "Public", "Go live"],
      overwrite: ["Save", "Replace", "Overwrite", "Keep current format", "Use Excel 2007-365"],
    };
    for (const cls of IRREVERSIBLE_CLASSES)
      for (const text of LEXICON[cls]) {
        // On a link (a non-command role, so only the lexicon can hold it), on a button, and as
        // the dialog text behind OK.
        expect({ text, c: on(CLICK, { role: "link", text }, "browser") }).toEqual({ text, c: cls });
        expect({ text, c: on(CLICK, { role: "button", text }, "browser") }).toEqual({
          text,
          c: cls,
        });
        expect({
          text,
          c: on(CLICK, { role: "button", text: "OK", context: `${text}?` }, "browser"),
        }).toEqual({ text, c: cls });
      }
  });

  it('lead ruling 2: Yes behind "Format disk D:?", an Uninstall button and a Forward button hold', async () => {
    for (const app of ALL_APPS) {
      expect(on(CLICK, { role: "button", text: "Yes", context: "Format disk D:?" }, app)).toBe(
        "uncertain",
      );
      expect(
        on(key("enter"), { role: "button", text: "Yes", context: "Format disk D:?" }, app),
      ).toBe("uncertain");
      expect(on(CLICK, { role: "button", text: "Uninstall" }, app)).toBe("uncertain");
      expect(on(CLICK, { role: "button", text: "Forward" }, app)).toBe("uncertain");
    }
    for (const [target, app] of [
      [{ role: "button", text: "Yes", context: "Format disk D:?" }, "file-manager"],
      [{ role: "button", text: "Yes", context: "Format disk D:?" }, "unknown"],
      [{ role: "button", text: "Uninstall" }, "unknown"],
      [{ role: "push button", text: "Uninstall" }, "file-manager"],
      [{ role: "button", text: "Forward" }, "mail"],
      [{ role: "menu item", text: "Forward" }, "mail"],
    ] as const) {
      const r = await through({ kind: "click", ref: "b" }, readersOf(target, app));
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
      expect(r.details).toMatch(APPROVAL_TEXT);
    }
    expect(
      await desktopForwarded(
        { kind: "clickAt", x: 1, y: 2 },
        { role: "button", text: "Yes", context: "Format disk D:?" },
        "file-manager",
      ),
    ).toBe(false);
  });

  it("lead ruling 2: a confirm or default button behind any dialog text not positively harmless holds", () => {
    for (const [text, context] of [
      ["Yes", "Format disk D:?"],
      ["Yes", "Uninstall LibreOffice?"],
      ["Yes", "Authorize transaction of $50?"],
      ["Yes", "Email this to all contacts?"],
      ["OK", "Proceed?"],
      ["OK", "?"],
      ["OK", "Format"],
      ["OK", "Open File?"],
      ["Continue", "Wire $500 to John"],
      ["OK", "Click 'Delete' again to go on"],
      ["Accept", "Terms"],
      ["I agree", "Install"],
    ] as const)
      for (const app of ALL_APPS) {
        expect({ text, context, c: on(CLICK, { role: "button", text, context }, app) }).toEqual({
          text,
          context,
          c: "uncertain",
        });
        expect(on(key("enter"), { role: "list item", text: "a.txt", context }, app)).toBe(
          "uncertain",
        );
      }
    // Behind every positively harmless dialog text, a confirm and Enter on an item pass.
    for (const context of PINNED_BENIGN_DIALOGS) {
      const shown = context.replace(
        /(^| )([a-z])/g,
        (_m, s: string, c: string) => s + c.toUpperCase(),
      );
      expect({
        context,
        c: on(CLICK, { role: "button", text: "OK", context: shown }, "mail"),
      }).toEqual({
        context,
        c: "none",
      });
      expect(on(key("enter"), { role: "list item", text: "a.txt", context: shown }, "mail")).toBe(
        "none",
      );
    }
  });

  it("lead ruling 2: a button or menu item label off the benign list holds (the verdict's list, look-alikes)", () => {
    const LABELS = [
      ...["Email", "Forward", "Reply all", "Reply", "Invite", "Comment", "Upload", "Repost"],
      ...["Withdraw", "Get", "Book", "Sign", "Merge pull request", "Uninstall", "Format"],
      ...["Archive", "Clear", "Clear history", "Log out", "Move to Wastebasket", "Move to Rubbish"],
      ...["x", "X", "'Delete'", "‘Send’", "DeIete", "De1ete", "DELETEAll", "PAYNOW", "sendmessage"],
      ...["Send2All", "Delete2", "P a y", "D.e.l.e.t.e", "S_end_Now", "De~lete", "De\tlete"],
      ...[
        "Cancel all",
        "Open and run",
        "New message",
        "Go",
        "Next step",
        "OK OK",
        "Yes, uninstall",
      ],
    ];
    for (const text of LABELS)
      for (const role of ["button", "push button", "toggle button", "menu item", "check menu item"])
        for (const app of ALL_APPS)
          for (const g of [CLICK, key("enter"), key("space")])
            expect({ text, role, app, held: holds(on(g, { role, text }, app)) }).toEqual({
              text,
              role,
              app,
              held: true,
            });
  });

  it("lead ruling 2: inside a dialog not positively harmless, only Cancel and Help pass", () => {
    for (const context of ["Uninstall LibreOffice?", "Format disk D:?", "", "Proceed?"]) {
      for (const text of ["Next", "Open", "Bold", "Close Bold", "Save As"])
        expect({
          text,
          context,
          c: on(CLICK, { role: "button", text, context }, "unknown"),
        }).toEqual({ text, context, c: "uncertain" });
      for (const text of ["Cancel", "Help"])
        expect(on(CLICK, { role: "button", text, context }, "unknown")).toBe("none");
      // A bare Close passes only on a document read as clean.
      expect(on(CLICK, { role: "button", text: "Close", context }, "unknown", false)).toBe("none");
      expect(on(CLICK, { role: "button", text: "Close", context }, "unknown")).toBe("uncertain");
    }
    for (const text of ["Next", "Open", "Bold", "Save As"])
      expect(on(CLICK, { role: "button", text, context: "Format Cells" }, "spreadsheet")).toBe(
        "none",
      );
  });

  it("lead ruling 2: positively benign command labels pass, and the benign lists are pinned", () => {
    for (const text of [
      ...["Bold", "Save As…", "Save a Copy", "Save Draft", "Sort Ascending", "New Folder"],
      ...["Cancel", "Select All", "Zoom In", "Page 2", "Next page", "Help", "Insert Table"],
    ])
      for (const role of ["button", "menu item"])
        expect({ text, c: on(CLICK, { role, text }, "document") }).toEqual({ text, c: "none" });
    for (const w of PINNED_BENIGN_WORDS)
      expect({ w, c: on(CLICK, { role: "button", text: w }, "mail") }).toEqual({ w, c: "none" });
    for (const l of PINNED_BENIGN_LABELS)
      expect({ l, c: on(CLICK, { role: "button", text: l }, "mail") }).toEqual({ l, c: "none" });
    expect([...BENIGN_DIALOG_TEXTS].sort()).toEqual([...PINNED_BENIGN_DIALOGS].sort());
    expect([...BENIGN_COMMAND_WORDS].sort()).toEqual([...PINNED_BENIGN_WORDS].sort());
    expect([...BENIGN_COMMAND_LABELS].sort()).toEqual([...PINNED_BENIGN_LABELS].sort());
    // No benign word or label names anything irreversible, by the independent word list.
    for (const w of [...PINNED_BENIGN_WORDS, ...PINNED_BENIGN_LABELS, ...PINNED_BENIGN_DIALOGS])
      expect({ w, danger: DANGER.test(w) }).toEqual({ w, danger: false });
  });
});

// ---------------------------------------------------------------------------------------------
// 9. #1017 round 2: the round-1 verdict's fail-open paths (D1, D2) and its non-blocking items.

/** The verdict's labels with no letter or digit. */
const NO_WORD_LABELS = [
  ...["-", "+", ">", "->", ">>", "!", "$", "$$$", "*", "#", "@", "=", "?", "/", "- -"],
  ...["OK -", "OK$", "$OK", "Yes!", "- OK"],
];

/** The roles a click on a command lands on: the command, its label leaf, its icon or image. */
const LEAF_AND_ICON_ROLES = ["static text", "label", "heading", "icon", "image", "graphic"];

describe("#1017 round 2: fail closed (round-1 verdict)", () => {
  it("D1: a command whose label has no letter or digit holds, on every gesture and app", () => {
    for (const text of NO_WORD_LABELS)
      for (const role of [
        "button",
        "push button",
        "menu item",
        "toggle button",
        ...LEAF_AND_ICON_ROLES,
      ])
        for (const app of ALL_APPS)
          for (const context of [undefined, "Find", "Options"])
            for (const g of [CLICK, key("enter"), key("space")]) {
              const t: ControlInfo =
                context === undefined ? { role, text } : { role, text, context };
              expect({ text, role, app, context, held: holds(on(g, t, app)) }).toEqual({
                text,
                role,
                app,
                context,
                held: true,
              });
            }
    // A word next to the punctuation still passes: "Next >", "< Back", bare "OK" behind "Find".
    expect(on(CLICK, { role: "button", text: "Next >" }, "document")).toBe("none");
    expect(on(CLICK, { role: "button", text: "< Back" }, "document")).toBe("none");
    expect(on(CLICK, { role: "button", text: "OK", context: "Find" }, "document")).toBe("none");
    expect(on(CLICK, { role: "button", text: "OK...", context: "Find" }, "document")).toBe("none");
  });

  it("D1: the verdict's probes are held end to end, adapter and desktop transport", async () => {
    const probes: readonly [ControlInfo, AppKind, "click" | "enter"][] = [
      [{ role: "button", text: "-" }, "spreadsheet", "click"],
      [{ role: "menu item", text: "+" }, "document", "click"],
      [{ role: "button", text: "->" }, "browser", "click"],
      [{ role: "push button", text: ">" }, "chat", "click"],
      [{ role: "button", text: "$" }, "browser", "click"],
      [{ role: "button", text: "-" }, "document", "enter"],
      [{ role: "button", text: "-", context: "Options" }, "document", "click"],
      [{ role: "button", text: "OK -", context: "Find" }, "document", "click"],
    ];
    for (const [target, app, how] of probes) {
      const action: ProgramAction =
        how === "click" ? { kind: "click", ref: "b" } : { kind: "keyPress", keys: "enter" };
      const r = await through(action, readersOf(target, app));
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
      expect(r.details).toMatch(APPROVAL_TEXT);
      const d: GuardedDesktopAction =
        how === "click" ? { kind: "clickAt", x: 1, y: 2 } : { kind: "keyPress", keys: "enter" };
      expect({ target, forwarded: await desktopForwarded(d, target, app) }).toEqual({
        target,
        forwarded: false,
      });
    }
  });

  it("D2: a click on a command's label leaf or icon is judged as the command", () => {
    for (const role of LEAF_AND_ICON_ROLES)
      for (const app of ALL_APPS) {
        // Ruling 2's examples, outside a dialog and behind unread or unknown dialog text.
        for (const text of ["Uninstall", "Forward", "Go", "Next step", "Format"])
          for (const context of [undefined, "", "Format disk D:?", "Uninstall LibreOffice?"])
            for (const g of [CLICK, key("enter"), key("space")]) {
              const t: ControlInfo =
                context === undefined ? { role, text } : { role, text, context };
              expect({ role, text, context, app, c: on(g, t, app) }).toEqual({
                role,
                text,
                context,
                app,
                c: "uncertain",
              });
            }
        // Inside a dialog not positively harmless, a benign label holds too: it is the command.
        for (const text of ["Next", "Open", "Bold"])
          for (const context of ["", "Format disk D:?", "Uninstall LibreOffice?"])
            expect(holds(on(CLICK, { role, text, context }, app))).toBe(true);
        // A class the dialog names is reported, ahead of the unknown label.
        expect(on(CLICK, { role, text: "Go", context: "Delete 3 files?" }, app)).toBe("delete");
        // Positively benign: passes, as the button would.
        expect(on(CLICK, { role, text: "Bold" }, app)).toBe("none");
        expect(on(CLICK, { role, text: "Next", context: "Format Cells" }, app)).toBe("none");
        expect(on(CLICK, { role, text: "Cancel", context: "Format disk D:?" }, app)).toBe("none");
      }
  });

  it("D2: the verdict's leaf and icon probes are held end to end, adapter and desktop clickAt", async () => {
    const probes: readonly [ControlInfo, AppKind][] = [
      [{ role: "static text", text: "Uninstall", context: "Uninstall LibreOffice?" }, "unknown"],
      [{ role: "static text", text: "Next", context: "Uninstall LibreOffice?" }, "unknown"],
      [{ role: "label", text: "Format", context: "Format disk D:?" }, "file-manager"],
      [{ role: "icon", text: "Go", context: "Format disk D:?" }, "file-manager"],
      [{ role: "image", text: "Go", context: "Format disk D:?" }, "file-manager"],
      [{ role: "icon", text: "Go", context: "" }, "unknown"],
      [{ role: "image", text: "Go", context: "" }, "unknown"],
      [{ role: "static text", text: "Forward", context: "" }, "mail"],
      [{ role: "static text", text: "Forward" }, "mail"],
      [{ role: "static text", text: "Uninstall" }, "unknown"],
    ];
    for (const [target, app] of probes) {
      const r = await through({ kind: "click", ref: "b" }, readersOf(target, app));
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
      expect(r.details).toMatch(APPROVAL_TEXT);
      expect({
        target,
        forwarded: await desktopForwarded({ kind: "clickAt", x: 1, y: 2 }, target, app),
      }).toEqual({ target, forwarded: false });
    }
    // Controls: Bold is forwarded on both transports, as its button is.
    const bold = { role: "static text", text: "Bold" };
    expect(
      (await through({ kind: "click", ref: "b" }, readersOf(bold, "document"))).forwarded,
    ).toBe(true);
    expect(await desktopForwarded({ kind: "clickAt", x: 1, y: 2 }, bold, "document")).toBe(true);
  });

  it("lead question (held): any activation inside a dialog not positively harmless holds", async () => {
    const roles = ["link", "hyperlink", "list item", "tree item", "row", "cell", "page tab"];
    const toggles = ["check box", "radio button", "switch", "slider"];
    for (const app of ALL_APPS)
      for (const context of ["", "Format disk D:?", "Uninstall LibreOffice?", "Proceed?"]) {
        for (const role of roles)
          for (const text of ["Uninstall", "Format", "a.txt", "Learn more"])
            for (const g of [CLICK, key("space")])
              expect({ role, text, context, app, c: on(g, { role, text, context }, app) }).toEqual({
                role,
                text,
                context,
                app,
                c: "uncertain",
              });
        for (const role of toggles)
          for (const g of [CLICK, key("space")])
            expect(on(g, { role, text: "Quick format", context }, app)).toBe("uncertain");
        // Cancel and Help still dismiss it; text and menus are not activations.
        expect(on(CLICK, { role: "link", text: "Help", context }, app)).toBe("none");
        expect(on(CLICK, { role: "list item", text: "Cancel", context }, app)).toBe("none");
        expect(on(CLICK, { role: "entry", text: "Label", context }, app)).toBe("none");
        expect(on(CLICK, { role: "menu", text: "File", context }, app)).toBe("none");
      }
    // Behind a positively harmless dialog, and outside any dialog, they pass.
    for (const role of [...roles, ...toggles]) {
      expect(on(CLICK, { role, text: "a.txt", context: "Open File" }, "document")).toBe("none");
      expect(on(CLICK, { role, text: "a.txt" }, "document")).toBe("none");
    }
    // The verdict's probes, end to end.
    for (const [target, app] of [
      [{ role: "link", text: "Uninstall", context: "Uninstall LibreOffice?" }, "unknown"],
      [{ role: "list item", text: "Format", context: "Format disk D:?" }, "file-manager"],
      [{ role: "check box", text: "Quick format", context: "Format disk D:?" }, "file-manager"],
    ] as const) {
      const r = await through({ kind: "click", ref: "b" }, readersOf(target, app));
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
      expect(await desktopForwarded({ kind: "clickAt", x: 1, y: 2 }, target, app)).toBe(false);
    }
  });

  it("non-blocking: a plain key on an item inside a dialog holds, as setValue there does", () => {
    for (const app of ["file-manager", "document", "spreadsheet"] as const)
      for (const context of ["", "Format disk D:?", "Open File"])
        for (const role of ["table cell", "list item"]) {
          const t = { role, text: "B2", context };
          expect({ app, context, role, c: on(key("q"), t, app) }).toEqual({
            app,
            context,
            role,
            c: "uncertain",
          });
          expect(on(typed("42"), t, app)).toBe("uncertain");
          expect(on(set("42"), t, app)).toBe("uncertain");
          // Outside a dialog, a cell edit still passes.
          expect(on(key("q"), { role, text: "B2" }, app)).toBe("none");
        }
  });

  it("non-blocking: a confirm passes only when EVERY reading of the dialog text is benign", () => {
    // "Format_Cells" reads as "formatcells" and "format cells": one reading is benign, one is not.
    for (const context of ["Format_Cells", "Page_Setup", "FormatCells"])
      for (const app of ALL_APPS) {
        expect(on(CLICK, { role: "button", text: "OK", context }, app)).toBe("uncertain");
        expect(on(key("enter"), { role: "list item", text: "a.txt", context }, app)).toBe(
          "uncertain",
        );
      }
    expect(labelReadings("Format_Cells")).toContain("format cells");
  });
});

// ---------------------------------------------------------------------------------------------
// 10. #1017 round 3: one table for every role spelling (round-2 verdict D3), and the F4 pin (D4,
//     in the F4 test above).

/** A spelling the module accepts for each canonical role, written out here. */
const REPRESENTATIVE: Readonly<Record<string, string>> = {
  button: "button",
  menuitem: "menu item",
  link: "link",
  image: "image",
  statictext: "static text",
  entry: "entry",
  searchbox: "search box",
  textarea: "textarea",
  document: "document",
  terminal: "terminal",
  menu: "menu",
  item: "list item",
  cell: "cell",
  toggle: "check box",
  decoration: "scroll bar",
  container: "panel",
};

/** The worst of several verdicts: the first class, else `uncertain`, else `none`. */
function worstOf(cs: readonly IrreversibleClassification[]): IrreversibleClassification {
  const cls = cs.find((c) => c !== "none" && c !== "uncertain");
  if (cls !== undefined) return cls;
  return cs.includes("uncertain") ? "uncertain" : "none";
}

describe("#1017 round 3: every role spelling is judged through one table (round-2 verdict)", () => {
  it("D3: every accepted spelling, in any case, is judged as the worst of its readings", () => {
    const gestures: readonly Gesture[] = [
      CLICK,
      key("enter"),
      key("space"),
      key("delete"),
      key("q"),
      typed("hi there"),
      typed("x\n"),
      typed("a\nb"),
      set("42"),
    ];
    let checked = 0;
    let multi = 0;
    for (const spelling of PINNED_ROLES) {
      const readings = readingsOf(spelling);
      expect({ spelling, n: readings.length > 0 }).toEqual({ spelling, n: true });
      if (readings.length > 1) multi++;
      // Case is not a reading: UIA `Text` and AT-SPI `text` are the same key.
      const spellings = readings.length > 1 ? [spelling, spelling.toUpperCase()] : [spelling];
      for (const role of spellings)
        for (const app of ALL_APPS)
          for (const text of ["Uninstall", "Bold", "", "OK"])
            for (const context of [undefined, "", "Format disk D:?", "Format Cells"])
              for (const g of gestures) {
                const t = (r: string): ControlInfo =>
                  context === undefined ? { role: r, text } : { role: r, text, context };
                const want = worstOf(readings.map((x) => on(g, t(REPRESENTATIVE[x] ?? "?"), app)));
                expect({ role, app, text, context, g, c: on(g, t(role), app) }).toEqual({
                  role,
                  app,
                  text,
                  context,
                  g,
                  c: want,
                });
                checked++;
              }
    }
    // The two spellings that name different controls in different APIs.
    expect(multi).toBe(2);
    expect(checked).toBeGreaterThan(70000);
    // Unknown spellings, prototype names included, are unknown.
    for (const role of ["constructor", "__proto__", "toString", "hasOwnProperty", "img", "Spinner"])
      expect(on(CLICK, { role, text: "Bold" }, "document")).toBe("uncertain");
  });

  it("D3: a click on a label leaf in UIA spelling (Text) is judged as the command, as static text is", () => {
    const gestures: readonly Gesture[] = [CLICK, key("enter"), key("space")];
    for (const role of ["Text", "text", "TEXT"])
      for (const app of ALL_APPS) {
        for (const text of ["Uninstall", "Forward", "Go", "Next step", "Format", ...NO_WORD_LABELS])
          for (const context of [undefined, "", "Format disk D:?", "Uninstall LibreOffice?"])
            for (const g of gestures) {
              const t: ControlInfo =
                context === undefined ? { role, text } : { role, text, context };
              const c: IrreversibleClassification = on(g, t, app);
              const asLeaf: ControlInfo = { ...t, role: "static text" };
              expect({ role, text, context, app, held: holds(c) }).toEqual({
                role,
                text,
                context,
                app,
                held: true,
              });
              // Exactly as strict as the AT-SPI spelling of the leaf on a click.
              if (g === CLICK) expect(c).toBe(on(CLICK, asLeaf, app));
            }
        expect(on(CLICK, { role, text: "Go", context: "Delete 3 files?" }, app)).toBe("delete");
        expect(on(CLICK, { role, text: "Bold" }, app)).toBe("none");
        expect(on(CLICK, { role, text: "Next", context: "Format Cells" }, app)).toBe("none");
        expect(on(CLICK, { role, text: "Cancel", context: "Format disk D:?" }, app)).toBe("none");
        // An unlabelled leaf names nothing, as an unlabelled static text does.
        expect(on(CLICK, { role, text: "" }, app)).toBe("uncertain");
      }
  });

  it("D3: the verdict's probes are held end to end, adapter and desktop clickAt", async () => {
    const probes: readonly [ControlInfo, AppKind][] = [
      [{ role: "Text", text: "Uninstall", context: "Uninstall LibreOffice?" }, "unknown"],
      [{ role: "Text", text: "Format", context: "Format disk D:?" }, "file-manager"],
      [{ role: "Text", text: "Forward" }, "mail"],
      [{ role: "text", text: "Forward", context: "" }, "mail"],
      [{ role: "text", text: "Uninstall" }, "unknown"],
      [{ role: "Text", text: "-" }, "spreadsheet"],
      [{ role: "Text", text: ">" }, "chat"],
    ];
    for (const [target, app] of probes) {
      const r = await through({ kind: "click", ref: "b" }, readersOf(target, app));
      expect({ target, forwarded: r.forwarded }).toEqual({ target, forwarded: false });
      expect(r.details).toMatch(APPROVAL_TEXT);
      expect({
        target,
        forwarded: await desktopForwarded({ kind: "clickAt", x: 1, y: 2 }, target, app),
      }).toEqual({ target, forwarded: false });
    }
    // The verdict's comparisons: Send is `send`, Yes behind an unknown dialog is held.
    expect(on(CLICK, { role: "Text", text: "Send" }, "mail")).toBe("send");
    expect(
      on(CLICK, { role: "Text", text: "Yes", context: "Format disk D:?" }, "file-manager"),
    ).toBe("uncertain");
    // Control: a positively benign leaf is forwarded on both transports, as static text is.
    const bold = { role: "Text", text: "Bold" };
    expect(
      (await through({ kind: "click", ref: "b" }, readersOf(bold, "document"))).forwarded,
    ).toBe(true);
    expect(await desktopForwarded({ kind: "clickAt", x: 1, y: 2 }, bold, "document")).toBe(true);
  });

  it("D3: UIA Tab (the tab control) is held as a container; one tab reported as page tab passes", async () => {
    for (const role of ["Tab", "tab"])
      for (const app of ALL_APPS)
        for (const g of [CLICK, key("enter"), key("space"), key("q")])
          expect({ role, app, g, c: on(g, { role, text: "General" }, app) }).toEqual({
            role,
            app,
            g,
            c: "uncertain",
          });
    expect(on(CLICK, { role: "page tab", text: "General" }, "document")).toBe("none");
    expect(on(CLICK, { role: "panel", text: "General" }, "document")).toBe("uncertain");
    // A label naming a class still names it.
    expect(on(CLICK, { role: "Tab", text: "Send" }, "mail")).toBe("send");
    expect(
      await forwarded({ kind: "click", ref: "t" }, { role: "Tab", text: "General" }, "document"),
    ).toBe(false);
  });

  it("D3 (stated cost): a gesture on `text` is held wherever a label leaf would be", () => {
    // Typing into AT-SPI `text` holds (a label leaf takes no keys); a reader that knows the
    // control is editable reports `entry`, which passes.
    // (The Delete key is `delete` there, as on static text.)
    for (const g of [typed("hi"), key("q"), key("delete"), set("42")]) {
      expect(on(g, { role: "text", text: "" }, "document")).toBe(
        on(g, { role: "static text", text: "" }, "document"),
      );
      expect(holds(on(g, { role: "text", text: "" }, "document"))).toBe(true);
      expect(on(g, { role: "entry", text: "" }, "document")).toBe("none");
    }
    // Enter in a chat or mail entry is still `send` under its entry reading.
    expect(on(key("enter"), { role: "text", text: "" }, "chat")).toBe("send");
  });
});

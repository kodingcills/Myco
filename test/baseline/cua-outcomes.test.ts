/**
 * TIF-167: the four outcomes of a Cua action must stay distinct.
 *
 * The defect these lock down: `C1.execute` returned
 * `refused: result.isError === true || effect === "refused"`, which collapsed a
 * delivery-layer refusal, a delivered action, a stalled confirmation, and a
 * failed save into one boolean. arm-003c's `cua-action-refused` was read as the
 * model failing to save for a day, when it was the routing layer declining to
 * send the key at all - the probe on 2026-11-23 settled that background
 * `key_combo` on a SALFRAME window is refused identically for Ctrl+S and
 * Ctrl+F12.
 *
 * Each test stubs one raw Cua response. The bodies are copied from the probe's
 * real captures where one exists, so the fixtures are the shapes the driver
 * actually returns rather than shapes invented to fit the parser.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connectC1, type Mcp } from "../../src/baseline/c1.ts";
import { isBaselineRow } from "../../src/baseline/index.ts";

const WINDOW = { pid: 3152, window_id: 328170 };

/** A Cua whose every response is scripted, recording each call. */
function stubCua(responses: unknown[]): {
  mcp: Mcp;
  calls: { name: string; arguments: Record<string, unknown> }[];
} {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let index = 0;
  const mcp: Mcp = {
    async request(method, params) {
      if (method === "initialize") return { protocolVersion: "2025-11-25" };
      if (method === "notifications/initialized") return {};
      const { name, arguments: args } = params as {
        name: string;
        arguments: Record<string, unknown>;
      };
      calls.push({ name, arguments: args });
      return responses[Math.min(index++, responses.length - 1)];
    },
    async notify() {},
  };
  return { mcp, calls };
}

const KEY_ACTION = {
  tool: "press_key",
  arguments: { x: 0, y: 0, key: "Ctrl+s" },
} as const;

/** The real refusal, as captured from the guest on 2026-11-23. */
const BACKGROUND_UNAVAILABLE = {
  isError: true,
  structuredContent: {
    code: "background_unavailable",
    effect: "refused",
    event_kind: "key_combo",
    target_class: "SALFRAME",
    escalation: { recommended: "foreground" },
  },
};

/** The real stall, as captured after a foreground retry. */
const DELIVERY_STALLED = {
  isError: true,
  structuredContent: { code: "tool_invocation_failed", foreground_restored: false },
};

const DELIVERED = { isError: false, structuredContent: { effect: "applied", verified: true } };

async function executeOnce(responses: unknown[]) {
  const { mcp, calls } = stubCua(responses);
  const c1 = await connectC1(mcp, WINDOW);
  const result = await c1.execute(KEY_ACTION);
  return { result, calls };
}

describe("Cua action outcomes", () => {
  it("escalates background_unavailable to foreground exactly once", async () => {
    const { result, calls } = await executeOnce([BACKGROUND_UNAVAILABLE, DELIVERED]);
    expect(result.outcome).toBe("delivered");
    expect(result.deliveryMode).toBe("foreground");
    expect(result.escalated).toBe(true);
    // Exactly two calls: one background, one foreground. Not three.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.arguments.delivery_mode).toBeUndefined();
    expect(calls[1]!.arguments.delivery_mode).toBe("foreground");
  });

  it("records background delivery when no escalation was needed", async () => {
    const { result, calls } = await executeOnce([DELIVERED]);
    expect(result.outcome).toBe("delivered");
    expect(result.deliveryMode).toBe("background");
    expect(result.escalated).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("reports a stall as delivered-stalled and does not retry", async () => {
    // A stall means the input landed and its effect is unconfirmed. Retrying
    // would duplicate it - Cua's own message says inspect the target first.
    const { result, calls } = await executeOnce([BACKGROUND_UNAVAILABLE, DELIVERY_STALLED]);
    expect(result.outcome).toBe("delivered-stalled");
    expect(result.deliveryMode).toBe("foreground");
    expect(calls).toHaveLength(2);
  });

  it("treats a transport fault as a stall, not as a routing refusal", async () => {
    // The verifier's finding: `isError` used to mean "the app never saw it", so a
    // tool that RAN and then errored was filed as a routing refusal - hiding a
    // delivery failure behind "not a model outcome". Every shape below ran and
    // failed; none of them says the delivery layer declined.
    for (const shape of [
      { isError: true, structuredContent: { code: "tool_invocation_failed" } },
      {
        isError: true,
        structuredContent: { code: "tool_invocation_failed", foreground_restored: null },
      },
      // The text-only form the probe itself received: an error with a prose
      // message and no structuredContent at all. Earlier this was classified
      // routing-refused and excused as a "documented limit"; it is not a limit,
      // because Cua signifies routing refusal in structured form (`effect` or a
      // background_* code) and this carries neither.
      { isError: true, content: [{ type: "text", text: "input_delivery_stalled: ..." }] },
    ]) {
      const { result, calls } = await executeOnce([shape]);
      expect(result.outcome, JSON.stringify(shape)).toBe("delivered-stalled");
      expect(calls).toHaveLength(1);
    }
  });

  it("still reads a stated refusal as routing, in structured or boolean form", async () => {
    // The other side of the same line: when Cua DOES signify a refusal, it must
    // stay routing-refused, or the escalation path is lost.
    // A refusal is signified by `effect: "refused"`, with or without isError.
    for (const shape of [
      { isError: true, structuredContent: { effect: "refused" } },
      { structuredContent: { effect: "refused" } },
    ]) {
      const { result } = await executeOnce([shape]);
      expect(result.outcome, JSON.stringify(shape)).toBe("routing-refused");
    }
    // isError ALONE is not a stated refusal: it carries no `effect`, so it is a
    // tool fault. This is the distinction the whole branch exists for, and it is
    // worth pinning from both sides.
    const { result } = await executeOnce([{ isError: true, structuredContent: {} }]);
    expect(result.outcome).toBe("delivered-stalled");
  });

  it("escalates every background refusal code Cua names, not just the observed one", async () => {
    // Cua's taxonomy has three background_* codes (docs/research/adapters.md:655).
    // Escalating only the one seen in the probe would under-escalate on a
    // different desktop condition - a retryable refusal counted as final.
    for (const code of [
      "background_unavailable",
      "background_occluded",
      "background_uipi_blocked",
    ]) {
      const { result, calls } = await executeOnce([
        { isError: true, structuredContent: { code, effect: "refused" } },
        DELIVERED,
      ]);
      expect(result.escalated, `${code} should escalate`).toBe(true);
      expect(calls).toHaveLength(2);
    }
  });

  it("the C1 API arm sends a Meta chord to Cua as written (#1339: only the policed plan-run desktop maps Meta to Ctrl)", async () => {
    // Arm parity: the sweep's channel is not policed, so nothing counted a Save and there is no
    // count to match. A model's Cmd+S reaches Cua's `press_key` unchanged.
    for (const key of ["cmd+s", "meta+s", "super+s", "Cmd+S"]) {
      const { mcp, calls } = stubCua([DELIVERED]);
      const c1 = await connectC1(mcp, WINDOW);
      await c1.execute({ tool: "press_key", arguments: { x: 0, y: 0, key } });
      expect(calls, key).toEqual([
        { name: "press_key", arguments: { x: 0, y: 0, key, ...WINDOW } },
      ]);
    }
  });

  it("does not escalate a refusal that is not background_unavailable", async () => {
    // An unexpected refusal has no documented retry. Escalating would retry
    // something unfixable and hide the real fault.
    const { result, calls } = await executeOnce([
      { isError: true, structuredContent: { effect: "refused" } },
    ]);
    expect(result.outcome).toBe("routing-refused");
    expect(result.escalated).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("never counts a routing refusal as a delivered action", async () => {
    const { result } = await executeOnce([BACKGROUND_UNAVAILABLE, BACKGROUND_UNAVAILABLE]);
    expect(result.outcome).toBe("routing-refused");
    expect(result.deliveryMode).toBe("foreground");
    expect(result.escalated).toBe(true);
  });

  it("never reports save-failed from the transport layer", async () => {
    // Whether a save took effect is a document state, judged separately
    // (c1-judge.ts). Cua only answers "did I deliver this input". So no transport
    // response, however it is shaped, may produce save-failed - doing so would
    // report a delivery as a document outcome, which is the conflation TIF-167
    // exists to undo.
    const shapes = [
      { isError: false, structuredContent: {} },
      { isError: true, structuredContent: { effect: "refused" } },
      BACKGROUND_UNAVAILABLE,
      DELIVERY_STALLED,
      { isError: false, structuredContent: { effect: "applied", verified: false } },
    ];
    for (const shape of shapes) {
      const { result } = await executeOnce([shape]);
      expect(result.outcome).not.toBe("save-failed");
    }
  });

  it("keeps verified alongside the outcome rather than in place of it", async () => {
    const { result } = await executeOnce([DELIVERED]);
    expect(result.verified).toBe(true);
    expect(result.outcome).toBe("delivered");
  });
});

describe("delivery records in recorded rows", () => {
  // The rule is deliberately permissive about ABSENCE: committed trial rows must
  // stay valid without being edited. An earlier version required the field and
  // excused old rows with a marker, which meant rewriting 34 recorded rows - not
  // this change's call, and the marker precedent (TIF-104) covered adding a field
  // to rows being written then, not retrofitting a validator onto evidence.
  const legacy = JSON.parse(
    readFileSync(join(process.cwd(), "docs/research/experiments/c1-arm-002/rows/0.json"), "utf8"),
  ) as Record<string, unknown>;

  it("accepts a recorded row that predates delivery recording, unedited", () => {
    // Verbatim from a committed row. If this fails, real evidence has been
    // invalidated by a validator change rather than by anything in the artifact.
    expect(isBaselineRow(legacy)).toBe(true);
    // And it must still carry no fabricated field.
    expect((legacy.transcript as Record<string, unknown>).deliveries).toBeUndefined();
  });

  it("accepts a row whose deliveries are well formed", () => {
    const row = structuredClone(legacy);
    (row.transcript as Record<string, unknown>).deliveries = [
      { step: 1, mode: "background", escalated: false, outcome: "delivered" },
      { step: 2, mode: "foreground", escalated: true, outcome: "delivered-stalled" },
    ];
    expect(isBaselineRow(row)).toBe(true);
  });

  it("rejects malformed deliveries rather than accepting anything", () => {
    // The part worth protecting: a writer emitting a delivery record nobody can
    // interpret must fail, so arm-003d's run condition stays auditable.
    for (const bad of [
      "garbage",
      [{ step: 1 }],
      [{ step: 1, mode: "sideways", escalated: false, outcome: "delivered" }],
      [{ step: 1, mode: "background", escalated: "yes", outcome: "delivered" }],
      [{ step: 1, mode: "background", escalated: false, outcome: "invented" }],
      [{ step: 1, mode: "background", escalated: false, outcome: "delivered-dismissed" }],
    ]) {
      const row = structuredClone(legacy);
      (row.transcript as Record<string, unknown>).deliveries = bad;
      expect(isBaselineRow(row), `${JSON.stringify(bad)} should be rejected`).toBe(false);
    }
  });
});

describe("#1344: each Cua attempt's answer as closed codes, and the window list", () => {
  it("the escalation sends the background attempt's arguments plus the mode, nothing else", async () => {
    const action = { tool: "press_key", arguments: { x: 5, y: 6, key: "ctrl+s" } } as const;
    const { mcp, calls } = stubCua([BACKGROUND_UNAVAILABLE, DELIVERED]);
    const c1 = await connectC1(mcp, WINDOW);
    await c1.execute(action);
    expect(calls.map((c) => c.arguments)).toEqual([
      { x: 5, y: 6, key: "ctrl+s", ...WINDOW },
      { x: 5, y: 6, key: "ctrl+s", ...WINDOW, delivery_mode: "foreground" },
    ]);
  });

  it("records the refusal and the stall exactly as the 2026-11-23 probe captured them", async () => {
    const { result } = await executeOnce([BACKGROUND_UNAVAILABLE, DELIVERY_STALLED]);
    expect(result.attempts).toEqual([
      {
        isError: true,
        code: "background_unavailable",
        effect: "refused",
        path: null,
        eventKind: "key_combo",
        foregroundRestored: null,
        verified: false,
      },
      {
        isError: true,
        code: "tool_invocation_failed",
        effect: null,
        path: null,
        eventKind: null,
        foregroundRestored: false,
        verified: false,
      },
    ]);
  });

  it("one attempt when no escalation was needed; off-list values become `other`, never their text", async () => {
    const odd = {
      isError: false,
      structuredContent: {
        code: "code-not-on-the-list",
        effect: "effect-not-on-the-list",
        event_kind: "kind-not-on-the-list",
        path: "key_events_fg",
        verified: true,
      },
    };
    const { result } = await executeOnce([odd]);
    expect(result.attempts).toEqual([
      {
        isError: false,
        code: "other",
        effect: "other",
        path: "key_events_fg",
        eventKind: "other",
        foregroundRestored: null,
        verified: true,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("not-on-the-list");
  });

  const listed = (windows: unknown[]) => ({ structuredContent: { windows } });
  const TARGET = { app_name: "soffice.bin", title: "x.csv - LibreOffice Calc", ...WINDOW };
  const DIALOG = { app_name: "soffice.bin", title: "Save As", pid: 3152, window_id: 9 };
  const SHELL = { app_name: "explorer.exe", title: "Desktop", pid: 10, window_id: 1 };

  async function windowsOf(response: unknown) {
    const { mcp, calls } = stubCua([response]);
    const c1 = await connectC1(mcp, WINDOW);
    return { snapshot: await c1.windows(), calls };
  }

  it("counts the target, other Calc windows (a dialog) and other windows, by Cua's list_windows", async () => {
    const { snapshot, calls } = await windowsOf(listed([SHELL, TARGET, DIALOG]));
    expect(calls).toEqual([{ name: "list_windows", arguments: {} }]);
    expect(snapshot).toEqual({
      targetListed: true,
      otherCalcWindows: 1,
      otherWindows: 1,
      firstListed: "other",
      foreground: "unknown",
    });
  });

  it.each([
    ["Calc's pid alone (no app name)", { pid: WINDOW.pid, window_id: 9 }],
    [
      "the soffice app name alone (another pid)",
      { app_name: "soffice.bin", pid: 77, window_id: 8 },
    ],
    ["the calc app name alone (another pid)", { app_name: "scalc.exe", pid: 77, window_id: 8 }],
  ])("a window counts as Calc's by %s (M23, M24)", async (_n, entry) => {
    const { snapshot } = await windowsOf(listed([TARGET, entry]));
    expect(snapshot).toMatchObject({ otherCalcWindows: 1, otherWindows: 0 });
  });

  it("reads a foreground flag when the entries carry one, and the list as JSON text", async () => {
    const text = JSON.stringify({
      windows: [
        { ...DIALOG, is_foreground: true },
        { ...TARGET, is_foreground: false },
      ],
    });
    const { snapshot } = await windowsOf({ content: [{ type: "text", text }] });
    expect(snapshot).toEqual({
      targetListed: true,
      otherCalcWindows: 1,
      otherWindows: 0,
      firstListed: "calc",
      foreground: "calc",
    });
  });

  it.each([
    ["an error", { isError: true, structuredContent: { windows: [TARGET] } }],
    ["no list", { structuredContent: {} }],
    ["unparseable text", { content: [{ type: "text", text: "{not json" }] }],
  ])("%s answers null, never a throw", async (_n, response) => {
    expect((await windowsOf(response)).snapshot).toBeNull();
  });

  it("a transport that throws answers null", async () => {
    const mcp: Mcp = {
      async request(method) {
        if (method === "initialize") return { protocolVersion: "2025-11-25" };
        throw new Error("pipe closed");
      },
      async notify() {},
    };
    const c1 = await connectC1(mcp, WINDOW);
    expect(await c1.windows()).toBeNull();
  });
});

describe("#1350: a foreground escalation raises the target by its handle and verifies it first", () => {
  const FRAME = { hwnd: WINDOW.window_id, pid: WINDOW.pid, class: "SALFRAME" };
  const CONSOLE = { hwnd: 90, pid: 5616, class: "ConsoleWindowClass" };
  const DIALOG = { hwnd: 328999, pid: WINDOW.pid, class: "SALSUBFRAME" };
  const TARGET = { kind: "target", windowClass: "calc-frame" };

  /** A probe answering each call in turn, recording each call and its place among Cua's. */
  function probe(answers: unknown[], order: string[]) {
    const calls: unknown[] = [];
    let i = 0;
    const fn = async (raise?: { hwnd: number; pid: number }) => {
      calls.push(raise);
      order.push(raise === undefined ? "read" : "raise");
      const answer = answers[Math.min(i++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { fn, calls };
  }

  async function run(responses: unknown[], answers: unknown[]) {
    const order: string[] = [];
    const { mcp, calls } = stubCua(responses);
    const traced: Mcp = {
      request: async (method, params) => {
        if (method === "tools/call") {
          const p = params as { arguments: Record<string, unknown> };
          order.push(p.arguments.delivery_mode === "foreground" ? "cua-fg" : "cua-bg");
        }
        return mcp.request(method, params);
      },
      notify: mcp.notify,
    };
    const p = probe(answers, order);
    const c1 = await connectC1(traced, WINDOW, { foreground: p.fn });
    const result = await c1.execute(KEY_ACTION);
    return { result, calls, order, raises: p.calls };
  }

  it("raises the target by handle and pid, verifies it, then sends the key, then reads the foreground again", async () => {
    const { result, order, raises, calls } = await run(
      [BACKGROUND_UNAVAILABLE, DELIVERED],
      [FRAME, FRAME],
    );
    expect(order).toEqual(["cua-bg", "raise", "cua-fg", "read"]);
    expect(raises).toEqual([{ hwnd: WINDOW.window_id, pid: WINDOW.pid }, undefined]);
    expect(calls[1]?.arguments).toEqual({ ...calls[0]?.arguments, delivery_mode: "foreground" });
    expect(result).toMatchObject({
      outcome: "delivered",
      deliveryMode: "foreground",
      escalated: true,
      foreground: { verified: true, atChord: TARGET, after: TARGET },
    });
  });

  it("a background delivery never probes the foreground and carries no record", async () => {
    const { result, order } = await run([DELIVERED], [FRAME]);
    expect(order).toEqual(["cua-bg"]);
    expect(result).not.toHaveProperty("foreground");
  });

  it("Calc's own dialog holding the foreground after the raise is verified (kind calc)", async () => {
    const { result, order } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], [DIALOG, CONSOLE]);
    expect(order).toEqual(["cua-bg", "raise", "cua-fg", "read"]);
    expect(result.foreground).toEqual({
      verified: true,
      atChord: { kind: "calc", windowClass: "calc-other" },
      // After the key the read is an observation only: a console now in front changes nothing.
      after: { kind: "other", windowClass: "console" },
    });
  });

  it.each([
    ["the console still in front", CONSOLE, { kind: "other", windowClass: "console" }],
    [
      "another app in front",
      { hwnd: 91, pid: 700, class: "Notepad" },
      { kind: "other", windowClass: "other" },
    ],
    ["no foreground window", { hwnd: 0, pid: 0, class: "" }, { kind: "none", windowClass: "none" }],
    [
      "the target's handle under another pid",
      { ...FRAME, pid: 1 },
      { kind: "other", windowClass: "calc-frame" },
    ],
    ["the probe throws (an agent without the op)", new Error("UNKNOWN_OP"), null],
    ["an off-shape answer", { hwnd: "77", pid: WINDOW.pid, class: "SALFRAME" }, null],
    ["a negative handle", { hwnd: -1, pid: WINDOW.pid, class: "SALFRAME" }, null],
    ["no class", { hwnd: WINDOW.window_id, pid: WINDOW.pid }, null],
    ["no answer", undefined, null],
  ] as const)(
    "not verified (%s): no foreground key is sent; answered as the background refusal",
    async (_why, answer, atChord) => {
      const { result, order, calls } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], [answer]);
      expect(order).toEqual(["cua-bg", "raise"]);
      expect(calls).toHaveLength(1);
      expect(result).toEqual({
        outcome: "routing-refused",
        verified: false,
        deliveryMode: "background",
        escalated: false,
        attempts: [expect.objectContaining({ code: "background_unavailable" })],
        foreground: { verified: false, atChord, after: null },
      });
    },
  );

  it("a read after the key that fails is null and changes nothing", async () => {
    const { result } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], [FRAME, new Error("gone")]);
    expect(result).toMatchObject({
      outcome: "delivered",
      foreground: { verified: true, atChord: TARGET, after: null },
    });
  });

  it("without a probe (the C1 sweep) the escalation is unchanged and carries no record", async () => {
    const { result, calls } = await executeOnce([BACKGROUND_UNAVAILABLE, DELIVERED]);
    expect(calls.map((c) => c.arguments.delivery_mode)).toEqual([undefined, "foreground"]);
    expect(result).not.toHaveProperty("foreground");
    expect(result).toMatchObject({
      outcome: "delivered",
      deliveryMode: "foreground",
      escalated: true,
    });
  });
});

describe("#1359: a foreground key is wrapped in the guest's key trace, as closed codes", () => {
  const FRAME = { hwnd: WINDOW.window_id, pid: WINDOW.pid, class: "SALFRAME" };
  const DIGEST = "a".repeat(64);
  const CELL = { call: "active_cell", kind: "text", length: 4, digest: DIGEST };
  const EVENTS = [
    { key: "ctrl", down: true, injected: true },
    { key: "key", down: true, injected: true },
    { key: "key", down: false, injected: true },
    { key: "ctrl", down: false, injected: true },
  ];
  type Answers = {
    start?: unknown;
    stop?: unknown;
    cell?: unknown[];
    shot?: unknown;
  };

  async function run(responses: unknown[], answers: Answers = {}, foreground = true) {
    const order: string[] = [];
    const { mcp, calls } = stubCua(responses);
    const traced: Mcp = {
      request: async (method, params) => {
        if (method === "tools/call") {
          const p = params as { arguments: Record<string, unknown> };
          order.push(p.arguments.delivery_mode === "foreground" ? "cua-fg" : "cua-bg");
        }
        return mcp.request(method, params);
      },
      notify: mcp.notify,
    };
    const answer = (value: unknown) => {
      if (value instanceof Error) throw value;
      return value;
    };
    let cells = 0;
    const keys: string[] = [];
    const keyTrace = {
      start: async (key: string) => {
        order.push("start");
        keys.push(key);
        return answer(answers.start ?? { mods_down: [], caret: false });
      },
      stop: async () => {
        order.push("stop");
        return answer(answers.stop ?? { events: EVENTS, overflow: 0, mods_down: [], caret: false });
      },
      cell: async () => {
        order.push("cell");
        const list = answers.cell ?? [CELL];
        return answer(list[Math.min(cells++, list.length - 1)]);
      },
      shot: async () => {
        order.push("shot");
        return answer(answers.shot ?? { path: "C:\\myco\\plan-shots\\r\\s-k1.png" });
      },
    };
    const fg = async (raise?: { hwnd: number; pid: number }) => {
      order.push(raise === undefined ? "read" : "raise");
      return FRAME;
    };
    const c1 = await connectC1(traced, WINDOW, {
      ...(foreground ? { foreground: fg } : {}),
      keyTrace,
    });
    const result = await c1.execute(KEY_ACTION);
    return { result, calls, order, keys };
  }

  it("the cell is read before the raise, the trace runs from just before the key to just after, the foreground is read again before the slower probes", async () => {
    const { result, order, keys, calls } = await run([BACKGROUND_UNAVAILABLE, DELIVERED]);
    expect(order).toEqual([
      "cua-bg",
      "cell",
      "raise",
      "start",
      "cua-fg",
      "stop",
      "read",
      "cell",
      "shot",
    ]);
    expect(keys).toEqual(["Ctrl+s"]);
    // The Cua calls are unchanged: the same key and target, plus the mode.
    expect(calls[1]?.arguments).toEqual({ ...calls[0]?.arguments, delivery_mode: "foreground" });
    expect(result.keyTrace).toEqual({
      events: EVENTS,
      overflow: 0,
      modsBefore: [],
      modsAfter: [],
      caretBefore: false,
      caretAfter: false,
      cellBefore: { kind: "text", length: 4 },
      cellAfter: { kind: "text", length: 4 },
      cellSame: true,
      screenshot: "C:\\myco\\plan-shots\\r\\s-k1.png",
    });
    expect(JSON.stringify(result)).not.toContain(DIGEST);
  });

  it("without the foreground probe the trace still wraps the key", async () => {
    const { result, order } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], {}, false);
    expect(order).toEqual(["cua-bg", "cell", "start", "cua-fg", "stop", "cell", "shot"]);
    expect(result.keyTrace?.events).toEqual(EVENTS);
  });

  it("a cell that changed reads cellSame false, its lengths as counted", async () => {
    const { result } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], {
      cell: [CELL, { ...CELL, length: 5, digest: "b".repeat(64) }],
    });
    expect(result.keyTrace).toMatchObject({
      cellBefore: { kind: "text", length: 4 },
      cellAfter: { kind: "text", length: 5 },
      cellSame: false,
    });
  });

  it("every probe failing still sends the key once, and the trace is all null", async () => {
    const boom = new Error("UNKNOWN_OP C:\\Users\\secret");
    const { result, calls } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], {
      start: boom,
      stop: boom,
      cell: [boom],
      shot: boom,
    });
    expect(calls.map((c) => c.arguments.delivery_mode)).toEqual([undefined, "foreground"]);
    expect(result).toMatchObject({ outcome: "delivered", deliveryMode: "foreground" });
    expect(result.keyTrace).toEqual({
      events: null,
      overflow: null,
      modsBefore: null,
      modsAfter: null,
      caretBefore: null,
      caretAfter: null,
      cellBefore: null,
      cellAfter: null,
      cellSame: null,
      screenshot: null,
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("a trace that never started has no events, whatever stop answers", async () => {
    const { result } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], {
      start: new Error("hook failed"),
    });
    expect(result.keyTrace).toMatchObject({ events: null, overflow: null, modsBefore: null });
  });

  it.each([
    ["an event key off the list", { events: [{ key: "s", down: true, injected: true }] }],
    ["an event with no injected flag", { events: [{ key: "key", down: true }] }],
    ["events not a list", { events: "ctrl,s" }],
    ["too many events", { events: Array.from({ length: 33 }, () => EVENTS[1]) }],
    ["a negative overflow", { events: EVENTS, overflow: -1 }],
  ])("a stop answer off the closed lists (%s) is no events", async (_label, stop) => {
    const { result } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], {
      stop: { overflow: 0, ...stop },
    });
    expect(result.keyTrace).toMatchObject({ events: null, overflow: null });
  });

  it.each([
    ["a mod off the list", { mods_down: ["ctrl", "hyper"], caret: "yes" }],
    ["mods not a list", { mods_down: "ctrl", caret: 1 }],
  ])("modifiers and caret off the lists (%s) read null", async (_label, start) => {
    const { result } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], { start });
    expect(result.keyTrace).toMatchObject({ modsBefore: null, caretBefore: null });
  });

  it.each([
    ["a kind off the list", { ...CELL, kind: "Text 4242" }],
    ["a negative length", { ...CELL, length: -1 }],
    ["a short digest", { ...CELL, digest: "abc" }],
    ["the cell text itself", { ...CELL, text: "4242", digest: undefined }],
  ])("a cell answer off the lists (%s) reads null and keeps no text", async (_label, cell) => {
    const { result } = await run([BACKGROUND_UNAVAILABLE, DELIVERED], { cell: [cell, CELL] });
    expect(result.keyTrace).toMatchObject({ cellBefore: null, cellSame: null });
    expect(JSON.stringify(result)).not.toContain("4242");
  });

  it("a click (no key) and a background key are never traced", async () => {
    for (const [action, responses] of [
      [{ tool: "click", arguments: { x: 1, y: 2 } }, [BACKGROUND_UNAVAILABLE, DELIVERED]],
      [KEY_ACTION, [DELIVERED]],
    ] as const) {
      const { mcp } = stubCua([...responses]);
      const order: string[] = [];
      const never = async () => {
        order.push("probe");
        return {};
      };
      const c1 = await connectC1(mcp, WINDOW, {
        keyTrace: { start: never, stop: never, cell: never, shot: never },
      });
      const result = await c1.execute(action);
      expect(order).toEqual([]);
      expect(result).not.toHaveProperty("keyTrace");
    }
  });
});

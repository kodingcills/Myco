import { describe, expect, it } from "vitest";
import {
  cuaAnswer,
  hookSawKey,
  KEY_SHOT_CANDIDATES,
  KEY_SHOT_TEXT_MAX,
  type KeyShotAgent,
  type KeyShotSeams,
  runKeyShotCheck,
} from "../scripts/c1-key-shot-check-core.ts";
import { cuaKey } from "../src/baseline/c1.ts";
import { c1KeyVk } from "../src/planner/c1-guest.ts";
import { AgentOpError } from "../src/win/agent-client.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const WINDOW = { pid: 4242, window_id: 77 };
const SENT = {
  isError: false,
  content: [{ type: "text", text: "Sent key via SendInput; effect not verified" }],
};

interface FakeOptions {
  readonly failShot?: number;
  readonly notPng?: boolean;
  readonly traceStartFails?: boolean;
  readonly hookSees?: boolean;
  readonly cuaRefusesKey?: string;
}

/** The guest agent and Cua's MCP, recording every call in one order. */
function fakeGuest(options: FakeOptions = {}) {
  const calls: string[] = [];
  const cuaArgs: Record<string, unknown>[] = [];
  const saved = new Map<string, Buffer>();
  const kept: string[] = [];
  let shots = 0;
  let watched = 0;
  const agent: KeyShotAgent = {
    ping: async () => ({ agent_version: "0.1.0", agent_manifest: "b".repeat(64) }) as never,
    foreground: async (params = {}) => {
      calls.push(`raise:${params.hwnd}:${params.pid}`);
      return { hwnd: params.hwnd, pid: params.pid, class: "SALFRAME", raised: true };
    },
    keyTrace: async (params) => {
      calls.push(`trace:${params.phase}`);
      if (params.phase === "start") {
        if (options.traceStartFails) throw new AgentOpError("OP_FAILED", "hook did not start");
        watched = params.vk;
        return {};
      }
      const own = options.hookSees === false ? "other" : "key";
      return {
        events: [
          { key: own, down: true, injected: true },
          { key: own, down: false, injected: true },
        ],
        overflow: 0,
        watched,
      };
    },
    screenshotTo: async (path) => {
      shots += 1;
      calls.push("shot");
      if (shots === options.failShot) throw new AgentOpError("OP_FAILED", "OverflowError");
      saved.set(path, options.notPng ? Buffer.from("nope-not-a-png") : PNG);
      return { path, bytes: 4096 };
    },
    readFile: async (path) => {
      const data = saved.get(path);
      if (data === undefined) throw new AgentOpError("OP_FAILED", "no such file");
      return data;
    },
  };
  const cua = {
    request: async (method: string, params?: unknown) => {
      expect(method).toBe("tools/call");
      const { name, arguments: args } = params as {
        name: string;
        arguments: Record<string, unknown>;
      };
      calls.push(`${name}:${String(args.key)}`);
      cuaArgs.push(args);
      if (args.key === options.cuaRefusesKey)
        return { isError: true, content: [{ type: "text", text: "refused" }] };
      return SENT;
    },
  };
  const seams: KeyShotSeams = {
    agent,
    cua,
    window: WINDOW,
    sleep: async () => {},
    shotPath: (index, id, when) =>
      `C:\\myco\\plan-shots\\keyshot-1\\${String(index).padStart(2, "0")}-${id}-k${when === "before" ? 1 : 2}.png`,
    keep: (guestPath) => {
      kept.push(guestPath);
      return `/host/${guestPath.split("\\").at(-1)}`;
    },
  };
  return { seams, calls, cuaArgs, kept };
}

describe("c1-key-shot-check (#1418 live check, fakes only)", () => {
  it("per key: Escape, raise, `a`, shot, trace on the key's VK, the key (foreground, bare), trace stop, shot; Escape last", async () => {
    const { seams, calls, kept } = fakeGuest();
    const report = await runKeyShotCheck(seams, [KEY_SHOT_CANDIDATES[1]!]);
    expect(calls).toEqual([
      "press_key:escape",
      "raise:77:4242",
      "press_key:a",
      "shot",
      "trace:start",
      "press_key:backspace",
      "trace:stop",
      "shot",
      "press_key:escape",
    ]);
    expect(report.pass).toBe(true);
    expect(report.agentManifest).toBe("b".repeat(64));
    expect(report.keys[0]).toMatchObject({
      id: "backspace",
      sent: { key: "backspace" },
      vk: 0x08,
      setupOk: true,
      hookSawKey: true,
      cua: { isError: false, text: SENT.content[0]!.text },
      before: { saved: true, host: "/host/00-backspace-k1.png" },
      after: { saved: true, host: "/host/00-backspace-k2.png" },
    });
    expect(kept).toHaveLength(2);
  });

  it("every Cua call is foreground, on Calc's window, with no x/y (Cua clicks nothing first)", async () => {
    const { seams, cuaArgs } = fakeGuest();
    await runKeyShotCheck(seams);
    expect(cuaArgs.length).toBe(KEY_SHOT_CANDIDATES.length * 3 + 1);
    for (const args of cuaArgs) {
      expect(args).toMatchObject({ ...WINDOW, delivery_mode: "foreground" });
      expect(args).not.toHaveProperty("x");
      expect(args).not.toHaveProperty("y");
    }
    const chord = cuaArgs.find((a) => a.key === "-" && Array.isArray(a.modifiers));
    expect(chord?.modifiers).toEqual(["shift"]);
  });

  it("the candidates: the hook-only keys of probe 4, the two mapped keys re-checked, a control; never a word spelling", () => {
    const keys = KEY_SHOT_CANDIDATES.filter((c) => c.role === "candidate" && !c.modifiers).map(
      (c) => c.key,
    );
    expect(keys.sort()).toEqual([",", ".", "/", ";", "=", "`", "insert"].sort());
    expect(KEY_SHOT_CANDIDATES.filter((c) => c.role === "recheck").map((c) => c.key)).toEqual([
      "backspace",
      "-",
    ]);
    for (const c of KEY_SHOT_CANDIDATES) {
      // One character, or a name Cua was seen to deliver as itself; never a word Cua retypes.
      expect(c.key.length === 1 || ["backspace", "insert"].includes(c.key), c.id).toBe(true);
      expect(new Set(KEY_SHOT_CANDIDATES.map((k) => k.id)).size).toBe(KEY_SHOT_CANDIDATES.length);
      expect(c.id).toMatch(/^[a-z0-9-]+$/);
    }
    // The keys the harness maps are watched on the same VK the run's key trace watches.
    for (const c of KEY_SHOT_CANDIDATES.filter((k) => k.role !== "candidate")) {
      expect(cuaKey(c.key), c.id).not.toBeNull();
      expect(c1KeyVk(c.key), c.id).toBe(c.vk);
    }
    // And the check exists for keys the harness does not map yet.
    for (const c of KEY_SHOT_CANDIDATES.filter((k) => k.role === "candidate"))
      expect(cuaKey([...(c.modifiers ?? []), c.key].join("+")), c.id).toBeNull();
  });

  it("a shot that fails keeps its error, and the check does not pass", async () => {
    const { seams } = fakeGuest({ failShot: 2 });
    const report = await runKeyShotCheck(seams, KEY_SHOT_CANDIDATES.slice(0, 2));
    expect(report.keys[0]?.after).toMatchObject({
      saved: false,
      error: "agent op failed (OP_FAILED): OverflowError",
    });
    expect(report.keys[1]?.after.saved).toBe(true);
    expect(report.pass).toBe(false);
  });

  it("a shot read back without the PNG signature does not pass", async () => {
    const { seams } = fakeGuest({ notPng: true });
    const report = await runKeyShotCheck(seams, KEY_SHOT_CANDIDATES.slice(0, 1));
    expect(report.keys[0]?.before).toMatchObject({ saved: true, host: null, error: "NOT_PNG" });
    expect(report.pass).toBe(false);
  });

  it("a set-up key Cua refuses fails set-up, and the check does not pass", async () => {
    const { seams } = fakeGuest({ cuaRefusesKey: "a" });
    const report = await runKeyShotCheck(seams, KEY_SHOT_CANDIDATES.slice(1, 2));
    expect(report.keys[0]?.setupOk).toBe(false);
    expect(report.pass).toBe(false);
  });

  it("the hook reading: true, false, or null when the trace did not start", async () => {
    expect(
      (await runKeyShotCheck(fakeGuest().seams, KEY_SHOT_CANDIDATES.slice(0, 1))).keys[0],
    ).toMatchObject({ hookSawKey: true });
    expect(
      (await runKeyShotCheck(fakeGuest({ hookSees: false }).seams, KEY_SHOT_CANDIDATES.slice(0, 1)))
        .keys[0],
    ).toMatchObject({ hookSawKey: false });
    expect(
      (
        await runKeyShotCheck(
          fakeGuest({ traceStartFails: true }).seams,
          KEY_SHOT_CANDIDATES.slice(0, 1),
        )
      ).keys[0],
    ).toMatchObject({ hookSawKey: null });
    expect(hookSawKey({ events: "x" })).toBeNull();
    expect(hookSawKey(null)).toBeNull();
    // #1440 N4: only the watched key going down counts; a key-up alone, or another kind, does not.
    expect(hookSawKey({ events: [{ key: "key", down: false }] })).toBe(false);
    expect(hookSawKey({ events: [{ key: "mod", down: true }] })).toBe(false);
    expect(
      hookSawKey({
        events: [
          { key: "key", down: false },
          { key: "key", down: true },
        ],
      }),
    ).toBe(true);
  });

  // #1440 N4: each candidate's VK, pinned (Windows virtual-key codes, US layout). A wrong one
  // would make the operator's hook reading misleading.
  it("each candidate is traced on its own virtual key", () => {
    expect(Object.fromEntries(KEY_SHOT_CANDIDATES.map((c) => [c.id, c.vk]))).toEqual({
      "control-a": 0x41,
      backspace: 0x08,
      "char-minus": 0xbd,
      insert: 0x2d,
      "char-period": 0xbe,
      "char-comma": 0xbc,
      "char-equals": 0xbb,
      "char-semicolon": 0xba,
      "char-slash": 0xbf,
      "char-grave": 0xc0,
      "shift-minus": 0xbd,
      "ctrl-backspace": 0x08,
    });
  });

  it("Cua's answer is kept as isError and a capped text, never trusted as proof", () => {
    const long = "S".repeat(KEY_SHOT_TEXT_MAX + 50);
    expect(cuaAnswer({ isError: false, content: [{ type: "text", text: long }] })).toEqual({
      isError: false,
      text: "S".repeat(KEY_SHOT_TEXT_MAX),
    });
    expect(cuaAnswer("nope")).toEqual({ isError: null, text: null });
    expect(cuaAnswer({ isError: "no" })).toEqual({ isError: null, text: null });
  });
});

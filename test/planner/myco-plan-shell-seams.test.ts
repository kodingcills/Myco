/**
 * #1224 round 2 (verifier M15): what `scripts/myco-plan.ts` hands to `planRunProcess`, by
 * behaviour. The shell entry is imported with `process.argv` set; `planRunProcess` and the C1
 * guest are fakes, so nothing opens, spawns or reads a key. The subscription seam is handed in
 * only when `--model-route` is on the command line; every other run gets the guest seam alone,
 * exactly as before the route existed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as { argv: readonly string[]; seams: Record<string, unknown> }[]);

vi.mock("../../src/planner/cli.ts", () => ({
  planRunProcess: vi.fn(async (argv: readonly string[], _proc: unknown, seams: object) => {
    calls.push({ argv, seams: seams as Record<string, unknown> });
  }),
}));

vi.mock("../../src/planner/c1-guest.ts", () => ({
  c1ShellGuest: () => ({
    connect: "guest-connect",
    preflight: "guest-preflight",
    agentIdentity: "guest-agent-identity",
    close: async () => {},
  }),
}));

const SCRIPT = new URL("../../scripts/myco-plan.ts", import.meta.url).href;
const argvBefore = process.argv;
afterEach(() => {
  process.argv = argvBefore;
  calls.length = 0;
});

/** Run the shell entry with `args` and return the seams it handed in. */
async function seamsFor(args: readonly string[]): Promise<Record<string, unknown>> {
  vi.resetModules();
  process.argv = [process.execPath, "scripts/myco-plan.ts", ...args];
  // By URL, so the script is type-checked only under tsconfig.scripts.json, as on main.
  await import(/* @vite-ignore */ SCRIPT);
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.argv).toEqual(args);
  return call?.seams ?? {};
}

describe("scripts/myco-plan.ts hands in the subscription seam only with --model-route", () => {
  it.each([
    [["run", "--agent", "real", "--live", "--secrets-file", "/s", "--spend-cap-usd", "1"]],
    [["run", "--agent", "real", "--replay", "/t"]],
    [["run", "--agent", "scripted:/a.json"]],
    [["propose", "--goal", "g", "--out", "/o", "--model", "m"]],
    [["run", "--agent", "real", "--live", "--model", "subscription"]],
  ])(
    "without the flag (%j): the guest seam alone (with its agent identity, #1354)",
    async (args) => {
      const seams = await seamsFor(args);
      expect(Object.keys(seams).sort()).toEqual(["agentIdentity", "guest"]);
      expect(seams).toEqual({ guest: "guest-connect", agentIdentity: "guest-agent-identity" });
    },
  );

  it("with the flag: the guest seam and the subscription seam (names plus allowlisted values)", async () => {
    const seams = await seamsFor([
      "run",
      "--agent",
      "real",
      "--live",
      "--model-route",
      "subscription",
    ]);
    expect(Object.keys(seams).sort()).toEqual(["agentIdentity", "guest", "subscription"]);
    expect(seams.guest).toBe("guest-connect");
    expect(seams.agentIdentity).toBe("guest-agent-identity");
    const sub = seams.subscription as Record<string, unknown>;
    expect(sub.command).toBe("claude");
    expect(Array.isArray(sub.envNames)).toBe(true);
    expect(Object.keys(sub).sort()).toEqual([
      "childEnv",
      "command",
      "envNames",
      "spawn",
      "workdir",
    ]);
  });

  it("preflight gets the guest check only", async () => {
    expect(
      await seamsFor(["preflight", "--guest-vm", "/vm", "--model-route", "subscription"]),
    ).toEqual({ preflight: "guest-preflight" });
  });
});

/**
 * Track I v2 (GitHub #856): the action shim both arms run through, and the mandatory parity
 * test of lead ruling 1 (#856 comment 7255383482). Offline only: launches are built and
 * audited, nothing is spawned, no model is called.
 *
 * Pins:
 * - C1 is granted exactly screenshot + computer-use; C1+I exactly those plus the four
 *   myco-state tools; nothing else reaches either arm (not `observe` (#910), not a shell, not
 *   an editor).
 * - The parity test on the shim itself: same harness, model, step budget, wall-clock budget,
 *   instruction, argv and shim launch; the tool lists differ by exactly the four tools.
 * - Verdict-integrity row `uno-pipe-grader-isolation` (ruling 4): the read-only UNO pipe the
 *   host harness opens reaches only the myco-state server; its withheld list covers the trial
 *   dir and every grader input dir; C1 gets no pipe.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MYCO_STATE_PIPE_ENV, MYCO_STATE_WITHHELD_ENV } from "../../src/integrity/surface.ts";
import { STATE_TOOL_NAMES } from "../../src/state/api.ts";
import {
  I_V2_MODEL_ID,
  I_V2_PREREG_JSON,
  I_V2_STEP_BUDGET,
  I_V2_WALL_CLOCK_BUDGET_S,
  type IV2Prereg,
} from "../../src/state/i-v2-prereg.ts";
import {
  auditIV2ShimLaunch,
  forbiddenToolReason,
  I_V2_ARM_SERVERS,
  I_V2_ARM_TOOLS,
  I_V2_C1_TOOLS,
  I_V2_HARNESS,
  I_V2_STATE_TOOLS,
  type IV2ShimArm,
  type IV2ShimLaunch,
  iV2ShimLaunch,
  iV2ShimParityProblems,
  MYCO_OSWORLD_RUN_ENV,
  MYCO_OSWORLD_STEP_BUDGET_ENV,
  SHIM_SERVER_NAME,
} from "../../src/state/i-v2-shim.ts";

const ROOT = new URL("../..", import.meta.url).pathname;
// Read, not loaded: the hash pins are i-v2-prereg.test.ts's job, so a change to the shim is
// caught here by behaviour, not by the frozen-file hash.
const PREREG = JSON.parse(readFileSync(join(ROOT, I_V2_PREREG_JSON), "utf8")) as IV2Prereg;
const RUN = "run-i-v2-0001";
const TRIAL = "/srv/myco/trials/run-i-v2-0001";
/** Where upstream's evaluator writes and reads: result files, and the gold/cache files. */
const GRADER_DIRS = ["/srv/myco/osworld/results/run-i-v2-0001", "/srv/myco/osworld/cache"];
const PIPE = "myco-state-0123456789abcdef-a1b2c3d4e5f6";
const STATE = {
  command: "npx",
  args: ["tsx", "/opt/myco/scripts/myco-state.ts", "mcp"],
  pipe: PIPE,
  docUid: "1",
  withheld: ["/srv/myco/vault", TRIAL, "/srv/myco/osworld"],
};
const INSTRUCTION = "Fill in the total earned amount in the cell next to the hourly rate.";

function launch(arm: IV2ShimArm, over: Partial<Parameters<typeof iV2ShimLaunch>[0]> = {}) {
  return iV2ShimLaunch({
    arm,
    runId: RUN,
    instruction: INSTRUCTION,
    modelId: PREREG.modelId,
    stepBudget: PREREG.stepBudget,
    wallClockBudgetS: PREREG.wallClockBudgetS,
    configDir: TRIAL,
    shimServer: { command: "npx", args: ["tsx", "/opt/myco/scripts/myco-osworld.ts", "mcp"] },
    ...(arm === "C1+I" ? { state: STATE } : {}),
    ...over,
  });
}
const audit = (l: IV2ShimLaunch, over: { trialDir?: string; graderInputDirs?: string[] } = {}) =>
  auditIV2ShimLaunch(l, { runId: RUN, trialDir: TRIAL, graderInputDirs: GRADER_DIRS, ...over });

// biome-ignore lint/suspicious/noExplicitAny: tests mutate launches loosely
function mutate(l: IV2ShimLaunch, f: (m: any) => void): IV2ShimLaunch {
  const m = structuredClone(l);
  f(m);
  return m;
}
/** Replace the --allowedTools value. */
const withTools = (l: IV2ShimLaunch, tools: readonly string[]) =>
  mutate(l, (m) => {
    m.plan.argv[m.plan.argv.indexOf("--allowedTools") + 1] = tools.join(",");
  });
/** Append argv entries (a repeated flag, as Claude Code adds repeated flags together). */
const appendArgv = (l: IV2ShimLaunch, extra: readonly string[]) =>
  mutate(l, (m) => {
    m.plan.argv.push(...extra);
  });
const viol = (l: IV2ShimLaunch, over?: Parameters<typeof audit>[1]) =>
  audit(l, over)
    .violations.map((v) => `${v.tool}: ${v.detail}`)
    .join("\n");

describe("the ruled values come from the pre-registration", () => {
  it("claude-opus-5-5, step cap 30, timeout 1800 s (ruling 2)", () => {
    expect(PREREG.modelId).toBe(I_V2_MODEL_ID);
    expect(PREREG.stepBudget).toBe(I_V2_STEP_BUDGET);
    expect(PREREG.wallClockBudgetS).toBe(I_V2_WALL_CLOCK_BUDGET_S);
    expect(PREREG.harness.id).toBe(I_V2_HARNESS);
    expect(PREREG.tools.c1).toEqual([...I_V2_C1_TOOLS]);
  });
});

describe("both arms pass the launch audit as built", () => {
  for (const arm of ["C1", "C1+I"] as IV2ShimArm[])
    it(arm, () => {
      const a = audit(launch(arm));
      expect(a.violations).toEqual([]);
      expect(a.ok).toBe(true);
    });
});

describe("the exact tool lists (ruling 1)", () => {
  it("C1: exactly screenshot and computer-use; C1+I: exactly those plus the four", () => {
    expect(I_V2_ARM_TOOLS.C1).toEqual([
      "mcp__myco-osworld__screenshot",
      "mcp__myco-osworld__computer",
    ]);
    expect(I_V2_STATE_TOOLS).toEqual(STATE_TOOL_NAMES.map((t) => `mcp__myco-state__${t}`));
    expect(I_V2_STATE_TOOLS).toHaveLength(4);
    expect(I_V2_ARM_TOOLS["C1+I"]).toEqual([...I_V2_ARM_TOOLS.C1, ...I_V2_STATE_TOOLS]);
    expect(I_V2_ARM_SERVERS).toEqual({
      C1: ["myco-osworld"],
      "C1+I": ["myco-osworld", "myco-state"],
    });
  });

  it("names observe (#910), shells and editors as forbidden; the two shim tools are not", () => {
    expect(forbiddenToolReason("mcp__myco-rt__observe")).toMatch(/#910/);
    for (const t of ["Bash", "bash", "mcp__myco-rt__shell"])
      expect(forbiddenToolReason(t)).toMatch(/shell/);
    for (const t of [
      "str_replace_editor",
      "Edit",
      "Write",
      "MultiEdit",
      "Read",
      "Task",
      "WebFetch",
    ])
      expect(forbiddenToolReason(t)).toMatch(/editor, file, network or subagent/);
    for (const t of I_V2_ARM_TOOLS["C1+I"]) expect(forbiddenToolReason(t)).toBeNull();
  });

  it.each<[string, IV2ShimArm, (tools: string[]) => string[], RegExp]>([
    [
      "C1 with observe",
      "C1",
      (t) => [...t, "mcp__myco-rt__observe"],
      /forbidden tool, mcp__myco-rt__observe/,
    ],
    ["C1 with Bash", "C1", (t) => [...t, "Bash"], /forbidden tool, Bash: a shell/],
    [
      "C1 with an editor",
      "C1",
      (t) => [...t, "str_replace_editor"],
      /forbidden tool, str_replace_editor/,
    ],
    [
      "C1 with a state tool",
      "C1",
      (t) => [...t, I_V2_STATE_TOOLS[0] as string],
      /extra tool mcp__myco-state/,
    ],
    ["C1 without screenshot", "C1", (t) => t.slice(1), /lacks mcp__myco-osworld__screenshot/],
    [
      "C1+I with observe",
      "C1+I",
      (t) => [...t, "mcp__myco-rt__observe"],
      /forbidden tool, mcp__myco-rt__observe/,
    ],
    ["C1+I with Bash", "C1+I", (t) => [...t, "Bash"], /forbidden tool, Bash/],
    [
      "C1+I without a state tool",
      "C1+I",
      (t) => t.slice(0, -1),
      /lacks mcp__myco-state__state_ui_tree/,
    ],
  ])("the audit refuses %s", (_name, arm, f, re) => {
    const l = launch(arm);
    const bad = withTools(l, f([...I_V2_ARM_TOOLS[arm]]));
    const a = audit(bad);
    expect(a.ok).toBe(false);
    expect(viol(bad)).toMatch(re);
  });

  it("the audit refuses a built-in enabled through --tools", () => {
    const bad = mutate(launch("C1"), (m) => {
      m.plan.argv[m.plan.argv.indexOf("--tools") + 1] = "Bash";
    });
    expect(audit(bad).ok).toBe(false);
  });

  // Round-2 mutant V6: the effective-surface check is the only one that refuses a ruled tool
  // removed by --disallowedTools (the grant still lists it).
  it.each(["C1", "C1+I"] as const)(
    "the audit refuses --disallowedTools on a ruled tool in %s (effective surface)",
    (arm) => {
      const bad = appendArgv(launch(arm), ["--disallowedTools", "mcp__myco-osworld__screenshot"]);
      expect(audit(bad).ok).toBe(false);
      expect(viol(bad)).toMatch(/effective tool surface is not exactly the C1(\+I)? arm's/);
    },
  );
});

describe("the mandatory parity test on the shim (ruling 1)", () => {
  it("the two arms for one task differ only in the four tools", () => {
    expect(iV2ShimParityProblems(launch("C1"), launch("C1+I"))).toEqual([]);
  });

  it("C1 and C1+I differ by exactly the four myco-state tools and the myco-state server", () => {
    const a = launch("C1");
    const b = launch("C1+I");
    const ta = a.plan.argv[a.plan.argv.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    const tb = b.plan.argv[b.plan.argv.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    expect(tb.filter((t) => !ta.includes(t))).toEqual([...I_V2_STATE_TOOLS]);
    expect(ta.every((t) => tb.includes(t))).toBe(true);
    expect(Object.keys(b.plan.mcpServers).filter((s) => !(s in a.plan.mcpServers))).toEqual([
      "myco-state",
    ]);
  });

  // The round-1 verifier's mutants (B2): a C1 with observe or bash passed parity when the
  // same tool was in C1+I. Each must now fail.
  it.each<
    [string, (c1: IV2ShimLaunch, cap: IV2ShimLaunch) => [IV2ShimLaunch, IV2ShimLaunch], RegExp]
  >([
    [
      "observe in both arms",
      (c1, cap) => [
        withTools(c1, [...I_V2_C1_TOOLS, "mcp__myco-rt__observe"]),
        withTools(cap, [...I_V2_ARM_TOOLS["C1+I"], "mcp__myco-rt__observe"]),
      ],
      /C1 has a forbidden tool, mcp__myco-rt__observe/,
    ],
    [
      "bash and an editor in both arms",
      (c1, cap) => [
        withTools(c1, [...I_V2_C1_TOOLS, "bash", "str_replace_editor"]),
        withTools(cap, [...I_V2_ARM_TOOLS["C1+I"], "bash", "str_replace_editor"]),
      ],
      /C1 has a forbidden tool, bash: a shell/,
    ],
    [
      "observe in C1 only",
      (c1, cap) => [withTools(c1, [...I_V2_C1_TOOLS, "mcp__myco-rt__observe"]), cap],
      /four myco-state tools/,
    ],
    [
      "a fifth tool in C1+I",
      (c1, cap) => [c1, withTools(cap, [...I_V2_ARM_TOOLS["C1+I"], "mcp__x__y"])],
      /extra tool mcp__x__y/,
    ],
    [
      "three state tools",
      (c1, cap) => [c1, withTools(cap, I_V2_ARM_TOOLS["C1+I"].slice(0, -1))],
      /four myco-state/,
    ],
    [
      "a different model",
      (c1, cap) => [c1, mutate(cap, (m) => (m.modelId = "claude-sonnet-5-5"))],
      /different models/,
    ],
    [
      "a different --model in the argv",
      (c1, cap) => [
        c1,
        mutate(cap, (m) => (m.plan.argv[m.plan.argv.indexOf("--model") + 1] = "claude-sonnet-5-5")),
      ],
      /argv differ/,
    ],
    [
      "a different step budget",
      (c1, cap) => [c1, mutate(cap, (m) => (m.stepBudget = 50))],
      /different step budgets/,
    ],
    [
      "a different timeout",
      (c1, cap) => [c1, mutate(cap, (m) => (m.wallClockBudgetS = 3600))],
      /different wall-clock/,
    ],
    [
      "another harness",
      (c1, cap) => [c1, mutate(cap, (m) => (m.harness = "osworld-anthropic-agent"))],
      /one harness/,
    ],
    [
      "a different instruction",
      (c1, cap) => [
        c1,
        mutate(cap, (m) => (m.plan.argv[m.plan.argv.indexOf("-p") + 1] = "Also save as CSV.")),
      ],
      /different instructions/,
    ],
    [
      "a different system prompt",
      (c1, cap) => [
        c1,
        mutate(cap, (m) => (m.plan.argv[m.plan.argv.length - 1] = "Use the state tools first.")),
      ],
      /argv differ/,
    ],
    [
      "a different shim step budget env",
      (c1, cap) => [
        c1,
        mutate(
          cap,
          (m) => (m.plan.mcpServers["myco-osworld"].env[MYCO_OSWORLD_STEP_BUDGET_ENV] = "50"),
        ),
      ],
      /shim servers differ/,
    ],
    [
      "a different shim binary",
      (c1, cap) => [
        c1,
        mutate(cap, (m) => (m.plan.mcpServers["myco-osworld"].args[1] = "/tmp/other.ts")),
      ],
      /shim servers differ/,
    ],
    // The round-2 verifier's cases (B3): the same edit in both arms, spelled so that a parser
    // reading only the first --allowedTools value would miss it. Each must fail parity.
    [
      "a second --allowedTools mcp__myco-rt__observe in both arms",
      (c1, cap) => [
        appendArgv(c1, ["--allowedTools", "mcp__myco-rt__observe"]),
        appendArgv(cap, ["--allowedTools", "mcp__myco-rt__observe"]),
      ],
      /C1 has a forbidden tool, mcp__myco-rt__observe/,
    ],
    [
      "a second --allowedTools Bash in both arms",
      (c1, cap) => [
        appendArgv(c1, ["--allowedTools", "Bash"]),
        appendArgv(cap, ["--allowedTools", "Bash"]),
      ],
      /C1 has a forbidden tool, Bash: a shell/,
    ],
    [
      "--tools Bash in both arms",
      (c1, cap) => [
        mutate(c1, (m) => (m.plan.argv[m.plan.argv.indexOf("--tools") + 1] = "Bash")),
        mutate(cap, (m) => (m.plan.argv[m.plan.argv.indexOf("--tools") + 1] = "Bash")),
      ],
      /C1 enables a built-in through --tools, Bash: a shell/,
    ],
    [
      "--disallowedTools mcp__myco-osworld__screenshot in both arms (C1 loses a tool)",
      (c1, cap) => [
        appendArgv(c1, ["--disallowedTools", "mcp__myco-osworld__screenshot"]),
        appendArgv(cap, ["--disallowedTools", "mcp__myco-osworld__screenshot"]),
      ],
      /C1 carries --disallowedTools mcp__myco-osworld__screenshot/,
    ],
    [
      "a variadic second value after the one --allowedTools in both arms",
      (c1, cap) => [
        mutate(c1, (m) => m.plan.argv.splice(m.plan.argv.indexOf("--allowedTools") + 2, 0, "Bash")),
        mutate(cap, (m) =>
          m.plan.argv.splice(m.plan.argv.indexOf("--allowedTools") + 2, 0, "Bash"),
        ),
      ],
      /C1 has a forbidden tool, Bash: a shell/,
    ],
    [
      "--tools removed in both arms (every built-in enabled)",
      (c1, cap) => [
        mutate(c1, (m) => m.plan.argv.splice(m.plan.argv.indexOf("--tools"), 2)),
        mutate(cap, (m) => m.plan.argv.splice(m.plan.argv.indexOf("--tools"), 2)),
      ],
      /C1 enables every built-in tool/,
    ],
    // #987 item 1, mutant B3e: the same widening flag in both arms passes the argv-neutral
    // comparison, so only the parsed argv's own violations can refuse it. Each must fail parity.
    [
      "--dangerously-skip-permissions in both arms",
      (c1, cap) => [
        appendArgv(c1, ["--dangerously-skip-permissions"]),
        appendArgv(cap, ["--dangerously-skip-permissions"]),
      ],
      /C1 argv: --dangerously-skip-permissions: widens the agent's tools past --allowedTools/,
    ],
    [
      "--add-dir / in both arms",
      (c1, cap) => [appendArgv(c1, ["--add-dir", "/"]), appendArgv(cap, ["--add-dir", "/"])],
      /C1 argv: --add-dir: widens the agent's tools past --allowedTools/,
    ],
    [
      "an unknown flag in both arms",
      (c1, cap) => [appendArgv(c1, ["--frobnicate"]), appendArgv(cap, ["--frobnicate"])],
      /C1 argv: --frobnicate: unrecognised agent flag: fail closed/,
    ],
    ["the arms swapped", (c1, cap) => [cap, c1], /baseline launch is not the C1 arm/],
    [
      "myco-state started in C1",
      (c1, cap) => [
        mutate(c1, (m) => (m.plan.mcpServers["myco-state"] = cap.plan.mcpServers["myco-state"])),
        cap,
      ],
      /servers differ/,
    ],
  ])("refuses %s", (_name, f, re) => {
    const [a, b] = f(launch("C1"), launch("C1+I"));
    expect(iV2ShimParityProblems(a, b).join("\n")).toMatch(re);
  });

  // #1050 round-1 verdict N1 (mutant V9): the same widening flag in both arms is named under
  // each arm, so C1+I's own parsed violations cannot be dropped unnoticed.
  it.each<[string, string[], string]>([
    [
      "--dangerously-skip-permissions",
      ["--dangerously-skip-permissions"],
      "--dangerously-skip-permissions: widens the agent's tools past --allowedTools",
    ],
    ["--add-dir /", ["--add-dir", "/"], "--add-dir: widens the agent's tools past --allowedTools"],
    ["an unknown flag", ["--frobnicate"], "--frobnicate: unrecognised agent flag: fail closed"],
  ])("names %s in both arms under each arm's own label", (_name, extra, detail) => {
    const problems = iV2ShimParityProblems(
      appendArgv(launch("C1"), extra),
      appendArgv(launch("C1+I"), extra),
    );
    for (const arm of ["C1", "C1+I"])
      expect(
        problems.some((x) => x.startsWith(`${arm} argv: ${detail}`)),
        arm,
      ).toBe(true);
  });

  it("the run id is the only shim difference allowed (each arm is its own trial)", () => {
    const b = launch("C1+I", { runId: "run-i-v2-0002" });
    expect(iV2ShimParityProblems(launch("C1"), b)).toEqual([]);
  });
});

describe("the audit binds the shim to one trial and the ruled budgets", () => {
  it.each<[string, (m: IV2ShimLaunch) => IV2ShimLaunch, RegExp]>([
    [
      "another run id",
      (l) =>
        mutate(
          l,
          (m) => (m.plan.mcpServers["myco-osworld"].env[MYCO_OSWORLD_RUN_ENV] = "run-other"),
        ),
      /only env keys/,
    ],
    [
      "a step budget that is not the launch's",
      (l) => mutate(l, (m) => (m.stepBudget = 31)),
      /only env keys/,
    ],
    [
      "an extra env key",
      (l) => mutate(l, (m) => (m.plan.mcpServers["myco-osworld"].env.EXTRA = "1")),
      /only env keys/,
    ],
    [
      "a flag in the shim args",
      (l) => mutate(l, (m) => m.plan.mcpServers["myco-osworld"].args.splice(2, 0, "--inspect")),
      /carry no flags/,
    ],
    [
      "two --model flags",
      (l) => mutate(l, (m) => m.plan.argv.push("--model", "claude-sonnet-5-5")),
      /exactly one --model/,
    ],
    [
      "a non-integer timeout",
      (l) => mutate(l, (m) => (m.wallClockBudgetS = 0)),
      /wall-clock budget/,
    ],
    [
      "another harness",
      (l) => mutate(l, (m) => (m.harness = "osworld-anthropic-agent")),
      /harness is not/,
    ],
  ])("refuses %s", (_name, f, re) => {
    const bad = f(launch("C1"));
    expect(audit(bad).ok).toBe(false);
    expect(viol(bad)).toMatch(re);
  });
});

describe("verdict integrity: uno-pipe-grader-isolation (ruling 4)", () => {
  it("is a pre-registered verdict-integrity row pointing at this test", () => {
    const row = PREREG.verdictIntegrity.find((r) => r.id === "uno-pipe-grader-isolation");
    expect(row?.test).toMatch(/i-v2-shim\.test\.ts/);
    expect(PREREG.stateReach).toMatchObject({
      transport: "uno-accept-pipe",
      openedBy: "host-harness",
      readOnly: true,
    });
  });

  it("the pipe reaches only the myco-state server: not the argv, not the shim, not C1", () => {
    const cap = launch("C1+I");
    expect(cap.plan.mcpServers["myco-state"]?.env[MYCO_STATE_PIPE_ENV]).toBe(PIPE);
    expect(cap.plan.argv.some((a) => a.includes(PIPE))).toBe(false);
    expect(JSON.stringify(cap.plan.mcpServers[SHIM_SERVER_NAME])).not.toContain(PIPE);
    expect(JSON.stringify(launch("C1").plan)).not.toContain("myco-state-");
    expect(() => launch("C1", { state: STATE })).toThrow(/C1 arm starts no myco-state server/);
  });

  it("the four tools on the pipe are read-only app-state reads", () => {
    const a = audit(launch("C1+I"));
    expect(a.ok).toBe(true);
    expect(a.launch.hostRoots).toEqual([]);
  });

  it.each<
    [
      string,
      (l: IV2ShimLaunch) => IV2ShimLaunch,
      { trialDir?: string; graderInputDirs?: string[] },
      RegExp,
    ]
  >([
    [
      "the pipe name in the agent's instruction",
      (l) => mutate(l, (m) => (m.plan.argv[m.plan.argv.indexOf("-p") + 1] = `Use pipe ${PIPE}`)),
      {},
      /UNO pipe name reaches the agent's argv/,
    ],
    [
      "the pipe name handed to the shim",
      (l) => mutate(l, (m) => m.plan.mcpServers["myco-osworld"].args.splice(2, 0, PIPE)),
      {},
      /UNO pipe name reaches the shim server/,
    ],
    [
      "a withheld list that misses the grader's result dir",
      (l) =>
        mutate(
          l,
          (m) =>
            (m.plan.mcpServers["myco-state"].env[MYCO_STATE_WITHHELD_ENV] = JSON.stringify([
              "/srv/myco/vault",
              TRIAL,
            ])),
        ),
      {},
      /does not cover the grader input \/srv\/myco\/osworld\/results/,
    ],
    [
      "a withheld list that misses the trial dir",
      (l) =>
        mutate(
          l,
          (m) =>
            (m.plan.mcpServers["myco-state"].env[MYCO_STATE_WITHHELD_ENV] = JSON.stringify([
              "/srv/myco/osworld",
            ])),
        ),
      {},
      /does not cover this trial's dir/,
    ],
    [
      "a grader input dir outside the withheld list",
      (l) => l,
      { graderInputDirs: [...GRADER_DIRS, "/var/osworld/gold"] },
      /grader input \/var\/osworld\/gold/,
    ],
    [
      "a relative grader input dir",
      (l) => l,
      { graderInputDirs: ["osworld/cache"] },
      /grader input osworld\/cache/,
    ],
    ["no grader input dir named", (l) => l, { graderInputDirs: [] }, /no grader input dir named/],
    [
      "a pipe that is not harness-issued",
      (l) =>
        mutate(
          l,
          (m) => (m.plan.mcpServers["myco-state"].env[MYCO_STATE_PIPE_ENV] = "/tmp/agent.sock"),
        ),
      {},
      /not a harness-issued myco-state pipe/,
    ],
  ])("refuses %s", (_name, f, over, re) => {
    const bad = f(launch("C1+I"));
    expect(audit(bad, over).ok).toBe(false);
    expect(viol(bad, over)).toMatch(re);
  });
});

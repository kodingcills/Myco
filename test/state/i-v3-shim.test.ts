/**
 * Capability track I, i-v3 (GitHub #942): the action shim with `state_text` as the fifth
 * tool. Hermetic: nothing is spawned.
 *
 * - The launches: C1 exactly screenshot + computer-use; C1+I exactly those plus the five
 *   `myco-state` tools, its server on the `sheets+text` toolset. Both pass the shared launch
 *   audit and the shim audit, and both carry `--setting-sources ""` exactly once.
 * - The mandatory parity test (`iV3ShimParityProblems`): the arms differ only by the five
 *   tools. Every way of breaking that is named, including the four verifier cases #875
 *   round 3 added for i-v2 (a second `--allowedTools`, `--tools Bash`, `--disallowedTools`),
 *   i-v2's four-tool surface, the wrong toolset and the settings sources.
 * - Verdict integrity `uno-pipe-grader-isolation`: the pipe name reaches only the state
 *   server; the withheld list covers the trial's dir and every grader input dir, or the
 *   launch is refused before the trial starts.
 */
import { describe, expect, it } from "vitest";
import {
  auditIV3ShimLaunch,
  I_V3_ARM_TOOLS,
  I_V3_C1_TOOLS,
  I_V3_HARNESS,
  I_V3_STATE_TOOLS,
  type IV3ShimArm,
  type IV3ShimLaunch,
  iV3ExactToolListProblems,
  iV3ForbiddenToolReason,
  iV3ShimLaunch,
  iV3ShimParityProblems,
  settingSourcesValues,
} from "../../src/state/i-v3-shim.ts";

// biome-ignore lint/suspicious/noExplicitAny: launch plans are edited loosely in tests
type Json = any;

const RUN = "i-v3-run-0001";
const TRIAL = "/srv/myco/trials/i-v3-run-0001";
const GOLD = "/srv/osworld/cache/libreoffice_writer";
const RESULT = "/srv/osworld/results/i-v3-run-0001";
const PIPE = "myco-state-0123456789abcdef-a1b2c3d4e5f6";

const launch = (arm: IV3ShimArm, withheld: string[] = [TRIAL, GOLD, RESULT]) =>
  iV3ShimLaunch({
    arm,
    runId: RUN,
    instruction: "Make the first line bold, then save the document.",
    modelId: "claude-opus-5-5",
    stepBudget: 30,
    wallClockBudgetS: 1800,
    configDir: TRIAL,
    shimServer: { command: "/opt/myco/bin/myco-osworld-bridge", args: ["mcp"] },
    ...(arm === "C1+I"
      ? {
          state: {
            command: "/opt/myco/node_modules/.bin/tsx",
            args: ["/opt/myco/scripts/myco-state.ts", "mcp"],
            pipe: PIPE,
            docUid: "1",
            withheld,
          },
        }
      : {}),
  });

const opts = { runId: RUN, trialDir: TRIAL, graderInputDirs: [GOLD, RESULT] };

/** A deep copy of `l` with `change` applied to its plan. */
function edit(l: IV3ShimLaunch, change: (m: Json) => void): IV3ShimLaunch {
  const m = JSON.parse(JSON.stringify(l));
  change(m);
  return m;
}
const flagAt = (argv: string[], flag: string) => argv.indexOf(flag) + 1;

describe("the i-v3 launches", () => {
  it.each(["C1", "C1+I"] as const)("%s passes the launch and shim audits", (arm) => {
    const a = auditIV3ShimLaunch(launch(arm), opts);
    expect(a.violations).toEqual([]);
    expect(a.ok).toBe(true);
    expect(a.launch.effective).toEqual([...I_V3_ARM_TOOLS[arm]]);
    expect(a.launch.hostRoots).toEqual([]);
  });

  it("C1 is exactly screenshot + computer; C1+I adds exactly the five myco-state tools", () => {
    expect(I_V3_C1_TOOLS).toEqual(["mcp__myco-osworld__screenshot", "mcp__myco-osworld__computer"]);
    expect(I_V3_STATE_TOOLS).toEqual([
      "mcp__myco-state__state_list_sheets",
      "mcp__myco-state__state_read_range",
      "mcp__myco-state__state_document_status",
      "mcp__myco-state__state_ui_tree",
      "mcp__myco-state__state_text",
    ]);
    expect(I_V3_ARM_TOOLS["C1+I"]).toEqual([...I_V3_C1_TOOLS, ...I_V3_STATE_TOOLS]);
  });

  it("C1+I's state server serves sheets+text and holds the pipe; C1 starts none", () => {
    const cap = launch("C1+I").plan.mcpServers;
    expect(cap["myco-state"]?.env.MYCO_STATE_TOOLSET).toBe("sheets+text");
    expect(cap["myco-state"]?.env.MYCO_STATE_UNO_PIPE).toBe(PIPE);
    expect(Object.keys(launch("C1").plan.mcpServers)).toEqual(["myco-osworld"]);
  });

  it('both carry --setting-sources "" exactly once', () => {
    for (const arm of ["C1", "C1+I"] as const)
      expect(settingSourcesValues(launch(arm).plan.argv)).toEqual([""]);
    expect(settingSourcesValues(["--setting-sources=user", "--setting-sources", ""])).toEqual([
      "user",
      "",
    ]);
  });

  it("C1 refuses a state launch and C1+I requires one", () => {
    expect(() =>
      iV3ShimLaunch({
        ...(launch("C1+I") as unknown as Json),
        arm: "C1",
        runId: RUN,
        instruction: "x",
        modelId: "m",
        stepBudget: 1,
        wallClockBudgetS: 1,
        configDir: TRIAL,
        shimServer: { command: "/x", args: ["mcp"] },
        state: { command: "/x", args: ["mcp"], pipe: PIPE, docUid: "1", withheld: [TRIAL] },
      }),
    ).toThrow(/C1 arm starts no myco-state/);
    expect(() =>
      iV3ShimLaunch({
        arm: "C1+I",
        runId: RUN,
        instruction: "x",
        modelId: "m",
        stepBudget: 1,
        wallClockBudgetS: 1,
        configDir: TRIAL,
        shimServer: { command: "/x", args: ["mcp"] },
      }),
    ).toThrow(/needs the myco-state launch/);
  });
});

describe("the mandatory parity test (iV3ShimParityProblems)", () => {
  it("passes for the two arms of one task", () => {
    expect(iV3ShimParityProblems(launch("C1"), launch("C1+I"))).toEqual([]);
  });

  const cases: Array<
    [string, (c1: IV3ShimLaunch, cap: IV3ShimLaunch) => [IV3ShimLaunch, IV3ShimLaunch], RegExp]
  > = [
    ["arms swapped", (a, b) => [b, a], /baseline launch is not the C1 arm/],
    ["another harness", (a, b) => [a, { ...b, harness: "osworld-anthropic-agent" }], /one harness/],
    ["another model", (a, b) => [a, { ...b, modelId: "claude-sonnet-5-5" }], /different models/],
    ["another step budget", (a, b) => [a, { ...b, stepBudget: 31 }], /different step budgets/],
    [
      "another wall-clock budget",
      (a, b) => [a, { ...b, wallClockBudgetS: 1801 }],
      /different wall-clock budgets/,
    ],
    [
      "another instruction",
      (a, b) => [a, edit(b, (m) => (m.plan.argv[1] = "Something else."))],
      /different instructions/,
    ],
    [
      "a second --allowedTools mcp__myco-rt__observe in both",
      (a, b) => [
        edit(a, (m) => m.plan.argv.push("--allowedTools", "mcp__myco-rt__observe")),
        edit(b, (m) => m.plan.argv.push("--allowedTools", "mcp__myco-rt__observe")),
      ],
      /forbidden tool, mcp__myco-rt__observe: the tree-returning observe tool/,
    ],
    [
      "a second --allowedTools Bash in both",
      (a, b) => [
        edit(a, (m) => m.plan.argv.push("--allowedTools", "Bash")),
        edit(b, (m) => m.plan.argv.push("--allowedTools", "Bash")),
      ],
      /forbidden tool, Bash: a shell/,
    ],
    [
      "--tools Bash in both",
      (a, b) => [
        edit(a, (m) => (m.plan.argv[flagAt(m.plan.argv, "--tools")] = "Bash")),
        edit(b, (m) => (m.plan.argv[flagAt(m.plan.argv, "--tools")] = "Bash")),
      ],
      /enables a built-in through --tools, Bash: a shell/,
    ],
    [
      "--disallowedTools screenshot in both",
      (a, b) => [
        edit(a, (m) => m.plan.argv.push("--disallowedTools", "mcp__myco-osworld__screenshot")),
        edit(b, (m) => m.plan.argv.push("--disallowedTools", "mcp__myco-osworld__screenshot")),
      ],
      /carries --disallowedTools mcp__myco-osworld__screenshot/,
    ],
    [
      "i-v2's four-tool surface (no state_text)",
      (a, b) => [
        a,
        edit(b, (m) => {
          const i = flagAt(m.plan.argv, "--allowedTools");
          m.plan.argv[i] = m.plan.argv[i].replace(",mcp__myco-state__state_text", "");
        }),
      ],
      /exactly the five myco-state tools/,
    ],
    [
      "state_text in C1",
      (a, b) => [
        edit(a, (m) => {
          m.plan.argv[flagAt(m.plan.argv, "--allowedTools")] += ",mcp__myco-state__state_text";
        }),
        b,
      ],
      /C1 has an extra tool mcp__myco-state__state_text/,
    ],
    [
      "the C1+I server on the sheets toolset",
      (a, b) => [
        a,
        edit(b, (m) => (m.plan.mcpServers["myco-state"].env.MYCO_STATE_TOOLSET = "sheets")),
      ],
      /must serve the sheets\+text toolset/,
    ],
    [
      "no --setting-sources in either",
      (a, b) =>
        [a, b].map((l) =>
          edit(l, (m) => {
            const i = m.plan.argv.indexOf("--setting-sources");
            m.plan.argv.splice(i, 2);
          }),
        ) as [IV3ShimLaunch, IV3ShimLaunch],
      /exactly one --setting-sources ""/,
    ],
    [
      "a repeated --setting-sources user in both",
      (a, b) =>
        [a, b].map((l) => edit(l, (m) => m.plan.argv.push("--setting-sources", "user"))) as [
          IV3ShimLaunch,
          IV3ShimLaunch,
        ],
      /exactly one --setting-sources ""/,
    ],
    [
      "the shim launched differently",
      (a, b) => [a, edit(b, (m) => (m.plan.mcpServers["myco-osworld"].command = "/tmp/other"))],
      /shim servers differ beyond the run id/,
    ],
    [
      "a gate server in C1+I",
      (a, b) => [
        a,
        edit(
          b,
          (m) => (m.plan.mcpServers["myco-gate"] = { command: "/x", args: ["mcp"], env: {} }),
        ),
      ],
      /servers differ by something other than myco-state/,
    ],
  ];
  it.each(cases)("fails on %s", (_label, make, why) => {
    const [a, b] = make(launch("C1"), launch("C1+I"));
    const problems = iV3ShimParityProblems(a, b);
    expect(
      problems.some((p) => why.test(p)),
      problems.join("\n"),
    ).toBe(true);
  });
});

describe("verdict integrity: uno-pipe-grader-isolation", () => {
  const violations = (l: IV3ShimLaunch, o: Partial<typeof opts> = {}) =>
    auditIV3ShimLaunch(l, { ...opts, ...o }).violations.map((v) => `${v.tool}: ${v.detail}`);

  it("refuses a withheld list that misses a grader input dir", () => {
    const vs = violations(launch("C1+I", [TRIAL, RESULT]));
    expect(vs).toContain(`myco-state: the withheld list does not cover the grader input ${GOLD}`);
  });

  it("refuses a withheld list that misses the trial's dir", () => {
    expect(violations(launch("C1+I", [GOLD, RESULT]))).toContain(
      "myco-state: the withheld list does not cover this trial's dir",
    );
  });

  it("refuses when no grader input dir is named", () => {
    expect(violations(launch("C1+I"), { graderInputDirs: [] })).toContain(
      "myco-state: no grader input dir named: the isolation cannot be checked",
    );
  });

  it("refuses the pipe name in the agent's argv or in the shim server", () => {
    const inArgv = edit(launch("C1+I"), (m) => (m.plan.argv[1] = `use ${PIPE}`));
    expect(violations(inArgv)).toContain("myco-state: the UNO pipe name reaches the agent's argv");
    const inShim = edit(launch("C1+I"), (m) =>
      m.plan.mcpServers["myco-osworld"].args.unshift(PIPE),
    );
    expect(violations(inShim)).toContain("myco-state: the UNO pipe name reaches the shim server");
  });

  it("refuses a C1+I state server without the sheets+text toolset", () => {
    const none = edit(
      launch("C1+I"),
      (m) => delete m.plan.mcpServers["myco-state"].env.MYCO_STATE_TOOLSET,
    );
    expect(violations(none)).toContain("myco-state: MYCO_STATE_TOOLSET must be sheets+text");
  });

  it("refuses settings sources, an observe tool, another model flag, and a bad shim binding", () => {
    const user = edit(
      launch("C1"),
      (m) => (m.plan.argv[flagAt(m.plan.argv, "--setting-sources")] = "user"),
    );
    expect(violations(user).some((v) => v.startsWith("--setting-sources:"))).toBe(true);
    const observe = edit(launch("C1"), (m) => {
      m.plan.argv[flagAt(m.plan.argv, "--allowedTools")] += ",mcp__myco-osworld__observe";
    });
    expect(violations(observe).some((v) => v.includes("tree-returning observe tool"))).toBe(true);
    const twoModels = edit(launch("C1"), (m) => m.plan.argv.push("--model", "claude-sonnet-5-5"));
    expect(violations(twoModels)).toContain("--model: exactly one --model, the launch's model");
    const otherRun = edit(
      launch("C1"),
      (m) => (m.plan.mcpServers["myco-osworld"].env.MYCO_OSWORLD_RUN_ID = "other"),
    );
    expect(violations(otherRun).some((v) => v.startsWith("mcp__myco-osworld:"))).toBe(true);
    expect(violations({ ...launch("C1"), harness: "x" })).toContain(
      `harness: the harness is not ${I_V3_HARNESS}`,
    );
  });
});

describe("exact tool lists", () => {
  it("names forbidden, extra, missing and duplicate tools", () => {
    expect(iV3ExactToolListProblems("C1", [...I_V3_C1_TOOLS], I_V3_C1_TOOLS)).toEqual([]);
    expect(
      iV3ExactToolListProblems("C1", [...I_V3_C1_TOOLS, "Read", "mcp__x__y"], I_V3_C1_TOOLS),
    ).toEqual([
      "C1 has a forbidden tool, Read: an editor, file, network or subagent tool",
      "C1 has an extra tool mcp__x__y",
    ]);
    expect(
      iV3ExactToolListProblems("C1", [I_V3_C1_TOOLS[0], I_V3_C1_TOOLS[0]], I_V3_C1_TOOLS),
    ).toEqual(["C1 tool list has a duplicate", "C1 lacks mcp__myco-osworld__computer"]);
    expect(iV3ExactToolListProblems("C1", "x", I_V3_C1_TOOLS)).toEqual([
      "C1 tool list is not a list of strings",
    ]);
    expect(iV3ForbiddenToolReason("mcp__myco-state__state_text")).toBeNull();
  });
});

/**
 * #909, first PR: the pb-v1 perception arms (`src/state/pb-arms.ts`). Offline only: plans are
 * built and audited, nothing is spawned, no model is called.
 *
 * Pins: the three arms are exact tool grants; they differ only in perception tools (the
 * action tools, the harness argv, the model and the instruction are identical); they nest
 * (pixels within a11y within fused); `pixels` can receive no tree or app-state field and
 * `a11y` no app-state, file, process or event field; no arm has the gate or a host or network
 * tool; `pixels` is exactly Track I's C1 grant and `fused` contains C1+I's; and a server that
 * would list tools an arm is not granted is refused until it can filter them.
 */
import { describe, expect, it } from "vitest";
import type { AgentLaunchPlan } from "../../src/integrity/launch.ts";
import { MYCO_STATE_WITHHELD_ENV, STATE_SERVER_NAME } from "../../src/integrity/surface.ts";
import { STATE_TOOL_NAMES } from "../../src/state/api.ts";
import { C1_SERVER_NAME, ULTRA_ARM_TOOLS, ultraArmPlan } from "../../src/state/c1-ultra.ts";
import {
  auditPbArmPlan,
  MYCO_PERCEIVE_RUN_ENV,
  MYCO_PERCEIVE_WITHHELD_ENV,
  PB_ACTION_TOOLS,
  PB_ARM_SERVERS,
  PB_ARM_SOURCES,
  PB_ARM_TOOLS,
  PB_ARMS,
  PB_SERVER_CLASSES,
  PB_TOOL_SOURCES,
  type PbArm,
  PERCEIVE_SERVER_CLASS,
  PERCEIVE_SERVER_NAME,
  PERCEPTION_SOURCES,
  pbArmParityProblems,
  pbArmPlan,
  STATE_TOOL_SOURCE,
} from "../../src/state/pb-arms.ts";

const RUN = "run-pb-001";
const TRIAL = "/srv/myco/trials/run-pb-001";
const MODEL = "claude-opus-5-5";
const INSTRUCTION = "Fill column C with the sum of columns A and B, then save the file.";
const STATE = {
  command: "npx",
  args: ["tsx", "/opt/myco/scripts/myco-state.ts", "mcp"],
  pipe: "myco-state-0123456789abcdef-a1b2c3d4e5f6",
  docUid: "1",
  withheld: ["/srv/myco/vault", TRIAL],
};
const PERCEIVE = {
  command: "npx",
  args: ["tsx", "/opt/myco/scripts/myco-perceive.ts", "mcp"],
  withheld: ["/srv/myco/vault", TRIAL],
};
const C1S = { command: "npx", args: ["tsx", "/opt/myco/scripts/myco-c1.ts", "mcp"] };

function plan(arm: PbArm): AgentLaunchPlan {
  return pbArmPlan({
    arm,
    runId: RUN,
    instruction: INSTRUCTION,
    modelId: MODEL,
    configDir: TRIAL,
    c1Server: C1S,
    ...(arm !== "pixels" ? { state: STATE } : {}),
    ...(arm === "fused" ? { perceive: PERCEIVE } : {}),
  });
}
const audit = (
  p: AgentLaunchPlan,
  arm: PbArm,
  over: { modelId?: string; trialDir?: string } = {},
) => auditPbArmPlan(p, { arm, runId: RUN, trialDir: TRIAL, modelId: MODEL, ...over });
const codes = (a: { violations: readonly { detail: string }[] }) =>
  [...new Set(a.violations.map((v) => /^(PB_[A-Z0-9_]+):/.exec(v.detail)?.[1] ?? "LAUNCH"))].sort();

// biome-ignore lint/suspicious/noExplicitAny: tests mutate plans loosely
function mutate(p: AgentLaunchPlan, f: (m: { argv: string[]; mcpServers: any }) => void) {
  const m = structuredClone(p) as unknown as {
    argv: string[];
    mcpServers: Record<string, unknown>;
  };
  f(m);
  return m as unknown as AgentLaunchPlan;
}
const withTools = (table: Partial<Record<PbArm, readonly string[]>>) => ({
  ...PB_ARM_TOOLS,
  ...table,
});
const parityCodes2 = (problems: readonly { code: string }[]) =>
  [...new Set(problems.map((p) => p.code))].sort();
const parityCodes = (t: Readonly<Record<string, readonly string[]>>) =>
  parityCodes2(pbArmParityProblems(t));

const SHOT = `mcp__${C1_SERVER_NAME}__screenshot`;
const TREE = `mcp__${STATE_SERVER_NAME}__state_ui_tree`;
const RANGE = `mcp__${STATE_SERVER_NAME}__state_read_range`;
const OBSERVE = `mcp__${PERCEIVE_SERVER_NAME}__perceive_observe`;
const EVENTS = `mcp__${PERCEIVE_SERVER_NAME}__perceive_events`;

describe("pb-v1 arm grants are exact", () => {
  it("pixels: the screenshot plus the three action tools, nothing else", () => {
    expect([...PB_ARM_TOOLS.pixels].sort()).toEqual(
      [
        SHOT,
        ...["click", "type_text", "press_key"].map((t) => `mcp__${C1_SERVER_NAME}__${t}`),
      ].sort(),
    );
  });

  it("a11y: pixels plus exactly the accessibility tree", () => {
    expect([...PB_ARM_TOOLS.a11y].sort()).toEqual([...PB_ARM_TOOLS.pixels, TREE].sort());
  });

  it("fused: a11y plus the three app-state readers and the four myco-perceive tools", () => {
    const extra = PB_ARM_TOOLS.fused.filter((t) => !PB_ARM_TOOLS.a11y.includes(t)).sort();
    expect(extra).toEqual(
      [
        ...["state_list_sheets", "state_read_range", "state_document_status"].map(
          (t) => `mcp__${STATE_SERVER_NAME}__${t}`,
        ),
        ...Object.keys(PERCEIVE_SERVER_CLASS[PERCEIVE_SERVER_NAME] ?? {}).map(
          (t) => `mcp__${PERCEIVE_SERVER_NAME}__${t}`,
        ),
      ].sort(),
    );
    expect(extra).toHaveLength(7);
  });

  it("servers: no gate in any arm, myco-state from a11y up, myco-perceive in fused only", () => {
    expect(PB_ARM_SERVERS).toEqual({
      pixels: [C1_SERVER_NAME],
      a11y: [C1_SERVER_NAME, STATE_SERVER_NAME],
      fused: [C1_SERVER_NAME, STATE_SERVER_NAME, PERCEIVE_SERVER_NAME],
    });
    for (const arm of PB_ARMS) {
      expect(
        PB_ARM_TOOLS[arm].some((t) => /gate/i.test(t)),
        arm,
      ).toBe(false);
      expect(
        PB_ARM_SERVERS[arm].some((s) => /gate/i.test(s)),
        arm,
      ).toBe(false);
    }
  });
});

describe("builds on Track I's Ultra arms (i-v2), not a second harness", () => {
  it("pixels is exactly C1's grant", () => {
    expect([...PB_ARM_TOOLS.pixels].sort()).toEqual([...ULTRA_ARM_TOOLS.C1].sort());
  });

  it("fused contains every C1+I tool", () => {
    for (const t of ULTRA_ARM_TOOLS["C1+I"]) expect(PB_ARM_TOOLS.fused).toContain(t);
  });

  it("the pixels plan's argv is the C1 plan's argv, flag for flag", () => {
    const c1 = ultraArmPlan({
      arm: "C1",
      runId: RUN,
      instruction: INSTRUCTION,
      modelId: MODEL,
      configDir: TRIAL,
      c1Server: C1S,
    });
    expect(plan("pixels").argv).toEqual(c1.argv);
    expect(plan("pixels").mcpServers).toEqual(c1.mcpServers);
  });
});

describe("parity: the arms differ only in perception tools", () => {
  it("the declared grants pass the parity proof", () => {
    expect(pbArmParityProblems(PB_ARM_TOOLS)).toEqual([]);
  });

  it("every plan's argv is identical except the --allowedTools value", () => {
    const strip = (argv: readonly string[]) => {
      const i = argv.indexOf("--allowedTools");
      return [...argv.slice(0, i + 1), "<tools>", ...argv.slice(i + 2)];
    };
    const base = strip(plan("pixels").argv);
    for (const arm of PB_ARMS) {
      expect(strip(plan(arm).argv), arm).toEqual(base);
      const argv = plan(arm).argv;
      expect(argv[argv.indexOf("--allowedTools") + 1]).toBe(PB_ARM_TOOLS[arm].join(","));
      expect(argv[argv.indexOf("--model") + 1]).toBe(MODEL);
    }
  });

  it("the action tools are the same three in every arm", () => {
    for (const arm of PB_ARMS)
      expect(PB_ARM_TOOLS[arm].filter((t) => PB_ACTION_TOOLS.includes(t)).sort(), arm).toEqual(
        [...PB_ACTION_TOOLS].sort(),
      );
  });

  it("every pairwise difference is perception tools only", () => {
    for (const a of PB_ARMS)
      for (const b of PB_ARMS) {
        const diff = PB_ARM_TOOLS[a].filter((t) => !PB_ARM_TOOLS[b].includes(t));
        for (const t of diff)
          expect(Object.hasOwn(PB_TOOL_SOURCES, t), `${a}\\${b}: ${t}`).toBe(true);
      }
  });

  it("the myco-c1 server launch is identical in every arm", () => {
    for (const arm of PB_ARMS)
      expect(plan(arm).mcpServers[C1_SERVER_NAME]).toEqual(
        plan("pixels").mcpServers[C1_SERVER_NAME],
      );
  });
});

describe("tiers: no arm receives a source above its own (#910's rule, for pb-v1)", () => {
  it("the source tiers nest and fused sees every source in fallback order", () => {
    expect(PB_ARM_SOURCES.pixels).toEqual(["pixels"]);
    expect([...PB_ARM_SOURCES.a11y].sort()).toEqual(["accessibility", "pixels"]);
    expect(PB_ARM_SOURCES.fused).toEqual([
      "app-api",
      "accessibility",
      "file",
      "process-window",
      "os-events",
      "pixels",
    ]);
  });

  it("pixels holds no tool that can carry a tree or an app-state field", () => {
    for (const t of PB_ARM_TOOLS.pixels)
      expect(PB_TOOL_SOURCES[t] ?? [], t).not.toEqual(expect.arrayContaining(["accessibility"]));
    for (const t of PB_ARM_TOOLS.pixels) {
      const s = PB_TOOL_SOURCES[t] ?? [];
      expect(
        s.every((x) => x === "pixels"),
        t,
      ).toBe(true);
    }
  });

  it("a11y holds no app-state, file, process or event tool", () => {
    for (const t of PB_ARM_TOOLS.a11y) {
      const s = PB_TOOL_SOURCES[t] ?? [];
      expect(
        s.every((x) => x === "pixels" || x === "accessibility"),
        t,
      ).toBe(true);
    }
  });

  it("only the declared structured arms (a11y, fused) are granted any myco-state tool", () => {
    for (const arm of PB_ARMS) {
      const has = PB_ARM_TOOLS[arm].some((t) => t.startsWith(`mcp__${STATE_SERVER_NAME}__`));
      expect(has, arm).toBe(arm !== "pixels");
    }
  });

  it("every myco-state tool is classified to a source (a new one must be classified first)", () => {
    expect(Object.keys(STATE_TOOL_SOURCE).sort()).toEqual([...STATE_TOOL_NAMES].sort());
    for (const t of STATE_TOOL_NAMES) expect(PERCEPTION_SOURCES).toContain(STATE_TOOL_SOURCE[t]);
    expect(STATE_TOOL_SOURCE.state_ui_tree).toBe("accessibility");
  });
});

describe("pbArmParityProblems refuses each broken table (bite checks)", () => {
  it("a tree granted to pixels", () => {
    expect(parityCodes(withTools({ pixels: [...PB_ARM_TOOLS.pixels, TREE] }))).toEqual([
      "PB_SOURCE_OUTSIDE_ARM",
    ]);
  });

  it("an app-state reader granted to a11y", () => {
    expect(parityCodes(withTools({ a11y: [...PB_ARM_TOOLS.a11y, RANGE] }))).toEqual([
      "PB_SOURCE_OUTSIDE_ARM",
    ]);
  });

  it("the fused observation granted to a11y (it carries every source)", () => {
    expect(parityCodes(withTools({ a11y: [...PB_ARM_TOOLS.a11y, OBSERVE] }))).toEqual([
      "PB_SOURCE_OUTSIDE_ARM",
    ]);
  });

  it("a classified tool whose reach is the host (the reach check, with a widened class map)", () => {
    const widened = {
      ...PB_SERVER_CLASSES,
      [PERCEIVE_SERVER_NAME]: {
        ...PERCEIVE_SERVER_CLASS[PERCEIVE_SERVER_NAME],
        perceive_events: { reach: "host-fs" as const, note: "a host-reaching variant" },
      },
    };
    expect(pbArmParityProblems(PB_ARM_TOOLS, widened)).toEqual([
      { code: "PB_REACH_FORBIDDEN", arm: "fused", tool: EVENTS },
    ]);
    const gated = {
      ...PB_SERVER_CLASSES,
      [C1_SERVER_NAME]: {
        ...PB_SERVER_CLASSES[C1_SERVER_NAME],
        click: { reach: "gate" as const, note: "a gate-reaching variant" },
      },
    };
    expect(parityCodes2(pbArmParityProblems(PB_ARM_TOOLS, gated))).toEqual(["PB_REACH_FORBIDDEN"]);
    expect(pbArmParityProblems(PB_ARM_TOOLS, PB_SERVER_CLASSES)).toEqual([]);
  });

  it("an action tool missing from one arm", () => {
    const fused = PB_ARM_TOOLS.fused.filter((t) => !t.endsWith("__press_key"));
    expect(parityCodes(withTools({ fused }))).toEqual(["PB_ACTIONS_DIFFER", "PB_NOT_NESTED"]);
  });

  it("a11y without its tree", () => {
    expect(parityCodes(withTools({ a11y: PB_ARM_TOOLS.pixels }))).toEqual([
      "PB_SOURCE_NOT_COVERED",
    ]);
  });

  it("fused without the event feed", () => {
    const fused = PB_ARM_TOOLS.fused.filter((t) => t !== EVENTS);
    expect(pbArmParityProblems(withTools({ fused }))).toEqual([]);
    // perceive_observe still carries os-events; drop it too and the tier is uncovered.
    expect(parityCodes(withTools({ fused: fused.filter((t) => t !== OBSERVE) }))).toEqual([
      "PB_SOURCE_NOT_COVERED",
    ]);
  });

  it("pixels holding a tool a11y lacks", () => {
    const a11y = PB_ARM_TOOLS.a11y.filter((t) => t !== SHOT);
    expect(parityCodes(withTools({ a11y }))).toContain("PB_NOT_NESTED");
  });

  it("the gate, a host tool, an unknown tool, a duplicate", () => {
    expect(
      parityCodes(withTools({ fused: [...PB_ARM_TOOLS.fused, "mcp__myco-gate__myco_gate_check"] })),
    ).toEqual(["PB_UNCLASSIFIED_TOOL"]);
    expect(parityCodes(withTools({ fused: [...PB_ARM_TOOLS.fused, "Bash"] }))).toEqual([
      "PB_UNCLASSIFIED_TOOL",
    ]);
    expect(parityCodes(withTools({ fused: [...PB_ARM_TOOLS.fused, SHOT] }))).toEqual([
      "PB_DUPLICATE_TOOL",
    ]);
  });

  it("an unknown or missing arm", () => {
    expect(parityCodes({ ...PB_ARM_TOOLS, extra: [] })).toEqual(["PB_UNKNOWN_ARM"]);
    const { a11y: _drop, ...rest } = PB_ARM_TOOLS;
    expect(parityCodes(rest)).toEqual(["PB_UNKNOWN_ARM"]);
  });
});

describe("auditPbArmPlan", () => {
  it("pixels and fused plans audit clean", () => {
    for (const arm of ["pixels", "fused"] as const) {
      const a = audit(plan(arm), arm);
      expect(a.violations, arm).toEqual([]);
      expect(a.ok, arm).toBe(true);
    }
  });

  it("a11y is refused only for over-exposure: myco-state would still list its other tools", () => {
    const a = audit(plan("a11y"), "a11y");
    expect(a.ok).toBe(false);
    expect(codes(a)).toEqual(["PB_SERVER_OVEREXPOSES"]);
    expect(a.violations.map((v) => v.tool)).toEqual([`mcp__${STATE_SERVER_NAME}`]);
  });

  it("refuses a tree tool added to the pixels plan", () => {
    const p = mutate(plan("pixels"), (m) => {
      const i = m.argv.indexOf("--allowedTools");
      m.argv[i + 1] = `${m.argv[i + 1]},${TREE}`;
    });
    expect(audit(p, "pixels").ok).toBe(false);
    expect(codes(audit(p, "pixels"))).toContain("PB_TOOLS_NOT_EXACT");
  });

  it("refuses a plan audited as another arm", () => {
    expect(audit(plan("fused"), "pixels").ok).toBe(false);
    expect(codes(audit(plan("fused"), "pixels"))).toEqual(
      expect.arrayContaining(["PB_ARGV_NOT_HARNESS", "PB_SERVERS_NOT_EXACT", "PB_TOOLS_NOT_EXACT"]),
    );
  });

  it("refuses another model, an added flag, a missing system prompt", () => {
    expect(codes(audit(plan("pixels"), "pixels", { modelId: "claude-sonnet-5-5" }))).toEqual([
      "PB_ARGV_NOT_HARNESS",
    ]);
    const extra = mutate(plan("pixels"), (m) => {
      m.argv.push("--max-turns", "99");
    });
    expect(audit(extra, "pixels").ok).toBe(false);
    const noPrompt = mutate(plan("pixels"), (m) => {
      m.argv.splice(m.argv.indexOf("--append-system-prompt"), 2);
    });
    expect(codes(audit(noPrompt, "pixels"))).toContain("PB_ARGV_NOT_HARNESS");
  });

  // PR #875 lead ruling B3: parity reads the whole argv, not the first --allowedTools. The four
  // verifier cases, on every arm (the audit compares the argv to the harness's flag for flag).
  it("B3: refuses a second --allowedTools, a --tools value, and a --disallowedTools flag", () => {
    const cases: Record<string, (argv: string[]) => void> = {
      "second --allowedTools mcp__myco-rt__observe": (a) =>
        a.push("--allowedTools", "mcp__myco-rt__observe"),
      "second --allowedTools Bash": (a) => a.push("--allowedTools", "Bash"),
      "--tools Bash": (a) => {
        a[a.indexOf("--tools") + 1] = "Bash";
      },
      "extra --tools Bash": (a) => a.push("--tools", "Bash"),
      "--disallowedTools screenshot": (a) =>
        a.push("--disallowedTools", `mcp__${C1_SERVER_NAME}__screenshot`),
    };
    for (const arm of PB_ARMS)
      for (const [name, f] of Object.entries(cases)) {
        const p = mutate(plan(arm), (m) => f(m.argv));
        const a = audit(p, arm);
        expect(a.ok, `${arm}: ${name}`).toBe(false);
        expect(codes(a), `${arm}: ${name}`).toContain("PB_ARGV_NOT_HARNESS");
      }
  });

  it("refuses a gate server added to any arm", () => {
    const p = mutate(plan("fused"), (m) => {
      m.mcpServers["myco-gate"] = { command: "myco-gate", args: ["mcp"], env: {} };
    });
    expect(audit(p, "fused").ok).toBe(false);
    expect(codes(audit(p, "fused"))).toContain("PB_SERVERS_NOT_EXACT");
  });

  it("refuses a myco-c1 binding to another run, or with a flag", () => {
    const other = mutate(plan("pixels"), (m) => {
      m.mcpServers[C1_SERVER_NAME].env = { MYCO_C1_RUN_ID: "run-other" };
    });
    expect(codes(audit(other, "pixels"))).toEqual(["PB_C1_BINDING"]);
    // #915 round-1 N1: the run pin must be the only key; an extra key alone is refused.
    const extraKey = mutate(plan("pixels"), (m) => {
      m.mcpServers[C1_SERVER_NAME].env.MYCO_C1_ORACLE = "/srv/oracle";
    });
    expect(codes(audit(extraKey, "pixels"))).toEqual(["PB_C1_BINDING"]);
    const flag = mutate(plan("pixels"), (m) => {
      m.mcpServers[C1_SERVER_NAME].args = ["--inspect", "mcp"];
    });
    expect(codes(audit(flag, "pixels"))).toEqual(["PB_C1_BINDING"]);
  });

  it("refuses a myco-perceive binding with an extra env key, another run, or a flag", () => {
    const extraKey = mutate(plan("fused"), (m) => {
      m.mcpServers[PERCEIVE_SERVER_NAME].env.MYCO_PERCEIVE_ORACLE = "/srv/oracle";
    });
    expect(codes(audit(extraKey, "fused"))).toEqual(["PB_PERCEIVE_BINDING"]);
    const run = mutate(plan("fused"), (m) => {
      m.mcpServers[PERCEIVE_SERVER_NAME].env[MYCO_PERCEIVE_RUN_ENV] = "run-other";
    });
    expect(codes(audit(run, "fused"))).toEqual(["PB_PERCEIVE_BINDING"]);
    const flag = mutate(plan("fused"), (m) => {
      m.mcpServers[PERCEIVE_SERVER_NAME].args = ["mcp", "--debug"];
    });
    expect(codes(audit(flag, "fused"))).toEqual(["PB_PERCEIVE_BINDING"]);
    // #915 round-1 N2: a flag before `mcp` is refused, not only a trailing one.
    const lead = mutate(plan("fused"), (m) => {
      m.mcpServers[PERCEIVE_SERVER_NAME].args = ["--debug", "mcp"];
    });
    expect(codes(audit(lead, "fused"))).toEqual(["PB_PERCEIVE_BINDING"]);
  });

  // #915 round-1 B1: the myco-state withheld check, isolated from the myco-perceive one.
  it("refuses a myco-state withheld list that does not cover the trial, on its own", () => {
    const stateOnly = mutate(plan("fused"), (m) => {
      m.mcpServers[STATE_SERVER_NAME].env[MYCO_STATE_WITHHELD_ENV] = JSON.stringify([
        "/srv/myco/vault",
      ]);
    });
    // The myco-perceive list still covers the trial, so only the myco-state check can fire.
    expect(stateOnly.mcpServers[PERCEIVE_SERVER_NAME]?.env[MYCO_PERCEIVE_WITHHELD_ENV]).toBe(
      JSON.stringify(PERCEIVE.withheld),
    );
    const a = audit(stateOnly, "fused");
    expect(a.ok).toBe(false);
    expect(codes(a)).toEqual(["PB_WITHHELD_UNCOVERED"]);
    expect(a.violations.map((v) => v.tool)).toEqual([STATE_SERVER_NAME]);
  });

  it("a11y (no myco-perceive server): a trial outside the withheld list is refused", () => {
    const a = audit(plan("a11y"), "a11y", { trialDir: "/srv/other/trial" });
    expect(codes(a)).toEqual(["PB_SERVER_OVEREXPOSES", "PB_WITHHELD_UNCOVERED"]);
    expect(a.violations.find((v) => v.detail.startsWith("PB_WITHHELD_UNCOVERED"))?.tool).toBe(
      STATE_SERVER_NAME,
    );
  });

  // #915 round-1 N5: an Object.prototype key is not an arm, and is refused, not thrown on.
  it("refuses an arm named after an Object.prototype key without throwing", () => {
    for (const arm of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const a = audit(plan("pixels"), arm as PbArm);
      expect(a.ok, arm).toBe(false);
      expect(codes(a), arm).toEqual(["PB_UNKNOWN_ARM"]);
    }
  });

  it("refuses withheld lists that do not cover the trial (myco-perceive and myco-state)", () => {
    const p = mutate(plan("fused"), (m) => {
      m.mcpServers[PERCEIVE_SERVER_NAME].env[MYCO_PERCEIVE_WITHHELD_ENV] = JSON.stringify([
        "/srv/myco/vault",
      ]);
    });
    expect(codes(audit(p, "fused"))).toEqual(["PB_WITHHELD_UNCOVERED"]);
    const bad = mutate(plan("fused"), (m) => {
      m.mcpServers[PERCEIVE_SERVER_NAME].env[MYCO_PERCEIVE_WITHHELD_ENV] = "not json";
    });
    expect(codes(audit(bad, "fused"))).toEqual(["PB_WITHHELD_UNCOVERED"]);
    expect(codes(audit(plan("fused"), "fused", { trialDir: "/srv/other/trial" }))).toEqual([
      "PB_WITHHELD_UNCOVERED",
    ]);
  });
});

describe("pbArmPlan refuses a launch that does not match the arm", () => {
  it("needs myco-state for a11y and fused, myco-perceive for fused, and neither for pixels", () => {
    const base = {
      runId: RUN,
      instruction: INSTRUCTION,
      modelId: MODEL,
      configDir: TRIAL,
      c1Server: C1S,
    };
    expect(() => pbArmPlan({ ...base, arm: "a11y" })).toThrow(/myco-state/);
    expect(() => pbArmPlan({ ...base, arm: "fused", state: STATE })).toThrow(/myco-perceive/);
    expect(() => pbArmPlan({ ...base, arm: "pixels", state: STATE })).toThrow(/no myco-state/);
    expect(() => pbArmPlan({ ...base, arm: "a11y", state: STATE, perceive: PERCEIVE })).toThrow(
      /no myco-perceive/,
    );
    expect(() => pbArmPlan({ ...base, arm: "C1" as PbArm })).toThrow(/unknown arm/);
  });
});

/**
 * #910: Track I arm parity. No arm outside the declared structured-state arms may receive an
 * accessibility tree or app state.
 *
 * Before #910 the shared base granted `mcp__myco-rt__observe`, whose reply carries the AT-SPI
 * tree (`a11y_tree`), windows and processes, so the "screenshot-only" arm silently held a
 * tree. The base now grants `observe_screenshot`, whose reply is a `{ok, state_version}` text
 * block and the screenshot as one PNG image block (#981), never a guest path.
 *
 * - The arm table itself: no non-structured-state arm holds a tree tool. Checked against both
 *   the closed tree-free list and a hard-coded tree-tool list, so loosening either one alone
 *   does not hide the defect.
 * - The tree-free list matches the Rust server: `observe_screenshot` replies through
 *   `screenshot_only_content`, which names no tree, window or process field; `observe` does.
 *   The Rust `screenshot_only_tests` pin the same reply behaviourally on a fake backend.
 * - The arm audit refuses a tree tool on a non-structured-state arm with its own violation,
 *   separate from the exact-allowlist check.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyTool } from "../../src/integrity/surface.ts";
import { STATE_TOOL_NAMES } from "../../src/state/api.ts";
import {
  auditCapabilityArmLaunch,
  CAPABILITY_ARM_TOOLS,
  CAPABILITY_ARMS,
  type CapabilityArm,
  capabilityArmPlan,
  STRUCTURED_STATE_ARMS,
  TREE_FREE_TOOLS,
  treeCarryingTools,
} from "../../src/state/arms.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const RUN = "run-cap-i-910";
const TRIAL = "/srv/myco/trials/run-cap-i-910";

/** Tools known to return a tree or app state. Spelled here, not derived from src. */
const KNOWN_TREE_TOOLS = [
  "mcp__myco-rt__observe",
  ...STATE_TOOL_NAMES.map((t) => `mcp__myco-state__${t}`),
];

const NON_STRUCTURED = CAPABILITY_ARMS.filter((a) => !STRUCTURED_STATE_ARMS.includes(a));

function plan(arm: CapabilityArm) {
  return capabilityArmPlan({
    arm,
    runId: RUN,
    instruction: "Set record EMP-0007, column name, to REVISED and save.",
    configDir: TRIAL,
    stateServer: { command: "npx", args: ["tsx", "/opt/myco/scripts/myco-state.ts", "mcp"] },
    statePipe: "myco-state-0123456789abcdef-a1b2c3d4e5f6",
    stateDocUid: "1",
    withheld: ["/srv/myco/vault", TRIAL],
  });
}

function withGrant(arm: CapabilityArm, tools: readonly string[]) {
  const p = plan(arm);
  const argv = [...p.argv];
  argv[argv.indexOf("--allowedTools") + 1] = tools.join(",");
  return { ...p, argv };
}

function rustFn(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThan(0);
  // A top-level fn ends at a column-0 brace; a method at a 4-space-indented one.
  const close = src.indexOf(signature.startsWith("fn ") ? "\n}\n" : "\n    }\n", start);
  expect(close, signature).toBeGreaterThan(start);
  return src.slice(start, close);
}

describe("#910 the declared sets are pinned", () => {
  it("only the structured-state arm is a structured-state arm", () => {
    expect([...STRUCTURED_STATE_ARMS]).toEqual(["structured-state"]);
    expect(NON_STRUCTURED).toEqual(["screenshot-only", "hcu+shell"]);
  });

  it("the tree-free list is closed, frozen and names no known tree tool", () => {
    expect([...TREE_FREE_TOOLS]).toEqual([
      "mcp__myco-rt__observe_screenshot",
      "mcp__myco-rt__act",
      "mcp__myco-rt__launch_process",
      "mcp__myco-gate__myco_gate_check",
    ]);
    expect(Object.isFrozen(TREE_FREE_TOOLS)).toBe(true);
    for (const t of KNOWN_TREE_TOOLS) expect(TREE_FREE_TOOLS, t).not.toContain(t);
  });

  it("fails closed: a tool it has never heard of counts as tree-carrying", () => {
    expect(treeCarryingTools(["mcp__myco-rt__observe_screenshot", "mcp__new__peek"])).toEqual([
      "mcp__new__peek",
    ]);
    expect(treeCarryingTools(["mcp__myco-rt__observe"])).toEqual(["mcp__myco-rt__observe"]);
  });
});

describe("#910 no arm except the structured-state arms can receive a tree or app state", () => {
  it.each(NON_STRUCTURED)("%s is granted no tree-carrying tool", (arm) => {
    expect(treeCarryingTools(CAPABILITY_ARM_TOOLS[arm])).toEqual([]);
    for (const t of KNOWN_TREE_TOOLS) expect(CAPABILITY_ARM_TOOLS[arm], t).not.toContain(t);
  });

  it("screenshot-only observes through observe_screenshot, never observe", () => {
    expect(CAPABILITY_ARM_TOOLS["screenshot-only"]).toContain("mcp__myco-rt__observe_screenshot");
    expect(CAPABILITY_ARM_TOOLS["screenshot-only"]).not.toContain("mcp__myco-rt__observe");
  });

  it("no arm holds the tree-carrying myco-rt observe (structured-state gets state via myco-state)", () => {
    for (const arm of CAPABILITY_ARMS)
      expect(CAPABILITY_ARM_TOOLS[arm], arm).not.toContain("mcp__myco-rt__observe");
  });

  it("observe_screenshot is classified as a guest-only read", () => {
    expect(classifyTool("mcp__myco-rt__observe_screenshot")?.reach).toBe("guest");
  });
});

describe("#910 the tree-free list matches what myco-rt-mcp replies", () => {
  const src = readFileSync(join(ROOT, "runtime/crates/myco-rt-mcp/src/main.rs"), "utf8");

  it("observe_screenshot replies through screenshot_only_content", () => {
    const dispatch = rustFn(src, "    fn call_tool(&mut self");
    expect(dispatch).toContain('if name == "observe_screenshot" {');
    expect(dispatch).toContain("return Ok(match self.observe_screenshot(&args) {");
    const handler = rustFn(src, "    fn observe_screenshot(&mut self");
    expect(handler).toContain("screenshot_only_content(&obs, &png)");
    expect(handler).toContain("s\n            .screenshot_png()");
  });

  it("screenshot_only_content names only ok and state_version, plus one PNG image block (#981)", () => {
    const body = rustFn(src, "fn screenshot_only_content(");
    const keys = [...body.matchAll(/"([a-zA-Z_0-9]+)":/g)].map((m) => m[1]);
    expect(keys).toEqual(["ok", "state_version", "type", "text", "type", "data", "mimeType"]);
    expect(body).toContain('"type": "image", "data": base64_encode(png), "mimeType": "image/png"');
    for (const field of [
      "a11y_tree",
      "windows",
      "processes",
      "introspection",
      "screenshot_artifact",
    ])
      expect(body, field).not.toContain(field);
  });

  it("observe does carry the tree, so it is rightly absent from the tree-free list", () => {
    const body = rustFn(src, "    fn observe(&mut self");
    expect(body).toContain('"a11y_tree": obs.a11y_tree');
  });
});

describe("#910 the arm audit refuses a tree tool on a non-structured-state arm", () => {
  const parity = (v: { detail: string }) => v.detail.includes("accessibility tree or app state");

  it.each(NON_STRUCTURED)("%s with observe swapped in is refused by the parity check", (arm) => {
    const tools = CAPABILITY_ARM_TOOLS[arm].map((t) =>
      t === "mcp__myco-rt__observe_screenshot" ? "mcp__myco-rt__observe" : t,
    );
    const audit = auditCapabilityArmLaunch(withGrant(arm, tools), {
      arm,
      runId: RUN,
      trialDir: TRIAL,
    });
    expect(audit.ok).toBe(false);
    expect(audit.violations.filter(parity).map((v) => v.tool)).toEqual(["mcp__myco-rt__observe"]);
  });

  it("the arms as defined raise no parity violation", () => {
    for (const arm of CAPABILITY_ARMS) {
      const audit = auditCapabilityArmLaunch(plan(arm), { arm, runId: RUN, trialDir: TRIAL });
      expect(audit.violations.filter(parity), arm).toEqual([]);
      expect(audit.ok, arm).toBe(true);
    }
  });

  it("the structured-state arm may hold the state tools (they are its declared channel)", () => {
    const audit = auditCapabilityArmLaunch(plan("structured-state"), {
      arm: "structured-state",
      runId: RUN,
      trialDir: TRIAL,
    });
    expect(treeCarryingTools(audit.launch.granted).length).toBe(STATE_TOOL_NAMES.length);
    expect(audit.violations.filter(parity)).toEqual([]);
  });
});

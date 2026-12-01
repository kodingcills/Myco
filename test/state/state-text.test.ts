/**
 * Capability track I, i-v3 (GitHub #942): `state_text`, the fifth `myco-state` tool, and the
 * toolset binding that serves it only to i-v3 launches. Hermetic (no LibreOffice; the
 * real-Writer part is test/linux/writer-state-e2e.test.ts).
 *
 * - The parser: optional bounded `from` and `maxBlocks`, nothing else, codes only.
 * - Toolsets: the default `sheets` server is exactly what it was before `state_text` existed
 *   (four tools, the same instructions, `state_text` an unknown tool that never reaches the
 *   backend); a `sheets+text` server lists and serves five.
 * - The server's re-checks of whatever the backend returns: both document-wide flags are
 *   mandatory and withhold when true; every block is rebuilt from its known fields within the
 *   caps; withheld strings (exact and separator-insensitive) withhold; other path-like text is
 *   scrubbed and flagged.
 * - The CLI and the launch audit: a toolset outside the two is refused; the grant and the
 *   server's toolset must agree.
 */
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { type AgentLaunchPlan, auditAgentLaunch } from "../../src/integrity/launch.ts";
import {
  MYCO_STATE_ENV_KEYS,
  MYCO_STATE_TOOLSET_ENV,
  MYCO_STATE_TOOLSETS,
  STATE_SERVER_CLASS,
} from "../../src/integrity/surface.ts";
import { LIVE_STATE_NOTICE, STATE_TOOL_NAMES } from "../../src/state/api.ts";
import { capabilityArmPlan } from "../../src/state/arms.ts";
import { main, STATE_ENV } from "../../src/state/cli.ts";
import {
  createStateService,
  handleStateLine,
  STATE_INSTRUCTIONS,
  stateInstructions,
  stateToolDefinitions,
} from "../../src/state/server.ts";
import {
  ALL_STATE_TOOL_NAMES,
  parseTextRequest,
  STATE_TEXT_TOOL,
  STATE_TOOLSETS,
  stateToolsetFrom,
  TEXT_CAPS,
  type TextBlock,
} from "../../src/state/text-api.ts";
import { type FakeDoc, fakeBackend, rawBackend, throwingBackend } from "./fake-backend.ts";

// biome-ignore lint/suspicious/noExplicitAny: replies are read loosely in tests
type Json = any;

const WITHHELD = ["/srv/myco/trials/run-w-001", "/srv/osworld/cache/gold"];

const blocks = (): TextBlock[] => [
  {
    index: 0,
    kind: "paragraph",
    style: "Heading 1",
    outlineLevel: 1,
    alignment: "center",
    text: "Quarterly report",
  },
  {
    index: 1,
    kind: "paragraph",
    style: "Text body",
    outlineLevel: 0,
    alignment: "left",
    text: "Revenue grew.",
  },
  {
    index: 2,
    kind: "table",
    name: "Table1",
    rows: 1,
    columns: 2,
    cells: [
      { ref: "A1", text: "North" },
      { ref: "B1", text: "42" },
    ],
    cellsOmitted: 0,
  },
];

const writerDoc = (over: Partial<NonNullable<FakeDoc["text"]>> = {}): FakeDoc => ({
  sheets: [],
  modified: false,
  text: { blocks: blocks(), ...over },
});

const textService = (doc: FakeDoc = writerDoc()) =>
  createStateService({ backend: fakeBackend(doc), toolset: "sheets+text", withheld: WITHHELD });

/** A raw backend reply for `state_text` with `from` 0 and the given blocks. */
const rawText = (b: unknown[], extra: Record<string, unknown> = {}) =>
  createStateService({
    backend: rawBackend({
      blockCount: b.length,
      from: 0,
      blocks: b,
      truncated: false,
      ...extra,
    }),
    toolset: "sheets+text",
    withheld: WITHHELD,
  });

describe("parseTextRequest", () => {
  it("defaults, and accepts the bounds", () => {
    expect(parseTextRequest(undefined)).toEqual({
      ok: true,
      value: { tool: "state_text", from: 0, maxBlocks: TEXT_CAPS.defaultBlocks },
    });
    expect(parseTextRequest({ from: TEXT_CAPS.maxFrom, maxBlocks: TEXT_CAPS.maxBlocks })).toEqual({
      ok: true,
      value: { tool: "state_text", from: TEXT_CAPS.maxFrom, maxBlocks: TEXT_CAPS.maxBlocks },
    });
    expect(parseTextRequest({ maxBlocks: 1 })).toMatchObject({ ok: true, value: { maxBlocks: 1 } });
  });

  it.each([
    [{ from: -1 }, "LIMIT_OUT_OF_RANGE"],
    [{ from: TEXT_CAPS.maxFrom + 1 }, "LIMIT_OUT_OF_RANGE"],
    [{ maxBlocks: 0 }, "LIMIT_OUT_OF_RANGE"],
    [{ maxBlocks: TEXT_CAPS.maxBlocks + 1 }, "LIMIT_OUT_OF_RANGE"],
    [{ from: 1.5 }, "INVALID_REQUEST"],
    [{ maxBlocks: "3" }, "INVALID_REQUEST"],
    [{ path: "/srv/osworld/cache/gold/x.docx" }, "UNKNOWN_FIELD"],
    [{ runId: "run-b" }, "UNKNOWN_FIELD"],
    [{ document: 2 }, "UNKNOWN_FIELD"],
    [[], "INVALID_REQUEST"],
    ["from", "INVALID_REQUEST"],
    [null, "INVALID_REQUEST"],
  ])("refuses %j with %s", (args, code) => {
    expect(parseTextRequest(args)).toEqual({ ok: false, code });
  });
});

describe("toolsets", () => {
  it("the binding: absent is sheets, a known name is itself, anything else is null", () => {
    expect(stateToolsetFrom(undefined)).toBe("sheets");
    expect(stateToolsetFrom("sheets")).toBe("sheets");
    expect(stateToolsetFrom("sheets+text")).toBe("sheets+text");
    for (const bad of ["", "text", "SHEETS", "sheets+text ", "sheets,text", "all", "toString"])
      expect(stateToolsetFrom(bad), bad).toBeNull();
  });

  it("sheets is exactly the four Calc tools; sheets+text adds state_text last", () => {
    expect(STATE_TOOLSETS.sheets).toEqual(STATE_TOOL_NAMES);
    expect(STATE_TOOLSETS["sheets+text"]).toEqual([...STATE_TOOL_NAMES, STATE_TEXT_TOOL]);
    expect(ALL_STATE_TOOL_NAMES).toEqual(STATE_TOOLSETS["sheets+text"]);
  });

  it("the launch audit spells the same table (no state module imports integrity code)", () => {
    expect(MYCO_STATE_TOOLSETS).toEqual(STATE_TOOLSETS);
    expect(MYCO_STATE_TOOLSET_ENV).toBe(STATE_ENV.toolset);
    expect(MYCO_STATE_ENV_KEYS).toContain(STATE_ENV.toolset);
    for (const t of ALL_STATE_TOOL_NAMES)
      expect(STATE_SERVER_CLASS["myco-state"]?.[t]?.reach, t).toBe("app-state");
  });

  it("a sheets server is what it was: four tools, the same instructions", async () => {
    const service = createStateService({ backend: fakeBackend(writerDoc()) });
    expect(service.toolset).toBe("sheets");
    expect(stateToolDefinitions().map((t: Json) => t.name)).toEqual(STATE_TOOL_NAMES);
    expect(stateToolDefinitions("sheets")).toEqual(stateToolDefinitions());
    expect(stateInstructions()).toBe(STATE_INSTRUCTIONS);
    const list = JSON.parse(
      (await handleStateLine(service, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')) ?? "",
    );
    expect(list.result.tools.map((t: Json) => t.name)).toEqual(STATE_TOOL_NAMES);
    const init = JSON.parse(
      (await handleStateLine(service, '{"jsonrpc":"2.0","id":2,"method":"initialize"}')) ?? "",
    );
    expect(init.result.instructions).toBe(STATE_INSTRUCTIONS);
  });

  it("a sheets server refuses state_text as an unknown tool and never calls the backend", async () => {
    const backend = fakeBackend(writerDoc());
    const service = createStateService({ backend, withheld: WITHHELD });
    expect(await service.call(STATE_TEXT_TOOL, {})).toEqual({
      api: "myco.state/v1",
      ok: false,
      tool: null,
      code: "UNKNOWN_TOOL",
    });
    const wire = JSON.parse(
      (await handleStateLine(
        service,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "state_text", arguments: {} },
        }),
      )) ?? "",
    );
    expect(wire.error).toEqual({ code: -32602, message: "unknown tool" });
    expect(backend.calls).toEqual([]);
  });

  it("a sheets+text server lists five tools, with the text instructions", async () => {
    const service = textService();
    const list = JSON.parse(
      (await handleStateLine(service, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')) ?? "",
    );
    const tools = list.result.tools as Json[];
    expect(tools.map((t) => t.name)).toEqual([...STATE_TOOL_NAMES, "state_text"]);
    const text = tools.find((t) => t.name === "state_text");
    expect(text.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(text.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(text.inputSchema.properties).sort()).toEqual(["from", "maxBlocks"]);
    const init = JSON.parse(
      (await handleStateLine(service, '{"jsonrpc":"2.0","id":2,"method":"initialize"}')) ?? "",
    );
    expect(init.result.instructions).toBe(stateInstructions("sheets+text"));
    expect(init.result.instructions.startsWith(STATE_INSTRUCTIONS)).toBe(true);
    expect(init.result.instructions).toContain("state_text");
  });

  it("an unknown toolset fails closed at construction", () => {
    expect(() =>
      createStateService({ backend: fakeBackend(writerDoc()), toolset: "all" as never }),
    ).toThrow(/unknown toolset/);
  });
});

describe("state_text replies", () => {
  it("returns the body blocks with the live-state notice", async () => {
    const reply: Json = await textService().call("state_text", {});
    expect(reply).toMatchObject({
      ok: true,
      tool: "state_text",
      backend: "fake",
      notice: LIVE_STATE_NOTICE,
    });
    expect(reply.data).toEqual({ blockCount: 3, from: 0, truncated: false, blocks: blocks() });
  });

  it("pages through the body", async () => {
    const reply: Json = await textService().call("state_text", { from: 1, maxBlocks: 1 });
    expect(reply.data).toEqual({
      blockCount: 3,
      from: 1,
      truncated: true,
      blocks: [blocks()[1]],
    });
    const past: Json = await textService().call("state_text", { from: 9 });
    expect(past.data).toEqual({ blockCount: 3, from: 9, truncated: false, blocks: [] });
  });

  it("a spreadsheet has no text body: DOCUMENT_UNAVAILABLE", async () => {
    const calc: FakeDoc = { sheets: [{ name: "s", rows: [["1"]] }], modified: false };
    expect(await textService(calc).call("state_text", {})).toMatchObject({
      ok: false,
      code: "DOCUMENT_UNAVAILABLE",
    });
  });

  it("withholds while a field shows the document's location or runs code (layer 1)", async () => {
    expect(await textService(writerDoc({ pathFields: true })).call("state_text", {})).toMatchObject(
      { ok: false, code: "OUTPUT_WITHHELD" },
    );
  });

  it("withholds while the document pulls content from outside (linked section, DDE, database)", async () => {
    expect(await textService(writerDoc({ foreign: true })).call("state_text", {})).toMatchObject({
      ok: false,
      code: "OUTPUT_WITHHELD",
    });
  });

  it("refuses a reply missing either document-wide flag (fail closed)", async () => {
    const body = { blockCount: 0, from: 0, blocks: [], truncated: false };
    for (const opts of [{ omitFlag: true }, { omitForeignFlag: true }]) {
      const service = createStateService({
        backend: rawBackend(body, opts),
        toolset: "sheets+text",
      });
      expect(await service.call("state_text", {}), JSON.stringify(opts)).toMatchObject({
        ok: false,
        code: "BACKEND_ERROR",
      });
    }
  });

  it("withholds a grader input path, as written or separator-swapped (layers 2 and 3)", async () => {
    const leak = (text: string) =>
      rawText([
        {
          index: 0,
          kind: "paragraph",
          style: "Standard",
          outlineLevel: 0,
          alignment: "left",
          text,
        },
      ]).call("state_text", {});
    expect(await leak("see /srv/osworld/cache/gold/report-gold.docx")).toMatchObject({
      ok: false,
      code: "OUTPUT_WITHHELD",
    });
    expect(await leak("srv|osworld|cache|gold")).toMatchObject({
      ok: false,
      code: "OUTPUT_WITHHELD",
    });
    const inCell = rawText([
      {
        index: 0,
        kind: "table",
        name: "T",
        rows: 1,
        columns: 1,
        cells: [{ ref: "A1", text: "/srv/myco/trials/run-w-001/agent/x.docx" }],
        cellsOmitted: 0,
      },
    ]);
    expect(await inCell.call("state_text", {})).toMatchObject({
      ok: false,
      code: "OUTPUT_WITHHELD",
    });
  });

  it("scrubs other path-like text and flags the block (layer 4)", async () => {
    const reply: Json = await rawText([
      {
        index: 0,
        kind: "paragraph",
        style: "Standard",
        outlineLevel: 0,
        alignment: "left",
        text: "saved at /home/someone/Documents/x.docx",
      },
      {
        index: 1,
        kind: "table",
        name: "T",
        rows: 1,
        columns: 1,
        cells: [{ ref: "A1", text: "file:///tmp/other.odt" }],
        cellsOmitted: 0,
      },
    ]).call("state_text", {});
    expect(reply.ok).toBe(true);
    expect(reply.data.blocks[0]).toMatchObject({ text: "saved at [path]", pathScrubbed: true });
    expect(reply.data.blocks[1].cells[0]).toEqual({
      ref: "A1",
      text: "[path]",
      pathScrubbed: true,
    });
  });

  it("drops fields the backend added that the contract does not name", async () => {
    const reply: Json = await rawText([
      {
        index: 0,
        kind: "paragraph",
        style: "Standard",
        outlineLevel: 0,
        alignment: "left",
        text: "ok",
        url: "x",
      },
    ]).call("state_text", {});
    expect(reply.data.blocks[0]).toEqual({
      index: 0,
      kind: "paragraph",
      style: "Standard",
      outlineLevel: 0,
      alignment: "left",
      text: "ok",
    });
  });

  const para = (over: Record<string, unknown> = {}) => ({
    index: 0,
    kind: "paragraph",
    style: "Standard",
    outlineLevel: 0,
    alignment: "left",
    text: "x",
    ...over,
  });
  const table = (over: Record<string, unknown> = {}) => ({
    index: 0,
    kind: "table",
    name: "T",
    rows: 1,
    columns: 1,
    cells: [{ ref: "A1", text: "x" }],
    cellsOmitted: 0,
    ...over,
  });
  it.each([
    ["a block out of sequence", [para({ index: 1 })], {}],
    ["an unknown block kind", [para({ kind: "frame" })], {}],
    ["an unknown alignment", [para({ alignment: "middle" })], {}],
    ["an outline level past 10", [para({ outlineLevel: 11 })], {}],
    ["a negative outline level", [para({ outlineLevel: -1 })], {}],
    ["text over the cap", [para({ text: "y".repeat(TEXT_CAPS.maxTextChars + 1) })], {}],
    ["a style name over the cap", [para({ style: "s".repeat(TEXT_CAPS.maxNameChars + 1) })], {}],
    ["a truncated flag that is not true", [para({ truncated: false })], {}],
    [
      "too many table cells",
      [table({ cells: Array(TEXT_CAPS.maxTableCells + 1).fill({ ref: "A1", text: "" }) })],
      {},
    ],
    ["a cell ref that is not a cell name", [table({ cells: [{ ref: "../x", text: "" }] })], {}],
    ["a negative row count", [table({ rows: -1 })], {}],
    ["a fractional cellsOmitted", [table({ cellsOmitted: 0.5 })], {}],
    ["a from that is not the request's", [para()], { from: 1 }],
    ["more blocks than the document has", [para()], { blockCount: 0 }],
    ["a truncated flag that contradicts the count", [para()], { blockCount: 2, truncated: false }],
    ["blocks that are not a list", "x" as unknown as unknown[], {}],
  ])("refuses %s (BACKEND_ERROR)", async (_label, b, extra) => {
    expect(await rawText(b as unknown[], extra).call("state_text", {})).toMatchObject({
      ok: false,
      code: "BACKEND_ERROR",
    });
  });

  it("refuses more blocks than asked for", async () => {
    const two = [para(), para({ index: 1 })];
    expect(await rawText(two).call("state_text", { maxBlocks: 1 })).toMatchObject({
      ok: false,
      code: "BACKEND_ERROR",
    });
  });

  it("a backend that throws gives BACKEND_ERROR and no text of the error", async () => {
    const seen: string[] = [];
    const service = createStateService({
      backend: throwingBackend("ENOENT /srv/osworld/cache/gold/report-gold.docx"),
      toolset: "sheets+text",
      onDiagnostic: (e) => seen.push(e.detail),
    });
    const reply = await service.call("state_text", {});
    expect(reply).toMatchObject({ ok: false, code: "BACKEND_ERROR" });
    expect(JSON.stringify(reply)).not.toContain("/srv");
    expect(seen.join("")).toContain("ENOENT");
  });
});

function sink(): Writable & { text: () => string } {
  let buf = "";
  const w = new Writable({
    write(chunk, _enc, cb) {
      buf += String(chunk);
      cb();
    },
  }) as Writable & { text: () => string };
  w.text = () => buf;
  return w;
}

describe("the CLI's toolset binding", () => {
  const good = {
    MYCO_STATE_RUN_ID: "run-w-001",
    MYCO_STATE_UNO_PIPE: "myco-state-0123456789abcdef-a1b2c3d4e5f6",
    MYCO_STATE_DOC_UID: "1",
    MYCO_STATE_WITHHELD: JSON.stringify(WITHHELD),
  };
  const run = async (env: Record<string, string>) => {
    const stdin = new PassThrough();
    stdin.end();
    const stderr = sink();
    return { code: await main(["mcp"], { stdin, stdout: sink(), stderr, env }), err: stderr };
  };

  it("serves with no toolset, sheets, or sheets+text", async () => {
    expect((await run(good)).code).toBe(0);
    expect((await run({ ...good, MYCO_STATE_TOOLSET: "sheets" })).code).toBe(0);
    expect((await run({ ...good, MYCO_STATE_TOOLSET: "sheets+text" })).code).toBe(0);
  });

  it.each(["", "text", "all", "sheets+text+ui"])("refuses toolset %j (exit 2)", async (t) => {
    const r = await run({ ...good, MYCO_STATE_TOOLSET: t });
    expect(r.code).toBe(2);
    expect(r.err.text()).toContain("toolset");
  });
});

describe("the launch audit: grant and toolset agree", () => {
  const RUN = "run-cap-i-001";
  const CONFIG = "/srv/myco/trials/run-cap-i-001";
  const base = (): AgentLaunchPlan =>
    capabilityArmPlan({
      arm: "structured-state",
      runId: RUN,
      instruction: "Edit and save.",
      configDir: CONFIG,
      stateServer: { command: "npx", args: ["tsx", "/opt/myco/scripts/myco-state.ts", "mcp"] },
      statePipe: "myco-state-0123456789abcdef-a1b2c3d4e5f6",
      stateDocUid: "1",
      withheld: [CONFIG],
    });
  const edit = (change: (m: { argv: string[]; mcpServers: Record<string, Json> }) => void) => {
    const m = JSON.parse(JSON.stringify(base()));
    change(m);
    return m as AgentLaunchPlan;
  };
  const grant = (m: { argv: string[] }, extra: string) => {
    const i = m.argv.indexOf("--allowedTools") + 1;
    m.argv[i] = `${m.argv[i]},${extra}`;
  };
  const audit = (p: AgentLaunchPlan) =>
    auditAgentLaunch(p, { runId: RUN, extraServers: STATE_SERVER_CLASS }).violations.map(
      (v) => `${v.tool}: ${v.detail}`,
    );
  const gateFree = (vs: string[]) => vs.filter((v) => !v.includes("myco-gate"));

  it("the default (no toolset key) structured-state launch is unaffected", () => {
    expect(gateFree(audit(base()))).toEqual(gateFree(audit(base())));
    expect(gateFree(audit(base())).filter((v) => /toolset|state_text/.test(v))).toEqual([]);
  });

  it("refuses a grant of state_text the server does not serve", () => {
    const vs = audit(edit((m) => grant(m, "mcp__myco-state__state_text")));
    expect(vs.some((v) => v.startsWith("mcp__myco-state__state_text: granted, but"))).toBe(true);
    const sheets = edit((m) => {
      grant(m, "mcp__myco-state__state_text");
      m.mcpServers["myco-state"].env.MYCO_STATE_TOOLSET = "sheets";
    });
    expect(audit(sheets).some((v) => v.includes("granted, but"))).toBe(true);
  });

  it("refuses a server that serves state_text the launch does not grant", () => {
    const vs = audit(
      edit((m) => {
        m.mcpServers["myco-state"].env.MYCO_STATE_TOOLSET = "sheets+text";
      }),
    );
    expect(vs.some((v) => v.startsWith("mcp__myco-state__state_text: served"))).toBe(true);
  });

  it("accepts sheets+text with state_text granted", () => {
    const vs = audit(
      edit((m) => {
        grant(m, "mcp__myco-state__state_text");
        m.mcpServers["myco-state"].env.MYCO_STATE_TOOLSET = "sheets+text";
      }),
    );
    expect(vs.filter((v) => /toolset|state_text/i.test(v))).toEqual([]);
  });

  it.each(["", "text", "all", "sheets+text "])("refuses an unknown toolset %j", (t) => {
    const vs = audit(
      edit((m) => {
        m.mcpServers["myco-state"].env.MYCO_STATE_TOOLSET = t;
      }),
    );
    expect(vs.some((v) => v.includes("is not a myco-state toolset"))).toBe(true);
  });
});

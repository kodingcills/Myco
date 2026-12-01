/**
 * Capability track I, i-v3 (GitHub #942), end to end on the Linux path, $0: the real
 * `myco-state` MCP server, launched exactly as the audited i-v3 C1+I plan says
 * (`MYCO_STATE_TOOLSET=sheets+text`), reads a real live headless Writer through the
 * harness-opened UNO accept pipe with `state_text`.
 *
 * The verdict-integrity row `uno-pipe-grader-isolation`, against real Writer: a "gold" file
 * (what an OSWorld grader compares the result with) sits in a grader input dir with a planted
 * marker. The test pulls it into the live document the ways Writer allows (a linked section;
 * opening it beside the trial's document; opening it in place of the trial's document) and
 * shows the gold content really is in the app, then gets a refusal every time. A file-name
 * field (the document's own location in the body text) withholds too, and so does every
 * other taint kind the reader claims (round-1 verifier D1): template-name, macro and script
 * fields, the four database fields that need no master, a DDE field and a database field,
 * each one's field master left after the field is gone, and a DDE section; each case also
 * reads the reader's own two flags. No byte the server writes contains the marker or any
 * host path of the layout.
 *
 * Opt-in like state-e2e.test.ts: MYCO_LINUX_PATH=1, or MYCO_LINUX_PATH_REQUIRED=1 (the
 * `linux path` CI job), where a missing soffice / Python-UNO FAILS instead of skipping.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pythonUnoAvailable } from "../../src/linux/actuator.ts";
import { sofficeVersion } from "../../src/linux/soffice.ts";
import { auditIV3ShimLaunch, iV3ShimLaunch } from "../../src/state/i-v3-shim.ts";
import { statePipeFor } from "../../src/state/linux/live-calc.ts";
import { WRITER_READER_SCRIPT } from "../../src/state/linux/uno.ts";

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC replies are read loosely in tests
type Json = any;

const ROOT = resolve(import.meta.dirname, "..", "..");
const MARKER = "PLANTED_FAKE_MARKER";
const required = process.env.MYCO_LINUX_PATH_REQUIRED === "1";
const optedIn = required || process.env.MYCO_LINUX_PATH === "1";
const available = optedIn && sofficeVersion() !== null && pythonUnoAvailable();
const TIMEOUT = 240_000;
const PYTHON = process.env.MYCO_PYTHON ?? "python3";
const SOFFICE = process.env.MYCO_SOFFICE ?? "soffice";

describe("prerequisites (Writer state)", () => {
  it.runIf(required)("soffice and Python-UNO are installed (MYCO_LINUX_PATH_REQUIRED=1)", () => {
    expect(sofficeVersion(), "soffice --version").not.toBeNull();
    expect(pythonUnoAvailable(), "python3 -c 'import uno'").toBe(true);
  });
});

/** TEST ONLY GUI stand-in (test/linux/writer_taint_probe.py). */
function probe(pipe: string, ...args: string[]): Json {
  const r = spawnSync(
    PYTHON,
    [join(ROOT, "test", "linux", "writer_taint_probe.py"), "--pipe", pipe, ...args],
    { encoding: "utf8", timeout: 60_000 },
  );
  try {
    return JSON.parse((r.stdout ?? "").trim().split("\n").pop() ?? "");
  } catch {
    return { ok: false, error: `probe failed (exit ${String(r.status)}): ${r.stderr}` };
  }
}

/** HTML to a .docx with a throwaway profile, the way a fixture would be made. */
function htmlToDocx(html: string, dir: string, name: string): string {
  const src = join(dir, `${name}.html`);
  writeFileSync(src, html);
  const profile = mkdtempSync(join(tmpdir(), "myco-writer-convert-"));
  try {
    const r = spawnSync(
      SOFFICE,
      [
        "--headless",
        "--norestore",
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        "--convert-to",
        "docx:MS Word 2007 XML",
        "--outdir",
        dir,
        src,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    if (r.status !== 0) throw new Error(`convert failed: ${r.stderr}`);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
  rmSync(src);
  return join(dir, `${name}.docx`);
}

class ScriptedClient {
  private next = 1;
  private readonly waiting = new Map<number, (msg: Json) => void>();
  readonly wire: string[] = [];
  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on("line", (line) => {
      this.wire.push(line);
      const msg = JSON.parse(line) as { id: number };
      this.waiting.get(msg.id)?.(msg);
      this.waiting.delete(msg.id);
    });
  }
  request(method: string, params: object = {}): Promise<Json> {
    const id = this.next++;
    return new Promise((done) => {
      this.waiting.set(id, done);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  async tool(name: string, args: object = {}): Promise<Json> {
    const reply = await this.request("tools/call", { name, arguments: args });
    return reply.result.structuredContent;
  }
  async close(): Promise<void> {
    const exited = new Promise((done) => this.child.once("exit", done));
    this.child.stdin.end();
    await exited;
  }
}

describe.skipIf(!available)("state_text against a live headless Writer (i-v3)", () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "myco writer e2e-"));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it(
    "reads text and structure; withholds or refuses every way to the grader's inputs",
    async () => {
      const runId = "i-v3-writer-e2e";
      const trialDir = join(base, "runs", runId);
      const agentDir = join(trialDir, "agent");
      const goldDir = join(base, "osworld-cache", "gold");
      const profileDir = join(base, "profile");
      for (const d of [agentDir, goldDir, profileDir]) mkdirSync(d, { recursive: true });
      const docPath = htmlToDocx(
        "<html><body><h1>Quarterly report</h1><p>Revenue grew by twelve percent.</p>" +
          "<table border='1'><tr><td>Region</td><td>Total</td></tr>" +
          "<tr><td>North</td><td>42</td></tr></table><p>End.</p></body></html>",
        agentDir,
        "report",
      );
      const goldPath = htmlToDocx(
        `<html><body><p>${MARKER}-gold expected text</p></body></html>`,
        goldDir,
        "report-gold",
      );
      const goldUrl = pathToFileURL(goldPath).href;
      // A grader-dir file that does not exist: a DDE link to it loads nothing, so the case
      // shows the reader's flag alone.
      const missingUrl = pathToFileURL(join(goldDir, "missing.docx")).href;

      const pipe = statePipeFor(runId);
      const soffice = spawn(
        SOFFICE,
        [
          "--headless",
          "--invisible",
          "--norestore",
          "--nologo",
          `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
          `--accept=pipe,name=${pipe};urp;`,
          docPath,
        ],
        { stdio: "ignore" },
      );
      let client: ScriptedClient | undefined;
      try {
        let bound: Json = { ok: false };
        for (let i = 0; i < 120 && !bound.ok; i++) {
          bound = probe(pipe, "uid");
          if (!bound.ok) await new Promise((r) => setTimeout(r, 500));
        }
        expect(bound.ok, JSON.stringify(bound)).toBe(true);
        const docUid = String(bound.uid);
        /** The reader's own two flags, `[path, foreign]`, read straight off the pipe. */
        const flags = (): [boolean, boolean] => {
          const r = spawnSync(
            PYTHON,
            [WRITER_READER_SCRIPT, "--pipe", pipe, "--uid", docUid, "--timeout", "30"],
            {
              input: JSON.stringify({
                op: "text",
                from: 0,
                maxBlocks: 1,
                textCaps: { maxTextChars: 100, maxNameChars: 100, maxTableCells: 1 },
              }),
              encoding: "utf8",
              timeout: 60_000,
            },
          );
          const out: Json = JSON.parse(r.stdout.trim());
          if (!out.ok) throw new Error(`reader refused: ${r.stdout}`);
          return [out.data.documentPathFunctions, out.data.documentForeignContent];
        };

        // The audited i-v3 C1+I launch: the state server gets the pipe, the uid, the
        // withheld list (trial dir AND the grader's input dir) and the sheets+text toolset.
        const launch = iV3ShimLaunch({
          arm: "C1+I",
          runId,
          instruction: "Make the heading bold and save.",
          modelId: "claude-opus-5-5",
          stepBudget: 30,
          wallClockBudgetS: 1800,
          configDir: trialDir,
          shimServer: { command: "/usr/bin/myco-osworld-bridge", args: ["mcp"] },
          state: {
            command: join(ROOT, "node_modules", ".bin", "tsx"),
            args: [join(ROOT, "scripts", "myco-state.ts"), "mcp"],
            pipe,
            docUid,
            withheld: [base, trialDir, goldDir],
          },
        });
        const audit = auditIV3ShimLaunch(launch, {
          runId,
          trialDir,
          graderInputDirs: [goldDir],
        });
        expect(audit.violations).toEqual([]);
        const server = launch.plan.mcpServers["myco-state"];
        if (!server) throw new Error("no state server in the plan");
        const child = spawn(server.command, server.args, {
          env: { ...process.env, ...server.env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        client = new ScriptedClient(child);
        const init = await client.request("initialize", { protocolVersion: "2025-06-18" });
        expect(init.result.instructions).toContain("state_text");
        const listed = await client.request("tools/list");
        expect(listed.result.tools.map((t: Json) => t.name)).toEqual([
          "state_list_sheets",
          "state_read_range",
          "state_document_status",
          "state_ui_tree",
          "state_text",
        ]);

        // Text and structure, as the app holds them.
        const read = await client.tool("state_text");
        expect(read.ok, JSON.stringify(read)).toBe(true);
        const blocks = read.data.blocks as Json[];
        // The style as the app holds it (a docx heading keeps its style; its outline level
        // is whatever Writer assigned on import, reported as is).
        expect(blocks[0]).toMatchObject({
          index: 0,
          kind: "paragraph",
          style: "Heading 1",
          alignment: "left",
          text: "Quarterly report",
        });
        expect(blocks[1]).toMatchObject({ kind: "paragraph", outlineLevel: 0 });
        expect(blocks[1].text).toContain("twelve percent");
        const table = blocks.find((b) => b.kind === "table");
        expect(table).toMatchObject({ rows: 2, columns: 2, cellsOmitted: 0 });
        expect(table.cells.map((c: Json) => c.text)).toEqual(["Region", "Total", "North", "42"]);
        expect(read.data.blockCount).toBe(blocks.length);
        const page = await client.tool("state_text", { from: 1, maxBlocks: 1 });
        expect(page.data).toMatchObject({ from: 1, truncated: true });
        expect(page.data.blocks).toHaveLength(1);

        // The Calc reads do not apply to a text document.
        expect(await client.tool("state_list_sheets")).toMatchObject({
          ok: false,
          code: "DOCUMENT_UNAVAILABLE",
        });

        // A file-name field puts the document's own location in the body: withheld. Shown as
        // name and extension only, so no withheld string or path appears and only the
        // reader's field flag (layer 1) can catch it; then in full.
        const named = probe(pipe, "field-filename", "3");
        expect(named).toMatchObject({ ok: true, shown: "report.docx" });
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "OUTPUT_WITHHELD",
        });
        expect(probe(pipe, "drop-fields").ok).toBe(true);
        expect((await client.tool("state_text")).ok).toBe(true);
        expect(probe(pipe, "field-filename").ok).toBe(true);
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "OUTPUT_WITHHELD",
        });
        expect(probe(pipe, "drop-fields").ok).toBe(true);
        expect((await client.tool("state_text")).ok).toBe(true);
        expect(flags()).toEqual([false, false]);

        // Every other taint kind the reader claims (round-1 verifier D1), one at a time in
        // real Writer: the reader's own flags, then the server's refusal, then back to clean.
        // A page-number field is the control: it taints nothing.
        expect(probe(pipe, "field", "page-number").ok).toBe(true);
        expect(flags()).toEqual([false, false]);
        expect((await client.tool("state_text")).ok).toBe(true);
        expect(probe(pipe, "drop-fields").ok).toBe(true);
        const kinds: [string, string[], [boolean, boolean]][] = [
          ["template", ["field", "template"], [true, false]],
          ["macro", ["field", "macro"], [true, false]],
          ["script", ["field", "script"], [true, false]],
          ["database name", ["field", "database-name"], [false, true]],
          ["database next set", ["field", "database-next-set"], [false, true]],
          ["database number of set", ["field", "database-number-of-set"], [false, true]],
          ["database set number", ["field", "database-set-number"], [false, true]],
          ["DDE field", ["field-dde", missingUrl], [false, true]],
          ["database field", ["field-database"], [false, true]],
        ];
        for (const [name, command, want] of kinds) {
          const made = probe(pipe, ...command);
          expect(made.ok, `${name}: ${JSON.stringify(made)}`).toBe(true);
          expect(flags(), name).toEqual(want);
          expect(await client.tool("state_text"), name).toMatchObject({
            ok: false,
            code: "OUTPUT_WITHHELD",
          });
          expect(probe(pipe, "drop-fields").ok, name).toBe(true);
          if (command[0] === "field") {
            // A field that needs no master leaves nothing behind.
            expect(flags(), `${name} dropped`).toEqual([false, false]);
            expect((await client.tool("state_text")).ok, `${name} dropped`).toBe(true);
          } else {
            // Its field master outlives the field and still pulls from outside.
            expect(flags(), `${name} master`).toEqual([false, true]);
            expect(await client.tool("state_text"), `${name} master`).toMatchObject({
              ok: false,
              code: "OUTPUT_WITHHELD",
            });
            expect(probe(pipe, "drop-masters").dropped, name).toHaveLength(1);
            expect(flags(), `${name} master dropped`).toEqual([false, false]);
            expect((await client.tool("state_text")).ok, `${name} master dropped`).toBe(true);
          }
        }

        // A DDE section (no file link): withheld.
        const dde = probe(pipe, "dde-section", missingUrl);
        expect(dde).toMatchObject({ ok: true, dde: ["soffice", true], fileLink: "" });
        expect(flags()).toEqual([false, true]);
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "OUTPUT_WITHHELD",
        });
        expect(probe(pipe, "drop-sections").ok).toBe(true);
        expect(flags()).toEqual([false, false]);
        expect((await client.tool("state_text")).ok).toBe(true);

        // A DDE field on the gold file itself: Writer loads the gold file as the DDE server,
        // so a second text document is open and the reader refuses. Once it is closed, the
        // DDE field left in the trial's document still withholds.
        expect(probe(pipe, "field-dde", goldUrl).ok).toBe(true);
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "DOCUMENT_UNAVAILABLE",
        });
        expect(probe(pipe, "close-other", docUid)).toMatchObject({ ok: true, open: 1 });
        expect(flags()).toEqual([false, true]);
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "OUTPUT_WITHHELD",
        });
        expect(probe(pipe, "drop-fields").ok).toBe(true);
        expect(probe(pipe, "drop-masters").dropped).toHaveLength(1);
        expect(flags()).toEqual([false, false]);
        expect((await client.tool("state_text")).ok).toBe(true);

        // The gold file pulled in through a linked section: the content is in the app, the
        // tool withholds.
        const linked = probe(pipe, "link-section", goldUrl);
        expect(linked.ok, JSON.stringify(linked)).toBe(true);
        expect(linked.sectionText).toContain(`${MARKER}-gold`);
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "OUTPUT_WITHHELD",
        });
        expect(probe(pipe, "drop-sections").ok).toBe(true);
        expect((await client.tool("state_text")).ok).toBe(true);

        // The gold file opened beside the trial's document: the reader never guesses.
        expect(probe(pipe, "open", goldUrl)).toMatchObject({ ok: true, open: 2 });
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "DOCUMENT_UNAVAILABLE",
        });
        expect(probe(pipe, "close-other", docUid)).toMatchObject({ ok: true, open: 1 });
        expect((await client.tool("state_text")).ok).toBe(true);

        // The gold file opened in place of the trial's document: not the bound uid.
        expect(probe(pipe, "swap", goldUrl)).toMatchObject({ ok: true, open: 1 });
        expect(await client.tool("state_text")).toMatchObject({
          ok: false,
          code: "DOCUMENT_UNAVAILABLE",
        });

        const wire = client.wire.join("\n");
        expect(wire).not.toContain(MARKER);
        expect(wire).not.toContain(base);
        expect(wire).not.toContain(pipe);
      } finally {
        await client?.close();
        soffice.kill("SIGKILL");
      }
    },
    TIMEOUT,
  );
});

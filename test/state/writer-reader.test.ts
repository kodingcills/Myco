/**
 * Capability track I, i-v3 (GitHub #942), PR #994 round-1 verifier D1 (BLOCKING) and N2:
 * the Writer reader's taint kinds, pinned without a real Writer.
 *
 * `scripts/linux/writer_state.py` reports two document-wide taints, and the server withholds
 * `state_text` while either is true (test/state/state-text.test.ts):
 *
 *  - `documentPathFunctions`: a file-name, template-name, macro or script field;
 *  - `documentForeignContent`: a DDE or database field (`Database`, `DatabaseName`,
 *    `DatabaseNextSet`, `DatabaseNumberOfSet`, `DatabaseSetNumber`), a DDE or database field
 *    master (kept after its fields are gone), or a linked or DDE section.
 *
 * Each kind is checked here on its own against a stand-in UNO document, so dropping any one
 * kind from the reader fails a named case. The same kinds run against a real headless
 * Writer in test/linux/writer-state-e2e.test.ts.
 */
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// biome-ignore lint/suspicious/noExplicitAny: replies are read loosely in tests
type Json = any;

const ROOT = resolve(import.meta.dirname, "..", "..");
const READER = join(ROOT, "scripts", "linux", "writer_state.py");
const PYTHON = process.env.MYCO_PYTHON ?? "python3";
const python = spawnSync(PYTHON, ["--version"]).error === undefined;

/**
 * A stand-in text document, from `spec`:
 *  - `fields`: one entry per text field, the field's service names (as Writer lists them);
 *  - `masters`: the field master names;
 *  - `sections`: one entry per section, `{fileUrl, ddeFile, ddeType}` (each "" if absent);
 *  - `body`: the body elements, each "paragraph", "table" or another service name.
 */
const STAND_IN = [
  "import importlib.util, json, os, sys",
  "sys.path.insert(0, os.path.dirname(sys.argv[1]))",
  "spec = importlib.util.spec_from_file_location('writer_state', sys.argv[1])",
  "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
  "d = json.loads(sys.stdin.read())",
  "class O:",
  "    def __init__(s, **kw): s.__dict__.update(kw)",
  "class Enum:",
  "    def __init__(s, xs): s.xs = list(xs)",
  "    def hasMoreElements(s): return bool(s.xs)",
  "    def nextElement(s): return s.xs.pop(0)",
  "class Names:",
  "    def __init__(s, names, items=None): s.names = tuple(names); s.items = items or {}",
  "    def getElementNames(s): return s.names",
  "    def getByName(s, n): return s.items[n]",
  "def section(x):",
  "    return O(FileLink=O(FileURL=x.get('fileUrl', '')), DDECommandFile=x.get('ddeFile', ''),",
  "             DDECommandType=x.get('ddeType', ''))",
  "SERVICE = {'paragraph': 'com.sun.star.text.Paragraph', 'table': 'com.sun.star.text.TextTable'}",
  "def element(kind):",
  "    name = SERVICE.get(kind, kind)",
  "    return O(supportsService=lambda n: n == name, ParaAdjust=0, ParaStyleName='Standard',",
  "             OutlineLevel=0, getString=lambda: 'text', getCellNames=lambda: (),",
  "             getName=lambda: 'T', getRows=lambda: O(getCount=lambda: 0),",
  "             getColumns=lambda: O(getCount=lambda: 0))",
  "fields = [O(getSupportedServiceNames=(lambda f=f: tuple(f))) for f in d.get('fields', [])]",
  "secs = d.get('sections', [])",
  "doc = O(",
  "    getTextFields=lambda: O(createEnumeration=lambda: Enum(fields)),",
  "    getTextFieldMasters=lambda: Names(d.get('masters', [])),",
  "    getTextSections=lambda: Names(['s%d' % i for i in range(len(secs))],",
  "                                  {'s%d' % i: section(x) for i, x in enumerate(secs)}),",
  "    getText=lambda: O(createEnumeration=lambda: Enum(element(k) for k in d.get('body', []))),",
  ")",
  "def run(expr):",
  "    try:",
  "        return eval(expr)",
  "    except m.Refusal as r:",
  "        return {'refused': r.code}",
].join("\n");

function py(expr: string, spec: object = {}): Json {
  const code = `${STAND_IN}\nprint(json.dumps(run(${JSON.stringify(expr)})))`;
  const r = spawnSync(PYTHON, ["-I", "-c", code, READER], {
    input: JSON.stringify(spec),
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`python failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** `document_taints` as `[path, foreign]`. */
const taints = (spec: object): [boolean, boolean] => py("list(m.document_taints(doc))", spec);

/** The service names Writer lists for a text field of `kind` (e.g. "TemplateName"). */
const field = (kind: string) => [
  "com.sun.star.text.TextContent",
  `com.sun.star.text.TextField.${kind}`,
  `com.sun.star.text.textfield.${kind}`,
];

const CONTROL_FIELDS = ["PageNumber", "Author", "DateTime", "SetExpression", "User"];

describe.runIf(python)("the Writer reader's taints (D1)", () => {
  it("a document with no fields, masters or sections: neither", () => {
    expect(taints({})).toEqual([false, false]);
  });

  it.each(CONTROL_FIELDS)("a %s field (a control): neither", (kind) => {
    expect(taints({ fields: [field(kind)] })).toEqual([false, false]);
  });

  it.each(["FileName", "TemplateName", "Macro", "Script"])(
    "a %s field shows the document's location or runs code: the path flag only",
    (kind) => {
      expect(taints({ fields: [field(kind)] })).toEqual([true, false]);
    },
  );

  it.each([
    "DDE",
    "Database",
    "DatabaseName",
    "DatabaseNextSet",
    "DatabaseNumberOfSet",
    "DatabaseSetNumber",
  ])("a %s field, with no field master: the foreign flag only", (kind) => {
    expect(taints({ fields: [field(kind)] })).toEqual([false, true]);
  });

  it("a tainting field after controls is still seen (the whole enumeration is scanned)", () => {
    expect(taints({ fields: [field("PageNumber"), field("Author"), field("Macro")] })).toEqual([
      true,
      false,
    ]);
    expect(taints({ fields: [field("PageNumber"), field("DatabaseName")] })).toEqual([false, true]);
  });

  it("a path field and a foreign field together: both flags", () => {
    expect(taints({ fields: [field("Script"), field("DDE")] })).toEqual([true, true]);
  });

  it.each([
    ["a DDE field master", "com.sun.star.text.fieldmaster.DDE.MycoProbeDde"],
    ["a database field master", "com.sun.star.text.fieldmaster.DataBase.Source.table.column"],
  ])("%s with no field left: the foreign flag only", (_name, master) => {
    expect(taints({ masters: [master] })).toEqual([false, true]);
  });

  it.each([
    "com.sun.star.text.fieldmaster.SetExpression.Illustration",
    "com.sun.star.text.fieldmaster.SetExpression.Table",
    "com.sun.star.text.fieldmaster.User.total",
  ])("a built-in or user field master (%s): neither", (master) => {
    expect(taints({ masters: [master] })).toEqual([false, false]);
  });

  it("a foreign master after built-in ones is still seen", () => {
    expect(
      taints({
        masters: [
          "com.sun.star.text.fieldmaster.SetExpression.Illustration",
          "com.sun.star.text.fieldmaster.DDE.x",
        ],
      }),
    ).toEqual([false, true]);
  });

  it.each([
    ["a file-linked section", { fileUrl: "file:///srv/osworld-cache/gold/report-gold.docx" }],
    ["a DDE section (command file only)", { ddeFile: "file:///srv/gold.docx" }],
    ["a DDE section (command type only)", { ddeType: "soffice" }],
    ["a DDE section (type and file)", { ddeType: "soffice", ddeFile: "file:///srv/gold.docx" }],
  ])("%s: the foreign flag only", (_name, sec) => {
    expect(taints({ sections: [sec] })).toEqual([false, true]);
  });

  it("a plain section: neither; a linked one after it is still seen", () => {
    expect(taints({ sections: [{}] })).toEqual([false, false]);
    expect(taints({ sections: [{}, { ddeType: "soffice" }] })).toEqual([false, true]);
  });

  it("a place the scan cannot read fails the read (raises), never reports false", () => {
    expect(() => py("m.document_taints(O())")).toThrow(/AttributeError/);
  });
});

describe.runIf(python)("the Writer reader's body walk (N2)", () => {
  const req = {
    from: 0,
    maxBlocks: 30,
    textCaps: { maxTextChars: 100, maxNameChars: 100, maxTableCells: 10 },
  };
  const read = (body: string[]) => py(`m.op_text(doc, ${JSON.stringify(req)})`, { body });

  it("paragraphs and tables are read", () => {
    expect(read(["paragraph", "table"])).toMatchObject({
      blockCount: 2,
      blocks: [{ kind: "paragraph" }, { kind: "table" }],
      documentPathFunctions: false,
      documentForeignContent: false,
    });
  });

  it("a body element of another kind: BACKEND_ERROR, never skipped", () => {
    expect(read(["paragraph", "com.sun.star.text.SomethingElse"])).toEqual({
      refused: "BACKEND_ERROR",
    });
  });

  it("an unknown element outside the read window still refuses", () => {
    expect(
      py(`m.op_text(doc, ${JSON.stringify({ ...req, maxBlocks: 1 })})`, {
        body: ["paragraph", "com.sun.star.text.SomethingElse"],
      }),
    ).toEqual({ refused: "BACKEND_ERROR" });
  });
});

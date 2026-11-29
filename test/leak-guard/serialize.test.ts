/**
 * The shared outward serialization helper (TIF-98, part 2), `src/leak-guard/serialize.ts`.
 *
 *  1. The write boundary: every writer runs the backstop over every file name and byte first;
 *     one finding refuses the whole write and nothing is written; the refusal names the file and
 *     class, never the value; files are created exclusively; paths stay inside the directory.
 *  2. The generic allowlist closer, on main's rulings: one hashed form, `h-<60 hex>` (23:06Z);
 *     provenance through `src/export-guard/`'s `HashLedger` (#579), never exact-match
 *     idempotence; ids hashed when they hold a configured identity, a hash look-alike or a
 *     detector finding; free text always hashed; blobs digest-only; unlisted paths refused.
 *
 * Every planted value is a generated fake, assembled at runtime (no literal leak in this file).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HashLedger, ownerScope } from "../../src/export-guard/provenance.ts";
import type { Identity } from "../../src/leak-guard/detect.ts";
import {
  assertOutwardClean,
  blob,
  type ClosedSchema,
  closed,
  closeValue,
  digest,
  hashedValue,
  id,
  OutwardRefused,
  oneOf,
  outwardDigest,
  placeholder,
  replaceOutwardFile,
  serializeOutward,
  text,
  textRef,
  writeOutward,
  writeOutwardFiles,
  writeOutwardTree,
} from "../../src/leak-guard/serialize.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TAG = "myco.test.outward/1";
const SEED_USER = ["zq", "leak", "user"].join("");
const SEED_HOST = ["zq", "leak", "host", "-01"].join("");
const PLANT: Identity = { users: [SEED_USER], hosts: [SEED_HOST], paths: [] };
const NOBODY: Identity = { users: [], hosts: [], paths: [] };
const HOME = ["C:", "Users", "Zq Person", "Desktop", "a.csv"].join("\\");
const POSIX_HOME = ["", "home", "zqperson", "x"].join("/");
const KEY = ["sk", "ant", "api03", "Zq".repeat(14)].join("-");
const MAC = ["Zqhost", "MacBook", "Pro"].join("-");
const H60 = (c: string) => `h-${c.repeat(60)}`;

const made: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "myco-outward-"));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function refusal(fn: () => unknown): OutwardRefused {
  try {
    fn();
  } catch (e) {
    if (e instanceof OutwardRefused) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

/** No planted value appears in a refusal message. */
function expectNoValue(e: Error) {
  for (const v of [SEED_USER, SEED_HOST, HOME, POSIX_HOME, KEY, MAC, "Zq Person", "zqperson"])
    expect(e.message.includes(v)).toBe(false);
}

describe("the write boundary: the backstop runs first, refuses on any finding, writes nothing", () => {
  const cases: ReadonlyArray<[string, string]> = [
    ["username", `{"note":"by ${SEED_USER}"}`],
    ["hostname", `{"note":"on ${SEED_HOST}.local"}`],
    ["hostname", `{"note":"on ${MAC}"}`],
    ["home-path", `{"note":${JSON.stringify(HOME)}}`],
    ["home-path", `{"note":"${POSIX_HOME}"}`],
    // An encoded leak is caught too (the detector scans every decoded form).
    ["home-path", `{"note":"${POSIX_HOME.replaceAll("/", "\\u002f")}"}`],
    ["key-shaped", `{"note":"${KEY}"}`],
  ];
  for (const [klass, leak] of cases)
    it(`writeOutwardFiles refuses a ${klass} in any file, names file and class, writes nothing`, () => {
      const dir = scratch();
      const files = [
        { path: "a/clean.json", bytes: '{"ok":true}\n' },
        { path: "b/leaky.json", bytes: leak },
      ];
      const e = refusal(() => writeOutwardFiles(dir, files, { identity: PLANT }));
      expect(e).toMatchObject({ code: "BACKSTOP", path: "b/leaky.json", leakClass: klass });
      expectNoValue(e);
      expect(readdirSync(dir)).toEqual([]);
    });

  it("an ASCII key inside bytes that are not UTF-8 is still caught (latin1 fallback)", () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(KEY)]);
    const e = refusal(() => assertOutwardClean([{ path: "x.bin", bytes }], { identity: NOBODY }));
    expect(e).toMatchObject({ code: "BACKSTOP", leakClass: "key-shaped" });
  });

  it("a leaking file NAME is refused and withheld from the message", () => {
    const e = refusal(() =>
      writeOutwardFiles(scratch(), [{ path: `${SEED_USER}.json`, bytes: "{}" }], {
        identity: PLANT,
      }),
    );
    expect(e).toMatchObject({ code: "BACKSTOP", path: "<file name withheld>" });
    expectNoValue(e);
  });

  it("refuses a path that leaves the directory: absolute, `..`, `.`, empty segment, backslash", () => {
    for (const path of ["/etc/x", "../x", "a/../../x", "./x", "a//x", "a\\x", "a/", ""])
      expect(
        refusal(() => writeOutwardFiles(scratch(), [{ path, bytes: "{}" }], { identity: NOBODY }))
          .code,
      ).toBe("BAD_PATH");
  });

  it("writes every file (creating directories) and never overwrites an existing one", () => {
    const dir = scratch();
    writeOutwardFiles(dir, [{ path: "episodes/a.json", bytes: "{}\n" }], { identity: NOBODY });
    expect(readFileSync(join(dir, "episodes/a.json"), "utf8")).toBe("{}\n");
    expect(() =>
      writeOutwardFiles(dir, [{ path: "episodes/a.json", bytes: "x" }], { identity: NOBODY }),
    ).toThrow(/EEXIST/);
    expect(readFileSync(join(dir, "episodes/a.json"), "utf8")).toBe("{}\n");
  });

  it("the default identity is this machine's: its repo path in a file refuses", () => {
    const e = refusal(() => writeOutwardFiles(scratch(), [{ path: "a.json", bytes: ROOT }]));
    expect(e.code).toBe("BACKSTOP");
    // The repo path holds the account name on a workstation; CI's account (`runner`) is generic,
    // so there it is caught as the repo's own path.
    expect(["username", "home-path"]).toContain(e.leakClass);
  });
});

describe("writeOutwardTree: staged, renamed into place, all or nothing", () => {
  it("writes the tree (with its always-present directories) and leaves no staging dir", () => {
    const base = scratch();
    const out = join(base, "dataset");
    writeOutwardTree(out, [{ path: "manifest.json", bytes: "{}\n" }], {
      identity: NOBODY,
      directories: ["episodes"],
    });
    expect(readdirSync(out).sort()).toEqual(["episodes", "manifest.json"]);
    expect(readdirSync(join(out, "episodes"))).toEqual([]);
    expect(readdirSync(base)).toEqual(["dataset"]);
  });

  it("a backstop finding leaves neither the output nor a staging directory", () => {
    const base = scratch();
    const out = join(base, "dataset");
    const e = refusal(() =>
      writeOutwardTree(out, [{ path: "records.jsonl", bytes: KEY }], { identity: NOBODY }),
    );
    expect(e).toMatchObject({ code: "BACKSTOP", path: "records.jsonl", leakClass: "key-shaped" });
    expect(readdirSync(base)).toEqual([]);
  });

  it("an existing output throws the surface's own error and removes the staging directory", () => {
    const base = scratch();
    const out = join(base, "dataset");
    mkdirSync(out);
    expect(() =>
      writeOutwardTree(out, [{ path: "a.json", bytes: "{}" }], {
        identity: NOBODY,
        onExists: () => new Error("surface: OUT_EXISTS"),
      }),
    ).toThrow("surface: OUT_EXISTS");
    expect(readdirSync(base)).toEqual(["dataset"]);
    expect(readdirSync(out)).toEqual([]);
  });
});

describe("replaceOutwardFile: temporary file and rename, never written through", () => {
  it("replaces the directory entry: a hard link at the target keeps its old bytes", () => {
    const dir = scratch();
    const target = join(dir, "bundle.json");
    writeFileSync(target, "old\n");
    const keep = join(dir, "keep.json");
    linkSync(target, keep);
    const ino = statSync(target).ino;
    replaceOutwardFile(target, "new\n", { identity: NOBODY });
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(readFileSync(keep, "utf8")).toBe("old\n");
    expect(statSync(target).ino).not.toBe(ino);
    expect(readdirSync(dir).sort()).toEqual(["bundle.json", "keep.json"]);
  });

  it("a backstop finding leaves the target untouched and no temporary file", () => {
    const dir = scratch();
    const target = join(dir, "bundle.json");
    writeFileSync(target, "old\n");
    const e = refusal(() => replaceOutwardFile(target, `by ${SEED_USER}`, { identity: PLANT }));
    expect(e).toMatchObject({ code: "BACKSTOP", path: "<out>", leakClass: "username" });
    expect(readFileSync(target, "utf8")).toBe("old\n");
    expect(readdirSync(dir)).toEqual(["bundle.json"]);
  });

  it("an entry already at the temporary name is never followed or removed", () => {
    const dir = scratch();
    const target = join(dir, "r.html");
    const temp = join(dir, `.r.html.${process.pid}.tmp`);
    writeFileSync(temp, "planted\n");
    expect(() => replaceOutwardFile(target, "x", { identity: NOBODY })).toThrow(/EEXIST/);
    expect(readFileSync(temp, "utf8")).toBe("planted\n");
    expect(existsSync(target)).toBe(false);
  });

  it("the operator's own --out name is not scanned (only the bytes are)", () => {
    const dir = scratch();
    const target = join(dir, `${SEED_USER}.json`);
    replaceOutwardFile(target, "{}\n", { identity: PLANT });
    expect(readFileSync(target, "utf8")).toBe("{}\n");
  });
});

const schema: ClosedSchema = {
  tag: TAG,
  fields: {
    "$.schema": oneOf("myco.test/1"),
    "$.id": id,
    "$.instruction": text,
    "$.summary": textRef,
    "$.cwd": placeholder("<path>"),
    "$.sha": digest,
    "$.items[].kind": oneOf("type", "key"),
    "$.items[].text": text,
    "$.counts.*": closed(/^\d+$/),
    "$.free": closed(/^.*$/s),
    "$.doc": blob,
  },
};

describe("closeValue: allowlist only, structural replacement, one hashed form", () => {
  it("hashes text to h-<60 hex>: the first 60 hex of sha256(tag NUL raw)", () => {
    const raw = `open ${HOME}`;
    const out = closeValue({ instruction: raw }, schema, { identity: NOBODY }) as {
      instruction: string;
    };
    const full = createHash("sha256").update(`${TAG}\u0000${raw}`, "utf8").digest("hex");
    expect(out.instruction).toBe(`h-${full.slice(0, 60)}`);
    expect(out.instruction).toMatch(/^h-[0-9a-f]{60}$/);
    expect(hashedValue("other/1", raw)).not.toBe(out.instruction);
  });

  it("free text is hashed whatever it looks like (never 'looks safe, keep it')", () => {
    const out = closeValue({ items: [{ kind: "key", text: "ctrl+s" }] }, schema, {
      identity: NOBODY,
    });
    expect(out).toEqual({ items: [{ kind: "key", text: hashedValue(TAG, "ctrl+s") }] });
  });

  it("keeps closed values, a placeholder, a textRef and a digest-only blob", () => {
    const doc = new TextEncoder().encode(`id\n${HOME}\n`);
    const summary = `saved to ${POSIX_HOME}`;
    const out = closeValue(
      {
        schema: "myco.test/1",
        id: "run-1",
        summary,
        cwd: POSIX_HOME,
        sha: "a".repeat(64),
        counts: { verified: "2" },
        doc,
        n: 3,
        ok: true,
        none: null,
      },
      { ...schema, fields: { ...schema.fields } },
      { identity: NOBODY },
    );
    expect(out).toEqual({
      schema: "myco.test/1",
      id: "run-1",
      summary: { sha256: outwardDigest(TAG, summary), length: summary.length },
      cwd: "<path>",
      sha: "a".repeat(64),
      counts: { verified: "2" },
      doc: { sha256: createHash("sha256").update(doc).digest("hex"), bytes: doc.length },
      n: 3,
      ok: true,
      none: null,
    });
  });

  it("PROVENANCE: an h-<60 hex> input is kept only when the ledger holds it at that exact scope", () => {
    const v = H60("a");
    const ledger = new HashLedger();
    ledger.record(ownerScope("clip-1", "$.instruction"), v);
    const close = (owner: string, field: "instruction" | "id") =>
      (
        closeValue({ [field]: v }, schema, { identity: NOBODY, ledger, owner }) as Record<
          string,
          string
        >
      )[field];
    expect(close("clip-1", "instruction")).toBe(v);
    // Another owner, another field, no ledger: re-hashed like any other value.
    expect(close("clip-2", "instruction")).toBe(hashedValue(TAG, v));
    expect(close("clip-1", "id")).toBe(hashedValue(TAG, v));
    expect(
      (closeValue({ instruction: v }, schema, { identity: NOBODY }) as { instruction: string })
        .instruction,
    ).toBe(hashedValue(TAG, v));
    // An array index is part of the scope.
    ledger.record(ownerScope("clip-1", "$.items[0].text"), v);
    const items = closeValue(
      {
        items: [
          { kind: "type", text: v },
          { kind: "type", text: v },
        ],
      },
      schema,
      { identity: NOBODY, ledger, owner: "clip-1" },
    ) as { items: { text: string }[] };
    expect(items.items.map((i) => i.text)).toEqual([v, hashedValue(TAG, v)]);
  });

  it("an id holding a planted account, host or Mac host shape is hashed", () => {
    for (const raw of [`${SEED_USER}-run`, `RUN_${SEED_HOST.toUpperCase()}`, SEED_HOST, MAC]) {
      const out = closeValue({ id: raw }, schema, { identity: PLANT }) as { id: string };
      expect(out.id, raw).toBe(hashedValue(TAG, raw));
    }
  });

  it("an id holding one word of a configured full name, accents folded, is hashed", () => {
    const identityStrings = ["Zq Josébert"];
    for (const raw of ["JOSEBERT-trial", "run.josebert2", "zqjosebert"]) {
      const out = closeValue({ id: raw }, schema, { identity: NOBODY, identityStrings }) as {
        id: string;
      };
      expect(out.id, raw).toBe(hashedValue(TAG, raw));
    }
  });

  it("a hash look-alike id (#612 D2) is hashed; a clean closed id is kept", () => {
    for (const raw of [`H-${"A".repeat(60)}`, `h-${"a".repeat(64)}`, `h-${"a".repeat(59)}`, "h-x"])
      expect((closeValue({ id: raw }, schema, { identity: NOBODY }) as { id: string }).id).toBe(
        hashedValue(TAG, raw),
      );
    expect(
      (closeValue({ id: "trial-7.b" }, schema, { identity: PLANT }) as { id: string }).id,
    ).toBe("trial-7.b");
  });

  it("a generic CI account (runner) does not hash every id that contains it", () => {
    const ci: Identity = { users: ["runner"], hosts: ["localhost"], paths: [] };
    expect(
      (closeValue({ id: "test-runner-1" }, schema, { identity: ci }) as { id: string }).id,
    ).toBe("test-runner-1");
  });

  it("refuses an unlisted field, a grammar miss, a bad map key and a misplaced blob: path only", () => {
    const opts = { identity: PLANT };
    const unlisted = refusal(() =>
      closeValue({ items: [{ kind: "type", note: HOME }] }, schema, opts),
    );
    expect(unlisted).toMatchObject({ code: "UNLISTED_FIELD", path: "$.items[].note" });
    expect(refusal(() => closeValue({ sha: HOME }, schema, opts))).toMatchObject({
      code: "GRAMMAR",
      path: "$.sha",
    });
    expect(
      refusal(() => closeValue({ counts: { [POSIX_HOME]: "1" } }, schema, opts)),
    ).toMatchObject({ code: "BAD_KEY", path: "$.counts.*" });
    expect(refusal(() => closeValue({ counts: { [SEED_USER]: "1" } }, schema, opts))).toMatchObject(
      { code: "BAD_KEY" },
    );
    expect(refusal(() => closeValue({ doc: HOME }, schema, opts)).code).toBe("NOT_A_BLOB");
    expect(refusal(() => closeValue({ sha: new Uint8Array(1) }, schema, opts)).code).toBe(
      "GRAMMAR",
    );
    expect(refusal(() => closeValue({ n: Number.NaN }, schema, opts)).code).toBe("GRAMMAR");
    for (const e of [unlisted]) expectNoValue(e);
  });
});

describe("serializeOutward / writeOutward: canonical JSON, then the backstop", () => {
  it("encodes canonical JSON (sorted keys, no whitespace) plus a newline", () => {
    expect(serializeOutward({ sha: "b".repeat(64), id: "r1" }, schema, { identity: NOBODY })).toBe(
      `{"id":"r1","sha":"${"b".repeat(64)}"}\n`,
    );
  });

  it("the backstop refuses a leak a too-wide closed grammar let through", () => {
    const e = refusal(() => serializeOutward({ free: POSIX_HOME }, schema, { identity: NOBODY }));
    expect(e).toMatchObject({ code: "BACKSTOP", leakClass: "home-path" });
    expectNoValue(e);
  });

  it("writeOutward writes once through the boundary and refuses to overwrite", () => {
    const dir = scratch();
    const out = writeOutward(dir, "sidecar.json", { id: "c1" }, schema, { identity: NOBODY });
    expect(readFileSync(join(dir, "sidecar.json"), "utf8")).toBe(out);
    expect(() =>
      writeOutward(dir, "sidecar.json", { id: "c2" }, schema, { identity: NOBODY }),
    ).toThrow(/EEXIST/);
  });
});

describe("one export guard, reused: the helper defines no hashed form, ledger or fold of its own", () => {
  const source = readFileSync(join(ROOT, "src/leak-guard/serialize.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("imports the hashed form, the ledger and the identity rule from src/export-guard/", () => {
    expect(source).toMatch(/from "\.\.\/export-guard\/provenance\.ts"/);
    expect(source).toMatch(/from "\.\.\/export-guard\/identity-words\.ts"/);
    expect(source).toMatch(/from "\.\.\/export-guard\/hash-like\.ts"/);
    for (const name of ["keepOrHash", "isHashedForm", "heldEntries", "malformedHash"])
      expect(code.includes(name), name).toBe(true);
  });

  it("has no `h-` pattern, ledger class or case fold of its own", () => {
    expect(code).not.toMatch(/\^h-|\/h-\[|class \w*Ledger|toUpperCase|normalize\(/);
    expect(dirname(join(ROOT, "src/leak-guard/serialize.ts"))).toBe(join(ROOT, "src/leak-guard"));
  });
});

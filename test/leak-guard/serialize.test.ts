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
  scalar,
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

  it("an always-present directory whose NAME leaks refuses, name withheld, nothing written", () => {
    const base = scratch();
    const out = join(base, "dataset");
    const e = refusal(() =>
      writeOutwardTree(out, [{ path: "manifest.json", bytes: "{}\n" }], {
        identity: PLANT,
        directories: [`episodes-${SEED_USER}`],
      }),
    );
    expect(e).toMatchObject({ code: "BACKSTOP", path: "<file name withheld>" });
    expectNoValue(e);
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
    "$.n": scalar,
    "$.ok": scalar,
    "$.none": scalar,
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
    expect(unlisted).toMatchObject({ code: "UNLISTED_FIELD", path: "$.items[].<key withheld>" });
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

describe("round 2: every key, every closed field and every blob path is closed (B1, B2, B3)", () => {
  // The verifier's schema: only these paths are listed.
  const narrow: ClosedSchema = {
    tag: TAG,
    fields: {
      "$.t": text,
      "$.i": id,
      "$.b": blob,
      "$.code": closed(/^[A-Za-z0-9._-]{1,64}$/),
      "$.m.*": scalar,
      "$.a.b": scalar,
    },
  };
  const FIRST = ["Zq", "first"].join("");
  const LAST = ["Zq", "last"].join("");
  const identityStrings = [`${FIRST} ${LAST}`];
  const opts = { identity: PLANT, identityStrings };
  const noKey = (e: OutwardRefused, key: string) => {
    expectNoValue(e);
    expect(e.message.includes(key), "the refusal names the key").toBe(false);
  };

  it("B1: a key at an unlisted path refuses whatever its value (number, boolean, null, {}, [])", () => {
    const freeText = "agent typed: open the quarterly report";
    const foreign = ["Users", "zqforeign", "Documents"].join(".");
    const keys = [freeText, foreign, FIRST, SEED_USER.toUpperCase(), SEED_USER];
    const values: unknown[] = [1, 0, -2.5, true, false, null, {}, [], { x: 1 }, [1, 2]];
    for (const key of keys)
      for (const v of values) {
        const e = refusal(() => serializeOutward({ [key]: v }, narrow, opts));
        expect(e.code, `${typeof v}`).toBe("UNLISTED_FIELD");
        expect(e.path).toBe("$.<key withheld>");
        noKey(e, key);
      }
    // Nested: under a listed ancestor (`$.a`), an unlisted key still refuses.
    for (const key of keys) {
      const e = refusal(() => serializeOutward({ a: { [key]: { [freeText]: 0 } } }, narrow, opts));
      expect(e).toMatchObject({ code: "UNLISTED_FIELD", path: "$.a.<key withheld>" });
      noKey(e, key);
    }
    // The verifier's nested case: an unlisted key holding a `Users.<x>.Documents` key.
    expect(
      refusal(() => serializeOutward({ a: { [foreign]: { [freeText]: 0 } } }, narrow, opts)).code,
    ).toBe("UNLISTED_FIELD");
    // A key spelled as several listed segments does not pass as them.
    expect(refusal(() => serializeOutward({ "a.b": 1 }, narrow, opts)).code).toBe("UNLISTED_FIELD");
    // Listed paths still work: a listed scalar, a map key that is a clean id, an ancestor.
    expect(serializeOutward({ m: { verified: 2 }, a: { b: null } }, narrow, opts)).toBe(
      '{"a":{"b":null},"m":{"verified":2}}\n',
    );
    // A map key holding an identity or path syntax refuses (BAD_KEY / UNLISTED_FIELD).
    expect(refusal(() => serializeOutward({ m: { [FIRST]: 1 } }, narrow, opts)).code).toBe(
      "BAD_KEY",
    );
    expect(refusal(() => serializeOutward({ m: { "x.y": 1 } }, narrow, opts)).code).toBe(
      "UNLISTED_FIELD",
    );
    // A non-string leaf at an unlisted array or root path refuses too.
    expect(refusal(() => closeValue([1], narrow, opts)).code).toBe("UNLISTED_FIELD");
    expect(refusal(() => closeValue(7, narrow, opts)).code).toBe("UNLISTED_FIELD");
  });

  it("B2: a closed(grammar) field holding a configured identity refuses (path and class only)", () => {
    const ten: ReadonlyArray<[string, string]> = [
      [SEED_USER.toUpperCase(), "username"],
      [SEED_USER[0]?.toUpperCase() + SEED_USER.slice(1), "username"],
      [`${SEED_USER}42`, "username"],
      [`xy${SEED_USER}ab`, "username"],
      [`build${SEED_HOST}`, "hostname"],
      [FIRST, "identity"],
      [`run-${FIRST.toLowerCase()}-7`, "identity"],
      [`${FIRST}${LAST}`, "identity"],
      [SEED_USER, "username"],
      [SEED_HOST, "hostname"],
    ];
    for (const [value, cls] of ten) {
      expect(narrow.fields["$.code"]?.kind).toBe("closed");
      const e = refusal(() => closeValue({ code: value }, narrow, opts));
      expect(e, value).toMatchObject({ code: "IDENTITY", path: "$.code", leakClass: cls });
      noKey(e, value);
      // Through the serializer and the writer too: nothing is written.
      expect(refusal(() => serializeOutward({ code: value }, narrow, opts)).code).toBe("IDENTITY");
    }
    // A clean closed value is kept; a digest field gets the same check.
    expect(closeValue({ code: "TIMEOUT_7" }, narrow, opts)).toEqual({ code: "TIMEOUT_7" });
    expect(
      refusal(() =>
        closeValue({ sha: `${"0".repeat(60)}cafe` }, schema, {
          identity: NOBODY,
          identityStrings: ["cafe"],
        }),
      ).code,
    ).toBe("IDENTITY");
    // A detector finding (a key shape) in a closed field refuses as well.
    expect(refusal(() => closeValue({ code: KEY }, narrow, { identity: NOBODY })).code).toBe(
      "IDENTITY",
    );
  });

  it("B2: a oneOf member is a reviewed constant (F1) and goes out as listed", () => {
    const vocab: ClosedSchema = { tag: TAG, fields: { "$.k": oneOf("type", "key") } };
    expect(closeValue({ k: "key" }, vocab, { identity: NOBODY, identityStrings: ["key"] })).toEqual(
      { k: "key" },
    );
    expect(refusal(() => closeValue({ k: "Key" }, vocab, { identity: NOBODY })).code).toBe(
      "GRAMMAR",
    );
  });

  it("B3: a blob path takes only a Uint8Array or Buffer; every other byte carrier refuses", () => {
    const planted = new TextEncoder().encode(POSIX_HOME);
    const carriers: ReadonlyArray<[string, unknown]> = [
      ["Uint8ClampedArray", Uint8ClampedArray.from(planted)],
      ["Int8Array", Int8Array.from(planted)],
      ["Uint16Array", Uint16Array.from(planted)],
      ["number[]", Array.from(planted)],
      ["ArrayBuffer", planted.slice().buffer],
      ["DataView", new DataView(planted.slice().buffer)],
      ["string", POSIX_HOME],
      ["object", { 0: 47 }],
      ["number", 47],
    ];
    for (const [name, v] of carriers) {
      const e = refusal(() => closeValue({ b: v }, narrow, opts));
      expect(e, name).toMatchObject({ code: "NOT_A_BLOB", path: "$.b" });
      expectNoValue(e);
    }
    const sha = createHash("sha256").update(planted).digest("hex");
    for (const v of [planted, Buffer.from(planted)])
      expect(closeValue({ b: v }, narrow, opts)).toEqual({
        b: { sha256: sha, bytes: planted.length },
      });
    // A byte carrier at a listed non-blob path, or at an unlisted one, refuses.
    expect(refusal(() => closeValue({ code: Uint16Array.from(planted) }, narrow, opts)).code).toBe(
      "GRAMMAR",
    );
    expect(
      refusal(() => closeValue({ zz: new DataView(new ArrayBuffer(2)) }, narrow, opts)).code,
    ).toBe("UNLISTED_FIELD");
  });
});

describe("round 3: every key under any `*` at any depth is a closed id with no identity (D1)", () => {
  const FIRST = ["Zq", "first"].join("");
  const LAST = ["Zq", "last"].join("");
  const opts = { identity: PLANT, identityStrings: [`${FIRST} ${LAST}`] };
  // The verifier's planted keys: each one was written verbatim under a `*` below another `*`.
  const planted: readonly string[] = [
    "agent typed: open the quarterly report",
    SEED_USER.toUpperCase(),
    `xy${SEED_USER}ab`,
    `build${SEED_HOST}`,
    FIRST,
    `${FIRST}${LAST}`,
    `h-${"a".repeat(59)}`,
    SEED_USER,
  ];
  // Each shape: its schema pattern, the value with `key` at the deepest `*`, and the template
  // a refusal there names.
  const shapes: ReadonlyArray<{
    pattern: string;
    put: (key: string, leaf: unknown) => unknown;
    shown: string;
  }> = [
    { pattern: "$.m.*.*", put: (k, v) => ({ m: { run1: { [k]: v } } }), shown: "$.m.*.*" },
    { pattern: "$.*.*", put: (k, v) => ({ run1: { [k]: v } }), shown: "$.*.*" },
    {
      pattern: "$.runs.*.counts.*",
      put: (k, v) => ({ runs: { run1: { counts: { [k]: v } } } }),
      shown: "$.runs.*.counts.*",
    },
    {
      pattern: "$.rows[].*.*",
      put: (k, v) => ({ rows: [{ run1: { [k]: v } }] }),
      shown: "$.rows[].*.*",
    },
    {
      pattern: "$.m.*.x.*",
      put: (k, v) => ({ m: { run1: { x: { [k]: v } } } }),
      shown: "$.m.*.x.*",
    },
  ];
  const noValue = (e: OutwardRefused, ...keys: string[]) => {
    expectNoValue(e);
    for (const k of keys) expect(e.message.includes(k), "the refusal names a key").toBe(false);
  };

  for (const { pattern, put, shown } of shapes) {
    it(`${pattern}: a planted key refuses BAD_KEY at ${shown}, the key withheld`, () => {
      const schema: ClosedSchema = { tag: TAG, fields: { [pattern]: scalar } };
      for (const key of planted) {
        const e = refusal(() => serializeOutward(put(key, 1), schema, opts));
        expect(e, key).toMatchObject({ code: "BAD_KEY", path: shown });
        noValue(e, key);
      }
      // A clean id key still goes out, as written.
      expect(JSON.parse(serializeOutward(put("verified", 2), schema, opts))).toEqual(
        put("verified", 2),
      );
    });

    it(`${pattern}: a refusal below the keys names them as *, never as written (GRAMMAR)`, () => {
      const schema: ClosedSchema = { tag: TAG, fields: { [pattern]: closed(/^\d+$/) } };
      const key = "zqkeyone";
      const e = refusal(() => closeValue(put(key, "not-digits"), schema, opts));
      expect(e).toMatchObject({ code: "GRAMMAR", path: shown });
      noValue(e, key, "run1");
      expect(closeValue(put(key, "17"), schema, opts)).toEqual(put(key, "17"));
    });
  }

  it("a planted key at the outer `*` still refuses, and a literal path under a `*` map counts", () => {
    const schema: ClosedSchema = { tag: TAG, fields: { "$.m.*.*": scalar } };
    const e = refusal(() => serializeOutward({ m: { [FIRST]: { ok: 1 } } }, schema, opts));
    expect(e).toMatchObject({ code: "BAD_KEY", path: "$.m.*" });
    noValue(e, FIRST);
    // `$.m.*` beside `$.m.special.*`: the keys under the literal `special` are closed ids too.
    const mixed: ClosedSchema = { tag: TAG, fields: { "$.m.*": scalar, "$.m.special.*": scalar } };
    for (const key of planted)
      expect(refusal(() => closeValue({ m: { special: { [key]: 1 } } }, mixed, opts)).code).toBe(
        "BAD_KEY",
      );
    // A `*` followed by an index (`$.m.*[]`, `$.*.*[].v`) is a map too.
    const list: ClosedSchema = { tag: TAG, fields: { "$.m.*[]": scalar } };
    const lists: ClosedSchema = { tag: TAG, fields: { "$.*.*[].v": scalar } };
    for (const key of planted) {
      expect(refusal(() => closeValue({ m: { [key]: [1] } }, list, opts))).toMatchObject({
        code: "BAD_KEY",
        path: "$.m.*",
      });
      expect(refusal(() => closeValue({ g: { [key]: [{ v: 1 }] } }, lists, opts))).toMatchObject({
        code: "BAD_KEY",
        path: "$.*.*",
      });
    }
    expect(closeValue({ g: { run1: [{ v: 1 }] } }, lists, opts)).toEqual({
      g: { run1: [{ v: 1 }] },
    });
  });

  it("W2, W8: a string at a scalar path refuses; a two-character identity string is looked for", () => {
    const schema: ClosedSchema = { tag: TAG, fields: { "$.n": scalar, "$.c": closed(/^\w+$/) } };
    expect(refusal(() => closeValue({ n: "7" }, schema, { identity: NOBODY }))).toMatchObject({
      code: "GRAMMAR",
      path: "$.n",
    });
    const two = { identity: NOBODY, identityStrings: ["Qz"] };
    expect(refusal(() => closeValue({ c: "aqzb" }, schema, two))).toMatchObject({
      code: "IDENTITY",
      path: "$.c",
    });
  });
});

describe("serializeOutward / writeOutward: canonical JSON, then the backstop", () => {
  it("encodes canonical JSON (sorted keys, no whitespace) plus a newline", () => {
    expect(serializeOutward({ sha: "b".repeat(64), id: "r1" }, schema, { identity: NOBODY })).toBe(
      `{"id":"r1","sha":"${"b".repeat(64)}"}\n`,
    );
  });

  it("a too-wide closed grammar no longer lets a home path through (the field's own check)", () => {
    const e = refusal(() => serializeOutward({ free: POSIX_HOME }, schema, { identity: NOBODY }));
    expect(e).toMatchObject({ code: "IDENTITY", path: "$.free", leakClass: "home-path" });
    expectNoValue(e);
  });

  it("the backstop refuses a leak a careless vocabulary let through", () => {
    const careless: ClosedSchema = { tag: TAG, fields: { "$.k": oneOf(POSIX_HOME) } };
    const e = refusal(() => serializeOutward({ k: POSIX_HOME }, careless, { identity: NOBODY }));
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

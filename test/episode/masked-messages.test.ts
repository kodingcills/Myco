/**
 * #577 (from #566's round-1 verdict, N1 and the nits): every `validateDataset` problem names a
 * location and a class, never a value, on a HAND-EDITED dataset too; the blob file name is tied to
 * the observation's own digest; and the test gaps V6/V7 (CLI `--identity-file`), V11 (the hash's
 * domain tag) and V14/V15 (a `CLOSED_ID`-shaped word in free text) are pinned.
 *
 * Every planted word is fake and built from non-hex letters, so it can never occur in a digest.
 */
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { episodeDatasetManifestSchema } from "../../schemas/episode.ts";
import { main as episodesMain } from "../../src/episode/cli.ts";
import {
  closeEpisode,
  FIELD_TREATMENT,
  hashed,
  joinedIdentity,
  openStrings,
} from "../../src/episode/closed.ts";
import { blobNameIssues, exportDataset, validateDataset } from "../../src/episode/export.ts";
import { identityEntries } from "../../src/episode/identity.ts";
import {
  maskPath,
  maskSegments,
  schemaIssueText,
  segmentTemplate,
} from "../../src/episode/masked.ts";
import { EpisodeRecorder } from "../../src/episode/recorder.ts";
import { EpisodeStore, readStoreDir } from "../../src/episode/store.ts";
import type { Episode } from "../../src/episode/types.ts";
import { canonicalJson, episodeIdOf, sha256Hex } from "../../src/episode/validate.ts";
import { draft, HOST, scratch } from "./helpers.ts";

const made: string[] = [];
const dir = (p: string) => {
  const d = scratch(p);
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A planted key or value: fake, non-hex letters only. */
const PLANTED = "qzplantedkey";
/** What no problem may contain: the planted word, in any case. */
const echoes = (problems: readonly string[]) =>
  problems.filter((p) => p.toLowerCase().includes(PLANTED));

/** One stored episode, exported; returns the dataset directory (valid as written). */
function exported(over: Partial<Parameters<typeof draft>[0]> = {}): string {
  const root = join(dir("mm-store"), "s");
  const store = EpisodeStore.open(root, { simulated: true, host: HOST });
  const rec = new EpisodeRecorder({ host: HOST });
  rec.action({ kind: "type", text: "x" });
  rec.state("persisted", "text/csv", new TextEncoder().encode("id,v\nA,1\n"), 0);
  const snap = rec.snapshot();
  const r = store.record(
    draft({ actions: snap.actions, observations: snap.observations, ...over }),
    snap.blobs,
  );
  expect(r.status).toBe("written");
  const out = join(dir("mm-out"), "ds");
  exportDataset({ stores: [root], out, simulated: true, host: HOST });
  expect(validateDataset(out, HOST)).toEqual([]);
  return out;
}

/**
 * Replaces the dataset's first episode with `edit(ep)` and makes every hash consistent.
 * `rehash`: recompute the episode id and rename the file (else the file keeps its name and the
 * JSON is written as edited, id included).
 */
function rewriteFirstEpisode(out: string, edit: (ep: Episode) => unknown, rehash = true): void {
  const manifestPath = join(out, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entry = manifest.files.find((f: { path: string }) => f.path.startsWith("episodes/"));
  const ep = JSON.parse(readFileSync(join(out, entry.path), "utf8")) as Episode;
  let next = edit(ep) as Record<string, unknown>;
  let path = entry.path as string;
  if (rehash) {
    const { episodeId: _x, ...rest } = next;
    next = { ...rest, episodeId: episodeIdOf(rest as Omit<Episode, "episodeId">) };
    path = `episodes/${next.episodeId}.json`;
    renameSync(join(out, entry.path), join(out, path));
  }
  const bytes = Buffer.from(`${canonicalJson(next)}\n`);
  writeFileSync(join(out, path), bytes);
  Object.assign(entry, { path, sha256: sha256Hex(bytes), bytes: bytes.length });
  manifest.files.sort((a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1));
  manifest.datasetSha256 = sha256Hex(canonicalJson(manifest.files));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Edits the manifest as parsed JSON. */
function editManifest(out: string, edit: (m: Record<string, unknown>) => void): void {
  const p = join(out, "manifest.json");
  const m = JSON.parse(readFileSync(p, "utf8"));
  edit(m);
  writeFileSync(p, `${JSON.stringify(m, null, 2)}\n`);
}

describe("N1: no character of an undeclared key reaches a printed path (masked from structured segments)", () => {
  const KEYS = [
    `C:\\Users\\${PLANTED}`,
    PLANTED,
    `/home/${PLANTED}/x`,
    `${PLANTED}.instruction`,
    `text.${PLANTED}`,
    `id[0]${PLANTED}`,
    `${PLANTED}{key}`,
    `a b ${PLANTED}`,
  ];

  it("an unknown key in $.task, holding a string, is OPEN_STRING at $.task.<unknown key>", () => {
    for (const key of KEYS) {
      const out = exported();
      rewriteFirstEpisode(out, (ep) => ({ ...ep, task: { ...ep.task, [key]: "x" } }));
      const problems = validateDataset(out, HOST);
      expect(echoes(problems), key).toEqual([]);
      // A key that starts with a declared name (`id[0]...`) is still one undeclared key, masked
      // whole at its parent (#885 N4): never `$.task.id.<unknown key>`.
      expect(problems, key).toContainEqual(
        expect.stringMatching(/: OPEN_STRING at \$\.task\.<unknown key> \(not a closed value\)$/),
      );
      expect(
        problems.filter((p) => p.includes("$.task.id")),
        key,
      ).toEqual([]);
      // The schema refuses the extra key too, naming its parent, never the key.
      expect(problems, key).toContainEqual(expect.stringMatching(/: SCHEMA at \$\.task$/));
    }
  });

  it("an unknown key deep in an action item, and a nested object under it, are masked at the item", () => {
    const out = exported();
    rewriteFirstEpisode(out, (ep) => ({
      ...ep,
      actions: {
        ...ep.actions,
        items: ep.actions.items.map((a, i) =>
          i === 0 ? { ...a, [PLANTED]: { [`${PLANTED}2`]: "y" } } : a,
        ),
      },
    }));
    const problems = validateDataset(out, HOST);
    expect(echoes(problems)).toEqual([]);
    expect(problems).toContainEqual(
      expect.stringMatching(/OPEN_STRING at \$\.actions\.items\[0\]\.<unknown key> /),
    );
  });

  it("the clean scan's path under an unknown key (a host path value) is masked too", () => {
    const out = exported();
    rewriteFirstEpisode(out, (ep) => ({
      ...ep,
      task: { ...ep.task, [PLANTED]: `C:\\Users\\${PLANTED}\\x` },
    }));
    const problems = validateDataset(out, HOST);
    expect(echoes(problems)).toEqual([]);
    // Every "at <path>" location is a masked path: schema words, indexes and <unknown key> only.
    for (const p of problems)
      for (const [, at] of p.matchAll(/ at (\S+(?: key>)?)/g)) expect(at, p).toMatch(SAFE_PATH);
  });

  it("an unknown key holding an identity (configured) is masked, and the identity is not printed", () => {
    const out = exported();
    rewriteFirstEpisode(out, (ep) => ({ ...ep, harness: { ...ep.harness, [PLANTED]: "x" } }));
    const problems = validateDataset(out, HOST, { users: [PLANTED] });
    expect(echoes(problems)).toEqual([]);
    expect(problems).toContainEqual(
      expect.stringMatching(/OPEN_STRING at \$\.harness\.<unknown key> /),
    );
  });

  it("openStrings itself reports the masked path (closed.ts)", () => {
    const root = join(dir("mm-os"), "s");
    EpisodeStore.open(root, { simulated: true, host: HOST }).record(draft(), new Map());
    const ep = closeEpisode(readStoreDir(root).episodes[0] as Episode);
    expect(openStrings(ep)).toEqual([]);
    expect(openStrings({ ...ep, task: { ...ep.task, [`C:\\Users\\${PLANTED}`]: "v" } })).toEqual([
      "$.task.<unknown key>",
    ]);
    expect(openStrings({ ...ep, [PLANTED]: "v" })).toEqual(["$.<unknown key>"]);
  });
});

/** A masked path: only `$`, declared names, decimal indexes, `{key}`, and a final `<unknown key>`. */
const SAFE_PATH = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*(?:\{key\}|\.<unknown key>)?$/;

/** Every ` at <path>` location in `problems` (a masked path, or `<unknown key>`-terminated). */
const locations = (problems: readonly string[]) =>
  problems.flatMap((p) => [...p.matchAll(/ at (\S+(?: key>)?)/g)].map(([, at]) => at as string));

describe("#885 B1: digits of an undeclared key are never printed (a key is never read as an index)", () => {
  /** A numeric identity (an employee number, say): the identity file's one line. */
  const DIGITS = "73914628";
  const withIdentityFile = () => {
    const idFile = join(dir("mm-b1id"), "identity.txt");
    writeFileSync(idFile, `${DIGITS}\n`);
    return { identityFile: idFile };
  };
  /** Refused, the digits nowhere, every location a masked path. */
  const refusedWithoutDigits = (problems: readonly string[], what: string) => {
    expect(problems.length, what).toBeGreaterThan(0);
    expect(
      problems.filter((p) => p.includes(DIGITS)),
      what,
    ).toEqual([]);
    for (const at of locations(problems)) expect(at, what).toMatch(SAFE_PATH);
  };

  const CASES: [string, "actions" | "observations" | "task", Record<string, unknown>, RegExp][] = [
    [
      "a digits-only key",
      "actions",
      { [DIGITS]: "x" },
      /OPEN_STRING at \$\.actions\.<unknown key> /,
    ],
    [
      "a digits-only key in $.task",
      "task",
      { [DIGITS]: "x" },
      /OPEN_STRING at \$\.task\.<unknown key> /,
    ],
    [
      "items[<digits>] holding a string",
      "actions",
      { [`items[${DIGITS}]`]: "x" },
      /OPEN_STRING at \$\.actions\.<unknown key> /,
    ],
    [
      "items[<digits>] under observations",
      "observations",
      { [`items[${DIGITS}]`]: "x" },
      /OPEN_STRING at \$\.observations\.<unknown key> /,
    ],
    [
      "items[<digits>] holding an object with an unknown key",
      "actions",
      { [`items[${DIGITS}]`]: { [PLANTED]: "x" } },
      /OPEN_STRING at \$\.actions\.<unknown key> /,
    ],
    [
      "items[<digits>] holding an object with a declared field (app)",
      "actions",
      { [`items[${DIGITS}]`]: { app: "x" } },
      /OPEN_STRING at \$\.actions\.<unknown key> /,
    ],
    [
      "the single key items[<digits>].app",
      "actions",
      { [`items[${DIGITS}].app`]: "x" },
      /OPEN_STRING at \$\.actions\.<unknown key> /,
    ],
    [
      "items[<digits>] holding a host path (the clean scan's location)",
      "actions",
      { [`items[${DIGITS}]`]: "C:\\Users\\x\\y" },
      /ABSOLUTE_PATH at \$\.actions\.<unknown key>$/,
    ],
  ];

  for (const [name, at, extra, expected] of CASES)
    it(`${name}: refused, masked at $.${at}, no digit printed (identity file, users, none)`, () => {
      for (const identity of [undefined, withIdentityFile(), { users: [DIGITS] }]) {
        const out = exported();
        rewriteFirstEpisode(out, (ep) => ({
          ...ep,
          [at]: { ...(ep[at] as Record<string, unknown>), ...extra },
        }));
        const problems = validateDataset(out, HOST, identity);
        refusedWithoutDigits(problems, name);
        expect(problems, name).toContainEqual(expect.stringMatching(expected));
        // The schema refuses the extra key at its parent, never naming it.
        expect(problems, name).toContainEqual(
          expect.stringMatching(new RegExp(`: SCHEMA at \\$\\.${at}$`)),
        );
      }
    });

  it("the verifier's reproduction: identity file line = the digits, value holding them under items[<digits>].app", () => {
    const out = exported();
    rewriteFirstEpisode(out, (ep) => ({
      ...ep,
      actions: { ...ep.actions, [`items[${DIGITS}]`]: { app: `com.x.${DIGITS}` } },
      observations: { ...ep.observations, [`items[${DIGITS}]`]: `v${DIGITS}` },
    }));
    const problems = validateDataset(out, HOST, withIdentityFile());
    refusedWithoutDigits(problems, "repro");
    // A key spelled like an index has no field treatment, so it is not taken for
    // `$.actions.items[].app`: no IDENTITY at a false location, an OPEN_STRING at the parent.
    expect(problems.filter((p) => p.includes("IDENTITY"))).toEqual([]);
    expect(problems).toContainEqual(
      expect.stringMatching(/OPEN_STRING at \$\.actions\.<unknown key> /),
    );
    expect(problems).toContainEqual(
      expect.stringMatching(/OPEN_STRING at \$\.observations\.<unknown key> /),
    );
  });

  it("a real index is still printed: an identity in actions.items[0].app is IDENTITY at that index", () => {
    const out = exported();
    rewriteFirstEpisode(out, (ep) => ({
      ...ep,
      actions: {
        ...ep.actions,
        items: ep.actions.items.map((a, i) => (i === 0 ? { ...a, app: `com.x.${DIGITS}` } : a)),
      },
    }));
    const problems = validateDataset(out, HOST, withIdentityFile());
    expect(problems).toContainEqual(
      expect.stringMatching(/: IDENTITY identity at \$\.actions\.items\[0\]\.app$/),
    );
  });

  it("openStrings and joinedIdentity take keys from structure, not from a joined string", () => {
    const root = join(dir("mm-b1os"), "s");
    EpisodeStore.open(root, { simulated: true, host: HOST }).record(draft(), new Map());
    const ep = closeEpisode(readStoreDir(root).episodes[0] as Episode);
    const edited = { ...ep, actions: { ...ep.actions, [`items[${DIGITS}]`]: { app: DIGITS } } };
    expect(openStrings(edited)).toEqual(["$.actions.<unknown key>"]);
    // A value that is closed for `$.actions.items[].kind` is still open under the KEY
    // `items[0]`: the key has no field treatment, so it never passes for the declared field.
    expect(
      openStrings({ ...ep, actions: { ...ep.actions, "items[0]": { kind: "click" } } }),
    ).toEqual(["$.actions.<unknown key>"]);
    const entries = identityEntries(withIdentityFile());
    expect(joinedIdentity(edited, entries)).toEqual([]);
    const real = {
      ...ep,
      task: { ...ep.task, family: `f${DIGITS}` },
    };
    expect(joinedIdentity(real, entries).map((h) => h.path)).toEqual(["$.task.family"]);
  });

  it("prototype-named keys are undeclared (own properties only): masked, at every depth", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      const out = exported();
      rewriteFirstEpisode(out, (ep) =>
        JSON.parse(
          JSON.stringify({
            ...ep,
            task: { ...ep.task, K: "x" },
            harness: { ...ep.harness, K: { K: "x" } },
          }).replaceAll('"K"', JSON.stringify(key)),
        ),
      );
      const problems = validateDataset(out, HOST);
      expect(problems, key).toContainEqual(
        expect.stringMatching(/OPEN_STRING at \$\.task\.<unknown key> /),
      );
      expect(problems, key).toContainEqual(
        expect.stringMatching(/OPEN_STRING at \$\.harness\.<unknown key> /),
      );
      expect(
        problems.filter((p) => p.includes(key)),
        key,
      ).toEqual([]);
      expect(maskSegments({ segments: ["task", key], onKey: false }), key).toBe(
        "$.task.<unknown key>",
      );
      expect(maskSegments({ segments: [key], onKey: true }), key).toBe("$.<unknown key>");
      expect(maskPath(`$.task.${key}`), key).toBe("$.task.<unknown key>");
      expect(maskPath(`$.${key}.x`), key).toBe("$.<unknown key>");
    }
  });
});

describe("maskSegments (masked.ts)", () => {
  it("every declared episode path, as segments with real indexes, is printed unchanged", () => {
    for (const template of Object.keys(FIELD_TREATMENT)) {
      const segments = template
        .slice(1)
        .split(/(?=[.[])/)
        .filter((s) => s.length > 0)
        .map((s) => (s === "[]" ? 3 : s.slice(1)));
      const concrete = template.replaceAll("[]", "[3]");
      expect(maskSegments({ segments, onKey: false }), template).toBe(concrete);
      expect(maskSegments({ segments, onKey: true }), template).toBe(`${concrete}{key}`);
    }
    expect(maskSegments({ segments: [], onKey: false })).toBe("$");
    expect(maskSegments({ segments: [], onKey: true })).toBe("$" + "{key}");
  });

  it("an index is printed only where the schema has items; a key only when declared and name-shaped", () => {
    const m = (...segments: (string | number)[]) => maskSegments({ segments, onKey: false });
    expect(m("actions", "items", 0, "text")).toBe("$.actions.items[0].text");
    expect(m("task", 0)).toBe("$.task.<unknown key>"); // not an array
    expect(m("actions", "items[0]")).toBe("$.actions.<unknown key>"); // a key, not an index
    expect(m("actions", "items", -1)).toBe("$.actions.items.<unknown key>");
    expect(m("actions", "items", 1.5)).toBe("$.actions.items.<unknown key>");
    expect(m("actions", "items", 2 ** 53)).toBe("$.actions.items.<unknown key>");
    expect(m("task", "73914628")).toBe("$.task.<unknown key>");
    expect(m("task", "")).toBe("$.task.<unknown key>");
    expect(m("task", "text")).toBe("$.task.<unknown key>"); // declared elsewhere, not here
    expect(m("task", PLANTED, "instruction")).toBe("$.task.<unknown key>");
    expect(maskSegments({ segments: ["task", PLANTED], onKey: true })).toBe("$.task.<unknown key>");
  });

  it("segmentTemplate: identifier keys and real indexes only; any other key has no template", () => {
    expect(segmentTemplate(["actions", "items", 4, "app"])).toBe("$.actions.items[].app");
    expect(segmentTemplate(["actions", "items[4]", "app"])).toBeUndefined();
    expect(segmentTemplate(["actions", "items[]", "app"])).toBeUndefined();
    expect(segmentTemplate(["task.id"])).toBeUndefined();
  });

  it("property: 3,000 seeded keys of digits, brackets and declared words never reach the printed path", () => {
    let s = 0x885;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const CORE = "73914628";
    const pieces = ["items", "[", "]", ".", "app", "text", "0", "1", "{key}", "id", "_", " "];
    const templates = Object.keys(FIELD_TREATMENT);
    for (let n = 0; n < 3000; n++) {
      let key = CORE;
      for (let j = Math.floor(rnd() * 6); j > 0; j--) {
        const piece = pieces[Math.floor(rnd() * pieces.length)] as string;
        key = rnd() < 0.5 ? `${piece}${key}` : `${key}${piece}`;
      }
      const base = (templates[Math.floor(rnd() * templates.length)] as string)
        .slice(1)
        .split(/(?=[.[])/)
        .filter((x) => x.length > 0)
        .map((x) => (x === "[]" ? 1 : x.slice(1)));
      const cut = base.slice(0, Math.floor(rnd() * (base.length + 1)));
      const tail = rnd() < 0.5 ? [] : ["app"];
      const at = { segments: [...cut, key, ...tail], onKey: rnd() < 0.3 };
      const masked = maskSegments(at);
      expect(masked.includes(CORE), key).toBe(false);
      expect(masked, key).toMatch(SAFE_PATH);
      expect(masked.endsWith(".<unknown key>"), key).toBe(true);
    }
  });
});

describe("maskPath (masked.ts)", () => {
  it("every declared episode path (FIELD_TREATMENT, indexes filled in) is printed unchanged", () => {
    for (const template of Object.keys(FIELD_TREATMENT)) {
      const concrete = template.replaceAll("[]", "[3]");
      expect(maskPath(concrete), template).toBe(concrete);
      expect(maskPath(`${concrete}{key}`), template).toBe(`${concrete}{key}`);
    }
    for (const p of ["$", "$.actions.items[0]", "$.harness.cost", "$.simulated", "$.task"])
      expect(maskPath(p)).toBe(p);
  });

  it("from the first undeclared key the rest is <unknown key>; a declared word under it is dropped", () => {
    expect(maskPath(`$.task.${PLANTED}`)).toBe("$.task.<unknown key>");
    expect(maskPath(`$.task.${PLANTED}.instruction`)).toBe("$.task.<unknown key>");
    expect(maskPath("$.task.text")).toBe("$.task.<unknown key>"); // declared elsewhere, not here
    expect(maskPath("$.task.instruction-x")).toBe("$.task.<unknown key>");
    expect(maskPath("$.task.id[0]")).toBe("$.task.id.<unknown key>"); // not an array
    expect(maskPath(`$.task{key}x`)).toBe("$.task.<unknown key>"); // {key} only last
    expect(maskPath(`${PLANTED}`)).toBe("$.<unknown key>");
    expect(maskPath("$.actions.items[0].text")).toBe("$.actions.items[0].text"); // via oneOf
    // An index is at most 9 digits: a longer one is not printed (#885 X3).
    expect(maskPath("$.actions.items[123456789]")).toBe("$.actions.items[123456789]");
    expect(maskPath("$.actions.items[1234567890]")).toBe("$.actions.items.<unknown key>");
    expect(maskPath("$.actions.items[1234567890].text")).toBe("$.actions.items.<unknown key>");
  });

  // maskPath parses a joined string, so it is given only schema- and check-built paths; this
  // property covers keys holding a letters-only planted word. A key of digits or brackets is
  // covered through structured segments (maskSegments, #885 B1), not here.
  it("property: 3,000 seeded keys holding a letters-only planted word never reach maskPath's output", () => {
    let s = 0x577;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pieces = [
      ".",
      "[",
      "]",
      "{",
      "}",
      "key",
      "0",
      "\\",
      "/",
      " ",
      ":",
      "-",
      "_",
      "text",
      "id",
    ];
    const templates = Object.keys(FIELD_TREATMENT).map((t) => t.replaceAll("[]", "[1]"));
    for (let n = 0; n < 3000; n++) {
      let key = PLANTED;
      for (let j = Math.floor(rnd() * 6); j > 0; j--) {
        const piece = pieces[Math.floor(rnd() * pieces.length)] as string;
        key = rnd() < 0.5 ? `${piece}${key}` : `${key}${piece}`;
      }
      const base = templates[Math.floor(rnd() * templates.length)] as string;
      const cut = base.split(".").slice(0, 1 + Math.floor(rnd() * base.split(".").length));
      const path = `${cut.join(".")}${key.startsWith(".") || key.startsWith("[") ? "" : "."}${key}`;
      const masked = maskPath(path);
      expect(masked.toLowerCase().includes(PLANTED), path).toBe(false);
      expect(masked, path).toMatch(SAFE_PATH);
    }
  });
});

describe("manifest: a hand-edited const value or extra key is never echoed", () => {
  const cases: [string, (m: Record<string, unknown>) => void, RegExp][] = [
    [
      "schema const",
      (m) => {
        m.schema = `C:\\Users\\${PLANTED}`;
      },
      /^manifest \$\.schema: const is not the schema constant$/,
    ],
    [
      "episodeSchema const",
      (m) => {
        m.episodeSchema = PLANTED;
      },
      /^manifest \$\.episodeSchema: const /,
    ],
    [
      "extra root key",
      (m) => {
        m[PLANTED] = 1;
      },
      /^manifest \$: additionalProperties has a property the schema does not declare \(name withheld\)$/,
    ],
    [
      "extra filter key",
      (m) => {
        (m.filter as Record<string, unknown>)[`C:\\Users\\${PLANTED}`] = null;
      },
      /^manifest \$\.filter: additionalProperties /,
    ],
    [
      "filter outcome not in the enum",
      (m) => {
        (m.filter as Record<string, unknown>).outcome = PLANTED;
      },
      /^manifest \$\.filter\.outcome: anyOf /,
    ],
    [
      "file path off its pattern",
      (m) => {
        (m.files as { path: string }[])[0]!.path = `episodes/${PLANTED}.json`;
      },
      /^manifest \$\.files\[0\]\.path: pattern /,
    ],
    [
      "a missing required property names the schema's key",
      (m) => {
        delete m.provenance;
      },
      /^manifest \$: required property "provenance" is missing$/,
    ],
  ];
  for (const [name, edit, expected] of cases)
    it(name, () => {
      const out = exported();
      editManifest(out, edit);
      const problems = validateDataset(out, HOST);
      expect(echoes(problems)).toEqual([]);
      expect(problems).toContainEqual(expect.stringMatching(expected));
    });

  it("schemaIssueText never prints the validator's message (an unknown keyword prints `invalid`)", () => {
    const issue = { path: "$.schema", keyword: "const", message: `got "${PLANTED}"` };
    expect(schemaIssueText(issue, episodeDatasetManifestSchema)).toBe(
      "$.schema: const is not the schema constant",
    );
    expect(
      schemaIssueText({ ...issue, keyword: "someFutureKeyword" }, episodeDatasetManifestSchema),
    ).toBe("$.schema: invalid value");
    expect(
      schemaIssueText(
        { path: "$", keyword: "required", message: `missing required property "${PLANTED} x"` },
        episodeDatasetManifestSchema,
      ),
    ).toBe("$: required property is missing");
  });
});

describe("file names and the episode label are never echoed", () => {
  it("an unexpected root entry and a non-content-addressed episode file are withheld", () => {
    const out = exported();
    writeFileSync(join(out, `${PLANTED}.txt`), "x");
    writeFileSync(join(out, "episodes", `${PLANTED}.json`), "{}");
    const problems = validateDataset(out, HOST);
    expect(echoes(problems)).toEqual([]);
    expect(problems).toContain("unexpected entry at the dataset root (name withheld)");
    expect(problems).toContain("episodes/<unknown file> (name withheld) is not in the manifest");
  });

  it("a content-addressed stray episode file is still named (hex only)", () => {
    const out = exported();
    const stray = `episodes/${"c".repeat(64)}.json`;
    writeFileSync(join(out, stray), "{}");
    expect(validateDataset(out, HOST)).toContain(`${stray} is not in the manifest`);
  });

  it("a hand-edited episodeId is not printed: the episode is labelled by its manifest path", () => {
    const out = exported();
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    const label = (manifest.files[0].path as string).slice(
      "episodes/".length,
      "episodes/".length + 12,
    );
    rewriteFirstEpisode(out, (ep) => ({ ...ep, episodeId: `${PLANTED}${PLANTED}` }), false);
    const problems = validateDataset(out, HOST);
    expect(echoes(problems)).toEqual([]);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems.filter((x) => x.startsWith("episode ")))
      expect(p.startsWith(`episode ${label}`), p).toBe(true);
  });

  it("a non-boolean `simulated` is a schema issue, never printed as `simulated=<value>`", () => {
    const out = exported();
    rewriteFirstEpisode(out, (ep) => ({ ...ep, simulated: PLANTED }));
    const problems = validateDataset(out, HOST);
    expect(echoes(problems)).toEqual([]);
    expect(problems).toContainEqual(expect.stringMatching(/: SCHEMA at \$\.simulated$/));
  });
});

describe("blob names: observations.items[].file must be blobs/<own sha256>.<ext of its media type>", () => {
  const stateOf = (ep: Episode) => ep.observations.items.findIndex((o) => o.kind === "state");

  it("the exported name passes; another digest's name, or the wrong extension, is BLOB_NAME", () => {
    const edits: [string, (o: Record<string, unknown>) => Record<string, unknown>][] = [
      ["another digest", (o) => ({ ...o, file: `blobs/${"d".repeat(64)}.csv` })],
      ["json name for a csv", (o) => ({ ...o, file: `blobs/${o.sha256}.json` })],
      ["media type changed", (o) => ({ ...o, mediaType: "application/json" })],
    ];
    for (const [name, edit] of edits) {
      const out = exported();
      let at = -1;
      rewriteFirstEpisode(out, (ep) => {
        at = stateOf(ep);
        expect(at, name).toBeGreaterThanOrEqual(0);
        return {
          ...ep,
          observations: {
            ...ep.observations,
            items: ep.observations.items.map((o, i) =>
              i === at ? edit(o as unknown as Record<string, unknown>) : o,
            ),
          },
        };
      });
      expect(validateDataset(out, HOST), name).toContainEqual(
        expect.stringMatching(
          new RegExp(`: BLOB_NAME at \\$\\.observations\\.items\\[${at}\\]\\.file \\(`),
        ),
      );
    }
  });

  it("blobNameIssues: exact names pass for each media type; ui-status has no file", () => {
    const h = "e".repeat(64);
    const ep = (items: unknown[]) => ({ observations: { items } });
    expect(
      blobNameIssues(
        ep([
          { kind: "screenshot", mediaType: "image/png", sha256: h, file: `blobs/${h}.png` },
          { kind: "state", mediaType: "text/csv", sha256: h, file: `blobs/${h}.csv` },
          { kind: "state", mediaType: "application/json", sha256: h, file: `blobs/${h}.json` },
          { kind: "ui-status", text: "h-x" },
        ]),
      ),
    ).toEqual([]);
    expect(
      blobNameIssues(
        ep([
          { kind: "screenshot", mediaType: "image/png", sha256: h, file: `blobs/${h}.csv` },
          { kind: "state", mediaType: "text/plain", sha256: h, file: `blobs/${h}.csv` },
          { kind: "state", mediaType: "toString", sha256: h, file: `blobs/${h}.csv` },
          { kind: "state", mediaType: "text/csv", sha256: 1, file: `blobs/${h}.csv` },
        ]),
      ),
    ).toEqual([0, 1, 2, 3].map((i) => `$.observations.items[${i}].file`));
    expect(blobNameIssues(null)).toEqual([]);
    expect(blobNameIssues({ observations: { items: "x" } })).toEqual([]);
  });
});

describe("V11: the hashed form is pinned to its domain tag (independent sha256)", () => {
  it("hashed(v) is h- plus the first 60 hex of sha256('myco.episode.export-text/1\\0' + v)", () => {
    for (const v of ["ls", "", `C:\\Users\\${PLANTED}`, "x".repeat(4000)]) {
      const independent = createHash("sha256")
        .update(
          Buffer.concat([
            Buffer.from("myco.episode.export-text/1"),
            Buffer.from([0]),
            Buffer.from(v, "utf8"),
          ]),
        )
        .digest("hex");
      expect(hashed(v)).toBe(`h-${independent.slice(0, 60)}`);
      // Untagged, the digest differs: the tag is part of what is pinned.
      expect(hashed(v)).not.toBe(`h-${createHash("sha256").update(v).digest("hex").slice(0, 60)}`);
    }
  });
});

describe("V14/V15: a CLOSED_ID-shaped word in a shell command or ui-status text is hashed", () => {
  it("the dataset carries h-<60 hex> = hashed(value), never the value", () => {
    for (const value of ["ls", "Users.qzbob.Documents", "make", "a"]) {
      const root = join(dir("mm-v14"), "s");
      const store = EpisodeStore.open(root, { simulated: true, host: HOST });
      const rec = new EpisodeRecorder({ host: HOST });
      rec.action({ kind: "shell", command: value });
      rec.uiStatus(value);
      const snap = rec.snapshot();
      expect(
        store.record(draft({ actions: snap.actions, observations: snap.observations }), snap.blobs)
          .status,
      ).toBe("written");
      const out = join(dir("mm-v14o"), "ds");
      const m = exportDataset({ stores: [root], out, simulated: true, host: HOST });
      const ep = JSON.parse(readFileSync(join(out, m.files[0]!.path), "utf8")) as Episode;
      const shell = ep.actions.items.find((a) => a.kind === "shell") as { command: string };
      const status = ep.observations.items.find((o) => o.kind === "ui-status") as { text: string };
      expect(shell.command, value).toBe(hashed(value));
      expect(status.text, value).toBe(hashed(value));
      // And a hand-edited dataset holding the bare word there is refused (OPEN_STRING).
      rewriteFirstEpisode(out, (e) => ({
        ...e,
        observations: {
          ...e.observations,
          items: e.observations.items.map((o) =>
            o.kind === "ui-status" ? { ...o, text: value } : o,
          ),
        },
      }));
      expect(validateDataset(out, HOST), value).toContainEqual(
        expect.stringMatching(/OPEN_STRING at \$\.observations\.items\[\d+\]\.text /),
      );
    }
  });
});

describe("V6/V7: the CLI passes --identity-file to export and to validate", () => {
  const io = () => ({ stdout: new PassThrough(), stderr: new PassThrough() });
  const drain = (s: PassThrough) => String(s.read() ?? "");

  it("export: an id holding the file's identity is hashed with the flag, kept without it", async () => {
    const root = join(dir("mm-cli"), "s");
    EpisodeStore.open(root, { simulated: true, host: HOST }).record(
      draft({ task: { ...draft().task, id: `${PLANTED}-1` } }),
      new Map(),
    );
    const idFile = join(dir("mm-id"), "identity.txt");
    writeFileSync(idFile, `# planted\r\n${PLANTED}\r\n`);
    const taskIdOf = (out: string) => {
      const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
      return (JSON.parse(readFileSync(join(out, m.files[0].path), "utf8")) as Episode).task.id;
    };
    const withFlag = join(dir("mm-cw"), "ds");
    expect(
      await episodesMain(
        ["export", "--from", root, "--out", withFlag, "--simulated", "--identity-file", idFile],
        io(),
      ),
    ).toBe(0);
    expect(taskIdOf(withFlag)).toBe(hashed(`${PLANTED}-1`));
    const without = join(dir("mm-cn"), "ds");
    expect(
      await episodesMain(["export", "--from", root, "--out", without, "--simulated"], io()),
    ).toBe(0);
    expect(taskIdOf(without)).toBe(`${PLANTED}-1`);

    // validate: the verbatim dataset passes without the flag and is refused with it (IDENTITY).
    expect(await episodesMain(["validate", "--dataset", without], io())).toBe(0);
    const v = io();
    expect(
      await episodesMain(["validate", "--dataset", without, "--identity-file", idFile], v),
    ).toBe(1);
    const err = drain(v.stderr);
    expect(err).toMatch(/IDENTITY [a-z-]+ at \$\.task\.id/);
    expect(err.toLowerCase().includes(PLANTED)).toBe(false);
    // The hashed dataset validates with the flag.
    expect(
      await episodesMain(["validate", "--dataset", withFlag, "--identity-file", idFile], io()),
    ).toBe(0);
  });

  it("identity file lines: a BOM before a comment still makes it a comment (trim() covers the BOM)", async () => {
    // #885 N2: the BOM sits before `#`, so without the BOM strip the first line would not start
    // with `#` and its word would become an identity, hashing the id that holds it.
    const COMMENT_WORD = "qzcmtword";
    const root = join(dir("mm-bom"), "s");
    const store = EpisodeStore.open(root, { simulated: true, host: HOST });
    store.record(draft({ task: { ...draft().task, id: `${PLANTED}-1` } }), new Map());
    store.record(draft({ task: { ...draft().task, id: `${COMMENT_WORD}-1` } }), new Map());
    const idFile = join(dir("mm-bomid"), "identity.txt");
    writeFileSync(idFile, `\uFEFF# ${COMMENT_WORD}\r\n${PLANTED}  \r\n`);
    const out = join(dir("mm-bomo"), "ds");
    exportDataset({
      stores: [root],
      out,
      simulated: true,
      host: HOST,
      identity: { identityFile: idFile },
    });
    const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    const ids = (m.files as { path: string }[])
      .filter((f) => f.path.startsWith("episodes/"))
      .map((f) => (JSON.parse(readFileSync(join(out, f.path), "utf8")) as Episode).task.id)
      .sort();
    expect(ids).toEqual([`${COMMENT_WORD}-1`, hashed(`${PLANTED}-1`)].sort());
  });
});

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
import { closeEpisode, FIELD_TREATMENT, hashed, openStrings } from "../../src/episode/closed.ts";
import { blobNameIssues, exportDataset, validateDataset } from "../../src/episode/export.ts";
import { maskPath, schemaIssueText } from "../../src/episode/masked.ts";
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

describe("N1: a hand-edited key is never echoed (masked from the first undeclared key)", () => {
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
      // A key that starts with a declared name and then breaks the grammar (`id[0]...`) is
      // masked from the break: `$.task.id.<unknown key>`. Schema words only, either way.
      expect(problems, key).toContainEqual(
        expect.stringMatching(
          /: OPEN_STRING at \$\.task\.(?:id\.)?<unknown key> \(not a closed value\)$/,
        ),
      );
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
  });

  it("property: 3,000 seeded hand-made keys at every depth never reach the printed path", () => {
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

  it("identity file lines: a BOM, CRLF, padding and comments are stripped (trim() covers the BOM)", async () => {
    const root = join(dir("mm-bom"), "s");
    EpisodeStore.open(root, { simulated: true, host: HOST }).record(
      draft({ task: { ...draft().task, id: `${PLANTED}-1` } }),
      new Map(),
    );
    const idFile = join(dir("mm-bomid"), "identity.txt");
    writeFileSync(idFile, `\uFEFF${PLANTED}  \r\n# c\r\n`);
    const out = join(dir("mm-bomo"), "ds");
    exportDataset({
      stores: [root],
      out,
      simulated: true,
      host: HOST,
      identity: { identityFile: idFile },
    });
    const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    const ep = JSON.parse(readFileSync(join(out, m.files[0].path), "utf8")) as Episode;
    expect(ep.task.id).toBe(hashed(`${PLANTED}-1`));
  });
});

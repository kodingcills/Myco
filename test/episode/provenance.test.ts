/**
 * #579 on the episode export: PROVENANCE-BOUND `h-<60 hex>` (O3) and ACCENT FOLDING (O2).
 *
 *  - an agent-supplied `h-<60 hex>` in every hashed field (text, the four ids, key and app names)
 *    is re-hashed, never written as is;
 *  - a harness-produced one (recorded in the store's hash ledger by `importDataset`, for this
 *    episode id and this exact path) is kept; the same value at another path or in another
 *    episode is re-hashed;
 *  - export -> import -> export is byte-identical, with an agent `h-<60 hex>` planted;
 *  - accented identities (and their accent-stripped forms) in every field are digested or refused.
 *
 * Every planted value is a fake word built at run time; no real identity value is printed.
 */
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTAINER_SEAL_DOMAIN } from "../../src/dataset/export.ts";
import { closeEpisode, hashed, hashedLeaves, joinedIdentity } from "../../src/episode/closed.ts";
import {
  DATASET_SEAL_DOMAIN,
  DatasetSealError,
  exportDataset,
  importDataset,
  NO_FILTER,
  sealDataset,
  validateDataset,
} from "../../src/episode/export.ts";
import { fold, heldIdentity, identityEntries } from "../../src/episode/identity.ts";
import { EpisodeRecorder } from "../../src/episode/recorder.ts";
import {
  EpisodeStore,
  HASH_LEDGER_FILE,
  readHashLedger,
  readStoreDir,
} from "../../src/episode/store.ts";
import type { Episode } from "../../src/episode/types.ts";
import { canonicalJson } from "../../src/episode/validate.ts";
import { episodeScope, HashLedger } from "../../src/export-guard/provenance.ts";
import { SealKey, sealArtifact } from "../../src/export-guard/seal.ts";
import { PROOF_SEAL_DOMAIN } from "../../src/proof/bundle.ts";
import { draft, HOST, ledgerOf, SEAL_KEY, scratch, sealOf } from "./helpers.ts";

const made: string[] = [];
const dir = (p: string) => {
  const d = scratch(p);
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A short home path (built at run time: no home-path literal is committed), hex-encoded. */
const SMUGGLED = Buffer.from(
  ["", "Users", "qzsmug", "Documents", "x.csv"].join("/"),
  "utf8",
).toString("hex");
const AGENT_HEX = `h-${SMUGGLED.padEnd(60, "0").slice(0, 60)}`;
/** A hashed-form value made of a hex-letter identity (`cafe`). */
const CAFE = `h-${"cafe".repeat(15)}`;

/** Every hashed field of an episode carrying `v` (text, ids, key and app names). */
function everywhere(v: string): Episode {
  const root = join(dir("pv-base"), "s");
  const rec = new EpisodeRecorder({ host: HOST });
  rec.action({ kind: "type", text: "x" });
  const snap = rec.snapshot();
  EpisodeStore.open(root, { simulated: true, host: HOST }).record(
    draft({ actions: snap.actions, observations: snap.observations }),
    snap.blobs,
  );
  const base = readStoreDir(root).episodes[0] as Episode;
  return {
    ...base,
    task: { ...base.task, id: v, instruction: v },
    harness: { ...base.harness, plannerModelId: v },
    provenance: { ...base.provenance, runId: v, trialKey: v },
    actions: {
      capture: "recorded",
      truncated: false,
      items: [
        { seq: 0, atMs: null, kind: "type", text: v },
        { seq: 1, atMs: null, kind: "shell", command: v },
        { seq: 2, atMs: null, kind: "key", keys: v },
        { seq: 3, atMs: null, kind: "launch", app: v },
      ],
    },
    observations: {
      capture: "recorded",
      withheld: 0,
      items: [{ seq: 0, afterAction: 0, kind: "ui-status", text: v }],
    },
  };
}

/** The hashed fields of a closed `everywhere` episode, by path. */
function hashedFields(ep: Episode): Array<readonly [string, string | null | undefined]> {
  const a = ep.actions.items as unknown as Array<Record<string, string>>;
  const o = ep.observations.items as unknown as Array<Record<string, string>>;
  return [
    ["$.task.id", ep.task.id],
    ["$.task.instruction", ep.task.instruction],
    ["$.harness.plannerModelId", ep.harness.plannerModelId],
    ["$.provenance.runId", ep.provenance.runId],
    ["$.provenance.trialKey", ep.provenance.trialKey],
    ["$.actions.items[0].text", a[0]?.text],
    ["$.actions.items[1].command", a[1]?.command],
    ["$.actions.items[2].keys", a[2]?.keys],
    ["$.actions.items[3].app", a[3]?.app],
    ["$.observations.items[0].text", o[0]?.text],
  ];
}

describe("O3: an agent-supplied h-<60 hex> is re-hashed in every hashed field", () => {
  it.each([
    ["hex-encoded path", AGENT_HEX],
    ["hex-letter identity", CAFE],
  ])("%s: every field gets the hash of the value, never the value", (_label, v) => {
    const closed = closeEpisode(everywhere(v), [["username", "cafe"]]);
    const fields = hashedFields(closed);
    expect(fields.length).toBe(10);
    for (const [path, out] of fields) expect(out, path).toBe(hashed(v));
    expect(canonicalJson(closed).includes(v.slice(2))).toBe(false);
  });

  it("through the real export: a recorded agent h-<60 hex> never reaches the dataset", () => {
    const root = join(dir("pv-store"), "s");
    const store = EpisodeStore.open(root, { simulated: true, host: HOST });
    const rec = new EpisodeRecorder({ host: HOST });
    rec.action({ kind: "type", text: AGENT_HEX });
    rec.action({ kind: "shell", command: CAFE });
    rec.uiStatus(AGENT_HEX);
    const snap = rec.snapshot();
    expect(
      store.record(
        draft({
          actions: snap.actions,
          observations: snap.observations,
          task: { ...draft().task, id: CAFE, instruction: AGENT_HEX },
          provenance: { ...draft().provenance, runId: AGENT_HEX },
        }),
        snap.blobs,
      ).status,
    ).toBe("written");
    // A raw recording writes no ledger: only an import does.
    expect(readdirSync(root)).not.toContain(HASH_LEDGER_FILE);
    const out = join(dir("pv-out"), "ds");
    exportDataset({ stores: [root], out, simulated: true, host: HOST });
    const text = readdirSync(join(out, "episodes"))
      .map((f) => readFileSync(join(out, "episodes", f), "utf8"))
      .join("");
    expect(text.includes(SMUGGLED.slice(0, 40))).toBe(false);
    expect(text.includes("cafe".repeat(15))).toBe(false);
    expect(text.includes(hashed(AGENT_HEX))).toBe(true);
    expect(validateDataset(out, HOST)).toEqual([]);
  });
});

describe("O3: a harness-produced h-<60 hex> is kept, only where the harness produced it", () => {
  it("kept in every hashed field when the ledger records it for this episode and path", () => {
    const input = everywhere(AGENT_HEX);
    const kept = closeEpisode(input, [], ledgerOf(input));
    for (const [path, out] of hashedFields(kept)) expect(out, path).toBe(AGENT_HEX);
  });

  it("re-hashed when the ledger records it for another path, or for another episode", () => {
    const input = everywhere(AGENT_HEX);
    const otherPath = new HashLedger();
    otherPath.record(episodeScope(input.episodeId, "$.task.description"), AGENT_HEX);
    const otherEpisode = new HashLedger();
    for (const [path] of hashedFields(input))
      otherEpisode.record(episodeScope("f".repeat(64), path), AGENT_HEX);
    for (const ledger of [otherPath, otherEpisode]) {
      const closed = closeEpisode(input, [], ledger);
      for (const [path, out] of hashedFields(closed)) expect(out, path).toBe(hashed(AGENT_HEX));
    }
    // Recorded at ONE path: kept there only.
    const one = new HashLedger();
    one.record(episodeScope(input.episodeId, "$.actions.items[1].command"), AGENT_HEX);
    const closed = closeEpisode(input, [], one);
    for (const [path, out] of hashedFields(closed))
      expect(out, path).toBe(path === "$.actions.items[1].command" ? AGENT_HEX : hashed(AGENT_HEX));
  });

  it("#602 N-a: recorded at $.actions.items[0].text, re-hashed at items[1].text (same template)", () => {
    const base = everywhere(AGENT_HEX);
    const input: Episode = {
      ...base,
      actions: {
        ...base.actions,
        items: [
          { seq: 0, atMs: null, kind: "type", text: AGENT_HEX },
          { seq: 1, atMs: null, kind: "type", text: AGENT_HEX },
        ],
      },
    };
    const ledger = new HashLedger();
    ledger.record(episodeScope(input.episodeId, "$.actions.items[0].text"), AGENT_HEX);
    const items = closeEpisode(input, [], ledger).actions.items as unknown as Array<
      Record<string, string>
    >;
    expect(items[0]?.text).toBe(AGENT_HEX);
    expect(items[1]?.text).toBe(hashed(AGENT_HEX));
  });

  it("re-hashed when the ledger holds a DIFFERENT h-<60 hex> at this same episode and path", () => {
    const input = everywhere(AGENT_HEX);
    const other = new HashLedger();
    for (const [path] of hashedFields(input))
      other.record(episodeScope(input.episodeId, path), CAFE);
    for (const [path, out] of hashedFields(closeEpisode(input, [], other)))
      expect(out, path).toBe(hashed(AGENT_HEX));
  });

  it("hashedLeaves records hashed fields only, never a closed path (N1)", () => {
    const base = everywhere(AGENT_HEX);
    const ep = { ...base, task: { ...base.task, family: CAFE } };
    const paths = hashedLeaves(ep).map((l) => l.path);
    expect(paths).toContain("$.task.id");
    expect(paths).not.toContain("$.task.family");
  });

  it("the ledger records only the hashed form", () => {
    expect(() => new HashLedger().record("s", "plain")).toThrow(/only an h-<60 hex>/);
    expect(() => new HashLedger().record("s", `h-${"0".repeat(64)}`)).toThrow();
  });
});

describe("O3: export -> import -> export is byte-identical", () => {
  it("with agent h-<60 hex> values and hex-letter identities planted", () => {
    const a = join(dir("rt-a"), "s");
    const store = EpisodeStore.open(a, { simulated: true, host: HOST });
    for (const [i, name] of ["ada", "cafe", "beef"].entries()) {
      const rec = new EpisodeRecorder({ host: HOST });
      rec.action({ kind: "type", text: AGENT_HEX });
      rec.action({ kind: "shell", command: `echo ${name}` });
      rec.action({ kind: "key", keys: CAFE });
      rec.uiStatus(`h-${name.repeat(60).slice(0, 60)}`);
      const snap = rec.snapshot();
      store.record(
        draft({
          actions: snap.actions,
          observations: snap.observations,
          provenance: { ...draft().provenance, runId: `run-${name}-${i}`, trialKey: CAFE },
        }),
        snap.blobs,
      );
    }
    const identity = { users: ["ada", "cafe", "beef"] };
    const first = join(dir("rt-1"), "ds");
    exportDataset({ stores: [a], out: first, simulated: true, host: HOST, identity });
    const b = join(dir("rt-b"), "s");
    expect(importDataset(first, b, sealOf(first), HOST).every((r) => r.status === "written")).toBe(
      true,
    );
    expect(readdirSync(b)).toContain(HASH_LEDGER_FILE);
    const second = join(dir("rt-2"), "ds");
    exportDataset({ stores: [b], out: second, simulated: true, host: HOST, identity });
    const bytes = (d: string) =>
      [
        readFileSync(join(d, "manifest.json"), "utf8"),
        ...readdirSync(join(d, "episodes"))
          .sort()
          .map((f) => readFileSync(join(d, "episodes", f), "utf8")),
      ].join("\u0000");
    expect(bytes(second)).toBe(bytes(first));
    // A third round (import the re-export, export again) is still identical.
    const c = join(dir("rt-c"), "s");
    importDataset(second, c, sealOf(second), HOST);
    const third = join(dir("rt-3"), "ds");
    exportDataset({ stores: [c], out: third, simulated: true, host: HOST, identity });
    expect(bytes(third)).toBe(bytes(first));
  });

  it("without the import's ledger the imported values would be re-hashed (the ledger is what keeps them)", () => {
    const a = join(dir("nl-a"), "s");
    const rec = new EpisodeRecorder({ host: HOST });
    rec.action({ kind: "type", text: "anything" });
    const snap = rec.snapshot();
    EpisodeStore.open(a, { simulated: true, host: HOST }).record(
      draft({ actions: snap.actions, observations: snap.observations }),
      snap.blobs,
    );
    const first = join(dir("nl-1"), "ds");
    exportDataset({ stores: [a], out: first, simulated: true, host: HOST });
    const b = join(dir("nl-b"), "s");
    importDataset(first, b, sealOf(first), HOST);
    rmSync(join(b, HASH_LEDGER_FILE));
    const second = join(dir("nl-2"), "ds");
    exportDataset({ stores: [b], out: second, simulated: true, host: HOST });
    expect(readFileSync(join(second, "manifest.json"), "utf8")).not.toBe(
      readFileSync(join(first, "manifest.json"), "utf8"),
    );
  });

  it("a malformed ledger line refuses the read (fail closed)", () => {
    const a = join(dir("ml-a"), "s");
    EpisodeStore.open(a, { simulated: true, host: HOST }).record(draft(), new Map());
    const good = canonicalJson({
      episodeId: "a".repeat(64),
      path: "$.task.instruction",
      schema: "myco.episode-hash-ledger/1",
      value: AGENT_HEX,
    });
    writeFileSync(join(a, HASH_LEDGER_FILE), `${good}\n`);
    expect(
      readHashLedger(a).holds(episodeScope("a".repeat(64), "$.task.instruction"), AGENT_HEX),
    ).toBe(true);
    for (const bad of [
      "not json",
      good.replace(AGENT_HEX, `h-${"0".repeat(64)}`),
      good.replace(AGENT_HEX, "plain"),
      good.replace('"a', '"A'),
      good.replace("$.task.instruction", "$.task.C:\\\\Users"),
      good.replace("myco.episode-hash-ledger/1", "other/1"),
      good.replace("{", '{"extra":1,'),
    ]) {
      writeFileSync(join(a, HASH_LEDGER_FILE), `${bad}\n`);
      expect(() => readStoreDir(a), bad.slice(0, 20)).toThrow(/hash ledger is malformed/);
    }
    // recordHashed refuses an entry that names no stored episode.
    const store = EpisodeStore.open(a, { simulated: true, host: HOST });
    expect(() =>
      store.recordHashed("e".repeat(64), [{ path: "$.task.instruction", value: AGENT_HEX }]),
    ).toThrow(/names no stored episode/);
  });
});

describe("O2: accent folding (NFD, combining marks removed) on both sides", () => {
  it("fold matches accent-stripped and transliterated forms, both ways", () => {
    for (const [configured, written] of [
      ["josé", "JOSE"],
      ["JOSE", "josé"],
      ["reña", "rena"],
      ["Zoë", "zoe"],
      ["Søren", "SOREN"],
      ["Łukasz", "lukasz"],
      ["Ærøskøbing", "aeroskobing"],
      ["Đorđe", "DORDE"],
      ["jose\u0301", "JOSÉ"],
    ] as const)
      expect(fold(written), `${configured} ~ ${written}`).toBe(fold(configured));
  });

  // A configured full name with accents; the value in every field is its ASCII joined form.
  const NAME = ["Qzjosé", "Qzreña"].join(" ");
  const ASCII = "QZJOSE_QZRENA";
  const entries = (file: string) => identityEntries({ identityFile: file });
  const identityFile = (lines: string) => {
    const p = join(dir("pv-id"), "identity.txt");
    writeFileSync(p, lines);
    return p;
  };

  it("an accented identity's ASCII form in every hashed field is digested", () => {
    const e = entries(identityFile(`${NAME}\n`));
    expect(heldIdentity(ASCII, e)?.[0]).toBe("identity");
    const closed = closeEpisode(everywhere(ASCII), e);
    for (const [path, out] of hashedFields(closed)) expect(out, path).toBe(hashed(ASCII));
    expect(canonicalJson(closed).toLowerCase().includes("qzjose")).toBe(false);
    expect(joinedIdentity(closed, e)).toEqual([]);
  });

  it("an ASCII identity's accented form in every hashed field is digested (the other side)", () => {
    const e = entries(identityFile("Qzjose Qzrena\n"));
    const accented = "QzJosé-QzReña";
    const closed = closeEpisode(everywhere(accented), e);
    for (const [path, out] of hashedFields(closed)) expect(out, path).toBe(hashed(accented));
  });

  it("an accented identity in every closed pattern field, and in the filter, refuses the export", () => {
    const file = identityFile(`${NAME}\n`);
    const e = entries(file);
    const ep = everywhere("x");
    const closedFields: Array<[string, (v: string) => Episode]> = [
      ["$.task.family", (v) => ({ ...ep, task: { ...ep.task, family: v.toLowerCase() } })],
      ["$.task.taskSetVersion", (v) => ({ ...ep, task: { ...ep.task, taskSetVersion: v } })],
      ["$.task.faultClass", (v) => ({ ...ep, task: { ...ep.task, faultClass: v.toLowerCase() } })],
      [
        "$.harness.arm",
        (v) => ({ ...ep, harness: { ...ep.harness, arm: `myco-gate:${v.toLowerCase()}` } }),
      ],
    ];
    for (const [path, edit] of closedFields) {
      const hit = joinedIdentity(closeEpisode(edit("qzjose-qzrena"), e), e);
      expect(
        hit.map((h) => h.path),
        path,
      ).toContain(path);
    }
    // The export filter.
    const root = join(dir("pv-f"), "s");
    EpisodeStore.open(root, { simulated: true, host: HOST }).record(draft(), new Map());
    expect(() =>
      exportDataset({
        stores: [root],
        out: join(dir("pv-fo"), "ds"),
        simulated: true,
        host: HOST,
        filter: { ...NO_FILTER, taskSetVersion: "QZJOSE.QZRENA" },
        identity: { identityFile: file },
      }),
    ).toThrow(/identity string \(identity at \$\.filter\.taskSetVersion\)/);
  });
});

describe("#599 follow-up 2: the dataset importer trust boundary (keyed seal)", () => {
  const TEXT = "$.actions.items[0].text";

  /** A store holding one episode whose action text is the agent's hex (raw, as recorded). */
  function agentStore(name: string): { root: string; id: string } {
    const root = join(dir(name), "s");
    const store = EpisodeStore.open(root, { simulated: true, host: HOST });
    const rec = new EpisodeRecorder({ host: HOST });
    rec.action({ kind: "type", text: AGENT_HEX });
    const snap = rec.snapshot();
    store.record(draft({ actions: snap.actions, observations: snap.observations }), snap.blobs);
    return { root, id: (readStoreDir(root).episodes[0] as Episode).episodeId };
  }

  /** The genuine dataset of `agentStore` (the agent's hex re-hashed) and its harness seal. */
  function genuine(name: string): { out: string; seal: { key: SealKey; seal: string } } {
    const out = join(dir(`${name}-out`), "ds");
    exportDataset({ stores: [agentStore(name).root], out, simulated: true, host: HOST });
    return { out, seal: sealOf(out) };
  }

  /**
   * Replace a dataset's bytes with a forgery that VALIDATES and carries the agent's hex verbatim:
   * the export of a store whose ledger was hand-planted to keep it (a forger who controls every
   * byte of the dataset can write exactly this; validateDataset cannot tell).
   */
  function forge(out: string, name: string): void {
    const { root, id } = agentStore(name);
    EpisodeStore.open(root, { simulated: true, host: HOST }).recordHashed(id, [
      { path: TEXT, value: AGENT_HEX },
    ]);
    const forged = join(dir(`${name}-forged`), "ds");
    exportDataset({ stores: [root], out: forged, simulated: true, host: HOST });
    rmSync(out, { recursive: true });
    cpSync(forged, out, { recursive: true });
  }

  /** The code `importDataset` refuses with ("OTHER" for a non-seal refusal), or null. */
  function refusal(out: string, into: string, seal: { key: SealKey; seal: string }): string | null {
    try {
      importDataset(out, into, seal, HOST);
      return null;
    } catch (e) {
      const msg = String((e as Error).message);
      expect(msg.includes(SMUGGLED.slice(0, 20))).toBe(false);
      if (seal.seal.length > 0) expect(msg.includes(seal.seal)).toBe(false);
      return e instanceof DatasetSealError ? e.code : "OTHER";
    }
  }

  it("a HAND-EDITED dataset that still validates is refused by its seal, and nothing is written", () => {
    const { out, seal } = genuine("he");
    forge(out, "he-f");
    // The forgery validates and carries the agent's hex verbatim.
    expect(validateDataset(out, HOST)).toEqual([]);
    const text = readdirSync(join(out, "episodes"))
      .map((f) => readFileSync(join(out, "episodes", f), "utf8"))
      .join("");
    expect(text.includes(AGENT_HEX)).toBe(true);
    const into = join(dir("he-into"), "s");
    expect(refusal(out, into, seal)).toBe("DATASET_SEAL");
    expect(existsSync(into)).toBe(false);
    // Under a seal the harness key made for these bytes, the import would record the agent's
    // hex in the store's ledger: the seal is the only thing that refuses the forgery.
    const trusted = join(dir("he-trusted"), "s");
    expect(refusal(out, trusted, sealOf(out))).toBeNull();
    const ep = readStoreDir(trusted).episodes[0] as Episode;
    expect(readHashLedger(trusted).holds(episodeScope(ep.episodeId, TEXT), AGENT_HEX)).toBe(true);
  });

  it("refused: another key, another surface's domain, malformed, empty, upper-case, one bit flipped", () => {
    const { out, seal } = genuine("mx");
    const into = () => join(dir("mx-into"), "s");
    const manifest = readFileSync(join(out, "manifest.json"));
    const otherKey = new SealKey(randomBytes(32));
    expect(refusal(out, into(), { key: otherKey, seal: seal.seal })).toBe("DATASET_SEAL");
    for (const domain of [PROOF_SEAL_DOMAIN, CONTAINER_SEAL_DOMAIN])
      expect(
        refusal(out, into(), { key: SEAL_KEY, seal: sealArtifact(SEAL_KEY, domain, manifest) }),
      ).toBe("DATASET_SEAL");
    const good = seal.seal;
    const flipped = `${good.slice(0, 63)}${good.endsWith("0") ? "1" : "0"}`;
    for (const bad of ["", "zz", good.toUpperCase(), good.slice(0, 63), `${good}0`, flipped])
      expect(refusal(out, into(), { key: SEAL_KEY, seal: bad }), bad.slice(0, 8)).toBe(
        "DATASET_SEAL",
      );
    expect(refusal(out, into(), seal)).toBeNull();
    expect(DATASET_SEAL_DOMAIN).not.toBe(PROOF_SEAL_DOMAIN);
    expect(DATASET_SEAL_DOMAIN).not.toBe(CONTAINER_SEAL_DOMAIN);
  });

  it("the seal is checked FIRST: an invalid dataset with a wrong seal is refused by its seal", () => {
    const { out, seal } = genuine("or");
    writeFileSync(join(out, "stray.txt"), "x");
    expect(validateDataset(out, HOST).length).toBeGreaterThan(0);
    const wrong = { key: new SealKey(randomBytes(32)), seal: "0".repeat(64) };
    expect(refusal(out, join(dir("or-a"), "s"), wrong)).toBe("DATASET_SEAL");
    // With the right seal (the manifest is unchanged) it is the validator that refuses.
    expect(refusal(out, join(dir("or-b"), "s"), seal)).toBe("OTHER");
    rmSync(join(out, "manifest.json"));
    expect(refusal(out, join(dir("or-c"), "s"), seal)).toBe("DATASET_SEAL");
  });

  it("sealDataset refuses a dataset that does not validate (DATASET_SEAL_INVALID)", () => {
    const { out } = genuine("si");
    writeFileSync(join(out, "stray.txt"), "x");
    let code: string | null = null;
    try {
      sealDataset(out, SEAL_KEY, HOST);
    } catch (e) {
      code = (e as DatasetSealError).code;
    }
    expect(code).toBe("DATASET_SEAL_INVALID");
  });
});

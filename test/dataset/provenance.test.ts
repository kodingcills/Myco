/**
 * #579 on track U's container: PROVENANCE-BOUND `h-<60 hex>` (O3) and ACCENT FOLDING (O2).
 *
 *  - an agent-supplied `h-<60 hex>` in every hashed field (the episode's text, ids, key and app
 *    names; the record's desktop facts and capture path) is re-hashed, never written as is;
 *  - a harness-produced one (in the caller's hash ledger for this episode id and path, built by
 *    `containerHashLedger` from a container the harness wrote) is kept; elsewhere it is re-hashed;
 *  - export -> import (the container's ledger) -> export is byte-identical, file for file;
 *  - accented identities (and their accent-stripped forms) in every field are digested or refused.
 *
 * Every planted value is a fake word built at run time; no real identity value is printed.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeEpisode,
  closeRecordFields,
  fold,
  hashed,
  hashLedgerOf,
  type JoinedIdentity,
  joinedIdentity,
  RECORD_SCOPE,
} from "../../src/dataset/closed.ts";
import { canonicalJson, type Episode, episodeIdOf } from "../../src/dataset/episode.ts";
import {
  CONTAINER_SEAL_DOMAIN,
  ContainerSealError,
  containerHashLedger,
  type ExportCandidate,
  exportDataset,
  sealContainer,
  sha256Hex,
  validateContainer,
} from "../../src/dataset/export.ts";
import { identityStrings } from "../../src/dataset/hygiene.ts";
import { DATASET_SEAL_DOMAIN } from "../../src/episode/export.ts";
import { episodeScope, HashLedger } from "../../src/export-guard/provenance.ts";
import { SealKey, sealArtifact } from "../../src/export-guard/seal.ts";
import { PROOF_SEAL_DOMAIN } from "../../src/proof/bundle.ts";
import { attempt, candidate } from "./identity-fixture.ts";

/** The harness key of these tests: random bytes made at run time (no key literal is committed). */
const KEY = new SealKey(randomBytes(32));

const made: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `myco-u-pv-${p}-`));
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
const CAFE = `h-${"cafe".repeat(15)}`;
const NO_HOST = { hostIdentity: false, identity: { user: "zz", host: "zz" } } as const;
const NOW = () => new Date("2026-11-27T00:00:00.000Z");
/** The seal the harness writes for a container it wrote (`sealContainer`). */
const sealed = (dir: string) => ({ key: KEY, seal: sealContainer(dir, KEY, NO_HOST) });

/** A candidate carrying `v` in every hashed field of its episode and record. */
function everywhere(v: string, ids = { taskId: v, runId: v }): ExportCandidate {
  const c = candidate(
    {
      task: { ...candidate().episode.task, id: ids.taskId, instruction: v },
      actions: [
        { kind: "type", text: v },
        { kind: "shell", command: v },
        { kind: "key", keys: v },
        { kind: "launch", app: v },
      ],
      observations: [{ afterAction: 0, text: v }],
      plannerModelId: v,
      trialKey: v,
      // A non-real planner id: the attempt is labelled simulated (never mixed into real rows).
      simulated: true,
    },
    ids,
  );
  return { ...c, desktop: { ...c.desktop, backend: v, image: v } };
}

function episodeFields(ep: Episode): Array<readonly [string, unknown]> {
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

const recordOf = (c: ExportCandidate, id = "e".repeat(64)) => ({
  episode: { id },
  desktop: { backend: c.desktop.backend, image: c.desktop.image },
  capture: { path: c.capture?.path ?? "" },
});

describe("O3: an agent-supplied h-<60 hex> is re-hashed in every hashed field", () => {
  it.each([
    ["hex-encoded path", AGENT_HEX],
    ["hex-letter identity", CAFE],
  ])("%s: episode and record fields get the hash of the value", (_l, v) => {
    const joined: JoinedIdentity[] = [["username", "cafe"]];
    const c = everywhere(v);
    const closed = closeEpisode(c.episode, joined);
    for (const [path, out] of episodeFields(closed)) expect(out, path).toBe(hashed(v));
    const rec = closeRecordFields({ ...recordOf(c), capture: { path: v } }, joined);
    expect([rec.desktop.backend, rec.desktop.image, rec.capture.path]).toEqual(
      Array(3).fill(hashed(v)),
    );
  });

  it("through the real export: no agent hex reaches the container, and it validates", () => {
    const r = attempt(everywhere(AGENT_HEX), NO_HOST);
    expect(r.refused).toBeNull();
    expect(r.written.includes(SMUGGLED.slice(0, 40))).toBe(false);
    expect(r.written.includes(hashed(AGENT_HEX))).toBe(true);
    expect(r.valid).toEqual([]);
  });
});

describe("O3: a harness-produced h-<60 hex> is kept, only where the harness produced it", () => {
  it("kept in every episode field and record field the ledger records", () => {
    const c = everywhere(AGENT_HEX);
    const rec = { ...recordOf(c), capture: { path: AGENT_HEX } };
    const ledger = hashLedgerOf([c.episode], [rec]);
    for (const [path, out] of episodeFields(closeEpisode(c.episode, [], ledger)))
      expect(out, path).toBe(AGENT_HEX);
    const kept = closeRecordFields(rec, [], ledger);
    expect([kept.desktop.backend, kept.desktop.image, kept.capture.path]).toEqual(
      Array(3).fill(AGENT_HEX),
    );
  });

  it("re-hashed when recorded for another episode, another path, or the episode's path for a record", () => {
    const c = everywhere(AGENT_HEX);
    const otherEpisode = new HashLedger();
    for (const [path] of episodeFields(c.episode))
      otherEpisode.record(episodeScope("f".repeat(64), path), AGENT_HEX);
    const otherPath = new HashLedger();
    otherPath.record(episodeScope(c.episode.episodeId, "$.task.family"), AGENT_HEX);
    for (const ledger of [otherEpisode, otherPath])
      for (const [path, out] of episodeFields(closeEpisode(c.episode, [], ledger)))
        expect(out, path).toBe(hashed(AGENT_HEX));
    // A record value recorded as an EPISODE path (no `record:` prefix) does not count.
    const asEpisode = new HashLedger();
    asEpisode.record(episodeScope("e".repeat(64), "$.desktop.backend"), AGENT_HEX);
    expect(closeRecordFields(recordOf(c), [], asEpisode).desktop.backend).toBe(hashed(AGENT_HEX));
    const asRecord = new HashLedger();
    asRecord.record(episodeScope("e".repeat(64), `${RECORD_SCOPE}$.desktop.backend`), AGENT_HEX);
    expect(closeRecordFields(recordOf(c), [], asRecord).desktop.backend).toBe(AGENT_HEX);
  });

  it("re-hashed when the ledger holds a DIFFERENT h-<60 hex> at this same episode, path or record field", () => {
    const c = everywhere(AGENT_HEX);
    const other = new HashLedger();
    for (const [path] of episodeFields(c.episode))
      other.record(episodeScope(c.episode.episodeId, path), CAFE);
    for (const f of ["$.desktop.backend", "$.desktop.image", "$.capture.path"])
      other.record(episodeScope("e".repeat(64), `${RECORD_SCOPE}${f}`), CAFE);
    for (const [path, out] of episodeFields(closeEpisode(c.episode, [], other)))
      expect(out, path).toBe(hashed(AGENT_HEX));
    const rec = closeRecordFields({ ...recordOf(c), capture: { path: AGENT_HEX } }, [], other);
    expect([rec.desktop.backend, rec.desktop.image, rec.capture.path]).toEqual(
      Array(3).fill(hashed(AGENT_HEX)),
    );
  });

  it("containerHashLedger refuses a container that does not validate", () => {
    const out = join(tmp("bad"), "ds");
    exportDataset([everywhere(AGENT_HEX, { taskId: "task-1", runId: "run-1" })], {
      outDir: out,
      hygiene: NO_HOST,
      now: NOW,
    });
    // Sealed while it validated; the stray entry after it leaves the manifest (and the seal)
    // intact, so it is the validator that refuses.
    const seal = sealed(out);
    writeFileSync(join(out, "stray.txt"), "x");
    expect(() => containerHashLedger(out, seal, NO_HOST)).toThrow(
      /hash ledger refused: the container is invalid/,
    );
  });

  it("#602 N-b: hashLedgerOf never records a CLOSED path, even holding an exact h-<60 hex>", () => {
    const c = everywhere(AGENT_HEX);
    const rec = { ...recordOf(c), capture: { path: AGENT_HEX } };
    const plain = hashLedgerOf([c.episode], [rec]);
    const planted = {
      ...c.episode,
      task: { ...c.episode.task, family: AGENT_HEX },
    } as unknown as Episode;
    const ledger = hashLedgerOf([planted], [rec]);
    expect(ledger.holds(episodeScope(c.episode.episodeId, "$.task.family"), AGENT_HEX)).toBe(false);
    expect(ledger.size).toBe(plain.size);
    // The open paths of the same episode are still recorded (the walk did reach it).
    expect(ledger.holds(episodeScope(c.episode.episodeId, "$.task.instruction"), AGENT_HEX)).toBe(
      true,
    );
  });
});

describe("#599 follow-up 2: the container importer trust boundary (keyed seal)", () => {
  /**
   * A container the harness wrote, forged as one who controls every byte would: an agent hex
   * planted in the episode's hashed fields, the content-addressed episode id, its file name, the
   * record and every manifest hash recomputed.
   */
  function handEdited(dir: string): void {
    const recordsPath = join(dir, "records.jsonl");
    const oldLine = readFileSync(recordsPath, "utf8").trim();
    const record = JSON.parse(oldLine);
    const oldId: string = record.episode.id;
    const oldFile = join(dir, record.episode.file);
    const planted = JSON.parse(
      readFileSync(oldFile, "utf8").split(hashed(CAFE)).join(AGENT_HEX),
    ) as Episode;
    const newId = episodeIdOf(planted);
    const epText = `${canonicalJson({ ...planted, episodeId: newId })}\n`;
    rmSync(oldFile);
    writeFileSync(join(dir, String(record.episode.file).split(oldId).join(newId)), epText);
    const line = oldLine
      .split(oldId)
      .join(newId)
      .split(record.episode.sha256)
      .join(sha256Hex(epText));
    writeFileSync(recordsPath, `${line}\n`);
    const manifestPath = join(dir, "manifest.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8").split(oldId).join(newId));
    m.records[0].sha256 = sha256Hex(line);
    m.files["records.jsonl"] = sha256Hex(`${line}\n`);
    writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`);
  }

  /** The code `containerHashLedger` refuses with, or null when it builds a ledger. */
  function refusal(dir: string, seal: { key: SealKey; seal: string }): string | null {
    try {
      containerHashLedger(dir, seal, NO_HOST);
      return null;
    } catch (e) {
      const msg = String((e as Error).message);
      expect(msg.includes(SMUGGLED.slice(0, 20))).toBe(false);
      if (seal.seal.length > 0) expect(msg.includes(seal.seal)).toBe(false);
      return e instanceof ContainerSealError ? e.code : "OTHER";
    }
  }

  const harnessContainer = (name: string) => {
    const out = join(tmp(name), "ds");
    exportDataset([everywhere(CAFE, { taskId: "task-1", runId: "run-1" })], {
      outDir: out,
      hygiene: NO_HOST,
      now: NOW,
    });
    return out;
  };

  it("a HAND-EDITED container that still validates is refused: its seal does not hold", () => {
    const out = harnessContainer("he");
    const seal = sealed(out);
    expect(refusal(out, seal)).toBeNull();
    handEdited(out);
    // The forgery validates: no validator can tell who wrote the agent's hex.
    expect(validateContainer(out, NO_HOST)).toEqual([]);
    expect(readFileSync(join(out, "records.jsonl"), "utf8").length).toBeGreaterThan(0);
    expect(refusal(out, seal)).toBe("CONTAINER_SEAL");
    // Sealed by the harness key it would build a ledger keeping the agent's hex: the seal is
    // the only thing that refuses it.
    const forgedId = JSON.parse(readFileSync(join(out, "records.jsonl"), "utf8").trim()).episode.id;
    expect(
      containerHashLedger(out, sealed(out), NO_HOST).holds(
        episodeScope(forgedId, "$.task.instruction"),
        AGENT_HEX,
      ),
    ).toBe(true);
  });

  it("refused: another key, another surface's domain, malformed, empty, upper-case, one bit flipped", () => {
    const out = harnessContainer("mx");
    const good = sealContainer(out, KEY, NO_HOST);
    const manifest = readFileSync(join(out, "manifest.json"));
    const otherKey = new SealKey(randomBytes(32));
    expect(refusal(out, { key: KEY, seal: good })).toBeNull();
    expect(refusal(out, { key: otherKey, seal: good })).toBe("CONTAINER_SEAL");
    for (const domain of [PROOF_SEAL_DOMAIN, DATASET_SEAL_DOMAIN])
      expect(refusal(out, { key: KEY, seal: sealArtifact(KEY, domain, manifest) })).toBe(
        "CONTAINER_SEAL",
      );
    const flipped = `${good.slice(0, 63)}${good.endsWith("0") ? "1" : "0"}`;
    for (const bad of ["", "zz", good.toUpperCase(), good.slice(0, 63), `${good}0`, flipped])
      expect(refusal(out, { key: KEY, seal: bad }), bad.slice(0, 8)).toBe("CONTAINER_SEAL");
    expect(CONTAINER_SEAL_DOMAIN).not.toBe(PROOF_SEAL_DOMAIN);
    expect(CONTAINER_SEAL_DOMAIN).not.toBe(DATASET_SEAL_DOMAIN);
  });

  it("the seal is checked FIRST: an invalid container with a wrong seal is refused by its seal", () => {
    const out = harnessContainer("or");
    writeFileSync(join(out, "stray.txt"), "x");
    expect(validateContainer(out, NO_HOST).length).toBeGreaterThan(0);
    expect(refusal(out, { key: new SealKey(randomBytes(32)), seal: "0".repeat(64) })).toBe(
      "CONTAINER_SEAL",
    );
    // A container with no manifest at all is refused by its seal too.
    rmSync(join(out, "manifest.json"));
    expect(refusal(out, { key: KEY, seal: "0".repeat(64) })).toBe("CONTAINER_SEAL");
  });

  it("sealContainer refuses a container that does not validate (CONTAINER_SEAL_INVALID)", () => {
    const out = harnessContainer("si");
    writeFileSync(join(out, "stray.txt"), "x");
    let code: string | null = null;
    try {
      sealContainer(out, KEY, NO_HOST);
    } catch (e) {
      code = (e as ContainerSealError).code;
    }
    expect(code).toBe("CONTAINER_SEAL_INVALID");
  });
});

describe("O3: export -> import -> export is byte-identical", () => {
  function files(dir: string): string {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : 1,
      )) {
        const p = rel === "" ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) walk(p);
        else out.push(`${p}\n${readFileSync(join(dir, p), "utf8")}`);
      }
    };
    walk("");
    return out.join("\u0000");
  }

  it("re-exporting a container's own episodes under its ledger writes the same bytes", () => {
    const ids = { taskId: "task-1", runId: "run-1" };
    const c = everywhere(AGENT_HEX, ids);
    const original = {
      ...c,
      capture: { ...(c.capture as NonNullable<typeof c.capture>), path: CAFE },
    };
    const first = join(tmp("rt1"), "ds");
    exportDataset([original], { outDir: first, hygiene: NO_HOST, now: NOW });
    expect(validateContainer(first, NO_HOST)).toEqual([]);

    // Import: the container's ledger, and its episodes and records back as candidates.
    const ledger = containerHashLedger(first, sealed(first), NO_HOST);
    expect(ledger.size).toBeGreaterThan(0);
    const record = JSON.parse(readFileSync(join(first, "records.jsonl"), "utf8").trim());
    const ep = JSON.parse(readFileSync(join(first, record.episode.file), "utf8")) as Episode;
    const again: ExportCandidate = {
      ...original,
      episode: ep,
      gate: {
        ...(original.gate as NonNullable<typeof original.gate>),
        request: { taskId: ep.task.id, runId: ep.provenance.runId },
      },
      capture: {
        ...(original.capture as NonNullable<typeof original.capture>),
        path: record.capture.path,
      },
      desktop: {
        ...original.desktop,
        backend: record.desktop.backend,
        image: record.desktop.image,
      },
    };
    const second = join(tmp("rt2"), "ds");
    exportDataset([again], { outDir: second, hygiene: NO_HOST, now: NOW, hashLedger: ledger });
    expect(files(second)).toBe(files(first));

    // Without the ledger the same import is re-hashed (the ledger is what keeps the values).
    const third = join(tmp("rt3"), "ds");
    exportDataset([again], { outDir: third, hygiene: NO_HOST, now: NOW });
    expect(files(third)).not.toBe(files(first));
  });
});

describe("O2: accent folding (NFD, combining marks removed) on both sides", () => {
  it("fold matches accent-stripped and transliterated forms, both ways", () => {
    for (const [configured, written] of [
      ["josé", "JOSE"],
      ["JOSE", "josé"],
      ["reña", "rena"],
      ["Søren", "SOREN"],
      ["Łukasz", "lukasz"],
      ["Ærø", "AERO"],
      ["josé", "JOSÉ"],
    ] as const)
      expect(fold(written), `${configured} ~ ${written}`).toBe(fold(configured));
  });

  const NAME = ["Qzjosé", "Qzreña"].join(" ");
  const ASCII = "QZJOSE_QZRENA";
  const identityFile = (line: string) => {
    const p = join(tmp("id"), "identity.txt");
    writeFileSync(p, `${line}\n`);
    return p;
  };

  it("an accented identity's ASCII form, and the reverse, in every hashed field is digested", () => {
    for (const [configured, written] of [
      [NAME, ASCII],
      ["Qzjose Qzrena", "QzJosé-QzReña"],
    ] as const) {
      const joined = identityStrings({ ...NO_HOST, identityFile: identityFile(configured) });
      const c = everywhere(written);
      for (const [path, out] of episodeFields(closeEpisode(c.episode, joined)))
        expect(out, path).toBe(hashed(written));
      const rec = closeRecordFields({ ...recordOf(c), capture: { path: written } }, joined);
      expect([rec.desktop.backend, rec.desktop.image, rec.capture.path]).toEqual(
        Array(3).fill(hashed(written)),
      );
    }
  });

  it("an accented identity's ASCII form in a closed pattern field refuses the export (LEAK)", () => {
    const hygiene = { ...NO_HOST, identityFile: identityFile(NAME) };
    const joined = identityStrings(hygiene);
    const base = candidate();
    for (const [path, ep] of [
      [
        "$.task.family",
        { ...base.episode, task: { ...base.episode.task, family: "qzjose-qzrena" } },
      ],
      [
        "$.task.taskSetVersion",
        { ...base.episode, task: { ...base.episode.task, taskSetVersion: ASCII } },
      ],
    ] as const) {
      expect(
        joinedIdentity(closeEpisode(ep as Episode, joined), joined).map((h) => h.path),
      ).toContain(path);
    }
    const r = attempt(
      candidate({ task: { ...base.episode.task, taskSetVersion: ASCII } }),
      hygiene,
    );
    expect(r.refused?.code).toBe("LEAK");
    expect(r.refused?.message.toLowerCase().includes("qzjose")).toBe(false);
  });
});

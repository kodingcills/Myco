/**
 * #599 N3 (#883 round 1): the bytes the importer checks are the bytes it uses. `importDataset`
 * (episode dataset) and `containerHashLedger` (track U container) read each file of the sealed
 * artifact ONCE: the seal is checked over the manifest bytes, the validator checks those same
 * bytes plus every other file, and the import / ledger uses exactly what was checked.
 *
 * `node:fs` is wrapped so that a test can (a) count the reads of each artifact file and (b) swap a
 * file on disk right after its first read, as a concurrent local writer could. A re-read after the
 * check would pick up the swapped bytes; these tests fail if it does. Keys are run-time random
 * bytes. No network, no model, no VM.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({
  /** Count reads of paths under this directory (null: count nothing). */
  root: null as string | null,
  reads: new Map<string, number>(),
  /** After the first read of `target`, overwrite it with `swap` (a concurrent writer). */
  target: null as string | null,
  swap: null as Buffer | null,
  /** `existsSync` answers false for this path once, then the file appears (an export race). */
  raceExists: null as { path: string; plant: string } | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const out = actual.readFileSync(...args);
    const p = args[0];
    if (typeof p === "string" && hook.root !== null && p.startsWith(hook.root)) {
      hook.reads.set(p, (hook.reads.get(p) ?? 0) + 1);
      if (p === hook.target && hook.swap !== null) {
        actual.writeFileSync(p, hook.swap);
        hook.swap = null;
      }
    }
    return out;
  }) as typeof actual.readFileSync;
  const existsSync = ((p: Parameters<typeof actual.existsSync>[0]) => {
    const race = hook.raceExists;
    if (race !== null && p === race.path) {
      hook.raceExists = null;
      const answer = actual.existsSync(p);
      // Another writer creates the file right after the check said "absent".
      actual.writeFileSync(race.path, race.plant);
      return answer;
    }
    return actual.existsSync(p);
  }) as typeof actual.existsSync;
  return {
    ...actual,
    default: { ...actual, readFileSync, existsSync },
    readFileSync,
    existsSync,
  };
});

// Imported after the mock is registered (vitest hoists vi.mock above these imports).
const {
  containerHashLedger,
  exportDataset: exportContainer,
  sealContainer,
} = await import("../../src/dataset/export.ts");
const { exportDataset, importDataset, sealDataset } = await import("../../src/episode/export.ts");
const { main: episodesMain, sealPathOf } = await import("../../src/episode/cli.ts");
const { EpisodeRecorder } = await import("../../src/episode/recorder.ts");
const { EpisodeStore, readStoreDir } = await import("../../src/episode/store.ts");
const { closeEpisode } = await import("../../src/episode/closed.ts");
const { canonicalJson } = await import("../../src/episode/validate.ts");
const { SealKey } = await import("../../src/export-guard/seal.ts");
const { draft, HOST } = await import("../episode/helpers.ts");
const { candidate } = await import("../dataset/identity-fixture.ts");

const KEY = new SealKey(randomBytes(32));
const NO_HOST = { hostIdentity: false, identity: { user: "zz", host: "zz" } } as const;
const NOW = () => new Date("2026-11-27T00:00:00.000Z");

const made: string[] = [];
const tmp = (p: string) => {
  const d = fs.mkdtempSync(join(tmpdir(), `myco-n3-${p}-`));
  made.push(d);
  return d;
};
afterEach(() => {
  hook.root = null;
  hook.target = null;
  hook.swap = null;
  hook.raceExists = null;
  hook.reads.clear();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Every file under `dir`, as absolute paths. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out.sort();
}

/** A blob-free simulated episode store with two episodes, exported and sealed. */
function sealedDataset() {
  const store = join(tmp("es"), "s");
  const s = EpisodeStore.open(store, { simulated: true, host: HOST });
  for (let i = 0; i < 2; i++) {
    const rec = new EpisodeRecorder({ host: HOST });
    rec.action({ kind: "shell", command: `echo ${i}` });
    const snap = rec.snapshot();
    s.record(
      draft({
        actions: snap.actions,
        observations: snap.observations,
        provenance: { ...draft().provenance, runId: `run-n3-${i}` },
      }),
      snap.blobs,
    );
  }
  const out = join(tmp("eo"), "ds");
  exportDataset({ stores: [store], out, simulated: true, host: HOST });
  return { store, out, seal: { key: KEY, seal: sealDataset(out, KEY, HOST) } };
}

/** A track U container with two records, exported and sealed. */
function sealedContainer() {
  const out = join(tmp("co"), "ds");
  exportContainer(
    [
      candidate({}, { taskId: "task-n3-a", runId: "run-n3-a" }),
      candidate({}, { taskId: "task-n3-b", runId: "run-n3-b" }),
    ],
    { outDir: out, hygiene: NO_HOST, now: NOW },
  );
  return { out, seal: { key: KEY, seal: sealContainer(out, KEY, NO_HOST) } };
}

describe("#599 N3: importDataset reads each dataset file once and imports the checked bytes", () => {
  it("every file of the dataset is read exactly once during the import", () => {
    const { out, seal } = sealedDataset();
    hook.root = out + sep;
    importDataset(out, join(tmp("ei"), "s"), seal, HOST);
    const files = filesUnder(out);
    expect(files.length).toBe(3);
    for (const f of files) expect(hook.reads.get(f)).toBe(1);
  });

  it("an episode file swapped on disk after it was checked is never imported", () => {
    const { store, out, seal } = sealedDataset();
    const [a, b] = filesUnder(join(out, "episodes"));
    hook.root = out + sep;
    hook.target = a ?? null;
    hook.swap = fs.readFileSync(b as string);
    const into = join(tmp("es2"), "s");
    const results = importDataset(out, into, seal, HOST);
    expect(hook.swap).toBeNull(); // the swap happened
    expect(results.every((r) => r.status === "written")).toBe(true);
    // The store holds both original episodes, not B twice.
    expect(
      readStoreDir(into)
        .episodes.map((e) => canonicalJson(e))
        .sort(),
    ).toEqual(
      readStoreDir(store)
        .episodes.map((e) => canonicalJson(closeEpisode(e)))
        .sort(),
    );
  });

  it("sealDataset seals the manifest bytes it validated (one read)", () => {
    const { out } = sealedDataset();
    hook.root = out + sep;
    sealDataset(out, KEY, HOST);
    for (const f of filesUnder(out)) expect(hook.reads.get(f)).toBe(1);
  });
});

describe("#599 N3: containerHashLedger reads each container file once and uses the checked bytes", () => {
  it("every file the ledger depends on is read exactly once", () => {
    const { out, seal } = sealedContainer();
    hook.root = out + sep;
    containerHashLedger(out, seal, NO_HOST);
    const used = [
      join(out, "manifest.json"),
      join(out, "records.jsonl"),
      ...filesUnder(join(out, "episodes")),
    ];
    expect(used.length).toBe(4);
    for (const f of used) expect(hook.reads.get(f)).toBe(1);
  });

  it("an episode file swapped on disk after it was checked never reaches the ledger", () => {
    const { out, seal } = sealedContainer();
    const expected = containerHashLedger(out, seal, NO_HOST).entries();
    expect(expected.length).toBeGreaterThan(0);
    const [a, b] = filesUnder(join(out, "episodes"));
    hook.root = out + sep;
    hook.target = a ?? null;
    hook.swap = fs.readFileSync(b as string);
    const ledger = containerHashLedger(out, seal, NO_HOST);
    expect(hook.swap).toBeNull();
    expect(ledger.entries()).toEqual(expected);
  });

  it("records.jsonl swapped on disk after it was checked never reaches the ledger", () => {
    const { out, seal } = sealedContainer();
    const expected = containerHashLedger(out, seal, NO_HOST).entries();
    const recs = join(out, "records.jsonl");
    const lines = fs.readFileSync(recs, "utf8").split("\n").filter(Boolean);
    hook.root = out + sep;
    hook.target = recs;
    // Only the first record: a re-read would build a smaller ledger.
    hook.swap = Buffer.from(`${lines[0]}\n`);
    const ledger = containerHashLedger(out, seal, NO_HOST);
    expect(hook.swap).toBeNull();
    expect(ledger.entries()).toEqual(expected);
  });

  it("sealContainer seals the manifest bytes it validated (one read)", () => {
    const { out } = sealedContainer();
    hook.root = out + sep;
    sealContainer(out, KEY, NO_HOST);
    expect(hook.reads.get(join(out, "manifest.json"))).toBe(1);
  });
});

describe("#599 N2: export writes the seal file with the wx flag", () => {
  it("a seal file that appears after the existence check is never overwritten", async () => {
    const { store } = sealedDataset();
    const keyFile = join(tmp("nk"), "seal.key");
    fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    const out = join(tmp("nx"), "ds");
    hook.raceExists = { path: sealPathOf(out), plant: "keep\n" };
    let err = "";
    const stderr = new PassThrough();
    stderr.on("data", (c) => {
      err += String(c);
    });
    const code = await episodesMain(
      ["export", "--from", store, "--out", out, "--simulated", "--seal-key-file", keyFile],
      { stdout: new PassThrough(), stderr },
    );
    expect(hook.raceExists).toBeNull(); // the race happened
    expect(code).toBe(1);
    expect(fs.readFileSync(sealPathOf(out), "utf8")).toBe("keep\n");
    // Codes only: the refusal names no path.
    expect(err).toMatch(/export refused: the seal file already exists/);
    expect(err.includes(out)).toBe(false);
  });
});

/**
 * Every export surface writes through the shared helper's backstop AT RUN TIME (TIF-98, part 2):
 * the routing lint proves it statically (`routing.test.ts`); this file proves it dynamically.
 *
 * How: only the backstop's default identity (`hostIdentity` in `src/leak-guard/detect.ts`, which
 * no surface imports) gets one planted "account", a plain word that every output of the surface
 * under test holds as a closed value (`capture`, `records`, `doctype`). The surface's own closer
 * and checks are unchanged and pass; only the helper's backstop can refuse. Each surface must then
 * refuse with its own error, name the class (never the value), and leave nothing written. Without
 * the plant the same writer succeeds (the control), so the refusal is the backstop's.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportRefused } from "../../src/dataset/export.ts";
import {
  datasetExport,
  episodeExport,
  type Producer,
  proofBundle,
  WriterFailed,
} from "./produce.ts";

const plant = vi.hoisted(() => ({ users: [] as string[] }));

vi.mock("../../src/leak-guard/detect.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/leak-guard/detect.ts")>();
  return {
    ...real,
    hostIdentity: (root: string) => {
      const id = real.hostIdentity(root);
      return { ...id, users: [...id.users, ...plant.users] };
    },
  };
});

const made: string[] = [];
afterEach(() => {
  plant.users = [];
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(p: Producer, planted: readonly string[]) {
  const scratch = mkdtempSync(join(tmpdir(), "myco-surface-"));
  made.push(scratch);
  plant.users = [...planted];
  try {
    return { scratch, produced: await p.run(scratch), error: undefined };
  } catch (error) {
    return { scratch, produced: undefined, error };
  }
}

/** Every regular file under `dir` (none when it does not exist). */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => e.name);
}

describe("each export surface's output passes the helper's backstop before any byte is written", () => {
  it("the episode export refuses with its own error and writes no file", async () => {
    const ok = await run(episodeExport, []);
    expect(ok.error).toBeUndefined();
    expect(filesUnder(ok.produced?.outDir ?? "")).toContain("manifest.json");

    const r = await run(episodeExport, ["capture"]);
    expect(r.error).toBeInstanceOf(WriterFailed);
    const log = (r.error as WriterFailed).log;
    expect(log).toMatch(
      /export refused: outward write refused: BACKSTOP at episodes\/\S+\.json \(username\)/,
    );
    expect(filesUnder(join(r.scratch, "dataset"))).toEqual([]);
  });

  it("track U's container refuses as LEAK (username) and leaves no output or staging dir", async () => {
    const ok = await run(datasetExport, []);
    expect(ok.error).toBeUndefined();
    expect(filesUnder(ok.produced?.outDir ?? "")).toContain("records.jsonl");

    const r = await run(datasetExport, ["capture"]);
    expect(r.error).toBeInstanceOf(ExportRefused);
    expect(r.error).toMatchObject({ code: "LEAK", detail: "username" });
    expect(readdirSync(r.scratch)).toEqual([]);
  });

  it("track Q's bundle export refuses (PROOF_OUT, outward backstop) and writes no bundle", async () => {
    const ok = await run(proofBundle, []);
    expect(ok.error).toBeUndefined();
    expect(filesUnder(ok.produced?.outDir ?? "").sort()).toEqual(["bundle.json", "report.html"]);

    const r = await run(proofBundle, ["records"]);
    expect(r.error).toBeInstanceOf(WriterFailed);
    expect((r.error as WriterFailed).message).toMatch(/proof export exited/);
    expect((r.error as WriterFailed).log).toMatch(/PROOF_OUT.*username \(outward backstop\)/);
    expect(filesUnder(join(r.scratch, "out"))).toEqual([]);
  });

  it("track Q's report refuses the same way and writes no report", async () => {
    const r = await run(proofBundle, ["doctype"]);
    expect(r.error).toBeInstanceOf(WriterFailed);
    expect((r.error as WriterFailed).message).toMatch(/proof report exited/);
    expect((r.error as WriterFailed).log).toMatch(/PROOF_OUT.*username \(outward backstop\)/);
    expect(filesUnder(join(r.scratch, "out"))).toEqual(["bundle.json"]);
  });

  it("no refusal prints the planted value", async () => {
    for (const [p, word] of [
      [episodeExport, "capture"],
      [proofBundle, "records"],
    ] as const) {
      const r = await run(p, [word]);
      expect((r.error as WriterFailed).log).toMatch(/username/);
      expect((r.error as WriterFailed).log).not.toContain(word);
    }
    const d = await run(datasetExport, ["capture"]);
    expect((d.error as Error).message).not.toContain("capture");
  });
});

/**
 * #814: the producer side of a pack's digest manifest (lead ruling on #787, D3). One emitter,
 * `writePackDigests` (`src/m2/pack-digests.ts`), finalizes a pack: the manifest it writes must
 * verify with the benchmark site's own check (`src/benchmark/site/packs.ts`) and with
 * `sha256sum -c`, a changed, missing or extra pack file must fail it, and a halted, interrupted,
 * simulated or experiment-only pack must get no manifest at all. The M2 pack CLI
 * (`scripts/m2-evidence-check.ts`) checks the manifest too, so it and the site agree.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DIGESTS_DIR, digestManifestErrors, PACKS_ROOT } from "../../src/benchmark/site/packs.ts";
import { AB_PACK_SCHEMA } from "../../src/m2/ab-pack.ts";
import { anchorPathFor } from "../../src/m2/attempt-ledger.ts";
import {
  digestManifestPathFor,
  packDigestErrors,
  readPackFiles,
  runControlErrors,
  writePackDigests,
} from "../../src/m2/pack-digests.ts";
import { manifest, r1Trials, type Trial, writePack } from "./pack-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const T = 120_000;
const noRuns = () => ({ ok: false, detail: "no run directories expected" });
const opts = { validateRuns: noRuns };

/**
 * A fixture R1 pack with NO digest manifest (the fixture writes one for the tests that check
 * other things; this file tests the emitter, so it starts without one).
 */
function bare(name = "m2-r1", trials: Trial[] = r1Trials(), m: unknown = manifest()): string {
  const root = mkdtempSync(join(tmpdir(), "m2-digests-"));
  const dir = writePack(name, trials, m, root);
  rmSync(join(root, DIGESTS_DIR), { recursive: true, force: true });
  return dir;
}

/** `sha256sum -c` (or `shasum -a 256 -c`) of pack `dir`'s manifest, in the pack's parent. */
function sha256sumCheck(dir: string) {
  const manifestRel = `${DIGESTS_DIR}/${dir.split("/").at(-1)}.sha256`;
  const has = spawnSync("sha256sum", ["--version"]).status === 0;
  const [cmd, args] = has
    ? ["sha256sum", ["-c", "--strict", manifestRel]]
    : ["shasum", ["-a", "256", "-c", manifestRel]];
  return spawnSync(cmd, args as string[], { cwd: dirname(dir), encoding: "utf8" });
}

const tsx = (script: string, args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: T,
  });

describe("writePackDigests: a finished pack gets its manifest (#814)", () => {
  it("writes the canonical manifest at <parent>/pack-digests/<pack>.sha256, pinning every file and the anchor", () => {
    const dir = bare();
    const r = writePackDigests(dir, opts);
    expect(r).toMatchObject({
      written: true,
      path: join(dirname(dir), DIGESTS_DIR, "m2-r1.sha256"),
    });
    if (!r.written) throw new Error("not written");
    const bytes = readFileSync(r.path);
    // The page digest is the SHA-256 of the manifest's raw bytes.
    expect(r.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    const text = bytes.toString("utf8");
    const lines = text.trimEnd().split("\n");
    // Every pack file and the anchor, sorted, sha256sum format, paths below the pack's parent.
    const expected = [...readdirSync(dir).map((f) => `m2-r1/${f}`), "attempt-anchors/m2-r1.jsonl"];
    expect(lines.map((l) => l.slice(66)).sort()).toEqual(expected.sort());
    expect(lines.map((l) => l.slice(66))).toEqual(
      [...lines.map((l) => l.slice(66))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    for (const l of lines) expect(l).toMatch(/^[0-9a-f]{64} {2}\S+$/);
    expect(r.files).toBe(expected.length);
    // No temporary file is left behind in pack-digests/.
    expect(readdirSync(dirname(r.path))).toEqual(["m2-r1.sha256"]);
  });

  it("verifies with the site's own manifest check and with sha256sum -c", () => {
    const dir = bare();
    expect(writePackDigests(dir, opts).written).toBe(true);
    const bytes = readFileSync(digestManifestPathFor(dir));
    expect(digestManifestErrors(bytes, readPackFiles(dir).files)).toEqual([]);
    expect(packDigestErrors(dir)).toEqual([]);
    const check = sha256sumCheck(dir);
    expect(check.stderr).toBe("");
    expect(check.status).toBe(0);
    // The site names the files below PACKS_ROOT, as a committed pack is.
    expect(readPackFiles(dir).files.every((f) => f.path.startsWith(`${PACKS_ROOT}/`))).toBe(true);
  });

  it("is idempotent for an unchanged pack and never overwrites a different manifest", () => {
    const dir = bare();
    const first = writePackDigests(dir, opts);
    const again = writePackDigests(dir, opts);
    expect(again).toEqual(first);
    const foreign = `${"0".repeat(64)}  m2-r1/pack.json\n`;
    writeFileSync(digestManifestPathFor(dir), foreign);
    const r = writePackDigests(dir, opts);
    expect(r.written).toBe(false);
    if (!r.written)
      expect(r.reasons[0]).toMatch(/exists and differs: a digest manifest is never overwritten/);
    expect(readFileSync(digestManifestPathFor(dir), "utf8")).toBe(foreign);
  });
});

describe("a changed, missing or extra pack file fails the manifest (#814)", () => {
  const finished = () => {
    const dir = bare();
    expect(writePackDigests(dir, opts).written).toBe(true);
    expect(packDigestErrors(dir)).toEqual([]);
    return dir;
  };

  it("a changed pack file fails the site's check and sha256sum -c", () => {
    const dir = finished();
    writeFileSync(join(dir, "ops.jsonl"), `${readFileSync(join(dir, "ops.jsonl"), "utf8")}\n`);
    expect(packDigestErrors(dir).length).toBeGreaterThan(0);
    expect(sha256sumCheck(dir).status).not.toBe(0);
  });

  it("a changed attempt anchor fails it", () => {
    const dir = finished();
    writeFileSync(anchorPathFor(dir), `${readFileSync(anchorPathFor(dir), "utf8")}\n`);
    expect(packDigestErrors(dir).length).toBeGreaterThan(0);
    expect(sha256sumCheck(dir).status).not.toBe(0);
  });

  it("a missing pack file fails it", () => {
    const dir = finished();
    unlinkSync(join(dir, "grades.jsonl"));
    expect(packDigestErrors(dir).length).toBeGreaterThan(0);
    expect(sha256sumCheck(dir).status).not.toBe(0);
  });

  it("an extra pack file, at any depth, fails it", () => {
    const dir = finished();
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "extra.csv"), "a,b\n");
    expect(packDigestErrors(dir).length).toBeGreaterThan(0);
  });

  it("a missing manifest fails it", () => {
    const dir = finished();
    unlinkSync(digestManifestPathFor(dir));
    expect(packDigestErrors(dir).length).toBeGreaterThan(0);
  });

  it("a manifest that is a symlink fails it", () => {
    const dir = finished();
    const at = digestManifestPathFor(dir);
    const real = join(dirname(dir), "elsewhere.sha256");
    writeFileSync(real, readFileSync(at));
    unlinkSync(at);
    symlinkSync(real, at);
    expect(packDigestErrors(dir)).toEqual([
      "m2-r1.sha256: the digest manifest is not a regular file",
    ]);
  });
});

describe("a halted, interrupted, simulated or experiment pack gets no manifest (#814)", () => {
  /** Refused, with a reason matching `reason`, and nothing written to pack-digests/. */
  const refused = (dir: string, reason: RegExp) => {
    const r = writePackDigests(dir, opts);
    expect(r.written).toBe(false);
    if (!r.written) expect(r.reasons.some((e) => reason.test(e))).toBe(true);
    expect(existsSync(digestManifestPathFor(dir))).toBe(false);
    const digests = join(dirname(dir), DIGESTS_DIR);
    expect(existsSync(digests) ? readdirSync(digests) : []).toEqual([]);
  };

  it.each(["PAUSE", "pilot.lock", "live-status.json", "pilot-progress.jsonl", "progress.json"])(
    "halted: a run-control file %s in the pack",
    (f) => {
      const dir = bare();
      writeFileSync(join(dir, f), "");
      refused(dir, new RegExp(`run-control file ${f.replace(".", "\\.")}`));
    },
  );

  it("halted: a run-control file deep in the pack, in any case", () => {
    const dir = bare();
    mkdirSync(join(dir, "runs", "t1"), { recursive: true });
    writeFileSync(join(dir, "runs", "t1", "pause"), "");
    refused(dir, /run-control file runs\/t1\/pause/);
  });

  it("interrupted: a .tmp leftover of an atomic write", () => {
    const dir = bare();
    writeFileSync(join(dir, "arm.jsonl.tmp-123"), "");
    refused(dir, /leftover of an interrupted write/);
  });

  it("interrupted: fewer rows than the pack expects", () => {
    const dir = bare("m2-r1", r1Trials().slice(0, 90));
    refused(dir, /^pack check: /);
  });

  it.each(["SIMULATED", "EXPERIMENT", "MOCK", "SMOKE", "PLUMBING", "DRY_RUN", "FIXTURE"])(
    "a %s marker in the pack",
    (marker) => {
      const dir = bare();
      writeFileSync(join(dir, marker), "");
      refused(dir, new RegExp(`^the pack holds the marker ${marker} at ${marker}:`));
    },
  );

  it("simulated rows: a planner that is not a Claude model id", () => {
    const sim = r1Trials().map((t) => ({
      ...t,
      arm: { ...t.arm, plannerModelId: "simulated:scripted-credulous" },
    }));
    refused(bare("m2-r1", sim), /^provenance: .*simulated rows are never evidence/);
  });

  it.each(["m2-r1-mock", "m2-smoke", "m2-plumbing-r1", "m2-r1-sim"])(
    "a non-result label in the pack's name: %s",
    (name) => {
      refused(bare(name), /non-result label/);
    },
  );

  it("a corrections A/B pack is experiment-only", () => {
    const dir = bare();
    writeFileSync(join(dir, "pack.json"), `${JSON.stringify({ schema: AB_PACK_SCHEMA })}\n`);
    refused(dir, /only an M2 evidence pack is published/);
  });

  it("a directory not named m2-*", () => {
    refused(bare("r1-pack"), /a pack directory is named m2-<name>/);
  });

  it("a symlink in the pack", () => {
    const dir = bare();
    symlinkSync(join(dir, "arm.jsonl"), join(dir, "arm-link.jsonl"));
    refused(dir, /not a regular file/);
  });

  it("runControlErrors names nothing in a finished pack", () => {
    expect(runControlErrors(["pack.json", "arm.jsonl", "runs/t1/attestation.json"])).toEqual([]);
  });
});

describe("the CLIs (#814)", () => {
  it(
    "m2-pack-digests write finalizes a pack, check verifies it, and both refuse what they must",
    () => {
      const dir = bare();
      const w = tsx("m2-pack-digests.ts", ["write", dir]);
      expect(w.stderr).toBe("");
      expect(w.status).toBe(0);
      expect(JSON.parse(w.stdout)).toMatchObject({
        written: true,
        path: digestManifestPathFor(dir),
      });
      expect(tsx("m2-pack-digests.ts", ["check", dir]).status).toBe(0);
      writeFileSync(join(dir, "extra.txt"), "x\n");
      const c = tsx("m2-pack-digests.ts", ["check", dir]);
      expect(c.status).toBe(1);
      expect(c.stderr).toMatch(/^ERROR /m);

      const sim = bare();
      writeFileSync(join(sim, "SIMULATED"), "");
      const r = tsx("m2-pack-digests.ts", ["write", sim]);
      expect(r.status).toBe(3);
      expect(r.stderr).toMatch(/^REFUSED .*SIMULATED/m);
      expect(existsSync(digestManifestPathFor(sim))).toBe(false);

      expect(tsx("m2-pack-digests.ts", []).status).toBe(2);
      expect(tsx("m2-pack-digests.ts", ["write"]).status).toBe(2);
      expect(tsx("m2-pack-digests.ts", ["bogus", dir]).status).toBe(2);
    },
    T,
  );

  it(
    "m2-evidence-check refuses a pack without its manifest, and a stray file in pack-digests/",
    () => {
      const dir = bare();
      const root = dirname(dir);
      const missing = tsx("m2-evidence-check.ts", ["--all", "--root", root]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toMatch(/ERROR \S*m2-r1: digests: no committed digest manifest/);

      expect(writePackDigests(dir, opts).written).toBe(true);
      const ok = tsx("m2-evidence-check.ts", ["--all", "--root", root]);
      expect(ok.stderr).toBe("");
      expect(ok.status).toBe(0);

      writeFileSync(join(root, DIGESTS_DIR, "m2-gone.sha256"), "");
      const stray = tsx("m2-evidence-check.ts", ["--all", "--root", root]);
      expect(stray.status).toBe(1);
      expect(stray.stderr).toMatch(/ERROR \S*pack-digests: pack-digests\/m2-gone\.sha256: /);
    },
    T,
  );
});

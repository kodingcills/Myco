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
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectPacks,
  DIGESTS_DIR,
  digestManifestErrors,
  PACKS_ROOT,
} from "../../src/benchmark/site/packs.ts";
import { AB_PACK_SCHEMA } from "../../src/m2/ab-pack.ts";
import { anchorPathFor } from "../../src/m2/attempt-ledger.ts";
import {
  type DigestWriteSteps,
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

/** Write steps that record each call, then do the real step (or what `over` says). */
function recordingSteps(over: Partial<DigestWriteSteps> = {}) {
  const calls: string[][] = [];
  const steps: DigestWriteSteps = {
    writeNew: (path, bytes) => {
      calls.push(["writeNew", path]);
      (over.writeNew ?? ((p, b) => writeFileSync(p, b, { flag: "wx" })))(path, bytes);
    },
    rename: (from, to) => {
      calls.push(["rename", from, to]);
      (over.rename ?? renameSync)(from, to);
    },
  };
  return { calls, steps };
}

describe("writePackDigests: written last, atomically (#814; round-1 verdict B1, V1 and V2)", () => {
  it("writes a temporary file in pack-digests/, then renames it onto <pack>.sha256", () => {
    const dir = bare();
    const at = digestManifestPathFor(dir);
    const { calls, steps } = recordingSteps();
    const r = writePackDigests(dir, { ...opts, steps });
    expect(r.written).toBe(true);
    expect(calls.map((c) => c[0])).toEqual(["writeNew", "rename"]);
    const [, tmp] = calls[0] as [string, string];
    // The temporary file is never the manifest itself, and sits beside it (same file system).
    expect(tmp).not.toBe(at);
    expect(dirname(tmp)).toBe(dirname(at));
    expect(basename(tmp)).toMatch(/^\.m2-r1\.sha256\.tmp-/);
    expect(calls[1]).toEqual(["rename", tmp, at]);
    expect(readdirSync(dirname(at))).toEqual(["m2-r1.sha256"]);
  });

  it("a write that dies before the rename leaves no manifest and no temporary file", () => {
    const dir = bare();
    const at = digestManifestPathFor(dir);
    const { steps } = recordingSteps({
      rename: () => {
        throw new Error("killed before the rename");
      },
    });
    expect(() => writePackDigests(dir, { ...opts, steps })).toThrow(/killed before the rename/);
    expect(existsSync(at)).toBe(false);
    expect(readdirSync(dirname(at))).toEqual([]);
    // The next write is unaffected.
    expect(writePackDigests(dir, opts).written).toBe(true);
  });

  it("a temporary file left by a crashed run with the same pid does not block the next write", () => {
    const dir = bare();
    const at = digestManifestPathFor(dir);
    mkdirSync(dirname(at), { recursive: true });
    const stale = join(dirname(at), `.m2-r1.sha256.tmp-${process.pid}`);
    writeFileSync(stale, "half a manifest");
    const r = writePackDigests(dir, opts);
    expect(r.written).toBe(true);
    expect(readFileSync(stale, "utf8")).toBe("half a manifest");
  });

  it("a pack file changed between the rename and the re-read: the manifest is removed and the write refused", () => {
    const dir = bare();
    const at = digestManifestPathFor(dir);
    const { steps } = recordingSteps({
      rename: (from, to) => {
        renameSync(from, to);
        writeFileSync(join(dir, "ops.jsonl"), `${readFileSync(join(dir, "ops.jsonl"), "utf8")}\n`);
      },
    });
    const r = writePackDigests(dir, { ...opts, steps });
    expect(r.written).toBe(false);
    if (!r.written) {
      expect(r.reasons[0]).toMatch(/^a pack file changed while its digest manifest was written/);
      expect(r.reasons.slice(1).some((e) => /m2-r1\/ops\.jsonl/.test(e))).toBe(true);
    }
    expect(existsSync(at)).toBe(false);
    expect(readdirSync(dirname(at))).toEqual([]);
  });

  it("the manifest pins the pack the refusals were decided on, never a later read of it", () => {
    // validate-live runs inside the refusal checks, after the pack's files were read. A
    // SIMULATED marker that appears then must never be pinned.
    const root = mkdtempSync(join(tmpdir(), "m2-digests-"));
    const dir = writePack(
      "m2-r1",
      r1Trials(),
      manifest({ runs: { path: "runs", expect: 1 } }),
      root,
    );
    rmSync(join(root, DIGESTS_DIR), { recursive: true, force: true });
    mkdirSync(join(dir, "runs", "t1"), { recursive: true });
    writeFileSync(join(dir, "runs", "t1", "result.json"), "{}\n");
    let calls = 0;
    const validateRuns = (runsDir: string) => {
      calls++;
      writeFileSync(join(runsDir, "SIMULATED"), "");
      return { ok: true, detail: "validate-live exit 0" };
    };
    const r = writePackDigests(dir, { validateRuns });
    expect(calls).toBe(1);
    expect(r.written).toBe(false);
    if (!r.written)
      expect(r.reasons[0]).toMatch(/^a pack file changed while its digest manifest was written/);
    expect(existsSync(digestManifestPathFor(dir))).toBe(false);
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

  it("an attempt anchor replaced by a symlink to the same bytes fails it", () => {
    const dir = finished();
    const anchor = anchorPathFor(dir);
    const real = join(dirname(dir), "anchor-elsewhere.jsonl");
    writeFileSync(real, readFileSync(anchor));
    unlinkSync(anchor);
    symlinkSync(real, anchor);
    expect(packDigestErrors(dir)).toContain(
      "attempt-anchors/m2-r1.jsonl: not a regular file (a symlink or other entry)",
    );
  });
});

describe("a halted, interrupted, simulated or experiment pack gets no manifest (#814)", () => {
  /**
   * Refused, with a reason matching `reason`, before any write step (not only by the check
   * after the rename), and nothing written to pack-digests/.
   */
  const refused = (dir: string, reason: RegExp) => {
    const { calls, steps } = recordingSteps();
    const r = writePackDigests(dir, { ...opts, steps });
    expect(r.written).toBe(false);
    if (!r.written) expect(r.reasons.some((e) => reason.test(e))).toBe(true);
    expect(calls).toEqual([]);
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

  it("an attempt anchor that is a symlink", () => {
    const dir = bare();
    const anchor = anchorPathFor(dir);
    const real = join(dirname(dir), "anchor-elsewhere.jsonl");
    writeFileSync(real, readFileSync(anchor));
    unlinkSync(anchor);
    symlinkSync(real, anchor);
    refused(dir, /^attempt-anchors\/m2-r1\.jsonl: not a regular file/);
  });

  it("a pack path that is not printable ASCII", () => {
    const dir = bare();
    writeFileSync(join(dir, "notes-é.md"), "x\n");
    refused(dir, /^"m2-r1\/notes-é\.md": a pack path must be printable ASCII/);
  });

  it("a non-result label in a README line", () => {
    const dir = bare();
    writeFileSync(join(dir, "README.md"), "# R1 pack\n\nThese rows are a MOCK run.\n");
    refused(dir, /^1 README\.md line\(s\) carry a non-result label \(first: "MOCK"\)/);
  });

  it("a non-result label in the trial keys", () => {
    const keyed = r1Trials().map((t, i) =>
      i === 0
        ? {
            ...t,
            arm: { ...t.arm, trialKey: "g0-mock" },
            grade: { ...t.grade, trialKey: "g0-mock" },
            ops: { ...t.ops, trialKey: "g0-mock" },
          }
        : t,
    );
    const dir = bare("m2-r1", keyed);
    refused(dir, /^1 arm row trial key\(s\) carry a non-result label \(first: "mock"\)/);
    refused(dir, /^1 grade row trial key\(s\) carry a non-result label \(first: "mock"\)/);
  });

  it("a non-result label in a file path below the pack", () => {
    const dir = bare();
    writeFileSync(join(dir, "smoke-notes.md"), "x\n");
    refused(dir, /^1 file path\(s\) carry a non-result label \(first: "smoke"\)/);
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

  it(
    "m2-evidence-check PACK_DIR (the runbook's finalize command) checks the manifest too",
    () => {
      const dir = bare();
      const missing = tsx("m2-evidence-check.ts", [dir]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toMatch(/ERROR \S*m2-r1: digests: no committed digest manifest/);

      expect(writePackDigests(dir, opts).written).toBe(true);
      const ok = tsx("m2-evidence-check.ts", [dir]);
      expect(ok.stderr).toBe("");
      expect(ok.status).toBe(0);

      writeFileSync(join(dir, "ops.jsonl"), `${readFileSync(join(dir, "ops.jsonl"), "utf8")}\n`);
      const changed = tsx("m2-evidence-check.ts", [dir]);
      expect(changed.status).toBe(1);
      expect(changed.stderr).toMatch(/ERROR \S*m2-r1: digests: /);
    },
    T,
  );

  it(
    "m2-evidence-check refuses a digest manifest beside a corrections A/B pack, in both modes",
    () => {
      const root = mkdtempSync(join(tmpdir(), "m2-digests-ab-"));
      const dir = join(root, "m2-ab");
      mkdirSync(dir);
      writeFileSync(join(dir, "pack.json"), `${JSON.stringify({ schema: AB_PACK_SCHEMA })}\n`);
      const WHY =
        /ERROR \S*m2-ab: digests: pack-digests\/m2-ab\.sha256 exists, but a corrections A\/B pack is experiment-only/;
      expect(tsx("m2-evidence-check.ts", [dir]).stderr).not.toMatch(WHY);
      mkdirSync(join(root, DIGESTS_DIR));
      writeFileSync(
        join(root, DIGESTS_DIR, "m2-ab.sha256"),
        `${"0".repeat(64)}  m2-ab/pack.json\n`,
      );
      for (const args of [[dir], ["--all", "--root", root]]) {
        const r = tsx("m2-evidence-check.ts", args);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(WHY);
      }
    },
    T,
  );
});

/** A commit reader over a temp packs root, as the site reads `PACKS_ROOT` from a commit. */
function dirReader(root: string) {
  const list = (prefix: string): string[] => {
    const out: string[] = [];
    const walk = (abs: string, rel: string) => {
      for (const e of readdirSync(abs, { withFileTypes: true })) {
        const r = rel === "" ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) walk(join(abs, e.name), r);
        else out.push(`${PACKS_ROOT}/${r}`);
      }
    };
    walk(root, "");
    return out.filter((p) => p.startsWith(prefix)).sort();
  };
  const read = (path: string) =>
    new Uint8Array(readFileSync(join(root, path.slice(PACKS_ROOT.length + 1))));
  return { list, read };
}

describe("producer to site: the site's accept path takes the producer's manifest (#814)", () => {
  const grader = { version: "false-completion-grader/1", closureSha256: "0".repeat(64) };
  const digestRefusalsOf = (refusals: readonly string[]) =>
    refusals.filter((r) => r.startsWith(`${PACKS_ROOT}/m2-r1: digests (`));

  it("collectPacks finds no digest fault, and its page digest and file count are the producer's", () => {
    const dir = bare();
    const r = writePackDigests(dir, opts);
    if (!r.written) throw new Error("not written");
    const site = collectPacks(dirReader(dirname(dir)), grader, noRuns);
    expect(digestRefusalsOf(site.refusals)).toEqual([]);
    expect(site.packs).toEqual([
      {
        pack: `${PACKS_ROOT}/m2-r1`,
        sha256: r.sha256,
        digests: `${PACKS_ROOT}/${DIGESTS_DIR}/m2-r1.sha256`,
        files: r.files,
      },
    ]);
  });

  it.each<[string, (dir: string) => void]>([
    ["a changed pack file", (dir) => writeFileSync(join(dir, "arm.jsonl"), "{}\n", { flag: "a" })],
    ["a missing pack file", (dir) => unlinkSync(join(dir, "grades.jsonl"))],
    [
      "an extra file two levels deep",
      (dir) => {
        mkdirSync(join(dir, "runs", "t1"), { recursive: true });
        writeFileSync(join(dir, "runs", "t1", "extra.json"), "{}\n");
      },
    ],
    ["a changed anchor", (dir) => writeFileSync(anchorPathFor(dir), "\n", { flag: "a" })],
  ])("the site refuses the producer's manifest after %s", (_what, change) => {
    const dir = bare();
    expect(writePackDigests(dir, opts).written).toBe(true);
    change(dir);
    const site = collectPacks(dirReader(dirname(dir)), grader, noRuns);
    expect(digestRefusalsOf(site.refusals).length).toBeGreaterThan(0);
  });

  it("the site refuses a pack the producer has not finalized", () => {
    const dir = bare();
    const site = collectPacks(dirReader(dirname(dir)), grader, noRuns);
    expect(site.packs).toEqual([]);
    expect(digestRefusalsOf(site.refusals).length).toBeGreaterThan(0);
  });
});

/**
 * #737 item 3: `proof export --out` and `proof report --out` adopt export-pilot's containment
 * check and its temp-file-and-rename write (`src/proof/safe-out.ts`). Each refusal leaves every
 * input byte-identical and creates nothing; the write replaces the directory entry, so a hard
 * link at `--out` is never written through. Local only: no network, no model, no VM.
 */
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProofExportError } from "../../src/proof/bundle.ts";
import { type CliIo, main } from "../../src/proof/cli.ts";
import { assertOutOutside, replaceFile, writeOutside } from "../../src/proof/safe-out.ts";
import { sampleEpisode, sampleRun } from "./fixture.ts";

const cli = (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { out: (t) => out.push(t), err: (t) => err.push(t) };
  return { code: main(argv, io), out: out.join(""), err: err.join("") };
};

/**
 * A run laid out as a user would: `root/run/RUN.json` with the store evidence inline and the
 * frame evidence in `root/evidence/` (outside the run directory, referenced as `../evidence/…`),
 * an episode in `root/episode/`, and an output directory `root/out` that is no input.
 */
function layout() {
  const root = mkdtempSync(join(tmpdir(), "proof-safe-out-"));
  const runDir = join(root, "run");
  const evDir = join(root, "evidence");
  const outDir = join(root, "out");
  const epDir = join(root, "episode");
  for (const d of [runDir, evDir, outDir, epDir]) mkdirSync(d);
  const run = sampleRun();
  const frame = join(evDir, "frame-0001.png");
  const steps = run.steps.map((s) => {
    if (s.kind !== "evidence") return s;
    if (s.evidenceId === "ev-frame") {
      writeFileSync(frame, s.content);
      const { content: _c, ...rest } = s;
      return { ...rest, contentFile: "../evidence/frame-0001.png" };
    }
    return {
      ...s,
      content: typeof s.content === "string" ? s.content : new TextDecoder().decode(s.content),
    };
  });
  const runJson = join(runDir, "RUN.json");
  writeFileSync(runJson, JSON.stringify({ ...run, steps }));
  const episode = join(epDir, "episode.json");
  writeFileSync(episode, JSON.stringify(sampleEpisode()));
  return { root, runDir, evDir, outDir, epDir, runJson, frame, episode };
}

/**
 * Every entry below `dir`, for "nothing changed, nothing created": a regular file's bytes, a
 * symlink's target, a directory's kind (symlinks are not followed).
 */
function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) files.set(name, `link:${readlinkSync(p)}`);
    else if (st.isFile()) files.set(name, readFileSync(p, "base64"));
    else files.set(name, "dir");
  }
  return files;
}

const codeOf = (f: () => void): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof ProofExportError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

/** Run the CLI; expect exit 1 with PROOF_OUT, no path printed, and `watched` unchanged. */
function expectRefused(argv: string[], watched: readonly string[]): void {
  const before = watched.map(snapshot);
  const r = cli(argv);
  expect(r.code, r.out + r.err).toBe(1);
  expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: "PROOF_OUT" });
  for (const p of argv.slice(1)) if (p.startsWith("/")) expect(r.out).not.toContain(p);
  watched.forEach((d, i) => {
    expect(snapshot(d), d).toEqual(before[i]);
  });
}

describe("proof export --out: containment (#737 item 3)", () => {
  it("refuses a new file inside the run directory, RUN.json itself and the directory", () => {
    const l = layout();
    const out = join(l.runDir, "bundle.json");
    expectRefused(["export", l.runJson, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
    expectRefused(["export", l.runJson, "--out", l.runJson], [l.root]);
    expectRefused(["export", l.runJson, "--out", l.runDir], [l.root]);
    const nested = join(l.runDir, "sub", "bundle.json");
    expectRefused(["export", l.runJson, "--out", nested], [l.root]);
    expect(existsSync(join(l.runDir, "sub"))).toBe(false);
  });

  it("is refused before anything is read: a RUN.json that does not parse still gets PROOF_OUT", () => {
    const l = layout();
    writeFileSync(l.runJson, "{ not json");
    expectRefused(["export", l.runJson, "--out", join(l.runDir, "b.json")], [l.root]);
  });

  it("refuses an --out in the directory of a file RUN.json references outside the run", () => {
    const l = layout();
    const out = join(l.evDir, "bundle.json");
    expectRefused(["export", l.runJson, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
    // The evidence file itself, which a write would replace.
    expectRefused(["export", l.runJson, "--out", l.frame], [l.root]);
  });

  it("follows a symlinked parent directory into the run", () => {
    const l = layout();
    const via = join(l.outDir, "into-run");
    symlinkSync(l.runDir, via);
    expectRefused(["export", l.runJson, "--out", join(via, "bundle.json")], [l.runDir, l.evDir]);
    expect(existsSync(join(l.runDir, "bundle.json"))).toBe(false);
  });

  it("refuses an --out that is a symlink, even a dangling one or one to a file elsewhere", () => {
    const l = layout();
    const target = join(l.outDir, "created-by-export.json");
    const dangling = join(l.outDir, "dangling.json");
    symlinkSync(target, dangling);
    expectRefused(["export", l.runJson, "--out", dangling], [l.root]);
    expect(existsSync(target)).toBe(false);
    const elsewhere = join(l.outDir, "real.json");
    writeFileSync(elsewhere, "keep\n");
    const link = join(l.outDir, "link.json");
    symlinkSync(elsewhere, link);
    expectRefused(["export", l.runJson, "--out", link], [l.root]);
    expect(readFileSync(elsewhere, "utf8")).toBe("keep\n");
  });

  it("allows an --out beside the run (a sibling whose name starts with the run's)", () => {
    const l = layout();
    const sibling = `${l.runDir}-bundles`;
    mkdirSync(sibling);
    const out = join(sibling, "b.json");
    const r = cli(["export", l.runJson, "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toHaveProperty("head");
  });
});

describe("proof export --out: temp file and rename, never through a hard link (#737 item 3)", () => {
  it("an --out that is a hard link to RUN.json is replaced; RUN.json is unchanged", () => {
    const l = layout();
    const before = readFileSync(l.runJson);
    const out = join(l.outDir, "hardlink.json");
    linkSync(l.runJson, out);
    const r = cli(["export", l.runJson, "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(readFileSync(l.runJson).equals(before)).toBe(true);
    expect(JSON.parse(readFileSync(out, "utf8"))).toHaveProperty("head");
    expect(statSync(out).ino).not.toBe(statSync(l.runJson).ino);
    // No temporary file is left beside --out.
    expect(readdirSync(l.outDir)).toEqual(["hardlink.json"]);
  });

  it("an existing --out is a new directory entry afterwards (renamed into place)", () => {
    const l = layout();
    const out = join(l.outDir, "b.json");
    writeFileSync(out, "old\n");
    const ino = statSync(out).ino;
    const keep = join(l.outDir, "keep.json");
    linkSync(out, keep);
    expect(cli(["export", l.runJson, "--out", out]).code).toBe(0);
    expect(statSync(out).ino).not.toBe(ino);
    expect(readFileSync(keep, "utf8")).toBe("old\n");
  });

  it("a symlink planted at the temporary name is not followed (created exclusively)", () => {
    const l = layout();
    const out = join(l.outDir, "b.json");
    const victim = join(l.outDir, "victim.txt");
    writeFileSync(victim, "keep\n");
    symlinkSync(victim, join(l.outDir, `.b.json.${process.pid}.tmp`));
    const r = cli(["export", l.runJson, "--out", out]);
    expect(r.code).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("keep\n");
    expect(existsSync(out)).toBe(false);
  });

  it("a failed rename leaves no temporary file and no partial --out", () => {
    const l = layout();
    // --out names an existing non-empty directory outside every input: the rename fails.
    const out = join(l.outDir, "is-a-dir");
    mkdirSync(out);
    writeFileSync(join(out, "x"), "x");
    const r = cli(["export", l.runJson, "--out", out]);
    expect(r.code).toBe(1);
    expect(readdirSync(l.outDir)).toEqual(["is-a-dir"]);
    expect(readdirSync(out)).toEqual(["x"]);
  });
});

describe("proof report --out: containment (#737 item 3)", () => {
  /** A layout with a verified bundle in `root/bundles/b.json`. */
  const withBundle = () => {
    const l = layout();
    const bundles = join(l.root, "bundles");
    mkdirSync(bundles);
    const bundle = join(bundles, "b.json");
    const e = cli(["export", l.runJson, "--out", bundle]);
    expect(e.code, e.out + e.err).toBe(0);
    return { ...l, bundles, bundle };
  };

  it("refuses a new file inside the bundle's directory, and the bundle itself", () => {
    const l = withBundle();
    const out = join(l.bundles, "r.html");
    expectRefused(["report", l.bundle, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
    expectRefused(["report", l.bundle, "--out", l.bundle], [l.root]);
  });

  it("is refused before anything is read: a bundle that does not parse still gets PROOF_OUT", () => {
    const l = withBundle();
    writeFileSync(l.bundle, "{ not json");
    expectRefused(["report", l.bundle, "--out", join(l.bundles, "r.html")], [l.root]);
  });

  it("refuses an --out inside the --evidence-dir it re-checks", () => {
    const l = withBundle();
    const out = join(l.evDir, "r.html");
    expectRefused(["report", l.bundle, "--evidence-dir", l.evDir, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
    // Without --evidence-dir that directory is no input: the report is written there.
    expect(cli(["report", l.bundle, "--out", out]).code).toBe(0);
  });

  it("refuses an --out in the --episode file's directory", () => {
    const l = withBundle();
    const out = join(l.epDir, "r.html");
    expectRefused(["report", l.bundle, "--episode", l.episode, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
  });

  it("follows a symlinked parent directory into the bundle's directory", () => {
    const l = withBundle();
    const via = join(l.outDir, "into-bundles");
    symlinkSync(l.bundles, via);
    expectRefused(["report", l.bundle, "--out", join(via, "r.html")], [l.bundles]);
    expect(existsSync(join(l.bundles, "r.html"))).toBe(false);
  });

  it("refuses an --out that is a symlink, even a dangling one or one to a file elsewhere", () => {
    const l = withBundle();
    const target = join(l.outDir, "created-by-report.html");
    const dangling = join(l.outDir, "dangling.html");
    symlinkSync(target, dangling);
    expectRefused(["report", l.bundle, "--out", dangling], [l.root]);
    expect(existsSync(target)).toBe(false);
    const elsewhere = join(l.outDir, "real.html");
    writeFileSync(elsewhere, "keep\n");
    const link = join(l.outDir, "link.html");
    symlinkSync(elsewhere, link);
    expectRefused(["report", l.bundle, "--out", link], [l.root]);
    expect(readFileSync(elsewhere, "utf8")).toBe("keep\n");
  });
});

describe("proof report --out: temp file and rename, never through a hard link (#737 item 3)", () => {
  it("an --out that is a hard link to the bundle is replaced; the bundle is unchanged", () => {
    const l = layout();
    const bundles = join(l.root, "bundles");
    mkdirSync(bundles);
    const bundle = join(bundles, "b.json");
    expect(cli(["export", l.runJson, "--out", bundle]).code).toBe(0);
    const before = readFileSync(bundle);
    const out = join(l.outDir, "hardlink.html");
    linkSync(bundle, out);
    const r = cli(["report", bundle, "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(readFileSync(bundle).equals(before)).toBe(true);
    expect(readFileSync(out, "utf8")).toContain("<html");
    expect(readdirSync(l.outDir)).toEqual(["hardlink.html"]);
  });
});

describe("safe-out on its own", () => {
  it("assertOutOutside refuses with a structural message (no path), and allows outside", () => {
    const l = layout();
    const inside = join(l.runDir, "x.json");
    expect(codeOf(() => assertOutOutside(inside, [l.runDir]))).toBe("PROOF_OUT");
    try {
      assertOutOutside(inside, [l.runDir]);
    } catch (e) {
      expect((e as Error).message).not.toContain(l.root);
    }
    expect(codeOf(() => assertOutOutside(join(l.outDir, "x.json"), [l.runDir]))).toBeUndefined();
    // Every root counts, not only the first.
    expect(codeOf(() => assertOutOutside(join(l.evDir, "x"), [l.runDir, l.evDir]))).toBe(
      "PROOF_OUT",
    );
  });

  it("writeOutside refuses before writing; replaceFile leaves no temporary file", () => {
    const l = layout();
    const inside = join(l.runDir, "x.json");
    expect(codeOf(() => writeOutside(inside, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(existsSync(inside)).toBe(false);
    const out = join(l.outDir, "y.json");
    replaceFile(out, "abc");
    expect(readFileSync(out, "utf8")).toBe("abc");
    expect(readdirSync(l.outDir)).toEqual(["y.json"]);
  });
});

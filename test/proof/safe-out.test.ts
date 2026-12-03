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
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ProofExportError } from "../../src/proof/bundle.ts";
import { type CliIo, main } from "../../src/proof/cli.ts";
import {
  assertOutOutside,
  fileRoots,
  isInside,
  realOf,
  replaceFile,
  resolveOut,
  writeOutside,
} from "../../src/proof/safe-out.ts";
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
 * Every entry below `dir`, for "nothing changed, nothing created": each entry's inode, and a
 * regular file's bytes, a symlink's target, a directory's kind (symlinks are not followed). The
 * inode makes a file replaced by identical bytes (a rename) count as a change.
 */
function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) files.set(name, `${st.ino}:link:${readlinkSync(p)}`);
    else if (st.isFile()) files.set(name, `${st.ino}:${readFileSync(p, "base64")}`);
    else files.set(name, `${st.ino}:dir`);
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

  it("an entry already at the temporary name is left in place: only what the write created is removed (N2)", () => {
    const l = layout();
    const out = join(l.outDir, "b.json");
    const planted = join(l.outDir, `.b.json.${process.pid}.tmp`);
    writeFileSync(planted, "not mine\n");
    // #834: the failed exclusive create is a coded refusal; its message names the errno only.
    let thrown: unknown;
    try {
      replaceFile(out, "abc", [l.runDir]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ProofExportError);
    expect((thrown as InstanceType<typeof ProofExportError>).code).toBe("PROOF_OUT");
    expect((thrown as Error).message).toMatch(/\(EEXIST\)$/);
    expect((thrown as Error).message).not.toContain(l.root);
    expect(readFileSync(planted, "utf8")).toBe("not mine\n");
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

/**
 * Round 2, B1: an input FILE that is a symlink contributes its real directory as an input
 * directory, so an `--out` at the real file, or beside it, is refused. Each row is one of the
 * verifier's six reproductions (all exited 0 and replaced the real input before the fix).
 */
describe("symlinked input files: the real path is an input too (#737 item 3, B1)", () => {
  /** `root/real/RUN.json` (evidence in `root/evidence/`), named through `root/linkrun/RUN.json`. */
  const linkedRun = () => {
    const l = layout();
    const realDir = join(l.root, "real");
    mkdirSync(realDir);
    const realRun = join(realDir, "RUN.json");
    // The frame is referenced relative to the directory RUN.json is named through.
    writeFileSync(realRun, readFileSync(l.runJson));
    const linkDir = join(l.root, "linkrun");
    mkdirSync(linkDir);
    const linkRun = join(linkDir, "RUN.json");
    symlinkSync(realRun, linkRun);
    return { ...l, realDir, realRun, linkDir, linkRun };
  };

  it("export: a symlinked RUN.json; --out at the real RUN.json is refused, the file kept", () => {
    const l = linkedRun();
    const ino = statSync(l.realRun).ino;
    expectRefused(["export", l.linkRun, "--out", l.realRun], [l.root]);
    expect(statSync(l.realRun).ino).toBe(ino);
  });

  it("export: a symlinked RUN.json; --out beside the real RUN.json is refused", () => {
    const l = linkedRun();
    const out = join(l.realDir, "b.json");
    expectRefused(["export", l.linkRun, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
  });

  it("export: a symlinked RUN.json; --out beside the link (the directory it is named through) is refused too", () => {
    const l = linkedRun();
    const out = join(l.linkDir, "b.json");
    expectRefused(["export", l.linkRun, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
  });

  it("export: the real directory is checked before anything is read (a bad RUN.json still gets PROOF_OUT)", () => {
    const l = linkedRun();
    writeFileSync(l.realRun, "{ not json");
    expectRefused(["export", l.linkRun, "--out", join(l.realDir, "b.json")], [l.root]);
  });

  it("report: the real directories are checked before anything is read", () => {
    const l = linkedBundle();
    writeFileSync(l.bundle, "{ not json");
    expectRefused(["report", l.bundleLink, "--out", join(l.bundles, "r.html")], [l.root]);
    expectRefused(
      ["report", l.bundle, "--episode", l.episodeLink, "--out", join(l.epDir, "r.html")],
      [l.root],
    );
  });

  it("export: a two-hop symlink chain to RUN.json is followed to its end", () => {
    const l = linkedRun();
    const hop = join(l.outDir, "hop.json");
    symlinkSync(l.linkRun, hop);
    // `hop` is named in outDir, links to linkrun/RUN.json, which links to real/RUN.json.
    const second = join(l.root, "second");
    mkdirSync(second);
    const start = join(second, "RUN.json");
    symlinkSync(hop, start);
    expectRefused(["export", start, "--out", join(l.realDir, "b.json")], [l.root]);
  });

  /** RUN.json whose `contentFile` is `evidence/frame-0001.png` -> `root/store/frame.bin`. */
  const linkedEvidence = () => {
    const l = layout();
    const store = join(l.root, "store");
    mkdirSync(store);
    const real = join(store, "frame.bin");
    writeFileSync(real, readFileSync(l.frame));
    rmSync(l.frame);
    symlinkSync(real, l.frame);
    return { ...l, store, real };
  };

  it("export: a symlinked contentFile; --out at its real file is refused, the evidence kept", () => {
    const l = linkedEvidence();
    expectRefused(["export", l.runJson, "--out", l.real], [l.root]);
  });

  it("export: a symlinked contentFile; --out beside its real file is refused", () => {
    const l = linkedEvidence();
    const out = join(l.store, "b.json");
    expectRefused(["export", l.runJson, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
    // The same run exports to a directory that is no input, through the symlinked evidence.
    const ok = cli(["export", l.runJson, "--out", join(l.outDir, "b.json")]);
    expect(ok.code, ok.out + ok.err).toBe(0);
  });

  /** A verified bundle in `root/bundles/b.json` and an episode, each named through `root/out`. */
  const linkedBundle = () => {
    const l = layout();
    const bundles = join(l.root, "bundles");
    mkdirSync(bundles);
    const bundle = join(bundles, "b.json");
    const e = cli(["export", l.runJson, "--out", bundle]);
    expect(e.code, e.out + e.err).toBe(0);
    const bundleLink = join(l.outDir, "b-link.json");
    symlinkSync(bundle, bundleLink);
    const episodeLink = join(l.outDir, "e-link.json");
    symlinkSync(l.episode, episodeLink);
    return { ...l, bundles, bundle, bundleLink, episodeLink };
  };

  it("report: a symlinked bundle; --out at, or beside, the real bundle is refused", () => {
    const l = linkedBundle();
    expectRefused(["report", l.bundleLink, "--out", l.bundle], [l.root]);
    const out = join(l.bundles, "r.html");
    expectRefused(["report", l.bundleLink, "--out", out], [l.root]);
    expect(existsSync(out)).toBe(false);
  });

  it("report: a symlinked --episode; --out at, or beside, the real episode is refused", () => {
    const l = linkedBundle();
    // The bundle is named directly (not through outDir), so outDir holds only the episode link.
    const base = ["report", l.bundle, "--episode", l.episodeLink, "--out"];
    expectRefused([...base, l.episode], [l.root]);
    const out = join(l.epDir, "r.html");
    expectRefused([...base, out], [l.root]);
    expect(existsSync(out)).toBe(false);
  });

  it("an input named through a symlinked DIRECTORY: --out in the real directory is refused", () => {
    const l = layout();
    const viaRun = join(l.root, "via-run");
    symlinkSync(l.runDir, viaRun);
    expectRefused(
      ["export", join(viaRun, "RUN.json"), "--out", join(l.runDir, "b.json")],
      [l.root],
    );
    const viaEv = join(l.root, "via-ev");
    symlinkSync(l.evDir, viaEv);
    const bundles = join(l.root, "bundles");
    mkdirSync(bundles);
    const bundle = join(bundles, "b.json");
    expect(cli(["export", l.runJson, "--out", bundle]).code).toBe(0);
    expectRefused(
      ["report", bundle, "--evidence-dir", viaEv, "--out", join(l.evDir, "r.html")],
      [l.root],
    );
  });

  it("a hard link to the real RUN.json, used as --out, is replaced; the real RUN.json is kept", () => {
    const l = linkedRun();
    const before = readFileSync(l.realRun);
    const out = join(l.outDir, "hard.json");
    linkSync(l.realRun, out);
    const r = cli(["export", l.linkRun, "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(readFileSync(l.realRun).equals(before)).toBe(true);
    expect(statSync(out).ino).not.toBe(statSync(l.realRun).ino);
  });

  it("a hard-linked input inside an input directory is still refused there", () => {
    const l = layout();
    // RUN.json named through a hard link in outDir: the directory it is named through is an
    // input directory, so an --out beside the hard link is refused like one beside RUN.json.
    const hard = join(l.outDir, "RUN.json");
    linkSync(l.runJson, hard);
    expectRefused(["export", hard, "--out", join(l.outDir, "b.json")], [l.root]);
  });
});

/** N1: forms the code handled at round 1 but no test executed. */
describe("containment through `..`, a relative --out and a symlinked directory (#737 item 3)", () => {
  it("refuses an --out that reaches the run directory through `..`, even via a missing dir", () => {
    const l = layout();
    // Raw strings: `join` would normalise the `..` away before the CLI saw it.
    expectRefused(["export", l.runJson, "--out", `${l.outDir}/../run/b.json`], [l.root]);
    const raw = `${l.outDir}/no-such-dir/../../run/b.json`;
    expectRefused(["export", l.runJson, "--out", raw], [l.root]);
    expect(existsSync(join(l.outDir, "no-such-dir"))).toBe(false);
  });

  it("refuses a relative --out (relative to the working directory) inside the run", () => {
    const l = layout();
    const rel = relative(process.cwd(), join(l.runDir, "b.json"));
    expect(rel.startsWith("/")).toBe(false);
    expectRefused(["export", l.runJson, "--out", rel], [l.root]);
    const relInput = relative(process.cwd(), l.runJson);
    expectRefused(["export", relInput, "--out", rel], [l.root]);
  });
});

describe("safe-out on its own", () => {
  it("fileRoots gives the directory as named and the real directory of a symlinked file", () => {
    const l = layout();
    const link = join(l.outDir, "run-link.json");
    symlinkSync(l.runJson, link);
    expect(fileRoots(link)).toEqual([l.outDir, realpathSync.native(l.runDir)]);
    expect(codeOf(() => assertOutOutside(join(l.runDir, "x"), fileRoots(link)))).toBe("PROOF_OUT");
  });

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
    replaceFile(out, "abc", [l.runDir]);
    expect(readFileSync(out, "utf8")).toBe("abc");
    expect(readdirSync(l.outDir)).toEqual(["y.json"]);
  });
});

/**
 * Round 2, B2: a `..` after a symlinked directory. The kernel follows `out/hop` to its target
 * first and goes up from there; `path.resolve` removes `hop/..` as text. Each row of the round-2
 * verdict's table, through `main()`: refused with PROOF_OUT, the whole tree unchanged (bytes,
 * link targets, inodes), nothing created. Paths are raw strings: `join` would remove the `..`.
 */
describe("a `..` after a symlinked directory is resolved as the kernel does (#737 item 3, B2)", () => {
  /** `root/out/hop` -> `<dir>/sub`, so `out/hop/..` is `<dir>` to the kernel and `out` as text. */
  const hop = (outDir: string, dir: string) => {
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "sub"), join(outDir, "hop"));
    return `${outDir}/hop/..`;
  };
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

  it("every referenced file contributes its real directory, not only the first (round 2, N5)", () => {
    // The frame (first reference) is a plain file; the episode (a later reference) is a symlink
    // in evidence/ to episode/episode.json. Only the episode's real path names episode/.
    const l = layout();
    symlinkSync(l.episode, join(l.evDir, "ep-link.json"));
    const run = JSON.parse(readFileSync(l.runJson, "utf8"));
    writeFileSync(l.runJson, JSON.stringify({ ...run, episodeFile: "../evidence/ep-link.json" }));
    expectRefused(["export", l.runJson, "--out", join(l.epDir, "b.json")], [l.root]);
    expectRefused(["export", l.runJson, "--out", l.episode], [l.root]);
    // Control: the same run exports to a directory of its own.
    const r = cli(["export", l.runJson, "--out", join(l.outDir, "b.json")]);
    expect(r.code, r.out + r.err).toBe(0);
  });

  it("row 1: export; --out out/hop/../RUN.json (hop -> run/sub) does not replace RUN.json", () => {
    const l = layout();
    const up = hop(l.outDir, l.runDir);
    const ino = statSync(l.runJson).ino;
    expectRefused(["export", l.runJson, "--out", `${up}/RUN.json`], [l.root]);
    expect(statSync(l.runJson).ino).toBe(ino);
  });

  it("row 2: export; --out out/hop/../b.json (hop -> run/sub) writes nothing beside RUN.json", () => {
    const l = layout();
    const up = hop(l.outDir, l.runDir);
    expectRefused(["export", l.runJson, "--out", `${up}/b.json`], [l.root]);
    expect(existsSync(join(l.runDir, "b.json"))).toBe(false);
    expect(existsSync(join(l.outDir, "b.json"))).toBe(false);
  });

  it("row 3: export; --out out/hop/../frame-0001.png (hop -> evidence/sub) keeps the evidence", () => {
    const l = layout();
    const up = hop(l.outDir, l.evDir);
    const ino = statSync(l.frame).ino;
    expectRefused(["export", l.runJson, "--out", `${up}/frame-0001.png`], [l.root]);
    expect(statSync(l.frame).ino).toBe(ino);
  });

  it("row 4: report; --out out/hop/../b.json (hop -> bundles/sub) keeps the bundle", () => {
    const l = withBundle();
    const up = hop(l.outDir, l.bundles);
    const ino = statSync(l.bundle).ino;
    expectRefused(["report", l.bundle, "--out", `${up}/b.json`], [l.root]);
    expect(statSync(l.bundle).ino).toBe(ino);
  });

  it("row 5: export of out/hop/../RUN.json (read from run/); --out run/RUN.json is refused", () => {
    const l = layout();
    const up = hop(l.outDir, l.runDir);
    expectRefused(["export", `${up}/RUN.json`, "--out", l.runJson], [l.root]);
  });

  it("row 6: export of out/hop/../RUN.json; --out run/b.json is refused", () => {
    const l = layout();
    const up = hop(l.outDir, l.runDir);
    expectRefused(["export", `${up}/RUN.json`, "--out", join(l.runDir, "b.json")], [l.root]);
    expect(existsSync(join(l.runDir, "b.json"))).toBe(false);
  });

  it("row 7: report of out/hop/../b.json (read from bundles/); --out bundles/b.json is refused", () => {
    const l = withBundle();
    const up = hop(l.outDir, l.bundles);
    expectRefused(["report", `${up}/b.json`, "--out", l.bundle], [l.root]);
  });

  it("row 8: report --episode out/hop/../episode.json; --out episode/episode.json is refused", () => {
    const l = withBundle();
    const up = hop(l.outDir, l.epDir);
    const argv = ["report", l.bundle, "--episode", `${up}/episode.json`, "--out", l.episode];
    expectRefused(argv, [l.root]);
    // Beside the real episode too.
    const beside = ["report", l.bundle, "--episode", `${up}/episode.json`, "--out"];
    expectRefused([...beside, join(l.epDir, "r.html")], [l.root]);
  });

  it("control: the same hop without `..` is refused (the symlinked directory itself)", () => {
    const l = layout();
    hop(l.outDir, l.evDir);
    expectRefused(["export", l.runJson, "--out", `${l.outDir}/hop/b.json`], [l.root]);
  });

  it("fail closed: a `..` after a symlink is refused even when both readings are outside every input", () => {
    const l = layout();
    const elsewhere = join(l.root, "elsewhere");
    mkdirSync(elsewhere);
    const up = hop(l.outDir, elsewhere);
    expectRefused(["export", l.runJson, "--out", `${up}/b.json`], [l.root]);
    const r = cli(["export", l.runJson, "--out", `${up}/b.json`]);
    expect(JSON.parse(r.out).message ?? r.out).not.toContain(l.root);
  });

  it("a `..` after a symlink is refused before anything is read (export and report)", () => {
    const l = withBundle();
    const elsewhere = join(l.root, "elsewhere");
    mkdirSync(elsewhere);
    const up = hop(l.outDir, elsewhere);
    writeFileSync(l.runJson, "{ not json");
    expectRefused(["export", l.runJson, "--out", `${up}/b.json`], [l.root]);
    writeFileSync(l.bundle, "{ not json");
    expectRefused(["report", l.bundle, "--out", `${up}/r.html`], [l.root]);
  });

  it("fail closed: a `..` after a directory that does not exist is refused (the kernel: ENOENT)", () => {
    const l = layout();
    expectRefused(["export", l.runJson, "--out", `${l.outDir}/no-such/../b.json`], [l.root]);
  });

  it("control: a `..` after a real directory is allowed, and the write lands where the kernel puts it", () => {
    const l = layout();
    mkdirSync(join(l.outDir, "sub"));
    const r = cli(["export", l.runJson, "--out", `${l.outDir}/sub/../b.json`]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(existsSync(join(l.outDir, "b.json"))).toBe(true);
    expect(readdirSync(l.outDir).sort()).toEqual(["b.json", "sub"]);
    // And an input named with such a `..` exports as usual.
    const r2 = cli(["export", `${l.runDir}/../run/RUN.json`, "--out", join(l.outDir, "c.json")]);
    expect(r2.code, r2.out + r2.err).toBe(0);
  });

  it("an input whose `..` follows a symlink also guards the directory a textual reader would use", () => {
    // Kernel: `out/hop/..` is run/; as text it is out/. Both are input directories.
    const l = layout();
    const up = hop(l.outDir, l.runDir);
    expectRefused(["export", `${up}/RUN.json`, "--out", join(l.outDir, "b.json")], [l.root]);
  });
});

describe("kernel path resolution on its own (#737 item 3, B2)", () => {
  it("realOf goes up from a symlink's target, not from the link's directory", () => {
    const l = layout();
    mkdirSync(join(l.runDir, "sub"));
    symlinkSync(join(l.runDir, "sub"), join(l.outDir, "hop"));
    expect(realOf(`${l.outDir}/hop/..`)).toBe(realpathSync.native(l.runDir));
    expect(realOf(`${l.outDir}/hop/../RUN.json`)).toBe(realpathSync.native(l.runJson));
    // A relative link target is taken from the link's real directory.
    symlinkSync("../run/sub", join(l.outDir, "rel"));
    expect(realOf(`${l.outDir}/rel/../RUN.json`)).toBe(realpathSync.native(l.runJson));
    // Missing components after the last existing directory are appended as given.
    expect(realOf(`${l.outDir}/hop/new/x.json`)).toBe(
      join(realpathSync.native(l.runDir), "sub", "new", "x.json"),
    );
    expect(isInside(`${l.outDir}/hop/../b.json`, l.runDir)).toBe(true);
    expect(isInside(`${l.outDir}/hop/../b.json`, l.outDir)).toBe(false);
  });

  it("realOf is undefined where the kernel fails: `..` after a missing dir, a loop, a name under a file", () => {
    const l = layout();
    expect(realOf(`${l.outDir}/no-such/../x`)).toBeUndefined();
    symlinkSync(join(l.outDir, "b"), join(l.outDir, "a"));
    symlinkSync(join(l.outDir, "a"), join(l.outDir, "b"));
    expect(realOf(join(l.outDir, "a", "x"))).toBeUndefined();
    expect(realOf(join(l.runJson, "x"))).toBeUndefined();
  });

  it("unresolvable paths fail closed: refused as --out, and contain everything as a root", () => {
    const l = layout();
    symlinkSync(join(l.outDir, "b"), join(l.outDir, "a"));
    symlinkSync(join(l.outDir, "a"), join(l.outDir, "b"));
    expect(codeOf(() => resolveOut(join(l.outDir, "a", "x.json")))).toBe("PROOF_OUT");
    expect(codeOf(() => resolveOut(join(l.runJson, "x.json")))).toBe("PROOF_OUT");
    expect(codeOf(() => resolveOut(`${l.outDir}/..`))).toBe("PROOF_OUT");
    // An unresolvable target is inside; an unresolvable root contains any target.
    expect(isInside(join(l.runJson, "x"), l.outDir)).toBe(true);
    expect(isInside(join(l.root, "anywhere.json"), join(l.runJson, "x"))).toBe(true);
    // fileRoots of an unresolvable file falls back to the path itself, which then contains all.
    const roots = fileRoots(join(l.outDir, "a", "f.json"));
    expect(codeOf(() => assertOutOutside(join(l.root, "anywhere.json"), roots))).toBe("PROOF_OUT");
  });

  it("resolveOut gives the real directory plus the final name, the final link not followed", () => {
    const l = layout();
    symlinkSync(l.runJson, join(l.outDir, "link.json"));
    expect(resolveOut(join(l.outDir, "link.json"))).toBe(
      join(realpathSync.native(l.outDir), "link.json"),
    );
    expect(codeOf(() => assertOutOutside(join(l.outDir, "link.json"), []))).toBe("PROOF_OUT");
  });

  it("replaceFile writes to the resolved target, its temp file in the target's real directory", () => {
    const l = layout();
    mkdirSync(join(l.outDir, "sub"));
    replaceFile(`${l.outDir}/sub/../y.json`, "abc", [l.runDir]);
    expect(readFileSync(join(l.outDir, "y.json"), "utf8")).toBe("abc");
    expect(readdirSync(l.outDir).sort()).toEqual(["sub", "y.json"]);
    // A `..` after a symlink is refused by the write itself, before any byte is written.
    mkdirSync(join(l.runDir, "sub"));
    symlinkSync(join(l.runDir, "sub"), join(l.outDir, "hop"));
    const before = snapshot(l.root);
    expect(codeOf(() => replaceFile(`${l.outDir}/hop/../RUN.json`, "x", [l.runDir]))).toBe(
      "PROOF_OUT",
    );
    expect(snapshot(l.root)).toEqual(before);
  });
});

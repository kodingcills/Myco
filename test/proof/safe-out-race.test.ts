/**
 * #793: the proof `--out` write re-checks containment IMMEDIATELY before the rename
 * (`replaceFile`, `src/proof/safe-out.ts`; `writePilotBundle`, `src/proof/from-pilot.ts`). The
 * race of the #776 round-3 verdict (B3) is made deterministic here: `openSync` and `closeSync`
 * are wrapped so a test can change the output path at an exact point of the write, before the
 * temporary file is created or after it was written. Each refusal must leave every input
 * unchanged (bytes, link targets, inodes) and create nothing in it. Local only: no network.
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  /** Runs once, inside the `openSync` of the temporary file, before the file is created. */
  beforeTempOpen: undefined as undefined | (() => void),
  /** Runs once, after the temporary file was written and closed, before the re-check. */
  afterTempClose: undefined as undefined | (() => void),
  /** Every temporary path the write opened. */
  opened: [] as string[],
  tempFd: undefined as number | undefined,
  /** Makes the next `realpathSync.native` call fail while the temporary file is open. */
  failRealpathWhileTempOpen: false,
  /** Runs once, inside the first `realpathSync.native` call while the temporary file is open. */
  beforeTempRealpath: undefined as undefined | (() => void),
  /** Runs once, inside the next `readlinkSync` call, before the link is read (#834 N3). */
  beforeReadlink: undefined as undefined | (() => void),
  /** Runs once, inside the next `renameSync` call, before the rename (#834 N3). */
  beforeRename: undefined as undefined | (() => void),
  /** Makes the next `realpathSync.native` call on exactly this path fail with ENOENT (#834 N3). */
  failRealpathOf: undefined as string | undefined,
  /** Runs once, right after the `nth` (1-based) `lstatSync` of exactly `path` returned (#834 N3). */
  afterLstat: undefined as undefined | { path: string; nth: number; run: () => void },
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const openSync = ((...args: unknown[]) => {
    const isTemp = String(args[0]).endsWith(".tmp");
    if (isTemp) {
      hooks.opened.push(String(args[0]));
      const h = hooks.beforeTempOpen;
      hooks.beforeTempOpen = undefined;
      h?.();
    }
    const fd = (real.openSync as (...a: unknown[]) => number)(...args);
    if (isTemp) hooks.tempFd = fd;
    return fd;
  }) as typeof real.openSync;
  const closeSync = ((fd: number) => {
    real.closeSync(fd);
    if (fd === hooks.tempFd) {
      hooks.tempFd = undefined;
      const h = hooks.afterTempClose;
      hooks.afterTempClose = undefined;
      h?.();
    }
  }) as typeof real.closeSync;
  const native = ((...args: unknown[]) => {
    if (hooks.failRealpathOf !== undefined && String(args[0]) === hooks.failRealpathOf) {
      hooks.failRealpathOf = undefined;
      throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
    }
    if (hooks.failRealpathWhileTempOpen && hooks.tempFd !== undefined) {
      hooks.failRealpathWhileTempOpen = false;
      throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
    }
    if (hooks.tempFd !== undefined) {
      const h = hooks.beforeTempRealpath;
      hooks.beforeTempRealpath = undefined;
      h?.();
    }
    return (real.realpathSync.native as (...a: unknown[]) => string)(...args);
  }) as typeof real.realpathSync.native;
  const realpathSync = Object.assign(
    (...args: unknown[]) => (real.realpathSync as (...a: unknown[]) => string)(...args),
    { native },
  ) as typeof real.realpathSync;
  const readlinkSync = ((...args: unknown[]) => {
    const h = hooks.beforeReadlink;
    hooks.beforeReadlink = undefined;
    h?.();
    return (real.readlinkSync as (...a: unknown[]) => string)(...args);
  }) as typeof real.readlinkSync;
  const renameSync = ((...args: unknown[]) => {
    const h = hooks.beforeRename;
    hooks.beforeRename = undefined;
    h?.();
    return (real.renameSync as (...a: unknown[]) => void)(...args);
  }) as typeof real.renameSync;
  const lstatSync = ((...args: unknown[]) => {
    const st = (real.lstatSync as (...a: unknown[]) => unknown)(...args);
    const h = hooks.afterLstat;
    if (h !== undefined && String(args[0]) === h.path) {
      h.nth -= 1;
      if (h.nth === 0) {
        hooks.afterLstat = undefined;
        h.run();
      }
    }
    return st;
  }) as typeof real.lstatSync;
  const fs = { openSync, closeSync, realpathSync, readlinkSync, renameSync, lstatSync };
  return { ...real, default: { ...real, ...fs }, ...fs };
});

const { ProofExportError } = await import("../../src/proof/bundle.ts");
const { assertOutOutside, replaceFile, writeOutside } = await import("../../src/proof/safe-out.ts");
const { assertPilotOutside, writePilotBundle } = await import("../../src/proof/from-pilot.ts");
const { main } = await import("../../src/proof/cli.ts");

const codeOf = (f: () => void): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof ProofExportError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

/**
 * The refusal's code AND message (`CODE: message`). Since #834 N3 a raced rename is refused with
 * the same code, so a test of one pre-rename check names the check's own message: a write that
 * slipped past that check and failed at the rename does not pass for it.
 */
const refusalOf = (f: () => void): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof ProofExportError ? e.message : `other:${String(e)}`;
  }
  return undefined;
};
const INSIDE_INPUT = "the output path is inside an input directory";

/** Every entry below `dir`: inode plus bytes, link target or kind (symlinks not followed). */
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

/** Every temporary root a test made; each is removed after its test. */
const made: string[] = [];
afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** `root/run/RUN.json` (the input) and `root/out/d` (a real output directory, no input). */
function layout() {
  hooks.beforeTempOpen = undefined;
  hooks.afterTempClose = undefined;
  hooks.failRealpathWhileTempOpen = false;
  hooks.beforeTempRealpath = undefined;
  hooks.beforeReadlink = undefined;
  hooks.beforeRename = undefined;
  hooks.afterLstat = undefined;
  hooks.failRealpathOf = undefined;
  hooks.opened = [];
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "proof-safe-out-race-")));
  made.push(root);
  const runDir = join(root, "run");
  const outDir = join(root, "out");
  const d = join(outDir, "d");
  mkdirSync(runDir);
  mkdirSync(d, { recursive: true });
  const runJson = join(runDir, "RUN.json");
  writeFileSync(runJson, '{"run":true}\n');
  return { root, runDir, outDir, d, runJson };
}

/** Move the real directory `dir` aside (to `<dir>-real`) and put a symlink to `target` there. */
function swapToLink(dir: string, target: string): void {
  renameSync(dir, `${dir}-real`);
  symlinkSync(target, dir);
}

const inside = (p: string, dir: string) => p.startsWith(`${dir}/`) || p.startsWith(`${dir}-`);

describe("replaceFile re-checks containment immediately before the rename (#793)", () => {
  for (const name of ["b.json", "RUN.json"]) {
    it(`a symlink swapped into --out after the check and before the temporary file is created is refused (${name})`, () => {
      const l = layout();
      const out = join(l.d, name);
      expect(codeOf(() => assertOutOutside(out, [l.runDir]))).toBeUndefined();
      const before = snapshot(l.runDir);
      hooks.beforeTempOpen = () => swapToLink(l.d, l.runDir);
      expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
      // The temporary file was created in the input, then removed: nothing is left there.
      expect(hooks.opened.some((p) => p.includes(`${l.d}/`))).toBe(true);
      expect(snapshot(l.runDir)).toEqual(before);
      expect(readdirSync(`${l.d}-real`)).toEqual([]);
    });
  }

  it("row 1 swapped before the write starts: refused before any temporary file is created in the input", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    expect(codeOf(() => assertOutOutside(out, [l.runDir]))).toBeUndefined();
    swapToLink(l.d, l.runDir);
    const before = snapshot(l.runDir);
    expect(codeOf(() => replaceFile(out, "{}", [l.runDir]))).toBe("PROOF_OUT");
    expect(hooks.opened).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("a symlink planted at the final name after the temporary file was written is refused, not replaced", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    // The link leads away from every input, so only the symlink refusal can catch it.
    const elsewhere = join(l.root, "elsewhere.txt");
    writeFileSync(elsewhere, "keep\n");
    const before = snapshot(l.root);
    hooks.afterTempClose = () => symlinkSync(elsewhere, out);
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    // The planted link is left as it is; the temporary file is gone; nothing else changed.
    expect(readlinkSync(out)).toBe(elsewhere);
    expect(readdirSync(l.d)).toEqual(["b.json"]);
    const after = snapshot(l.root);
    after.delete(join("out", "d", "b.json"));
    expect(after).toEqual(before);
  });

  it("an input root re-pointed at the output directory during the write is refused (the roots are re-checked)", () => {
    const l = layout();
    const lnk = join(l.root, "lnk");
    symlinkSync(l.runDir, lnk);
    const out = join(l.d, "b.json");
    hooks.afterTempClose = () => {
      unlinkSync(lnk);
      symlinkSync(l.d, lnk);
    };
    expect(codeOf(() => writeOutside(out, [lnk], "{}"))).toBe("PROOF_OUT");
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an input root re-pointed at the target itself during the write is refused (the target is re-checked)", () => {
    const l = layout();
    const lnk = join(l.root, "lnk");
    symlinkSync(l.runDir, lnk);
    const out = join(l.d, "b.json");
    hooks.afterTempClose = () => {
      unlinkSync(lnk);
      symlinkSync(out, lnk);
    };
    expect(codeOf(() => replaceFile(out, "{}", [lnk]))).toBe("PROOF_OUT");
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("--out named through a link that is re-pointed during the write is refused (the same target is required)", () => {
    const l = layout();
    const via = join(l.root, "via");
    symlinkSync(l.d, via);
    const out = join(via, "b.json");
    expect(codeOf(() => assertOutOutside(out, [l.runDir]))).toBeUndefined();
    const before = snapshot(l.runDir);
    hooks.afterTempClose = () => {
      unlinkSync(via);
      symlinkSync(l.runDir, via);
    };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(snapshot(l.runDir)).toEqual(before);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("a temporary file created in the input, its path swapped back before the re-check, is refused and removed (its real directory is checked)", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    const before = snapshot(l.runDir);
    hooks.beforeTempOpen = () => swapToLink(l.d, l.runDir);
    hooks.afterTempClose = () => {
      unlinkSync(l.d);
      renameSync(`${l.d}-real`, l.d);
    };
    // Refused by the temporary file's real-directory check itself, not by a raced rename (#834).
    expect(refusalOf(() => writeOutside(out, [l.runDir], "{}"))).toBe(`PROOF_OUT: ${INSIDE_INPUT}`);
    // The temporary file really lay in the input; it was removed from there.
    expect(snapshot(l.runDir)).toEqual(before);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("a temporary file created in the input, its path swapped back before its real directory is taken, is refused (the directory is confirmed by inode)", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    const tmp = `.b.json.${process.pid}.tmp`;
    const before = snapshot(l.runDir);
    hooks.beforeTempOpen = () => swapToLink(l.d, l.runDir);
    hooks.beforeTempRealpath = () => {
      unlinkSync(l.d);
      renameSync(`${l.d}-real`, l.d);
    };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeTempRealpath).toBeUndefined();
    // Refused before the rename: --out was not written and no input was replaced.
    expect(readdirSync(l.d)).toEqual([]);
    // Stated limit: the temporary file lies in the input, and neither the path it was created
    // through nor a confirmed real directory reaches it, so it is left there.
    const after = snapshot(l.runDir);
    expect(readFileSync(join(l.runDir, tmp), "utf8")).toBe("{}");
    after.delete(tmp);
    expect(after).toEqual(before);
  });

  it("the cleanup removes only the file it created: a planted file at the temporary name in the input is kept", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    const planted = join(l.runDir, `.b.json.${process.pid}.tmp`);
    writeFileSync(planted, "not mine\n");
    const before = snapshot(l.runDir);
    hooks.afterTempClose = () => swapToLink(l.d, l.runDir);
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(snapshot(l.runDir)).toEqual(before);
    // Stated limit: the temporary file in the moved directory cannot be reached by its path.
    expect(readdirSync(`${l.d}-real`)).toEqual([`.b.json.${process.pid}.tmp`]);
  });

  it("a temporary file whose real directory cannot be resolved is refused (fail closed) and removed", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    const before = snapshot(l.runDir);
    hooks.failRealpathWhileTempOpen = true;
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.failRealpathWhileTempOpen).toBe(false);
    // Removed through the path it was created at: nothing is left, and --out was not written.
    expect(readdirSync(l.d)).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("an undisturbed write still succeeds and leaves only --out", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    writeOutside(out, [l.runDir], "{}");
    expect(readFileSync(out, "utf8")).toBe("{}");
    expect(readdirSync(l.d)).toEqual(["b.json"]);
    expect(hooks.opened.every((p) => !inside(p, l.runDir))).toBe(true);
  });
});

describe("writePilotBundle re-checks its run roots immediately before the rename (#793)", () => {
  it("a symlink into the run swapped into --out before the temporary file is created is refused", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    expect(codeOf(() => assertPilotOutside(l.runDir, out))).toBeUndefined();
    const before = snapshot(l.runDir);
    hooks.beforeTempOpen = () => swapToLink(l.d, l.runDir);
    expect(codeOf(() => writePilotBundle(l.runDir, out, "{}"))).toBe("PROOF_PILOT_OUT");
    expect(snapshot(l.runDir)).toEqual(before);
    expect(readdirSync(`${l.d}-real`)).toEqual([]);
  });

  it("a run directory named through a link re-pointed at the output directory during the write is refused", () => {
    const l = layout();
    const lnk = join(l.root, "lnk");
    symlinkSync(l.runDir, lnk);
    const out = join(l.d, "bundle.json");
    hooks.afterTempClose = () => {
      unlinkSync(lnk);
      symlinkSync(l.d, lnk);
    };
    expect(codeOf(() => writePilotBundle(lnk, out, "{}"))).toBe("PROOF_PILOT_OUT");
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an undisturbed pilot write still succeeds", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    writePilotBundle(l.runDir, out, "{}");
    expect(readFileSync(out, "utf8")).toBe("{}");
    expect(readdirSync(l.d)).toEqual(["bundle.json"]);
  });

  it("a temporary file whose real directory cannot be confirmed is refused with the pilot's code (#834 N1, V6)", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    const before = snapshot(l.runDir);
    hooks.failRealpathWhileTempOpen = true;
    expect(refusalOf(() => writePilotBundle(l.runDir, out, "{}"))).toBe(
      "PROOF_PILOT_OUT: the temporary file's directory cannot be confirmed",
    );
    // The unconfirmed-directory refusal was reached: the injected failure was consumed by the
    // lookup of the temporary file's real directory, and nothing was renamed or left behind.
    expect(hooks.failRealpathWhileTempOpen).toBe(false);
    expect(hooks.opened).toEqual([join(l.d, `.bundle.json.${process.pid}.tmp`)]);
    expect(readdirSync(l.d)).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  // The pilot's input directories are [run, anchor directory of the run as named, anchor directory
  // of the real run]. The run is named through `root/links/run` so the two anchor directories
  // differ: `root/links/attempt-anchors` (the second root) and `root/attempt-anchors` (the third).
  for (const [which, anchorOf] of [
    ["the second root (the anchor directory of the run as named)", (r: string) => join(r, "links")],
    ["the third root (the anchor directory of the real run)", (r: string) => r],
  ] as const) {
    it(`a temporary file that lands in ${which} is refused (#834 N2, V9)`, () => {
      const l = layout();
      const links = join(l.root, "links");
      mkdirSync(links);
      const runVia = join(links, "run");
      symlinkSync(l.runDir, runVia);
      for (const a of [join(links, "attempt-anchors"), join(l.root, "attempt-anchors")])
        mkdirSync(a);
      const anchorDir = join(anchorOf(l.root), "attempt-anchors");
      const tmp = `.bundle.json.${process.pid}.tmp`;
      const out = join(l.d, "bundle.json");
      expect(codeOf(() => assertPilotOutside(runVia, out))).toBeUndefined();
      const before = snapshot(l.root);
      let landed: string[] = [];
      // Swapped to the anchor directory while the temporary file is created, and back before the
      // re-check, so `--out` resolves to the same target and only the temporary file's real
      // directory lies in an input.
      hooks.beforeTempOpen = () => swapToLink(l.d, anchorDir);
      hooks.afterTempClose = () => {
        landed = readdirSync(anchorDir);
        unlinkSync(l.d);
        renameSync(`${l.d}-real`, l.d);
      };
      // Refused by the temporary file's real-directory check, not by the rename (which would fail
      // on the path swapped back, and is refused with the same code since #834 N3).
      expect(refusalOf(() => writePilotBundle(runVia, out, "{}"))).toBe(
        `PROOF_PILOT_OUT: ${INSIDE_INPUT}`,
      );
      // It really lay in that anchor directory, and was removed from there.
      expect(landed).toEqual([tmp]);
      expect(readdirSync(anchorDir)).toEqual([]);
      expect(readdirSync(l.d)).toEqual([]);
      expect(snapshot(l.root)).toEqual(before);
    });
  }
});

describe("raced --out runs end in a code, never an uncoded error (#834 N3)", () => {
  it("a symlink in --out removed between its lstat and readlink is refused (ENOENT)", () => {
    const l = layout();
    const via = join(l.root, "via");
    symlinkSync(l.d, via);
    const before = snapshot(l.root);
    hooks.beforeReadlink = () => unlinkSync(via);
    expect(codeOf(() => writeOutside(join(via, "b.json"), [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeReadlink).toBeUndefined();
    const after = snapshot(l.root);
    expect(after.has("via")).toBe(false);
    before.delete("via");
    expect(after).toEqual(before);
  });

  it("a symlink in --out replaced by a directory between its lstat and readlink is refused (EINVAL)", () => {
    const l = layout();
    const via = join(l.root, "via");
    symlinkSync(l.d, via);
    hooks.beforeReadlink = () => {
      unlinkSync(via);
      mkdirSync(via);
    };
    expect(codeOf(() => writeOutside(join(via, "b.json"), [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeReadlink).toBeUndefined();
    expect(readdirSync(via)).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("the CLI prints PROOF_OUT, not an uncoded error, for the raced readlink", () => {
    const l = layout();
    const via = join(l.root, "via");
    symlinkSync(l.d, via);
    const before = snapshot(l.runDir);
    hooks.beforeReadlink = () => unlinkSync(via);
    const out: string[] = [];
    const err: string[] = [];
    const code = main(["export", l.runJson, "--out", join(via, "b.json")], {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    expect(code).toBe(1);
    expect(err.join("")).toBe("");
    expect(JSON.parse(out.join(""))).toMatchObject({ ok: false, code: "PROOF_OUT" });
    expect(out.join("")).not.toContain(l.root);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("a working directory that cannot be resolved makes a relative --out unresolvable: refused", () => {
    const l = layout();
    hooks.failRealpathOf = process.cwd();
    expect(codeOf(() => writeOutside(join("no-such-dir", "b.json"), [l.runDir], "{}"))).toBe(
      "PROOF_OUT",
    );
    expect(hooks.failRealpathOf).toBeUndefined();
    expect(hooks.opened).toEqual([]);
  });

  it("the output directory removed before the temporary file is created is refused (ENOENT)", () => {
    const l = layout();
    const before = snapshot(l.runDir);
    hooks.beforeTempOpen = () => rmSync(l.d, { recursive: true });
    expect(codeOf(() => writeOutside(join(l.d, "b.json"), [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.opened).toEqual([join(l.d, `.b.json.${process.pid}.tmp`)]);
    expect(readdirSync(l.outDir)).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("the output directory replaced by a file before the temporary file is created is refused (ENOTDIR)", () => {
    const l = layout();
    hooks.beforeTempOpen = () => {
      rmSync(l.d, { recursive: true });
      writeFileSync(l.d, "x");
    };
    expect(codeOf(() => writeOutside(join(l.d, "b.json"), [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(readFileSync(l.d, "utf8")).toBe("x");
    expect(readdirSync(l.outDir)).toEqual(["d"]);
  });

  it("a non-empty directory made at --out just before the rename is refused (EISDIR); the temporary file is removed", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    hooks.beforeRename = () => {
      mkdirSync(out);
      writeFileSync(join(out, "x"), "x");
    };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeRename).toBeUndefined();
    expect(readdirSync(l.d)).toEqual(["b.json"]);
    expect(readdirSync(out)).toEqual(["x"]);
  });

  it("the temporary file removed just before the rename is refused (ENOENT); --out is not written", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    hooks.beforeRename = () => unlinkSync(join(l.d, `.b.json.${process.pid}.tmp`));
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("the pilot writer refuses a raced rename with its own code", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    hooks.beforeRename = () => unlinkSync(join(l.d, `.bundle.json.${process.pid}.tmp`));
    expect(codeOf(() => writePilotBundle(l.runDir, out, "{}"))).toBe("PROOF_PILOT_OUT");
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an error that is not a path race (I/O) is not reported as a refusal; the temporary file is removed", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    hooks.beforeRename = () => {
      throw Object.assign(new Error("injected EIO"), { code: "EIO" });
    };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toMatch(/^other:.*EIO/);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an existing --out removed between checks is not an uncoded error: one lstat per check", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    writeFileSync(out, "old\n");
    // Removed right after the first lstat of the target (the symlink check).
    hooks.afterLstat = { path: out, nth: 1, run: () => unlinkSync(out) };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBeUndefined();
    expect(hooks.afterLstat).toBeUndefined();
    expect(readFileSync(out, "utf8")).toBe("{}");
  });

  it("the output directory removed between the resolution of --out and its directory check is refused, not uncoded", () => {
    const l = layout();
    // The second lstat of the parent is the "is it a directory" check of `resolveOut` (the first
    // is the walk of `realOf`); it is removed right after it.
    hooks.afterLstat = { path: l.d, nth: 2, run: () => rmSync(l.d, { recursive: true }) };
    expect(codeOf(() => writeOutside(join(l.d, "b.json"), [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.afterLstat).toBeUndefined();
    expect(readdirSync(l.outDir)).toEqual([]);
  });
});

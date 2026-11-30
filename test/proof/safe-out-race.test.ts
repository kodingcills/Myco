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
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anchorPathFor } from "../../src/m2/attempt-ledger.ts";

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
  /** Runs once, inside the first `readlinkSync` of `path`, before the link is read (#834). */
  beforeReadlink: undefined as undefined | { path: string; fn: () => void },
  /**
   * The link at `path` flickers: its `n`-th `readlinkSync` (1-based) fails with ENOENT for each
   * `n` in `calls`, as if it were removed for exactly that call and restored right after (B1).
   */
  readlinkFlicker: undefined as undefined | { path: string; calls: number[]; seen: number },
  /**
   * Every `readlinkSync` of `path` made while a function named `inside` is on the call stack
   * fails with ENOENT (counted in `seen`): a flicker pinned to one caller, not to a call count
   * (#851 round 2 B2).
   */
  readlinkFlickerIn: undefined as undefined | { path: string; inside: string; seen: number },
  /** Runs once, right after `openSync` of exactly `path` (not a temporary file) returned (#851). */
  afterOpen: undefined as undefined | { path: string; fn: () => void },
  /** Makes every `realpathSync.native` of exactly this path fail with ENOENT (#834 N3). */
  failRealpathOf: undefined as undefined | string,
  /** Runs once, after the `skip + 1`-th successful `lstatSync` of `path` returned (#834). */
  afterLstat: undefined as undefined | { path: string; skip: number; fn: () => void },
  /** Runs once, inside the `renameSync` of a temporary file, before the rename (#834). */
  beforeTempRename: undefined as undefined | (() => void),
  /** Every temporary file the write tried to rename onto its target. */
  renamed: [] as string[],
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
    const after = hooks.afterOpen;
    if (!isTemp && after !== undefined && String(args[0]) === after.path) {
      hooks.afterOpen = undefined;
      after.fn();
    }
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
    if (hooks.failRealpathOf !== undefined && String(args[0]) === hooks.failRealpathOf)
      throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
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
    const f = hooks.readlinkFlicker;
    if (f !== undefined && String(args[0]) === f.path) {
      f.seen += 1;
      if (f.calls.includes(f.seen))
        throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
    }
    const fi = hooks.readlinkFlickerIn;
    if (fi !== undefined && String(args[0]) === fi.path) {
      const stack = new Error().stack ?? "";
      if (new RegExp(`\\b${fi.inside}\\b`).test(stack)) {
        fi.seen += 1;
        throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
      }
    }
    const h = hooks.beforeReadlink;
    if (h !== undefined && String(args[0]) === h.path) {
      hooks.beforeReadlink = undefined;
      h.fn();
    }
    return (real.readlinkSync as (...a: unknown[]) => string)(...args);
  }) as typeof real.readlinkSync;
  const lstatSync = ((...args: unknown[]) => {
    const st = (real.lstatSync as (...a: unknown[]) => unknown)(...args);
    const h = hooks.afterLstat;
    if (h !== undefined && String(args[0]) === h.path) {
      if (h.skip > 0) h.skip -= 1;
      else {
        hooks.afterLstat = undefined;
        h.fn();
      }
    }
    return st;
  }) as typeof real.lstatSync;
  const renameSync = ((...args: unknown[]) => {
    if (String(args[0]).endsWith(".tmp")) {
      hooks.renamed.push(String(args[0]));
      const h = hooks.beforeTempRename;
      hooks.beforeTempRename = undefined;
      h?.();
    }
    return (real.renameSync as (...a: unknown[]) => void)(...args);
  }) as typeof real.renameSync;
  const fs = { openSync, closeSync, realpathSync, readlinkSync, lstatSync, renameSync };
  return { ...real, default: { ...real, ...fs }, ...fs };
});

const { ProofExportError } = await import("../../src/proof/bundle.ts");
const { assertOutOutside, fileRoots, isInside, readPinned, realOf, replaceFile, writeOutside } =
  await import("../../src/proof/safe-out.ts");
const { assertPilotOutside, writePilotBundle } = await import("../../src/proof/from-pilot.ts");

const codeOf = (f: () => void): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof ProofExportError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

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
  hooks.readlinkFlicker = undefined;
  hooks.readlinkFlickerIn = undefined;
  hooks.afterOpen = undefined;
  hooks.failRealpathOf = undefined;
  hooks.beforeTempRealpath = undefined;
  hooks.beforeReadlink = undefined;
  hooks.afterLstat = undefined;
  hooks.beforeTempRename = undefined;
  hooks.renamed = [];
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
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    // Refused by the re-check, before any rename was tried (#834: a failed rename is coded too).
    expect(hooks.renamed).toEqual([]);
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
    expect(hooks.renamed).toEqual([]);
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

  it("V6: a temporary file whose real directory cannot be confirmed is refused with the pilot's own code (#834 N1)", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    const before = snapshot(l.runDir);
    hooks.failRealpathWhileTempOpen = true;
    expect(codeOf(() => writePilotBundle(l.runDir, out, "{}"))).toBe("PROOF_PILOT_OUT");
    // The injected failure was consumed by the lookup of the temporary file's real directory.
    expect(hooks.failRealpathWhileTempOpen).toBe(false);
    expect(hooks.opened.some((p) => p.startsWith(`${l.d}/`))).toBe(true);
    expect(hooks.renamed).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("V9: a temporary file that lands in the run's anchor directory (the second root) is refused before the rename and removed (#834 N2)", () => {
    const l = layout();
    const anchorDir = join(l.root, "attempt-anchors");
    mkdirSync(anchorDir);
    // The anchor directory is an input root of the pilot writer, but not its first one.
    expect(dirname(anchorPathFor(l.runDir))).toBe(anchorDir);
    expect(anchorDir.startsWith(`${l.runDir}/`)).toBe(false);
    writeFileSync(join(anchorDir, "run.jsonl"), '{"head":1}\n');
    const out = join(l.d, "bundle.json");
    expect(codeOf(() => assertPilotOutside(l.runDir, out))).toBeUndefined();
    const beforeRun = snapshot(l.runDir);
    const beforeAnchor = snapshot(anchorDir);
    // The temporary file is created through a link into the anchor directory; the output path
    // is swapped back before the re-check, so only the temporary file's directory is inside.
    hooks.beforeTempOpen = () => swapToLink(l.d, anchorDir);
    let landed: string[] = [];
    hooks.afterTempClose = () => {
      landed = readdirSync(anchorDir);
      unlinkSync(l.d);
      renameSync(`${l.d}-real`, l.d);
    };
    expect(codeOf(() => writePilotBundle(l.runDir, out, "{}"))).toBe("PROOF_PILOT_OUT");
    // The temporary file really lay in the anchor directory.
    expect(landed).toContain(`.bundle.json.${process.pid}.tmp`);
    expect(hooks.renamed).toEqual([]);
    // Removed from there; nothing else changed, and --out was not written.
    expect(snapshot(anchorDir)).toEqual(beforeAnchor);
    expect(snapshot(l.runDir)).toEqual(beforeRun);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an undisturbed pilot write still succeeds", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    writePilotBundle(l.runDir, out, "{}");
    expect(readFileSync(out, "utf8")).toBe("{}");
    expect(readdirSync(l.d)).toEqual(["bundle.json"]);
  });
});

/** The code and message of a `ProofExportError`, or `other:` and the raw error. */
function refusal(f: () => void): { code: string; message: string } | undefined {
  try {
    f();
  } catch (e) {
    if (e instanceof ProofExportError) return { code: e.code, message: e.message };
    return { code: `other:${String(e)}`, message: "" };
  }
  return undefined;
}

describe("a raced --out ends in a coded refusal, never a raw ENOENT or EINVAL (#834 N3)", () => {
  it("a symlink in --out removed while realOf reads it (readlink ENOENT) is refused as PROOF_OUT", () => {
    const l = layout();
    const via = join(l.root, "via");
    symlinkSync(l.d, via);
    const out = join(via, "b.json");
    const before = snapshot(l.runDir);
    hooks.beforeReadlink = { path: via, fn: () => unlinkSync(via) };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeReadlink).toBeUndefined();
    expect(hooks.opened).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("a symlink in --out replaced by a directory while realOf reads it (readlink EINVAL) is refused as PROOF_OUT", () => {
    const l = layout();
    const via = join(l.root, "via");
    symlinkSync(l.d, via);
    const out = join(via, "b.json");
    hooks.beforeReadlink = {
      path: via,
      fn: () => {
        unlinkSync(via);
        mkdirSync(via);
      },
    };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeReadlink).toBeUndefined();
    expect(hooks.opened).toEqual([]);
    expect(readdirSync(via)).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an input root named through a link that vanishes while it is resolved is refused (an unresolvable root contains everything)", () => {
    const l = layout();
    const lnk = join(l.root, "lnk");
    symlinkSync(l.runDir, lnk);
    const out = join(l.d, "b.json");
    hooks.beforeReadlink = { path: lnk, fn: () => unlinkSync(lnk) };
    expect(codeOf(() => writeOutside(out, [lnk], "{}"))).toBe("PROOF_OUT");
    expect(hooks.beforeReadlink).toBeUndefined();
    expect(hooks.opened).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("the output directory moved away just before the exclusive create (open ENOENT) is refused as PROOF_OUT, naming the errno only", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    const before = snapshot(l.runDir);
    hooks.beforeTempOpen = () => renameSync(l.d, `${l.d}-gone`);
    const r = refusal(() => writeOutside(out, [l.runDir], "{}"));
    expect(r?.code).toBe("PROOF_OUT");
    expect(r?.message).toBe("PROOF_OUT: the temporary file cannot be created (ENOENT)");
    expect(hooks.renamed).toEqual([]);
    expect(readdirSync(`${l.d}-gone`)).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("the output directory replaced by a file just before the exclusive create (open ENOTDIR) is refused as PROOF_OUT", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    hooks.beforeTempOpen = () => {
      renameSync(l.d, `${l.d}-gone`);
      writeFileSync(l.d, "a file\n");
    };
    const r = refusal(() => writeOutside(out, [l.runDir], "{}"));
    expect(r?.code).toBe("PROOF_OUT");
    expect(r?.message).toBe("PROOF_OUT: the temporary file cannot be created (ENOTDIR)");
    expect(readFileSync(l.d, "utf8")).toBe("a file\n");
    expect(readdirSync(`${l.d}-gone`)).toEqual([]);
  });

  it("the temporary file removed by another process just before the rename (rename ENOENT) is refused as PROOF_OUT, and --out is not written", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    hooks.beforeTempRename = () => unlinkSync(join(l.d, `.b.json.${process.pid}.tmp`));
    const r = refusal(() => writeOutside(out, [l.runDir], "{}"));
    expect(r?.code).toBe("PROOF_OUT");
    expect(r?.message).toBe(
      "PROOF_OUT: the temporary file cannot be renamed onto the output path (ENOENT)",
    );
    expect(hooks.renamed).toHaveLength(1);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an --out entry removed between its existence check and its type check is not a raw ENOENT (one lstat)", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    writeFileSync(out, "old\n");
    // The first lstat of the target (the symlink check) sees the old file; it is gone right after.
    hooks.afterLstat = { path: out, skip: 0, fn: () => unlinkSync(out) };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBeUndefined();
    expect(hooks.afterLstat).toBeUndefined();
    expect(readFileSync(out, "utf8")).toBe("{}");
    expect(readdirSync(l.d)).toEqual(["b.json"]);
  });

  it("the output directory moved away between its existence check and its type check is refused as PROOF_OUT (one lstat)", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    // lstat #1 of the directory is realOf's walk; #2 is resolveOut's own check of the parent.
    hooks.afterLstat = { path: l.d, skip: 1, fn: () => renameSync(l.d, `${l.d}-gone`) };
    expect(codeOf(() => writeOutside(out, [l.runDir], "{}"))).toBe("PROOF_OUT");
    expect(hooks.afterLstat).toBeUndefined();
    expect(readdirSync(`${l.d}-gone`)).toEqual([]);
  });

  it("export-pilot's raced create is refused with its own code, PROOF_PILOT_OUT", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    hooks.beforeTempOpen = () => renameSync(l.d, `${l.d}-gone`);
    const r = refusal(() => writePilotBundle(l.runDir, out, "{}"));
    expect(r?.code).toBe("PROOF_PILOT_OUT");
    expect(r?.message).toBe("PROOF_PILOT_OUT: the temporary file cannot be created (ENOENT)");
    expect(readdirSync(`${l.d}-gone`)).toEqual([]);
  });

  it("export-pilot's raced rename is refused with its own code, PROOF_PILOT_OUT", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    hooks.beforeTempRename = () => unlinkSync(join(l.d, `.bundle.json.${process.pid}.tmp`));
    expect(codeOf(() => writePilotBundle(l.runDir, out, "{}"))).toBe("PROOF_PILOT_OUT");
    expect(readdirSync(l.d)).toEqual([]);
  });
});

describe("an input link that flickers while its roots are taken fails closed, never writes into the input (#851 round 1 B1)", () => {
  it("fileRoots: a link unreadable for one lookup contributes a root that stays unresolvable after it is back", () => {
    const l = layout();
    const inDir = join(l.root, "in");
    mkdirSync(inDir);
    const input = join(inDir, "RUN.json");
    symlinkSync(l.runJson, input);
    hooks.readlinkFlicker = { path: input, calls: [1], seen: 0 };
    const roots = fileRoots(input);
    expect(hooks.readlinkFlicker.seen).toBe(1);
    // The link is back: the path itself would now resolve to RUN.json, not to run/.
    expect(realOf(input)).toBe(l.runJson);
    // Every target, the real run directory and an unrelated one alike, is inside some root.
    expect(roots.some((r) => isInside(join(l.runDir, "out.json"), r))).toBe(true);
    expect(roots.some((r) => isInside(join(l.d, "out.json"), r))).toBe(true);
  });

  it("export: RUN.json named through a link that flickers inside fileRoots, --out in its real directory, is refused as PROOF_OUT and run/ is unchanged", () => {
    const l = layout();
    const inDir = join(l.root, "in");
    mkdirSync(inDir);
    const input = join(inDir, "RUN.json");
    symlinkSync(l.runJson, input);
    const out = join(l.runDir, "out.json");
    // Undisturbed, the export order of src/proof/cli.ts refuses this --out.
    expect(codeOf(() => assertOutOutside(out, fileRoots(input)))).toBe("PROOF_OUT");
    const before = snapshot(l.runDir);
    // The cli.ts export order: roots taken once (the link flickers there), checked, then written.
    hooks.readlinkFlicker = { path: input, calls: [1], seen: 0 };
    const r = refusal(() => {
      const runRoots = fileRoots(input);
      assertOutOutside(out, runRoots);
      writeOutside(out, runRoots, "{}");
    });
    // The flicker was consumed by fileRoots' lookup.
    expect(hooks.readlinkFlicker.seen).toBeGreaterThanOrEqual(1);
    expect(r?.code).toBe("PROOF_OUT");
    expect(r?.message).not.toContain(l.root);
    expect(hooks.opened).toEqual([]);
    expect(hooks.renamed).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("export-pilot: a run named through a link that is unreadable inside every pilotRoots call (and only there), --out in the real run's anchor directory, is refused by assertPilotOutside and nothing is written (#851 round 2 B2)", () => {
    const l = layout();
    const anchorDir = join(l.root, "attempt-anchors");
    mkdirSync(anchorDir);
    expect(dirname(anchorPathFor(l.runDir))).toBe(anchorDir);
    writeFileSync(join(anchorDir, "run.jsonl"), '{"head":1}\n');
    const links = join(l.root, "links");
    mkdirSync(links);
    const lnk = join(links, "lnk");
    symlinkSync(l.runDir, lnk);
    const out = join(anchorDir, "bundle.json");
    // Undisturbed, the run's anchor directory is an input root.
    expect(codeOf(() => assertPilotOutside(lnk, out))).toBe("PROOF_PILOT_OUT");
    const beforeRun = snapshot(l.runDir);
    const beforeAnchor = snapshot(anchorDir);
    // Pinned to the caller, not to a call count: every lookup of the link that pilotRoots makes
    // fails, every other lookup (isInside resolving the run as named) succeeds. So the only root
    // that names the real anchor directory is the one pilotRoots makes for an unresolved run.
    hooks.readlinkFlickerIn = { path: lnk, inside: "pilotRoots", seen: 0 };
    const r = refusal(() => writePilotBundle(lnk, out, "{}"));
    expect(hooks.readlinkFlickerIn.seen).toBeGreaterThanOrEqual(1);
    expect(r).toEqual({
      code: "PROOF_PILOT_OUT",
      message: "PROOF_PILOT_OUT: the output path is inside the run",
    });
    expect(hooks.opened).toEqual([]);
    expect(hooks.renamed).toEqual([]);
    expect(snapshot(anchorDir)).toEqual(beforeAnchor);
    expect(snapshot(l.runDir)).toEqual(beforeRun);
  });

  it("export-pilot (round 2, superseded count): a run named through a link that flickers at its 1st and 4th readlink is refused as PROOF_PILOT_OUT and nothing is written", () => {
    const l = layout();
    const anchorDir = join(l.root, "attempt-anchors");
    mkdirSync(anchorDir);
    expect(dirname(anchorPathFor(l.runDir))).toBe(anchorDir);
    writeFileSync(join(anchorDir, "run.jsonl"), '{"head":1}\n');
    const links = join(l.root, "links");
    mkdirSync(links);
    const lnk = join(links, "lnk");
    symlinkSync(l.runDir, lnk);
    const out = join(anchorDir, "bundle.json");
    // Undisturbed, the run's anchor directory is an input root.
    expect(codeOf(() => assertPilotOutside(lnk, out))).toBe("PROOF_PILOT_OUT");
    const beforeRun = snapshot(l.runDir);
    const beforeAnchor = snapshot(anchorDir);
    // The 1st readlink is pilotRoots in assertPilotOutside (then 2 more for isInside's two forms
    // of the run as named); the 4th is pilotRoots in writePilotBundle's own assertPilotOutside.
    hooks.readlinkFlicker = { path: lnk, calls: [1, 4], seen: 0 };
    expect(codeOf(() => writePilotBundle(lnk, out, "{}"))).toBe("PROOF_PILOT_OUT");
    expect(hooks.readlinkFlicker.seen).toBeGreaterThanOrEqual(1);
    expect(hooks.opened).toEqual([]);
    expect(hooks.renamed).toEqual([]);
    expect(snapshot(anchorDir)).toEqual(beforeAnchor);
    expect(snapshot(l.runDir)).toEqual(beforeRun);
  });

  it("N3: a relative path when the working directory cannot be resolved is unresolvable, and --out is refused as PROOF_OUT", () => {
    layout();
    hooks.failRealpathOf = process.cwd();
    expect(realOf("rel/x.json")).toBeUndefined();
    const r = refusal(() => writeOutside("x.json", [], "{}"));
    expect(r?.code).toBe("PROOF_OUT");
    expect(hooks.opened).toEqual([]);
  });
});

describe("pinned reads: the directory a file was really read from is an input directory, whatever its link does (#851 round 2 B3)", () => {
  /** `root/in/RUN.json`, a link to `run/RUN.json`; `root/other.json`, a different file. */
  function linked() {
    const l = layout();
    const inDir = join(l.root, "in");
    mkdirSync(inDir);
    const input = join(inDir, "RUN.json");
    symlinkSync(l.runJson, input);
    const other = join(l.root, "other.json");
    writeFileSync(other, '{"other":true}\n');
    return { ...l, inDir, input, other };
  }

  it("readPinned returns the bytes read and the real directory, pinned by device and inode", () => {
    const l = linked();
    const { bytes, root } = readPinned(l.input, "PROOF_OUT");
    expect(bytes.toString("utf8")).toBe('{"run":true}\n');
    expect(root.dir).toBe(l.runDir);
    expect(root.pin).toEqual({
      real: l.runJson,
      dev: lstatSync(l.runJson).dev,
      ino: lstatSync(l.runJson).ino,
    });
  });

  it("the link re-pointed between the open and the lookup of its real path is refused: the file there is not the file read", () => {
    const l = linked();
    hooks.afterOpen = {
      path: l.input,
      fn: () => {
        unlinkSync(l.input);
        symlinkSync(l.other, l.input);
      },
    };
    const r = refusal(() => readPinned(l.input, "PROOF_OUT"));
    expect(hooks.afterOpen).toBeUndefined();
    expect(r).toEqual({
      code: "PROOF_OUT",
      message: "PROOF_OUT: an input file's real directory cannot be confirmed",
    });
  });

  it("the link removed between the open and the lookup is refused with the caller's code", () => {
    const l = linked();
    hooks.afterOpen = { path: l.input, fn: () => unlinkSync(l.input) };
    expect(codeOf(() => readPinned(l.input, "PROOF_PILOT_OUT"))).toBe("PROOF_PILOT_OUT");
  });

  it("D1: link absent when RUN.json's path roots are taken, present for the read, absent again for the write: refused, run/ unchanged", () => {
    const l = linked();
    const out = join(l.runDir, "out.json");
    const before = snapshot(l.runDir);
    unlinkSync(l.input);
    const runRoots = fileRoots(l.input);
    // The path roots alone pass: they name in/, not run/.
    expect(codeOf(() => assertOutOutside(out, runRoots))).toBeUndefined();
    symlinkSync(l.runJson, l.input);
    const { root } = readPinned(l.input, "PROOF_OUT");
    unlinkSync(l.input);
    const r = refusal(() => writeOutside(out, [...runRoots, root], "{}"));
    expect(r).toEqual({
      code: "PROOF_OUT",
      message: "PROOF_OUT: the output path is inside an input directory",
    });
    expect(hooks.opened).toEqual([]);
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("D2: RUN.json a plain file when its path roots are taken, then a link to run/RUN.json for the read: refused, run/ unchanged", () => {
    const l = linked();
    const out = join(l.runDir, "out.json");
    const before = snapshot(l.runDir);
    unlinkSync(l.input);
    writeFileSync(l.input, '{"plain":true}\n');
    const runRoots = fileRoots(l.input);
    expect(codeOf(() => assertOutOutside(out, runRoots))).toBeUndefined();
    unlinkSync(l.input);
    symlinkSync(l.runJson, l.input);
    const { root } = readPinned(l.input, "PROOF_OUT");
    expect(codeOf(() => writeOutside(out, [...runRoots, root], "{}"))).toBe("PROOF_OUT");
    expect(snapshot(l.runDir)).toEqual(before);
  });

  it("a fixed root is not resolved again: the link the file was read through, re-pointed after the read, does not move the root", () => {
    const l = linked();
    const { root } = readPinned(l.input, "PROOF_OUT");
    unlinkSync(l.input);
    symlinkSync(l.other, l.input);
    expect(isInside(join(l.runDir, "out.json"), root)).toBe(true);
    expect(isInside(join(l.d, "out.json"), root)).toBe(false);
  });

  it("the input directory moved away during the write (the pinned file is no longer at its real path) is refused, the temporary file removed", () => {
    const l = linked();
    const out = join(l.d, "b.json");
    const { root } = readPinned(l.input, "PROOF_OUT");
    hooks.afterTempClose = () => renameSync(l.runDir, `${l.runDir}-moved`);
    const r = refusal(() => writeOutside(out, [root], "{}"));
    expect(r).toEqual({
      code: "PROOF_OUT",
      message: "PROOF_OUT: an input file moved during the write",
    });
    expect(hooks.renamed).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("B5 (#1005): the input directory moved away and another file of the same name put at the pinned real path: --out in the moved directory (the one read) is refused, nothing is created", () => {
    const l = linked();
    const moved = `${l.runDir}-moved`;
    const out = join(moved, "b.json");
    const { root } = readPinned(l.input, "PROOF_OUT");
    renameSync(l.runDir, moved);
    mkdirSync(l.runDir);
    writeFileSync(l.runJson, '{"run":true}\n');
    const before = snapshot(moved);
    // The path roots now name the new run/, not the directory the file was read from.
    const r = refusal(() => writeOutside(out, [...fileRoots(l.input), root], "{}"));
    expect(r).toEqual({
      code: "PROOF_OUT",
      message: "PROOF_OUT: an input file moved during the write",
    });
    expect(hooks.opened).toEqual([]);
    expect(snapshot(moved)).toEqual(before);
  });

  it("B5 (#1005): the same, with the swap during the write (after the temporary file was written): refused before the rename, the temporary file removed", () => {
    const l = linked();
    const moved = `${l.runDir}-moved`;
    mkdirSync(moved);
    const out = join(l.d, "b.json");
    const { root } = readPinned(l.input, "PROOF_OUT");
    hooks.afterTempClose = () => {
      rmSync(moved, { recursive: true });
      renameSync(l.runDir, moved);
      mkdirSync(l.runDir);
      writeFileSync(l.runJson, '{"run":true}\n');
    };
    const r = refusal(() => writeOutside(out, [root], "{}"));
    expect(r).toEqual({
      code: "PROOF_OUT",
      message: "PROOF_OUT: an input file moved during the write",
    });
    expect(hooks.renamed).toEqual([]);
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("an undisturbed write against pinned roots still succeeds", () => {
    const l = linked();
    const out = join(l.d, "b.json");
    const { root } = readPinned(l.input, "PROOF_OUT");
    writeOutside(out, [...fileRoots(l.input), root], "{}");
    expect(readFileSync(out, "utf8")).toBe("{}");
  });
});

describe("a working directory that cannot be read gives a coded refusal, never a raw ENOENT (#851 round 2 N2)", () => {
  const goneCwd = () =>
    vi.spyOn(process, "cwd").mockImplementation(() => {
      throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
    });

  it("a relative input root (path.resolve needs the working directory) is unresolvable: --out is refused as PROOF_OUT", () => {
    const l = layout();
    const out = join(l.d, "b.json");
    const spy = goneCwd();
    try {
      const r = refusal(() => writeOutside(out, ["rel/run"], "{}"));
      expect(r?.code).toBe("PROOF_OUT");
    } finally {
      spy.mockRestore();
    }
    expect(readdirSync(l.d)).toEqual([]);
  });

  it("export-pilot with a relative run directory: the anchor directory cannot be formed, refused as PROOF_PILOT_OUT", () => {
    const l = layout();
    const out = join(l.d, "bundle.json");
    const spy = goneCwd();
    try {
      const r = refusal(() => writePilotBundle("rel/run", out, "{}"));
      expect(r?.code).toBe("PROOF_PILOT_OUT");
    } finally {
      spy.mockRestore();
    }
    expect(readdirSync(l.d)).toEqual([]);
  });
});

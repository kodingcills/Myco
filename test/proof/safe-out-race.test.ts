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
  const fs = { openSync, closeSync, realpathSync };
  return { ...real, default: { ...real, ...fs }, ...fs };
});

const { ProofExportError } = await import("../../src/proof/bundle.ts");
const { assertOutOutside, replaceFile, writeOutside } = await import("../../src/proof/safe-out.ts");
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
  hooks.beforeTempRealpath = undefined;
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
});

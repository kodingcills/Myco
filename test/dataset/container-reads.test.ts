/**
 * Track U container follow-ups (#585, #587). Every planted value is synthetic.
 *  - #587 item 2: the parent owns the FIFO child's work directory, so a killed child leaves
 *    nothing behind (in the work directory's base or in the child's own temp dir).
 *  - #587 item 3: `validateContainer` reads a file only through a non-blocking open of the file
 *    its lstat saw: a swap to a FIFO between the lstat and the read is NOT_REGULAR at once (it
 *    never blocks), and a swap to another regular file is SWAPPED. The FIFO cases run in a child
 *    process with a hard timeout, so a broken guard fails in at most 8 s instead of hanging.
 *  - #585: a stray entry name appears in problem text only as `#<n>`, numbered among the strays
 *    only and reported after the fixed-name problems, never as any digest of it: the text depends
 *    only on how many strays there are, so it carries no bit of any name.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTAINER_PROBLEM_CODES,
  containerHashLedger,
  exportDataset,
  validateContainer,
} from "../../src/dataset/export.ts";
import { runFifoChild } from "./fifo-run.ts";
import { candidate } from "./identity-fixture.ts";

const NOBODY = { identity: { user: "nobody-u", host: "nohost-u" } };
const tmp = () => mkdtempSync(join(tmpdir(), "myco-u-reads-"));
const NAMES = ["records.jsonl", "manifest.json"] as const;
const POSIX = process.platform !== "win32";
/** A temp dir's entries, less the `tsx-*` cache the TypeScript loader itself keeps there. */
const ownEntries = (d: string) => readdirSync(d).filter((e) => !e.startsWith("tsx-"));

describe("#587 item 2: the parent creates and removes the FIFO child's work directory", () => {
  it.skipIf(!POSIX)(
    "a child killed mid-run leaves no directory behind, in the base or in its own temp dir",
    () => {
      const b = tmp();
      try {
        const base = join(b, "base");
        const childTmp = join(b, "child-tmp");
        mkdirSync(base);
        mkdirSync(childTmp);
        // `hold` exports into the work directory, says so, then blocks until it is killed.
        const run = runFifoChild("hold", "records.jsonl", {
          base,
          timeoutMs: 6_000,
          env: { TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp },
        });
        expect(run.child.stdout, "the child reached its work before the kill").toContain(
          "exported",
        );
        expect(run.child.signal, "the child was killed by the timeout").toBe("SIGKILL");
        expect(existsSync(run.workDir), "the parent removed the work directory").toBe(false);
        expect(readdirSync(base), "nothing left in the work directory's base").toEqual([]);
        expect(ownEntries(childTmp), "the child made nothing in its own temp dir").toEqual([]);
      } finally {
        rmSync(b, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.skipIf(!POSIX)(
    "a child given no work directory refuses (it never makes its own)",
    () => {
      const childTmp = tmp();
      try {
        const child = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            join(import.meta.dirname, "fifo-child.ts"),
            "planted",
            "records.jsonl",
          ],
          {
            cwd: join(import.meta.dirname, "..", ".."),
            encoding: "utf8",
            timeout: 8_000,
            killSignal: "SIGKILL",
            env: { ...process.env, TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp },
          },
        );
        expect(child.status).toBe(2);
        expect(ownEntries(childTmp)).toEqual([]);
      } finally {
        rmSync(childTmp, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe("#587 item 3: no read between lstat and open can block or read another file", () => {
  it.skipIf(!POSIX).each(NAMES)(
    "%s swapped for a FIFO after its lstat is NOT_REGULAR at once (never blocks)",
    (name) => {
      const { child, ms } = runFifoChild("swap-fifo", name);
      expect(child.signal, "validateContainer blocked on the swapped-in FIFO and was killed").toBe(
        null,
      );
      expect(child.status).toBe(0);
      const problems = JSON.parse(child.stdout.trim()) as string[];
      expect(problems).toContain(`NOT_REGULAR ${name}`);
      expect(ms).toBeLessThan(8_000);
    },
    15_000,
  );

  it.skipIf(!POSIX).each(NAMES)(
    "%s swapped for another regular file (same bytes) after its lstat is SWAPPED",
    (name) => {
      const { child } = runFifoChild("swap-file", name);
      expect(child.signal).toBe(null);
      expect(child.status).toBe(0);
      const problems = JSON.parse(child.stdout.trim()) as string[];
      expect(problems).toContain(`SWAPPED ${name}`);
      for (const p of problems)
        expect((CONTAINER_PROBLEM_CODES as readonly string[]).includes(p.split(" ")[0]!), p).toBe(
          true,
        );
    },
    15_000,
  );

  it("an untouched container still validates and still yields its hash ledger", () => {
    const b = tmp();
    try {
      const dir = join(b, "ds");
      exportDataset([candidate()], { outDir: dir, hygiene: NOBODY });
      expect(validateContainer(dir, NOBODY)).toEqual([]);
      expect(() => containerHashLedger(dir, NOBODY)).not.toThrow();
    } finally {
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("containerHashLedger opens each container file once, non-blocking, and never re-reads it", () => {
    const b = tmp();
    const realOpen = fs.openSync;
    const realReadFile = fs.readFileSync;
    try {
      const dir = join(b, "ds");
      exportDataset([candidate()], { outDir: dir, hygiene: NOBODY });
      const opens = new Map<string, number[]>();
      let plainReads = 0;
      const under = (p: unknown) => typeof p === "string" && p.startsWith(dir);
      Object.assign(fs, {
        openSync: ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
          if (under(p)) opens.set(String(p), [...(opens.get(String(p)) ?? []), Number(flags)]);
          return (realOpen as (a: unknown, b?: unknown, c?: unknown) => number)(p, flags, mode);
        }) as typeof fs.openSync,
        readFileSync: ((p: fs.PathOrFileDescriptor, o?: unknown) => {
          if (under(p)) plainReads++;
          return (realReadFile as (a: unknown, b?: unknown) => unknown)(p, o);
        }) as typeof fs.readFileSync,
      });
      syncBuiltinESMExports();
      containerHashLedger(dir, NOBODY);
      Object.assign(fs, { openSync: realOpen, readFileSync: realReadFile });
      syncBuiltinESMExports();
      expect(plainReads, "no plain readFileSync of a container file").toBe(0);
      const files = [...opens.keys()].map((p) => p.slice(dir.length + 1)).sort();
      expect(files).toEqual(expect.arrayContaining(["manifest.json", "records.jsonl"]));
      expect(files.some((f) => f.startsWith("episodes/"))).toBe(true);
      for (const [p, flags] of opens) {
        expect(flags.length, `${p} opened once`).toBe(1);
        expect(flags[0]! & fs.constants.O_NONBLOCK, `${p} opened non-blocking`).toBe(
          fs.constants.O_NONBLOCK,
        );
      }
    } finally {
      Object.assign(fs, { openSync: realOpen, readFileSync: realReadFile });
      syncBuiltinESMExports();
      rmSync(b, { recursive: true, force: true });
    }
  });
});

describe("#585: a stray entry's problem text carries no bit of its name", () => {
  const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
  // Short names, the case the issue names: a digest of any of them could be brute-forced. They
  // sort before, between and after the root layout names (`episodes`, `manifest.json`,
  // `records.jsonl`, `schema.json`) and `blobs`, so a number that said where a name sorts among
  // the directory's entries would differ between them.
  const LONE = ["al", "Zed", "blobz", "kim", "pat", "sam", "tom", "zz-qzbo"];
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ["al", "kim"],
    ["pat", "tom"],
    ["Zed", "zz-qzbo"],
    ["aa", "zz"],
  ];
  /** A fresh valid container with `plant` applied, validated; returns the problems. */
  const problemsWith = (plant: (dir: string) => void): string[] => {
    const b = tmp();
    try {
      const dir = join(b, "ds");
      exportDataset([candidate()], { outDir: dir, hygiene: NOBODY });
      plant(dir);
      return validateContainer(dir, NOBODY);
    } finally {
      rmSync(b, { recursive: true, force: true });
    }
  };
  const noNameIn = (ps: readonly string[], names: readonly string[]) => {
    for (const p of ps) {
      expect(p, "no h-<hex> name reference").not.toMatch(/h-[0-9a-f]{6,}/);
      for (const s of names) {
        expect(p.includes(s), "the name itself").toBe(false);
        expect(p.includes(sha(s).slice(0, 8)), "any 8-hex prefix of its sha256").toBe(false);
      }
    }
  };

  it("a lone root stray is always STRAY_ENTRY #1, whatever its name: identical problem text", () => {
    const texts = LONE.map((s) => problemsWith((dir) => writeFileSync(join(dir, s), "x")));
    expect(texts[0]).toEqual(["STRAY_ENTRY #1"]);
    for (const [i, ps] of texts.entries()) {
      expect(ps, `stray ${JSON.stringify(LONE[i])}`).toEqual(texts[0]);
      noNameIn(ps, [LONE[i]!]);
    }
  });

  it("two root directories whose strays differ only in name give identical problem text, blobs/ too", () => {
    for (const withBlobs of [false, true]) {
      const texts = PAIRS.map((pair) =>
        problemsWith((dir) => {
          if (withBlobs) mkdirSync(join(dir, "blobs"));
          for (const s of pair) writeFileSync(join(dir, s), "x");
        }),
      );
      expect(texts[0]).toEqual([
        ...(withBlobs ? ["BLOBS_PRESENT blobs/"] : []),
        "STRAY_ENTRY #1",
        "STRAY_ENTRY #2",
      ]);
      for (const [i, ps] of texts.entries()) {
        expect(ps, `strays ${JSON.stringify(PAIRS[i])}, blobs ${withBlobs}`).toEqual(texts[0]);
        noNameIn(ps, PAIRS[i]!);
      }
    }
  });

  it("a lone foreign episodes/ entry is always episodes/#1, after any content address: identical text", () => {
    // One unreferenced content address that sorts between the foreign names below.
    const address = `${"a".repeat(64)}.json`;
    const names = ["0a.json", "qzjo.json", "zed.json", "A.json"];
    for (const withAddress of [false, true]) {
      const texts = names.map((n) =>
        problemsWith((dir) => {
          if (withAddress) writeFileSync(join(dir, "episodes", address), "{}\n");
          writeFileSync(join(dir, "episodes", n), "{}\n");
        }),
      );
      expect(texts[0]).toEqual([
        ...(withAddress ? [`UNREFERENCED episodes/${address}`] : []),
        "UNREFERENCED episodes/#1",
      ]);
      for (const [i, ps] of texts.entries()) {
        expect(ps, `episode stray ${JSON.stringify(names[i])}`).toEqual(texts[0]);
        noNameIn(ps, [names[i]!.replace(/\.json$/, ""), names[i]!]);
      }
    }
  });

  it("the text does not depend on the filesystem's listing order either", () => {
    const realReaddir = fs.readdirSync;
    const plant = (dir: string) => {
      mkdirSync(join(dir, "blobs"));
      for (const s of ["al", "tom"]) writeFileSync(join(dir, s), "x");
      writeFileSync(join(dir, "episodes", `${"a".repeat(64)}.json`), "{}\n");
      for (const s of ["0a.json", "zed.json"]) writeFileSync(join(dir, "episodes", s), "{}\n");
    };
    const listed = (order: (names: string[]) => string[]) => {
      Object.assign(fs, {
        readdirSync: ((p: fs.PathLike, o?: unknown) =>
          order(
            (realReaddir as (a: unknown, b?: unknown) => string[])(p, o).slice(),
          )) as typeof fs.readdirSync,
      });
      syncBuiltinESMExports();
      try {
        return problemsWith(plant);
      } finally {
        Object.assign(fs, { readdirSync: realReaddir });
        syncBuiltinESMExports();
      }
    };
    const sorted = listed((n) => n.sort());
    expect(listed((n) => n.sort().reverse())).toEqual(sorted);
    expect(sorted).toEqual([
      "BLOBS_PRESENT blobs/",
      "STRAY_ENTRY #1",
      "STRAY_ENTRY #2",
      `UNREFERENCED episodes/${"a".repeat(64)}.json`,
      "UNREFERENCED episodes/#1",
      "UNREFERENCED episodes/#2",
    ]);
  });
});

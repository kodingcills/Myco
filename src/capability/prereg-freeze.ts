/**
 * The pre-registration freeze check (lead ruling 2026-11-29 01:28Z on #716, on the owner's
 * behalf; capability spec §3 item 3).
 *
 * Once a track has ANY run data, any change to its pre-registration must be a new `-v2`
 * file; the old file is kept and never edited. An in-place re-hash is allowed only while no
 * run data exists.
 *
 * Run data is every committed `.json` or `.jsonl` file outside the pre-registration
 * directories and `test/` (spec §3 item 3: runs stay committed). A run-data file references a
 * pre-registration through the member each track's packs use for the hash: `preregSha256`
 * (I, P, S), `packPreregHash` (J), `preregistrationHash` (K) or `preregHash` (M, R, V).
 *
 * The rule, checked without git history: every hash referenced by run data must still be the
 * hash of a pre-registration file in the tree. If a file was edited in place after run data
 * referenced it, its hash changed and the reference is orphaned, so the check refuses with
 * `PREREG_EDITED_AFTER_RUN_DATA`. A `-v2` file leaves the old file, and its hash, in place,
 * so it passes. A pre-registration referenced by run data is `locked`: any later edit to it
 * is refused. A referencing member whose value is not 64 lowercase hex is refused as
 * `PREREG_REFERENCE_INVALID` (fail closed: it cannot be shown to name a current file).
 *
 * Each track hashes its own pre-registration with its own canonical-JSON rule, so the caller
 * supplies the current hash of each file. This module is not pinned by any pre-registration.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PREREG_FREEZE_CHECK = "myco.capability.prereg-freeze/1" as const;

export const PREREG_EDITED_AFTER_RUN_DATA = "PREREG_EDITED_AFTER_RUN_DATA" as const;
export const PREREG_REFERENCE_INVALID = "PREREG_REFERENCE_INVALID" as const;

/** The pre-registration directories: `docs/product/capability-prereg/<track>-v<k>/`. */
export const PREREG_ROOT = "docs/product/capability-prereg/";

/** The members through which run data names the pre-registration it ran under. */
export const PREREG_REFERENCE_KEYS = [
  "preregSha256",
  "packPreregHash",
  "preregistrationHash",
  "preregHash",
] as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `"<key>": <value>` for any reference key; the value is a JSON string or a bare token. */
const REFERENCE = new RegExp(
  `"(${PREREG_REFERENCE_KEYS.join("|")})"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|[^\\s,}\\]]+)`,
  "g",
);

export interface PreregFile {
  readonly path: string;
  /** The track's own pre-registration hash of the file as it is now, or null if unreadable. */
  readonly hash: string | null;
}

export interface RunDataFile {
  readonly path: string;
  readonly text: string;
}

export interface PreregReference {
  readonly runData: string;
  readonly key: string;
  readonly hash: string;
  /** The pre-registration file that hashes to `hash` now, or null when none does. */
  readonly prereg: string | null;
}

export interface PreregFreezeViolation {
  readonly code: typeof PREREG_EDITED_AFTER_RUN_DATA | typeof PREREG_REFERENCE_INVALID;
  readonly runData: string;
  readonly key: string;
  readonly value: string;
}

export interface PreregFreezeResult {
  readonly check: typeof PREREG_FREEZE_CHECK;
  readonly ok: boolean;
  readonly references: readonly PreregReference[];
  /** Pre-registration files referenced by run data: never edited again (a change is `-v2`). */
  readonly locked: readonly string[];
  readonly violations: readonly PreregFreezeViolation[];
}

/** Every pre-registration reference in one run-data file's text (JSON or JSONL). */
export function findReferences(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const m of text.matchAll(REFERENCE)) {
    const raw = m[2] ?? "";
    let value = raw;
    if (raw.startsWith('"')) {
      try {
        value = JSON.parse(raw) as string;
      } catch {
        value = raw;
      }
    }
    out.push({ key: m[1] ?? "", value });
  }
  return out;
}

/** Refuse any run-data reference to a pre-registration hash that no current file has. */
export function checkPreregFreeze(input: {
  readonly preregs: readonly PreregFile[];
  readonly runData: readonly RunDataFile[];
}): PreregFreezeResult {
  const byHash = new Map<string, string>();
  for (const p of input.preregs) {
    if (typeof p.hash === "string" && SHA256_HEX.test(p.hash)) byHash.set(p.hash, p.path);
  }
  const references: PreregReference[] = [];
  const violations: PreregFreezeViolation[] = [];
  const locked = new Set<string>();
  for (const file of input.runData) {
    for (const { key, value } of findReferences(file.text)) {
      if (!SHA256_HEX.test(value)) {
        violations.push({ code: PREREG_REFERENCE_INVALID, runData: file.path, key, value });
        continue;
      }
      const prereg = byHash.get(value) ?? null;
      references.push({ runData: file.path, key, hash: value, prereg });
      if (prereg === null) {
        violations.push({ code: PREREG_EDITED_AFTER_RUN_DATA, runData: file.path, key, value });
      } else {
        locked.add(prereg);
      }
    }
  }
  return {
    check: PREREG_FREEZE_CHECK,
    ok: violations.length === 0,
    references,
    locked: [...locked].sort(),
    violations,
  };
}

/** The committed run-data files of a repository: tracked `.json`/`.jsonl` outside the
 * pre-registration directories and `test/`. */
export function listRunData(repoRoot: string): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--", "*.json", "*.jsonl"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return out
    .split("\0")
    .filter((p) => p.length > 0)
    .filter((p) => !p.startsWith(PREREG_ROOT) && !p.startsWith("test/"))
    .sort();
}

/** The committed pre-registration files: `docs/product/capability-prereg/<dir>/prereg.json`. */
export function listPreregs(repoRoot: string): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--", `${PREREG_ROOT}*/prereg.json`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return out
    .split("\0")
    .filter((p) => p.length > 0)
    .sort();
}

/**
 * Run the check over a repository. `hashOf` maps a pre-registration path to the track's own
 * hash function; a path it does not know, or a file that does not parse, has hash null, so
 * any run data that referenced it is refused.
 */
export function scanPreregFreeze(
  repoRoot: string,
  hashOf: (path: string) => ((parsed: unknown) => string) | undefined,
): PreregFreezeResult {
  const preregs = listPreregs(repoRoot).map((path): PreregFile => {
    const fn = hashOf(path);
    if (fn === undefined) return { path, hash: null };
    try {
      return { path, hash: fn(JSON.parse(readFileSync(join(repoRoot, path), "utf8"))) };
    } catch {
      return { path, hash: null };
    }
  });
  const runData = listRunData(repoRoot).map(
    (path): RunDataFile => ({ path, text: readFileSync(join(repoRoot, path), "utf8") }),
  );
  return checkPreregFreeze({ preregs, runData });
}

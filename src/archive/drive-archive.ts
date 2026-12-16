/**
 * Archive finished Myco artifacts to Google Drive (#1076).
 *
 * Purpose: free the owner's Mac disk for OSWorld and VM work by moving finished artifacts into the
 * Google Drive for Desktop folder, with a checksummed manifest. The rules, in the order they bind:
 *
 * 1. **Refuse before reading.** {@link refusalFor} decides from the path alone. A refused directory
 *    is never listed and a refused file is never opened, hashed, copied or moved. It reads no secret
 *    to decide: the only inputs are path strings, the operator's "in use" list and the VM names
 *    `utmctl list` reports.
 * 2. **Dry run is the default.** Without `apply` nothing is hashed, copied, created or deleted.
 * 3. **Verify before delete.** For each file: hash the source, copy it, wait until Drive reports the
 *    copy uploaded, re-hash the Drive copy and compare, then evict the Drive copy (online-only).
 *    The manifest lines and the local index are written next, and only then is the local copy
 *    deleted. An unconfirmed upload, a mismatched hash, a source that changed meanwhile or a failed
 *    eviction keeps the local file.
 * 4. **Ledgers and indexes stay local.** Files named like a run ledger or index never move, so
 *    resume and evidence lookups keep working; {@link keepLocalReason}.
 * 5. **VM lock.** A source under a VM directory needs the repo's VM lock (`scripts/vm-lock.sh`'s
 *    contract, through `src/integration/vm-lock.ts`); a held lock refuses the whole run.
 * 6. **Disk guard.** No copy starts with less free disk than the file plus headroom.
 *
 * Everything that needs macOS (upload status, File Provider eviction, `utmctl`) sits behind
 * {@link ArchiveProbes}; tests replace it with fakes. The real implementation is in
 * `macos-probe.ts` and is not exercised in CI.
 *
 * Output never names the Drive account: every path that leaves this module goes through
 * {@link redactPath}.
 */

import { createHash } from "node:crypto";
import {
  constants,
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  statfsSync,
} from "node:fs";
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rmdir,
  unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { acquireVmLock, VmLockedError } from "../integration/vm-lock.ts";

/** Default headroom kept free on top of one file's size before a copy starts. */
export const DEFAULT_HEADROOM_BYTES = 2 * 1024 ** 3;
/** Default wait for Drive to report one file uploaded. */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_POLL_MS = 5000;
/** Folder created inside `My Drive`. */
export const ARCHIVE_FOLDER = "Myco Archive";
/** The manifest's file name, both locally and in the archive folder. */
export const MANIFEST_FILE = "manifest.jsonl";
/** The per-source local index of archived artifacts. Matches {@link keepLocalReason}. */
export const LOCAL_INDEX_FILE = "archive-index.jsonl";

/** A refusal of the whole run, before anything moves. `code` is stable for scripts. */
export class ArchiveRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "ArchiveRefused";
    this.code = code;
  }
}

/** The macOS-only seams. Tests pass fakes; `macos-probe.ts` holds the real one. */
export interface ArchiveProbes {
  /** VM names `utmctl list` reports. Throws when it cannot tell, which refuses the run. */
  registeredVms(): Promise<string[]>;
  /** What the Drive client says about its sync mode, if it can tell up front. */
  syncMode(archiveRoot: string): Promise<"stream" | "mirror" | "unknown">;
  /** True once Drive reports this file uploaded. */
  isUploaded(file: string): Promise<boolean>;
  /** Ask the File Provider to make the file online-only. */
  evict(file: string): Promise<void>;
  /** True when the file no longer holds local data. */
  isEvicted(file: string): Promise<boolean>;
  /** Free bytes on the volume holding `path` (the nearest existing ancestor). */
  freeBytes(path: string): number;
}

export interface ArchiveOptions {
  /** The owner's home directory; every protected path is relative to it. */
  home: string;
  /** Files or directories to archive. */
  sources: string[];
  /** Archive root. When absent it is auto-detected under `~/Library/CloudStorage`. */
  dest?: string;
  /** Move files. Without it the run is a dry run. */
  apply?: boolean;
  /** Paths (one per line) that are in use; defaults to `~/.myco/archive/in-use.txt`. */
  inUseFile?: string;
  /** Local manifest; defaults to `~/.myco/archive/manifest.jsonl`. */
  manifestPath?: string;
  headroomBytes?: number;
  uploadTimeoutMs?: number;
  pollMs?: number;
  /** Extra VM directories on top of {@link vmDirectories}' defaults. */
  vmDirs?: string[];
  /** VM lock file; defaults to the repo's (MYCO_VM_LOCK_PATH, then /tmp). */
  vmLockPath?: string;
  probes: ArchiveProbes;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Seam so tests can prove a refused path is never hashed. */
  hashFile?: (path: string) => Promise<string>;
  /** Seam so tests can prove a refused directory is never listed. */
  listDir?: (path: string) => Promise<string[]>;
  /** Seam so tests can simulate undetermined or specific volume case-sensitivity. */
  volumeCaseInsensitive?: (path: string) => boolean | undefined;
}

export interface ManifestEntry {
  /** Path inside the archive folder. */
  path: string;
  size: number;
  sha256: string;
  /** Redacted local source path. */
  source: string;
  /** Redacted archive path. */
  destination: string;
  archived_at: string;
}

export interface PathNote {
  path: string;
  reason: string;
}

export interface ArchiveReport {
  mode: "dry-run" | "apply";
  destination: string;
  syncMode: "stream" | "mirror" | "unknown";
  /** True when mirror mode was explicitly confirmed. */
  mirrorMode: boolean;
  planned: { path: string; size: number }[];
  totalBytes: number;
  refused: PathNote[];
  keptLocal: PathNote[];
  archived: ManifestEntry[];
  pending: PathNote[];
  failed: PathNote[];
  vmLock: "not-needed" | "would-take" | "taken";
  /** Measured free-space change on the home volume (apply only). */
  freedBytes?: number;
  /** Largest planned file plus headroom; what one copy needs. */
  neededFreeBytes: number;
  freeBytes: number;
}

interface PlanItem {
  abs: string;
  /** Path inside the archive folder. */
  rel: string;
  size: number;
  identity: Stats;
  /** The source root this file was found under; its local index lives there. */
  indexDir: string;
}

function fileIdentity(info: Stats): string {
  return `${info.dev}:${info.ino}`;
}

function sameFile(before: Stats, after: Stats): boolean {
  return (
    after.isFile() &&
    fileIdentity(before) === fileIdentity(after) &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

const PROTECTED_HOME_DIRS: readonly (readonly string[])[] = [
  [".t3"],
  [".myco", "secrets"],
  [".ssh"],
  ["MycoVMs", "osworld-reference"],
];
const SENSITIVE_WORDS = /secret|credential|token/i;
const KEY_EXTENSIONS = /\.(pem|key|p12|pfx|ppk|keychain|keychain-db|gpg|asc)$/i;
const VM_BUNDLE_EXTENSIONS = /\.(utm|vmwarevm|pvm)$/i;
const VM_DISK_EXTENSIONS = /\.(vmdk|qcow2|img|vhd|vhdx|vdi)$/i;

export interface RefusalContext {
  home: string;
  /** Absolute, resolved "in use" paths. */
  inUse: readonly string[];
  /** Names `utmctl list` reported. */
  registeredVms: readonly string[];
  /** Whether path matching is case-insensitive. Defaults to true (fail closed). */
  caseInsensitive?: boolean;
}

function stripTrailingSep(p: string): string {
  if (p.length <= 1) return p;
  let end = p.length;
  while (end > 1 && p[end - 1] === sep) end -= 1;
  return p.slice(0, end);
}

function swapCase(name: string): string {
  let out = "";
  for (const ch of name) {
    const low = ch.toLowerCase();
    out += ch === low ? ch.toUpperCase() : low;
  }
  return out;
}

function probeEntryCaseInsensitive(entryPath: string): boolean | undefined {
  const parent = dirname(entryPath);
  const name = basename(entryPath);
  const swapped = swapCase(name);
  if (swapped === name) return undefined;
  let stOrig: ReturnType<typeof lstatSync>;
  try {
    stOrig = lstatSync(entryPath);
  } catch {
    return undefined;
  }
  const alt = join(parent, swapped);
  try {
    const stAlt = lstatSync(alt);
    if (stAlt.dev !== stOrig.dev || stAlt.ino !== stOrig.ino) return false;
    if (stOrig.isDirectory()) return true;
    try {
      return realpathSync.native(alt) === realpathSync.native(entryPath);
    } catch {
      return undefined;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return undefined;
  }
}

/**
 * Determine whether the volume holding `targetPath` (or its nearest existing ancestor) is
 * case-insensitive. Returns `undefined` when case-sensitivity cannot be determined.
 */
export function detectCaseInsensitive(targetPath: string): boolean | undefined {
  let cur = stripTrailingSep(targetPath);
  while (true) {
    try {
      lstatSync(cur);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      const parent = dirname(cur);
      if (parent === cur) return undefined;
      cur = parent;
    }
  }
  let realCur: string;
  try {
    realCur = realpathSync.native(cur);
  } catch {
    return undefined;
  }
  let baseDev: number | bigint;
  try {
    baseDev = lstatSync(realCur).dev;
  } catch {
    return undefined;
  }
  let probe = realCur;
  while (true) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(probe);
    } catch {
      break;
    }
    if (st.dev !== baseDev) break;
    const parent = dirname(probe);
    if (parent === probe) break;
    const res = probeEntryCaseInsensitive(probe);
    if (res !== undefined) return res;
    probe = parent;
  }
  try {
    for (const entry of readdirSync(realCur)) {
      const res = probeEntryCaseInsensitive(join(realCur, entry));
      if (res !== undefined) return res;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isCaseInsensitiveAt(
  targetPath: string,
  probe: (path: string) => boolean | undefined = detectCaseInsensitive,
): boolean {
  // Fail closed: if case-sensitivity cannot be determined, treat as case-insensitive.
  return probe(targetPath) ?? true;
}

function comparisonName(name: string, caseInsensitive: boolean): string {
  return (caseInsensitive ? name.toLowerCase() : name).normalize("NFC");
}

function within(path: string, root: string, caseInsensitive = true): boolean {
  const p = comparisonName(stripTrailingSep(path), caseInsensitive);
  const r = comparisonName(stripTrailingSep(root), caseInsensitive);
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

function sliceWithin(path: string, root: string): string {
  const rootDepth = root.split(sep).filter(Boolean).length;
  return path.split(sep).filter(Boolean).slice(rootDepth).join(sep);
}

/** Path components below home (or of the whole path when outside home). */
function components(path: string, home: string, caseInsensitive = true): string[] {
  const rest = within(path, home, caseInsensitive) ? sliceWithin(path, home) : path;
  return rest.split(sep).filter(Boolean);
}

/**
 * The hard refuse list (#1076), decided from the path string alone. Returns a reason code, or
 * undefined when the path may be archived. Applies to directories and files alike: a refused
 * directory is not descended into.
 *
 * Deliberately broader than the issue's letter where that is the safer reading: a sensitive word
 * or VM-bundle extension anywhere in the path refuses, and a disk image refuses anywhere, not only
 * inside a bundle.
 */
export function refusalFor(path: string, ctx: RefusalContext): string | undefined {
  const abs = resolve(path);
  const ci = ctx.caseInsensitive ?? true;
  for (const parts of PROTECTED_HOME_DIRS) {
    if (within(abs, join(ctx.home, ...parts), ci)) {
      return parts[0] === "MycoVMs" ? "osworld_reference" : "protected_dir";
    }
  }
  if (within(abs, join(ctx.home, "Library", "CloudStorage"), ci)) return "cloud_storage";
  for (const used of ctx.inUse) {
    if (within(abs, used, ci)) return "in_use";
  }
  const parts = components(abs, ctx.home, ci);
  for (const part of parts) {
    if (SENSITIVE_WORDS.test(part)) return "sensitive_name";
    if (part.toLowerCase().startsWith(".env")) return "env_file";
    if (part.toLowerCase() === "seed.iso") return "seed_iso";
    if (part.toLowerCase() === "payload") return "install_payload";
    if (VM_BUNDLE_EXTENSIONS.test(part)) return "vm_bundle";
    const partCmp = comparisonName(part, ci);
    for (const vm of ctx.registeredVms) {
      const vmCmp = comparisonName(vm, ci);
      if (partCmp === vmCmp || partCmp === `${vmCmp}.utm`) return "registered_vm";
    }
  }
  const name = basename(abs);
  if (/^id_/i.test(name) && !/\.pub$/i.test(name)) return "private_key";
  if (KEY_EXTENSIONS.test(name) || /private/i.test(name)) return "private_key";
  if (VM_DISK_EXTENSIONS.test(name)) return "vm_disk";
  return undefined;
}

/**
 * Files that never move: the durable run ledger, its index, and this tool's own local index, so
 * resume and `--evidence` lookups still work after the bulk artifacts leave.
 */
export function keepLocalReason(path: string): string | undefined {
  const name = basename(path).toLowerCase();
  if (name === LOCAL_INDEX_FILE || name === MANIFEST_FILE) return "archive_index";
  if (name.includes("ledger")) return "run_ledger";
  if (/^index\b/.test(name) || /\.index\.[a-z]+$/.test(name)) return "run_index";
  return undefined;
}

/** Replace the home prefix with `~` and the Drive account with a placeholder. */
export function redactPath(path: string, home: string, caseInsensitive = true): string {
  const cleanH = stripTrailingSep(home);
  const relative = within(path, cleanH, caseInsensitive) ? sliceWithin(path, cleanH) : undefined;
  const shown = relative === undefined ? path : relative === "" ? "~" : `~/${relative}`;
  return shown.replace(/GoogleDrive-[^/\\]+/gi, "GoogleDrive-<account>");
}

/** Directories whose contents need the VM lock. */
export function vmDirectories(home: string, extra: readonly string[] = []): string[] {
  return [
    join(home, "VMs"),
    join(home, "MycoVMs"),
    join(home, "Library", "Containers", "com.utmapp.UTM"),
    ...extra.map((d) => resolveRealPath(d)),
  ];
}

/**
 * The archive root: `--dest`, or the single `~/Library/CloudStorage/GoogleDrive-*` with a
 * `My Drive` folder. Zero or several matches refuse: guessing an account is never safe.
 */
export function findArchiveRoot(home: string, dest?: string, caseInsensitive = true): string {
  if (dest !== undefined) {
    if (dest.trim() === "") throw new ArchiveRefused("DEST_INVALID", "destination cannot be empty");
    const raw = isAbsolute(dest) ? dest : `${realpathSync.native(".")}/${dest}`;
    return validatedArchiveRoot(raw);
  }
  const cloud = join(home, "Library", "CloudStorage");
  let entries: string[] = [];
  try {
    entries = readdirSync(cloud);
  } catch {
    entries = [];
  }
  const drives = entries
    .filter((name) =>
      caseInsensitive
        ? name.toLowerCase().startsWith("googledrive-")
        : name.startsWith("GoogleDrive-"),
    )
    .map((name) => join(cloud, name, "My Drive"))
    .filter((myDrive) => existsSync(myDrive));
  if (drives.length !== 1) {
    throw new ArchiveRefused(
      "DEST_AMBIGUOUS",
      `found ${drives.length} Google Drive folders under ~/Library/CloudStorage; pass --dest`,
    );
  }
  return validatedArchiveRoot(join(drives[0]!, ARCHIVE_FOLDER));
}

function validatedArchiveRoot(raw: string): string {
  const root = resolve(raw);
  try {
    assertNoDestinationLinks(raw);
    if (root !== raw) assertNoDestinationLinks(root);
  } catch (error) {
    if (error instanceof ArchiveRefused) throw error;
    throw new ArchiveRefused("DEST_INVALID", "cannot inspect the destination path");
  }
  return root;
}

function assertNoDestinationLinks(path: string): void {
  let prefix = "";
  for (const segment of path.split(sep).filter(Boolean)) {
    prefix += sep + segment;
    try {
      if (lstatSync(prefix).isSymbolicLink()) {
        throw new ArchiveRefused("DEST_SYMLINK", "destination path contains a symbolic link");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** Reads the operator's "in use" list: one path per line, `#` comments, `~` expanded. */
export function readInUse(file: string, home: string, required = false): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!required && code === "ENOENT") return [];
    throw new ArchiveRefused(
      "IN_USE_FILE_UNAVAILABLE",
      `cannot read in-use file: ${(error as Error).message}`,
    );
  }
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const expanded = line === "~" || line.startsWith("~/") ? home + line.slice(1) : line;
    if (!isAbsolute(expanded)) {
      throw new ArchiveRefused("IN_USE_INVALID", `in-use entry must be an absolute path: ${line}`);
    }
    try {
      out.push(realpathSync.native(expanded));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ArchiveRefused("IN_USE_INVALID", "cannot resolve an in-use entry");
      }
      out.push(resolveRealPath(expanded));
    }
  }
  return out;
}

/**
 * Resolve symlinks BEFORE collapsing `..` lexically so `symlink/..` cannot escape.
 * Falls back to resolving the longest existing prefix (including broken symlinks via `readlink`).
 */
export function resolveRealPath(rawPath: string, depth = 0): string {
  const cleaned = stripTrailingSep(rawPath);
  if (cleaned === "") {
    try {
      return realpathSync.native(".");
    } catch {
      return resolve(".");
    }
  }
  try {
    return realpathSync.native(cleaned);
  } catch {
    // Fall through to segment peeling without lexical `..` collapse across symlinks.
  }
  const absFlag = isAbsolute(cleaned);
  const parts = cleaned.split(sep).filter((s) => s !== "");
  if (depth < 40) {
    for (let i = parts.length; i >= 1; i -= 1) {
      const prefix = (absFlag ? sep : "") + parts.slice(0, i).join(sep);
      try {
        const realBase = realpathSync.native(prefix);
        const tail = parts.slice(i);
        return tail.length === 0 ? realBase : resolve(realBase, ...tail);
      } catch {
        try {
          const st = lstatSync(prefix);
          if (st.isSymbolicLink()) {
            const target = readlinkSync(prefix);
            const parentPrefix =
              i > 1 ? (absFlag ? sep : "") + parts.slice(0, i - 1).join(sep) : absFlag ? sep : ".";
            const realParent = resolveRealPath(parentPrefix, depth + 1);
            const combined = isAbsolute(target) ? target : `${realParent}/${target}`;
            const tail = parts.slice(i);
            const full = tail.length === 0 ? combined : [combined, ...tail].join(sep);
            return resolveRealPath(full, depth + 1);
          }
        } catch {
          // Keep peeling.
        }
      }
    }
  }
  let base: string;
  if (absFlag) {
    base = sep;
  } else {
    try {
      base = realpathSync.native(".");
    } catch {
      base = resolve(".");
    }
  }
  return parts.length === 0 ? base : resolve(base, ...parts);
}

/** Streaming SHA-256 of one file. */
export function sha256File(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", fail)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => done(hash.digest("hex")));
  });
}

/** `statfs` on the nearest existing ancestor of `path`. */
export function statfsFreeBytes(path: string): number {
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  const fs = statfsSync(at);
  return Number(fs.bavail) * Number(fs.bsize);
}

function archiveRel(abs: string, home: string, caseInsensitive: boolean): string {
  return within(abs, home, caseInsensitive) ? sliceWithin(abs, home) : join("_abs", abs);
}

/**
 * Plan (and with `apply`, perform) one archive run. Run-level refusals throw
 * {@link ArchiveRefused}; per-file outcomes land in the report.
 */
export async function runArchive(options: ArchiveOptions): Promise<ArchiveReport> {
  const home = resolveRealPath(options.home);
  const probes = options.probes;
  const probeCase = options.volumeCaseInsensitive ?? detectCaseInsensitive;
  const homeCi = isCaseInsensitiveAt(home, probeCase);
  const hashFile = options.hashFile ?? sha256File;
  const listDir = options.listDir ?? ((dir: string) => readdir(dir));
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => new Date());
  const headroom = options.headroomBytes ?? DEFAULT_HEADROOM_BYTES;
  const uploadTimeout = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const show = (p: string) => redactPath(p, home, homeCi);

  if (options.sources.length === 0) throw new ArchiveRefused("NO_SOURCES", "name a source path");
  const archiveRoot = findArchiveRoot(home, options.dest, homeCi);
  const archiveReal = resolveRealPath(archiveRoot);
  const archiveCi = homeCi || isCaseInsensitiveAt(archiveReal, probeCase);

  let registeredVms: string[];
  try {
    registeredVms = await probes.registeredVms();
  } catch (error) {
    throw new ArchiveRefused(
      "VM_LIST_UNAVAILABLE",
      `cannot list registered VMs: ${(error as Error).message}`,
    );
  }
  const inUseFile = options.inUseFile ?? join(home, ".myco", "archive", "in-use.txt");
  const ctx: RefusalContext = {
    home,
    inUse: readInUse(inUseFile, home, options.inUseFile !== undefined),
    registeredVms,
    caseInsensitive: homeCi,
  };
  const inUseIdentities = new Set<string>();
  for (const used of ctx.inUse) {
    try {
      inUseIdentities.add(fileIdentity(lstatSync(used)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ArchiveRefused("IN_USE_INVALID", "cannot inspect an in-use entry");
      }
    }
  }

  const report: ArchiveReport = {
    mode: options.apply ? "apply" : "dry-run",
    destination: show(archiveRoot),
    syncMode: await probes.syncMode(archiveRoot).catch(() => "unknown" as const),
    mirrorMode: false,
    planned: [],
    totalBytes: 0,
    refused: [],
    keptLocal: [],
    archived: [],
    pending: [],
    failed: [],
    vmLock: "not-needed",
    neededFreeBytes: 0,
    freeBytes: probes.freeBytes(archiveRoot),
  };
  report.mirrorMode = report.syncMode === "mirror";

  const plan: PlanItem[] = [];
  const seen = new Set<string>();
  const vmDirs = vmDirectories(home, options.vmDirs);
  let needsLock = false;

  for (const source of options.sources) {
    const raw = stripTrailingSep(source);
    // lstat the given source BEFORE resolving symlinks or collapsing `..`.
    let givenInfo: Awaited<ReturnType<typeof lstat>> | undefined;
    let givenErr: NodeJS.ErrnoException | undefined;
    try {
      givenInfo = await lstat(raw);
    } catch (error) {
      givenErr = error as NodeJS.ErrnoException;
    }

    const abs = resolveRealPath(raw);
    const srcCi = homeCi || isCaseInsensitiveAt(abs, probeCase);
    const srcCtx: RefusalContext = { ...ctx, caseInsensitive: srcCi };

    if (givenInfo?.isSymbolicLink()) {
      // Symlink source is refused and never followed; check target refusal only for specific reason.
      const targetReason = refusalFor(abs, srcCtx);
      const displayPath = isAbsolute(raw) ? raw : resolve(raw);
      report.refused.push({ path: show(displayPath), reason: targetReason ?? "symlink" });
      continue;
    }

    const reason = refusalFor(abs, srcCtx);
    if (reason !== undefined) {
      report.refused.push({ path: show(abs), reason });
      continue;
    }
    if (within(abs, archiveReal, archiveCi || srcCi)) {
      throw new ArchiveRefused("SOURCE_IN_DEST", `${show(abs)} is inside the archive folder`);
    }
    if (givenErr !== undefined || givenInfo === undefined) {
      const missingOrErr =
        givenErr?.code === "ENOENT"
          ? "missing"
          : givenErr?.code === "ELOOP"
            ? "symlink"
            : "unreadable";
      const displayPath = isAbsolute(raw) ? raw : abs;
      report.refused.push({ path: show(displayPath), reason: missingOrErr });
      continue;
    }
    const indexDir = givenInfo.isDirectory() ? abs : dirname(abs);
    await walk(abs, indexDir, srcCi);
  }

  async function walk(abs: string, indexDir: string, dirCi: boolean): Promise<void> {
    const reason = within(abs, archiveReal, archiveCi || dirCi)
      ? "archive_folder"
      : refusalFor(abs, { ...ctx, caseInsensitive: dirCi });
    if (reason !== undefined) {
      report.refused.push({ path: show(abs), reason });
      return;
    }
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(abs);
    } catch {
      report.refused.push({ path: show(abs), reason: "unreadable" });
      return;
    }
    if (info.isSymbolicLink()) {
      report.refused.push({ path: show(abs), reason: "symlink" });
      return;
    }
    if (inUseIdentities.has(fileIdentity(info))) {
      report.refused.push({ path: show(abs), reason: "in_use" });
      return;
    }
    const entryCi = info.isDirectory() ? homeCi || isCaseInsensitiveAt(abs, probeCase) : dirCi;
    if (vmDirs.some((d) => within(abs, d, entryCi))) needsLock = true;
    if (info.isDirectory()) {
      let names: string[];
      try {
        names = (await listDir(abs)).sort();
      } catch {
        report.refused.push({ path: show(abs), reason: "unreadable" });
        return;
      }
      for (const name of names) await walk(join(abs, name), indexDir, entryCi);
      return;
    }
    if (!info.isFile()) {
      report.refused.push({ path: show(abs), reason: "not_regular_file" });
      return;
    }
    const keep = keepLocalReason(abs);
    if (keep !== undefined) {
      report.keptLocal.push({ path: show(abs), reason: keep });
      return;
    }
    // Overlapping sources (a directory and a file inside it) must not plan a file twice.
    const seenKey = comparisonName(abs, entryCi);
    if (seen.has(seenKey)) return;
    seen.add(seenKey);
    plan.push({
      abs,
      rel: archiveRel(abs, home, homeCi),
      size: info.size,
      identity: info,
      indexDir,
    });
  }

  report.planned = plan.map((p) => ({ path: show(p.abs), size: p.size }));
  report.totalBytes = plan.reduce((sum, p) => sum + p.size, 0);
  report.neededFreeBytes = plan.length ? Math.max(...plan.map((p) => p.size)) + headroom : 0;
  report.vmLock = needsLock ? "would-take" : "not-needed";
  if (!options.apply) return report;

  // ---- apply ----
  let lock: ReturnType<typeof acquireVmLock> | undefined;
  if (needsLock) {
    try {
      lock = acquireVmLock({ path: options.vmLockPath, driver: "archive-to-drive.ts" });
    } catch (error) {
      if (error instanceof VmLockedError) {
        throw new ArchiveRefused("REFUSED_VM_LOCKED", `holder ${error.holder}`);
      }
      throw new ArchiveRefused("VM_LOCK_UNAVAILABLE", (error as Error).message);
    }
    report.vmLock = "taken";
  }
  const localManifest = options.manifestPath ?? join(home, ".myco", "archive", MANIFEST_FILE);
  const remoteManifest = join(archiveRoot, MANIFEST_FILE);
  const freeBefore = probes.freeBytes(home);
  try {
    if (plan.length > 0) {
      try {
        assertNoDestinationLinks(archiveRoot);
        await mkdir(archiveRoot, { recursive: true });
        await mkdir(dirname(localManifest), { recursive: true });
      } catch {
        for (const item of plan) {
          report.failed.push({ path: show(item.abs), reason: "mkdir_failed" });
        }
        report.freedBytes = probes.freeBytes(home) - freeBefore;
        return report;
      }
    }
    for (let i = 0; i < plan.length; i += 1) {
      const item = plan[i]!;
      const free = probes.freeBytes(archiveRoot);
      if (free < item.size + headroom) {
        for (const rest of plan.slice(i)) {
          report.pending.push({ path: show(rest.abs), reason: "insufficient_disk" });
        }
        break;
      }
      await archiveOne(item);
    }
  } finally {
    lock?.release();
  }
  report.freedBytes = probes.freeBytes(home) - freeBefore;
  return report;

  async function archiveOne(item: PlanItem): Promise<void> {
    const shown = show(item.abs);
    const target = join(archiveRoot, item.rel);

    const fail = (reason: string) => {
      report.failed.push({ path: shown, reason });
    };

    let before: Stats;
    try {
      before = await lstat(item.abs);
    } catch {
      fail("stat_failed");
      return;
    }
    if (!sameFile(item.identity, before) || resolveRealPath(item.abs) !== item.abs) {
      fail("source_changed");
      return;
    }

    let sourceHash: string;
    try {
      sourceHash = await hashFile(item.abs);
    } catch {
      report.failed.push({ path: shown, reason: "hash_failed" });
      return;
    }

    const targetParent = dirname(target);
    try {
      assertNoDestinationLinks(targetParent);
      await mkdir(targetParent, { recursive: true });
      assertNoDestinationLinks(targetParent);
    } catch (error) {
      fail(error instanceof ArchiveRefused ? "destination_symlink" : "mkdir_failed");
      return;
    }
    try {
      await lstat(target);
      fail("destination_exists");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        fail("destination_unavailable");
        return;
      }
    }

    let stagingDir: string;
    try {
      assertNoDestinationLinks(targetParent);
      stagingDir = await mkdtemp(join(targetParent, ".myco-archive-"));
    } catch {
      fail("mkdir_failed");
      return;
    }
    const staged = join(stagingDir, "data");
    try {
      try {
        assertNoDestinationLinks(stagingDir);
        await copyFile(item.abs, staged, constants.COPYFILE_EXCL);
      } catch {
        fail("copy_failed");
        return;
      }
      const stageCheck = await verifyCopy(staged);
      if ("reason" in stageCheck) {
        fail(stageCheck.reason);
        return;
      }
      try {
        // Publish without replacement. rename() can overwrite a name created after lstat().
        assertNoDestinationLinks(staged);
        linkSync(staged, target);
      } catch (error) {
        fail(
          (error as NodeJS.ErrnoException).code === "EEXIST"
            ? "destination_exists"
            : "publish_failed",
        );
        return;
      }
    } finally {
      try {
        assertNoDestinationLinks(stagingDir);
        await unlink(staged).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        await rmdir(stagingDir);
      } catch {
        // A leftover staging name is never used as evidence of a verified archive.
      }
    }

    let uploaded = false;
    try {
      for (let waited = 0; ; waited += pollMs) {
        assertNoDestinationLinks(target);
        if ((await probes.isUploaded(target)) === true) {
          uploaded = true;
          break;
        }
        if (waited >= uploadTimeout) break;
        await sleep(pollMs);
      }
    } catch {
      // A probe that cannot answer is an unconfirmed upload: the local copy stays.
      uploaded = false;
    }
    if (!uploaded) {
      report.pending.push({ path: shown, reason: "upload_unconfirmed" });
      return;
    }

    const targetCheck = await verifyCopy(target);
    if ("reason" in targetCheck) {
      fail(targetCheck.reason);
      return;
    }

    // A confirmed mirror still needs a confirmed upload and a verified copy.
    if (!report.mirrorMode) {
      let evicted: boolean;
      try {
        assertNoDestinationLinks(target);
        await probes.evict(target);
        assertNoDestinationLinks(target);
        evicted = await probes.isEvicted(target);
      } catch {
        fail("evict_failed");
        return;
      }
      if (evicted !== true) {
        fail("eviction_unconfirmed");
        return;
      }
    }
    if (!(await sourceStillMatches())) return;
    if (!targetStillMatches(targetCheck.info)) return;

    const entry: ManifestEntry = {
      path: item.rel.split(sep).join("/"),
      size: before.size,
      sha256: sourceHash,
      source: shown,
      destination: show(target),
      archived_at: now().toISOString(),
    };
    const line = `${JSON.stringify(entry)}\n`;
    // Every record is durable before the only destructive step.
    try {
      assertNoDestinationLinks(remoteManifest);
      const appendFlags =
        constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;
      await appendFile(remoteManifest, line, { flag: appendFlags });
      await appendFile(localManifest, line, { flag: appendFlags });
      await appendFile(join(item.indexDir, LOCAL_INDEX_FILE), line, { flag: appendFlags });
    } catch {
      report.failed.push({ path: shown, reason: "manifest_write_failed" });
      return;
    }
    let currentHash: string;
    try {
      currentHash = await hashFile(item.abs);
    } catch {
      fail("source_changed");
      return;
    }
    if (currentHash !== sourceHash) {
      fail("source_changed");
      return;
    }
    if (!targetStillMatches(targetCheck.info)) return;
    if (!(await sourceStillMatches())) return;
    try {
      rmSync(item.abs);
    } catch {
      report.failed.push({ path: shown, reason: "delete_failed" });
      return;
    }
    report.archived.push(entry);

    function targetStillMatches(verified: Stats): boolean {
      try {
        assertNoDestinationLinks(target);
        const current = lstatSync(target);
        if (
          fileIdentity(current) === fileIdentity(verified) &&
          current.size === verified.size &&
          current.mtimeMs === verified.mtimeMs
        )
          return true;
      } catch {
        // A missing or uninspectable destination cannot authorize removal.
      }
      fail("verify_failed");
      return false;
    }

    async function sourceStillMatches(): Promise<boolean> {
      let current: Stats;
      try {
        current = await lstat(item.abs);
      } catch {
        fail("stat_failed");
        return false;
      }
      if (!sameFile(before, current) || resolveRealPath(item.abs) !== item.abs) {
        fail("source_changed");
        return false;
      }
      // Verify the source bytes directly too: on coarse-mtime filesystems an in-place
      // same-size rewrite within one timestamp tick leaves dev/ino/size/mtimeMs/ctimeMs unchanged.
      let digest: string;
      let after: Stats;
      try {
        digest = await sha256File(item.abs);
        after = await lstat(item.abs);
      } catch {
        fail("source_changed");
        return false;
      }
      if (
        digest !== sourceHash ||
        !sameFile(before, after) ||
        resolveRealPath(item.abs) !== item.abs
      ) {
        fail("source_changed");
        return false;
      }
      return true;
    }

    async function verifyCopy(path: string): Promise<{ info: Stats } | { reason: string }> {
      try {
        assertNoDestinationLinks(path);
        const initial = await lstat(path);
        if (!initial.isFile()) return { reason: "verify_failed" };
        const hash = await hashFile(path);
        assertNoDestinationLinks(path);
        if (!sameFile(initial, lstatSync(path))) return { reason: "verify_failed" };
        if (hash !== sourceHash || initial.size !== before.size)
          return { reason: "verify_mismatch" };
        return { info: initial };
      } catch {
        return { reason: "verify_failed" };
      }
    }
  }
}

/** Human-readable dry-run or apply report. Paths are already redacted. */
export function formatReport(report: ArchiveReport): string {
  const gb = (n: number) => `${(n / 1024 ** 3).toFixed(2)} GB`;
  const lines: string[] = [];
  lines.push(`mode: ${report.mode}`);
  lines.push(`destination: ${report.destination}`);
  lines.push(`drive sync mode: ${report.syncMode}`);
  lines.push(`vm lock: ${report.vmLock}`);
  const verb = report.mode === "apply" ? "planned" : "would archive";
  for (const p of report.planned) lines.push(`${verb}  ${gb(p.size).padStart(10)}  ${p.path}`);
  lines.push(`total: ${report.planned.length} files, ${gb(report.totalBytes)}`);
  for (const k of report.keptLocal) lines.push(`kept local (${k.reason})  ${k.path}`);
  for (const r of report.refused) lines.push(`refused (${r.reason})  ${r.path}`);
  lines.push(
    `free disk at destination: ${gb(report.freeBytes)}; one copy needs ${gb(report.neededFreeBytes)}`,
  );
  for (const a of report.archived) lines.push(`archived  ${a.sha256}  ${a.source}`);
  for (const p of report.pending) lines.push(`pending (${p.reason})  ${p.path}`);
  for (const f of report.failed) lines.push(`failed (${f.reason})  ${f.path}`);
  if (report.freedBytes !== undefined)
    lines.push(`measured free-space change: ${gb(report.freedBytes)}`);
  if (report.mirrorMode) {
    lines.push(
      "WARNING: Google Drive is in mirror mode: files stay on local disk, so archiving frees no disk.",
    );
  }
  return `${lines.join("\n")}\n`;
}

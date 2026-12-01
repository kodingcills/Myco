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
 *    copy uploaded, re-hash the Drive copy and compare. The manifest lines and the local index are
 *    written next, and only then is the local copy deleted. An unconfirmed upload, a mismatched
 *    hash or a source that changed meanwhile keeps the local file.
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
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
} from "node:fs";
import { appendFile, copyFile, lstat, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  /** True when mirror mode was reported or detected: archiving frees no disk there. */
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
  /** The source root this file was found under; its local index lives there. */
  indexDir: string;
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
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Path components below home (or of the whole path when outside home). */
function components(path: string, home: string): string[] {
  const rest = within(path, home) ? relative(home, path) : path;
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
  for (const parts of PROTECTED_HOME_DIRS) {
    if (within(abs, join(ctx.home, ...parts))) {
      return parts[0] === "MycoVMs" ? "osworld_reference" : "protected_dir";
    }
  }
  if (within(abs, join(ctx.home, "Library", "CloudStorage"))) return "cloud_storage";
  for (const used of ctx.inUse) {
    if (within(abs, used)) return "in_use";
  }
  const parts = components(abs, ctx.home);
  for (const part of parts) {
    if (SENSITIVE_WORDS.test(part)) return "sensitive_name";
    if (part.toLowerCase().startsWith(".env")) return "env_file";
    if (part.toLowerCase() === "seed.iso") return "seed_iso";
    if (part.toLowerCase() === "payload") return "install_payload";
    if (VM_BUNDLE_EXTENSIONS.test(part)) return "vm_bundle";
    for (const vm of ctx.registeredVms) {
      if (part === vm || part === `${vm}.utm`) return "registered_vm";
    }
  }
  const name = basename(abs);
  if (/^id_/i.test(name) && !name.endsWith(".pub")) return "private_key";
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
export function redactPath(path: string, home: string): string {
  const shown = within(path, home) ? `~${path.slice(home.length)}` : path;
  return shown.replace(/GoogleDrive-[^/\\]+/g, "GoogleDrive-<account>");
}

/** Directories whose contents need the VM lock. */
export function vmDirectories(home: string, extra: readonly string[] = []): string[] {
  return [
    join(home, "VMs"),
    join(home, "MycoVMs"),
    join(home, "Library", "Containers", "com.utmapp.UTM"),
    ...extra.map((d) => resolve(d)),
  ];
}

/**
 * The archive root: `--dest`, or the single `~/Library/CloudStorage/GoogleDrive-*` with a
 * `My Drive` folder. Zero or several matches refuse: guessing an account is never safe.
 */
export function findArchiveRoot(home: string, dest?: string): string {
  if (dest !== undefined) return resolve(dest);
  const cloud = join(home, "Library", "CloudStorage");
  let entries: string[] = [];
  try {
    entries = readdirSync(cloud);
  } catch {
    entries = [];
  }
  const drives = entries
    .filter((name) => name.startsWith("GoogleDrive-"))
    .map((name) => join(cloud, name, "My Drive"))
    .filter((myDrive) => existsSync(myDrive));
  if (drives.length !== 1) {
    throw new ArchiveRefused(
      "DEST_AMBIGUOUS",
      `found ${drives.length} Google Drive folders under ~/Library/CloudStorage; pass --dest`,
    );
  }
  return join(drives[0]!, ARCHIVE_FOLDER);
}

/** Reads the operator's "in use" list: one path per line, `#` comments, `~` expanded. */
export function readInUse(file: string, home: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => (line === "~" || line.startsWith("~/") ? join(home, line.slice(1)) : line))
    .filter((line) => isAbsolute(line))
    .map((line) => realOrResolved(line));
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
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

function archiveRel(abs: string, home: string): string {
  return within(abs, home) ? relative(home, abs) : join("_abs", abs);
}

/**
 * Plan (and with `apply`, perform) one archive run. Run-level refusals throw
 * {@link ArchiveRefused}; per-file outcomes land in the report.
 */
export async function runArchive(options: ArchiveOptions): Promise<ArchiveReport> {
  const home = realOrResolved(options.home);
  const probes = options.probes;
  const hashFile = options.hashFile ?? sha256File;
  const listDir = options.listDir ?? ((dir: string) => readdir(dir));
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => new Date());
  const headroom = options.headroomBytes ?? DEFAULT_HEADROOM_BYTES;
  const uploadTimeout = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const show = (p: string) => redactPath(p, home);

  if (options.sources.length === 0) throw new ArchiveRefused("NO_SOURCES", "name a source path");
  const archiveRoot = findArchiveRoot(home, options.dest);
  const archiveReal = realOrResolved(archiveRoot);

  let registeredVms: string[];
  try {
    registeredVms = await probes.registeredVms();
  } catch (error) {
    throw new ArchiveRefused(
      "VM_LIST_UNAVAILABLE",
      `cannot list registered VMs: ${(error as Error).message}`,
    );
  }
  const ctx: RefusalContext = {
    home,
    inUse: readInUse(options.inUseFile ?? join(home, ".myco", "archive", "in-use.txt"), home),
    registeredVms,
  };

  const report: ArchiveReport = {
    mode: options.apply ? "apply" : "dry-run",
    destination: show(archiveRoot),
    syncMode: await probes.syncMode(archiveRoot),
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
    const given = resolve(source);
    // Check the path as given before touching it, then its real path (a symlinked source must not
    // smuggle a protected tree in). realpath reads no file contents.
    const early = refusalFor(given, ctx);
    if (early !== undefined) {
      report.refused.push({ path: show(given), reason: early });
      continue;
    }
    const abs = realOrResolved(given);
    const reason = refusalFor(abs, ctx);
    if (reason !== undefined) {
      report.refused.push({ path: show(given), reason });
      continue;
    }
    if (within(abs, archiveReal)) {
      throw new ArchiveRefused("SOURCE_IN_DEST", `${show(abs)} is inside the archive folder`);
    }
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(abs);
    } catch {
      report.refused.push({ path: show(given), reason: "missing" });
      continue;
    }
    if (vmDirs.some((d) => within(abs, d))) needsLock = true;
    const indexDir = info.isDirectory() ? abs : dirname(abs);
    await walk(abs, indexDir);
  }

  async function walk(abs: string, indexDir: string): Promise<void> {
    const reason = within(abs, archiveReal) ? "archive_folder" : refusalFor(abs, ctx);
    if (reason !== undefined) {
      report.refused.push({ path: show(abs), reason });
      return;
    }
    const info = await lstat(abs);
    if (info.isSymbolicLink()) {
      report.refused.push({ path: show(abs), reason: "symlink" });
      return;
    }
    if (info.isDirectory()) {
      const names = (await listDir(abs)).sort();
      for (const name of names) await walk(join(abs, name), indexDir);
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
    if (seen.has(abs)) return;
    seen.add(abs);
    plan.push({ abs, rel: archiveRel(abs, home), size: info.size, indexDir });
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
    await mkdir(archiveRoot, { recursive: true });
    await mkdir(dirname(localManifest), { recursive: true });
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
    const before = await stat(item.abs);
    const sourceHash = await hashFile(item.abs);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(item.abs, target);

    let uploaded = false;
    try {
      for (let waited = 0; ; waited += pollMs) {
        if (await probes.isUploaded(target)) {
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
    const copyHash = await hashFile(target);
    const copyInfo = await stat(target);
    if (copyHash !== sourceHash || copyInfo.size !== before.size) {
      report.failed.push({ path: shown, reason: "verify_mismatch" });
      return;
    }
    const after = await stat(item.abs);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      report.failed.push({ path: shown, reason: "source_changed" });
      return;
    }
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
    await appendFile(remoteManifest, line);
    await appendFile(localManifest, line);
    await appendFile(join(item.indexDir, LOCAL_INDEX_FILE), line);
    await rm(item.abs);
    report.archived.push(entry);

    try {
      await probes.evict(target);
      if (!(await probes.isEvicted(target))) report.mirrorMode = true;
    } catch {
      report.failed.push({ path: shown, reason: "evict_failed" });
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

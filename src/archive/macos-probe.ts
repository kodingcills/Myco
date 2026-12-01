/**
 * The real {@link ArchiveProbes} for the owner's Mac (#1076).
 *
 * UNTESTED IN CI. CI and the cloud sandboxes run Linux with no Google Drive, no File Provider and no
 * UTM, so nothing here is exercised by the test suite; the tests drive `drive-archive.ts` through
 * fakes. Run the dry run on the Mac first and read its report before any `--apply`.
 *
 * - `registeredVms`: `utmctl list` (UTM's CLI). No utmctl at all means UTM is not installed, so no
 *   VM is registered; a utmctl that exists but fails throws, which refuses the run.
 * - `isUploaded`, `evict`, `isEvicted`: Foundation's ubiquitous-item API through JavaScript for
 *   Automation (`osascript -l JavaScript`), which File Provider domains such as Google Drive for
 *   Desktop answer: `NSURLUbiquitousItemIsUploadedKey`,
 *   `NSFileManager.evictUbiquitousItemAtURL:error:` and `NSURLUbiquitousItemDownloadingStatusKey`.
 * - `syncMode`: "unknown" up front. Mirror mode is detected after the first eviction, when the file
 *   still holds local data; the report then says archiving frees no disk.
 * - `freeBytes`: `statfs`, which works on any platform.
 *
 * None of these reads a secret, a credential store or the Drive client's account settings.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";
import { type ArchiveProbes, statfsFreeBytes } from "./drive-archive.ts";

const UTMCTL_APP = "/Applications/UTM.app/Contents/MacOS/utmctl";

const JXA_PREFIX = `ObjC.import("Foundation");
function value(path, key) {
  const url = $.NSURL.fileURLWithPath(path);
  const out = Ref();
  if (!url.getResourceValueForKeyError(out, key, null)) throw new Error("no resource value");
  return ObjC.unwrap(out[0]);
}
`;

const JXA = {
  uploaded: `${JXA_PREFIX}function run(argv) { return value(argv[0], $.NSURLUbiquitousItemIsUploadedKey) ? "yes" : "no"; }`,
  evict: `${JXA_PREFIX}function run(argv) {
  const ok = $.NSFileManager.defaultManager.evictUbiquitousItemAtURLError($.NSURL.fileURLWithPath(argv[0]), null);
  return ok ? "yes" : "no";
}`,
  evicted: `${JXA_PREFIX}function run(argv) {
  const status = value(argv[0], $.NSURLUbiquitousItemDownloadingStatusKey);
  return status === ObjC.unwrap($.NSURLUbiquitousItemDownloadingStatusNotDownloaded) ? "yes" : "no";
}`,
};

function requireMac(): void {
  if (process.platform !== "darwin") {
    throw new Error("Drive upload status and eviction need macOS");
  }
}

function jxa(script: string, path: string): string {
  requireMac();
  const result = spawnSync("osascript", ["-l", "JavaScript", "-e", script, path], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`osascript failed (exit ${String(result.status)})`);
  }
  return result.stdout.trim();
}

function utmctlPath(): string | undefined {
  if (existsSync(UTMCTL_APP)) return UTMCTL_APP;
  const which = spawnSync("which", ["utmctl"], { encoding: "utf8" });
  const found = which.stdout?.trim();
  return which.status === 0 && found ? found : undefined;
}

/** Parses `utmctl list`: a header, then `<uuid> <status> <name...>` per VM. */
export function parseUtmctlList(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[0-9A-Fa-f-]{36}\s/.test(line))
    .map((line) => line.split(/\s+/).slice(2).join(" "))
    .filter((name) => name !== "");
}

export function macosProbes(): ArchiveProbes {
  return {
    async registeredVms() {
      const utmctl = utmctlPath();
      if (utmctl === undefined) return [];
      const result = spawnSync(utmctl, ["list"], { encoding: "utf8", timeout: 60_000 });
      if (result.error || result.status !== 0) {
        throw new Error(`utmctl list failed (exit ${String(result.status)})`);
      }
      return parseUtmctlList(result.stdout);
    },
    async syncMode() {
      return "unknown";
    },
    async isUploaded(file) {
      return jxa(JXA.uploaded, file) === "yes";
    },
    async evict(file) {
      if (jxa(JXA.evict, file) !== "yes") throw new Error("eviction refused");
    },
    async isEvicted(file) {
      return jxa(JXA.evicted, file) === "yes";
    },
    freeBytes: statfsFreeBytes,
  };
}

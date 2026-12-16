/**
 * #1076: archive finished artifacts to Google Drive. Every test runs on a temp home with a fake
 * CloudStorage tree and fake probes: no real Drive, no network, no VM. The VM lock is the real
 * flock on a temp lock file.
 */
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main, parseArgs } from "../../src/archive/cli.ts";
import {
  type ArchiveOptions,
  type ArchiveProbes,
  ArchiveRefused,
  detectCaseInsensitive,
  formatReport,
  keepLocalReason,
  LOCAL_INDEX_FILE,
  MANIFEST_FILE,
  refusalFor,
  runArchive,
  sha256File,
} from "../../src/archive/drive-archive.ts";
import { parseUtmctlList } from "../../src/archive/macos-probe.ts";
import { acquireVmLock } from "../../src/integration/vm-lock.ts";
import { trackedMkdtempSync } from "../helpers/tmp.ts";

const pinnedStats = vi.hoisted(() => new Map<string, { mtimeMs: number; ctimeMs: number }>());

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((...args: Parameters<typeof real.lstatSync>) => {
    const st = (real.lstatSync as (...a: unknown[]) => ReturnType<typeof real.lstatSync>)(...args);
    const pin = pinnedStats.get(String(args[0]));
    if (!pin || !st || typeof st !== "object") return st;
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, pin);
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, lstatSync }, lstatSync };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (...args: Parameters<typeof real.lstat>) => {
    const st = await (
      real.lstat as (...a: unknown[]) => Promise<Awaited<ReturnType<typeof real.lstat>>>
    )(...args);
    const pin = pinnedStats.get(String(args[0]));
    if (!pin || !st || typeof st !== "object") return st;
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, pin);
  }) as typeof real.lstat;
  return { ...real, default: { ...real, lstat }, lstat };
});

// A fake Drive account name, built at run time so no account-like literal sits in the source.
const ACCOUNT = ["qzq", "owner", "x7"].join("");

interface Fixture {
  home: string;
  archive: string;
  lockPath: string;
  hashed: string[];
  listed: string[];
  evicted: string[];
  probes: ArchiveProbes & { free: number; uploaded: (file: string) => boolean | Promise<boolean> };
  write(rel: string, content?: string): string;
  options(extra?: Partial<ArchiveOptions>): ArchiveOptions;
}

function fixture(): Fixture {
  const home = realpathSync(trackedMkdtempSync(join(tmpdir(), "myco-archive-")));
  const myDrive = join(home, "Library", "CloudStorage", `GoogleDrive-${ACCOUNT}`, "My Drive");
  mkdirSync(myDrive, { recursive: true });
  const archive = join(myDrive, "Myco Archive");
  const lockPath = join(home, "vm.lock");
  const hashed: string[] = [];
  const listed: string[] = [];
  const evicted: string[] = [];
  const probes: Fixture["probes"] = {
    free: 500 * 1024 ** 3,
    uploaded: () => true,
    async registeredVms() {
      return [];
    },
    async syncMode() {
      return "stream";
    },
    async isUploaded(file) {
      return probes.uploaded(file);
    },
    async evict(file) {
      evicted.push(file);
    },
    async isEvicted(file) {
      return evicted.includes(file);
    },
    freeBytes() {
      return probes.free;
    },
  };
  const write = (rel: string, content = `content of ${rel}`) => {
    const abs = join(home, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return abs;
  };
  const options = (extra: Partial<ArchiveOptions> = {}): ArchiveOptions => ({
    home,
    sources: [],
    probes,
    headroomBytes: 0,
    uploadTimeoutMs: 0,
    pollMs: 1,
    vmLockPath: lockPath,
    sleep: async () => {},
    now: () => new Date("2026-12-01T12:00:00.000Z"),
    hashFile: async (p) => {
      hashed.push(p);
      return sha256File(p);
    },
    listDir: async (p) => {
      listed.push(p);
      const { readdir } = await import("node:fs/promises");
      return readdir(p);
    },
    ...extra,
  });
  return { home, archive, lockPath, hashed, listed, evicted, probes, write, options };
}

function lines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("dry run (the default)", () => {
  it("lists every file with its size, the total and every refusal, and touches nothing", async () => {
    const f = fixture();
    f.write("VMs/iso/dl/a.bin", "x".repeat(100));
    f.write("VMs/iso/dl/b.bin", "y".repeat(50));
    f.write("VMs/iso/payload/autounattend.xml");
    const report = await runArchive(f.options({ sources: [join(f.home, "VMs/iso")] }));
    expect(report.mode).toBe("dry-run");
    expect(report.planned).toEqual([
      { path: "~/VMs/iso/dl/a.bin", size: 100 },
      { path: "~/VMs/iso/dl/b.bin", size: 50 },
    ]);
    expect(report.totalBytes).toBe(150);
    expect(report.refused).toEqual([{ path: "~/VMs/iso/payload", reason: "install_payload" }]);
    expect(report.vmLock).toBe("would-take");
    expect(f.hashed).toEqual([]);
    expect(existsSync(f.archive)).toBe(false);
    expect(existsSync(join(f.home, "VMs/iso/dl/a.bin"))).toBe(true);
    const text = formatReport(report);
    expect(text).toContain("would archive");
    expect(text).toContain("total: 2 files");
    expect(text).toContain("refused (install_payload)  ~/VMs/iso/payload");
  });

  it("the CLI is a dry run unless --apply is given", async () => {
    const f = fixture();
    const file = f.write("runs/r1/frames/0001.png");
    let out = "";
    const io = { out: (t: string) => (out += t), err: () => {} };
    expect(await main([join(f.home, "runs/r1")], f.probes, io, f.home)).toBe(0);
    expect(out).toContain("mode: dry-run");
    expect(existsSync(file)).toBe(true);
    expect(parseArgs(["x"], f.probes, f.home).apply).toBeUndefined();
    expect(parseArgs(["--apply", "x"], f.probes, f.home).apply).toBe(true);
  });

  it("rejects unknown flags and a missing source with exit 1", async () => {
    const f = fixture();
    const io = { out: () => {}, err: () => {} };
    expect(await main(["--force", "x"], f.probes, io, f.home)).toBe(1);
    expect(await main(["--apply"], f.probes, io, f.home)).toBe(1);
  });
});

describe("hard refuse list: never listed, read, hashed or moved", () => {
  const cases: [string, string, string][] = [
    ["~/.t3/**", ".t3/userdata/state.json", "protected_dir"],
    ["~/.myco/secrets/**", ".myco/secrets/keys.txt", "protected_dir"],
    ["~/.ssh/**", ".ssh/known_hosts", "protected_dir"],
    ["name contains secret", "runs/r1/my-secret-notes.txt", "sensitive_name"],
    ["name contains credential", "runs/r1/Credentials/list.txt", "sensitive_name"],
    ["name contains token", "runs/r1/token-cache.bin", "sensitive_name"],
    [".env*", "runs/r1/.env.local", "env_file"],
    ["private key (id_*)", "runs/r1/id_ed25519", "private_key"],
    ["private key (*.pem)", "runs/r1/server.pem", "private_key"],
    ["seed.iso", "VMs/iso/seed.iso", "seed_iso"],
    ["install payload/", "VMs/iso/payload/setup.cmd", "install_payload"],
    ["VM bundle", "VMs/myco-win11.utm/config.plist", "vm_bundle"],
    ["VM disk image", "VMs/disks/data.qcow2", "vm_disk"],
    ["VM disk image (vmdk)", "VMs/old/disk.vmdk", "vm_disk"],
    ["osworld-reference", "MycoVMs/osworld-reference/assets/a.bin", "osworld_reference"],
  ];

  for (const [rule, rel, reason] of cases) {
    it(`refuses ${rule} before reading it`, async () => {
      const f = fixture();
      const refused = f.write(rel);
      const ok = f.write("VMs/iso/dl/ok.bin");
      // Name the protected path as a source AND reach it through a parent walk.
      const report = await runArchive(
        f.options({ apply: true, sources: [refused, dirname(refused), ok] }),
      );
      expect(report.refused.map((r) => r.reason)).toContain(reason);
      expect(f.hashed.filter((p) => p.startsWith(refused))).toEqual([]);
      expect(f.hashed.some((p) => p.includes(rel))).toBe(false);
      expect(existsSync(refused)).toBe(true);
      expect(existsSync(join(f.archive, rel))).toBe(false);
      expect(report.archived.map((a) => a.path)).toEqual(["VMs/iso/dl/ok.bin"]);
      expect(report.failed).toEqual([]);
    });
  }

  it("never lists a protected directory, even when home itself is the source", async () => {
    const f = fixture();
    f.write(".ssh/id_rsa");
    f.write(".t3/userdata/secrets/x");
    f.write(".myco/secrets/k");
    f.write("MycoVMs/osworld-reference/a");
    await runArchive(f.options({ sources: [f.home] }));
    for (const p of [".ssh", ".t3", ".myco/secrets", "MycoVMs/osworld-reference"]) {
      expect(f.listed).not.toContain(join(f.home, p));
    }
    expect(f.listed).not.toContain(join(f.home, "Library", "CloudStorage"));
  });

  it("refuses VM bundles that utmctl reports", async () => {
    const f = fixture();
    f.probes.registeredVms = async () => ["ArchLinux"];
    const vm = f.write("Library/Containers/vms/ArchLinux/disk.raw");
    const report = await runArchive(f.options({ apply: true, sources: [vm] }));
    expect(report.refused).toEqual([
      { path: "~/Library/Containers/vms/ArchLinux/disk.raw", reason: "registered_vm" },
    ]);
    expect(f.hashed).toEqual([]);
    expect(existsSync(vm)).toBe(true);
  });

  it("refuses the whole run when utmctl cannot list VMs", async () => {
    const f = fixture();
    f.probes.registeredVms = async () => {
      throw new Error("utmctl list failed");
    };
    const file = f.write("runs/r1/frames/1.png");
    await expect(runArchive(f.options({ apply: true, sources: [file] }))).rejects.toMatchObject({
      code: "VM_LIST_UNAVAILABLE",
    });
    expect(f.hashed).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it("refuses paths listed in the local in-use file", async () => {
    const f = fixture();
    const busy = f.write("runs/active/frames/1.png");
    const free = f.write("runs/done/frames/1.png");
    const inUse = f.write(".myco/archive/in-use.txt", "# active run\n~/runs/active\n");
    const report = await runArchive(
      f.options({ apply: true, inUseFile: inUse, sources: [join(f.home, "runs")] }),
    );
    expect(report.refused).toEqual([{ path: "~/runs/active", reason: "in_use" }]);
    expect(f.hashed.some((p) => p.startsWith(busy))).toBe(false);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(free)).toBe(false);
  });

  it("reads the default in-use file at ~/.myco/archive/in-use.txt", async () => {
    const f = fixture();
    const busy = f.write("runs/active/a.bin");
    f.write(".myco/archive/in-use.txt", `${join(f.home, "runs/active")}\n`);
    const report = await runArchive(f.options({ sources: [busy] }));
    expect(report.refused).toEqual([{ path: "~/runs/active/a.bin", reason: "in_use" }]);
  });

  it("refuses a symlink, and a source that is a symlink into a protected tree", async () => {
    const f = fixture();
    f.write(".ssh/config");
    symlinkSync(join(f.home, ".ssh"), join(f.home, "innocent"));
    f.write("runs/r1/a.bin");
    symlinkSync(join(f.home, ".ssh/config"), join(f.home, "runs/r1/link"));
    const report = await runArchive(
      f.options({ apply: true, sources: [join(f.home, "innocent"), join(f.home, "runs/r1")] }),
    );
    expect(report.refused).toEqual([
      { path: "~/innocent", reason: "protected_dir" },
      { path: "~/runs/r1/link", reason: "symlink" },
    ]);
    expect(f.hashed.some((p) => p.includes(".ssh"))).toBe(false);
    expect(f.listed).not.toContain(join(f.home, ".ssh"));
  });

  it("refusalFor decides from the path alone", () => {
    const ctx = { home: "/h", inUse: [], registeredVms: [] };
    expect(refusalFor("/h/VMs/iso/uup/a.esd", ctx)).toBeUndefined();
    expect(refusalFor("/h/VMs/iso/Win11_24H2_ARM64.iso", ctx)).toBeUndefined();
    expect(refusalFor("/h/keys/id_rsa.pub", ctx)).toBeUndefined();
    expect(refusalFor("/h/keys/id_rsa", ctx)).toBe("private_key");
    expect(refusalFor("/h/x/TOKEN.txt", ctx)).toBe("sensitive_name");
    expect(refusalFor("/h/.env", ctx)).toBe("env_file");
  });
});

describe("verified move", () => {
  it("verifies the staged copy before publishing, then verifies upload and eviction before deletion", async () => {
    const f = fixture();
    const content = "frame-bytes".repeat(10);
    const file = f.write("runs/r1/frames/0001.png", content);
    const order: string[] = [];
    f.probes.uploaded = (target) => {
      order.push(`uploaded? local=${existsSync(file)} copy=${existsSync(target)}`);
      return true;
    };
    const report = await runArchive(f.options({ apply: true, sources: [join(f.home, "runs/r1")] }));
    const target = join(f.archive, "runs/r1/frames/0001.png");
    expect(order).toEqual(["uploaded? local=true copy=true"]);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(content);
    expect(f.hashed).toEqual([file, expect.stringContaining("/.myco-archive-"), target, file]);
    expect(f.evicted).toEqual([target]);
    expect(report.pending).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(report.mirrorMode).toBe(false);
  });

  it("writes the manifest locally and in the archive folder with every field", async () => {
    const f = fixture();
    const file = f.write("runs/r1/recording.mp4", "video");
    const sha = await sha256File(file);
    const manifest = join(f.home, "local-manifest.jsonl");
    await runArchive(f.options({ apply: true, manifestPath: manifest, sources: [file] }));
    const expected = {
      path: "runs/r1/recording.mp4",
      size: 5,
      sha256: sha,
      source: "~/runs/r1/recording.mp4",
      destination:
        "~/Library/CloudStorage/GoogleDrive-<account>/My Drive/Myco Archive/runs/r1/recording.mp4",
      archived_at: "2026-12-01T12:00:00.000Z",
    };
    expect(lines(manifest)).toEqual([expected]);
    expect(lines(join(f.archive, MANIFEST_FILE))).toEqual([expected]);
  });

  it("defaults the local manifest to ~/.myco/archive/manifest.jsonl", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    await runArchive(f.options({ apply: true, sources: [file] }));
    expect(lines(join(f.home, ".myco/archive", MANIFEST_FILE))).toHaveLength(1);
  });

  it("keeps the local file and reports pending when the upload is never confirmed", async () => {
    const f = fixture();
    const file = f.write("runs/r1/frames/1.png");
    f.probes.uploaded = () => false;
    let polls = 0;
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        uploadTimeoutMs: 30,
        pollMs: 10,
        sleep: async () => {
          polls += 1;
        },
      }),
    );
    expect(polls).toBe(3);
    expect(existsSync(file)).toBe(true);
    expect(report.pending).toEqual([
      { path: "~/runs/r1/frames/1.png", reason: "upload_unconfirmed" },
    ]);
    expect(report.archived).toEqual([]);
    expect(existsSync(join(f.archive, MANIFEST_FILE))).toBe(false);
    expect(f.evicted).toEqual([]);
  });

  it("keeps the local file and reports pending when the upload probe cannot answer", async () => {
    const f = fixture();
    const file = f.write("runs/r1/frames/1.png");
    f.probes.uploaded = () => {
      throw new Error("Drive upload status and eviction need macOS");
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(existsSync(file)).toBe(true);
    expect(report.pending).toEqual([
      { path: "~/runs/r1/frames/1.png", reason: "upload_unconfirmed" },
    ]);
    expect(report.archived).toEqual([]);
  });

  it("keeps the local file when the Drive copy is corrupted", async () => {
    const f = fixture();
    const file = f.write("runs/r1/frames/1.png", "original");
    f.probes.uploaded = (target) => {
      writeFileSync(target, "0riginal");
      return true;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(report.failed).toEqual([{ path: "~/runs/r1/frames/1.png", reason: "verify_mismatch" }]);
    expect(report.archived).toEqual([]);
    expect(existsSync(join(f.archive, MANIFEST_FILE))).toBe(false);
  });

  it("keeps the local file when the Drive copy is truncated", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "abcdef");
    f.probes.uploaded = (target) => {
      writeFileSync(target, "abc");
      return true;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(existsSync(file)).toBe(true);
    expect(report.failed[0]?.reason).toBe("verify_mismatch");
  });

  it("keeps the local file when the source changes while the upload is awaited", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "abc");
    f.probes.uploaded = () => {
      writeFileSync(file, "abcd");
      return true;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(readFileSync(file, "utf8")).toBe("abcd");
    expect(report.failed[0]?.reason).toBe("source_changed");
    expect(report.archived).toEqual([]);
  });

  it("measures the free-space change", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    f.probes.evict = async (target) => {
      f.evicted.push(target);
      f.probes.free += 1000;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.freedBytes).toBe(1000);
    expect(formatReport(report)).toContain("measured free-space change");
  });

  it("never names the Drive account in output or manifests", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    let out = "";
    const io = { out: (t: string) => (out += t), err: (t: string) => (out += t) };
    const manifest = join(f.home, "m.jsonl");
    // main uses the default timeouts: the fake confirms the upload on the first poll.
    expect(await main(["--apply", "--manifest", manifest, file], f.probes, io, f.home)).toBe(0);
    expect(out).toContain("GoogleDrive-<account>");
    expect(out).not.toContain(ACCOUNT);
    expect(readFileSync(manifest, "utf8")).not.toContain(ACCOUNT);
    expect(readFileSync(join(f.archive, MANIFEST_FILE), "utf8")).not.toContain(ACCOUNT);
  });
});

describe("run ledger and index stay local", () => {
  it("moves only bulk artifacts and records each in the local index", async () => {
    const f = fixture();
    const run = join(f.home, "runs/r7");
    const ledger = f.write("runs/r7/ledger.jsonl", "{}\n");
    const trialLedger = f.write("runs/r7/trial.ledger.jsonl", "{}\n");
    const index = f.write("runs/r7/index.json", "{}");
    const frame = f.write("runs/r7/frames/0001.png", "png");
    const episode = f.write("runs/r7/export/episode.tar", "tar");
    const frameSha = await sha256File(frame);
    const report = await runArchive(f.options({ apply: true, sources: [run] }));
    for (const kept of [ledger, trialLedger, index]) expect(existsSync(kept)).toBe(true);
    expect(existsSync(frame)).toBe(false);
    expect(existsSync(episode)).toBe(false);
    expect(report.keptLocal.map((k) => k.reason).sort()).toEqual([
      "run_index",
      "run_ledger",
      "run_ledger",
    ]);
    const entries = lines(join(run, LOCAL_INDEX_FILE));
    expect(entries.map((e) => e.path)).toEqual([
      "runs/r7/export/episode.tar",
      "runs/r7/frames/0001.png",
    ]);
    expect(entries[1]?.sha256).toBe(frameSha);
    expect(String(entries[1]?.destination)).toContain("Myco Archive/runs/r7/frames/0001.png");

    // A second run leaves the index itself local.
    const again = await runArchive(f.options({ apply: true, sources: [run] }));
    expect(again.keptLocal.map((k) => k.reason)).toContain("archive_index");
    expect(existsSync(join(run, LOCAL_INDEX_FILE))).toBe(true);
    expect(existsSync(join(f.archive, "runs/r7", LOCAL_INDEX_FILE))).toBe(false);
  });

  it("keepLocalReason names ledgers and indexes only", () => {
    expect(keepLocalReason("/r/ledger.jsonl")).toBe("run_ledger");
    expect(keepLocalReason("/r/index.jsonl")).toBe("run_index");
    expect(keepLocalReason("/r/trials.index.json")).toBe("run_index");
    expect(keepLocalReason("/r/frames/0001.png")).toBeUndefined();
    expect(keepLocalReason("/r/results.json")).toBeUndefined();
  });
});

describe("VM lock", () => {
  it("is taken while a source under a VM directory is archived, then released", async () => {
    const f = fixture();
    const file = f.write("VMs/iso/dl/a.bin");
    let contended = "";
    f.probes.uploaded = () => {
      try {
        acquireVmLock({ path: f.lockPath, driver: "test" }).release();
        contended = "acquired";
      } catch (error) {
        contended = (error as Error).name;
      }
      return true;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.vmLock).toBe("taken");
    expect(contended).toBe("VmLockedError");
    expect(readFileSync(f.lockPath, "utf8")).toMatch(/^\d+ archive-to-drive\.ts$/m);
    acquireVmLock({ path: f.lockPath, driver: "after" }).release();
  });

  it("is not taken for sources outside VM directories", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    const held = acquireVmLock({ path: f.lockPath, driver: "m1-sweep.sh" });
    try {
      const report = await runArchive(f.options({ apply: true, sources: [file] }));
      expect(report.vmLock).toBe("not-needed");
      expect(existsSync(file)).toBe(false);
    } finally {
      held.release();
    }
  });

  it("refuses the run when the lock is held, before anything is hashed or moved", async () => {
    const f = fixture();
    const file = f.write("VMs/iso/dl/a.bin");
    const held = acquireVmLock({ path: f.lockPath, driver: "m1-sweep.sh" });
    try {
      const run = runArchive(f.options({ apply: true, sources: [file] }));
      await expect(run).rejects.toBeInstanceOf(ArchiveRefused);
      await expect(run).rejects.toMatchObject({ code: "REFUSED_VM_LOCKED" });
      expect(f.hashed).toEqual([]);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(f.archive)).toBe(false);
      const io = { out: () => {}, err: () => {} };
      const prev = process.env.MYCO_VM_LOCK_PATH;
      process.env.MYCO_VM_LOCK_PATH = f.lockPath;
      try {
        expect(await main(["--apply", file], f.probes, io, f.home)).toBe(10);
      } finally {
        if (prev === undefined) delete process.env.MYCO_VM_LOCK_PATH;
        else process.env.MYCO_VM_LOCK_PATH = prev;
      }
    } finally {
      held.release();
    }
  });
});

describe("destination, disk guard and mirror mode", () => {
  it("refuses when zero or several Drive folders match, unless --dest is given", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    mkdirSync(join(f.home, "Library/CloudStorage/GoogleDrive-other/My Drive"), { recursive: true });
    await expect(runArchive(f.options({ sources: [file] }))).rejects.toMatchObject({
      code: "DEST_AMBIGUOUS",
    });
    const empty = fixture();
    const lonely = empty.write("runs/r1/a.bin");
    const { rmSync } = await import("node:fs");
    rmSync(join(empty.home, "Library"), { recursive: true });
    await expect(runArchive(empty.options({ sources: [lonely] }))).rejects.toMatchObject({
      code: "DEST_AMBIGUOUS",
    });
    const dest = join(f.home, "elsewhere");
    const report = await runArchive(f.options({ apply: true, dest, sources: [file] }));
    expect(report.archived).toHaveLength(1);
    expect(existsSync(join(dest, "runs/r1/a.bin"))).toBe(true);
  });

  it("never starts a copy without room for the file plus headroom", async () => {
    const f = fixture();
    const a = f.write("runs/r1/a.bin", "x".repeat(100));
    f.probes.free = 150;
    const report = await runArchive(f.options({ apply: true, headroomBytes: 60, sources: [a] }));
    expect(report.pending).toEqual([{ path: "~/runs/r1/a.bin", reason: "insufficient_disk" }]);
    expect(f.hashed).toEqual([]);
    expect(existsSync(join(f.archive, "runs/r1/a.bin"))).toBe(false);
    expect(existsSync(a)).toBe(true);
    expect(report.neededFreeBytes).toBe(160);
  });

  it("reports explicit mirror mode and verifies the uploaded copy without eviction", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    f.probes.syncMode = async () => "mirror";
    const dry = await runArchive(f.options({ sources: [file] }));
    expect(formatReport(dry)).toContain("mirror mode");

    const applied = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(applied.mirrorMode).toBe(true);
    expect(formatReport(applied)).toContain("archiving frees no disk");
    expect(applied.archived).toHaveLength(1);
    expect(f.evicted).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it.each(["stream", "unknown"] as const)(
    "keeps a source without positive eviction in %s mode",
    async (mode) => {
      const f = fixture();
      const file = f.write("runs/r1/a.bin");
      f.probes.syncMode = async () => mode;
      f.probes.isEvicted = async () => false;
      const applied = await runArchive(f.options({ apply: true, sources: [file] }));
      expect(applied.mirrorMode).toBe(false);
      expect(applied.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "eviction_unconfirmed" }]);
      expect(applied.archived).toEqual([]);
      expect(existsSync(file)).toBe(true);
    },
  );
});

describe("macOS probe parsing", () => {
  it("reads VM names from utmctl list", () => {
    const text = [
      "UUID                                 Status   Name",
      "0D3B6E1C-7F2A-4C1E-9B7D-2A1E3F4C5D6E started  myco-win11",
      "1A2B3C4D-5E6F-4A1B-8C9D-0E1F2A3B4C5D stopped  Arch Linux",
    ].join("\n");
    expect(parseUtmctlList(text)).toEqual(["myco-win11", "Arch Linux"]);
  });
});

describe("archive integrity regressions", () => {
  it.each(["evict", "isEvicted"] as const)("keeps source edits made during %s", async (step) => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "old");
    const evict = f.probes.evict;
    const isEvicted = f.probes.isEvicted;
    f.probes.evict = async (target) => {
      if (step === "evict") writeFileSync(file, "new");
      await evict(target);
    };
    f.probes.isEvicted = async (target) => {
      if (step === "isEvicted") writeFileSync(file, "new");
      return isEvicted(target);
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
    expect(report.archived).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readFileSync(join(f.archive, "runs/r1/a.bin"), "utf8")).toBe("old");
    expect(existsSync(join(f.archive, MANIFEST_FILE))).toBe(false);
  });

  it.each(["evict", "isEvicted"] as const)(
    "keeps same-size source edits made during %s even when mtime and ctime do not advance (coarse FS tick)",
    async (step) => {
      const f = fixture();
      const file = f.write("runs/r1/a.bin", "old");
      const stBefore = lstatSync(file);
      pinnedStats.set(file, { mtimeMs: stBefore.mtimeMs, ctimeMs: stBefore.ctimeMs });
      try {
        const evict = f.probes.evict;
        const isEvicted = f.probes.isEvicted;
        f.probes.evict = async (target) => {
          if (step === "evict") {
            writeFileSync(file, "new");
            utimesSync(file, stBefore.atime, stBefore.mtime);
          }
          await evict(target);
        };
        f.probes.isEvicted = async (target) => {
          if (step === "isEvicted") {
            writeFileSync(file, "new");
            utimesSync(file, stBefore.atime, stBefore.mtime);
          }
          return isEvicted(target);
        };
        const report = await runArchive(f.options({ apply: true, sources: [file] }));
        expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
        expect(report.archived).toEqual([]);
        expect(readFileSync(file, "utf8")).toBe("new");
        expect(readFileSync(join(f.archive, "runs/r1/a.bin"), "utf8")).toBe("old");
        expect(existsSync(join(f.archive, MANIFEST_FILE))).toBe(false);
        expect(existsSync(join(f.home, ".myco/archive", MANIFEST_FILE))).toBe(false);
        expect(existsSync(join(f.home, "runs/r1", LOCAL_INDEX_FILE))).toBe(false);
      } finally {
        pinnedStats.delete(file);
      }
    },
  );

  it("keeps same-size source edits made after final hash even when mtime and ctime do not advance", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "old");
    const stBefore = lstatSync(file);
    pinnedStats.set(file, { mtimeMs: stBefore.mtimeMs, ctimeMs: stBefore.ctimeMs });
    let reads = 0;
    try {
      const report = await runArchive(
        f.options({
          apply: true,
          sources: [file],
          async hashFile(path) {
            const hash = await sha256File(path);
            if (path === file && ++reads === 2) {
              writeFileSync(file, "new");
              utimesSync(file, stBefore.atime, stBefore.mtime);
            }
            return hash;
          },
        }),
      );
      expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
      expect(report.archived).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe("new");
    } finally {
      pinnedStats.delete(file);
    }
  });

  it("refuses when the source file or its parent becomes a symlink during evict", async () => {
    // 1. Source file replaced by a symlink to an identical-content target.
    const f1 = fixture();
    const file1 = f1.write("runs/r1/a.bin", "old");
    const target1 = f1.write("runs/other/copy.bin", "old");
    const evict1 = f1.probes.evict;
    f1.probes.evict = async (t) => {
      unlinkSync(file1);
      symlinkSync(target1, file1);
      await evict1(t);
    };
    const r1 = await runArchive(f1.options({ apply: true, sources: [file1] }));
    expect(r1.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
    expect(readFileSync(target1, "utf8")).toBe("old");

    // 2. Parent directory replaced by a symlink (same inode + same bytes, only realpath differs).
    const f2 = fixture();
    const file2 = f2.write("runs/r1/a.bin", "old");
    const movedDir = join(f2.home, "runs/r1-moved");
    const evict2 = f2.probes.evict;
    f2.probes.evict = async (t) => {
      renameSync(join(f2.home, "runs/r1"), movedDir);
      symlinkSync(movedDir, join(f2.home, "runs/r1"));
      await evict2(t);
    };
    const r2 = await runArchive(f2.options({ apply: true, sources: [file2] }));
    expect(r2.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
    expect(readFileSync(join(movedDir, "a.bin"), "utf8")).toBe("old");

    // 3. Source file replaced by a broken symlink (lstat succeeds -> source_changed, not stat_failed).
    const f3 = fixture();
    const file3 = f3.write("runs/r1/a.bin", "old");
    const evict3 = f3.probes.evict;
    f3.probes.evict = async (t) => {
      unlinkSync(file3);
      symlinkSync(join(f3.home, "missing-target"), file3);
      await evict3(t);
    };
    const r3 = await runArchive(f3.options({ apply: true, sources: [file3] }));
    expect(r3.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
  });

  it("rejects a different final source hash even when metadata matches", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "old");
    let reads = 0;
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        hashFile: (path) =>
          path === file && ++reads === 2 ? Promise.resolve("changed") : sha256File(path),
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  it("reports stat failure when the planned source disappears before copying", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    let checks = 0;
    f.probes.freeBytes = () => {
      if (++checks === 3) unlinkSync(file);
      return f.probes.free;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "stat_failed" }]);
    expect(f.hashed).toEqual([]);
  });

  it("refuses a different inode at a planned source path", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "old");
    const replacement = f.write("replacement.bin", "new");
    let checks = 0;
    f.probes.freeBytes = () => {
      if (++checks === 3) renameSync(replacement, file);
      return f.probes.free;
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
    expect(f.hashed).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("new");
  });

  it("checks source metadata again after reading the final hash", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "old");
    let reads = 0;
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        async hashFile(path) {
          const hash = await sha256File(path);
          if (path === file && ++reads === 2) writeFileSync(file, "newer");
          return hash;
        },
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "source_changed" }]);
    expect(readFileSync(file, "utf8")).toBe("newer");
  });

  it("checks the verified destination again after eviction", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "original");
    const evict = f.probes.evict;
    f.probes.evict = async (target) => {
      writeFileSync(target, "corrupted archive");
      await evict(target);
    };
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "verify_failed" }]);
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(existsSync(join(f.archive, MANIFEST_FILE))).toBe(false);
  });

  it("checks the verified destination again after recording the manifest", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "original");
    const target = join(f.archive, "runs/r1/a.bin");
    let reads = 0;
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        async hashFile(path) {
          if (path === file && ++reads === 2) unlinkSync(target);
          return sha256File(path);
        },
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "verify_failed" }]);
    expect(readFileSync(file, "utf8")).toBe("original");
  });

  it("requires literal confirmation when the sync mode probe cannot answer", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    f.probes.syncMode = async () => {
      throw new Error("mode unavailable");
    };
    f.probes.isEvicted = async () => "uncertain" as unknown as boolean;
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.syncMode).toBe("unknown");
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "eviction_unconfirmed" }]);
    expect(existsSync(file)).toBe(true);
  });

  it("requires verified upload in explicitly confirmed mirror mode", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    f.probes.syncMode = async () => "mirror";
    f.probes.uploaded = () => "uncertain" as unknown as boolean;
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.mirrorMode).toBe(true);
    expect(report.pending).toEqual([{ path: "~/runs/r1/a.bin", reason: "upload_unconfirmed" }]);
    expect(existsSync(file)).toBe(true);
  });

  it("refuses a symlinked archive manifest before appending", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    const kept = f.write("runs/active/keep.txt", "keep");
    mkdirSync(f.archive);
    symlinkSync(kept, join(f.archive, MANIFEST_FILE));
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "manifest_write_failed" }]);
    expect(readFileSync(kept, "utf8")).toBe("keep");
    expect(existsSync(file)).toBe(true);
  });

  it("reports copy failure when the source disappears after hashing", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        async hashFile(path) {
          const hash = await sha256File(path);
          if (path === file) renameSync(file, `${file}.saved`);
          return hash;
        },
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "copy_failed" }]);
    expect(existsSync(`${file}.saved`)).toBe(true);
    expect(existsSync(join(f.archive, "runs/r1/a.bin"))).toBe(false);
  });

  it("reports verify failure when the uploaded copy cannot be hashed", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    const target = join(f.archive, "runs/r1/a.bin");
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        hashFile(path) {
          if (path === target) return Promise.reject(new Error("EIO"));
          return sha256File(path);
        },
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "verify_failed" }]);
    expect(existsSync(file)).toBe(true);
  });

  it("reports delete failure when the source directory becomes read-only", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    const parent = dirname(file);
    let reads = 0;
    try {
      const report = await runArchive(
        f.options({
          apply: true,
          sources: [file],
          async hashFile(path) {
            const hash = await sha256File(path);
            if (path === file && ++reads === 2) chmodSync(parent, 0o555);
            return hash;
          },
        }),
      );
      expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "delete_failed" }]);
      expect(report.archived).toEqual([]);
      expect(existsSync(file)).toBe(true);
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it.each(["file", "directory", "symlink", "broken symlink"] as const)(
    "refuses a destination occupied by a %s",
    async (kind) => {
      const f = fixture();
      const file = f.write("runs/r1/a.bin", "new");
      const protectedFile = f.write("runs/active/kept.bin", "keep");
      const inUse = f.write("in-use.txt", protectedFile);
      const target = join(f.archive, "runs/r1/a.bin");
      mkdirSync(dirname(target), { recursive: true });
      if (kind === "file") writeFileSync(target, "previous");
      if (kind === "directory") mkdirSync(target);
      if (kind === "symlink") symlinkSync(protectedFile, target);
      if (kind === "broken symlink") symlinkSync(join(f.home, "missing"), target);
      const report = await runArchive(
        f.options({ apply: true, sources: [file], inUseFile: inUse }),
      );
      expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "destination_exists" }]);
      expect(f.hashed).toEqual([file]);
      expect(readFileSync(file, "utf8")).toBe("new");
      expect(readFileSync(protectedFile, "utf8")).toBe("keep");
      if (kind === "file") expect(readFileSync(target, "utf8")).toBe("previous");
      expect(existsSync(join(f.home, "missing"))).toBe(false);
    },
  );

  it("refuses symlinked archive roots and destination parents", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "new");
    const protectedFile = f.write("protected/r1/a.bin", "keep");
    const alias = join(f.home, "alias");
    symlinkSync(join(f.home, "protected"), alias);
    await expect(
      runArchive(f.options({ apply: true, sources: [file], dest: alias })),
    ).rejects.toMatchObject({ code: "DEST_SYMLINK" });
    mkdirSync(f.archive);
    symlinkSync(join(f.home, "protected"), join(f.archive, "runs"));
    const report = await runArchive(f.options({ apply: true, sources: [file] }));
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "destination_symlink" }]);
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readFileSync(protectedFile, "utf8")).toBe("keep");
  });

  it("never replaces a destination created during staging", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "new");
    const target = join(f.archive, "runs/r1/a.bin");
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        async hashFile(path) {
          if (path.includes("/.myco-archive-")) writeFileSync(target, "previous");
          return sha256File(path);
        },
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "destination_exists" }]);
    expect(readFileSync(target, "utf8")).toBe("previous");
    expect(readFileSync(file, "utf8")).toBe("new");
  });

  it("verifies staged bytes before publishing the archive name", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "new");
    const target = join(f.archive, "runs/r1/a.bin");
    const report = await runArchive(
      f.options({
        apply: true,
        sources: [file],
        async hashFile(path) {
          if (path.includes("/.myco-archive-")) {
            expect(existsSync(target)).toBe(false);
            return "bad-checksum";
          }
          return sha256File(path);
        },
      }),
    );
    expect(report.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "verify_mismatch" }]);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("new");
  });

  it("refuses in-use paths through symlink/.. and in-use hard-link aliases", async () => {
    const f = fixture();
    const file = f.write("runs/active/a.bin", "keep");
    const alias = join(f.home, "alias.bin");
    const hop = join(f.home, "hop");
    mkdirSync(join(dirname(file), "child"));
    symlinkSync(join(dirname(file), "child"), hop);
    linkSync(file, alias);
    const inUse = f.write("in-use.txt", "~/hop/../a.bin\n");
    const report = await runArchive(
      f.options({ apply: true, sources: [file, alias], inUseFile: inUse }),
    );
    expect(report.refused).toEqual([
      { path: "~/runs/active/a.bin", reason: "in_use" },
      { path: "~/alias.bin", reason: "in_use" },
    ]);
    expect(f.hashed).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("keep");
    expect(readFileSync(alias, "utf8")).toBe("keep");
  });

  it("matches Unicode-equivalent exclusions with case folding independent of on-disk lookup", () => {
    const ctx = { home: "/h", inUse: ["/h/Runs/Café"], registeredVms: ["VM É"] };
    expect(refusalFor("/h/runs/cafe\u0301/a.bin", ctx)).toBe("in_use");
    expect(refusalFor("/h/vms/vm e\u0301/a.bin", ctx)).toBe("registered_vm");
    expect(refusalFor("/h/vms/VM E\u0301/a.bin", { ...ctx, caseInsensitive: false })).toBe(
      "registered_vm",
    );
  });
});

describe("round-2 fail-closed hardening (#1077)", () => {
  it("refuses case variants when caseInsensitive is true or undetermined (fail closed)", async () => {
    // refusalFor defaults to case-insensitive when ctx.caseInsensitive is omitted.
    const ctxDefault = {
      home: "/h",
      inUse: ["/h/runs/active"],
      registeredVms: ["myco-win11"],
    };
    expect(refusalFor("/h/.SSH/known_hosts", ctxDefault)).toBe("protected_dir");
    expect(refusalFor("/h/.T3/userdata/state.json", ctxDefault)).toBe("protected_dir");
    expect(refusalFor("/h/.Myco/Secrets/key.txt", ctxDefault)).toBe("protected_dir");
    expect(refusalFor("/h/mycovms/OSWorld-Reference/a.bin", ctxDefault)).toBe("osworld_reference");
    expect(refusalFor("/h/library/cloudstorage/x", ctxDefault)).toBe("cloud_storage");
    expect(refusalFor("/h/VMs/MYCO-WIN11/disk.raw", ctxDefault)).toBe("registered_vm");
    expect(refusalFor("/h/VMs/Myco-Win11.UTM/disk.raw", ctxDefault)).toBe("vm_bundle");
    expect(refusalFor("/h/Runs/Active/frame.png", ctxDefault)).toBe("in_use");

    const ctxSensitive = { ...ctxDefault, caseInsensitive: false };
    expect(refusalFor("/h/.SSH/known_hosts", ctxSensitive)).toBeUndefined();
    expect(refusalFor("/h/VMs/MYCO-WIN11/disk.raw", ctxSensitive)).toBeUndefined();
    expect(refusalFor("/h/Runs/Active/frame.png", ctxSensitive)).toBeUndefined();

    // Verify runArchive fails closed when volume case cannot be determined (undefined) and on real APFS.
    const modes: ((() => boolean | undefined) | undefined)[] = [() => undefined, () => true];
    if (detectCaseInsensitive(fixture().home) === true) modes.push(undefined);

    for (const volumeProbe of modes) {
      const f = fixture();
      const ssh = f.write(".ssh/known_hosts");
      const t3 = f.write(".t3/userdata/state.json");
      const sec = f.write(".myco/secrets/keys.txt");
      const osw = f.write("mycovms/OSWorld-Reference/a.bin");
      const regVm = f.write("VMs/MYCO-WIN11/disk.raw");
      const active = f.write("runs/active/a.bin");
      const vmOk = f.write("vms/iso/dl/a.bin");
      f.probes.registeredVms = async () => ["myco-win11"];
      const inUse = f.write(".myco/archive/in-use.txt", "~/Runs/Active\n");

      const report = await runArchive(
        f.options({
          apply: true,
          inUseFile: inUse,
          ...(volumeProbe ? { volumeCaseInsensitive: volumeProbe } : {}),
          sources: [
            join(f.home, ".SSH/known_hosts"),
            join(f.home, ".T3/userdata/state.json"),
            join(f.home, ".MYCO/SECRETS/keys.txt"),
            join(f.home, "MYCOVMS/osworld-reference/a.bin"),
            join(f.home, "VMs/MYCO-WIN11/disk.raw"),
            join(f.home, "runs/active/a.bin"),
            vmOk,
          ],
        }),
      );
      expect(report.refused.map((r) => r.reason)).toEqual([
        "protected_dir",
        "protected_dir",
        "protected_dir",
        "osworld_reference",
        "registered_vm",
        "in_use",
      ]);
      expect(report.vmLock).toBe("taken");
      expect(report.archived.map((a) => a.path.toLowerCase())).toEqual(["vms/iso/dl/a.bin"]);
      for (const kept of [ssh, t3, sec, osw, regVm, active]) expect(existsSync(kept)).toBe(true);
      expect(existsSync(vmOk)).toBe(false);
    }
  });

  it("refuses top-level symlink sources (even with trailing slash) and resolves symlinks before '..'", async () => {
    const f = fixture();
    const realFile = f.write("runs/r1/real.bin", "keep-me");
    const aliasFile = join(f.home, "runs/r1/alias.bin");
    symlinkSync(realFile, aliasFile);

    const realDirFile = f.write("runs/r1/realdir/inside.bin", "keep-dir");
    const aliasDir = join(f.home, "runs/r1/aliasdir");
    symlinkSync(join(f.home, "runs/r1/realdir"), aliasDir);

    const sshSub = join(f.home, ".ssh/sub");
    mkdirSync(sshSub, { recursive: true });
    const sshCfg = f.write(".ssh/config", "secret-ssh");
    const escapeLink = join(f.home, "runs/r1/escape");
    symlinkSync(sshSub, escapeLink);

    const brokenLink = join(f.home, "runs/r1/broken");
    symlinkSync("/nonexistent/target", brokenLink);

    const report = await runArchive(
      f.options({
        apply: true,
        sources: [
          aliasFile,
          `${aliasDir}/`,
          `${escapeLink}/..`,
          `${escapeLink}/../config`,
          brokenLink,
        ],
      }),
    );

    expect(report.archived).toEqual([]);
    expect(report.refused.map((r) => r.reason)).toEqual([
      "symlink",
      "symlink",
      "protected_dir",
      "protected_dir",
      "symlink",
    ]);
    expect(f.hashed).toEqual([]);
    expect(existsSync(realFile)).toBe(true);
    expect(existsSync(realDirFile)).toBe(true);
    expect(existsSync(sshCfg)).toBe(true);
  });

  it("fails closed on missing or invalid --in-use-file and unreadable default in-use file", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");

    // Explicit missing --in-use-file refuses the run.
    await expect(
      runArchive(
        f.options({ apply: true, inUseFile: join(f.home, "missing-in-use.txt"), sources: [file] }),
      ),
    ).rejects.toMatchObject({ code: "IN_USE_FILE_UNAVAILABLE" });
    expect(existsSync(file)).toBe(true);

    // Relative path inside in-use file refuses the run instead of dropping the line.
    const relInUse = f.write(".myco/archive/rel-in-use.txt", "runs/r1\n");
    await expect(
      runArchive(f.options({ apply: true, inUseFile: relInUse, sources: [file] })),
    ).rejects.toMatchObject({ code: "IN_USE_INVALID" });
    expect(existsSync(file)).toBe(true);

    // Unreadable default ~/.myco/archive/in-use.txt refuses the run.
    const defInUse = f.write(".myco/archive/in-use.txt", "~/runs/other\n");
    chmodSync(defInUse, 0o000);
    try {
      await expect(runArchive(f.options({ apply: true, sources: [file] }))).rejects.toMatchObject({
        code: "IN_USE_FILE_UNAVAILABLE",
      });
    } finally {
      chmodSync(defInUse, 0o644);
    }
    expect(existsSync(file)).toBe(true);
  });

  it("refuses unreadable subdirectories during walk without throwing", async () => {
    const f = fixture();
    const ok = f.write("runs/r1/ok.bin", "ok");
    const locked = join(f.home, "runs/r1/locked");
    f.write("runs/r1/locked/secret.bin", "hidden");
    chmodSync(locked, 0o000);
    try {
      const report = await runArchive(
        f.options({ apply: true, sources: [join(f.home, "runs/r1")] }),
      );
      expect(report.refused).toEqual([{ path: "~/runs/r1/locked", reason: "unreadable" }]);
      expect(report.archived.map((a) => a.path)).toEqual(["runs/r1/ok.bin"]);
      expect(existsSync(ok)).toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("leaves local files intact on mkdir, source hash and manifest I/O errors", async () => {
    // 1. Obstructed archiveRoot (mkdir EEXIST)
    const f1 = fixture();
    const a1 = f1.write("runs/r1/a.bin", "data1");
    writeFileSync(f1.archive, "blocker-file");
    const r1 = await runArchive(f1.options({ apply: true, sources: [a1] }));
    expect(r1.archived).toEqual([]);
    expect(r1.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "mkdir_failed" }]);
    expect(existsSync(a1)).toBe(true);

    // 2. Hash failure
    const f2 = fixture();
    const a2 = f2.write("runs/r1/a.bin", "data2");
    const r2 = await runArchive(
      f2.options({
        apply: true,
        sources: [a2],
        hashFile: async () => {
          throw new Error("EIO: read error");
        },
      }),
    );
    expect(r2.archived).toEqual([]);
    expect(r2.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "hash_failed" }]);
    expect(existsSync(a2)).toBe(true);

    // 3. mkdir failure (obstructed parent directory in destination)
    const f3 = fixture();
    const a3 = f3.write("runs/r1/sub/a.bin", "data3");
    mkdirSync(join(f3.archive, "runs/r1"), { recursive: true });
    writeFileSync(join(f3.archive, "runs/r1/sub"), "not-a-dir");
    const r3 = await runArchive(f3.options({ apply: true, sources: [a3] }));
    expect(r3.archived).toEqual([]);
    expect(r3.failed).toEqual([{ path: "~/runs/r1/sub/a.bin", reason: "mkdir_failed" }]);
    expect(existsSync(a3)).toBe(true);

    // 4. Manifest write failure (manifestPath is an existing directory -> EISDIR)
    const f4 = fixture();
    const a4 = f4.write("runs/r1/a.bin", "data4");
    const badManifest = join(f4.home, "manifest-dir");
    mkdirSync(badManifest, { recursive: true });
    const r4 = await runArchive(
      f4.options({ apply: true, manifestPath: badManifest, sources: [a4] }),
    );
    expect(r4.archived).toEqual([]);
    expect(r4.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "manifest_write_failed" }]);
    expect(existsSync(a4)).toBe(true);
  });

  it("takes and enforces the VM lock when a VM directory is reached anywhere in the walk", async () => {
    const f = fixture();
    const vmFile = f.write("VMs/iso/dl/a.bin", "iso");
    const dry = await runArchive(f.options({ sources: [f.home] }));
    expect(dry.vmLock).toBe("would-take");

    const held = acquireVmLock({ path: f.lockPath, driver: "m1-sweep.sh" });
    try {
      await expect(runArchive(f.options({ apply: true, sources: [f.home] }))).rejects.toMatchObject(
        {
          code: "REFUSED_VM_LOCKED",
        },
      );
      expect(existsSync(vmFile)).toBe(true);
      expect(f.hashed).toEqual([]);
    } finally {
      held.release();
    }

    const applied = await runArchive(f.options({ apply: true, sources: [f.home] }));
    expect(applied.vmLock).toBe("taken");
    expect(applied.archived.map((a) => a.path)).toContain("VMs/iso/dl/a.bin");
    expect(existsSync(vmFile)).toBe(false);
  });

  it("evicts BEFORE deleting local file and keeps local file solely in failed on evict error (kills V2)", async () => {
    // 1. Order check: local file still exists when evict & isEvicted run.
    const fOrder = fixture();
    const fKeep = fOrder.write("runs/r1/a.bin", "payload-bytes");
    let localExistsDuringEvict = false;
    let localExistsDuringIsEvicted = false;
    fOrder.probes.evict = async (target) => {
      localExistsDuringEvict = existsSync(fKeep);
      fOrder.evicted.push(target);
    };
    fOrder.probes.isEvicted = async () => {
      localExistsDuringIsEvicted = existsSync(fKeep);
      return true;
    };
    const rOrder = await runArchive(fOrder.options({ apply: true, sources: [fKeep] }));
    expect(localExistsDuringEvict).toBe(true);
    expect(localExistsDuringIsEvicted).toBe(true);
    expect(existsSync(fKeep)).toBe(false);
    expect(rOrder.archived).toHaveLength(1);
    expect(rOrder.failed).toEqual([]);

    // 2. Evict error: local stays, no manifest written, appears only in failed (not archived).
    const fErr = fixture();
    const fStays = fErr.write("runs/r1/a.bin", "stay-here");
    fErr.probes.evict = async () => {
      throw new Error("FileProvider eviction denied");
    };
    const rErr = await runArchive(fErr.options({ apply: true, sources: [fStays] }));
    expect(existsSync(fStays)).toBe(true);
    expect(rErr.archived).toEqual([]);
    expect(rErr.failed).toEqual([{ path: "~/runs/r1/a.bin", reason: "evict_failed" }]);
    expect(existsSync(join(fErr.archive, MANIFEST_FILE))).toBe(false);
    expect(existsSync(join(fErr.home, ".myco/archive", MANIFEST_FILE))).toBe(false);
    expect(existsSync(join(fErr.home, "runs/r1", LOCAL_INDEX_FILE))).toBe(false);
  });

  it("refuses SOURCE_IN_DEST when source is inside --dest (kills V3)", async () => {
    const f = fixture();
    const dest = join(f.home, "custom-archive");
    const inside = f.write("custom-archive/runs/r1/a.bin");
    await expect(runArchive(f.options({ dest, sources: [inside] }))).rejects.toMatchObject({
      code: "SOURCE_IN_DEST",
    });
  });

  it("CLI exits with code 3 when any file is pending or failed (kills V4)", async () => {
    const fPending = fixture();
    const pFile = fPending.write("runs/r1/a.bin");
    fPending.probes.uploaded = () => false;
    const io = { out: () => {}, err: () => {} };
    expect(
      await main(["--apply", "--upload-timeout-s", "0", pFile], fPending.probes, io, fPending.home),
    ).toBe(3);

    const fFailed = fixture();
    const failFile = fFailed.write("runs/r1/b.bin");
    fFailed.probes.evict = async () => {
      throw new Error("evict boom");
    };
    expect(await main(["--apply", failFile], fFailed.probes, io, fFailed.home)).toBe(3);
  });

  it("refuses files with 'private' in the name before reading them (kills V5)", async () => {
    const ctx = { home: "/h", inUse: [], registeredVms: [] };
    expect(refusalFor("/h/runs/r1/private-notes.txt", ctx)).toBe("private_key");

    const f = fixture();
    const priv = f.write("runs/r1/MyPrivateNotes.txt", "sensitive");
    const report = await runArchive(f.options({ apply: true, sources: [priv] }));
    expect(report.refused).toEqual([
      { path: "~/runs/r1/MyPrivateNotes.txt", reason: "private_key" },
    ]);
    expect(f.hashed).toEqual([]);
    expect(existsSync(priv)).toBe(true);
  });

  it("keeps manifest.jsonl local during archive walk (kills V6)", async () => {
    expect(keepLocalReason("/r/manifest.jsonl")).toBe("archive_index");
    const f = fixture();
    const run = join(f.home, "runs/r8");
    const manifest = f.write("runs/r8/manifest.jsonl", "{}\n");
    const frame = f.write("runs/r8/frames/0001.png", "png");
    const report = await runArchive(f.options({ apply: true, sources: [run] }));
    expect(report.keptLocal).toEqual([
      { path: "~/runs/r8/manifest.jsonl", reason: "archive_index" },
    ]);
    expect(existsSync(manifest)).toBe(true);
    expect(existsSync(join(f.archive, "runs/r8/manifest.jsonl"))).toBe(false);
    expect(existsSync(frame)).toBe(false);
  });

  it("deduplicates overlapping sources (including case variants on case-insensitive volumes) (kills M27)", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin", "once");
    const dry = await runArchive(
      f.options({
        volumeCaseInsensitive: () => true,
        sources: [join(f.home, "runs/r1"), file, join(f.home, "RUNS/R1/A.BIN")],
      }),
    );
    expect(dry.planned).toEqual([{ path: "~/runs/r1/a.bin", size: 4 }]);
    const applied = await runArchive(
      f.options({
        apply: true,
        volumeCaseInsensitive: () => true,
        sources: [join(f.home, "runs/r1"), file],
      }),
    );
    expect(applied.planned).toHaveLength(1);
    expect(applied.archived).toHaveLength(1);
    expect(applied.failed).toEqual([]);
  });
});

/**
 * #1076: archive finished artifacts to Google Drive. Every test runs on a temp home with a fake
 * CloudStorage tree and fake probes: no real Drive, no network, no VM. The VM lock is the real
 * flock on a temp lock file.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, parseArgs } from "../../src/archive/cli.ts";
import {
  type ArchiveOptions,
  type ArchiveProbes,
  ArchiveRefused,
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
  const home = realpathSync(mkdtempSync(join(tmpdir(), "myco-archive-")));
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
  it("copies, waits for upload, re-hashes, records, then deletes and evicts", async () => {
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
    expect(f.hashed).toEqual([file, target]);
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

  it("says archiving frees no disk in mirror mode, reported or detected", async () => {
    const f = fixture();
    const file = f.write("runs/r1/a.bin");
    f.probes.syncMode = async () => "mirror";
    const dry = await runArchive(f.options({ sources: [file] }));
    expect(formatReport(dry)).toContain("mirror mode");

    const g = fixture();
    const other = g.write("runs/r1/a.bin");
    g.probes.isEvicted = async () => false;
    const applied = await runArchive(g.options({ apply: true, sources: [other] }));
    expect(applied.mirrorMode).toBe(true);
    expect(formatReport(applied)).toContain("archiving frees no disk");
  });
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

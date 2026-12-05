# Fast desktops Q2: which technique gets fresh, identical desktops to about a second

Research memo for #897, question 2 of 5 under #895. Tier 0, docs only.

**Status:** research only. No VM, container, model or paid service was run to write it. Every
number below is one of five kinds, and each is labelled:

| label | meaning |
|---|---|
| **[M]** | our own measurement, already committed in this repo (cited as `path:line` at commit `fa0846ca`) |
| **[V]** | a vendor's own documentation, code comment or marketing claim |
| **[P]** | a peer-reviewed paper |
| **[A]** | arithmetic on numbers above, not a measurement |
| **UNVERIFIED** | I could not check it against the primary text (the reason is given) |

A claim taken from a search summary or a secondary source, not read in the primary text, carries
UNVERIFIED next to its kind, for example **[V, UNVERIFIED]** or **[P, UNVERIFIED]**. A bare
**[V]** or **[P]** means the claim was read in the primary text at the cited location.

External code is cited as `repo@commit path:line`. The commits read were:
OSWorld `xlang-ai/OSWorld@98c0c708` (2026-11-29), WindowsAgentArena `microsoft/WindowsAgentArena@eb220c4d`
(2026-10-26), Firecracker `firecracker-microvm/firecracker@e9783a04` (2026-11-27), E2B
`e2b-dev/infra@75d4fae5` (2026-11-27), Cloud Hypervisor `cloud-hypervisor/cloud-hypervisor@35bbc3fe`
(2026-11-30, the latest head when read on 2026-12-01), Apple XNU
`apple-oss-distributions/xnu@f6217f89` (2025-10-16, the latest head when read on 2026-12-01).

Q1 (#896) owns the baseline boot-time table. Its PR was not open when this memo was first
written, so baseline numbers come from the speed plan comment (#741 comment 7224699841) and the
committed evidence it cites. Q1's PR is now open as #949 (not merged); this memo was
reconciled against it on 2026-11-30 and re-pinned to its latest head on 2026-12-01 (§0).

## 0. Reconciliation with Q1's baseline table

Read: `docs/research/fast-desktops/q1-boot-time-floor.md` at #949 head `b4ab57b1`
(https://github.com/kodingcills/Myco/blob/b4ab57b1d7804d1f396e93e597a7c4c916854460/docs/research/fast-desktops/q1-boot-time-floor.md).
First reconciled at `a322815e`; between the two heads Q1 changed wording, citations and its
trial-total arithmetic, but none of the baselines below. Every baseline this memo uses matches
Q1's table:

| baseline | this memo | Q1 (#949 @ `b4ab57b1`) | agree? |
|---|---|---|---|
| Windows pilot reset, median (range) | 158 s, restore 2–3 s, ready 131–149 s (§3, §4) | 158 s (140–161); restore 2–3, ready 131–149 s (`q1-boot-time-floor.md:67-68`) | yes |
| Windows cold boot to first SSH, 25 boots | 122–169 s, 272–312 s guest CPU (§3) | same (`:97-98`, `:308`) | yes |
| UTM live restore | ~8 s (8.3–8.6 s); later 42–58 s (W2) | 8.3–8.6 s; 42–58 s "under load" (`:224-225`, `:275`) | numbers yes; see note |
| C1 agent episode, median | 69 s (§4 `t_use`) | 69.0 s (`:81`) | yes |
| Linux fresh container to painted Calc | 1.09 s median, 1.21 s max; 87 MiB idle (L1) | 1.09 s (1.21); 87.1 MiB (`:144`, `:146`) | yes |
| Firecracker cold boot | ≤ 125 ms to `/sbin/init` + ~1 s desktop → ~1–2 s (L2) | ≤ 125 ms + ~1 s → 1.1–1.2 s (`:288`) | yes (Q1's range is narrower) |
| Windows ~1 s | no technique on our hosts without a memory snapshot (§1) | "no source or measurement supports about 1 s" (`:15`); RAM-restore floor ~8 s (`:278`) | yes |

**Note on the 42–58 s live runs.** Q1 quotes the runbook's summary, "42–58 s under load"
(`docs/eval-runbook.md:381-382`). The coordination log behind it records that two of those runs,
55 s and 42 s, came after the host contention was gone (`docs/coordination/m1-state.md:810`).
The numbers agree; only the cause differs, and the log is the more specific source.

Two points Q1 adds that strengthen this memo's ranking: Apple Virtualization runs only macOS and
Linux guests (Q1 `:240-242`), and Firecracker supports only Linux and OSv guests (Q1 `:243-245`).
Both confirm that W1 and W2 (QEMU-family) are the only memory-restore paths for our Windows guest.

## 1. Answer in one paragraph

**Windows guests have no technique on our current hosts that reaches about a second without a
memory snapshot, and a memory snapshot breaks today's cold-reset rule.** A disk copy-on-write
restore is already 2–3 s; the cold boot after it costs 122–169 s **[M]**. The only ways to
produce a fresh Windows desktop in under ~10 s are memory restores: UTM's live snapshot (~8 s
**[M]**, but it wedges UTM), or a lazily-mapped RAM template on a Linux KVM host (not measured
by anyone we found for Windows). A pool of pre-booted VMs hides the boot instead of removing
it, at ~20 GiB of RAM per parallel trial **[A]**.
**Linux guests are already at about a second** with a fresh container per trial (1.09 s to a
painted Calc **[M]**). A microVM cold boot over a copy-on-write disk is the next step if Linux
desktops need their own kernel; a microVM memory snapshot is worth its complexity only if that
cold boot measures well above a second. **macOS guests** have no ~1 s path: Apple's
save/restore takes seconds and scales with RAM, and the license caps a Mac at two macOS guests
(both **UNVERIFIED**, from a forum thread and secondary sources; §2.3).

## 2. The ranked recommendation

Ranked by expected fresh-desktop time, best first, within what our hosts can run. "Fresh-desktop
time" means from "give me a desktop" to "the desktop answers and shows its first screenshot".

### 2.1 Windows guest

| rank | technique | expected fresh-desktop time | disk and RAM cost | complexity | risks (see Q3, #898) | prerequisites: Mac with UTM today / Linux fleet later |
|---|---|---|---|---|---|---|
| W1 | **RAM-template clone**: boot once, save the RAM to a shared file, start each desktop with that file mapped copy-on-write plus a qcow2 overlay on the disk (QEMU `x-ignore-shared` VM templating; the pattern cua's `cua-vmm` uses) | **Not measured for Windows anywhere we found.** Design implies seconds or less, because no RAM is read up front **[V]** (`vm-templating.rst:39-74`); then page-fault slowdowns while the working set loads **[P, UNVERIFIED]** (paper abstracts via search summaries only, §5) | One RAM file the size of guest RAM (6 GiB) plus device state, shared by all clones; per clone, only the pages it dirties plus its overlay **[V]**/**[A]** | High: drive QEMU directly, per-clone networking and identity, template rebuild on every image change | All restore risks: duplicated machine identity (QEMU's own "Security Alert", `vm-templating.rst:22-31` **[V]**), clock jump, reused entropy and crypto state, dropped connections, TPM/firmware state. **Conflicts with the cold-reset rule (rule C)** | Mac: not with UTM (UTM drives QEMU itself; untried). Linux: a KVM host of the **same CPU architecture** as the image (ours is ARM64 Windows 11), QEMU ≥ the version that has `x-ignore-shared` (version UNVERIFIED) |
| W2 | **Eager memory restore** (UTM live snapshot, `clean-base-live`; on Linux, `savevm`/`loadvm` or a libvirt memory snapshot) | **~8 s [M]** on the Mac (8.3–8.6 s, 3 runs, `m1-state.md:576`); later runs 42–58 s, three of them (44, 55 and 42 s) after host contention had eased or gone (`m1-state.md:627, 787, 810`) **[M]** | RAM + disk snapshot in the VM bundle; size of the memory part not measured or documented in what we read (UNVERIFIED); 1 VM at 6 GiB | Low to build (it exists), high to operate: **UTM wedges in `resuming` after 2–3 rapid cycles [M]** | Same as W1, plus the UTM wedge. Rule C conflict. Rejected by the speed plan (L9) | Mac: exists today, not usable for sweeps. Linux: KVM + QEMU/libvirt; time on Linux not measured |
| W3 | **Warm pool of cold-booted, single-use VMs** (boot ahead, hand one over, never reuse) | **Handoff in seconds [A]**, if the pool never runs dry. Each VM still costs a full 122–169 s cold boot **[M]** | (K + standby) × 6 GiB RAM. K = 4 needs ~14 VMs ≈ 84 GiB, and ~27 cores busy booting **[A]** (§4) | Medium: pool manager, settle time, max-age eviction, readiness checks | Idle drift: Windows keeps working for minutes after "ready", so handover age changes the starting state **[M]**. Keeps rule C | Mac: impossible (only one 6 GiB guest fits **[M]**). Linux: hundreds of GiB of RAM and many cores for K ≥ 4 |
| W4 | **Disk copy-on-write restore + cold boot** (today: disk-only UTM snapshot, `reset-trial-vm.sh`) | **140–229 s [M]** per reset over 25 cold boots, pilot median 158 s (restore 2–3 s; first SSH after 122–169 s) (`docs/research/experiments/tif-98-fast-reset-2026-11-26/summary.md:3-38`, the per-boot rows with each reset total; `:43-45` is the class table for first SSH and guest CPU; #741 comment 7224699841) | One disk snapshot; 6 GiB RAM pinned; K = 1 | Low (done) | None new. This is the fidelity reference | Mac: in use. Add the speed plan's L3 (agent baked in) to drop ~92 s of redeploy **[M]** |

**Not reachable on our hosts:** Hyper-V standard checkpoints (which do save memory) and Windows
Sandbox (a fresh, pristine Windows on every launch, built from the host's own Windows) both
need a **Windows host** (§5.1; both descriptions **[V, UNVERIFIED]**, from search summaries of
Microsoft Learn, which the proxy refused). We have a Mac and plan Linux hosts.

**Recommendation for Windows (a proposal, not a decision; §8):** keep W4 as the R1 path and do
L3. Treat W1 as the only candidate for ~1 s, and only on a Linux KVM host, only after Q4's
fidelity test passes on it, and only if the lead rules that a restored desktop may stand in for
a cold-booted one. Do not build W3 for Windows: the RAM and CPU arithmetic in §4 rules it out at
any useful K. W2 on UTM stays rejected.

### 2.2 Linux guest

| rank | technique | expected fresh-desktop time | disk and RAM cost | complexity | risks (see Q3, #898) | prerequisites: Mac with UTM today / Linux fleet later |
|---|---|---|---|---|---|---|
| L1 | **Fresh container per trial** (the fleet image: Xvfb + openbox + LibreOffice) | **1.09 s median, 1.21 s max to a painted Calc [M]** | Image 1.18 GB on disk, shared; **87 MiB RAM per idle desktop [M]**; K = 28 in a 4 GiB VM **[M]** | Low (built) | Shares the host kernel; not a real machine, so Q4 decides what it may stand in for. Accessibility tree does not work in this image yet **[M]**; the fix grows RAM (unmeasured) | Mac: colima (in use). Linux: Docker or an unprivileged-namespace runtime (#668) |
| L2 | **MicroVM cold boot over a copy-on-write disk** (Firecracker or Cloud Hypervisor, per-desktop rootfs overlay or reflink copy) | **Not measured.** Firecracker's own spec: ≤ 125 ms to guest `/sbin/init` with a minimal kernel **[V]**; then X + app start, which takes ~1 s in a container **[M]**. So ~1–2 s **[A, UNVERIFIED]** | Kernel + rootfs on disk, shared; guest RAM per desktop (no sharing between booted VMs) plus ≤ 5 MiB VMM overhead (`firecracker@e9783a04 SPECIFICATION.md:27-32`) **[V]** | Medium: kernel config, networking per VM, an in-guest display (no graphics device) | No snapshot risks: every desktop really boots. Kernel differs from a stock desktop distro's | Mac: needs nested virtualization (M3 or later, macOS 15 **[V]**; our M4 Pro qualifies) inside a Linux VM; whether colima exposes `/dev/kvm` is UNVERIFIED. Linux: `/dev/kvm`, cgroups v2. #668 allows microVMs only rootless at $0 |
| L3 | **MicroVM memory snapshot restore** (Firecracker + userfaultfd, as E2B does) | **Not measured for a desktop.** Vendor: sandboxes "start almost instantly (they resume pre-booted snapshots instead of cold-booting)" (`e2b-dev/infra@75d4fae5 docs/ARCHITECTURE.md:13`) **[V]**; papers: restore latency is dominated by page faults on the working set, fixed by recording and prefetching it **[P, UNVERIFIED]** (abstracts via search summaries only, §5) | One memory file per template (= guest RAM, written in full, `snapshot-support.md:152-154`) **[V]**; clones map it `MAP_PRIVATE`, load pages on demand, and send writes to a copy-on-write anonymous mapping (`:84-92`) **[V]**, so each pays only its dirtied pages | High: snapshot management, per-clone network identity, a page-fault handler or prefetch | Duplicated identity, entropy and crypto state (Firecracker calls resuming one snapshot more than once insecure without a uniqueness mechanism, `snapshot-support.md:608-617`) **[V]**; network connectivity "not guaranteed to be preserved after resume" (`:132-133`) **[V]**; guest clock continues from snapshot time (`:529-532`) **[V]** | As L2, plus a host kernel that supports userfaultfd; Firecracker "strongly recommend[s]" cgroups V2 hosts because restore latency is high under cgroups V1 (`snapshot-support.md:128-129`) **[V]** |
| L4 | **Full QEMU VM per reset** (OSWorld's Docker provider: a fresh container that boots the qcow2 image) | Full guest boot, then OSWorld's runner sleeps 60 s **[V]**; boot time not measured by us | Image ~tens of GB (UNVERIFIED); 4 GiB RAM per desktop by default **[V]** | Low (upstream) | None new; slow | Linux with `/dev/kvm` |

**Recommendation for Linux:** keep L1. It already meets the ~1 s target **[M]**. If the lead or
Q4 decides Linux desktops need their own kernel, measure L2 first (queued job J2, §7). Copy-on-
write disk alone is enough for a Linux microVM because its boot is cheap. Build L3 only if L2
measures well above a second.

### 2.3 Note on macOS guests

- **Save/restore exists** from macOS 14: `saveMachineStateTo` saves a *paused* VM; restore puts a
  *stopped* VM back into the paused state, and fails if the file does not match the current
  configuration **[V]**. Not every configuration can be saved (`validateSaveRestoreSupport`) **[V]**.
- **Speed:** Apple documents no number. In a developer-forum thread an Apple reply says the time
  is likely set by guest RAM size and "a few seconds is certainly expected", and the poster logged
  ~3.4 s to restore 1280 MB **(UNVERIFIED: read through a search summary; the page itself
  answered a bot check)**.
- **Concurrency:** the macOS license allows two macOS guests running at once per Mac, and the
  framework refuses a third (`VZErrorVirtualMachineLimitExceeded`) **(UNVERIFIED: secondary
  sources; the license text itself not read)**.
- **Disk copy-on-write:** APFS `clonefile(2)` creates "copy on write clones of files": the clone
  "shares its data blocks with the src file", and later writes to either file are private to it
  (`apple-oss-distributions/xnu@f6217f89 bsd/man/man2/clonefile.2:24, 48-51, 80`) **[V]**. The
  man page gives no time for the call.
- **UTM:** snapshots are a QEMU-backend feature; the Apple-Virtualization backend (the one macOS
  guests use) has none **(UNVERIFIED: from a UTM issue thread via search, not UTM's docs)**.

So a macOS guest gets, at best, a few-second restore and K ≤ 2 per Mac. No ~1 s path. Nothing in
#895 needs macOS guests today.

## 3. Follow-up 1: is copy-on-write disk alone enough?

**No for Windows, yes for Linux.** Copy-on-write disk (qcow2 overlays, internal qcow2 snapshots,
reflinks, APFS clones, ZFS or btrfs snapshots) makes the *restore* fast. It does nothing to the
*boot*, and the boot is where Windows spends its time.

- **Our Windows numbers [M].** The pilot's reset: `restore` 2–3 s, `ready` 131–149 s, so the boot
  is ~95% of the reset (#741 comment 7224699841, "Inside the reset"). Over 25 cold boots: first
  SSH answer after 122–169 s, with 272–312 s of guest CPU
  (`docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:67`). The script header
  records the same trade-off (`scripts/reset-trial-vm.sh:12-15`).
- **The tempting shortcut is not a fix [M].** After a UTM configuration write, the same restored
  disk boots to SSH in 13–19 s (`tif-98…/README.md:68`), with Windows' own BootTime at 17,839 ms
  against 134,431 ms cold (`:40`). But the guest is in a different state: QEMU CPU four minutes
  after ready was 70 s against 471 s cold (`:50-52`), and the mechanism is unknown (`:54`). The
  reset now refuses such boots (`docs/eval-runbook.md:303-312`). A faster boot that skips work is
  not a fresh desktop.
- **Linux [M].** A container needs no kernel boot; X and Calc paint in 1.09 s
  (`docs/research/experiments/fleet-first-numbers-2026-11-27/results.md:35`). A microVM adds a
  kernel boot that Firecracker specifies at ≤ 125 ms for a minimal kernel
  (`firecracker@e9783a04 SPECIFICATION.md:37-40`) **[V]**.
- **Which copy-on-write flavour does not matter here.** All of them make the disk restore cost
  roughly constant and small (APFS: `clonefile(2)` shares the source's data blocks instead of
  copying them, `xnu@f6217f89 bsd/man/man2/clonefile.2:48-51` **[V]**; qcow2 overlays: an image created
  with a backing file "will record only the differences" from it, QEMU
  `docs/tools/qemu-img.rst:480-483` at `9751c623` **[V]**). Ours is already 2–3 s. Pick the one the host has: qcow2 under QEMU, reflinks
  or overlays on a Linux fleet host, APFS clones for UTM bundles.
- ZFS/btrfs: their snapshot and clone docs, **UNVERIFIED** because the proxy refused
  those hosts (§9).

## 4. Follow-up 3: warm pools, by the numbers

A warm pool hides the boot by doing it ahead of time. It does not remove it. To keep K trials
running, each lasting `t_use`, while each fresh desktop takes `t_boot` to produce, the pool needs
`standby = ceil(K × t_boot / t_use)` desktops booting or waiting, on top of the K in use
(Little's law) **[A]**.

Inputs: `t_boot` = 158 s, the pilot's median reset **[M]** (#741 comment, table (a)); `t_use` =
69 s, the C1 arm's median agent episode **[M]** (same comment, "C1 screenshot-agent arm"); RAM
6 GiB per Windows guest **[M]** (`docs/eval-runbook.md:60`); boot CPU ≈ 471 s of cumulative
QEMU CPU from start to 4 min after ready (377 s at ready) per desktop **[M]**
(`docs/research/experiments/tif-98-fast-reset-2026-11-26/pass3/cpu-after-ready.jsonl:1, 9`), one
cold boot, on this Mac's ARM64 guest only.

| guest | K | standby | VMs alive | RAM | cores busy booting |
|---|---|---|---|---|---|
| Windows (cold boot) | 1 | 3 | 4 | 24 GiB | ~7 |
| Windows (cold boot) | 4 | 10 | 14 | 84 GiB | ~27 |
| Windows (cold boot) | 8 | 19 | 27 | 162 GiB | ~55 |
| Linux container | 4 | 1 | 5 | ~0.4 GiB | negligible |
| Linux container | 28 | 1 | 29 | ~2.5 GiB | negligible |

All rows are **[A]**. "Cores busy booting" = (K / t_use) × 471 CPU-s. Linux rows use
`t_boot` = 1.09 s and 87 MiB per idle desktop **[M]** (`results.md:35, 38`); the
accessibility-enabled image is not measured.

**The cost of keeping them identical.** Each pooled Windows VM is cold-booted from the same disk,
so the disk is identical. Its RAM state is not, at first: after the first SSH answer the guest's
QEMU CPU climbed from 377 s to 430 s in 30 s, then flattened to 471 s by 4 min
(`pass3/cpu-after-ready.jsonl:1-9`) **[M]**, one boot. So a VM handed over at 30 s and one at
4 min start the trial in different states, and nothing measures what happens after 4 min (the
trial bases disable the maintenance and Windows Update triggers, `docs/eval-runbook.md:61-63`,
but that does not prove a quiet guest). A pool needs a pre-registered minimum settle time and
maximum age per desktop, which Q4 has to pin (queued job J4). A memory-template clone (W1, L3) is identical by
construction instead, which is exactly what makes Q3's uniqueness risks bite.

**For #668's K-parallel trials:** a warm pool is the right tool for Linux containers (standby of 1
covers K up to ~60 at these numbers **[A]**), and it is the speed plan's L7. For Windows it is
ruled out on the Mac (one guest fits) and costs ~20 GiB of RAM per unit of K on a Linux host
(6 GiB × (1 + 158/69)) **[A]**.

## 5. Follow-up 2: when are memory snapshots worth their complexity?

Worth it when **all** of these hold:

1. **The boot dominates and cannot be cut.** True for Windows (≥ 95% of the reset **[M]**). False
   for a Linux container (no boot) and probably false for a Linux microVM (≤ 125 ms kernel boot **[V]**).
2. **Many clones come from one template.** The win of lazy, shared RAM (Firecracker's
   `MAP_PRIVATE` mapping of the memory file, `firecracker@e9783a04
   docs/snapshotting/snapshot-support.md:84-92` **[V]**; QEMU's `x-ignore-shared` VM templating
   **[V]**; E2B's userfaultfd backend, `e2b-dev/infra@75d4fae5
   packages/orchestrator/pkg/sandbox/fc/client.go:83-119`) grows with K: one RAM file, K sets of
   dirty pages.
3. **The working set is small or predictable.** Restoring from a snapshot is slow mainly because
   of page faults while the working set loads; recording and prefetching it cuts cold-start delay
   by 3.7× on average (REAP, ASPLOS 2021, arXiv:2101.09355) **[P, UNVERIFIED]**, and FaaSnap
   (EuroSys 2022) reports up to 3.5× over on-disk snapshots **[P, UNVERIFIED]**. Both numbers are
   from search summaries of the abstracts; the arXiv page and PDFs were not fetched (§9). Both
   papers study serverless functions, not desktops.
4. **The fidelity question has an answer.** Every restored clone resumes the same instant: same
   identifiers, same entropy pool, same clock, same open connections. Firecracker's own docs call
   resuming one snapshot more than once insecure without a mechanism that keeps unique things
   unique (`snapshot-support.md:608-617`) **[V]**. For Myco that is Q3's checklist and Q4's
   test, plus a lead ruling, because rule C (the cold-reset rule, `docs/eval-runbook.md:303`)
   currently forbids anything but a cold boot on the R1 path.

### 5.1 Per hypervisor

| hypervisor | memory snapshot | guests | notes |
|---|---|---|---|
| QEMU/KVM | `savevm`/`loadvm` (internal qcow2; needs one writable qcow2 disk; a few devices, notably USB, save incompletely; `images.rst:41-45, 63-66, 77-83`) **[V]**; libvirt external memory snapshots (UNVERIFIED: libvirt's docs not read); `x-ignore-shared` templates (file-backed RAM, `share=off` private mapping for clones; vhost-user, virtio-mem and balloon inflation do not mix; `vm-templating.rst:6-7, 39-74, 85-113`) **[V]** | Linux, Windows | Red Hat supports only external snapshots in RHEL 10; internal ones are deprecated there **[V, UNVERIFIED]** (search summary of RHEL 10 "Saving and restoring virtual machine state by using snapshots"; docs.redhat.com was refused, §9). Sources: QEMU `docs/system/images.rst` and `docs/system/vm-templating.rst` at `qemu-project/qemu@9751c623` (primary text, read 2026-11-30 from gitlab.com; qemu.org was refused, §9) |
| QEMU under UTM on the Mac (HVF) | Live snapshots work: `clean-base-live` restores in ~8 s **[M]** (`docs/eval-runbook.md:65`; `docs/coordination/m1-state.md:576`) | Windows 11 ARM64 here | Wedges UTM in `resuming` after 2–3 rapid cycles (`docs/eval-runbook.md:384-403`; `m1-state.md:809-818`); the wedge is still an open hypothesis there |
| Firecracker | Full and diff snapshots; memory file mapped `MAP_PRIVATE`, loaded on demand (`snapshot-support.md:84-92`); a full snapshot writes all guest memory (`:152-154`); performance "depends on the memory size, vCPU count and emulated devices count", no number given (`:115-119`) **[V]** | **Linux only** (`docs/design.md:47`) **[V]** | No Windows. No display device, so desktops render to an in-guest virtual framebuffer |
| Cloud Hypervisor | Snapshot/restore exists: a snapshot of a paused VM "can be used as the base for creating new identical virtual machines, without the need to boot them from scratch", restored paused (`docs/snapshot_restore.md:3-9`) **[V]**. **Across versions:** "Starting with `v54`, snapshot/restore and live migration from the previous two major releases to the current release ("n-2") is guaranteed to work, excluding experimental features" (`README.md:281-283`); backward moves such as v54 → v52 "are **not** supported" (`docs/live_migration.md:396-403`) **[V]** | Linux; Windows since v0.11 ("the first release where we officially support Windows running as a guest", `release-notes.md:4175, 4184-4189`), UEFI images with virtio drivers only (`docs/windows.md:8, 14`) **[V]** | No VGA adaptor, so Windows management needs SAC or RDP (`docs/windows.md:155, 228`) **[V]**. Whether snapshot/restore works for Windows guests: **UNVERIFIED**; `docs/snapshot_restore.md` does not mention Windows. All locators at `cloud-hypervisor/cloud-hypervisor@35bbc3fe` |
| Apple Virtualization | `saveMachineStateTo` / `restoreMachineStateFrom`, macOS 14+ (§2.3) **[V]** | macOS, Linux (ARM) | Not used by our Windows VM, which runs on UTM's QEMU backend (`docs/eval-runbook.md:60`) |
| Hyper-V | Standard checkpoints save memory and disk; production checkpoints (the default) use VSS or a Linux filesystem freeze and save **no** memory **[V, UNVERIFIED]** | Windows, Linux | Windows hosts only. Source: Microsoft Learn "Using checkpoints to revert virtual machines to a previous state" (search summary, so UNVERIFIED; learn.microsoft.com was refused, §9) |
| Windows Sandbox | Not a snapshot: each launch is a fresh, pristine Windows built from the host's own OS files ("dynamic base image"), sharing the host's physical pages for immutable binaries ("direct map") **[V, UNVERIFIED]** | Windows (same build as host) | Windows hosts only. Launch time UNVERIFIED. Source: Microsoft Learn "Windows Sandbox architecture" (search summary, so UNVERIFIED; learn.microsoft.com was refused, §9) |

## 6. Follow-up 4: how agent-sandbox projects actually do it

From their code, not their marketing.

| project | how a task gets a fresh desktop | memory snapshot? | code |
|---|---|---|---|
| **OSWorld** (all providers) | Reverts only if the previous task used the environment, then starts the emulator again | provider-dependent | `OSWorld@98c0c708 desktop_env/desktop_env.py:369-378` |
| OSWorld, Docker provider | Revert = stop and remove the container. The next start creates a new container with the qcow2 image bind-mounted **read-only**, so every task pays a full guest boot. Waits up to 300 s for a screenshot; default 4 GiB RAM | no | `desktop_env/providers/docker/provider.py:215-216`, `:143-152`, `:89-109`, `:57` |
| OSWorld, runner | Sleeps 60 s after each reset and 20 s before evaluation, whatever the provider | — | `lib_run_single.py:27`, `:65` |
| OSWorld, VMware provider | `vmrun revertToSnapshot` to `init_state`, a snapshot taken while the VM is running and ready. Whether VMware stores memory in it by default: **UNVERIFIED** | likely (UNVERIFIED) | `desktop_env/providers/vmware/provider.py:93-98`; `vmware/manager.py:262-271` |
| OSWorld, AWS provider | Terminate the instance, launch a new one from the AMI: a full cloud boot | no | `desktop_env/providers/aws/provider.py:102-160` (terminate), `:165-194` (`run_instances`) |
| OSWorld, FastVM provider | Delete the VM, launch from a FastVM snapshot id. Vendor's guide: restore is "seconds rather than minutes"; measured bake 274.3 s | vendor-internal (UNVERIFIED) | `desktop_env/providers/fastvm/provider.py:187-208`; `fastvm/FASTVM_GUIDELINE.md:46-59` **[V]** |
| OSWorld, Daytona provider | Create a replacement sandbox from a snapshot first, delete the old one in the background. No nested KVM: the sandbox is the desktop | vendor-internal (UNVERIFIED) | `desktop_env/providers/daytona/provider.py:256-281`; `daytona/DAYTONA_GUIDELINE.md:3` |
| OSWorld, Modal provider | Terminate the sandbox; the next task gets a new one | no (in this code) | `desktop_env/providers/modal/provider.py:270-273` |
| **WindowsAgentArena** | **No per-task reset in its Docker path.** The client always gets an emulator IP (default `20.20.20.21`), which sets `remote_vm`, and then `reset()` only closes all apps and clears task files; the snapshot revert is a TODO. The VM disk lives on a mounted storage directory that "makes the VM persistent". Parallelism = more Azure VMs, each with the 30 GB golden image, prepared once in ~20 min | no | `WindowsAgentArena@eb220c4d src/win-arena-container/client/run.py:112, 200`; `client/desktop_env/envs/desktop_env.py:82-90, 254-262, 272-274`; `scripts/run.sh:262-265`; `README.md:14, 112, 119, 204` |
| **E2B** | Templates are pre-booted Firecracker snapshots (memory + disk + VM state). Creating a sandbox restores one: memory loads lazily on page fault via userfaultfd, the rootfs is a copy-on-write overlay. A filesystem-only template cold-boots instead | **yes** | `e2b-dev/infra@75d4fae5 docs/ARCHITECTURE.md:21-26`; `packages/orchestrator/pkg/sandbox/fc/client.go:83-119` |
| **cua** (`cua-vmm`) | QEMU golden snapshots: template RAM in a shared `memory-backend-file`, migration stream with `x-ignore-shared`, each VM restored paused with RAM mapped copy-on-write and a qcow2 overlay; HVF on Apple silicon | **yes** | read and recorded in `docs/research/runtime-prior-art.md:320-334` (this repo at `fa0846ca`); cua's own files not re-read for this memo |
| **Myco today** | Windows: disk-only restore + cold boot, refusing fast boots. Linux fleet: fresh container | no | `scripts/reset-trial-vm.sh:4-15`; `fleet-first-numbers…/results.md:35` |

**Takeaway.** The two desktop benchmarks pay a full boot (OSWorld) or skip the reset (WAA). The
sub-second products (E2B, cua's design) all use **memory-template clones with lazy RAM and a
copy-on-write disk**, and both run Linux guests. None of the code read shows a Windows desktop
restored from a memory template at scale. So W1 would be new ground for Windows, not a copy of
known practice.

## 7. Measurements this memo could not make (queued jobs)

None of these was run. The first and last need the Mac's Windows VM and run only under the VM
lock, by the coordinator. The others need no Windows VM but are still not run in research.

| job | host | what it measures | which rank it decides |
|---|---|---|---|
| **J1** (VM job) | Mac, `myco-win11`, VM lock | 10 live restores of a fresh live snapshot spaced ≥ 60 s apart: time to first SSH and first screenshot, whether the `resuming` wedge returns at that spacing, guest clock offset after each | whether W2 is usable at all on UTM; the restored arm of Q4's pairs |
| **J2** | Mac, colima or another Linux VM with nested virtualization | whether `/dev/kvm` appears; then Firecracker cold boot (L2) and snapshot restore (L3) of the fleet desktop: time to painted Calc, and proportional RSS per clone at K = 1, 2, 4, 8 | L2 vs L3 |
| **J3** | Linux fleet host (later) | a Windows guest as a RAM template (W1): time to first screenshot, dirty RAM per clone after 60 s idle and after one C1-style task | whether W1 is worth Q4's effort |
| **J4** (VM job) | Mac, `myco-win11`, VM lock | after one cold boot, guest CPU and process list at 0, 5, 15 and 30 min idle | the warm-pool maximum age (§4), and Q4's settle time |

## 8. Proposals for Tiffany (not decisions)

These would change what Myco builds, so they are proposals only:

1. **W1 on a Linux KVM host** is the only candidate for ~1 s Windows desktops. It needs rule C
   to change for at least some rows, and that needs Q4's test to pass and a lead ruling. Until
   then, Windows stays on W4 (+ L3).
2. **If Linux desktops need their own kernel**, try a microVM cold boot (L2) before any memory
   snapshot (L3).
3. **macOS guests:** no work proposed; the two-guest cap and seconds-scale restore make them a
   poor fit for K-parallel trials.

## 9. Method and limits

- Repo evidence was read at `fa0846ca`. External repos were shallow-cloned read-only at the
  commits named at the top; no code from them was run.
- **Hosts the network proxy refused (curl, `CONNECT tunnel failed, response 403`):** `www.qemu.org`,
  `learn.microsoft.com`, `www.gnu.org`, `openzfs.github.io`, `btrfs.readthedocs.io`, and
  `arxiv.org` (the proxy reported `arxiv.org:443 — connect_rejected, HTTP 403`). I did not retry
  them or route around them. Claims from those sources come from WebSearch result summaries and
  are labelled UNVERIFIED; the arXiv numbers in §5 are therefore not quoted from the latest
  version's page text, as the brief requires, and stay UNVERIFIED until someone with access
  checks them. On 2026-12-01 `docs.redhat.com` was also refused (`CONNECT tunnel failed, response
  403`, one attempt), so the RHEL 10 claim stays UNVERIFIED.
- One Apple developer-forum page answered with a bot check; its content is from a search
  summary and marked UNVERIFIED.
- Apple's Virtualization reference pages were read in full through developer.apple.com's
  documentation JSON.
- **Second read (2026-11-29):** every in-repo locator in §2–§6 and every Firecracker, OSWorld,
  WindowsAgentArena and E2B locator was re-read at the named commits. Two locators were
  corrected (Firecracker's VMM-overhead lines, and the per-boot table in the TIF-98 summary);
  no claim changed.
- **Third read (2026-11-30):** Q1's PR #949 had opened, so the baselines were reconciled against
  its table (§0); none changed. The QEMU claims in §3, §5.1 and W1, first taken from search
  summaries, were re-read in QEMU's primary source tree at `qemu-project/qemu@9751c623` on
  gitlab.com (the commit Q1 cites). All held. The in-repo locators spot-checked again at
  `fa0846ca` (`docs/eval-runbook.md:60, 65, 303`, `results.md:35, 38`, `m1-state.md:576, 810`,
  `tif-98…/README.md:67-68`, `scripts/reset-trial-vm.sh:12-15`) still read as cited.
- **Fourth read (2026-12-01):** #949's head had moved from `a322815e` to `b4ab57b1`. Its diff
  touches only Q1's wording, citations and trial-total arithmetic; every baseline in §0 is
  unchanged, and §0's Q1 line locators now point at `b4ab57b1`.
- **Fifth read (2026-12-01, after verifier round 1):** every claim first taken from a search
  summary was either re-read in primary text at the source's latest head, or relabelled
  UNVERIFIED. Re-read and now quoted: Cloud Hypervisor at `35bbc3fe` (its snapshot claim was
  wrong: snapshot/restore *is* guaranteed from the previous two major releases since v54, and
  §5.1 now quotes that), and `clonefile(2)` in Apple's XNU source at `f6217f89` (the word
  "instant" was dropped: the man page gives no time). Relabelled UNVERIFIED: RHEL 10, Hyper-V,
  Windows Sandbox, the two-macOS-guest limit, and the page-fault claims in W1 and L3 (the same
  papers §5 already marked UNVERIFIED). The W2 memory-size claim had no source and now says so.
  #949 was still open at `b4ab57b1`, so §0 is unchanged.

## Sources

**Our measurements (this repo at `fa0846ca`)**
- #741 comment 7224699841, the speed plan: pilot reset phases, C1 episode times, L3, L7, L9.
- `docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:11-19, 40, 50-54, 67-68`: cold vs fast boots.
- `docs/research/experiments/fleet-first-numbers-2026-11-27/results.md:31, 35, 38, 39, 60, 63, 95-102`: Linux fleet.
- `docs/eval-runbook.md:60, 65, 303-312, 384-403`: VM size, live snapshot, cold-boot rule, the UTM wedge.
- `docs/coordination/m1-state.md:576, 627, 787, 809-818`: live-reset times and the wedge log.
- `scripts/reset-trial-vm.sh:4-15`: why the reset is disk-only.
- `docs/research/runtime-prior-art.md:320-334`: cua `cua-vmm` golden-snapshot design.

**Code (external)**
- OSWorld: https://github.com/xlang-ai/OSWorld/tree/98c0c7082d428ab7c713446b7e740b9c502374d9 (files and lines in §6).
- WindowsAgentArena: https://github.com/microsoft/WindowsAgentArena/tree/eb220c4dcf64babefc1bfc287edda91ab04132ed (files and lines in §6).
- Firecracker: https://github.com/firecracker-microvm/firecracker/tree/e9783a0434caff3137159bc7206c76c8b06057d9 — `docs/snapshotting/snapshot-support.md:84-92, 115-119, 126-143 (cgroups `:128-129`, network `:132-133`), 152-154, 529-532, 608-617`; `docs/design.md:47`; `SPECIFICATION.md:27-32, 37-40`.
- E2B infra: https://github.com/e2b-dev/infra/tree/75d4fae5065c4a0ebf3a2c4dfeb28f79d8fd9d99 — `docs/ARCHITECTURE.md:13, 21-26`; `packages/orchestrator/pkg/sandbox/fc/client.go:83-119`.
- Cloud Hypervisor: https://github.com/cloud-hypervisor/cloud-hypervisor/tree/35bbc3feff479e4b5457ed72d557f7d76d65ec93 — `README.md:281-283`; `docs/live_migration.md:396-403`; `docs/snapshot_restore.md:3-9`; `release-notes.md:4175, 4184-4189`; `docs/windows.md:8, 14, 155, 228`.

**Vendor documentation**
- Apple, `saveMachineStateTo(url:completionHandler:)`, Discussion: https://developer.apple.com/documentation/virtualization/vzvirtualmachine/savemachinestateto(url:completionhandler:)
- Apple, `restoreMachineStateFrom(url:completionHandler:)`, Discussion: https://developer.apple.com/documentation/virtualization/vzvirtualmachine/restoremachinestatefrom(url:completionhandler:)
- Apple, `validateSaveRestoreSupport()`, Discussion: https://developer.apple.com/documentation/virtualization/vzvirtualmachineconfiguration/validatesaverestoresupport()
- Apple, `isNestedVirtualizationSupported`, Discussion ("Mac with the M3 chip, and later"): https://developer.apple.com/documentation/virtualization/vzgenericplatformconfiguration/isnestedvirtualizationsupported
- Apple, `clonefile(2)` man page in the XNU source: https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/man/man2/clonefile.2 — lines 24, 48-51, 80
- QEMU, Disk Images, "VM snapshots": https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/images.rst — lines 41-45, 63-66, 77-83
- QEMU, VM templating: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/vm-templating.rst — lines 6-7, 22-31, 39-74, 85-113
- QEMU, `qemu-img create` with a backing file: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/tools/qemu-img.rst — lines 480-483

**Sibling memo**
- Q1 (#896), PR #949 at `b4ab57b1`: https://github.com/kodingcills/Myco/blob/b4ab57b1d7804d1f396e93e597a7c4c916854460/docs/research/fast-desktops/q1-boot-time-floor.md — lines 15, 67-68, 81, 97-98, 144, 146, 224-225, 240-245, 275, 278, 288, 308

**Vendor documentation (search summary only; every claim from these is UNVERIFIED)**
- Red Hat, RHEL 10, "Saving and restoring virtual machine state by using snapshots": https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/10/html/configuring_and_managing_windows_virtual_machines/saving-and-restoring-virtual-machine-state-by-using-snapshots (search summary only)
- Microsoft, "Using checkpoints to revert virtual machines to a previous state": https://learn.microsoft.com/virtualization/hyper-v-on-windows/user-guide/checkpoints (search summary only)
- Microsoft, "Windows Sandbox architecture": https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-architecture (search summary only)

**Secondary and forum sources (UNVERIFIED as noted)**
- Apple developer forums, "Any way to speed up saveMachineStateTo and restoreMachineStateFrom": https://developer.apple.com/forums/thread/828750
- Two-macOS-guest limit: https://eclecticlight.co/2022/08/04/virtualisation-on-apple-silicon-macs-8-how-apple-limits-vms/ and https://developer.apple.com/forums/thread/729580
- UTM snapshots on the Apple backend: https://github.com/utmapp/UTM/issues/5484

**Peer-reviewed (numbers UNVERIFIED against page text; §9)**
- Agache et al., "Firecracker: Lightweight Virtualization for Serverless Applications", NSDI 2020: https://www.usenix.org/conference/nsdi20/presentation/agache
- Ustiugov et al., "Benchmarking, Analysis, and Optimization of Serverless Function Snapshots" (REAP), ASPLOS 2021: https://arxiv.org/abs/2101.09355 (abstract)
- Ao et al., "FaaSnap: FaaS Made Fast Using Snapshot-based VMs", EuroSys 2022: https://www.sysnet.ucsd.edu/~voelker/pubs/faasnap-eurosys22.pdf (abstract)
- Du et al., "Catalyzer: Sub-millisecond Startup for Serverless Computing with Initialization-less Booting", ASPLOS 2020: https://ipads.se.sjtu.edu.cn/zh/publications/DuASPLOS20.pdf (not used for any number here)

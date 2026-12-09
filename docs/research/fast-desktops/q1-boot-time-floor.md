# Fast desktops Q1: where boot time goes, and the floor

Research memo for #896 (question 1 of 5 under #895). Tier 0. Read-only analysis: no VM,
container, image pull, paid API or model call was used to write it.

**The short answer.**
- **Windows, as R1 runs it today:** a pilot trial takes a median 255 s. About 130-150 s of that
  is Windows cold-booting, and about 92 s is redeploying the agent and seeding the document.
- **Windows floor, cold-boot rule kept:** about 140-165 s per trial plus agent time [arith,
  §4 "trial total"]. The boot is the floor, and baking the agent in (#753) is the only big cut
  left.
- **Windows floor, with a RAM-state restore:** we have measured about 8 s. That breaks the
  cold-reset rule, it wedged UTM under rapid cycling, and it needs a lead ruling and a Q4
  fidelity pass.
- **No source or measurement supports about 1 s for a fresh Windows desktop.**
- **Linux:** a fresh container paints Calc in a median 1.09 s on the fleet (idle desktops).
  Sub-second is plausible from a microVM snapshot restore, but nobody has measured it here.
- **No committed row carries #765's per-phase fields yet.** The Windows numbers below come
  from the speed plan's derived breakdown and from committed reset logs and C1 rows.

## 0. Conventions

- **Repo citations** are `path:line` at commit **`516613f7`** (origin/main when this was
  written, `516613f7aa5b4a32f8a8b230741f933a07f8f087`).
- **The speed plan** is #741 comment 7224699841,
  <https://github.com/kodingcills/Myco/pull/741#issuecomment-7224699841>, section "(a)
  Measured time per trial". It read a run directory that is **not committed** (`runs/r1-pilot-20261127b`
  in a local worktree). Its pilot numbers are quoted as the plan reports them and cannot be
  re-derived from the repo.
- **Three kinds of claim, kept apart:**
  - **[ours]**: our own measurements, from committed data or the speed plan.
  - **[vendor]**: project or vendor documentation (Firecracker, QEMU, Apple). These are claims,
    not independent measurements.
  - **[paper]**: peer-reviewed results.
- **[arith]** marks arithmetic on measured numbers: a projection, not a measurement.
- **UNVERIFIED** marks anything I could not check against a primary source in this session.
- **Hosts the session proxy refused (HTTP 403 on CONNECT):** `www.usenix.org`, `arxiv.org`,
  `www.qemu.org` and `learn.microsoft.com`. So:
  - every **[paper]** claim below is UNVERIFIED;
  - QEMU is cited from its upstream source tree (`gitlab.com/qemu-project/qemu`), which holds
    the documentation sources;
  - no Microsoft documentation is cited.

## 1. Follow-up 1: per-phase seconds today

### 1.1 What committed data exists

- **#765 is merged.** It adds `resetMs`, `deployMs`, `openMs`, `seedMs`, `agentMs`, `modelMs`,
  `captureMs`, `postStopGateMs`, `startWaitMs` and `startSpacingMs` to the pilot arm row:
  - the field list: `src/pilot/phase-timing.ts:5-16, 24-45`;
  - the VM-step laps: `src/pilot/vm-capture.ts:303, 314, 321, 372`.
- **No committed real row carries these fields.** `git grep` at `516613f7` finds `"deployMs"`,
  `"seedMs"`, `"agentMs"`, `"modelMs"`, `"postStopGateMs"` and `"startSpacingMs"` in no
  non-TypeScript file. The only committed rows with a reset time are the C1 screenshot-arm rows
  (`resetMs`, `elapsedMs`), which predate #765. **[ours]**
- **So, as #896 asks, the table uses the speed plan's measured breakdown.** I re-derived the C1
  figures from the committed rows. The Windows reset is split using committed reset logs and
  the runbook.

### 1.2 Windows trial VM (UTM/QEMU on the Mac, 6 GiB / 6 vCPU guest)

**R1 pilot, 5 decided trials (speed plan, table "Windows trial VM, R1 pilot") [ours]:**

| phase | median (range) | how the plan derived it |
|---|---|---|
| trial wall | 255.0 s (234.3-264.8) | `armRow.cost.wallClockS` |
| reset | 158 s (140-161), 62% | `reset-trial-vm: timing … total=` log lines |
| inside the reset | stop 0-1, restore 2-3, start 3, **ready 131-149**, egress 0-1, clock 3-4 s | same log lines |
| deploy + open + seed | ~92 s (85-97), 36% | pre-agent time minus reset, from mtimes (±1 s) |
| agent (model) | 5.3 s (5.03-8.53), 2% | `transcript.json` `duration_ms` (`duration_api_ms`) |
| post (capture, gate, ledger) | ~1.4 s | wall minus pre-agent minus agent |
| start-spacing wait | 0 s | each trial took more than the 90 s `interTrialDelayS` |

The plan flags the pilot's agent phase as **not representative**. The agent ran with
`--tools ""` and all 5 trials ended `not-done`.

**C1 screenshot arm, 29 scored rows. I re-derived these from the committed rows [ours]:**
- `resetMs`: median **182.8 s**, range 22.2-235.1 s, from
  `docs/research/experiments/c1-arm-002/rows/*.json`. It matches
  `docs/research/experiments/c1-arm-002/FINAL.md:70`.
- `elapsedMs` (agent episode): median **69.0 s**, range 18.9-197.4 s.
- Row 19's 22.2 s reset (`progress-snapshot.log:359`) sits far below the cold-boot range, and it
  predates the boot-class guard. I read it as a probable fast boot (see §1.3), but that is an
  inference: UNVERIFIED.

**Where the reset goes (`clean-base`, 2026-11-25, `docs/eval-runbook.md:338-343`) [ours]:**

| reset sub-phase | typical | note |
|---|---|---|
| stop + restore + start | ~6 s | UTM AppleScript; "restore is a qcow2 internal-snapshot apply" (`:340`) |
| boot to first SSH answer | 139-183 s | "A plain in-guest reboot with no restore is just as slow, so the restore is not the cost" (`:341`) |
| stability probes | 29-54 s | 3 SSH answers whose starts are at least 5 s apart (`:295-296`); slow because the guest is busy |
| clock resync | 6-18 s | one more SSH round trip |

- **Why the boot is slow:** the guest spends 264-314 guest CPU-seconds before SSH answers
  (`docs/eval-runbook.md:345-350`).
- **Cold-boot span across 25 boots:** 122-169 s to the first SSH answer, at 272-312 s of guest CPU
  (`docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:65-68`). **[ours]**
- **Quiet 5-run acceptance:** 143, 134, 145, 152 and 139 s
  (`docs/coordination/m1-state.md:851-860`). **[ours]**
- **Per base:**
  - `trial-base-v2`: reset median 157 s (140-163), first SSH median 136 s
    (`docs/eval-runbook.md:537-541`);
  - `clean-base`: 213 s median (185-254) under load (`docs/eval-runbook.md:334-335`);
  - `trial-base-v4`, the current default: no reset bench yet. Its build's cold boot reached the
    first SSH answer after 132 s (`docs/eval-runbook.md:332-334, 499-500, 508-509`). **[ours]**

**Deploy [ours]:**
- About 100 s per trial when the base predates the agent (`docs/baseline/screenshot-agent.md:600`).
- `trial-base-v4` still holds no `myco-agent`, so every reset redeploys it
  (`docs/benchmark/pilot-runbook.md:21`; `src/pilot/vm-capture.ts:304-313`).
- One deploy took 20 s, right after the 6 GB change (`docs/coordination/m1-state.md:1218`). That
  log line also records a 25 s "cold reset", which predates the boot-class guard. It was probably
  a fast boot, which would also make the deploy faster. UNVERIFIED.

### 1.3 A Windows data point that matters for the floor: the "fast" boot

- **What happens:** right after a UTM configuration write, the same restored disk boots to the
  first SSH answer in **13-19 s** (4-23 s guest CPU), against 122-169 s for a cold boot. This was
  seen in 12 fast boots against 25 cold ones
  (`docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:11-20, 65-68`). **[ours]**
- **Windows' own boot profile:**
  - BootTime **17,839 ms** fast vs **134,431 ms** cold;
  - session-manager init 1,254 vs 52,277 ms;
  - driver init 91 vs 14,265 ms.

  (`README.md:36-44`) **[ours]**
- **It is a different guest state, not a resume:** QEMU CPU four minutes after ready was 70 s
  fast vs 471 s cold (`README.md:50-52`). The mechanism is not identified (`README.md:54-57`).
- **The reset now refuses it:** a fast boot gets one more cold cycle
  (`docs/eval-runbook.md:303-310`).
- **What it tells us:** most of the 130 s is Windows boot-time work tied to host-side state, not
  disk I/O or the restore itself. It is a lead for Q2/Q3. It is not a technique to adopt.

### 1.4 Linux fleet (fresh container per desktop; idle, no agent trials yet)

From `docs/research/experiments/fleet-first-numbers-2026-11-27/results.md`, measured on colima
with 2 CPU / 4 GiB (`:29`). **[ours]**

| phase | median (max) | source |
|---|---|---|
| container start → X server accepts | 0.10 s (0.10), VM clock | `:33` |
| → Calc window with seed.csv mapped | 0.59 s (0.70) VM clock; 0.88 s (0.97) host-observed | `:34` |
| → Calc painted | **1.09 s (1.21)** | `:35` |
| deploy | none (no agent deploy step in this image) | `:37` |
| RAM per idle desktop | 87.1 MiB | `:38` |
| concurrent desktops | K = 28, 0 failures | `:39` |

**Caveats (`:107` and the speed plan):**
- every start ran with the image layers in page cache;
- #741's GTK3, a11y and controller image is not measured;
- agent steps, gate and teardown are not measured.

**OSWorld's runner adds fixed sleeps:**
- `time.sleep(60)` after `env.reset` and `time.sleep(20)` before `env.evaluate()` in
  `run_single_example`:
  <https://github.com/xlang-ai/OSWorld/blob/98c0c7082d428ab7c713446b7e740b9c502374d9/lib_run_single.py#L27>
  and `#L65`. **[vendor]** (upstream code).
- WindowsAgentArena's `run_single_example` has **no** fixed post-reset sleep. It only sleeps 5 s
  when an observation is `None`:
  <https://github.com/microsoft/WindowsAgentArena/blob/eb220c4dcf64babefc1bfc287edda91ab04132ed/src/win-arena-container/client/lib_run_single.py#L18-L37>.
  **[vendor]**
- I did not trace WAA's `env.reset` internals, so waits inside it are UNVERIFIED.

### 1.5 Queued VM jobs that would fill the gaps (not run)

All of these run on the Mac's Windows VM, under the VM lock, one at a time, by the coordinator.
None of them makes a model call or spends money.

| job | command (as documented) | fills | source |
|---|---|---|---|
| **J1** reset bench on the current default | `MYCO_BENCH_SNAPSHOT=trial-base-v4 scripts/reset-bench.sh reset 5 out.jsonl q1-v4` | `trial-base-v4` reset phases and boot class (no bench exists) | `scripts/reset-bench.sh:5-11`; `docs/eval-runbook.md:357-362, 508-509` |
| **J2** reset → deploy → `session_info` cycles | `MYCO_BENCH_SNAPSHOT=trial-base-v4 scripts/reset-bench.sh cycle 5 out.jsonl q1-v4-cycle` (needs `MYCO_TOKEN_OUT`, runbook §4) | a directly timed deploy, replacing the ~92 s / ~100 s derived figures | `scripts/reset-bench.sh:10-11` |
| **J3** Windows boot profile after one J1 cold reset | `scripts/guest-boot-profile.sh` (read-only) | the ~130 s boot split into Windows phases (Smss, drivers, Explorer) on `trial-base-v4` | `docs/eval-runbook.md:349-350` |
| **J4** pilot VM path with a no-model agent | needs a driver that pairs the real VM step with the fake transport. Today's dry run has no VM (`src/pilot/dry-run.ts:1-6`). **Follow-up, not available now.** | `openMs` and `seedMs` (the Calc open and HCU check), which no committed data splits from deploy | `src/pilot/phase-timing.ts:8-10` |

- **Real `agentMs` and `modelMs`:** these need a live trial. Under CLAUDE.md §7 that means a
  public OSWorld or WAA subset, never fc-v1. Assigning that is not Q1's call.
- **A RAM-state restore timing** is deliberately not queued. The live path wedged UTM
  (`docs/eval-runbook.md:384-400`), and recovery is GUI-only. Q3 should decide whether it is ever
  safe to try.

## 2. Follow-up 2: what can be skipped or moved out of the per-trial path

### 2.1 Bake the agent into the trial base (#753)

- Removes the ~92-100 s deploy. A per-trial fresh token, `ping` and sha256 check stay.
- The time those take is not measured (J2 and J4 would show it).
- It keeps the cold-reset rule.
- **The largest cut available under today's rules [arith]:** 92 of 255 s is 36%.

### 2.2 Readiness instead of fixed sleeps (#752)

- **Fleet / OSWorld:** this drops up to 80 s per task, because Calc paints in about 1 s. The
  pre-grade wait has to become a save-stability probe, never nothing (#752 scope).
- **Windows pilot:** it already waits on readiness: guest CPU, then 3 SSH probes whose starts
  are at least 5 s apart (`docs/eval-runbook.md:294-296`).
- **Its built-in minimum is 10 s [arith]:** three starts at least 5 s apart. The measured 29-54 s
  comes from a busy guest, not from a fixed sleep.
- **The pacing wait (`interTrialDelayS` 90 s)** costs nothing today
  (`benchmark/pilot/r1/config.json:39`; `src/pilot/runner.ts:23-24, 896`). It starts to bind as
  soon as a trial is shorter than 90 s, for example after §2.1 or on the fleet.

### 2.3 Pre-seeded files

- **Windows:** the seed is a 4.9 KB CSV (speed plan, L4). Copying it is not the cost. The Calc
  open and the HCU check inside `seedMs` are not measured (J4).
- **Pre-opening the document in the snapshot** needs one snapshot per task. With disk-only cold
  restores it saves nothing, because the boot still runs and Calc would have to reopen.
- **Fleet / OSWorld:** the task's seed files come from Hugging Face on every run. Caching them
  (speed plan L4) has no timing data, and it is blocked on the `asset-license` ruling.

### 2.4 Warm pool

- **Windows:** a pool does not fit. A second 6 GiB guest does not fit on the Mac
  (`docs/research/experiments/fleet-first-numbers-2026-11-27/results.md:39`;
  `docs/coordination/m1-state.md:427`). **[ours]**
- **Fleet:** a pool of fresh, never-reused containers would hide the 1.09 s start. The payoff is
  small unless the driven readiness turns out much slower (speed plan, L7).

### 2.5 RAM-state restore instead of a cold boot

- **What it would cut:** the boot, the probes and most of the reset.
- **Measured:** `reset.sh live` took 8.3-8.6 s over 3 resets, and 42-58 s under load
  (`docs/eval-runbook.md:381-382`). The script header says "~7 s"
  (`scripts/reset-trial-vm.sh:12-14`). **[ours]**
- **Blocked for three reasons:**
  - it wedged UTM in `resuming` after 2-3 rapid cycles (`scripts/reset-trial-vm.sh:5-10`;
    `docs/eval-runbook.md:384-400`);
  - it breaks the cold-reset rule (`docs/eval-runbook.md:303-310`);
  - restored-desktop results are not R1 evidence unless the Q4 fidelity test passes and the
    lead rules (#895, "Constraints").
- **This is the only technique with measured Windows numbers under 10 s.**

## 3. Follow-up 3: the floor, Windows vs Linux

### 3.1 Windows

**Which hypervisors can run a Windows guest:**
- **Apple Virtualization framework:** no. It runs "macOS and Linux-based operating systems"
  (<https://developer.apple.com/documentation/virtualization.md>, line 24). So its macOS 14
  save/restore API cannot reach our Windows guest. **[vendor]**
- **Firecracker:** no. It "supports Linux host and guest operating systems as well as OSv guests"
  (<https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/FAQ.md>,
  "What operating systems are supported by Firecracker?", lines 78-83). Its VMM "uses the Linux
  Kernel Virtual Machine (KVM) to create and run microVMs" (`README.md:23-24` at the same
  commit). The only other mode is a guest run "as a Nitro Sandbox, isolated by the AWS Nitro
  System instead of KVM" (`README.md:25-26`), which is launched from inside an Amazon EC2
  instance (Firecracker's `docs/nitro-sandboxes/README.md:3-4`, same commit). That is neither this Mac nor within #895's
  no-spend rule, so it is out of scope here. **[vendor]**
- **QEMU (which UTM uses here):** yes. QEMU offers two RAM-state paths. **[vendor]**
  - `savevm`/`loadvm` internal VM snapshots. They hold "CPU state, RAM, device state and the
    content of all the writable disks". The VM state is stored inside the first writable qcow2
    image ([`docs/system/images.rst` L41-L45, L63-L70](https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/images.rst#L41-70);
    [`hmp-commands.hx` L352-L359, L372-L376](https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/hmp-commands.hx#L352-376)).
    Known limitations: removable devices, and "incomplete snapshot support" in some drivers,
    "in particular USB" (`images.rst` L77-L83).
  - Migration to a file and back: `-incoming file:filename[,offset=…]`
    ([`qemu-options.hx` L5487-L5489](https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/qemu-options.hx#L5487-5489)).
    Optionally with `mapped-ram` and `multifd`, which put pages "at fixed offsets" in the
    file (L16) and allow O_DIRECT. The docs call mapped-ram best for non-live snapshots of large-RAM VMs
    ([`docs/devel/migration/mapped-ram.rst` L4-L19, L35-L36, L51-L56, L73-L76](https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/devel/migration/mapped-ram.rst#L4-76)).
  - Disk-only alternatives: **internal** qcow2 snapshots, which is today's reset (`docs/eval-runbook.md:340`),
    and **external** snapshots, an overlay on a `backing_file`, the "File name of a base image"
    ([`qemu-block-drivers.rst.inc` L53-L55](https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/qemu-block-drivers.rst.inc#L53-55);
    [`docs/interop/live-block-operations.rst` L47-L63](https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/interop/live-block-operations.rst#L47-63)).
    Either way the restore is already about 2-3 s here. The boot is the cost.

**Fastest credible fresh Windows desktop, by assumption:**

| path | time | what it assumes | kind |
|---|---|---|---|
| cold boot, cold rule kept (today) | reset ~140-165 s; first SSH 122-169 s | disk-only restore + full cold boot on this Mac. No technique in scope beats the boot | [ours] |
| "fast" boot on the same disk | first SSH 13-19 s; reset 25-34 s (25-27 s: `tif-98-fast-reset-2026-11-26/README.md:18-20`; 27-34 s: `tif-98-trial-base-v2-2026-11-26-run2/README.md:58`) | a UTM config write first. Different guest state, mechanism unknown, refused by the guard | [ours] |
| RAM-state restore via UTM's live path | 8.3-8.6 s (42-58 s under load) | rule C relaxed by the lead; Q4 fidelity pass; the UTM wedge solved (Q3); clock, entropy and identity fixed after restore (Q3) | [ours] |
| RAM-state restore on Linux/KVM with lazy page loading | **not measured; no source verified** | a Linux KVM host (not this Mac), Windows guest state restored lazily. Sub-second would rest on Linux-guest serverless results only | UNVERIFIED |

**Verdict:** the credible Windows floor is **about 8 s**, and only with RAM-state restore and its
three preconditions. Under today's cold rule, the floor is the cold boot (122-169 s to the first
SSH answer over 25 boots on this Mac), which puts a trial at about 140-165 s plus agent once
#753 removes the deploy [arith, §4 "trial total"]. "About 1 s" for Windows has no support in our data or in any source I could verify.

### 3.2 Linux

| path | time | what it assumes | kind |
|---|---|---|---|
| fresh container (fleet today) | **1.09 s** median to Calc painted (1.21 max) | container isolation, not a VM; warm image cache; idle desktop; plain X11 image | [ours] |
| Firecracker cold boot + same desktop userspace | ≤125 ms to guest `/sbin/init`, plus about 1 s of desktop start ≈ **1.1-1.2 s** | the vendor's ≤125 ms is for a "minimal kernel and root file system" with the serial console disabled ([`SPECIFICATION.md` L37-L42](https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/SPECIFICATION.md#L37-L42)); VMM start 6-60 ms wall, about 12 ms typical (`L13-L17`); a desktop rootfs is bigger; KVM host | [vendor] + [arith] |
| Firecracker snapshot restore (desktop already up) | **no vendor figure** | the memory file is `MAP_PRIVATE`-mapped and loaded on demand, "very fast snapshot loading times" ([`snapshot-support.md` L83-L91](https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/docs/snapshotting/snapshot-support.md#L83-L91)); "performance depends on the memory size, vCPU count and emulated devices count" (`L115-L119`); high latency on cgroups v1 (`L128-L131`); the clock must be fixed after resume (`L529-L534`); duplicate identity and entropy across clones (`L608-L618`) | [vendor] |
| restore cost penalties from page faults | REAP (ASPLOS'21, arXiv:2101.09355, <https://arxiv.org/abs/2101.09355>; arXiv version not checked): a snapshot-started function is slower because of page faults, and prefetching the recorded working set cuts cold starts by an average 3.7× | UNVERIFIED: arxiv.org was refused, so these figures come from a search-result summary, not the page text | [paper] UNVERIFIED |
| Firecracker NSDI'20 boot and density | (not quoted) | UNVERIFIED: usenix.org was refused | [paper] UNVERIFIED |
| Apple Virtualization save/restore (Linux guest on the Mac) | **no vendor figure** | macOS 14+. Save works only on a paused VM; restore works only into a stopped VM and leaves it paused; the configuration must pass `validateSaveRestoreSupport()` ([save](https://developer.apple.com/documentation/virtualization/vzvirtualmachine/savemachinestateto(url:completionhandler:).md) L46-L50; [restore](https://developer.apple.com/documentation/virtualization/vzvirtualmachine/restoremachinestatefrom(url:completionhandler:).md) L44-L56; [validate](https://developer.apple.com/documentation/virtualization/vzvirtualmachineconfiguration/validatesaverestoresupport().md) L30-L35) | [vendor] |

**Verdict:** the credible Linux floor today is **about 1 s**, measured, for a fresh container.
A VM-isolated desktop is projected at about 1.1-1.2 s cold under Firecracker [arith on a vendor
claim]. Below 1 s needs a snapshot restore, which has no measured figure here, and none from a
source I could verify.

## 4. Answer wanted: seconds-per-phase baseline table

The Windows trial VM path (R1 pilot). "Today" is the speed plan's median unless a row says
otherwise. All targets are projections.

| phase | today (measured, with source) | skippable? | target | technique | what the target assumes |
|---|---|---|---|---|---|
| start-spacing wait | 0 s (plan; `config.json:39` = 90 s spacing) | yes, when it binds | 0 s | per-worker or trial-length spacing | rate limits allow; binds once a trial is under 90 s |
| reset: stop + restore + start | 5-7 s (plan: 0-1 + 2-3 + 3); ~6 s (`eval-runbook.md:340`) | no | ~6 s | none (qcow2 apply is already the floor) | disk-only restore |
| reset: boot to first SSH | 122-169 s over 25 cold boots (`tif-98-fast-reset…/README.md:65-68`); `trial-base-v4` build boot 132 s | only by a RAM-state restore | **cold rule kept: unchanged (~130 s).** RAM restore: 0 s (inside ~8 s) | RAM-state restore (QEMU `loadvm` / `-incoming file:`) | lead relaxes rule C; Q4 passes; UTM wedge solved (Q3) |
| reset: stability probes | 29-54 s (`eval-runbook.md:342`); pilot "ready" 131-149 s includes boot + probes | partly | ≥10 s design minimum [arith] | already readiness-based; a quieter guest | guest not CPU-busy after boot (today it is: `eval-runbook.md:345-348`) |
| reset: egress check | 0-1 s (plan) | no | <1 s | none | — |
| reset: clock resync | 3-4 s (plan); 6-18 s on `clean-base` | no (more needed after a RAM restore) | ~3 s | none | one SSH round trip |
| deploy agent | ~92 s deploy+open+seed (plan, derived ±1 s); ~100 s (`screenshot-agent.md:600`) | **yes** | a few s (token + `ping` + sha check; unmeasured) | bake the agent into the base (#753) | base built from cold boots; sha check; a mismatch is a harness fault |
| open channel + seed + Calc open + HCU check | inside the ~92 s; **not split** (J4) | partly | unmeasured | small seed is already cheap; pre-open only with per-task RAM snapshots | J4 measures it first |
| fixed sleeps (OSWorld runner, fleet path only) | 60 s + 20 s (`lib_run_single.py` L27, L65); 0 s on the Windows pilot and in WAA's `run_single_example` | **yes** | ~1 s readiness + N s save-stability | readiness and save-stability probes (#752) | parity MATCH; a late save becomes a harness fault, not an agent failure |
| agent (model) | 5.3 s pilot (not representative); C1 episode 69.0 s median (committed rows) | no (it is the work) | unchanged | out of Q1 scope | — |
| post (capture, gate, ledger) | ~1.4 s (plan, derived) | no | ~1.4 s | none | — |
| **trial total** | **255 s** pilot median | — | **cold rule kept: about 140-165 s + agent [arith]:** reset 140-163 s (pilot 140-161, `trial-base-v2` 140-163 at `eval-runbook.md:537-541`) + post ~1.4 s = 141.4-164.4 s, plus the unmeasured token, `ping`, sha check and seed. **RAM restore: ~8 s + seed + agent [arith]** | #753, then a lead decision on RAM restore | the rows above |

Linux fleet, for comparison: a fresh container to Calc painted takes **1.09 s** median
(`fleet-first-numbers-2026-11-27/results.md:35`). Deploy is 0. The OSWorld runner adds 80 s of
fixed sleep that #752 would replace. Agent, a11y readiness and teardown are not measured. Floor:
about 1 s measured. Sub-second needs a snapshot restore, unmeasured.

## 5. Notes for the sibling questions (no scope decided here)

- **Q2:** on Windows only QEMU-family RAM restore is on the table, since Apple Virtualization and
  Firecracker do not run Windows. On Linux the open question is restore vs fresh container, at
  about 1 s.
- **Q3:**
  - the UTM wedge on the live path;
  - the "fast" boot state difference (§1.3);
  - the clock and the clone-uniqueness points in Firecracker's snapshot docs (`L529-L534`,
    `L608-L618`);
  - QEMU's USB snapshot limitation (`images.rst` L77-L83).
- **Q4:** any RAM-restore target in the table holds only if the fidelity test passes and the
  lead rules (#895).
- **Follow-up for the coordinator (not filed by this session):** a no-model pilot driver that
  pairs the real VM step with a fake transport, so J4 can measure `openMs` and `seedMs`.

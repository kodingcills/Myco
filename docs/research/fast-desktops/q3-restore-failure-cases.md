# Fast desktops Q3: what breaks when a desktop comes from a restored snapshot

Research memo for #898, question 3 of 5 under #895. Tier 0, docs only.

**Status:** research only. No VM, container, model or paid service was run to write it. Every
claim carries one of these labels:

| label | meaning |
|---|---|
| **[M]** | our own measurement or observation, already committed in this repo (cited as `path:line` at commit `516613f7`) |
| **[V]** | a vendor's or project's own documentation, code or code comment |
| **[P]** | a peer-reviewed paper |
| **[B]** | a public bug report, mailing-list post or forum thread (not documentation) |
| **[I]** | my inference from the cited facts, not a measurement |
| **UNVERIFIED** | I could not check it against the primary text (the reason is given) |

External sources read in full, at fixed commits:
Firecracker `firecracker-microvm/firecracker@e9783a04` (2026-11-27) and QEMU
`qemu-project/qemu@9751c623` (2026-11-25, from gitlab.com). Both were cloned read-only; no code
from them was run.

Technique names (W1, W2, L1, L3 and so on) are the ones Q2 uses in its memo, PR #916
(`docs/research/fast-desktops/q2-techniques.md`, open, not merged). Q1 (#896) owns the baseline
boot-time table (PR #949); no boot time here depends on it.

## 1. Answer in one paragraph

**On our stack, a desktop restored from a memory snapshot is a different machine from a
cold-booted one in at least four ways that matter, and two of them have no clean fix today.**
(1) Its **clock** is the snapshot's clock, and nothing in the guest corrects it, because Windows
Time is stopped and the guest has no network **[M]**. That one is easy to fix and test.
(2) Every clone **shares its randomness and its one-time identifiers**. Firecracker calls
resuming one state more than once insecure **[V]**. The standard signal that tells a guest to
reseed, the VM Generation ID, is an **x86-only device in QEMU**, so our ARM64 Windows guest
cannot receive it **[V]**. (3) Its **network connections, windows, caches and background work**
are frozen at the snapshot instant, not at a fresh boot. (4) Agents can tell, or learn from, all
of the above: the first screenshot, the warm file cache and the clock are identical in every
clone. Today's R1 path (disk-only restore, then a cold boot) avoids almost all of this. The
cases that still apply to it are the stale clock (already resynced), a boot that skips its work
(already detected) and leftover files in the snapshot. The 27-row checklist in §2 gives each
case a fix and a test; §4 specifies the tests; §5 lists the VM jobs that would measure them.

## 2. The failure-case checklist (the answer wanted)

**How to read the likelihood columns.** "Windows" is our only Windows guest: Windows 11 Pro
ARM64 under UTM's QEMU with HVF on the Mac, QEMU user-mode networking with `restrict=on`,
Windows Time stopped (`docs/eval-runbook.md:60, 404-417`; `scripts/build-trial-base.sh:47-48`)
**[M]**. Its memory-restore path is UTM's live snapshot (W2) or, later, a RAM template on a Linux
KVM host (W1). "Linux" covers three things, named where they differ: the fleet's **container
per trial** (L1, no snapshot at all), the QEMU **runtime guest** (`runtime/guest/boot.sh:132-149`,
Ubuntu 24.04 ARM64, no RNG device, user-mode networking) and a future **microVM memory
snapshot** (L3, Firecracker style).

- **High:** happens on every memory restore unless the fix is in place.
- **Medium:** happens under conditions we are likely to meet (parallel clones, a template taken
  carelessly, a long-lived template).
- **Low:** possible, but our configuration mostly prevents it.
- **n/a:** cannot happen on that path.
- **Today:** also affects the current R1 path (disk-only restore and cold boot).

Tests T1–T12 are specified in §4. All of them are non-destructive. T1–T10 are read-only guest
reads or host-side checks; T11 moves the pointer and clicks, and T12 launches Calc.

### 2.1 Clock and time (follow-up 1)

| # | case | symptom | Windows | Linux | fix | test |
|---|---|---|---|---|---|---|
| C1 | **Stale wall clock** after restore | Guest time = snapshot time. Trial timestamps, file mtimes, logs and `=NOW()`/`=TODAY()` in Calc are wrong by the template's age | **High**: Windows Time is stopped and egress is closed, so nothing in the guest corrects it **[M]**. **Today** too: the reset says the guest clock "is the snapshot's clock" and resyncs it (`scripts/reset-trial-vm.sh:232-236`) **[M]** | **High** for L3: the guest wall clock continues from snapshot time (Firecracker `snapshot-support.md:530-534`) **[V]**. n/a for L1 (host clock) | Push host time into the guest before "ready": today's `Set-Date` (`reset-trial-vm.sh:234`), or the QEMU guest agent's `guest-set-time` with an explicit time, which Windows needs (`qga/qapi-schema.json:140-162`) **[V]**. On a memory-restore path, make a failed resync **fail closed**; today it only warns (`:235`) **[M]** | **T1** |
| C2 | **Time jump** when the clock is corrected | Work scheduled for the gap fires at once: scheduled tasks, timers, cache expiry, token lifetimes. Timeouts computed from the wall clock misfire | **Medium**: the trial bases disable the maintenance and Windows Update triggers (`docs/eval-runbook.md:61`) **[M]**, but other `\Microsoft\Windows` tasks remain (`:528-535`) **[M]**. Not measured after a jump | **Medium** for L3 (systemd timers, cron); n/a for L1 | Resync **before** any trial process starts, then a pre-registered settle window. Keep templates young, so the jump is small | **T2** |
| C3 | **TLS and certificate validity** with a wrong clock | Certificates "not yet valid" or "expired"; signed-timestamp checks fail; Windows Secure Time Seeding can pull the clock to a wrong value from TLS data **[V, search summary]** | **Low**: no egress (`docs/eval-runbook.md:416`) **[M]**; Secure Time Seeding runs inside Windows Time, which is stopped **[I]** | **Low** without egress; **Medium** with egress | C1's resync before any TLS use | **T1** (the clock is right), then **T2** |
| C4 | **Drift** during a long trial or template build | Guest clock wanders from host time over hours | **Low**: in one build the guest reading fell inside the host's before/after read window both after a cold reset (16 s window) and ~1 h 45 min later (3 s window) (`docs/research/experiments/tif-734-hcu-trial-base-2026-11-27/build2-clock-sync.log:1-10`, one sample) **[M]**. **Today** | **Low**; the Firecracker FAQ recommends NTP or a KVM PTP clock (`FAQ.md:152-171`) **[V]** | Resync at trial start; record the offset at trial end | **T1** at start and end |

### 2.2 Network (follow-up 2)

| # | case | symptom | Windows | Linux | fix | test |
|---|---|---|---|---|---|---|
| N1 | **Open connections** captured in the snapshot | The guest still holds sockets whose host ends are gone (ssh, the `ssh -L` tunnel to the agent's port 8765). Half-open sessions, a single-client server that refuses the new client, `scp: Connection closed` | **High** on W2/W1: every host connection rides a slirp port forward, and the restoring QEMU is a new process **[I]**. The wedge sequence on the live path began with `scp: Connection closed` (`docs/eval-runbook.md:389`) **[M]** | **High** on L3: connection state is "not guaranteed" to survive, and vsock connections are closed on resume (`snapshot-support.md:62-67, 734-746`) **[V]**. n/a for L1 | Take the template with **no** host session open; the agent re-binds and re-authenticates after restore; never reuse a template that captured an authenticated session | **T3** |
| N2 | **DHCP lease and IP reuse** across parallel clones | Two clones claim one IP; gateway or ARP conflicts; a lease that "expired" during the gap renews after the clock jump | **Low**: each QEMU has its own private slirp network, whose DHCP server assigns addresses "starting from 10.0.2.15", so a lone guest gets 10.0.2.15 (QEMU `docs/system/devices/net.rst:50-65`) **[V]**, so clones never share a segment. Parallel clones need distinct host forward ports | **Low** on the runtime guest (slirp) and L1 (per-container network). **High** on L3 with TAP: clones resume with the same TAP name and the same guest IP (Firecracker `network-for-clones.md:13-20`) **[V]** | slirp or one network namespace per clone, with NAT (`network-for-clones.md:18-20`) **[V]** | **T4** |
| N3 | **MAC address reuse** | Clones on one L2 segment share a MAC: frames go to the wrong clone | **Low** on slirp. QEMU's own example shows the default MAC `52:54:00:12:34:56` on a NIC given no `macaddr` (`net.rst:144`) **[V]**, so separate QEMU processes started the same way share it **[I]**; a RAM template clones the MAC too (`docs/system/vm-templating.rst:22-31`) **[V]** | **Low** (slirp, L1); **High** on a shared bridge | Unique `macaddr` per clone **and** a NIC hot-unplug and re-plug after restore, since the resumed guest has the old MAC configured (`vm-templating.rst:30-31` names hot-plug as a mitigation) **[V]** | **T4** |
| N4 | **ARP and DNS caches** | Stale entries for hosts that moved or changed address | **Low**: the slirp gateway and DNS addresses are fixed, and egress is closed **[V]/[M]** | **Low** (slirp); **Medium** on a bridge | Flush after restore (`ipconfig /flushdns`, `arp -d *`; `ip neigh flush all`) | **T4** |
| N5 | **Egress state** differs from the restoring host's settings | A template taken with egress open carries open-egress state (caches, sessions) into a clone | **Low**: every reset re-verifies egress closed before "ready" (`scripts/reset-trial-vm.sh:219-230`) **[M]**. **Today** | **Low** if the same check runs | Never take a template with egress open; keep the egress verify after every restore | existing `scripts/guest-egress.sh verify` |

### 2.3 Entropy and uniqueness (follow-up 3)

| # | case | symptom | Windows | Linux | fix | test |
|---|---|---|---|---|---|---|
| E1 | **Identical kernel RNG state** across clones | Clones produce related or repeated "random" values right after restore. Repeated TLS randomness after VM resets has exposed sessions and a server's DSA key **[P, UNVERIFIED]** (Ristenpart & Yilek, NDSS 2010); Linux, FreeBSD and Windows 7 `rand_s()` produced repeated output after resuming one snapshot **[P, UNVERIFIED]** (Everspaugh et al., IEEE S&P 2014) | **High** on any template used twice: Firecracker calls that insecure without a uniqueness mechanism (`snapshot-support.md:608-616, 635-662`) **[V]**. The mechanism Windows uses, the VM Generation ID **[V, UNVERIFIED: search summary, §3.3]**, is **not available to our guest**: QEMU builds `vmgenid` only for x86 PC machines (`hw/acpi/Kconfig:63-66`; selected in `hw/i386/Kconfig:51`; no reference anywhere under `hw/arm/`) **[V]**. UTM's QEMU build: UNVERIFIED | **High** on L3 before the kernel handles the VMGenID notification, which leaves a race (`random-for-clones.md:127-130`) **[V]**. The runtime guest has no `virtio-rng` (`runtime/guest/boot.sh:132-149`) **[M]** and no VMGenID (ARM `virt`) **[V]**. n/a for L1 | **x86 KVM host:** `-device vmgenid,guid=auto` and a **new QEMU process per clone**: QEMU writes the process's own GUID on load (`hw/acpi/vmgenid.c:136-176`) and the GUID cannot be changed while QEMU runs (`docs/specs/vmgenid.rst:228-246`) **[V]**, so `loadvm` in the same process signals nothing **[I]**. **Linux:** kernel ≥ 5.18 (ACPI) or ≥ 6.10 (DeviceTree), plus `virtio-rng`, plus the `RNDADDENTROPY`/`RNDRESEEDCRNG` step before handing over (`random-for-clones.md:104-116, 157-185`) **[V]**. **ARM64 Windows:** no fix found; mint every secret after restore | **T5** |
| E2 | **Replicated identifiers and seeds** | Same `boot_id`, systemd random seed, machine ID, SSH host keys, certificates, app instance IDs and cached random numbers in every clone (`random-for-clones.md:144-160`; `vm-templating.rst:25-28`) **[V]**. Even with VMGenID, state other than the kernel pool **is** replicated (`snapshot-support.md:683-688`) **[V]** | **High**. Includes Myco's own agent token: `m1-agent-live` captured a running agent **with its token** (`docs/coordination/m1-state.md:788-789`) **[M]**. Note that disk-level IDs (machine SID, `MachineGuid`) are shared by every boot of one disk, cold or not **[I]** | **High** on L3; n/a for L1 (the container gets fresh IDs at start) **[I]** | Delete seed files before taking the template; bind-mount a fresh `boot_id` if needed (`random-for-clones.md:159-161`) **[V]**; mint tokens and keys after restore | **T6** |
| E3 | **Snapshot taken too early** in boot | The guest crashes when the VMGenID notification arrives before its interrupt handling is ready (`snapshot-support.md:140-143, 748-756`) **[V]** | n/a (no VMGenID on our guest) | **Medium** on L3 if the template is cut early | Take templates only after boot completes and the guest is settled | **T12** (settle check) before taking a template |

### 2.4 Leftover state in the snapshot (follow-up 4)

| # | case | symptom | Windows | Linux | fix | test |
|---|---|---|---|---|---|---|
| S1 | **Windows and dialogs left open** | The first screenshot shows whatever was on screen at snapshot time: open apps, focus, toasts, Start menu, cursor position | **High** on W2: `clean-base-live` is "RAM+disk, desktop logged in" (`docs/eval-runbook.md:65`) **[M]** | **High** on L3 with a desktop; n/a for L1 | Script the template's last steps: close every user app, dismiss toasts, park the cursor; record the template's top-level window list and screenshot hash | **T7** |
| S2 | **Recent-file lists, app caches, temp files** from the template build | MRU lists, jump lists, LibreOffice recent documents, probe outputs and run directories survive into every clone | **Medium**. Real precedent: a guest arrived "CONTAMINATED" with a live agent, a token and stale `C:\myco\runs` directories (`docs/coordination/m1-state.md:849`) **[M]**. **Today** for anything on the snapshot's disk | **Medium** on L3; **Low** for L1 (image layers are built, not used) | A scripted scrub step before the snapshot; the existing `guest-contaminated` guard (`docs/eval-runbook.md:1933`) **[M]** | **T8** |
| S3 | **Crash-recovery dialogs** | LibreOffice Document Recovery or a Windows unexpected-shutdown path, if the snapshot caught an app mid-edit or an unclean disk | **Low** for disk snapshots: the trial base is taken only after a clean shutdown, "never force" (`scripts/build-trial-base.sh:151-152, 389-390`) **[M]**. **Medium** for a memory template if an app is running when it is taken and is later killed | **Low** | No user app running when the template is taken; remove `.~lock.*#` files | **T7** (window list) and **T8** (lock files) |
| S4 | **Stale code baked into the snapshot** | The agent or tool in the template is an older build than the repo. `ping` cannot tell: `agent_version` is a constant (`docs/eval-runbook.md:1934`) **[M]** | **High** if the agent is in the template: the first pre-deployed snapshot was reverted with "staleness undetectable" (`docs/coordination/m1-state.md:839, 844`) **[M]** | **High** on L3 with a baked agent; L1 images are rebuilt per commit (UNVERIFIED for the fleet) | Content-hash check of the deployed agent against the repo commit, or deploy after restore (the condition recorded at `m1-state.md:844`) **[M]** | **T9** |
| S5 | **Frozen background work** | The clone resumes mid-maintenance (Defender, `ngen`, scheduled tasks): identical across clones, but unlike a cold boot of the same age | **High** on W2/W1: Windows was still busy 26 min after a boot (`docs/eval-runbook.md:345-348`) **[M]**. Our closest analogue is the fast boot, which skipped most boot work: 70 s of QEMU CPU four minutes after ready against 471 s cold (`docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:50-52`) **[M]**, and `WDI\ResolutionHost` ran on cold boots only (`docs/eval-runbook.md:528-535`) **[M]** | **Medium** on L3; n/a for L1 | Take the template after a pre-registered settle time; compare against a cold boot of the same age (Q4) | **T12** |
| S6 | **Boot that skips its work** ("fast boot") | Same disk boots in 13–19 s instead of 122–169 s, with a different guest state (`tif-98-fast-reset…/README.md:36-57, 65-68`) **[M]** | **Today**: already detected and refused by the guest-CPU classifier (`docs/eval-runbook.md:303-315`) **[M]** | n/a | Keep the classifier; its mechanism is unknown, possibly TPM or firmware variables (`README.md:54-57`) **[M]** | existing `boot class=` line |

### 2.5 Display, input and device state (follow-up 5)

| # | case | symptom | Windows | Linux | fix | test |
|---|---|---|---|---|---|---|
| D1 | **Resolution and DPI** differ from the template, or the screen is black | The restored guest keeps its framebuffer setup; a different display device or size at restore gives a black, cropped or rescaled desktop. ramfb's config was not migrated until QEMU commit `303c33e6` ("ramfb: add migration support", 2023-10-18) **[V]**. Reports: virtio-gpu went black after S3 resume (QEMU issue 1860); a Windows guest came back at 640×480 after S4 resume **[B]** | **Medium**. ramfb now saves its config (`hw/display/ramfb.c:129-137`; `hw/display/ramfb-standalone.c:19, 48-59`) **[V]**. Our display is a ramfb variant (`docs/security/guest-egress.md:162`) **[M]**; UTM's host capture of it returns a placeholder, so screenshots are in-guest only (`docs/env/windows.md:61`) **[M]**. The live snapshot was impossible with `virtio-ramfb-gl` (`docs/env/windows.md:270-280`) **[M]** | **Low** for L1 (Xvfb size is set at start); **Medium** for L3 | Pin display device, resolution and scaling in the VM config; never change them between template and restore | **T10** |
| D2 | **Compositor and GPU driver** state | Desktop window manager or display driver resets after restore; transient black frames; a driver "stopped responding and has recovered" event | **Medium**, UNVERIFIED: no source found for our device. The accelerated `-gl` path is the one live snapshots could not handle (`docs/env/windows.md:270-283`) **[M]** | n/a for L1 (no GPU); L3 has no display device (Q2 §5.1) | Unaccelerated display for any memory-restore path; wait for a stable screenshot before "ready" | **T10** |
| D3 | **Input devices** | Mouse offset or dead input after restore. QEMU: "a few device drivers still have incomplete snapshot support … (in particular USB)" (`docs/system/images.rst:77-83`) **[V]** | **Medium** if input is USB (whether UTM's Windows VM uses USB tablet input: UNVERIFIED) | **Low** for L1 (`xdotool` on Xvfb) | Prefer virtio input; re-check input after restore | **T11** |
| D4 | **TPM and firmware variables** out of step with the disk | Windows sees TPM or UEFI state from a different moment than its disk | **Medium**, mechanism UNVERIFIED. QEMU's TPM emulator does save state into snapshots (`docs/specs/tpm.rst:432-440`) **[V]**; UTM restores the UEFI variables image with the disk (`docs/research/findings/m2-05-fast-vm-reset.md:48`) **[M]**. Whether UTM snapshots the swtpm state directory: UNVERIFIED | n/a (no TPM) | Keep TPM state with the snapshot, or no TPM for templates | existing boot classifier; **T12** |

### 2.6 Agents learning restored-only quirks (follow-up 6)

| # | case | symptom | Windows | Linux | fix | test |
|---|---|---|---|---|---|---|
| A1 | **Identical starting observation** | Every clone shows the same pixels, window positions, clock and process IDs. An agent tuned on clones can rely on fixed coordinates or on a dialog never appearing | **High** on any memory restore **[I]** | **High** on L3; **Medium** on L1 (same image, but each start is a real start) | Keep R1 on cold boots (the runbook rule "Every boot must be a full cold boot (TIF-98)", `docs/eval-runbook.md:303`) until Q4 passes and the lead rules; label every row with its start mode | **T7**; Q4's paired test |
| A2 | **Warm caches** | Apps start faster on a clone, because the file cache is warm. A cold convert right after a reset took 30.8 s and once 169.4 s (`docs/eval-runbook.md:1931`) **[M]**; a clone would not pay that. Timing-sensitive agent behaviour learned on clones fails on cold machines | **High** **[I]** | **High** on L3; L1 shares the host page cache **[I]** | Compare first-launch latency, cold vs restored (Q4); never tune timeouts on clones alone | **T12** |
| A3 | **Environment fingerprint** | An identical, pristine image is itself detectable. Malware tells analysis sandboxes from real machines with simple decision trees over wear-and-tear artifacts (Miramirkhani et al., "Spotless Sandboxes", IEEE S&P 2017) **[P, UNVERIFIED]**. The same signals let an agent tell a restored desktop from a used one | **Medium** **[I]** | **Medium** **[I]** | Do not train or score on features that only exist on clones; Q4 should include a restored-vs-cold distinguishability check (§4, T12) | **T12** |
| A4 | **Uptime and boot timestamps** disagree with the wall clock | After C1's resync, "last boot" and uptime counters describe the template's boot, not now | **High** on W2/W1 **[I]**; Windows' exact behaviour after `Set-Date`: UNVERIFIED | **High** on L3 (`boot_id`, uptime) **[I]** | Report start mode to the trial record; do not let tasks depend on uptime | **T2** |
| A5 | **Operational: UTM wedge** on rapid live restores | UTM stuck in `resuming`; `-2700`; needs a GUI restart (`docs/eval-runbook.md:384-403`) **[M]** | **High** at 2–3 rapid cycles; unknown when spaced (Q2's queued job J1) | n/a | Detector in the reset (`scripts/reset-trial-vm.sh:125-139`); space restores | existing detector |

## 3. Notes per follow-up

### 3.1 Clock (follow-up 1)

- **What the hypervisors say.** Firecracker resumes the guest wall clock "from the moment of the
  snapshot creation" and says the guest must update it (`snapshot-support.md:530-534`) **[V]**.
  On x86 it can advance the clock at restore with `clock_realtime: true`, warning that the guest
  then sees a sudden jump (`:535-542`) **[V]**. QEMU's guest agent documents the same gap after a
  load from file, and offers `guest-set-time`; on Windows the caller must pass the time (`qga/qapi-schema.json:140-162`) **[V]**.
- **Bug reports describe the same gap, for guests in general.** All of these are **[B,
  UNVERIFIED]**: `bugzilla.redhat.com`, `forum.proxmox.com` and `lore.proxmox.com` were refused by
  the proxy (§7), so titles and details below come from search results, not the pages.
  - Red Hat 705254, title per search: "Time drift on rhel5.7 guest when savevm/loadvm". A RHEL
    5.7 guest. Search snippets say it was closed as not critical, with no fix.
  - Red Hat 1115340, title per search: "[RFE] Clock in KVM guest is not up-to-date after
    save-to-disk/restore". A feature request whose title names no guest OS.
  - Red Hat 700731: title not confirmed. Search snippets disagree on the guest OS; they say the
    guest was checked with `ntpdate` and that its clock recovered by itself after a few seconds.
  - Proxmox forum thread 119831 (wrong time after a rollback) and a 2026 Proxmox patch for
    Proxmox bug 5032 that syncs guest time through the QEMU guest agent. Of all these sources,
    only this patch is a guest-agent resync.

  None of the three Red Hat bugs is cited here as a Windows report or as a guest-agent fix. They
  support only "a guest's clock can be wrong after a savevm/loadvm or save/restore", which
  applies to Linux guests too.
- **Our guest has no self-correction at all.** Windows Time is not running on the trial base
  (`scripts/trial-base/clock-capture.sh:13-14`; `build2-clock-sync.log:4, 9`) **[M]**, and NTP is
  blocked with all egress (`docs/eval-runbook.md:416`) **[M]**. So the only correction is Myco's
  host-pushed `Set-Date`. It exists today and warns on failure (`reset-trial-vm.sh:232-236`).
  For a memory-restore path, a failed resync should stop the trial, because the error there is
  the template's age, not seconds.
- **Large jumps defeat NTP-style correction.** Windows Time refuses corrections larger than its
  phase-correction limits (48 h on domain controllers, 15 h by default on stand-alone clients per
  KB 884776) **[V, search summary]**. Irrelevant while Windows Time is off; relevant to any guest
  that relies on NTP after a restore. A direct set (as today) avoids it.

### 3.2 Network (follow-up 2)

Our stack is unusually safe here. QEMU user-mode networking gives each guest a private NAT with
a fixed address plan (guest 10.0.2.15, gateway 10.0.2.2, DNS 10.0.2.3; `net.rst:50-65`) **[V]**,
and `restrict=on` blocks every guest-initiated connection (`docs/eval-runbook.md:404-417`)
**[M]**. Parallel clones therefore do not collide on IP or MAC; they only need distinct host
forward ports. The real risk is **N1**, connections captured mid-flight. A host fleet with TAP
or a bridge (Firecracker style) would need Firecracker's per-clone network namespace and NAT
recipe (`network-for-clones.md:13-20, 32-60`) **[V]**, plus unique MACs, which a resumed guest
does not pick up without a NIC re-plug (`vm-templating.rst:25-31`) **[V]**.

### 3.3 Entropy (follow-up 3)

- **The rule.** Resuming one state more than once is insecure unless something keeps unique
  things unique (`snapshot-support.md:608-616`) **[V]**. Firecracker's three examples make it
  concrete: only "snapshot, terminate, resume once" is secure (`:620-662`) **[V]**. A template
  serving K clones is example 3.
- **VMGenID is the standard signal, and it is partial.** It exposes a 128-bit random value that
  changes on snapshot execution or template creation, so the guest can reseed and mark
  distributed databases dirty (QEMU `docs/specs/vmgenid.rst:11-20`) **[V]**. Linux reseeds its
  CSPRNG on the notification since 5.18 (ACPI) and 6.10 (DeviceTree), with a race window before
  it does (`random-for-clones.md:104-130`) **[V]**. Microsoft's RNG whitepaper says Windows 10 on
  Hyper-V reseeds its root RNG from the VM generation value, narrowing but not closing the window
  **[V, UNVERIFIED: quoted in a Linux kernel mailing-list thread found by search; the whitepaper
  itself was not read]**. Active Directory uses the same ID to reset its invocation ID and discard
  its RID pool on rollback **[V, search summary]**. Everything outside the kernel pool stays
  replicated (`snapshot-support.md:683-688`) **[V]**.
- **Our Windows guest cannot get it.** In upstream QEMU, `ACPI_VMGENID` (and `ACPI_VMCLOCK`)
  `depends on PC` (`hw/acpi/Kconfig:63-71`), the x86 PC machine selects them
  (`hw/i386/Kconfig:51-52`), and nothing under `hw/arm/` mentions vmgenid **[V]**. Our guest is
  ARM64 on QEMU's `virt` machine, so no generation ID reaches it **[I]**. Whether UTM's QEMU fork
  adds one: UNVERIFIED. Even on x86, the GUID is fixed per QEMU process: QEMU rewrites the
  process's GUID after a load (`hw/acpi/vmgenid.c:168-176`), and it cannot be changed while QEMU
  runs (`vmgenid.rst:244-246`) **[V]**. libvirt therefore restarts QEMU with a new GUID on revert
  **[B, mailing-list patches, search summary]**.
- **What identical randomness means for Myco beyond security.** Clones would make the same
  "random" choices (temporary file names, IDs, any seeded behaviour). That lowers run-to-run
  variance below what cold boots show, which would flatter a reliability number **[I]**. Q4's
  test should measure variance in both arms, not just success rate.

### 3.4 Leftover state (follow-up 4)

A disk-only restore already carries every file left on the snapshot's disk; that is today's
case, and the build scripts handle it with a clean shutdown and a contamination guard. A memory
restore adds everything in RAM: open windows, unsaved buffers, process state and the file cache.
The repo has already met two such problems on the live path: the snapshot predated the agent, so
every reset wiped the deployment (`docs/coordination/m1-state.md:622, 722`) **[M]**, and a later
snapshot carried an agent whose staleness could not be detected (`:839, 844`) **[M]**.

### 3.5 Display and GPU (follow-up 5)

No source documents a Windows ARM64 guest's display state across a QEMU memory restore. What is
documented: the display device's own state must be part of the snapshot (ramfb gained this,
`hw/display/ramfb.c:129-137`) **[V]**; USB devices save incompletely (`images.rst:82-83`)
**[V]**; and accelerated display was the configuration that blocked live snapshots on our VM
(`docs/env/windows.md:270-280`) **[M]**. So the checklist treats D1–D3 as **Medium** and leans on
tests rather than claims.

### 3.6 Agents learning restored-only quirks (follow-up 6)

The snapshot-fuzzing literature restores state thousands of times per second precisely because
it wants identical, deterministic starts (Nyx, USENIX Security 2021) **[P, UNVERIFIED: abstract
via search]**. That is the opposite of what an evaluation that must transfer to cold-booted real
machines wants. The sandbox literature shows the cost: environments that look pristine or
identical are distinguishable from used machines with simple classifiers ("Spotless Sandboxes")
**[P, UNVERIFIED]**. If a cheap classifier over observations can separate restored from cold
desktops, an agent can learn to rely on the difference. T12 turns that into a check.

## 4. Detection tests

None of these was written or run. Each is non-destructive: T1–T10 are read-only guest reads or
host-side checks, T11 moves the pointer and clicks, and T12 launches Calc. All follow the style of `scripts/trial-base/clock-capture.sh`, which prints each command before its output.
Windows commands are PowerShell over `vssh`; Linux commands are shell.

| test | checks | how | pass |
|---|---|---|---|
| **T1** clock offset | C1, C3, C4 | Host UTC before; guest `(Get-Date).ToUniversalTime().ToString('o')` (Linux: `date -u +%FT%T.%N`); host UTC after | guest within [host before − 1 s, host after + 1 s] |
| **T2** catch-up after the jump | C2, A4 | In the first 5 min after "ready": `Get-ScheduledTask \| Get-ScheduledTaskInfo` rows whose `LastRunTime` is after the restore; `Win32_OperatingSystem.LastBootUpTime` vs restore time (Linux: `systemctl list-timers --all`, `/proc/uptime`) | the task list equals the cold-boot list at the same age (Q4 baseline); boot time recorded, not judged |
| **T3** stale connections | N1 | `Get-NetTCPConnection -State Established` with `CreationTime` (Linux: `ss -tnp`) | no established connection created before the restore |
| **T4** network identity | N2–N4 | Per clone: `ipconfig /all`, `arp -a`, `Get-DnsClientCache` (Linux: `ip addr`, `ip neigh`); host: forward-port map | all clones' MACs and host ports distinct where they share a segment; caches empty or equal to a cold boot's |
| **T5** RNG divergence | E1 | Two clones of one template, at once: 32 bytes from `[System.Security.Cryptography.RandomNumberGenerator]::GetBytes` (Linux: `head -c32 /dev/urandom`), and whether a generation-ID device is present (Windows: `Get-PnpDevice` matching `VM_Gen_Counter`, the compatible ID QEMU gives the device, `hw/acpi/vmgenid.c:57-58`; Linux: `dmesg \| grep -i vmgenid`) | outputs differ (identical = definite fail; different is **not** proof, because timer noise is mixed in, `random-for-clones.md:51-58`); device presence recorded |
| **T6** replicated IDs | E2 | Per clone: hash of the agent token, `boot_id`, `/etc/machine-id`, SSH host key fingerprints, any app instance ID the task uses | every value that must be unique differs |
| **T7** first observation | S1, S3, A1 | Top-level window titles via UIA, foreground window, cursor position, hash of the first screenshot | equals the template's recorded list; no recovery or error dialog |
| **T8** leftovers | S2, S3 | Recent-items folder, LibreOffice recent-documents list, `C:\myco\runs`, `.~lock.*#` files, temp directories | equal to the template's recorded manifest; no lock files |
| **T9** staleness | S4 | Hash of the deployed agent files vs the repo commit | equal, else refuse |
| **T10** display | D1, D2 | Screenshot dimensions; `Win32_VideoController` current resolution; DPI scaling from the registry (Linux: `xdpyinfo`); System log for display-driver reset events since restore | equal to the template's; no driver reset event |
| **T11** input | D3 | Agent moves to and clicks a known target on a test pattern; reads back the click position | within 1 px |
| **T12** settle and distinguishability | S5, A2, A3, E3, D4 | Guest CPU, top processes, first-launch latency of Calc, at 0, 1, 5 and 15 min after "ready", for cold boots and for restores. Then a simple classifier (a decision tree) on these features, cross-validated | each feature within a pre-registered band of the cold-boot distribution; classifier accuracy near chance. The bands and the chance threshold belong to Q4's pre-registration, not here |

## 5. Measurements this memo could not make (queued VM jobs)

None of these was run. Jobs on the Mac's Windows VM run only under the VM lock, one at a time, by
the coordinator.

| job | host | what | answers |
|---|---|---|---|
| **R1** (VM job) | Mac, `myco-win11`, VM lock | One cold reset onto `trial-base-v4`, then T1–T4, T7–T10 and T12's readings at 0, 1, 5 and 15 min after ready | the cold-boot baseline for every test |
| **R2** (VM job) | Mac, `myco-win11`, VM lock | Three restores of `clean-base-live`, spaced ≥ 60 s apart (can share the run with Q2's J1), then the same tests. Record the clock offset before resync | which rows are real on W2, and how large C1's jump is |
| **R3** (VM job) | Mac, `myco-win11`, VM lock | Read-only: does the guest list a generation-counter device (`Get-PnpDevice`)? Does UTM's QEMU accept `-device vmgenid` for this machine? (Read `qemu-system-aarch64 -device help`; no restart.) | E1 on our exact build, replacing the upstream-source inference |
| **R4** | Linux KVM host (later) | T5 and T6 on two clones of one template, with and without `vmgenid,guid=auto`, new QEMU per clone | whether E1's fix works for W1 |

## 6. Proposals for Tiffany (not decisions)

These would change what Myco builds, so they are proposals only.

1. **No memory-restored desktop produces R1 evidence** until rows C1, E1, E2, N1, S1, S4 and S5
   have their fix in place and their test passing, Q4's test passes, and the lead rules. This
   matches #895's constraint; the checklist names what "fixed" means.
2. **Make the clock resync fail closed** on any memory-restore path (today it warns). Small,
   and it removes the largest silent error.
3. **On the ARM64 Windows guest, treat every memory template as single-use** for anything secret
   (tokens, keys), because no reseed signal exists (E1). Mint them after restore.
4. **Add a start-mode field** (cold boot, disk restore, memory restore) to every trial record,
   so rows from different start modes are never pooled by accident (A1).

## 7. Method and limits

- Repo evidence was read at `516613f7`. Firecracker and QEMU were cloned read-only at the
  commits above and read in place.
- **Refused by the network proxy.** I did not retry these or route around them:
  - `learn.microsoft.com` (the VM Generation ID page): `curl: (56) CONNECT tunnel failed,
    response 403`.
  - `www.ndss-symposium.org`: `curl: (56) CONNECT tunnel failed, response 403`. Four other
    paper hosts (`www.usenix.org`, `pages.cs.wisc.edu`, `www3.cs.stonybrook.edu`,
    `eprint.iacr.org`) returned no response code to the same probe, so I treated them as refused
    too.
  - `bugzilla.redhat.com`, `forum.proxmox.com` and `lore.proxmox.com` (round 3, one probe
    each): `curl: (56) CONNECT tunnel failed, response 403`.
  - Q2's memo reports `arxiv.org` refused the same way, so I made no arXiv request. No arXiv
    number is quoted in this memo.
- So every Microsoft and peer-reviewed claim here comes from WebSearch result summaries. Each is
  labelled UNVERIFIED or "search summary", and none supplies a number this memo depends on.
- Likelihoods are judgements from the cited configuration, not measured rates. §5's jobs would
  replace them with measurements.

## Sources

**Our measurements and records (this repo at `516613f7`)**
- `docs/eval-runbook.md:60-65` (VM, trial bases, `clean-base-live`); `:303-315` (cold-boot rule
  and classifier); `:345-348` (post-boot busy work); `:384-403` (UTM wedge); `:404-417` (egress
  deny); `:528-535` (`ResolutionHost` on cold boots only); `:1931, 1933, 1934` (convert time,
  contamination, stale snapshot).
- `scripts/reset-trial-vm.sh:5-15, 125-139, 219-236` (why cold; wedge detector; egress verify;
  clock resync).
- `scripts/build-trial-base.sh:47-48, 151-152, 389-390` (clock drifts, Windows Time stopped;
  clean shutdown before snapshot).
- `scripts/trial-base/clock-capture.sh:13-14`;
  `docs/research/experiments/tif-734-hcu-trial-base-2026-11-27/build2-clock-sync.log:1-10`.
- `docs/research/experiments/tif-98-fast-reset-2026-11-26/README.md:36-57, 65-68` (fast boots).
- `docs/coordination/m1-state.md:622, 722, 788-789, 839, 844, 849` (live-snapshot history).
- `docs/env/windows.md:61, 270-280`; `docs/security/guest-egress.md:162`;
  `docs/research/findings/m2-05-fast-vm-reset.md:48`.
- `runtime/guest/boot.sh:132-149` (Linux runtime guest QEMU arguments).

**Vendor and project documentation and code**
- Firecracker, snapshot support: https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/docs/snapshotting/snapshot-support.md, lines 62-67, 126-143, 530-542, 608-688, 690-711, 734-756.
- Firecracker, entropy for clones: https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/docs/snapshotting/random-for-clones.md, lines 51-70, 87-95, 104-142, 144-185.
- Firecracker, network for clones: https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/docs/snapshotting/network-for-clones.md, lines 13-60.
- Firecracker, FAQ, "My guest wall-clock is drifting": https://github.com/firecracker-microvm/firecracker/blob/e9783a0434caff3137159bc7206c76c8b06057d9/FAQ.md, lines 152-171.
- QEMU, VM Generation ID spec: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/specs/vmgenid.rst, lines 11-20, 228-246.
- QEMU, vmgenid device: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/hw/acpi/vmgenid.c, lines 57-58, 136-176.
- QEMU, Kconfig: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/hw/acpi/Kconfig, lines 63-71; https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/hw/i386/Kconfig, lines 51-52.
- QEMU, VM templating ("Security Alert"): https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/vm-templating.rst, lines 22-31.
- QEMU, disk images, "VM snapshots" limitations: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/images.rst, lines 38-45, 77-83.
- QEMU, network emulation (user mode, default MAC): https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/system/devices/net.rst, lines 50-65, 144.
- QEMU, TPM emulator migration: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/docs/specs/tpm.rst, lines 432-440.
- QEMU, ramfb state: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/hw/display/ramfb.c, lines 129-137; `hw/display/ramfb-standalone.c`, lines 19, 48-59; commit "ramfb: add migration support": https://gitlab.com/qemu-project/qemu/-/commit/303c33e606f629c7467b457a19c53698b114ee0f.
- QEMU guest agent, `guest-set-time`: https://gitlab.com/qemu-project/qemu/-/blob/9751c62358073580cbf330a4df22077a7c6a407c/qga/qapi-schema.json, lines 140-162.
- Microsoft, "Virtual machine generation identifier": https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/virtual-machine-generation-identifier (refused by the proxy; search summary only).
- Microsoft, "Virtualized domain controller architecture": https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/get-started/virtual-dc/virtualized-domain-controller-architecture (search summary only).
- Microsoft, KB 884776, "How to configure the Windows Time service against a large time offset": https://support.microsoft.com/kb/884776 (search summary only).
- Microsoft, "Secure Time Seeding – improving time keeping in Windows": https://learn.microsoft.com/en-us/archive/blogs/w32time/secure-time-seeding-improving-time-keeping-in-windows (search summary only).
- Microsoft, Windows 10 RNG whitepaper, as quoted in the Linux vmgenid discussion: https://lore.kernel.org/lkml/20220223131231.403386-3-Jason@zx2c4.com/ (search summary only).

**Bug reports and mailing lists [B]** (all read through search summaries)
- Red Hat bugzilla, guest clock after savevm/loadvm or save/restore (705254 a RHEL 5.7 guest; 1115340 title names no guest OS; 700731 guest OS not confirmed; all UNVERIFIED, §3.1): https://bugzilla.redhat.com/show_bug.cgi?id=700731, https://bugzilla.redhat.com/show_bug.cgi?id=705254, https://bugzilla.redhat.com/show_bug.cgi?id=1115340.
- Proxmox forum, wrong time after rollback: https://forum.proxmox.com/threads/wrong-time-after-rollback-quick-sync-possible.119831/; Proxmox patch for bug 5032, guest time sync through the guest agent (UNVERIFIED, §3.1): https://lore.proxmox.com/all/20260703141232.272895-4-j.klocker@proxmox.com/.
- QEMU issue 1860, virtio-gpu black screen after S3 resume: https://gitlab.com/qemu-project/qemu/-/issues/1860.
- Red Hat bugzilla, Windows guest resolution after S4 resume: https://bugzilla.redhat.com/show_bug.cgi?id=947305 (UNVERIFIED: the host was refused; the ID and its 640×480 report come from search results).
- libvirt, regenerate genid on snapshot revert: https://listman.redhat.com/archives/libvir-list/2018-May/166465.html.
- UTM issue 7989, live snapshots on the wizard-default Windows VM: https://github.com/utmapp/UTM/issues/7989 (as quoted in `docs/env/windows.md:270-280`).

**Peer-reviewed [P]** (all UNVERIFIED: abstracts and author pages via search; full texts refused or not fetched)
- Ristenpart and Yilek, "When Good Randomness Goes Bad: Virtual Machine Reset Vulnerabilities and Hedging Deployed Cryptography", NDSS 2010: https://rist.tech.cornell.edu/papers/sslhedge.html.
- Everspaugh, Zhai, Jellinek, Ristenpart and Swift, "Not-So-Random Numbers in Virtualized Linux and the Whirlwind RNG", IEEE S&P 2014: https://pages.cs.wisc.edu/~ace/not-so-random.html.
- Miramirkhani, Appini, Nikiforakis and Polychronakis, "Spotless Sandboxes: Evading Malware Analysis Systems Using Wear-and-Tear Artifacts", IEEE S&P 2017: https://ieeexplore.ieee.org/abstract/document/7958622.
- Schumilo et al., "Nyx: Greybox Hypervisor Fuzzing using Fast Snapshots and Affine Types", USENIX Security 2021: https://www.usenix.org/conference/usenixsecurity21/presentation/schumilo.

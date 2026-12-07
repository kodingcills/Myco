# Parity reference guest: plain QEMU + HVF bring-up (2026-12-06)

**What this is.** One bring-up of OSWorld's reference guest image through the `utm-reference`
provider's new plain QEMU mode (`MYCO_REFERENCE_HYPERVISOR=qemu`), for the R1 parity reference
run. It is not the parity run: no parity sample task was run, no model was called, nothing was
downloaded. The coordinator runs the parity sample (stage B) after verification.

**Update 2026-12-07: stage B is recorded at the end of this file** ([Stage B](#stage-b-the-parity-sample-runs-2026-12-06-to-2026-12-07)).
Five attempts were made. Attempt 5, under parity sample v2 and pre-registration v5, passed: all
five tasks MATCH. Attempt 4, under sample v1 and v4, is kept as run (10 of 10 scores equal,
`TASK_SEQUENCE_INVALID:1334ca3e`). The sections above are unchanged.

**Why QEMU and not UTM (lead ruling 2026-12-06 17:10Z).** The pre-registration says parity must
pass before any live R1 run. The UTM path drives UTM through `utmctl`, which fails in the
reference run's execution context with OSStatus -1743 although the Automation permission is
granted. The lead ruled: do not touch UTM or the macOS permission system; boot the same image in
plain QEMU with HVF; state the deviation in the pre-registration and in these notes; keep the
image, the in-guest controller, OSWorld's evaluator and the sample unchanged.

**Stated deviation (as in r1-public-prereg-v4.json `parity.reference`).** Only the hypervisor
differs from OSWorld's VMware reference: Homebrew's `qemu-system-aarch64` (QEMU 11.1.3) with HVF
boots the same unmodified split vmdk. VMware's virtual hardware (SVGA, its e1000e and NVMe) is
replaced by QEMU's equivalents (virtio-gpu at 1920x1080, QEMU's e1000e with the image's MAC,
QEMU's NVMe controller). UTM is no longer used. Round 2 extends the deviation text with:
- the full list of hardware differences, including the dropped HD Audio sound card, VMCI, HGFS,
  CD-ROM and camera;
- the fresh edk2 variable store;
- RTC time instead of VMware Tools sync;
- software rendering;
- QEMU mode's session-settled wait.

## Inputs

| item | value |
|---|---|
| Image | `Ubuntu-arm.zip` from `xlangai/ubuntu_osworld` @ `a5d9c3eaae98eebf6e3a0beb84e7e47cf72ae133`, sha256 `c9cb23c14be6f21c1ec4edb138d8c34486f1213c948f8d2683eef57116b89cc9` (verified at download), unzipped to `~/MycoVMs/parity-ref/image`; `Virtual Disk.vmdk` is a `twoGbMaxExtentSparse` descriptor with 12 extents |
| `Ubuntu.vmx` | `memsize 4096`, `numvcpus 2`, `firmware efi`, `nvme0`, `ethernet0.virtualDev e1000e`, `ethernet0.generatedAddress 00:0c:29:3f:19:95` |
| QEMU | `/opt/homebrew/bin/qemu-system-aarch64`, QEMU 11.1.3 |
| Firmware | `/opt/homebrew/share/qemu/edk2-aarch64-code.fd` (read-only pflash; edk2-stable202408); vars from a fresh copy of `edk2-arm-vars.fd` per start |
| OSWorld | the pinned checkout `0ad41bee56565efe7bb3c3a5ebc67590a1b8276f` with `desktop_env_providers.patch` applied; the provider came from `create_vm_manager_and_provider("utm-reference", None)` |
| Host | Apple M4 Pro, 24 GB RAM; free disk on `/System/Volumes/Data` 32 GiB before, during and after |

## The QEMU command line (the provider's `qemu_argv`, as run)

```
/opt/homebrew/bin/qemu-system-aarch64 \
  -name myco-parity-reference \
  -accel hvf -machine virt -cpu host -smp 2 -m 4096 \
  -drive if=pflash,format=raw,readonly=on,file=/opt/homebrew/share/qemu/edk2-aarch64-code.fd \
  -drive if=pflash,format=raw,file=~/MycoRuns/parity-ref-20261206/bringup/provider-run/run/disposable/efi-vars.fd \
  -drive "if=none,id=disk0,format=vmdk,snapshot=on,file=~/MycoVMs/parity-ref/image/Virtual Disk.vmdk" \
  -device nvme,serial=myco-ref,drive=disk0 \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:15000-:5000,hostfwd=tcp:127.0.0.1:19222-:9222,hostfwd=tcp:127.0.0.1:18006-:8006,hostfwd=tcp:127.0.0.1:18080-:8080 \
  -device e1000e,netdev=net0,mac=00:0c:29:3f:19:95 \
  -device virtio-gpu-pci,xres=1920,yres=1080 \
  -device qemu-xhci -device usb-kbd -device usb-tablet \
  -display none -monitor none \
  -serial file:~/MycoRuns/parity-ref-20261206/bringup/provider-run/run/serial.log \
  -daemonize -pidfile ~/MycoRuns/parity-ref-20261206/bringup/provider-run/run/disposable/qemu.pid
```

Run with `TMPDIR=<run>/disposable/`, so the temporary overlay that `snapshot=on` creates lands in
the scratch folder. `lsof` on the running QEMU showed every image file opened read-only (`r`:
`Virtual Disk.vmdk` and all 12 extents) and the overlay as `run/disposable/vl.ND9UZ3` (`u`,
29.7 MB at desktop_ready). `MYCO_REFERENCE_ENDPOINT` was `127.0.0.1:15000:19222:18006:18080`.

## Guest networking: what worked

The first NIC tried, QEMU's `e1000e` with the MAC from the image's `Ubuntu.vmx`, worked on the
first boot. That matches the VMware NIC model, so the guest's own network configuration needed
no change. The guest named it `enp0s2` and got `10.0.2.15/24` by DHCP from QEMU's user-mode
network. `virtio-net-pci` was not needed and was not tried. The image was not edited.

## Runs (all under the Myco VM lock, one VM job, headless)

| run | lock holder | what | result |
|---|---|---|---|
| a1 (17:25:26Z) | `parity-ref-explore-a1-e1000e` | raw QEMU (same argv shape), curl through the forwarded ports | `/screenshot` 200 after 25 s; stopped, scratch removed, lock released |
| provider (17:29:44Z) | `parity-ref-bringup` | provider start, evidence | start and evidence OK; my evidence script then crashed on its own `/execute` helper (passed bytes); its `finally` stopped QEMU cleanly (0.3 s) and the lock was released |
| **provider (17:30:22Z), the evidence run** | `parity-ref-bringup` | provider start → evidence → marker → revert → start → evidence → stop | all below |

### The evidence run (17:30:22Z to 17:32:15Z)

| step | result |
|---|---|
| `start_emulator` (launch + wait for `desktop_ready`) | ready after **24.2 s** (screenshot, accessibility tree and pyautogui through `/execute` all answered) |
| QEMU process | RSS 2.69 GB, 196% CPU at desktop_ready |
| `GET /screenshot` at desktop_ready | **HTTP 200, PNG**, 6,539 bytes (1920x1080; still black: GNOME was drawing) |
| `GET /accessibility` at desktop_ready | **HTTP 200**, body 177,017 bytes, **AT tree 161,876 chars**, 1,813 elements (gnome-shell, gsd-*, ibus, evolution-alarm-notify) |
| `/execute` pyautogui | `Size(width=1920, height=1080)` |
| `/execute` guest addresses | `lo 127.0.0.1/8`, `enp0s2 10.0.2.15/24` |
| 60 s later: `GET /screenshot` | **HTTP 200, PNG, 1,351,969 bytes**: the image's Ubuntu GNOME desktop (the 22.04 jellyfish wallpaper) with Chrome, Thunderbird, VS Code, VLC, LibreOffice Writer, Calc and Impress, GIMP and Files in the dock, plus a "Software Updates Available" notice |
| 60 s later: `GET /accessibility` | HTTP 200, body 189,245 bytes, AT 173,068 chars, 1,932 elements |
| write a marker in the guest | `/home/user/myco-disposable-marker` created |
| `revert_to_snapshot` | QEMU stopped (pid gone), `run/disposable` deleted, 0.3 s |
| `start_emulator` again | ready after **24.2 s**; the marker is **ABSENT**, so each start is the clean image |
| `GET /screenshot` / `/accessibility` after revert | HTTP 200 PNG 6,539 bytes; HTTP 200, AT 541 chars (the session was still starting) |
| `stop_emulator` | QEMU stopped (pid gone), `run/disposable` deleted, 0.3 s; free disk 32 GiB |
| after the lock was released | `pgrep -fl qemu-system`: empty |

Serial console excerpt (`run/serial.log`, second boot, escape codes stripped):

```
UEFI firmware (version edk2-stable202408-prebuilt.qemu.org built at 16:28:50 on Sep 12 2024)
BdsDxe: starting Boot0001 "UEFI QEMU NVMe Ctrl myco-ref 1" from PciRoot(0x0)/Pci(0x1,0x0)/NVMe(0x1,00-00-00-00-00-00-00-00)
/dev/nvme0n1p2: clean, 359628/2588672 files, 5802407/10354176 blocks
[  OK  ] Started Network Manager.
[  OK  ] Started osworld service.
[  OK  ] Started GNOME Display Manager.
```

## The image was not written

`stat -f '%m %z %N' ~/MycoVMs/parity-ref/image/* | shasum -a 256` (mtime, size and name of all
27 files) was `7e3b0d08633ef9221c2f3c19752a70f7657b51bdb34ba2d7cafa33e6cdbd50ac` before the first
boot and after the last stop. `ls -l` of the disk files, identical before and after:

```
1486749696 Aug  7 10:32:32 2025 Virtual Disk-s001.vmdk
2326659072 Aug  7 10:32:32 2025 Virtual Disk-s002.vmdk
4082040832 Aug  7 10:32:32 2025 Virtual Disk-s003.vmdk
4177723392 Aug  7 10:32:32 2025 Virtual Disk-s004.vmdk
 587005952 Aug  7 10:32:32 2025 Virtual Disk-s005.vmdk
     65536 Aug  5 11:30:39 2025 Virtual Disk-s006.vmdk
 171835392 Aug  7 10:32:32 2025 Virtual Disk-s007.vmdk
3367960576 Aug  7 10:32:32 2025 Virtual Disk-s008.vmdk
2953314304 Aug  7 10:31:34 2025 Virtual Disk-s009.vmdk
2522087424 Aug  7 10:32:32 2025 Virtual Disk-s010.vmdk
3385131008 Aug  7 10:32:32 2025 Virtual Disk-s011.vmdk
 153681920 Aug  5 11:29:56 2025 Virtual Disk-s012.vmdk
       994 Aug  7 10:31:23 2025 Virtual Disk.vmdk
```

Content hashes, so stage B or later checks can prove the image unchanged by content. These were
taken read-only (`shasum -a 256`, 46.8 s) after both bring-ups:

```
8112cc35c8252fbcfd7f8d6bc296cbfcd295be21a01c22022fb1066399467812  Virtual Disk.vmdk
31692166c965c57d6e43411ac6c376caf64099e47a662146d3e07e5eda893a2e  Virtual Disk-s001.vmdk
d7fce128f9906d717d21e32430c17b42405a02292933e8fd3a5779c2672b8e95  Virtual Disk-s002.vmdk
37e1f207a701636188ff3c6600e22540ccd87904b4315b051a3b6cc2f35dcb14  Virtual Disk-s003.vmdk
5afde4b582933e325589b957f7d4f6b07035b07c21e9a0e85030c761cfbb12d1  Virtual Disk-s004.vmdk
cd86a61ce0f03145ae93d30f5dcc1a69c0a4bd9ef72b4cb9008d02262d8bdca9  Virtual Disk-s005.vmdk
3c80b07cb112ac29c8a3edf47b96eb8fb07fec62e069edf7115d020041c9195c  Virtual Disk-s006.vmdk
abec73a47be9aabd769fc5793e2432cc805349683b6bb1cbc710df3693b029cd  Virtual Disk-s007.vmdk
508562f55faa811d5a69f0bf1f2d3c42d09116ea58674253cda8c196f0df7ae1  Virtual Disk-s008.vmdk
91f0f637655da1d738752128fe6aea71ba343d6e5358ed94ecb5da532b3ccc04  Virtual Disk-s009.vmdk
f7c89323f6e159c85b4280a98861e9bcea940ae15d50f3ff5b4bf60c0b09e75e  Virtual Disk-s010.vmdk
5cdc57e06cc5899f91eb9005770268f2c29c61b43734fed4e553f1cfc33167e4  Virtual Disk-s011.vmdk
a91f1841a55731b9928fd5e1001acad8107ab1b705b7ab0ae6dc3a1d33fc7970  Virtual Disk-s012.vmdk
```

The first line is the descriptor digest a QEMU-mode reference record carries as
`hypervisor.imageDescriptorSha256`.

## Observations for stage B

- `desktop_ready` passes about 24 s after launch, while the screen is still black and the
  session is still loading. **Corrected in round 2:** the probe is the same as the fleet's, but
  the state it sees is not. The fleet's `start.sh` starts X, D-Bus, AT-SPI and openbox before it
  execs the controller, so nothing is still loading when the probe passes. In this image the
  controller is a system service that starts before the display manager ("Started osworld
  service" precedes "Started GNOME Display Manager" in the serial log). QEMU mode now waits for
  the session to settle; see "Round 2" below.
- Chromium's debug port (guest 9222) does not answer at boot (`curl` gave no response in the
  exploration run). That is expected: OSWorld's task configs launch Chrome when a task needs it.
- The guest has outbound network through QEMU's user-mode NAT, as it had through VMware's NAT
  (`ethernet0.connectionType nat`).
- A "Software Updates Available" notice appears on the desktop about 60 s after boot. It comes
  from the image itself.
- Two colima VMs (the docker hosts) were already running on the host. They are not VM-lock jobs
  and were not touched; the reference guest was the only job under the lock.

## Round 2 (18:05:20Z to 18:06:33Z): the session-settled wait

After round 1's review (#1164), QEMU mode waits past `desktop_ready` until, on 3 polls in a row
2 s apart, the accessibility tree names `gnome-shell` and the screenshot PNG is at least 65,536
bytes. That threshold is about 10 times a flat frame and 20 times smaller than the drawn desktop:
- a flat 1920x1080 frame, black with only the cursor, was 6,539 bytes in every recorded
  mid-boot sample;
- the drawn desktop was 1,351,969 to 1,362,909 bytes.

The tree alone is not enough: the first boot's tree already listed `gnome-shell` while the
screen was still black. The wait has its own 180 s limit and is refused `DESKTOP_NOT_SETTLED`.

One short run under the VM lock (holder `parity-ref-bringup-round2`), through
`create_vm_manager_and_provider("utm-reference")`: start, revert, start, stop.

| step | desktop_ready | settled (start returned) | settle wait | at return |
|---|---|---|---|---|
| start 1 | 27.7 s | 35.4 s | 7.7 s | `/screenshot` 200, 1,362,909 bytes (the full desktop); AT 149,005 chars, 15 applications incl. gnome-shell, Nautilus, GNOME Software |
| start 2 (after revert) | 25.1 s | 34.6 s | 9.5 s | `/screenshot` 200, 1,362,715 bytes; AT 149,005 chars, same applications |

Revert and stop each took 0.3 s. The exact process match was checked against the real `ps`:
- while QEMU ran, it found exactly the running QEMU (pids 4771, then 4786);
- after revert and after stop, it found nothing;
- the disposable folder was deleted both times.

Free disk stayed at 32 GiB. `pgrep -fl qemu-system` was empty afterwards. The image metadata
digest was `7e3b0d08…50ac` before this run and is unchanged after it (see below).

Round 1's after-revert sample (black 6,539-byte PNG, empty desktop-frame) would now be refused by
the provider, not reported ready. The fake tests replay it.

## Artefacts (outside the repo)

`~/MycoRuns/parity-ref-20261206/bringup/`:
- `provider-run/`: `bringup.log` (full log), `screenshot-ready.png`, `screenshot-ready+60s.png`,
  `screenshot-after-revert.png`, `accessibility-{ready,ready+60s,after-revert}.json`,
  `run/serial.log` (second boot; `run/disposable` was deleted on stop).
- `a1-e1000e/`: the exploration run's `driver.log`, `serial.log`, `screenshot.png`,
  `accessibility.json`.
- `round2-settle/`: `bringup.log`, `screenshot-settled-boot1.png`, `screenshot-settled-boot2.png`,
  `run/serial.log`.

## Stage B: the parity sample runs (2026-12-06 to 2026-12-07)

The coordinator ran these under the Myco VM lock, one VM job at a time, headless and detached
under a watchdog, with a 15 GB disk floor. Each attempt ran the fleet half and then the reference
half. Grading used OSWorld's own `DesktopEnv.evaluate()` at `0ad41bee`, with no model.

**Common inputs:**
- Reference: QEMU + HVF, the same image as above.
- Host: `myco-mac-m4pro-24g`.
- Reference approval: #1148 comment 7466333556.

| Attempt | Myco main | Sample / pre-registration | Fleet image | Outcome | Fix |
|---|---|---|---|---|---|
| 1 (2026-12-06 22:56Z) | `5176f2ce` | v1 / v4 | `3031d3c7…` | Fleet setup stopped at `_download_setup`: `HF_FETCH_UNPINNED`. The asset pin refused Hugging Face's same-revision `resolve-cache` redirect. Stopped; no records. | #1169, fixed by #1170 (`105c4e7b`) |
| 2 (2026-12-07 10:52Z) | `105c4e7b` | v1 / v4 | `3031d3c7…` | Downloads passed. Every task's `open_file` setup step returned 500, because the fleet image had no `xdg-open`. Stopped; no records. | #1172, fixed by #1173 (`64f40663`, image `cdba5103…`) |
| 3 (2026-12-07 12:19Z) | `64f40663` | v1 / v4 | `cdba5103…` | Fleet half complete. The reference half refused the first `DesktopEnv`: OSWorld's recording updater gave `Unsupported recording code signature 835b3d6a…` on the ARM image. Stopped; fleet records kept; no reference records. | #1175, fixed by #1176 (`1c2b1dbc`): recording updater `off` for both arms |
| 4 (2026-12-07 13:34Z) | `1c2b1dbc` | v1 (`b1329c46…`) / v4 (`6c057461…`) | `cdba5103…` | Both halves complete, 10 records each, all scores equal across arms. `assessParity`: `passed: false`, `TASK_SEQUENCE_INVALID:1334ca3e`. The other four tasks MATCH. | #1179 (`2a545ac7`): sample v2 and pre-registration v5 |
| 5 (2026-12-07 16:28Z) | `2a545ac7` | v2 (`5cad5ed8…`) / v5 (`3dcea5a3…`) | `cdba5103…` | Both halves complete, 10 records each. `assessParity`: **`passed: true`**, no reasons, all five tasks MATCH. | none |

### Attempt 4, as run (sample v1)

| Task | Fleet known-good / known-bad | Reference known-good / known-bad | `assessParity` |
|---|---|---|---|
| `1334ca3e` | 0.0 / 0.0 | 0.0 / 0.0 | SEQUENCE_INVALID |
| `2bd59342` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `3ef2b351` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `d53ff5ee` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `ef9d12bd` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |

**`1334ca3e` is flagged non-discriminating under v1.**
- **What the grader needs:** the saved sheet's zoom below 260 (`compare_table`, rule zoom `lt` 260).
- **What v1's known-good did:** it opened LibreOffice's Search Commands with Shift+Esc, typed "Zoom Out" and pressed Enter, five times. On both arms it was a no-op. In attempt 4's own OSWorld file cache:
  - the seed was at zoom 260 and the gold at 95;
  - the saved result was rewritten by LibreOffice (7,470 bytes against the seed's 7,176) but still at zoom 260.
- **v1's known-bad** ("Zoom In" by the same route) was a no-op too.

So the pair could not show separation on either arm. Attempt 4's records are kept as they are and are not reused under v2: `assessParity` refuses a record whose `sampleSha256` differs from the sample being assessed (`RECORD_OTHER_SAMPLE`).

### Attempt 5 (sample v2): parity passes

Sample v2 changes only `1334ca3e`'s two sequences:
- known-good: Ctrl+scroll down three times over the grid;
- known-bad: Ctrl+scroll up once.

The task list and the other four tasks are unchanged. Pre-registration v5 points at v2 (#1179; lead rulings 2026-12-07 14:5xZ, 15:2xZ and 15:3xZ). All five tasks were rerun on both arms, and no v1 record was mixed in.

| Task | Fleet known-good / known-bad | Reference known-good / known-bad | `assessParity` |
|---|---|---|---|
| `1334ca3e` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `2bd59342` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `3ef2b351` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `d53ff5ee` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |
| `ef9d12bd` | 1.0 / 0.0 | 1.0 / 0.0 | MATCH |

**Run details:**
- **Timing and exits:** fleet 16:28:25Z to 16:30:55Z, reference 16:30:55Z to 16:44:55Z, both exit 0.
- **Records:** every record has `error: null` and `recordingUpdate: "off"`, and every reference record has `hypervisor.mode: "qemu"`.
- **Assessment:** `assessParity` ran from the attempt's own checkout (`2a545ac7`) with sample v2 and pre-registration v5.
- **Clean finish:** the lock was released, the watchdog logged `END drive rc=0`, and no QEMU or fleet container was left. Free disk went from 22 to 21 GB.

### Stage B artefacts (outside the repo)

`~/MycoRuns/parity-20261206/`:

| Attempt | Fleet records | Reference records |
|---|---|---|
| 5 (top level) | `parity-fleet.jsonl`, sha256 `5935c6686514a6f1d743c05b39161bba41378175562c18a45cc70fd61750151f` | `parity-reference.jsonl`, sha256 `f8994f9830bab528e4e4c33323c9573bfbf250b611fbbc64cae27897f248d7ee` |
| 4 (`attempt4-1c2b1dbc/`) | `parity-fleet.jsonl`, sha256 `b3e51e55acd0dc1ed7c4acfeadbeb0a7c00d46cc9eca5e8b18bc8b53ba8c3a20` | `parity-reference.jsonl`, sha256 `ce2814773e25c58668ca83e2f8b9d584c97493f4ceb523c82a1d38507ac117d2` |

- `attempt1-5176f2ce/`, `attempt2-105c4e7b/` and `attempt3-64f40663/` hold those attempts' logs, and for attempt 3 its fleet records.
- Every attempt folder has `progress.log`, `watchdog.log`, `fleet.log` and, where reached, `reference.log`.
- `drive.sh` and `watchdog.sh` are the operator scripts.

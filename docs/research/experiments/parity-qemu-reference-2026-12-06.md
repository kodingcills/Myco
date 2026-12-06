# Parity reference guest: plain QEMU + HVF bring-up (2026-12-06)

**What this is.** One bring-up of OSWorld's reference guest image through the `utm-reference`
provider's new plain QEMU mode (`MYCO_REFERENCE_HYPERVISOR=qemu`), for the R1 parity reference
run. It is not the parity run: no parity sample task was run, no model was called, nothing was
downloaded. The coordinator runs the parity sample (stage B) after verification.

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
QEMU's NVMe controller). UTM is no longer used.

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

## Observations for stage B

- `desktop_ready` passes about 24 s after launch, while the screen is still black and the
  session is still loading; the full desktop is drawn by about 60 s later. The fleet uses the same
  probe. Stage B should check whether the parity tasks' setup steps are sensitive to this (the
  fleet and the reference get the same probe, so it is not a parity asymmetry in itself).
- Chromium's debug port (guest 9222) does not answer at boot (`curl` gave no response in the
  exploration run). That is expected: OSWorld's task configs launch Chrome when a task needs it.
- The guest has outbound network through QEMU's user-mode NAT, as it had through VMware's NAT
  (`ethernet0.connectionType nat`).
- A "Software Updates Available" notice appears on the desktop about 60 s after boot. It comes
  from the image itself.
- Two colima VMs (the docker hosts) were already running on the host. They are not VM-lock jobs
  and were not touched; the reference guest was the only job under the lock.

## Artefacts (outside the repo)

`~/MycoRuns/parity-ref-20261206/bringup/`:
- `provider-run/`: `bringup.log` (full log), `screenshot-ready.png`, `screenshot-ready+60s.png`,
  `screenshot-after-revert.png`, `accessibility-{ready,ready+60s,after-revert}.json`,
  `run/serial.log` (second boot; `run/disposable` was deleted on stop).
- `a1-e1000e/`: the exploration run's `driver.log`, `serial.log`, `screenshot.png`,
  `accessibility.json`.

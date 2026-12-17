# Host requirements for the public-benchmark R1 (OSWorld LibreOffice subset)

> **Nothing here was downloaded, pulled, built or started by this PR.** No VM, container,
> image or paid box was used to write this page (lead hard limit). The fleet numbers and the
> reference-image numbers below were measured or read by the coordinator on the owner's Mac
> and posted on #741; they are quoted exactly, with their source comment. A second VM or any
> paid box needs Tiffany's OK.

Since the lead's **14:05Z ruling** ([#741, comment 7220313158](https://github.com/kodingcills/Myco/pull/741#issuecomment-7220313158))
the R1 host is the **Myco Linux fleet**: lightweight Linux desktops (one container each) that
run OSWorld's own task configs, setup steps, controller server and evaluator at the pin
`0ad41bee56565efe7bb3c3a5ebc67590a1b8276f`, through the `myco-fleet` DesktopEnv provider.
OSWorld's own VM image is **only the parity reference** (15:21Z ruling), never an R1 host.

## 1. The R1 host: the Myco Linux fleet

What runs:
- **One container per desktop**, from `src/benchmark/upstream/fleet/Dockerfile`: Ubuntu 22.04,
  Xvfb at 1920x1080, a session D-Bus, the AT-SPI bus and registry (started before any
  LibreOffice), openbox, LibreOffice Calc, Writer and Impress with the GTK3 VCL plugin,
  PyAutoGUI 0.9.54 and python3-xlib 0.15 (hash-pinned), and OSWorld's own
  `desktop_env/server` at the pin, byte-verified and run unmodified on guest port 5000.
  A fresh container per task is the reset (no snapshots). Ports are published on 127.0.0.1 only.
- **X authority and session type (#1090).** python3-xlib 0.15 refuses to open the display
  without `~/.Xauthority`, so a container without one exits at the controller's
  `import pyautogui` and every trial fails at `env.reset`. The image ships
  `/home/user/.Xauthority` empty, owned by `user`, mode 0600. `start.sh` writes a fresh
  MIT-MAGIC-COOKIE-1 into it per container and starts Xvfb with `-auth` on that file (still
  `-nolisten tcp`), so an X client without the cookie is refused. `XAUTHORITY` names that one
  file for the controller, everything it starts, and `docker exec`. `XDG_SESSION_TYPE=x11`, as
  OSWorld's GNOME X11 session sets it, makes pyscreeze take the controller's screenshots with
  scrot; without it `/screenshot` raises. CI's `fleet image` job builds the image and needs
  `/screenshot` and `/accessibility` to answer within 90 s of `docker run`
  (`test/benchmark/osworld-fleet-image.test.ts`; locally they answered in about 2 s).
- **On the host:** OSWorld's standard Claude runner (`scripts/python/run_multienv_claude.py`)
  with the documented patches (gate hook, `myco-fleet` provider choice, provider registration),
  OSWorld's host-side Python requirements at the pin, the docker CLI, and
  `src/benchmark/upstream/fleet` and `src/benchmark/upstream` (the Hugging Face asset pin,
  #1021) on `PYTHONPATH`. `MYCO_FLEET_IMAGE` names the image by digest
  (`name@sha256:...`); the provider refuses anything else.
- **The `myco-gate` MCP server**, for arm (b) only (a Node process, started once per DONE check).
- **For arm (c), the self-check probe's OS sandbox (#817):** the runner host must be Linux with
  util-linux (`unshare`, `mount`, `pivot_root`, `umount`, `setpriv`), `/bin/bash`, and
  unprivileged user namespaces. On Ubuntu 24.04 that means
  `sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (the same step CI's `check` jobs
  run); on Ubuntu 22.04 and Debian they are allowed by default. The runner's working directory
  (the OSWorld checkout, holding `cache/` and `evaluation_examples/`) must not be `/`, inside
  `/usr`, `/bin`, `/sbin` or `/lib*`, or hold the interpreter's prefix: the sandbox refuses such
  a layout. If the sandbox cannot be built, every self-check probe reports
  `isolation-unavailable` and `analyzePublicR1` refuses arm (c). The sandbox has no `/dev`, so
  the interpreter must seed itself with the `getrandom()` system call, as distribution Pythons
  (3.11 to 3.14) do. A build that falls back to `/dev/urandom` (seen with a uv-managed CPython
  3.14) stops at start-up inside the sandbox: every probe reports `failed`, which fails closed
  but leaves arm (c) without a dump. On the trial Mac the runner therefore runs on Linux, in the
  runner image inside the colima VM `myco-r1` (section 1b, #1187); a macOS runner reports
  `isolation-unavailable` for every probe.

**Runner quirk.** The pinned Claude runner always imports `desktop_env.providers.aws.manager`
to look up an AMI id, even when the provider is not AWS. So the host needs `boto3` installed,
but not AWS credentials.

## 1b. The Linux R1 runner (arm (c)'s sandbox; #1187)

Arm (c)'s self-check sandbox is Linux-only, so the runner itself runs on Linux: a container from
`src/benchmark/upstream/runner/Dockerfile`, in the same docker VM as the fleet desktops (on the
trial Mac, colima profile `myco-r1`). The image holds the whole pinned runner path: Ubuntu 24.04
with its distribution Python 3.12 (seeded by `getrandom()`) and util-linux; OSWorld at the pin
with both documented patches; the runner's Python imports, hash-pinned
(`requirements-runner.txt`, wheels only, and `requirements-runner-sdist.txt` for fastdtw, odfpy
and oauth2client 3.0.0, which have no aarch64 wheel; pydrive 1.2.1 needs that oauth2client); this Myco commit with its locked Node dependencies; Node 24
and the docker CLI, checksum-pinned; and Claude Code at a pinned version for the $0 route. Its
build fails unless the runner path imports. It holds no key, token or login.

**The setup step (once per VM).** Ubuntu 24.04 restricts unprivileged user namespaces through
AppArmor. Lift it in the runner VM only, on every start, with the colima `provision` entry in
[`src/benchmark/upstream/runner/colima-provision.yaml`](../../../src/benchmark/upstream/runner/colima-provision.yaml)
(`sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, `mode: system`). A container is
subject to its VM's kernel setting, so nothing else can lift it. `myco-r1` has had this entry
since 2026-12-07 (#1148).

**Outsider instructions (any Linux docker host, or a Linux VM on a Mac).**

1. Apply the setup step (on a plain Ubuntu 24.04 host: the same `sysctl` as root, persisted in
   `/etc/sysctl.d/`), and check that `sysctl -n kernel.apparmor_restrict_unprivileged_userns`
   prints `0`.
2. Build the fleet image (section 1) and the runner image from one clean Myco commit:
   `git archive HEAD | docker build -f src/benchmark/upstream/runner/Dockerfile -t myco-r1-runner:<sha8> -`.
   Refer to both by digest (`name@sha256:...`): push them to a registry (the trial Mac uses
   `127.0.0.1:55097`) and use the digest docker reports.
3. Log Claude Code in once, into a directory of its own on the docker host (for example by running
   `claude` from the image with that directory mounted and `CLAUDE_CONFIG_DIR` set). The directory
   holds the login; keep it out of every image, log and shared folder.
4. Run the preflight. It must print `"expected": true` for every case and exit 0:
   `bash scripts/r1-runner-docker.sh <runner image@sha256> <results dir> <claude config dir> preflight`.
5. Run a trial directly through the wrapper: `bash scripts/r1-runner-docker.sh <runner image@sha256> <results dir> <claude config dir> launch --results-root <results dir> --run-prefix P --task ID --arm ARM --provider myco-fleet --model M --max-steps 32 --task-timeout 100 --turn-timeout 100 --image <fleet image@sha256> [--gate-cmd CMD]`.
   The image fixes `--osworld`, `--python` and `--claude` to its own.

**Measured R1 evidence trials (`scripts/r1-evidence-watchdog.sh` / `scripts/r1-evidence-drive.sh`, #1193).**
Measured trials run under the watchdog and evidence driver with `MYCO_R1_RUNNER_IMAGE` (the
runner image by digest) and `MYCO_R1_CLAUDE_CONFIG_DIR` (the absolute plain path on the docker
host holding Claude Code's login) set in the environment:

```sh
MYCO_R1_RUNNER_IMAGE=<runner image@sha256:...> \
MYCO_R1_CLAUDE_CONFIG_DIR=<claude config dir> \
  nohup bash scripts/r1-evidence-watchdog.sh - <myco checkout> - <fleet image@sha256:...> \
    <task id> <arm> <run prefix> <results root> - "<gate cmd or empty>" &
```

- The driver launches the runner through `scripts/r1-runner-docker.sh` with
  `MYCO_R1_RUNNER_CONTAINER_NAME=myco-r1-runner-<run id>`, keeping every driver and watchdog
  guarantee: the VM lock is held for the whole trial; the watchdog's new session, wall cap, disk
  floor and always-`END` apply unchanged; `RECORD.md` is written from the run stamp; and the
  sweep stops both host trial processes and the named container (`docker kill --signal=TERM`,
  grace, then `docker kill` and `docker rm -f`) and confirms the container is absent via
  `docker container inspect` before the VM lock is released (or hands the lock to the keeper,
  exit 125). Every docker call in the sweep and keeper is bounded to 5 s (`r1-trial-procs.py
  docker`) and the sweep is wall-clock capped (<= 90 s direct, <= 95 s if a group signal
  interrupts an in-flight 5 s call mid-sweep, leaving >= 25 s under the watchdog's 120 s
  SIGKILL; the watchdog refuses `MYCO_R1_WATCHDOG_KILL_GRACE_S` below `drive_kill_grace + 35 s`),
  so the exit-125 keeper always starts before the watchdog's SIGKILL even when docker hangs or is
  slow.
- Because the runner image fixes `--osworld`, `--python` and `--claude`, those three arguments
  need not exist on the host in Linux runner mode (pass `-` or host paths).
- **Arm (c) (`self-check`)** requires `MYCO_R1_RUNNER_IMAGE` (refused before taking the lock
  with `RUNNER_IMAGE_REQUIRED`, exit 2, if unset). After launch, `scripts/r1-stamp-check.ts`
  refuses any `self-check` stamp whose `runnerHost` is missing or not Linux
  (`RUNNER_HOST_NOT_LINUX`, exit 31) or shows blocked user namespaces (`RUNNER_USERNS_BLOCKED`,
  exit 32: `apparmorRestrictUnprivilegedUserns` not `"0"`/null, `unprivilegedUsernsClone` not
  `"1"`/null, or `maxUserNamespaces` not a positive integer), writing no `RECORD.md` line.
- **Runner image digest (#1186 round 2, pre-registration v7).** In runner mode, after taking the
  lock and before the launch, the driver reads the image's `RepoDigests` with
  `docker image inspect` and passes the digest docker resolved for the requested repository to
  the launcher (`--runner-image-digest`), which seals it in the stamp's `runnerImageDigest`
  (`null` on a host launch). An image docker cannot resolve so is refused
  (`RUNNER_IMAGE_NOT_RESOLVED`, exit 2). After the launch the stamp check refuses, with no
  `RECORD.md` line and a `REFUSED` line in `progress.log`, a stamp with no `runnerImageDigest`,
  an arm (c) stamp with `null`, or a runner digest other than v7's
  `harness.runner.runnerImageDigest` (`RUNNER_IMAGE_DIGEST_NOT_REGISTERED`, exit 33). While a
  record holds the placeholder `PENDING_REBUILD_FROM_MAIN`, every runner trial is refused this
  way. v7 now registers the image built from PR #1198's commit `d885cdc7`
  (`sha256:7d3287254ad3f9c8a2bfa3f553c4092163e5a969ec26d94ab021d69a758e0249`).
- **Launch binding (#1186 round 3).** The pin binds runner trials only; a host launch of arm (a)
  or (b) records `null` and is bound to a proven host launch instead. The stamp check (exit 33)
  accepts `null` only with `runnerHost.container` `false`, a digest only with `true`, and
  refuses a missing or malformed `runnerHost`. The driver passes the check what it did (the
  digest it resolved, or `host`), and a stamp that differs is refused. The runner image's
  `launch` entrypoint and `scripts/r1-runner-docker.sh … launch` refuse to start without exactly
  one `--runner-image-digest sha256:<64 hex>`, and the launcher refuses a launch in a container
  without one (`RUNNER_IMAGE_DIGEST_REQUIRED`, exit 2).
- **Which pre-registration the stamp check reads (#1399).** It follows the driver's mode, which
  the driver passes on the check's argv. Nothing the runner writes chooses it.
  - R1 mode reads `R1_CURRENT_PREREG` (v7), exactly as before.
  - R2 mode reads `R2_CURRENT_PREREG` (`src/benchmark/upstream/prereg.ts`). Exit 30 then holds
    every desktop to R2's `harness.provider.imageDigest`, and exit 33 holds the runner to R2's
    `harness.runner.runnerImageDigest`.
  - `R2_CURRENT_PREREG` names the unfrozen R2 draft for now, so every R2 trial is plumbing. The
    draft pins no runner digest, so every R2 runner trial is refused with
    `RUNNER_IMAGE_DIGEST_NOT_IN_PREREG` (exit 35). Freezing R2 swaps the constant for the frozen
    file.
  - The check's stderr is kept in `drive-logs/<run id>/stamp-check.log`. Its `STAMP_PREREG` line
    (mode, file, the file's SHA-256, its status and the digests it registers) is copied to
    `progress.log`, on a refusal too. The check reads the file only once the stamp itself has
    passed, so a refusal from 20 to 29 logs `STAMP_PREREG none`.
- **Arms (a) (`no-gate`) and (b) (`gate-before-done`)** are unaffected when
  `MYCO_R1_RUNNER_IMAGE` is unset, and may also run through the Linux runner image when set.

`scripts/r1-runner-docker.sh` starts the container with `--network host` (the desktops are
published on the docker host's 127.0.0.1), the docker socket and its group, the results and
Claude config mounts, `CLAUDE_CONFIG_DIR` as a path only, and three security options:
`seccomp=unconfined`, `apparmor=unconfined` and `systempaths=unconfined`. Docker's default
profiles refuse the sandbox's user namespace (seccomp), its mounts (AppArmor) and its proc mount
(the masked `/proc` paths). Measured in `myco-r1`, any one option alone, and any two, still give
`isolation-unavailable`. The container is never `--privileged`. The sandbox inside it still runs
with no capabilities, `no_new_privs`, an empty network namespace and a read-only root.

**What the preflight checks** (`scripts/r1-sandbox-preflight.py`, the gate's own
`probe_attempt`, a fake desktop on 127.0.0.1, no model):

| case | expected |
|---|---|
| `clean` | `ok`: the sandbox reached `MYCO_SANDBOX_READY` and the probe reached the desktop over descriptor 3 |
| `escape` | never `ok`: a probe trying TCP to the host's loopback, reading a runner file and writing next to it is refused (`failed`) |
| `mutant-no-net`, `mutant-host-root-kept` | `ok`: the same probe escapes when `--net` is dropped or the host root is kept, so the escape case is live |
| `blocked` | `isolation-unavailable`: a fake `unshare` failing as Ubuntu 24.04 does at `=1` |
| `host` | the OS, kernel and the three user-namespace sysctls |

**Run stamp.** Every launch records `runnerHost` in `myco-run-stamp.json`: the OS, kernel
release, architecture, whether it ran in a container, and
`kernel.apparmor_restrict_unprivileged_userns`, `kernel.unprivileged_userns_clone` and
`user.max_user_namespaces`. The field is inside the stamp's digest. No pre-registration up to v6
registers it; the v6-to-final follow-up (#1186) does.

**Disk.** The runner image is about 4.9 GB, mostly torch (pulled in by easyocr, which
OSWorld's document metrics import at load). Budget about 10 GB of free docker-VM disk for a
build. The trial Mac's `myco-r1` docker disk is 16 GiB, shared with the fleet images.

### Measured so far (probe image, not yet the R1 image)

Coordinator, measured 2026-11-27 on the owner's Mac inside the existing colima VM (2 CPU /
4 GiB), [#741 comment 7220806056](https://github.com/kodingcills/Myco/pull/741#issuecomment-7220806056)
(files: `docs/research/experiments/fleet-first-numbers-2026-11-27/`). The desktop was the #744
**probe** image (debian:bookworm-slim, Xvfb, a minimal WM, LibreOffice Calc with the X11
plugin, python3, flask, uno), **not yet OSWorld's controller**. Nothing projected.

| metric | fleet (probe) | Windows trial VM |
|---|---|---|
| RAM per desktop, Calc idle with a CSV open | 87 MiB (`docker stats`), 88 MiB (cgroup) | 6 GiB pinned |
| Cold start to Calc window open | median 0.59 s, max 0.70 s (0.88 s from `docker run`) | n/a |
| Cold start to Calc painted | median 1.09 s, max 1.21 s | n/a |
| Reset per trial | the cold start (a fresh container) | 134–152 s quiet, 180–280 s planned, plus ~100 s redeploy |
| Max concurrent desktops | **28**, with no failures (stopped by a 400 MiB free floor in colima; host memory guard never tripped) | **1** |
| Image size | 1.18 GB on disk | n/a |

Ladder (K, time to all-ready, total RAM): 1: 0.91 s, 87 MiB · 4: 0.99 s, 344 · 8: 1.03 s, 686 ·
12: 1.39 s, 1034 · 16: 2.77 s, 1380 · 20: 2.31 s, 1726 · 24: 2.25 s, 2074 · 28: 2.44 s, 2469 MiB.
Unrelated containers held about 535 MiB of colima throughout.

The probe had two gaps for OSWorld's controller: no accessibility tree (the X11 VCL plugin has
no AT-SPI bridge) and no pyautogui/python-xlib. The R1 image closes both (14:37Z ruling), which
raises RAM per desktop, and the probe numbers were idle only. **They must be re-measured on
the R1 image, idle and actively driven, before any public claim.**

### Re-measuring (the coordinator runs this locally; this PR cannot)

`src/benchmark/upstream/fleet/measure.sh` extends the #744 script to the R1 image:

```sh
export HOST_LABEL="Apple M4 Pro 24 GiB; colima default 2 CPU / 4 GiB"   # required
export IMAGE=myco-osworld-desktop:local OUT_DIR=$PWD/fleet-measure-out
bash src/benchmark/upstream/fleet/measure.sh build        # image size and id
bash src/benchmark/upstream/fleet/measure.sh cold 5       # cold start and RAM per desktop
bash src/benchmark/upstream/fleet/measure.sh scale        # max concurrency, idle and driven
bash src/benchmark/upstream/fleet/measure.sh active 4     # 4 desktops driven at once
```

- **Cold start:** `docker run` → the controller answers `/screenshot` → `/accessibility`
  returns an AT-SPI desktop tree → Calc, launched through the controller's `/setup/launch`, is
  visible in that tree. Then RAM per desktop with Calc open (`docker stats`, cgroup).
- **Max concurrency:** parallel steps 1, 2, 4, 6, 8, 10, 12, 16, 20, 24, each behind the
  **host memory guard**: stop before a step when host swap free is under 300 MB, host free
  memory is under 20%, or the step would add more than ~1 GiB; and keep the docker VM out of
  OOM (400 MiB floor).
- **Actively driven** (14:37Z): at each step (and in `active K`), every desktop runs scripted
  pyautogui rounds through the controller's `/execute` (click, type a value and a formula,
  undo) for `DRIVE_S` seconds, no model. It records rounds ok/failed, p50/p95 latency and RAM
  while driven.
- Every line of `raw.jsonl` carries the host label, the host OS and arch, and the docker VM's
  CPUs and memory. Only containers named `myco-fleet-measure-*` are created or removed.

## 2. The parity reference run (not run; waits for Tiffany's OK)

The parity check ([`r1-parity-sample.json`](r1-parity-sample.json); "parity must pass before
any live run") scores five pre-declared tasks' scripted known-good and known-bad sequences
with upstream `DesktopEnv.evaluate()` on the fleet and on OSWorld's reference environment.

**Reference environment (15:21Z ruling, [#741 comment 7221935698](https://github.com/kodingcills/Myco/pull/741#issuecomment-7221935698)):**
OSWorld's own guest image `Ubuntu-arm.zip`, its in-guest controller and OSWorld's evaluator,
unchanged, booted in **UTM (QEMU with HVF)**. **Stated deviation** from OSWorld's VMware
reference: only the hypervisor differs. UTM is $0, needs no account and is already installed.
Never VMware Fusion: its download needs a Broadcom account, which breaks the "$0, no
accounts" condition.

**Hypervisor change (lead ruling 2026-12-06 17:10Z): plain QEMU with HVF, no UTM.** `utmctl`
fails in the execution context the reference run uses (OSStatus -1743, although the Automation
permission is granted), so the reference boots the same image in Homebrew's
`qemu-system-aarch64` (QEMU 11.1.3) with HVF instead of UTM. UTM and the macOS permission
system are not touched. The image, its in-guest controller, OSWorld's evaluator and the parity
sample are unchanged. This is recorded in the v4 pre-registration
(`parity.reference.hypervisor`, `deviation`, `hypervisorNote`). The provider is still
`utm-reference` (`utm_reference_provider.py`); `MYCO_REFERENCE_HYPERVISOR=qemu` selects its plain
QEMU mode:

| setting | value | why |
|---|---|---|
| Accelerator, machine, CPU | `-accel hvf -machine virt -cpu host` | Apple-silicon guest at native speed |
| vCPU, RAM | `-smp 2 -m 4096` | the image's `Ubuntu.vmx` (`numvcpus 2`, `memsize 4096`) |
| Firmware | edk2 `edk2-aarch64-code.fd` (read-only pflash) and a fresh copy of `edk2-arm-vars.fd` per start | the image boots by EFI |
| Disk | the unmodified split `Virtual Disk.vmdk` on an NVMe controller, `snapshot=on` | every guest write goes to QEMU's temporary overlay in the run's scratch folder (`TMPDIR`), deleted on stop, so each start is the clean image and the image is never written (UTM's `--disposable` did the same) |
| NIC | `e1000e`, MAC `00:0c:29:3f:19:95` | the image's `Ubuntu.vmx` NIC model and MAC; the guest's own network config gets a DHCP lease (`enp0s2`, 10.0.2.15) unchanged |
| Network | user-mode, `hostfwd` from `127.0.0.1` only to guest 5000, 9222, 8006, 8080 | the ports DesktopEnv reads from `MYCO_REFERENCE_ENDPOINT` |
| Display | `virtio-gpu-pci` at 1920x1080, `-display none` | headless; OSWorld's screen size |
| Process | `-daemonize -pidfile`, serial console to `serial.log` in the run folder | stop signals only processes whose command line is exactly this run's QEMU (its binary, its name, this run's `-pidfile` last), found in the process table, so a QEMU with no pidfile is stopped too and a reused pid never is; then it deletes the scratch folder. A failed start does the same. |
| Readiness | the fleet's `desktop_ready`, then a session-settled wait (QEMU mode only) | the guest's controller is a system service that answers before GNOME draws, so `desktop_ready` alone passes on a black screen. QEMU mode also waits, with its own 180 s limit (`DESKTOP_NOT_SETTLED`), until 3 polls in a row, 2 s apart, show `gnome-shell` in the accessibility tree and a screenshot PNG of at least 65,536 bytes (a flat 1920x1080 frame is 6,539 bytes, the drawn desktop about 1.36 MB). Measured 2026-12-06: ready at 25 to 28 s, settled at 35 s. |

Hardware differences from the image's `Ubuntu.vmx` (all stated in v4's `deviation`): virtio-gpu
without 3D acceleration (GNOME renders in software) for VMware SVGA; `usb-kbd` and `usb-tablet`
on xHCI; a fresh edk2 variable store instead of `Ubuntu.nvram`; the guest clock from QEMU's RTC
and the guest's own time service instead of VMware Tools sync; no sound card (VMware's HD Audio
is dropped), VMCI, HGFS shared folder, SATA CD-ROM or USB camera. CPU (host, 2 vCPU), RAM and
the NVMe disk bus match.

**The hypervisor is recorded and checked.** `osworld_parity.py --env reference` reads the
current pre-registration (`R1_CURRENT_PREREG`) and refuses (`REFERENCE_HYPERVISOR_NOT_REGISTERED`)
unless `MYCO_REFERENCE_HYPERVISOR` selects the mode it registers (`qemu` under v4). Every
reference record carries `hypervisor`: the mode, QEMU's version line and the SHA-256 of the vmdk
descriptor. `assessParity` takes the pre-registration itself (never a mode), derives the
registered mode from it (`parityReferenceMode`), refuses a reference record without it or with
another (`RECORD_HYPERVISOR_MISSING`, `RECORD_HYPERVISOR_WRONG`) and records the mode it assessed
under; `analyzePublicR1` refuses an assessment made under any mode but its own pre-registration's
(`PARITY_REFERENCE_MODE_MISMATCH`, `PARITY_NOT_PASSED`).

**Guest to host.** The forwards are inbound and bound to 127.0.0.1 only, but QEMU's user-mode
network also lets the guest reach the host's own loopback services at 10.0.2.2, as UTM's
emulated VLAN did. No agent runs in the guest during parity, only the scripted sequences.

The provider refuses with a code when the image (`REFERENCE_IMAGE_MISSING`), firmware
(`REFERENCE_FIRMWARE_MISSING`) or QEMU binary (`REFERENCE_QEMU_MISSING`) is missing, the
endpoint or its ports are invalid (`REFERENCE_ENDPOINT_INVALID`), or the run folder is not an
absolute path or is, holds or sits inside the image's folder (`REFERENCE_RUN_DIR_INVALID`). Bring-up (2026-12-06, one run under the VM lock):
[parity-qemu-reference-2026-12-06.md](../../research/experiments/parity-qemu-reference-2026-12-06.md).

**The image, exactly** (coordinator, from OSWorld's own sources, nothing downloaded;
[#741 comment 7221627161](https://github.com/kodingcills/Myco/pull/741#issuecomment-7221627161)):

| item | value | source |
|---|---|---|
| Image a Mac gets | `Ubuntu-arm.zip`, `huggingface.co/datasets/xlangai/ubuntu_osworld/resolve/main/Ubuntu-arm.zip` | `desktop_env/providers/vmware/manager.py:27,35` @ `0ad41bee` |
| Download | **12,287,865,453 bytes (12.29 GB)** | HF dataset tree API |
| On disk after unzip | **25,215,685,544 bytes (25.2 GB)**: 27 files, a split `Virtual Disk*.vmdk` | the zip's central directory, read over HTTP range requests |
| Guest config (`Ubuntu.vmx`) | `memsize = 4096` (4 GiB RAM), `numvcpus = 2`, EFI, `guestOS = arm-ubuntu-64`, NVMe disk | inside the zip |
| Peak disk, OSWorld's download-then-unzip path | 12.29 + 25.2 = **about 37.5 GB** | |
| Docker provider image (not used) | `Ubuntu.qcow2.zip`, 12.27 GB (x86_64); defaults `RAM_SIZE 4G`, `CPU_CORES 4`, `DISK_SIZE 32G`; needs `/dev/kvm` for speed | `desktop_env/providers/docker/provider.py:57`, `:134-141` |

The Docker provider would mean x86 emulation without KVM on this Apple-silicon Mac, so it is
not viable for parity.

**Host check, read-only (Apple M4 Pro, 24 GB RAM, 14 CPU), from the same comment:**
- **Disk:** about **30 GB free** on the system volume. Neither path fits: the standard path
  needs about 37.5 GB; streaming the vmdk straight out of the remote zip needs 25.2 GB and
  would leave about 5 GB, too little alongside the Windows VM work.
- **RAM:** 4 GiB for the guest fits on its own (system-wide free memory 52%, swap free
  1.4 GB). It cannot run at the same time as the Windows VM (6 GiB) or a fleet measurement.

**Exact host requirement for the reference run:**
1. **At least about 40 GB free** on the volume that holds the VM (25.2 GB image plus working
   margin, or 37.5 GB for OSWorld's standard unzip), from freeing space on the system volume
   or from an external disk. Nothing downloads until Tiffany answers this disk question.
2. **4 GiB guest RAM, 2 vCPU**, and **one heavy VM at a time** under the VM lock: not alongside
   the Windows VM or a fleet measurement.
3. **$0 and no accounts:** Homebrew QEMU (UTM before the 17:10Z ruling), already installed. No
   paid box.
4. **Operator steps, plain QEMU (from 2026-12-06 17:10Z):** with the image unzipped (it is, at
   the operator's VM folder, sha256-verified), hold the VM lock and run
   `osworld_parity.py --env reference --reference-approved <the approving comment URL>` with
   `MYCO_REFERENCE_HYPERVISOR=qemu`, `MYCO_REFERENCE_IMAGE` (the absolute path of
   `Virtual Disk.vmdk`), `MYCO_REFERENCE_RUN_DIR` (an absolute scratch folder) and
   `MYCO_REFERENCE_ENDPOINT` (`127.0.0.1:<server>:<chromium>:<vnc>:<vlc>`, four distinct free
   ports). `MYCO_REFERENCE_QEMU`, `MYCO_REFERENCE_FIRMWARE` and
   `MYCO_REFERENCE_FIRMWARE_VARS` override the Homebrew paths.
5. **Operator steps, UTM (superseded by 17:10Z, kept for the record):** unzip `Ubuntu-arm.zip`; import the split vmdk
   into a new UTM VM (QEMU backend, HVF) with 4 GiB and 2 vCPU; set UTM's emulated-VLAN port
   forwards from 127.0.0.1 to the guest's ports 5000, 9222, 8006 and 8080; then run
   `osworld_parity.py --env reference --reference-approved <the approving comment URL>` with
   `MYCO_REFERENCE_VM` (the UTM VM name) and `MYCO_REFERENCE_ENDPOINT`
   (`127.0.0.1:<server>:<chromium>:<vnc>:<vlc>`). The `utm-reference` provider starts the VM
   with `utmctl start --disposable`, so each task begins from the clean image.

If a task does not match, it is a stated gap: the fleet does not count for that capability
until the gap is closed or the lead rules on it.

## 3. Network and egress (both environments)

- **Model API:** none. Lead ruling (a) on #954 (2026-11-30, comment 7278713346): the stock
  runner's `AnthropicAgent`, which calls the Anthropic API (or Bedrock or Vertex) through
  `mm_agents/anthropic/utils.py`, never runs. The patched runner builds the $0 route instead
  (`gate-hook.md`, "The $0 model route"): headless Claude Code on the Ultra plan, which reaches
  the model through Claude Code's own subscription login and is never given an API key or
  cloud credentials. The parity harness uses no model.
- **Fleet image build:** `github.com` (OSWorld at the pin, for the controller server), the
  Ubuntu apt archive and PyPI (hash-pinned). The reference image needs `huggingface.co`
  (12.29 GB), only after the OK.
- **Task assets:** each task's own setup step downloads its seed files from
  `huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache` (OSWorld's SetupController does
  this on the host and uploads them through the controller). The gold files come from the same
  place, through the `cloud_file` getter. Under #954 ruling (c) (licence confirmed on #682)
  these are runtime downloads only, by pin: the patched runner and the parity harness rewrite
  every `resolve/main` URL to `OSWORLD_HF_ASSETS.revision` and refuse any other Hugging Face
  fetch with a code (#1021, `src/benchmark/upstream/hf_asset_pin.py`, which must be on
  `PYTHONPATH`). The run stamp records the pin; the R1 grader refuses a stamp without it. The
  files are never committed or redistributed.
- **Inbound:** only 127.0.0.1 ports. Nothing is exposed publicly.

## 4. Sizing for the R1

- **Total trials:** 117 tasks × 3 arms = 351 trials at n = 117 with one trial per arm.
  `--num_envs` sets how many desktops run in parallel; the re-measured max concurrency under
  the guard bounds it.
- **The runner:** `run_single_example` waits a fixed 60 s after each reset and 20 s before
  `evaluate()`, so each task costs at least 80 s of wall clock on top of its agent steps,
  whatever the host.
- **WAA (phase 2)** stays on the Windows VM path; it is not part of this host.

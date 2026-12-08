"""DesktopEnv provider for the parity REFERENCE run only (lead ruling 2026-11-27 15:21Z).

The parity check (benchmark/upstream/osworld-office-v1/parity.json) scores the same scripted
action sequences on the Myco fleet and on OSWorld's reference environment. The reference is
OSWorld's own guest image (``Ubuntu-arm.zip`` from the Hugging Face dataset
``xlangai/ubuntu_osworld``, the image OSWorld's VMware manager selects on a Mac), with its
in-guest controller and OSWorld's evaluator unchanged. STATED DEVIATION from OSWorld's VMware
reference: the hypervisor is UTM (QEMU with HVF) booting the same split vmdk, because VMware
Fusion's download needs a Broadcom account. Never VMware, never any account.

This module is never run by Myco's tooling or CI. The reference run waits for Tiffany's OK and
the ~40 GB disk question (docs/benchmark/upstream/host-requirements.md). It does not download,
import or convert any image: the operator imports the unzipped vmdk into UTM by hand, names the
VM, and sets UTM's emulated-VLAN port forwards to the guest's ports 5000, 9222, 8006 and 8080.

* ``get_vm_path`` returns the UTM VM name from ``MYCO_REFERENCE_VM``.
* ``start_emulator`` runs ``utmctl start --disposable <vm>`` (UTM's disposable mode discards
  every change on stop, so each start is the clean image) and waits until the controller is
  ready (the same ``desktop_ready`` probe as the fleet).
* ``get_ip_address`` returns ``MYCO_REFERENCE_ENDPOINT``: ``127.0.0.1:<server>:<chromium>:<vnc>:<vlc>``
  as forwarded by UTM.
* ``revert_to_snapshot`` and ``stop_emulator`` run ``utmctl stop <vm>``.

PLAIN QEMU MODE (lead ruling 2026-12-06 17:10Z). ``utmctl`` cannot run in the execution context
the reference run uses, so ``MYCO_REFERENCE_HYPERVISOR=qemu`` swaps UTM for Homebrew's
``qemu-system-aarch64`` with HVF, booting the same unmodified split vmdk. Unset (or ``utm``)
keeps the UTM path above exactly. In QEMU mode:

* ``get_vm_path`` returns ``MYCO_REFERENCE_IMAGE``, the absolute path of the image's
  ``Virtual Disk.vmdk`` descriptor.
* ``start_emulator`` launches QEMU daemonised (``qemu_argv``): HVF, ``virt`` machine, host CPU,
  2 vCPU and 4096 MiB (the image's Ubuntu.vmx), edk2 pflash firmware with a fresh copy of the
  vars store, the vmdk on an NVMe controller with ``snapshot=on`` (QEMU writes every guest
  change to a temporary overlay in the run's scratch folder and never to the image, so each
  start is the clean image, as UTM's ``--disposable`` was), an ``e1000e`` NIC with the MAC the
  image's Ubuntu.vmx generated (its netplan then gets a DHCP lease unchanged), user-mode
  networking that forwards ``MYCO_REFERENCE_ENDPOINT``'s four ports on 127.0.0.1 only to the
  guest's 5000, 9222, 8006 and 8080, a 1920x1080 virtio-gpu, and ``-display none``. Then it waits
  for ``desktop_ready`` exactly as the UTM path does, and then (QEMU mode only, round 2 B2) for
  the session to settle (``desktop_settled``): in this image the controller is a system service
  that answers before GNOME has drawn anything, so ``desktop_ready`` alone passes on a black
  screen with an empty accessibility tree. Settled means, on ``SETTLE_POLLS`` consecutive polls,
  the tree names the ``gnome-shell`` application and the screenshot PNG is at least
  ``SETTLED_PNG_MIN_BYTES`` (a flat 1920x1080 frame, black with the cursor, is 6,539 bytes; the
  drawn desktop was 1,351,969 bytes in the 2026-12-06 bring-up). It has its own limit
  (``SETTLE_TIMEOUT_S``) and is refused with ``DESKTOP_NOT_SETTLED``.
* ``revert_to_snapshot`` and ``stop_emulator`` stop every process whose command line is exactly
  this run's QEMU (it starts with the QEMU binary, names ``myco-parity-reference`` and ends with
  this run's ``-pidfile``), found in the process table, so a QEMU whose pidfile was never
  written is stopped too, and a reused pid is never signalled. Then they delete the scratch
  folder with the overlay. A failed start does the same before it raises.
* Missing pieces are refused with a code: ``REFERENCE_IMAGE_MISSING``,
  ``REFERENCE_FIRMWARE_MISSING``, ``REFERENCE_QEMU_MISSING``, ``REFERENCE_RUN_DIR_INVALID`` (also
  for a run folder that is, holds or sits inside the image's folder),
  ``REFERENCE_ENDPOINT_INVALID`` (also for a port over 65535 or a repeated port).

Registered as ``utm-reference`` by desktop_env_providers.patch, in DesktopEnv's dirty-start set
(as OSWorld's vmware provider), so the first reset reverts before the first task.
"""

import json
import os
import re
import shutil
import signal
import subprocess
import time

from desktop_env.providers.base import Provider, VMManager

from myco_fleet_provider import (GUEST_PORTS, READY_POLL_S, READY_TIMEOUT_S, SCREEN_SIZE, _http,
                                 desktop_ready)

PROVIDER_NAME = "utm-reference"
VM_ENV = "MYCO_REFERENCE_VM"
ENDPOINT_ENV = "MYCO_REFERENCE_ENDPOINT"
VM_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$")
ENDPOINT = re.compile(r"^127\.0\.0\.1(?::[1-9][0-9]{0,4}){4}$")

HYPERVISOR_ENV = "MYCO_REFERENCE_HYPERVISOR"
IMAGE_ENV = "MYCO_REFERENCE_IMAGE"
RUN_DIR_ENV = "MYCO_REFERENCE_RUN_DIR"
QEMU_ENV = "MYCO_REFERENCE_QEMU"
FIRMWARE_ENV = "MYCO_REFERENCE_FIRMWARE"
VARS_ENV = "MYCO_REFERENCE_FIRMWARE_VARS"
QEMU_BINARY = "/opt/homebrew/bin/qemu-system-aarch64"
QEMU_FIRMWARE = "/opt/homebrew/share/qemu/edk2-aarch64-code.fd"
QEMU_VARS = "/opt/homebrew/share/qemu/edk2-arm-vars.fd"
# From the image's Ubuntu.vmx: memsize, numvcpus, ethernet0.virtualDev and generatedAddress.
GUEST_MEMORY_MIB = 4096
GUEST_VCPUS = 2
GUEST_NIC = "e1000e"
GUEST_MAC = "00:0c:29:3f:19:95"
QEMU_NAME = "myco-parity-reference"
# Inside the run directory: everything under DISPOSABLE is deleted on every stop.
DISPOSABLE = "disposable"
PIDFILE = "qemu.pid"
SERIAL_LOG = "serial.log"
STOP_WAIT_S = 15.0
# The session-settled wait (QEMU mode only; see the module docstring).
SETTLE_TIMEOUT_S = 180.0
SETTLE_POLL_S = 2.0
SETTLE_POLLS = 3
SETTLED_PNG_MIN_BYTES = 64 * 1024
SETTLED_APPLICATION = re.compile(r'<application\b[^>]*\bname="gnome-shell"')


class ReferenceError(RuntimeError):
    """The reference VM could not be used. The message is a code."""


def _utmctl(args):
    try:
        done = subprocess.run(["utmctl"] + list(args), capture_output=True, text=True,
                              timeout=300, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ReferenceError("UTMCTL_UNAVAILABLE") from exc
    if done.returncode != 0:
        raise ReferenceError("UTMCTL_FAILED")
    return done.stdout


def _vm_name():
    name = os.environ.get(VM_ENV, "")
    if not VM_NAME.match(name):
        raise ReferenceError("REFERENCE_VM_UNNAMED")
    return name


def _endpoint():
    value = os.environ.get(ENDPOINT_ENV, "")
    if not ENDPOINT.match(value):
        raise ReferenceError("REFERENCE_ENDPOINT_INVALID")
    return value


def _hypervisor():
    value = os.environ.get(HYPERVISOR_ENV, "") or "utm"
    if value not in ("utm", "qemu"):
        raise ReferenceError("REFERENCE_HYPERVISOR_INVALID")
    return value


def _qemu():
    return os.environ.get(QEMU_ENV, "") or QEMU_BINARY


def _host_ports(endpoint):
    """The four forwarded host ports, refused unless each is a real port and all differ."""
    ports = tuple(int(p) for p in endpoint.split(":")[1:])
    if any(p > 65535 for p in ports) or len(set(ports)) != len(ports):
        raise ReferenceError("REFERENCE_ENDPOINT_INVALID")
    return ports


def _image(path):
    if (not isinstance(path, str) or not os.path.isabs(path) or not path.endswith(".vmdk")
            or not os.path.isfile(path)):
        raise ReferenceError("REFERENCE_IMAGE_MISSING")
    return path


def _within(path, folder):
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


def _run_dir(image=None):
    """The run folder; never the image's folder, inside it, or holding it (N5)."""
    value = os.environ.get(RUN_DIR_ENV, "")
    if not value or not os.path.isabs(value) or os.path.normpath(value) != value or value == "/":
        raise ReferenceError("REFERENCE_RUN_DIR_INVALID")
    run = os.path.realpath(value)
    for img in (image, os.environ.get(IMAGE_ENV, "")):
        if img and os.path.isabs(img):
            folder = os.path.dirname(os.path.realpath(img))
            if _within(run, folder) or _within(folder, run):
                raise ReferenceError("REFERENCE_RUN_DIR_INVALID")
    return value


def desktop_settled(base_url, http=_http):
    """True when the reference guest's session has drawn: gnome-shell is in the tree and the
    screenshot is not a flat frame (at least SETTLED_PNG_MIN_BYTES of PNG)."""
    status, body = http("GET", base_url + "/screenshot")
    if status != 200 or not body.startswith(b"\x89PNG\r\n\x1a\n") or len(body) < SETTLED_PNG_MIN_BYTES:
        return False
    status, body = http("GET", base_url + "/accessibility")
    if status != 200:
        return False
    try:
        tree = json.loads(body.decode("utf-8")).get("AT")
    except (ValueError, AttributeError, UnicodeDecodeError):
        return False
    return isinstance(tree, str) and SETTLED_APPLICATION.search(tree) is not None


def qemu_argv(qemu, firmware, vars_copy, image, host_ports, run_dir):
    """The exact QEMU command line for one disposable boot of the reference guest."""
    disposable = os.path.join(run_dir, DISPOSABLE)
    forwards = ",".join("hostfwd=tcp:127.0.0.1:%d-:%d" % (host, guest)
                        for host, guest in zip(host_ports, GUEST_PORTS))
    return [
        qemu,
        "-name", QEMU_NAME,
        "-accel", "hvf",
        "-machine", "virt",
        "-cpu", "host",
        "-smp", str(GUEST_VCPUS),
        "-m", str(GUEST_MEMORY_MIB),
        "-drive", "if=pflash,format=raw,readonly=on,file=%s" % firmware,
        "-drive", "if=pflash,format=raw,file=%s" % vars_copy,
        "-drive", "if=none,id=disk0,format=vmdk,snapshot=on,file=%s" % image,
        "-device", "nvme,serial=myco-ref,drive=disk0",
        "-netdev", "user,id=net0,%s" % forwards,
        "-device", "%s,netdev=net0,mac=%s" % (GUEST_NIC, GUEST_MAC),
        "-device", "virtio-gpu-pci,xres=%d,yres=%d" % SCREEN_SIZE,
        "-device", "qemu-xhci",
        "-device", "usb-kbd",
        "-device", "usb-tablet",
        "-display", "none",
        "-monitor", "none",
        "-serial", "file:%s" % os.path.join(run_dir, SERIAL_LOG),
        "-daemonize",
        "-pidfile", os.path.join(disposable, PIDFILE),
    ]


def _launch(argv, env):
    try:
        done = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120,
                              check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ReferenceError("QEMU_START_FAILED") from exc
    if done.returncode != 0:
        raise ReferenceError("QEMU_START_FAILED")


def _ps_list():
    """(pid, command line) for every process."""
    done = subprocess.run(["ps", "-Aww", "-o", "pid=,command="], capture_output=True, text=True,
                          timeout=10, check=False)
    out = []
    for line in done.stdout.splitlines():
        pid, _, command = line.strip().partition(" ")
        if pid.isdigit():
            out.append((int(pid), command.strip()))
    return out


def is_this_qemu(command, qemu, pidfile):
    """Exactly this run's QEMU: its binary, its name and this run's pidfile as the last argument."""
    return (command.startswith(qemu + " ")
            and (" -name %s " % QEMU_NAME) in command
            and command.endswith(" -pidfile " + pidfile))


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


class UtmReferenceVMManager(VMManager):
    def __init__(self, registry_path=""):
        pass

    def initialize_registry(self, **kwargs):
        pass

    def add_vm(self, vm_path, **kwargs):
        pass

    def delete_vm(self, vm_path, region=None, **kwargs):
        pass

    def occupy_vm(self, vm_path, pid, region=None, **kwargs):
        pass

    def list_free_vms(self, **kwargs):
        return []

    def check_and_clean(self, **kwargs):
        pass

    def get_vm_path(self, os_type="Ubuntu", region=None, screen_size=SCREEN_SIZE, **kwargs):
        if tuple(screen_size) != SCREEN_SIZE:
            raise ReferenceError("SCREEN_SIZE_UNSUPPORTED")
        if _hypervisor() == "qemu":
            return _image(os.environ.get(IMAGE_ENV, ""))
        return _vm_name()


class UtmReferenceProvider(Provider):
    def __init__(self, region=None, utmctl=None, http=None, sleep=time.sleep,
                 clock=time.monotonic, ready_timeout=READY_TIMEOUT_S, launch=None,
                 ps_list=None, kill=os.kill, alive=None, settle_timeout=SETTLE_TIMEOUT_S):
        super().__init__(region)
        self.utmctl = utmctl or _utmctl
        self.http = http or _http
        self.sleep = sleep
        self.clock = clock
        self.ready_timeout = ready_timeout
        self.ready_problems = None
        self.launch = launch or _launch
        self.ps_list = ps_list or _ps_list
        self.kill = kill
        self.alive = alive or _alive
        self.settle_timeout = settle_timeout

    def start_emulator(self, path_to_vm, headless=True, os_type="Ubuntu"):
        if _hypervisor() == "qemu":
            return self._start_qemu(path_to_vm)
        if not isinstance(path_to_vm, str) or not VM_NAME.match(path_to_vm):
            raise ReferenceError("REFERENCE_VM_UNNAMED")
        endpoint = _endpoint()
        self.utmctl(["start", "--disposable", path_to_vm])
        self._wait_ready(path_to_vm, endpoint)

    def _wait_ready(self, path_to_vm, endpoint):
        base = "http://127.0.0.1:%s" % endpoint.split(":")[1]
        deadline = self.clock() + self.ready_timeout
        while True:
            self.ready_problems = desktop_ready(base, self.http)
            if not self.ready_problems:
                return
            if self.clock() >= deadline:
                self.stop_emulator(path_to_vm)
                raise ReferenceError(self.ready_problems[0])
            self.sleep(READY_POLL_S)

    def _wait_settled(self, path_to_vm, endpoint):
        """QEMU mode only: SETTLE_POLLS consecutive settled polls within settle_timeout."""
        base = "http://127.0.0.1:%s" % endpoint.split(":")[1]
        deadline = self.clock() + self.settle_timeout
        streak = 0
        while True:
            streak = streak + 1 if desktop_settled(base, self.http) else 0
            if streak >= SETTLE_POLLS:
                return
            if self.clock() >= deadline:
                self.stop_emulator(path_to_vm)
                raise ReferenceError("DESKTOP_NOT_SETTLED")
            self.sleep(SETTLE_POLL_S)

    def _start_qemu(self, path_to_vm):
        image = _image(path_to_vm)
        endpoint = _endpoint()
        ports = _host_ports(endpoint)
        qemu = _qemu()
        if not os.path.isabs(qemu) or not os.path.isfile(qemu) or not os.access(qemu, os.X_OK):
            raise ReferenceError("REFERENCE_QEMU_MISSING")
        firmware = os.environ.get(FIRMWARE_ENV, "") or QEMU_FIRMWARE
        vars_src = os.environ.get(VARS_ENV, "") or QEMU_VARS
        if not all(os.path.isabs(f) and os.path.isfile(f) for f in (firmware, vars_src)):
            raise ReferenceError("REFERENCE_FIRMWARE_MISSING")
        run_dir = _run_dir(image)
        # A clean slate: whatever a previous start left is stopped and discarded first.
        self._stop_qemu()
        disposable = os.path.join(run_dir, DISPOSABLE)
        os.makedirs(disposable)
        vars_copy = os.path.join(disposable, "efi-vars.fd")
        shutil.copyfile(vars_src, vars_copy)
        argv = qemu_argv(qemu, firmware, vars_copy, image, ports, run_dir)
        # snapshot=on puts QEMU's temporary overlay in TMPDIR: the disposable folder.
        env = dict(os.environ, TMPDIR=disposable + os.sep)
        try:
            self.launch(argv, env)
            self._wait_ready(path_to_vm, endpoint)
            self._wait_settled(path_to_vm, endpoint)
        except BaseException:
            self._stop_qemu()
            raise

    def get_ip_address(self, path_to_vm):
        return _endpoint()

    def save_state(self, path_to_vm, snapshot_name):
        raise NotImplementedError("utm-reference uses UTM's disposable mode, not snapshots")

    def revert_to_snapshot(self, path_to_vm, snapshot_name):
        self.stop_emulator(path_to_vm)

    def stop_emulator(self, path_to_vm, *args, **kwargs):
        if _hypervisor() == "qemu":
            self._stop_qemu()
            return
        try:
            self.utmctl(["stop", path_to_vm])
        except ReferenceError:
            pass

    def _stop_qemu(self):
        """Stop every process that is exactly this run's QEMU, then delete the disposable folder.

        The process table, not the pidfile's content, names the processes: a QEMU whose pidfile
        was never written (a launch that timed out after QEMU forked) is still found, and a pid
        reused by another program is never signalled (N3, N4)."""
        disposable = os.path.join(_run_dir(), DISPOSABLE)
        pidfile = os.path.join(disposable, PIDFILE)
        qemu = _qemu()
        pids = [pid for pid, command in self.ps_list()
                if pid > 1 and is_this_qemu(command, qemu, pidfile)]
        for pid in pids:
            self.kill(pid, signal.SIGTERM)
        deadline = self.clock() + STOP_WAIT_S
        while any(self.alive(pid) for pid in pids) and self.clock() < deadline:
            self.sleep(0.25)
        for pid in pids:
            if self.alive(pid):
                self.kill(pid, signal.SIGKILL)
        shutil.rmtree(disposable, ignore_errors=True)

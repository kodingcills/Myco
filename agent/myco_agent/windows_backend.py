"""Real Windows backend. All Windows-only imports are lazy, inside methods, so
the package imports and tests cleanly on macOS/Linux.

UIA is driven through `uiautomation` (yinkaisheng) whose COM client
(CUIAutomation8) is upgraded per call-thread to IUIAutomation2 with
SetConnectionTimeout/SetTransactionTimeout applied before any query
(ADR-0003), so a killed or wedged app produces a bounded COM error instead of
an unbounded hang. Timeouts are configurable via
MYCO_UIA_CONNECT_TIMEOUT_MS / MYCO_UIA_TRANSACTION_TIMEOUT_MS (defaults
5000/10000).

Screenshots use raw GDI BitBlt + GDI+ PNG encoding (PIL is not installed in
the guest and is not an agent dependency).
"""

import base64
import ctypes
import os
import subprocess
import threading

from . import AGENT_VERSION, key_trace
from .protocol import OpError

DEFAULT_CONNECT_TIMEOUT_MS = 5_000
DEFAULT_TRANSACTION_TIMEOUT_MS = 10_000
MAX_ELEMENTS = 3_000          # hard element cap (ADR-0003 observation shape)
MAX_WINDOWS = 8               # hard top-level window cap per uia_tree
MAX_SEARCH_DEPTH = 14         # runtime-id search depth

_OBJID_CLIENT = 0xFFFFFFFC    # the window's client-area MSAA object


def _env_ms(name, default):
    try:
        return max(0, int(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return default


def _connect_timeout_ms():
    return _env_ms("MYCO_UIA_CONNECT_TIMEOUT_MS", DEFAULT_CONNECT_TIMEOUT_MS)


def _transaction_timeout_ms():
    return _env_ms("MYCO_UIA_TRANSACTION_TIMEOUT_MS", DEFAULT_TRANSACTION_TIMEOUT_MS)


# --------------------------------------------------------------------- user32

def _u32():
    import ctypes.wintypes as wintypes

    u32 = ctypes.WinDLL("user32", use_last_error=True)
    u32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    u32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    u32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(ctypes.c_uint)]
    u32.GetWindowThreadProcessId.restype = ctypes.c_uint
    return u32


def _window_title(u32, hwnd):
    buf = ctypes.create_unicode_buffer(512)
    u32.GetWindowTextW(hwnd, buf, 512)
    return buf.value


def _window_class(u32, hwnd):
    buf = ctypes.create_unicode_buffer(128)
    u32.GetClassNameW(hwnd, buf, 128)
    return buf.value


def _window_pid(u32, hwnd):
    pid = ctypes.c_uint()
    u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def _current_thread_id():
    return ctypes.windll.kernel32.GetCurrentThreadId()


def _top_windows():
    """All visible top-level windows: [(hwnd, pid, title, class_name)]."""
    u32 = _u32()
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def cb(hwnd, _):
        if u32.IsWindowVisible(hwnd):
            pid = ctypes.c_uint()
            u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            found.append(
                (hwnd, pid.value, _window_title(u32, hwnd), _window_class(u32, hwnd))
            )
        return True

    u32.EnumWindows(cb, 0)
    return found


def _user_object_name(handle):
    """GetUserObjectInformationW(UOI_NAME) for a window-station/desktop handle."""
    import ctypes.wintypes as wintypes

    # A NULL-buffer length probe is rejected on some stations (the probe returns
    # FALSE with ERROR_INSUFFICIENT_BUFFER, not success), so ask for a fixed
    # 256-char buffer directly and let the call report the real length.
    u32 = ctypes.windll.user32
    u32.GetUserObjectInformationW.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
        wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
    ]
    u32.GetUserObjectInformationW.restype = wintypes.BOOL
    size = wintypes.DWORD(0)
    buf = ctypes.create_unicode_buffer(256)
    if not u32.GetUserObjectInformationW(
        handle, 1, buf, ctypes.sizeof(buf), ctypes.byref(size)
    ):
        raise OpError(
            "OP_FAILED",
            "GetUserObjectInformationW failed (err=%d)" % ctypes.get_last_error(),
        )
    return buf.value


def _is_timeout_error(exc):
    """COM/UIA timeout shapes (UIA_E_TIMEOUT lives under 0x80131505; comtypes
    surfaces HRESULTs as COMError with the hex value in .hresult)."""
    if isinstance(exc, TimeoutError):
        return True
    hresult = getattr(exc, "hresult", None)
    if isinstance(getattr(hresult, "value", None), int):
        hresult = hresult.value
    if isinstance(hresult, int) and hresult & 0xFFFFFFFF == 0x80131505:
        return True
    # 0x80040201: "event was unable to invoke any subscribers" — what a
    # dead/killed provider returns instead of a real timeout (VM-verified)
    hresult = getattr(exc, "hresult", None)
    if isinstance(getattr(hresult, "value", None), int):
        hresult = hresult.value
    if isinstance(hresult, int) and hresult & 0xFFFFFFFF == 0x80040201:
        return True
    return "timeout" in str(exc).lower()


# ------------------------------------------------------------------ key trace

_WH_KEYBOARD_LL = 13
_WM_QUIT = 0x0012


class _KeyTraceHook:
    """#1359: a low-level keyboard hook on its own thread, recording each key event the guest's
    input system processes into a `key_trace.KeyTraceRecorder` (closed codes only). It passes
    every event on unchanged (`CallNextHookEx`) and sends nothing. Input posted straight to a
    window's queue (`PostMessage`) does not pass through it."""

    def __init__(self, watched_vk):
        self.recorder = key_trace.KeyTraceRecorder(watched_vk)
        self._ready = threading.Event()
        self._error = None
        self._thread_id = None
        self._proc = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self, timeout_s=2.0):
        self._thread.start()
        if not self._ready.wait(timeout_s):
            raise OpError("OP_FAILED", "key trace hook did not start")
        if self._error is not None:
            raise OpError("OP_FAILED", self._error)

    def _run(self):
        import ctypes.wintypes as wintypes

        class KBDLLHOOKSTRUCT(ctypes.Structure):
            _fields_ = [
                ("vkCode", wintypes.DWORD),
                ("scanCode", wintypes.DWORD),
                ("flags", wintypes.DWORD),
                ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_size_t),
            ]

        u32 = ctypes.WinDLL("user32", use_last_error=True)
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        hookproc = ctypes.WINFUNCTYPE(
            ctypes.c_ssize_t, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM
        )
        u32.SetWindowsHookExW.argtypes = [
            ctypes.c_int, hookproc, wintypes.HINSTANCE, wintypes.DWORD
        ]
        u32.SetWindowsHookExW.restype = ctypes.c_void_p
        u32.CallNextHookEx.argtypes = [
            ctypes.c_void_p, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM
        ]
        u32.CallNextHookEx.restype = ctypes.c_ssize_t
        u32.UnhookWindowsHookEx.argtypes = [ctypes.c_void_p]
        k32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
        k32.GetModuleHandleW.restype = wintypes.HMODULE
        u32.GetMessageW.argtypes = [
            ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT
        ]
        u32.PeekMessageW.argtypes = [
            ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT,
            wintypes.UINT,
        ]

        def proc(code, wparam, lparam):
            def read_event():
                info = ctypes.cast(lparam, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                return int(info.vkCode), int(info.flags)

            # Never lets the trace stall or swallow the guest's input (`key_trace.hook_step`).
            return key_trace.hook_step(
                self.recorder,
                code,
                wparam,
                read_event,
                lambda: u32.CallNextHookEx(None, code, wparam, lparam),
            )

        self._proc = hookproc(proc)  # kept alive for the hook's lifetime
        self._thread_id = _current_thread_id()
        msg = wintypes.MSG()
        # The thread's message queue exists before the stop's WM_QUIT can be posted to it.
        u32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
        hook = u32.SetWindowsHookExW(_WH_KEYBOARD_LL, self._proc, k32.GetModuleHandleW(None), 0)
        if not hook:
            self._error = "SetWindowsHookExW failed (err=%d)" % ctypes.get_last_error()
            self._ready.set()
            return
        self._ready.set()
        try:
            while u32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                pass
        finally:
            u32.UnhookWindowsHookEx(hook)

    def stop(self, timeout_s=2.0):
        import time

        # The hook is called as the input is processed; a short grace lets the last events of a
        # key that was just answered reach it before the thread is told to quit.
        time.sleep(0.15)
        ctypes.windll.user32.PostThreadMessageW(self._thread_id, _WM_QUIT, 0, 0)
        self._thread.join(timeout_s)
        return self.recorder.answer()


def _mods_down():
    """#1359: the modifiers held now, by `GetAsyncKeyState`."""
    u32 = ctypes.WinDLL("user32")
    u32.GetAsyncKeyState.argtypes = [ctypes.c_int]
    u32.GetAsyncKeyState.restype = ctypes.c_short
    return key_trace.mods_down(lambda vk: bool(u32.GetAsyncKeyState(vk) & 0x8000))


def _foreground_caret():
    """#1359: whether the foreground window's thread shows a system caret (a text cursor), by
    `GetGUIThreadInfo`; None when it cannot be read. Whether LibreOffice's cell editor shows a
    system caret is not confirmed: r11 reads it beside the host's own pending-edit record."""
    import ctypes.wintypes as wintypes

    class GUITHREADINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("flags", wintypes.DWORD),
            ("hwndActive", wintypes.HWND),
            ("hwndFocus", wintypes.HWND),
            ("hwndCapture", wintypes.HWND),
            ("hwndMenuOwner", wintypes.HWND),
            ("hwndMoveSize", wintypes.HWND),
            ("hwndCaret", wintypes.HWND),
            ("rcCaret", wintypes.RECT),
        ]

    try:
        u32 = _u32()
        fg = u32.GetForegroundWindow()
        if not fg:
            return None
        thread = u32.GetWindowThreadProcessId(fg, None)
        info = GUITHREADINFO()
        info.cbSize = ctypes.sizeof(GUITHREADINFO)
        if not u32.GetGUIThreadInfo(thread, ctypes.byref(info)):
            return None
        return bool(info.hwndCaret)
    except Exception:
        return None


# ------------------------------------------------------------------- backend

class WindowsBackend:
    def __init__(self):
        if os.name != "nt":
            raise RuntimeError("WindowsBackend requires Windows")
        self._thread_state = threading.local()

    # ----- UIA plumbing -----

    def _uia_thread(self):
        """The thread-scoped IUIAutomation2 client used for every UIA op in
        this thread, with SetConnectionTimeout/SetTransactionTimeout applied
        before any query (ADR-0003). COM is initialized lazily once per agent
        thread and kept: uiautomation caches COM objects on a process-wide
        singleton, so tearing COM down between requests would poison them.

        The timeouts are re-read from env and re-applied whenever they change,
        so config changes after agent start are honoured on every thread.
        """
        import uiautomation as auto
        import comtypes.client
        from comtypes.gen.UIAutomationClient import CUIAutomation8, IUIAutomation2

        state = self._thread_state
        client = getattr(state, "uia2", None)
        conf = (_connect_timeout_ms(), _transaction_timeout_ms())
        if client is None or getattr(state, "uia_conf", None) != conf:
            auto.InitializeUIAutomationInCurrentThread()
            # Create CUIAutomation8 directly on IUIAutomation2: QueryInterface
            # from an IUIAutomation pointer is refused on this build (verified
            # on the live VM), but CoCreateInstance with IUIAutomation2 works.
            client = comtypes.client.CreateObject(CUIAutomation8, interface=IUIAutomation2)
            # comtypes 1.5 exposes the setters as property assignment.
            client.ConnectionTimeout = conf[0]
            client.TransactionTimeout = conf[1]
            state.uia2 = client
            state.uia_conf = conf
        return client

    def _uia_call(self, fn, what):
        """Run fn(client) inside the timeout-configured thread UIA client;
        relabel bounded COM failures as TIMEOUT with elapsed time. Whatever
        fn raises surfaces as OP_FAILED (protocol.handle_request); the server
        always answers — a hung app cannot hang the agent."""
        import time

        start = time.monotonic()
        try:
            return fn(self._uia_thread())
        except OpError:
            raise
        except Exception as exc:
            elapsed = time.monotonic() - start
            budget = (_connect_timeout_ms() + _transaction_timeout_ms()) / 1000.0
            if _is_timeout_error(exc) or elapsed >= budget * 0.5:
                raise OpError(
                    "OP_FAILED",
                    "UIA %s: TIMEOUT after %.1fs: %s: %s"
                    % (what, elapsed, type(exc).__name__, exc),
                ) from exc
            raise OpError(
                "OP_FAILED",
                "UIA %s failed after %.1fs: %s: %s"
                % (what, elapsed, type(exc).__name__, exc),
            ) from exc

    # ----- MSAA wake + foreground (guest findings 1 & 2) -----

    def _wake_msaa(self, hwnd, timeout_s=5.0):
        """One AccessibleObjectFromWindow(hwnd, OBJID_CLIENT): until a client
        makes an MSAA call, LibreOffice builds no accessibility bridge and UIA
        sees only the title bar. Harmless for other apps. Runs on a worker
        thread with a deadline: the call is a SendMessage-style RPC to the
        target window and could block if the provider wedges."""
        import threading

        import comtypes
        import comtypes.client

        comtypes.client.GetModule("oleacc.dll")
        from comtypes.gen.Accessibility import IAccessible

        error = []

        def call():
            try:
                acc = ctypes.POINTER(IAccessible)()
                hr = ctypes.oledll.oleacc.AccessibleObjectFromWindow(
                    hwnd, _OBJID_CLIENT, ctypes.byref(IAccessible._iid_), ctypes.byref(acc)
                )
                if hr != 0:
                    error.append("AccessibleObjectFromWindow failed hr=%s" % hr)
            except Exception as exc:  # ctypes raises on wedged/gone hwnd
                error.append(str(exc))

        worker = threading.Thread(target=call, daemon=True)
        worker.start()
        worker.join(timeout_s)
        if worker.is_alive():
            raise OpError(
                "OP_FAILED",
                "MSAA wake timed out after %.1fs (provider wedged?)" % timeout_s,
            )
        if error:
            raise OpError("OP_FAILED", error[0])

    def _bring_to_front(self, hwnd, timeout_s=8.0):
        """Reliable foreground for a scheduled-task-launched window: dismiss
        shell flyouts (Esc), Alt tap to earn SetForegroundWindow rights,
        AttachThreadInput to the current foreground thread, then verify.
        Patterened on C:\\myco\\bin\\smoke_calc_uia.py."""
        import time

        u32 = _u32()
        k32 = ctypes.windll.kernel32
        deadline = time.monotonic() + timeout_s
        while True:
            fg = u32.GetForegroundWindow()
            if fg == hwnd:
                return {"ok": True}
            if time.monotonic() > deadline:
                return {"ok": False, "foreground": _window_title(u32, fg) or hex(fg or 0)}
            if _window_class(u32, fg) in (
                "Windows.UI.Core.CoreWindow",
                "Shell_TrayWnd",
                "Xaml_WindowedPopupClass",
            ):
                u32.keybd_event(0x1B, 0, 0, 0)  # Esc down: dismiss Start/Search flyout
                u32.keybd_event(0x1B, 0, 2, 0)  # Esc up
                time.sleep(0.4)
            u32.keybd_event(0x12, 0, 0, 0)     # Alt down
            u32.keybd_event(0x12, 0, 2, 0)     # Alt up
            fg_thread = u32.GetWindowThreadProcessId(fg, None)
            me = k32.GetCurrentThreadId()
            u32.AttachThreadInput(me, fg_thread, True)
            try:
                u32.ShowWindow(hwnd, 9)        # SW_RESTORE
                u32.BringWindowToTop(hwnd)
                u32.SetForegroundWindow(hwnd)
                u32.SetFocus(hwnd)
            finally:
                u32.AttachThreadInput(me, fg_thread, False)
            time.sleep(0.3)

    def _raise_window(self, u32, hwnd, timeout_s):
        """#1350: give `hwnd` the foreground and wait until it holds it, or `timeout_s` passes.
        Unlike `_bring_to_front`, it sends NO key (no Esc, no Alt tap): a C1 trial's Calc must
        receive only the agent's own input. It restores a minimised window only (SW_RESTORE on
        a maximised one would resize it and move every coordinate the model has seen). The
        caller's process holds the foreground in Session 1 (myco-agent's console did in r8),
        which is what lets SetForegroundWindow succeed; AttachThreadInput covers the rest."""
        import time

        deadline = time.monotonic() + timeout_s
        while True:
            fg = u32.GetForegroundWindow()
            if fg == hwnd:
                return True
            if time.monotonic() > deadline:
                return False
            me = _current_thread_id()
            fg_thread = u32.GetWindowThreadProcessId(fg, None) if fg else 0
            attached = bool(fg_thread) and fg_thread != me and bool(
                u32.AttachThreadInput(me, fg_thread, True)
            )
            try:
                if u32.IsIconic(hwnd):
                    u32.ShowWindow(hwnd, 9)  # SW_RESTORE, minimised only
                u32.BringWindowToTop(hwnd)
                u32.SetForegroundWindow(hwnd)
            finally:
                if attached:
                    u32.AttachThreadInput(me, fg_thread, False)
            time.sleep(0.2)

    # ----- ops -----

    def foreground(self, hwnd=None, pid=None, timeout_s=3.0):
        """#1350: the window holding the foreground, as {hwnd, pid, class, raised}. Given `hwnd`
        and `pid`, first raise that window by its handle (refused unless it is a window of that
        pid). `raised` is None when nothing was asked to be raised. Never sends a key."""
        u32 = _u32()
        raised = None
        if hwnd is not None:
            if not u32.IsWindow(hwnd) or _window_pid(u32, hwnd) != pid:
                raise OpError("OP_FAILED", "hwnd is not a window of pid")
            raised = self._raise_window(u32, hwnd, timeout_s)
        fg = u32.GetForegroundWindow() or 0
        return {
            "hwnd": int(fg),
            "pid": _window_pid(u32, fg) if fg else 0,
            "class": _window_class(u32, fg) if fg else "",
            "raised": raised,
        }

    def key_trace_start(self, vk):
        """#1359: hook the guest's keyboard input (a low-level hook; sends nothing) and watch for
        `vk`. A trace still running is ended first, its events dropped. Answers the modifiers
        held and whether the foreground thread shows a caret, just before the key."""
        previous = getattr(self, "_key_trace", None)
        self._key_trace = None
        if previous is not None:
            previous.stop()
        hook = _KeyTraceHook(vk)
        hook.start()
        self._key_trace = hook
        return {"mods_down": _mods_down(), "caret": _foreground_caret(), "focus": self._focus()}

    def key_trace_stop(self):
        """#1359: end the trace; answers its events as closed codes, with the modifiers held
        and the caret just after. #1344: and the focused element's control type."""
        hook = getattr(self, "_key_trace", None)
        self._key_trace = None
        if hook is None:
            raise OpError("OP_FAILED", "no key trace is running")
        answer = hook.stop()
        return {
            **answer,
            "mods_down": _mods_down(),
            "caret": _foreground_caret(),
            "focus": self._focus(),
        }

    def _focus(self):
        """#1344 rule 3: the UI Automation control type of the guest's focused element, as a
        closed code (`key_trace.focus_code`); None when it cannot be read. A reading only: it
        never fails the trace."""
        try:
            element = self._uia_thread().GetFocusedElement()
            return key_trace.focus_code(int(element.CurrentControlType))
        except Exception:
            return None

    def ping(self):
        return {"backend": "windows", "agent_version": AGENT_VERSION}

    def session_info(self):
        import ctypes.wintypes as wintypes

        pid = os.getpid()
        session_id = wintypes.DWORD()
        if not ctypes.windll.kernel32.ProcessIdToSessionId(pid, ctypes.byref(session_id)):
            raise OpError("OP_FAILED", "ProcessIdToSessionId failed")
        k32 = ctypes.windll.kernel32
        tid = k32.GetCurrentThreadId()
        computer = os.environ.get("COMPUTERNAME", "")
        user = os.environ.get("USERNAME", "")
        try:
            # pywin32 (verified on the live VM): UOI_NAME via win32service.
            # The coordinator's original win32ts path used APIs that do not
            # exist in pywin32 (GetProcessWindowStation is in win32service,
            # not win32ts; win32process has no GetCurrentThreadId).
            import win32con
            import win32service

            station = win32service.GetProcessWindowStation()
            station_name = win32service.GetUserObjectInformation(station, win32con.UOI_NAME)
            desktop = win32service.GetThreadDesktop(tid)
            desktop_name = win32service.GetUserObjectInformation(desktop, win32con.UOI_NAME)
        except (ImportError, AttributeError):
            # raw fallback for environments without pywin32
            u32 = ctypes.windll.user32
            station_name = _user_object_name(u32.GetProcessWindowStation())
            desktop_name = _user_object_name(u32.GetThreadDesktop(tid))
        return {
            "session_id": session_id.value,
            "window_station": station_name,
            "desktop": desktop_name,
            "user": "%s\\%s" % (computer, user) if computer and user else user,
        }

    def launch(self, argv, cwd=None):
        creationflags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
        try:
            process = subprocess.Popen(
                list(argv), cwd=cwd, creationflags=creationflags,
                close_fds=False, shell=False,
            )
        except OSError as exc:
            raise OpError("OP_FAILED", "launch %r: %s" % (argv, exc)) from exc
        return {"pid": process.pid, "argv": list(argv)}

    def _find_windows(self, pid=None, title=None):
        out = []
        for hwnd, wpid, wtitle, _cls in _top_windows():
            if not wtitle:
                continue  # untitled helper windows are never the target
            if pid is not None and wpid != pid:
                continue
            if title is not None and title not in wtitle:
                continue
            out.append((hwnd, wpid, wtitle))
        return out

    def uia_tree(self, pid=None, title=None, depth=8):
        if depth < 0:
            raise OpError("BAD_REQUEST", "depth must be >= 0")
        if pid is None and title is None:
            matches = [w[:3] for w in _top_windows() if w[2]]
        else:
            matches = self._find_windows(pid=pid, title=title)
        windows = []
        for hwnd, _wpid, _wtitle in matches[:MAX_WINDOWS]:
            def run(_client, h=hwnd):
                # UIA client first: an MSAA wake before the thread's COM
                # client exists poisons later UIA calls (verified on the VM:
                # COMError 0x80040201 "event unable to invoke subscribers").
                self._wake_msaa(h)
                return self._window_node(h, depth)

            windows.append(self._uia_call(run, "uia_tree"))
        return {"windows": windows}

    def _window_node(self, hwnd, depth):
        import uiautomation as auto

        control = auto.ControlFromHandle(hwnd)
        if control is None:
            raise OpError("OP_FAILED", "ControlFromHandle empty for hwnd %s" % hwnd)
        count = [0]

        def build(ctrl, remaining):
            count[0] += 1
            if count[0] > MAX_ELEMENTS:
                return None  # hard cap; parent records "truncated": true
            rid = ctrl.GetRuntimeId()
            node = {
                "pid": int(ctrl.ProcessId),
                "hwnd": int(ctrl.NativeWindowHandle),
                "title": ctrl.Name or "",
                "name": ctrl.Name or "",
                "control_type": ctrl.ControlTypeName,
                "runtime_id": [int(x) for x in rid],
                "children": [],
            }
            if remaining > 0:
                for child in ctrl.GetChildren():
                    built = build(child, remaining - 1)
                    if built is None:
                        node["truncated"] = True
                        break
                    node["children"].append(built)
            return node

        node = build(control, depth)
        node["element_count"] = count[0]
        return node

    def _control_by_runtime_id(self, runtime_id):
        """Find an element by runtime_id OR, when the runtime id is empty
        (LibreOffice's MSAA->UIA proxy reports no RuntimeIds at all — verified
        on the VM), by a descriptor fallback: runtime_id of shape
        [window_hwnd, control_type, name] or {"hwnd":..., "control_type":...,
        "name":...} passed as the first element. Returns (control, top_hwnd).
        """
        import uiautomation as auto

        rid = [int(x) if isinstance(x, (int, float)) else x for x in runtime_id]
        searched = [0]

        descriptor = None
        if rid and isinstance(rid[0], str):
            try:
                import json

                descriptor = json.loads(rid[0])
            except ValueError:
                pass

        def match(ctrl):
            if descriptor is not None:
                if ctrl.ControlTypeName != descriptor.get("control_type"):
                    return False
                if descriptor.get("name") and (ctrl.Name or "") != descriptor["name"]:
                    return False
                return True
            try:
                return [int(x) for x in ctrl.GetRuntimeId()] == rid
            except Exception:
                return False  # dead element mid-walk: non-match, keep walking

        def walk(ctrl, remaining):
            searched[0] += 1
            if searched[0] > MAX_ELEMENTS * 4:
                return None
            if match(ctrl):
                return ctrl
            if remaining <= 0:
                return None
            for child in ctrl.GetChildren():
                found = walk(child, remaining - 1)
                if found is not None:
                    return found
            return None

        tops = [w[:3] for w in _top_windows() if w[2]][:MAX_WINDOWS]
        if descriptor is not None and descriptor.get("hwnd"):
            tops = [(int(descriptor["hwnd"]), 0, "")]
        for hwnd, _wpid, _wtitle in tops:
            control = auto.ControlFromHandle(hwnd)
            if control is None:
                continue
            found = walk(control, MAX_SEARCH_DEPTH)
            if found is not None:
                return found, hwnd
        raise OpError(
            "OP_FAILED",
            "control not found for runtime_id %r (searched %d elements)"
            % (runtime_id, searched[0]),
        )

    def uia_invoke(self, runtime_id, action, value=None, keys=None, cell=None):
        """Act on a control. Extras beyond the stock three actions (needed
        because LibreOffice's MSAA->UIA proxy is lossy):
        - keys: raw SendKeys sequence delivered to the window after the
          control is focused (e.g. "{Ctrl}s" to save).
        - cell + set_value: the smoke-proven Calc flow — focus the Name Box,
          type "<cell>{Enter}", then "<value>{Enter}" — which selects the cell
          and commits the value in one uninterrupted sequence. Two separate
          invokes cannot do it: the second Name Box click steals focus back
          and the value lands in the box, not the cell (verified on the VM).
        """

        def run(_client):
            import time

            import uiautomation as auto

            control, hwnd = self._control_by_runtime_id(runtime_id)
            front = self._bring_to_front(hwnd)
            if not front.get("ok"):
                raise OpError(
                    "OP_FAILED",
                    "could not get foreground (held by %r); action not delivered"
                    % front.get("foreground"),
                )
            if action == "invoke":
                control.Invoke()
            elif action == "select":
                control.Select()
            elif action == "set_value":
                if value is None:
                    raise OpError("BAD_REQUEST", "set_value requires value")
                if cell is not None:
                    # smoke_calc_uia.py's exact sequence against the Name Box
                    control.Click(simulateMove=False)
                    time.sleep(0.3)
                    auto.SendKeys("{Ctrl}a", waitTime=0.1)
                    auto.SendKeys(
                        "%s{Enter}" % _sendkeys_escape(cell), waitTime=0.3
                    )
                    auto.SendKeys(
                        "%s{Enter}" % _sendkeys_escape(value),
                        interval=0.01, waitTime=0.3,
                    )
                else:
                    control.Click(simulateMove=False)
                    time.sleep(0.3)
                    auto.SendKeys("{Ctrl}a", waitTime=0.05)
                    auto.SendKeys(
                        _sendkeys_escape(value), interval=0.01, waitTime=0.1
                    )
                    auto.SendKeys("{Enter}", waitTime=0.1)
            elif action == "keys":
                if not keys:
                    raise OpError("BAD_REQUEST", "keys action requires keys")
                control.SetFocus()
                auto.SendKeys(keys, waitTime=1.0)
            else:
                raise OpError("BAD_REQUEST", "unknown action: %r" % action)
            return {"delivered": True}

        return self._uia_call(run, "uia_invoke(%s)" % action)

    def screenshot(self, pid=None, rect=None):
        if rect is not None and (
            len(rect) != 4 or any(not isinstance(v, int) for v in rect)
        ):
            raise OpError("BAD_REQUEST", "rect must be [x, y, w, h] integers")
        png = _gdi_screenshot(pid=pid, rect=rect)
        return {"png_b64": base64.b64encode(png).decode()}

    def read_file(self, path):
        try:
            with open(path, "rb") as fh:
                return {"data_b64": base64.b64encode(fh.read()).decode()}
        except OSError as exc:
            raise OpError("OP_FAILED", "read_file %s: %s" % (path, exc)) from exc

    def write_file(self, path, data_b64):
        try:
            data = base64.b64decode(data_b64, validate=True)
        except Exception as exc:
            raise OpError("BAD_REQUEST", "data_b64 is not valid base64") from exc
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        try:
            with open(path, "wb") as fh:
                fh.write(data)
        except OSError as exc:
            raise OpError("OP_FAILED", "write_file %s: %s" % (path, exc)) from exc
        return {"bytes": len(data)}

    def kill(self, pid=None, image_name=None):
        """Kill a pid or every process of an image; report what actually died.

        The returncode of taskkill is checked and surfaced, and the survivors are
        re-listed after the kill. Both matter: an unchecked returncode reports
        "nothing killed" for a kill that FAILED, which is indistinguishable from
        "nothing to kill" - a cleanup can then log success while the process it
        was asked to remove is still running. That is the shape observed on
        2026-11-22, where a reap reported killed=[] with soffice.bin alive.
        """
        killed = []
        errors = []
        if pid is not None:
            proc = subprocess.run(
                ["taskkill", "/PID", str(pid), "/F", "/T"], capture_output=True, text=True
            )
            if proc.returncode == 0:
                killed.append(pid)
            else:
                errors.append("taskkill /PID %s: rc=%s %s" % (pid, proc.returncode, proc.stderr.strip()))
        if image_name is not None:
            before = self._pids_of_image(image_name)
            if before:
                proc = subprocess.run(
                    ["taskkill", "/IM", image_name, "/F", "/T"],
                    capture_output=True, text=True,
                )
                after = self._pids_of_image(image_name)
                killed.extend(sorted(set(before) - set(after)))
                # Survivors after a non-zero exit are the case that used to be
                # invisible: the kill was attempted, failed, and reported empty.
                survivors = sorted(set(before) & set(after))
                if proc.returncode != 0 or survivors:
                    errors.append(
                        "taskkill /IM %s: rc=%s survivors=%s %s"
                        % (image_name, proc.returncode, survivors, proc.stderr.strip())
                    )
        result = {"killed": killed}
        if errors:
            result["errors"] = errors
        return result

    @staticmethod
    def _pids_of_image(image_name):
        proc = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq %s" % image_name, "/FO", "CSV", "/NH"],
            capture_output=True, text=True,
        )
        pids = []
        for line in proc.stdout.splitlines():
            parts = [p.strip('"') for p in line.split('","')]
            if len(parts) >= 2 and parts[1].isdigit():
                pids.append(int(parts[1]))
        return pids

    def uno_eval(self, call, sheet=None, cell=None, socket=None):
        if socket is None:
            raise OpError("OP_FAILED", "UNO socket not reachable (socket param required)")
        try:
            import uno  # pyuno in the guest's ARM64 Python (verified, M1-008)
        except ImportError as exc:
            raise OpError("OP_FAILED", "pyuno unavailable: %s" % exc) from exc
        local_context = uno.getComponentContext()
        resolver = local_context.ServiceManager.createInstanceWithContext(
            "com.sun.star.bridge.UnoUrlResolver", local_context
        )
        ctx = resolver.resolve(
            "uno:socket,host=127.0.0.1,port=%s;urp;StarOffice.ComponentContext" % socket
        )
        desktop = ctx.ServiceManager.createInstanceWithContext(
            "com.sun.star.frame.Desktop", ctx
        )
        model = desktop.getCurrentComponent()
        if call == "is_modified":
            return {"call": call, "value": bool(model.isModified())}
        if call == "active_cell":
            # #1359: the active cell's kind, shown length and content digest; no text leaves.
            selection = model.CurrentController.getSelection()
            if selection is None:
                return key_trace.cell_answer("none", "", "")
            if not selection.supportsService("com.sun.star.sheet.SheetCell"):
                return key_trace.cell_answer("range", "", "")
            kind = str(selection.getType().value).lower()
            at = selection.getCellAddress()
            address = "%s:%s:%s" % (at.Sheet, at.Column, at.Row)
            return key_trace.cell_answer(
                kind, selection.getString(), selection.getFormula(), address
            )
        sheet_obj = (
            model.Sheets.getByName(sheet)
            if sheet
            else model.CurrentController.ActiveSheet
        )
        cell_obj = sheet_obj.getCellRangeByName(cell)
        if call == "get_value":
            return {"call": call, "cell": cell, "value": cell_obj.getValue()}
        if call == "get_string":
            return {"call": call, "cell": cell, "value": cell_obj.getString()}
        return {"call": call, "cell": cell, "value": cell_obj.getError()}


# ----------------------------------------------------------------- keyboard

_SENDKEYS_SPECIAL = set("{}()+%^~[]")


def _sendkeys_escape(text):
    """Escape uiautomation.SendKeys metacharacters so literal text is typed."""
    return "".join(
        ("{%s}" % ch) if ch in _SENDKEYS_SPECIAL else ch for ch in str(text)
    )


# ---------------------------------------------------------------- screenshot

def _window_rect(u32, hwnd):
    import ctypes.wintypes as wintypes

    class RECT(ctypes.Structure):
        _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                    ("right", wintypes.LONG), ("bottom", wintypes.LONG)]

    rc = RECT()
    u32.GetWindowRect(hwnd, ctypes.byref(rc))
    return (rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top)


def _gdi_screenshot(pid=None, rect=None):
    """In-session GDI capture: BitBlt the (optionally pid- or rect-clipped)
    screen into an HBITMAP, encode PNG via GDI+ (no PIL in the guest)."""
    u32 = ctypes.windll.user32
    g32 = ctypes.windll.gdi32

    if rect is not None:
        x, y, w, h = rect
    else:
        x = u32.GetSystemMetrics(76)  # SM_XVIRTUALSCREEN
        y = u32.GetSystemMetrics(77)  # SM_YVIRTUALSCREEN
        w = u32.GetSystemMetrics(78)  # SM_CXVIRTUALSCREEN
        h = u32.GetSystemMetrics(79)  # SM_CYVIRTUALSCREEN
    if w <= 0 or h <= 0:
        raise OpError("OP_FAILED", "empty capture area")

    if pid is not None:
        boxes = [
            _window_rect(u32, hwnd)
            for hwnd, wpid, wtitle, _c in _top_windows()
            if wpid == pid and wtitle
        ]
        if boxes:
            x0 = min(b[0] for b in boxes) - 8
            y0 = min(b[1] for b in boxes) - 8
            x1 = max(b[0] + b[2] for b in boxes) + 8
            y1 = max(b[1] + b[3] for b in boxes) + 8
            if rect is None:
                x, y, w, h = x0, y0, x1 - x0, y1 - y0
            else:
                x = max(x, x0)
                y = max(y, y0)
                w = min(x + w, x1) - x
                h = min(y + h, y1) - y
                if w <= 0 or h <= 0:
                    raise OpError("OP_FAILED", "rect does not intersect pid windows")

    hdc_screen = u32.GetDC(None)
    hdc_mem = g32.CreateCompatibleDC(hdc_screen)
    hbmp = g32.CreateCompatibleBitmap(hdc_screen, w, h)
    if not hbmp:
        u32.ReleaseDC(None, hdc_screen)
        g32.DeleteDC(hdc_mem)
        raise OpError("OP_FAILED", "CreateCompatibleBitmap failed")
    g32.SelectObject(hdc_mem, hbmp)
    try:
        if not g32.BitBlt(hdc_mem, 0, 0, w, h, hdc_screen, x, y, 0x00CC0020):  # SRCCOPY
            raise OpError("OP_FAILED", "BitBlt failed")
        return _hbitmap_to_png(hbmp)
    finally:
        g32.DeleteObject(hbmp)
        g32.DeleteDC(hdc_mem)
        u32.ReleaseDC(None, hdc_screen)


class _GDIPLUS_GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_ulong),
        ("Data2", ctypes.c_ushort),
        ("Data3", ctypes.c_ushort),
        ("Data4", ctypes.c_ubyte * 8),
    ]


# GDI+ built-in PNG encoder clsid {557CF406-1A04-11D3-9A73-0000F81EF32E}
_PNG_ENCODER_CLSID = _GDIPLUS_GUID(
    0x557CF406, 0x1A04, 0x11D3,
    (ctypes.c_ubyte * 8)(0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E),
)


class _GDIPLUS_STARTUP_INPUT(ctypes.Structure):
    _fields_ = [("GdiplusVersion", ctypes.c_uint32),
                ("DebugEventCallback", ctypes.c_void_p),
                ("SuppressBackgroundThread", ctypes.c_int),
                ("SuppressExternalCodecs", ctypes.c_int)]


def _hbitmap_to_png(hbmp):
    """HBITMAP -> PNG bytes via the GDI+ flat API and an HGLOBAL IStream read
    back through a comtypes IStream (no PIL, no generated typelib). Pattern
    proven on the live VM."""
    import ctypes
    from ctypes import (POINTER, HRESULT, byref, c_longlong, c_ulong,
                        c_ulonglong, c_void_p)

    import comtypes
    from comtypes import GUID, IUnknown, STDMETHOD

    class _IStream(IUnknown):
        _iid_ = GUID("{0000000C-0000-0000-C000-000000000046}")
        _methods_ = [
            STDMETHOD(HRESULT, "Read", [c_void_p, c_ulong, POINTER(c_ulong)]),
            STDMETHOD(HRESULT, "Write", [c_void_p, c_ulong, POINTER(c_ulong)]),
            STDMETHOD(
                HRESULT, "Seek",
                [c_longlong, c_ulong, POINTER(c_ulonglong)],
            ),
        ]

    gdiplus = ctypes.WinDLL("gdiplus")
    ole32 = ctypes.OleDLL("ole32")

    token = c_ulong()
    startup = _GDIPLUS_STARTUP_INPUT()
    startup.GdiplusVersion = 1
    if gdiplus.GdiplusStartup(byref(token), byref(startup), None) != 0:
        raise OpError("OP_FAILED", "GdiplusStartup failed")
    try:
        stream = POINTER(_IStream)()
        if ole32.CreateStreamOnHGlobal(None, True, byref(stream)) != 0:
            raise OpError("OP_FAILED", "CreateStreamOnHGlobal failed")
        bmp = c_void_p()
        status = gdiplus.GdipCreateBitmapFromHBITMAP(hbmp, None, byref(bmp))
        if status != 0:
            raise OpError("OP_FAILED", "GdipCreateBitmapFromHBITMAP hr=%d" % status)
        try:
            status = gdiplus.GdipSaveImageToStream(
                bmp, stream, byref(_PNG_ENCODER_CLSID), None
            )
            if status != 0:
                raise OpError("OP_FAILED", "GdipSaveImageToStream hr=%d" % status)
            pos = c_ulonglong()
            stream.Seek(c_longlong(0), 0, byref(pos))  # STREAM_SEEK_SET
            chunks = []
            while True:
                buf = ctypes.create_string_buffer(65536)
                got = c_ulong()
                stream.Read(buf, 65536, byref(got))
                if got.value == 0:
                    break
                chunks.append(buf.raw[: got.value])
            return b"".join(chunks)
        finally:
            gdiplus.GdipDisposeImage(bmp)
    finally:
        gdiplus.GdiplusShutdown(token)

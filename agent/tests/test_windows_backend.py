"""Off-Windows unit tests for WindowsBackend helpers: timeout config parsing,
SendKeys escaping, timeout classification, element caps, import guard.

Everything touching real COM/UIA runs on the VM (validation section of
M1-006); these pin the pure-Python contracts.
"""

import importlib
import sys

import pytest


def _load_windows_backend():
    import myco_agent.windows_backend as wb

    importlib.reload(wb_mod if (wb_mod := sys.modules.get("myco_agent.windows_backend")) else wb)
    return sys.modules["myco_agent.windows_backend"]


@pytest.fixture()
def wb(monkeypatch):
    import myco_agent.windows_backend as module

    monkeypatch.delenv("MYCO_UIA_CONNECT_TIMEOUT_MS", raising=False)
    monkeypatch.delenv("MYCO_UIA_TRANSACTION_TIMEOUT_MS", raising=False)
    return importlib.reload(module)


# ----------------------------------------------------------------- timeouts

def test_default_timeouts(wb):
    assert wb._connect_timeout_ms() == 5000
    assert wb._transaction_timeout_ms() == 10000


def test_env_timeouts(wb, monkeypatch):
    monkeypatch.setenv("MYCO_UIA_CONNECT_TIMEOUT_MS", "2500")
    monkeypatch.setenv("MYCO_UIA_TRANSACTION_TIMEOUT_MS", "40000")
    assert wb._connect_timeout_ms() == 2500
    assert wb._transaction_timeout_ms() == 40000


def test_env_timeouts_reject_garbage_and_negatives(wb, monkeypatch):
    monkeypatch.setenv("MYCO_UIA_CONNECT_TIMEOUT_MS", "soon")
    assert wb._connect_timeout_ms() == 5000  # falls back to default
    monkeypatch.setenv("MYCO_UIA_CONNECT_TIMEOUT_MS", "-100")
    assert wb._connect_timeout_ms() == 0  # clamped at zero


class _FakeHresult:
    value = 0x80131505


def test_is_timeout_error_recognizes_uia_timeout(wb):
    class COMError(Exception):
        hresult = _FakeHresult()

    assert wb._is_timeout_error(COMError("The operation timed out"))


def test_is_timeout_error_plain_exception_false(wb):
    assert not wb._is_timeout_error(ValueError("nope"))


def test_is_timeout_error_timeout_error_true(wb):
    assert wb._is_timeout_error(TimeoutError())


# ------------------------------------------------------------------ sendkeys

def test_sendkeys_escape_braces_metacharacters(wb):
    # each special char is individually braced
    assert wb._sendkeys_escape("a{b}c") == "a{{}b{}}c"
    assert wb._sendkeys_escape("50%") == "50{%}"
    assert wb._sendkeys_escape("(x)") == "{(}x{)}"
    assert wb._sendkeys_escape("a+b") == "a{+}b"
    assert wb._sendkeys_escape("plain-text 42") == "plain-text 42"


def test_sendkeys_escape_non_string_input(wb):
    assert wb._sendkeys_escape(42) == "42"


# --------------------------------------------------------------- caps / guards

def test_max_elements_and_windows_are_bounded(wb):
    assert wb.MAX_ELEMENTS == 3000
    assert wb.MAX_WINDOWS == 8
    assert wb.MAX_SEARCH_DEPTH >= 8  # deep enough to reach Calc's Name Box


def test_backend_rejects_non_windows(monkeypatch):
    from myco_agent.windows_backend import WindowsBackend

    monkeypatch.setattr(sys, "platform", "darwin")
    with pytest.raises(RuntimeError, match="requires Windows"):
        WindowsBackend()


def test_import_on_mac_os_is_clean():
    import myco_agent.windows_backend  # noqa: F401


def test_uia_tree_bad_depth_is_op_error(wb, monkeypatch):
    """depth < 0 must raise BAD_REQUEST before touching the desktop."""
    from myco_agent.protocol import OpError

    monkeypatch.setattr(wb.os, "name", "nt")
    backend = wb.WindowsBackend()
    with pytest.raises(OpError) as exc:
        backend.uia_tree(depth=-1)
    assert exc.value.code == "BAD_REQUEST"


def test_screenshot_bad_rect_is_op_error(wb, monkeypatch):
    from myco_agent.protocol import OpError

    monkeypatch.setattr(wb.os, "name", "nt")
    backend = wb.WindowsBackend()
    with pytest.raises(OpError) as exc:
        backend.screenshot(rect=[1, 2, 3])
    assert exc.value.code == "BAD_REQUEST"
    with pytest.raises(OpError):
        backend.screenshot(rect=[1, 2, 3, "x"])


# ----------------------------------------------------------------- kill


def _backend_with_image(wb, monkeypatch, live_pids):
    """A WindowsBackend with a scripted process listing and controlled taskkill
    outcome, so the kill contract can be pinned off-Windows.

    `_pids_of_image` is called twice per image kill (before, after). The second
    call reports the post-kill state, which is what makes "died" and "survived"
    distinguishable at all - the distinction the old code could not make.
    """
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    calls = {"n": 0}
    after = {"pids": []}  # what the SECOND listing reports (post-kill truth)

    def fake_pids_of_image(image_name):
        calls["n"] += 1
        return list(live_pids) if calls["n"] == 1 else list(after["pids"])

    monkeypatch.setattr(wb.WindowsBackend, "_pids_of_image", staticmethod(fake_pids_of_image))
    return backend, after


def _script_taskkill(monkeypatch, returncode):
    """Control taskkill's exit status and record the argv it was invoked with."""
    calls = []

    def fake_run(argv, **kwargs):
        calls.append(argv)

        class P:
            pass

        p = P()
        p.returncode = returncode
        p.stdout = ""
        p.stderr = "" if returncode == 0 else "ERROR: The process could not be terminated."
        return p

    monkeypatch.setattr("subprocess.run", fake_run)
    return calls


def test_kill_reports_success_when_process_dies(wb, monkeypatch):
    backend, after = _backend_with_image(wb, monkeypatch, [3708])
    _script_taskkill(monkeypatch, 0)
    after["pids"] = []  # the kill worked
    result = backend.kill(image_name="soffice.bin")
    assert result["killed"] == [3708]
    assert "errors" not in result


def test_kill_reports_error_when_the_process_survives(wb, monkeypatch):
    """The 2026-11-22 failure shape: taskkill fails, the process is still there,
    and the caller is told nothing. killed=[] must not read as "guest is clean"."""
    backend, after = _backend_with_image(wb, monkeypatch, [3708])
    _script_taskkill(monkeypatch, 1)
    after["pids"] = [3708]  # it survived
    result = backend.kill(image_name="soffice.bin")
    assert result["killed"] == []
    assert result["errors"], "a failed kill that left the process alive must be reported"
    assert "survivors=[3708]" in result["errors"][0]


def test_kill_reports_error_on_nonzero_rc_even_if_the_process_died(wb, monkeypatch):
    backend, after = _backend_with_image(wb, monkeypatch, [3708])
    _script_taskkill(monkeypatch, 1)
    after["pids"] = []  # died despite the non-zero returncode
    result = backend.kill(image_name="soffice.bin")
    assert result["killed"] == [3708]
    assert result["errors"], "a non-zero taskkill returncode is reported even when nothing survives"


def test_kill_says_nothing_when_there_was_nothing_to_kill(wb, monkeypatch):
    """An empty process list is success, not an error - the distinction the old
    code could not make."""
    backend, _ = _backend_with_image(wb, monkeypatch, [])
    _script_taskkill(monkeypatch, 0)
    result = backend.kill(image_name="soffice.bin")
    assert result["killed"] == []
    assert "errors" not in result


# ----------------------------------------------------------------- foreground (#1350)


class _FakeUser32:
    """A desktop of top-level windows by handle: {hwnd: (pid, thread, class)}, the foreground
    holder, and every call that could send input or change a window's size, recorded."""

    def __init__(self, windows, foreground, takes=True, iconic=(), takes_on=1):
        self.windows = windows
        self.fg = foreground
        self.takes = takes
        # #1352 (N-e): the raise takes effect only on this SetForegroundWindow call (1-based).
        self.takes_on = takes_on
        self.iconic = set(iconic)
        self.calls = []

    def GetForegroundWindow(self):
        return self.fg

    def IsWindow(self, hwnd):
        return hwnd in self.windows

    def IsIconic(self, hwnd):
        return hwnd in self.iconic

    def GetWindowThreadProcessId(self, hwnd, pid_ref):
        pid, thread, _cls = self.windows.get(hwnd, (0, 0, ""))
        if pid_ref is not None:
            pid_ref._obj.value = pid
        return thread

    def GetClassNameW(self, hwnd, buf, size):
        buf.value = self.windows.get(hwnd, (0, 0, ""))[2]
        return len(buf.value)

    def AttachThreadInput(self, a, b, attach):
        self.calls.append(("AttachThreadInput", b, attach))
        return 1

    def ShowWindow(self, hwnd, cmd):
        self.calls.append(("ShowWindow", hwnd, cmd))
        self.iconic.discard(hwnd)

    def BringWindowToTop(self, hwnd):
        self.calls.append(("BringWindowToTop", hwnd))

    def SetForegroundWindow(self, hwnd):
        self.calls.append(("SetForegroundWindow", hwnd))
        tries = sum(1 for c in self.calls if c[0] == "SetForegroundWindow")
        if self.takes and tries >= self.takes_on:
            self.fg = hwnd
        return 1

    def keybd_event(self, *args):
        self.calls.append(("keybd_event",) + args)

    def SendInput(self, *args):
        self.calls.append(("SendInput",) + args)


def _foreground_backend(wb, monkeypatch, u32):
    monkeypatch.setattr(wb, "_u32", lambda: u32)
    monkeypatch.setattr(wb, "_current_thread_id", lambda: 1)
    monkeypatch.setattr("time.sleep", lambda s: None)
    return wb.WindowsBackend.__new__(wb.WindowsBackend)


_DESKTOP = {77: (4242, 11, "SALFRAME"), 90: (5616, 22, "ConsoleWindowClass")}


def test_foreground_raises_calc_over_the_console_by_handle_and_sends_no_key(wb, monkeypatch):
    u32 = _FakeUser32(_DESKTOP, 90)
    backend = _foreground_backend(wb, monkeypatch, u32)
    result = backend.foreground(77, 4242)
    assert result == {"hwnd": 77, "pid": 4242, "class": "SALFRAME", "raised": True}
    names = [c[0] for c in u32.calls]
    assert "keybd_event" not in names and "SendInput" not in names
    # A window that is not minimised is never restored: a maximised Calc keeps its layout.
    assert "ShowWindow" not in names
    # Attached to the console's input thread for the raise, and detached after.
    assert ("AttachThreadInput", 22, True) in u32.calls
    assert ("AttachThreadInput", 22, False) in u32.calls


def test_foreground_restores_a_minimised_window_only(wb, monkeypatch):
    u32 = _FakeUser32(_DESKTOP, 90, iconic=[77])
    backend = _foreground_backend(wb, monkeypatch, u32)
    assert backend.foreground(77, 4242)["raised"] is True
    assert ("ShowWindow", 77, 9) in u32.calls


def test_foreground_already_held_touches_nothing(wb, monkeypatch):
    u32 = _FakeUser32(_DESKTOP, 77)
    backend = _foreground_backend(wb, monkeypatch, u32)
    assert backend.foreground(77, 4242)["raised"] is True
    assert u32.calls == []


def test_foreground_that_cannot_be_taken_reports_the_holder(wb, monkeypatch):
    u32 = _FakeUser32(_DESKTOP, 90, takes=False)
    backend = _foreground_backend(wb, monkeypatch, u32)
    result = backend.foreground(77, 4242, timeout_s=0.0)
    assert result == {"hwnd": 90, "pid": 5616, "class": "ConsoleWindowClass", "raised": False}


class _Clock:
    """#1352 (N-e): a fake monotonic clock that only `time.sleep` advances. It refuses to sleep
    past a bound, so a loop that ignores its deadline fails the test instead of hanging it."""

    def __init__(self, limit_s=30.0):
        self.now = 1000.0
        self.slept = []
        self.limit_s = limit_s

    def monotonic(self):
        return self.now

    def sleep(self, s):
        self.slept.append(s)
        if sum(self.slept) > self.limit_s:
            raise AssertionError("the raise loop slept past any deadline")
        self.now += s


def _clocked_backend(wb, monkeypatch, u32):
    backend = _foreground_backend(wb, monkeypatch, u32)
    clock = _Clock()
    monkeypatch.setattr("time.monotonic", clock.monotonic)
    monkeypatch.setattr("time.sleep", clock.sleep)
    return backend, clock


def test_foreground_retries_a_raise_that_takes_effect_late(wb, monkeypatch):
    # #1352 (N-e): SetForegroundWindow takes effect only on the third try. The loop waits
    # between tries and keeps raising until the window holds the foreground, within 3 s.
    u32 = _FakeUser32(_DESKTOP, 90, takes_on=3)
    backend, clock = _clocked_backend(wb, monkeypatch, u32)
    result = backend.foreground(77, 4242)
    assert result == {"hwnd": 77, "pid": 4242, "class": "SALFRAME", "raised": True}
    assert [c for c in u32.calls if c[0] == "SetForegroundWindow"] == [
        ("SetForegroundWindow", 77)
    ] * 3
    assert clock.slept == [0.2, 0.2, 0.2]
    names = [c[0] for c in u32.calls]
    assert "keybd_event" not in names and "SendInput" not in names


def test_foreground_raise_gives_up_after_its_3s_deadline(wb, monkeypatch):
    # #1352 (N-e): a window that never takes the foreground is retried every 0.2 s until the
    # default 3 s deadline passes, then reported not raised, with the holder named.
    u32 = _FakeUser32(_DESKTOP, 90, takes=False)
    backend, clock = _clocked_backend(wb, monkeypatch, u32)
    result = backend.foreground(77, 4242)
    assert result == {"hwnd": 90, "pid": 5616, "class": "ConsoleWindowClass", "raised": False}
    assert set(clock.slept) == {0.2}
    # It gives up on the first check past the deadline (start + 3 s), not before or long after.
    assert 1003.0 < clock.now <= 1003.2 + 1e-9
    tries = [c for c in u32.calls if c[0] == "SetForegroundWindow"]
    assert len(tries) == len(clock.slept)
    # Every attach to the holder's input thread is undone.
    attaches = [c for c in u32.calls if c[0] == "AttachThreadInput"]
    assert attaches.count(("AttachThreadInput", 22, True)) == len(tries)
    assert attaches.count(("AttachThreadInput", 22, False)) == len(tries)


def test_foreground_read_only_and_no_foreground(wb, monkeypatch):
    u32 = _FakeUser32(_DESKTOP, 0)
    backend = _foreground_backend(wb, monkeypatch, u32)
    assert backend.foreground() == {"hwnd": 0, "pid": 0, "class": "", "raised": None}
    assert u32.calls == []


@pytest.mark.parametrize("hwnd,pid", [(90, 4242), (55, 4242)])
def test_foreground_refuses_a_handle_that_is_not_a_window_of_the_pid(wb, monkeypatch, hwnd, pid):
    from myco_agent.protocol import OpError

    u32 = _FakeUser32(_DESKTOP, 90)
    backend = _foreground_backend(wb, monkeypatch, u32)
    with pytest.raises(OpError) as exc:
        backend.foreground(hwnd, pid)
    assert exc.value.code == "OP_FAILED"
    assert u32.calls == []


# ------------------------------------------------------------------ key trace (#1359)

class _FakeHook:
    """Stands in for the low-level hook thread: the events it is fed, through the real
    recorder."""

    made = []

    def __init__(self, vk):
        from myco_agent import key_trace

        self.recorder = key_trace.KeyTraceRecorder(vk)
        self.started = self.stopped = False
        _FakeHook.made.append(self)

    def start(self):
        self.started = True

    def stop(self):
        self.stopped = True
        return self.recorder.answer()


def _trace_backend(wb, monkeypatch, mods=(), caret=None, focus=None):
    _FakeHook.made = []
    monkeypatch.setattr(wb, "_KeyTraceHook", _FakeHook)
    monkeypatch.setattr(wb, "_mods_down", lambda: list(mods))
    monkeypatch.setattr(wb, "_foreground_caret", lambda: caret)
    monkeypatch.setattr(wb.WindowsBackend, "_focus", lambda self: focus)
    return wb.WindowsBackend.__new__(wb.WindowsBackend)


def test_key_trace_start_and_stop_answer_closed_codes(wb, monkeypatch):
    backend = _trace_backend(wb, monkeypatch, mods=["alt"], caret=True, focus=50029)
    assert backend.key_trace_start(0x53) == {"mods_down": ["alt"], "caret": True, "focus": 50029}
    hook = _FakeHook.made[0]
    assert hook.started
    hook.recorder.record(0x53, True, True)
    hook.recorder.record(0x53, False, True)
    assert backend.key_trace_stop() == {
        "events": [
            {"key": "key", "down": True, "injected": True},
            {"key": "key", "down": False, "injected": True},
        ],
        "overflow": 0,
        "mods_down": ["alt"],
        "caret": True,
        "focus": 50029,
    }
    assert hook.stopped


class _Focused:
    def __init__(self, control_type):
        self.CurrentControlType = control_type


class _Uia:
    def __init__(self, element=None, error=None):
        self._element, self._error = element, error

    def GetFocusedElement(self):
        if self._error is not None:
            raise self._error
        return self._element


@pytest.mark.parametrize(
    "client, expected",
    [
        (_Uia(_Focused(50004)), 50004),
        (_Uia(_Focused(49999)), None),
        (_Uia(error=OSError("no focus")), None),
    ],
)
def test_focus_reads_the_focused_control_type_and_never_raises(wb, monkeypatch, client, expected):
    # #1344 rule 3: a reading beside the hook; a failure is no reading, never a failed trace.
    monkeypatch.setattr(wb.WindowsBackend, "_uia_thread", lambda self: client)
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    assert backend._focus() == expected


def test_key_trace_a_second_start_ends_the_first(wb, monkeypatch):
    backend = _trace_backend(wb, monkeypatch)
    backend.key_trace_start(0x53)
    backend.key_trace_start(0x0D)
    first, second = _FakeHook.made
    assert first.stopped and not second.stopped
    backend.key_trace_stop()
    assert second.stopped


def test_key_trace_stop_without_a_trace_is_op_failed(wb, monkeypatch):
    from myco_agent.protocol import OpError

    backend = _trace_backend(wb, monkeypatch)
    with pytest.raises(OpError) as exc:
        backend.key_trace_stop()
    assert exc.value.code == "OP_FAILED"


def test_key_trace_classifies_modifiers_left_right_and_generic():
    from myco_agent import key_trace

    for vk, name in [(0x11, "ctrl"), (0xA2, "ctrl"), (0xA3, "ctrl"), (0x10, "shift"),
                     (0xA0, "shift"), (0x12, "alt"), (0xA5, "alt"), (0x5B, "win"), (0x5C, "win")]:
        assert key_trace.key_class(vk, 0x53) == name
    assert key_trace.key_class(0x53, 0x53) == "key"
    assert key_trace.key_class(0x41, 0x53) == "other"
    assert key_trace.is_down(0x0100) and key_trace.is_down(0x0104)
    assert not key_trace.is_down(0x0101) and not key_trace.is_down(0x0105)
    assert key_trace.is_injected(0x10) and not key_trace.is_injected(0x01)
    assert key_trace.mods_down(lambda vk: vk in (0x11, 0x5C)) == ["ctrl", "win"]


class _Enum:
    def __init__(self, value):
        self.value = value


class _Cell:
    def __init__(self, kind, shown, formula, service="com.sun.star.sheet.SheetCell"):
        self._kind, self._shown, self._formula, self._service = kind, shown, formula, service

    def supportsService(self, name):
        return name == self._service

    def getType(self):
        return _Enum(self._kind)

    def getString(self):
        return self._shown

    def getFormula(self):
        return self._formula

    def getCellAddress(self):
        from types import SimpleNamespace

        return SimpleNamespace(Sheet=0, Column=4, Row=2)


def _fake_uno(monkeypatch, selection):
    from types import ModuleType, SimpleNamespace

    model = SimpleNamespace(
        CurrentController=SimpleNamespace(getSelection=lambda: selection),
        isModified=lambda: True,
    )
    desktop = SimpleNamespace(getCurrentComponent=lambda: model)
    ctx = SimpleNamespace(
        ServiceManager=SimpleNamespace(createInstanceWithContext=lambda name, c: desktop)
    )
    resolver = SimpleNamespace(resolve=lambda url: ctx)
    local = SimpleNamespace(
        ServiceManager=SimpleNamespace(createInstanceWithContext=lambda name, c: resolver)
    )
    uno = ModuleType("uno")
    uno.getComponentContext = lambda: local
    monkeypatch.setitem(sys.modules, "uno", uno)


@pytest.mark.parametrize(
    "selection, kind, length, content",
    [
        (_Cell("TEXT", "4242", "4242"), "text", 4, "4242"),
        (_Cell("FORMULA", "12", "=A1*2"), "formula", 2, "=A1*2"),
        (_Cell("EMPTY", "", ""), "empty", 0, ""),
        (_Cell("TEXT", "x", "x", service="com.sun.star.sheet.SheetCellRange"), "range", 0, ""),
        (None, "none", 0, ""),
    ],
)
def test_uno_active_cell_is_kind_length_and_digest(wb, monkeypatch, selection, kind, length, content):
    import hashlib

    _fake_uno(monkeypatch, selection)
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    answer = backend.uno_eval("active_cell", socket="2002")
    # #1344: a single cell's address (sheet 0, column 4, row 2: E3) as a digest; none else.
    address = "0:4:2" if kind not in ("range", "none") else ""
    assert answer == {
        "call": "active_cell",
        "kind": kind,
        "length": length,
        "digest": hashlib.sha256(content.encode()).hexdigest(),
        "address": hashlib.sha256(address.encode()).hexdigest(),
    }

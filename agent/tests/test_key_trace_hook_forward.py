"""#1433 (N2 of #1432's round-2 verifier): the real low-level keyboard hook proc that
`_KeyTraceHook` builds passes every event on to `CallNextHookEx`.

`key_trace.hook_step` is tested with an injected `call_next`; these tests drive the proc the
backend itself builds and installs, through `fake_win32.FakeWindows` (no Windows, no keyboard).
The fake's `GetMessageW` delivers each scripted event to the installed proc, as Windows does
while the hook's thread pumps its queue, and its `CallNextHookEx` records what it is handed and
answers a value of its own. A proc that drops, alters or answers in place of the forward would
swallow or change the guest's keyboard input.
"""

import ctypes
import ctypes.wintypes as wintypes
import importlib

import pytest

from fake_win32 import MASK64, FakeWindows

#: Sign-extended handles (bit 31 set), so the hook handle is a full 64-bit value.
BASE = 0xFFFF_FFFF_8000_2000

WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_SYSKEYDOWN = 0x0104
LLKHF_INJECTED = 0x10
F15 = 0x7E


class KBDLLHOOKSTRUCT(ctypes.Structure):
    """The host layout of the backend's own `KBDLLHOOKSTRUCT` (`_KeyTraceHook._run`)."""

    _fields_ = [
        ("vkCode", wintypes.DWORD),
        ("scanCode", wintypes.DWORD),
        ("flags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


@pytest.fixture()
def wb():
    import myco_agent.windows_backend as module

    return importlib.reload(module)


def _events():
    """Three events as the input system hands them to the hook: two HC_ACTION keys (lParam a
    real `KBDLLHOOKSTRUCT*`), and a negative `nCode` with a wide wParam and lParam, which the
    proc must pass on without reading."""
    down = KBDLLHOOKSTRUCT(vkCode=F15, flags=0)
    up = KBDLLHOOKSTRUCT(vkCode=0x41, flags=LLKHF_INJECTED)
    events = [
        (0, WM_KEYDOWN, ctypes.addressof(down)),
        (0, WM_KEYUP, ctypes.addressof(up)),
        (-1, 0xFFFF_FFFF_FFFF_0104, 0x7FFF_ABCD_1234_5678),
    ]
    return events, (down, up)


def _run_hook(wb, monkeypatch, answers):
    world = FakeWindows(BASE)
    world.install(monkeypatch)
    events, keep_alive = _events()
    world.hook_events = list(events)
    world.next_hook_answers = list(answers)
    hook = wb._KeyTraceHook(F15)
    hook._run()  # installs the proc, pumps once (the events reach it), unhooks
    del keep_alive
    return world, hook, events


def test_every_event_is_forwarded_unchanged_with_the_hook_handle(wb, monkeypatch):
    world, hook, events = _run_hook(wb, monkeypatch, answers=[0, 0, 0])
    assert world.hooks_installed == [(13, hook._proc)]  # WH_KEYBOARD_LL, the proc kept alive
    handle = world.hook_handle
    assert handle & MASK64 == handle and handle > 0xFFFF_FFFF  # a whole 64-bit handle
    assert world.forwarded == [
        (handle, code, wparam & MASK64, lparam) for code, wparam, lparam in events
    ]
    assert world.unhooked == [handle]


def test_the_proc_answers_the_forwards_own_result(wb, monkeypatch):
    """Whatever `CallNextHookEx` answers is the proc's answer, a wide or negative LRESULT
    included: the proc never answers in its place (a nonzero answer of its own would block the
    key from the rest of the system)."""
    answers = [0x1_0000_0001, -7, 0x7FFF_FFFF_FFFF_FFF0]
    world, _hook, _events_ = _run_hook(wb, monkeypatch, answers=answers)
    assert world.hook_answers == answers


def test_forwarding_still_records_the_trace(wb, monkeypatch):
    _world, hook, _events_ = _run_hook(wb, monkeypatch, answers=[0, 0, 0])
    assert hook.recorder.answer() == {
        "events": [
            {"key": "key", "down": True, "injected": False},
            {"key": "other", "down": False, "injected": True},
        ],
        "overflow": 0,
    }


def test_an_event_that_cannot_be_read_is_still_forwarded(wb, monkeypatch):
    """HC_ACTION with an lParam the proc cannot read: nothing recorded, the event still passes
    on with its answer."""
    world = FakeWindows(BASE)
    world.install(monkeypatch)
    hook = wb._KeyTraceHook(F15)
    monkeypatch.setattr(
        hook.recorder, "record", lambda *a: (_ for _ in ()).throw(RuntimeError("unreadable"))
    )
    event = KBDLLHOOKSTRUCT(vkCode=F15)
    world.hook_events = [(0, WM_SYSKEYDOWN, ctypes.addressof(event))]
    world.next_hook_answers = [5]
    hook._run()
    assert world.forwarded == [(world.hook_handle, 0, WM_SYSKEYDOWN, ctypes.addressof(event))]
    assert world.hook_answers == [5]
    assert hook.recorder.answer() == {"events": [], "overflow": 0}

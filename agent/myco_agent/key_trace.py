"""#1359: the guest's key trace and active-cell reading, as closed codes and counts.

C1 r10 sent a foreground Ctrl+S to a verified Calc frame and Calc did not save. What Cua's
foreground path injects is not in this repo, so the agent records the key events the guest's
input system actually processes while Cua sends a key (a low-level keyboard hook in
`windows_backend.py`; it sees `SendInput`/`keybd_event` input, not posted window messages),
reduced here to closed codes: which modifier, the watched key, or another key; down or up; and
whether the event carried the injected flag. No character, scan code or time is kept.

This module is pure (no Windows API), so the classification is tested on any platform.
"""

import hashlib

#: The trace keeps at most this many events; the rest are only counted.
MAX_EVENTS = 32

#: Virtual-key codes of the modifiers, generic and left/right.
_MODIFIER_VKS = {
    0x10: "shift", 0xA0: "shift", 0xA1: "shift",
    0x11: "ctrl", 0xA2: "ctrl", 0xA3: "ctrl",
    0x12: "alt", 0xA4: "alt", 0xA5: "alt",
    0x5B: "win", 0x5C: "win",
}

#: The generic virtual-key code `GetAsyncKeyState` is asked about, per modifier.
MODIFIER_STATE_VKS = (("ctrl", 0x11), ("shift", 0x10), ("alt", 0x12), ("win", 0x5B), ("win", 0x5C))

_WM_KEYDOWN = 0x0100
_WM_SYSKEYDOWN = 0x0104
_LLKHF_INJECTED = 0x10


def key_class(vk, watched_vk):
    """A virtual-key code as a closed code: a modifier name, `key` (the watched key), `other`."""
    if vk in _MODIFIER_VKS:
        return _MODIFIER_VKS[vk]
    return "key" if vk == watched_vk else "other"


def is_down(message):
    """Whether a low-level keyboard hook's message is a key-down (plain or with Alt)."""
    return message in (_WM_KEYDOWN, _WM_SYSKEYDOWN)


def is_injected(flags):
    """Whether a low-level keyboard hook's flags carry `LLKHF_INJECTED`."""
    return bool(flags & _LLKHF_INJECTED)


def mods_down(is_held):
    """The modifiers held now, given `is_held(vk)`; each name once, in a fixed order."""
    held = []
    for name, vk in MODIFIER_STATE_VKS:
        if name not in held and is_held(vk):
            held.append(name)
    return held


class KeyTraceRecorder:
    """The events of one trace, classified as they arrive, capped at `MAX_EVENTS`."""

    def __init__(self, watched_vk):
        self.watched_vk = watched_vk
        self.events = []
        self.overflow = 0

    def record(self, vk, down, injected):
        if len(self.events) >= MAX_EVENTS:
            self.overflow += 1
            return
        self.events.append(
            {"key": key_class(vk, self.watched_vk), "down": bool(down), "injected": bool(injected)}
        )

    def answer(self):
        return {"events": list(self.events), "overflow": self.overflow}


def hook_step(recorder, code, message, read_event, call_next):
    """One call of the low-level keyboard hook (#1361 round 1: pure, so it is tested off Windows).

    For `code == 0` (HC_ACTION), records the event `read_event()` gives as `(vk, flags)`; any
    failure there is swallowed, so the trace never stalls the guest's input. Every call, whatever
    the code and whatever failed, answers `call_next()` (`CallNextHookEx`): the event passes on
    unchanged, and no input is swallowed."""
    if code == 0:
        try:
            vk, flags = read_event()
            recorder.record(int(vk), is_down(int(message)), is_injected(int(flags)))
        except Exception:
            pass
    return call_next()


CELL_KINDS = ("empty", "value", "text", "formula", "range", "none")


def cell_answer(kind, shown, content, address=""):
    """The `active_cell` answer: the content kind, the shown text's length, and a SHA-256 of the
    content (formula or text), so a change can be seen without the text leaving the guest.

    #1344: and a SHA-256 of the cell's address (`sheet:column:row`), so the host can see the
    cursor move (Enter, an arrow) without the address leaving the guest either."""
    if kind not in CELL_KINDS:
        kind = "none"
    return {
        "call": "active_cell",
        "kind": kind,
        "length": len(shown or ""),
        "digest": hashlib.sha256((content or "").encode("utf-8")).hexdigest(),
        "address": hashlib.sha256((address or "").encode("utf-8")).hexdigest(),
    }


#: #1344: the UI Automation control type ids (`UIA_*ControlTypeId`) a focus reading may name.
FOCUS_TYPE_MIN = 50000
FOCUS_TYPE_MAX = 50040


def focus_code(control_type):
    """#1344 rule 3: the focused element's UI Automation control type as a closed code (an id in
    the UIA range), or None for anything else. Key probe 3 found the key hook blind to keys that
    landed; a cell editor opening moves the focus, which this reading can show."""
    if isinstance(control_type, bool) or not isinstance(control_type, int):
        return None
    return control_type if FOCUS_TYPE_MIN <= control_type <= FOCUS_TYPE_MAX else None

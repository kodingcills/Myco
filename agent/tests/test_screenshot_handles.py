"""#1417: the screenshot op with 64-bit handles, through the agent's request handler.

Key probe 4 (#1409): `screenshotTo` failed in 6 of 19 calls with `OP_FAILED` `ArgumentError:
argument 1: OverflowError: int too long to convert`. uiautomation, which any UIA op imports,
sets `restype = c_void_p` on the shared `ctypes.windll.user32.GetDC` and
`ctypes.windll.gdi32.CreateCompatibleDC` / `SelectObject` (uiautomation 2.0.29, the guest's pin,
lines 129-140). From then on a screen DC whose bit 31 is set comes back sign-extended
(0xFFFFFFFF8xxxxxxx), and the undeclared `CreateCompatibleDC(hdc)` cannot pass it.

These tests run the op against `fake_win32.FakeWindows`, which converts as ctypes does on
64-bit Windows, with handles above 2**31, above 2**32 and sign-extended, with and without
uiautomation's changes applied.
"""

import ctypes
import importlib
import json

import pytest

from fake_win32 import FAKE_PNG, FakeWindows, undeclared_overflow

TOKEN = "t"
SHOT = "C:\\myco\\plan-shots\\run-1\\step-1-1.png"

#: Handle bases: above 2**31 (a C long still takes it), above 2**32, and sign-extended (bit 31
#: set, as Windows widens a 32-bit handle).
BASES = {
    "above-2^31": 0x8000_1000,
    "above-2^32": 0x1_0000_1000,
    "sign-extended": 0xFFFF_FFFF_8000_1000,
}


def _apply_uiautomation_declarations():
    """What `import uiautomation` (2.0.29) does to the shared ctypes.windll objects."""
    ctypes.windll.user32.GetDC.restype = ctypes.c_void_p
    ctypes.windll.user32.GetForegroundWindow.restype = ctypes.c_void_p
    ctypes.windll.gdi32.CreateCompatibleDC.restype = ctypes.c_void_p
    ctypes.windll.gdi32.SelectObject.restype = ctypes.c_void_p


@pytest.fixture(params=sorted(BASES))
def base(request):
    return BASES[request.param]


@pytest.fixture(params=[False, True], ids=["fresh", "after-uiautomation"])
def uiautomation_loaded(request):
    return request.param


@pytest.fixture()
def desktop(monkeypatch, base, uiautomation_loaded):
    world = FakeWindows(base)
    world.install(monkeypatch)
    if uiautomation_loaded:
        _apply_uiautomation_declarations()
    return world


def _backend(monkeypatch):
    import myco_agent.windows_backend as module

    wb = importlib.reload(module)
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    written = {}

    def write_file(path, data_b64):
        import base64

        written[path] = base64.b64decode(data_b64)
        return {"bytes": len(written[path])}

    monkeypatch.setattr(backend, "write_file", write_file)
    return backend, written


def _screenshot_to(backend, path=SHOT):
    from myco_agent.protocol import handle_request

    line = json.dumps({"id": 1, "token": TOKEN, "op": "screenshot", "params": {"save_to": path}})
    return handle_request(line, backend, TOKEN)


def test_screenshot_to_answers_ok_with_wide_handles(desktop, monkeypatch):
    """Fails on main for {above-2^32, sign-extended} x after-uiautomation with the probe's
    own text: `ArgumentError: argument 1: OverflowError: int too long to convert`."""
    backend, written = _backend(monkeypatch)
    reply = _screenshot_to(backend)
    assert reply == {"ok": True, "id": 1, "result": {"path": SHOT, "bytes": len(FAKE_PNG)}}
    assert written == {SHOT: FAKE_PNG}


def test_thirty_shots_in_a_row_all_succeed(desktop, monkeypatch):
    """The live check's shape, offline: 30 shots, 0 failures, nothing left behind."""
    backend, _ = _backend(monkeypatch)
    replies = [_screenshot_to(backend, SHOT.replace("1-1", "1-%d" % n)) for n in range(1, 31)]
    assert [r["ok"] for r in replies] == [True] * 30
    assert desktop.live() == []


def test_screenshot_releases_every_gdi_object(desktop, monkeypatch):
    """The bitmap is deselected before it is deleted; a bitmap still selected into a DC is not
    deleted, so each shot leaked one (fails on main)."""
    backend, _ = _backend(monkeypatch)
    _screenshot_to(backend)
    assert desktop.live() == []


def test_screenshot_makes_only_declared_calls(desktop, monkeypatch):
    """Every Win32 call in the path has its argtypes and restype declared (fails on main)."""
    backend, _ = _backend(monkeypatch)
    _screenshot_to(backend)
    called = {repr(c) for c in desktop.calls}
    assert {"gdi32.CreateCompatibleDC", "gdiplus.GdipCreateBitmapFromHBITMAP"} <= called
    assert sorted({repr(c) for c in desktop.calls if not c.declared}) == []


def test_screenshot_never_uses_the_shared_windll(desktop, monkeypatch):
    """uiautomation changes the shared ctypes.windll objects; the agent loads its own (fails on
    main, whose GDI calls go through ctypes.windll)."""
    backend, _ = _backend(monkeypatch)
    _screenshot_to(backend)
    assert desktop.calls
    assert sorted({repr(c) for c in desktop.calls if c.shared}) == []


def test_screenshot_failure_stays_a_code_and_a_short_message(monkeypatch):
    """A GDI failure answers OP_FAILED with the step's name; the reply shape is unchanged."""
    world = FakeWindows(0xFFFF_FFFF_8000_1000)
    world.install(monkeypatch)
    monkeypatch.setattr(world, "gdi32_BitBlt", lambda *a: 0)
    backend, written = _backend(monkeypatch)
    reply = _screenshot_to(backend)
    assert reply == {
        "ok": False, "id": 1, "error": {"code": "OP_FAILED", "message": "BitBlt failed"}
    }
    assert written == {}
    assert world.live() == []


def test_fake_gdiplus_refuses_a_bitmap_still_selected_into_a_dc():
    """#1433 (N1): GDI+ must not be handed a bitmap that is still selected into a DC, so the
    fake refuses one (InvalidParameter), and the screenshot path's "deselected before GDI+ reads
    it" is pinned: without the deselect, `test_screenshot_to_answers_ok_with_wide_handles`
    fails."""
    world = FakeWindows(0xFFFF_FFFF_8000_1000)
    screen = world.user32_GetDC(0)
    mem = world.gdi32_CreateCompatibleDC(screen)
    bitmap = world.gdi32_CreateCompatibleBitmap(screen, 64, 48)
    stock = world.gdi32_SelectObject(mem, bitmap)
    out = ctypes.c_void_p()
    assert world.gdiplus_GdipCreateBitmapFromHBITMAP(bitmap, 0, ctypes.byref(out)) == 2
    assert out.value is None
    world.gdi32_SelectObject(mem, stock)
    assert world.gdiplus_GdipCreateBitmapFromHBITMAP(bitmap, 0, ctypes.byref(out)) == 0
    assert world.kind(out.value) == "gp_bitmap"


def test_screenshot_hands_gdiplus_a_deselected_bitmap(monkeypatch):
    """The bitmap GDI+ reads is selected into no DC at that moment."""
    world = FakeWindows(0xFFFF_FFFF_8000_1000)
    world.install(monkeypatch)
    seen = []
    real = world.gdiplus_GdipCreateBitmapFromHBITMAP

    def create(hbmp, hpal, out_ref):
        key = hbmp & 0xFFFF_FFFF
        seen.append(any(v & 0xFFFF_FFFF == key for v in world.selected.values()))
        return real(hbmp, hpal, out_ref)

    monkeypatch.setattr(world, "gdiplus_GdipCreateBitmapFromHBITMAP", create)
    backend, written = _backend(monkeypatch)
    assert _screenshot_to(backend)["ok"] is True
    assert seen == [False]
    assert written == {SHOT: FAKE_PNG}


def test_fake_overflow_text_is_ctypes_own():
    """The fake's undeclared-int overflow is ctypes' own error, text and all: a real undeclared
    call (libc `labs`, where a C long is 64 bits) with an int too wide for it."""
    libc = ctypes.CDLL(None)
    with pytest.raises(ctypes.ArgumentError) as real:
        libc.labs(2**64 + 5)
    assert str(real.value) == str(undeclared_overflow(1))
    assert str(real.value) == "argument 1: OverflowError: int too long to convert"

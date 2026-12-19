"""#1433 (N4 of #1432's round-2 verifier): which HRESULTs count as success.

Only S_OK (0) succeeds; S_FALSE (1) fails, as does any negative HRESULT. That is main's rule.
Main called both functions through `ctypes.OleDLL` / `ctypes.oledll`, whose `HRESULT` restype
raises `OSError` for a negative value and otherwise answers the value itself (CPython's
`check_hresult`): S_FALSE came back as 1, and main's own `hr != 0` / `!= 0` check then failed
it ("AccessibleObjectFromWindow failed hr=1", "CreateStreamOnHGlobal failed"). Neither
`AccessibleObjectFromWindow` nor `CreateStreamOnHGlobal` documents S_FALSE, so there is no reason
to start accepting it. Since #1432 the HRESULT is answered (`win32.HRESULT`, a plain int32) and
checked by the same `!= 0`, so a negative HRESULT is now a coded `OP_FAILED` with `hr=` in its
message where main's was the raised `OSError` text; the codes are unchanged.
"""

import ctypes
import importlib
import json
import sys
import types

import pytest

from fake_win32 import FAKE_PNG, FakeWindows

S_OK = 0
S_FALSE = 1
E_FAIL = ctypes.c_int32(0x80004005).value
E_INVALIDARG = ctypes.c_int32(0x80070057).value

TOKEN = "t"
SHOT = "C:\\myco\\plan-shots\\run-1\\step-1-1.png"
HWND = 0xFFFF_FFFF_8001_0010


@pytest.fixture()
def wb():
    import myco_agent.windows_backend as module

    return importlib.reload(module)


def _backend(wb, monkeypatch):
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    written = {}

    def write_file(path, data_b64):
        import base64

        written[path] = base64.b64decode(data_b64)
        return {"bytes": len(written[path])}

    monkeypatch.setattr(backend, "write_file", write_file)
    return backend, written


# ---------------------------------------------------------------- CreateStreamOnHGlobal


def _screenshot_to(backend):
    from myco_agent.protocol import handle_request

    line = json.dumps({"id": 1, "token": TOKEN, "op": "screenshot", "params": {"save_to": SHOT}})
    return handle_request(line, backend, TOKEN)


def test_stream_s_ok_saves_the_shot(wb, monkeypatch):
    world = FakeWindows(0xFFFF_FFFF_8000_1000)
    world.install(monkeypatch)
    backend, written = _backend(wb, monkeypatch)
    assert _screenshot_to(backend) == {
        "ok": True, "id": 1, "result": {"path": SHOT, "bytes": len(FAKE_PNG)},
    }
    assert written == {SHOT: FAKE_PNG}


@pytest.mark.parametrize(
    "hr", [S_FALSE, E_FAIL, E_INVALIDARG], ids=["S_FALSE", "E_FAIL", "E_INVALIDARG"]
)
def test_stream_any_other_hresult_is_op_failed(wb, monkeypatch, hr):
    """S_FALSE fails like a negative HRESULT: a coded reply, nothing written, nothing leaked."""
    world = FakeWindows(0xFFFF_FFFF_8000_1000)
    world.install(monkeypatch)
    world.stream_hr = hr
    backend, written = _backend(wb, monkeypatch)
    assert _screenshot_to(backend) == {
        "ok": False,
        "id": 1,
        "error": {"code": "OP_FAILED", "message": "CreateStreamOnHGlobal failed"},
    }
    assert written == {}
    assert world.live() == []


# ------------------------------------------------------------ AccessibleObjectFromWindow


def _fake_msaa_modules(monkeypatch):
    """Just enough of comtypes.client / comtypes.gen.Accessibility for `_wake_msaa`."""
    import comtypes  # the fake's, installed by FakeWindows.install

    class IAccessible(ctypes.Structure):
        _fields_ = [("lpVtbl", ctypes.c_void_p)]
        _iid_ = (ctypes.c_ubyte * 16)()

    client = types.ModuleType("comtypes.client")
    client.GetModule = lambda name: None
    gen = types.ModuleType("comtypes.gen")
    accessibility = types.ModuleType("comtypes.gen.Accessibility")
    accessibility.IAccessible = IAccessible
    gen.Accessibility = accessibility
    monkeypatch.setattr(comtypes, "client", client, raising=False)
    monkeypatch.setattr(comtypes, "gen", gen, raising=False)
    monkeypatch.setitem(sys.modules, "comtypes.client", client)
    monkeypatch.setitem(sys.modules, "comtypes.gen", gen)
    monkeypatch.setitem(sys.modules, "comtypes.gen.Accessibility", accessibility)


def _wake(wb, monkeypatch, hr):
    world = FakeWindows(0x1000)
    world.install(monkeypatch)
    _fake_msaa_modules(monkeypatch)
    world.msaa_hr = hr
    backend, _ = _backend(wb, monkeypatch)
    return world, backend


def test_msaa_wake_s_ok_succeeds(wb, monkeypatch):
    world, backend = _wake(wb, monkeypatch, S_OK)
    assert backend._wake_msaa(HWND, timeout_s=5.0) is None
    assert world.msaa_calls == [(HWND, 0xFFFF_FFFC)]  # OBJID_CLIENT, the hwnd whole
    assert sorted({repr(c) for c in world.calls if not c.declared or c.shared}) == []


@pytest.mark.parametrize("hr", [S_FALSE, E_FAIL], ids=["S_FALSE", "E_FAIL"])
def test_msaa_wake_any_other_hresult_is_op_failed(wb, monkeypatch, hr):
    from myco_agent.protocol import OpError

    _world, backend = _wake(wb, monkeypatch, hr)
    with pytest.raises(OpError) as raised:
        backend._wake_msaa(HWND, timeout_s=5.0)
    assert raised.value.code == "OP_FAILED"
    assert raised.value.message == "AccessibleObjectFromWindow failed hr=%d" % hr

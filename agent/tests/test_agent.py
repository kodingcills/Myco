import base64
import json
import os
import socket

import pytest

from myco_agent.backend import OpsBackend, select_backend
from myco_agent.fake_backend import FakeBackend
from myco_agent.protocol import AUTH_FAILED, BAD_REQUEST, UNKNOWN_OP, handle_request
from myco_agent.server import AgentServer, read_token

TOKEN = "test-token-1234"
HOST = "127.0.0.1"


class Client:
    def __init__(self, port):
        self.sock = socket.create_connection((HOST, port), timeout=5)
        self.f = self.sock.makefile("rwb")

    def readline(self):
        return self.f.readline()

    def send_raw(self, data):
        self.f.write(data)
        self.f.flush()

    def request(self, payload):
        self.send_raw(json.dumps(payload).encode() + b"\n")
        return json.loads(self.f.readline())

    def close(self):
        self.f.close()
        self.sock.close()


@pytest.fixture()
def backend():
    return FakeBackend()


@pytest.fixture()
def server(backend, tmp_path):
    token_path = tmp_path / "agent.token"
    token_path.write_text(TOKEN + "\n")
    assert read_token(str(token_path)) == TOKEN
    srv = AgentServer(HOST, 0, TOKEN, backend)
    import threading

    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.shutdown()
    srv.server_close()


@pytest.fixture()
def port(server):
    return server.server_address[1]


@pytest.fixture()
def client(port):
    c = Client(port)
    yield c
    c.close()


def req(op, **params):
    return {"id": 1, "token": TOKEN, "op": op, "params": params}


def test_ping_round_trip(client):
    r = client.request(req("ping"))
    assert r["ok"] is True
    assert r["id"] == 1
    assert r["result"]["agent_version"]
    assert r["result"]["session_id"]
    assert r["result"]["backend"] == "fake"


def test_session_info_round_trip(client):
    r = client.request(req("session_info"))
    assert r["ok"] is True
    assert set(r["result"]) == {"session_id", "window_station", "desktop", "user"}


def test_auth_rejection_missing_and_wrong_token(port):
    for payload in (
        {"id": 1, "op": "ping", "params": {}},
        {"id": 2, "token": "wrong", "op": "ping", "params": {}},
    ):
        c = Client(port)
        r = c.request(payload)
        c.close()
        assert r["ok"] is False
        assert r["error"]["code"] == AUTH_FAILED


def test_malformed_ndjson(client):
    client.send_raw(b"this is not json\n")
    r = json.loads(client.readline())
    assert r["ok"] is False
    assert r["error"]["code"] == BAD_REQUEST
    client.send_raw(b"[1,2,3]\n")
    r = json.loads(client.readline())
    assert r["ok"] is False
    assert r["error"]["code"] == BAD_REQUEST
    r = client.request(req("nope"))
    assert r["ok"] is False
    assert r["error"]["code"] == UNKNOWN_OP


def test_missing_required_param(client):
    r = client.request({"id": 1, "token": TOKEN, "op": "read_file", "params": {}})
    assert r["ok"] is False
    assert r["error"]["code"] == BAD_REQUEST


def test_file_round_trip_base64(client, backend, tmp_path):
    payload = os.urandom(2048)
    w = client.request(req("write_file", path="artifacts/blob.bin", data_b64=base64.b64encode(payload).decode()))
    assert w["ok"] is True
    assert w["result"]["bytes"] == len(payload)
    r = client.request(req("read_file", path="artifacts/blob.bin"))
    assert r["ok"] is True
    assert base64.b64decode(r["result"]["data_b64"]) == payload
    assert open(backend.resolve("artifacts/blob.bin"), "rb").read() == payload


def test_read_missing_file(client):
    r = client.request(req("read_file", path="does/not/exist"))
    assert r["ok"] is False
    assert r["error"]["code"] == "OP_FAILED"


def test_launch_uia_tree_screenshot(client, backend):
    backend.add_window("soffice.bin", "Untitled 1 - LibreOffice Calc", [
        {"control_type": "Edit", "name": "A1"},
        {"control_type": "Button", "name": "Save"},
    ])
    l = client.request(req("launch", argv=["C:\\Program Files\\LibreOffice\\program\\soffice.bin", "--calc"]))
    assert l["ok"] is True
    pid = l["result"]["pid"]
    assert isinstance(pid, int)

    t = client.request(req("uia_tree", pid=pid, depth=8))
    assert t["ok"] is True
    windows = t["result"]["windows"]
    assert len(windows) == 1
    win = windows[0]
    assert win["title"] == "Untitled 1 - LibreOffice Calc"
    assert {c["name"] for c in win["children"]} == {"A1", "Save"}

    i = client.request(req("uia_invoke", runtime_id=win["children"][0]["runtime_id"], action="invoke"))
    assert i["ok"] is True
    assert i["result"]["delivered"] is True

    s = client.request(req("screenshot", pid=pid))
    assert s["ok"] is True
    png = base64.b64decode(s["result"]["png_b64"])
    assert png.startswith(b"\x89PNG\r\n\x1a\n")

    k = client.request(req("kill", pid=pid))
    assert k["ok"] is True
    t2 = client.request(req("uia_tree", pid=pid))
    assert t2["ok"] is True
    assert t2["result"]["windows"] == []
    s2 = client.request(req("screenshot", pid=pid))
    assert s2["ok"] is False


def test_uia_tree_depth_zero(client, backend):
    backend.add_window("calc.exe", "Main")
    l = client.request(req("launch", argv=["calc.exe"]))
    pid = l["result"]["pid"]
    t = client.request(req("uia_tree", pid=pid, depth=0))
    assert t["ok"] is True
    assert t["result"]["windows"][0]["children"] == []


def test_uno_eval_round_trip(client, backend):
    backend.set_cell_values({"B7": 42})
    r = client.request(req("uno_eval", call="get_value", cell="B7", socket="2002"))
    assert r["ok"] is True
    assert r["result"]["value"] == 42
    r = client.request(req("uno_eval", call="get_value", cell="B7"))
    assert r["ok"] is False
    assert r["error"]["code"] == "OP_FAILED"


def test_crash_on_command_returns_op_failed_not_dead(client, backend, port):
    backend.crash_on("uia_tree")
    r = client.request(req("uia_tree"))
    assert r["ok"] is False
    assert r["error"]["code"] == "OP_FAILED"
    c2 = Client(port)
    pong = c2.request(req("ping"))
    c2.close()
    assert pong["ok"] is True


def test_server_survives_client_disconnect_mid_request(server, backend):
    port = server.server_address[1]
    sock = socket.create_connection((HOST, port), timeout=5)
    sock.sendall(json.dumps(req("ping")).encode()[:20])
    sock.close()
    c = Client(port)
    pong = c.request(req("ping"))
    c.close()
    assert pong["ok"] is True


def test_multiple_requests_one_connection(client):
    for i in range(5):
        r = client.request({"id": i, "token": TOKEN, "op": "ping", "params": {}})
        assert r["id"] == i
        assert r["ok"] is True


def test_select_backend_fake_and_reject_unknown():
    assert isinstance(select_backend("fake"), FakeBackend)
    assert isinstance(FakeBackend(), OpsBackend)
    try:
        select_backend("bogus")
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError")


def test_windows_backend_import_fails_clean_off_windows():
    import sys

    from myco_agent import windows_backend

    if sys.platform == "win32":
        return
    import pytest

    with pytest.raises(RuntimeError):
        windows_backend.WindowsBackend()


# ----------------------------------------------------------------- foreground (#1350)

def test_foreground_raises_the_named_window_and_reports_the_holder(client, backend):
    backend.set_desktop({77: (4242, "SALFRAME"), 90: (5616, "ConsoleWindowClass")}, 90)
    r = client.request(req("foreground"))
    assert r["ok"] is True
    assert r["result"] == {"hwnd": 90, "pid": 5616, "class": "ConsoleWindowClass", "raised": None}
    r = client.request(req("foreground", hwnd=77, pid=4242))
    assert r["ok"] is True
    assert r["result"] == {"hwnd": 77, "pid": 4242, "class": "SALFRAME", "raised": True}


def test_foreground_raise_that_does_not_take_reports_the_holder(client, backend):
    backend.set_desktop({77: (4242, "SALFRAME"), 90: (5616, "ConsoleWindowClass")}, 90, False)
    r = client.request(req("foreground", hwnd=77, pid=4242))
    assert r["result"] == {"hwnd": 90, "pid": 5616, "class": "ConsoleWindowClass", "raised": False}


@pytest.mark.parametrize(
    "params",
    [{"hwnd": 77}, {"pid": 4242}, {"hwnd": 0, "pid": 4242}, {"hwnd": 77, "pid": -1},
     {"hwnd": True, "pid": 4242}, {"hwnd": "77", "pid": 4242}],
)
def test_foreground_bad_params_are_bad_request(client, backend, params):
    backend.set_desktop({77: (4242, "SALFRAME")}, 77)
    r = client.request(req("foreground", **params))
    assert r["ok"] is False
    assert r["error"]["code"] == BAD_REQUEST


def test_foreground_refuses_a_handle_that_is_not_a_window_of_the_pid(client, backend):
    backend.set_desktop({77: (4242, "SALFRAME"), 90: (5616, "ConsoleWindowClass")}, 90)
    r = client.request(req("foreground", hwnd=90, pid=4242))
    assert r["ok"] is False
    assert r["error"]["code"] == "OP_FAILED"
    r = client.request(req("foreground"))
    assert r["result"]["hwnd"] == 90  # nothing was raised


def test_foreground_not_supported_is_op_failed():
    class Bare(OpsBackend):
        ping = session_info = launch = uia_tree = uia_invoke = lambda *a, **k: None
        screenshot = read_file = write_file = kill = uno_eval = lambda *a, **k: None

    r = handle_request(json.dumps(req("foreground")), Bare(), TOKEN)
    assert r["ok"] is False
    assert r["error"]["code"] == "OP_FAILED"


# ------------------------------------------------------------------ key trace (#1359)

CTRL, S, ENTER = 0xA2, 0x53, 0x0D


def test_key_trace_records_a_chord_as_closed_codes(client, backend):
    # Ctrl+S as SendInput delivers it: Ctrl down, S down, S up, Ctrl up, every event injected.
    backend.set_key_events(
        [(CTRL, True, True), (S, True, True), (S, False, True), (CTRL, False, True)],
        mods_before=[], mods_after=[], caret=False,
    )
    r = client.request(req("key_trace", phase="start", vk=S))
    assert r["ok"] is True
    assert r["result"] == {"mods_down": [], "caret": False, "focus": None}
    r = client.request(req("key_trace", phase="stop"))
    assert r["ok"] is True
    assert r["result"] == {
        "events": [
            {"key": "ctrl", "down": True, "injected": True},
            {"key": "key", "down": True, "injected": True},
            {"key": "key", "down": False, "injected": True},
            {"key": "ctrl", "down": False, "injected": True},
        ],
        "overflow": 0,
        "mods_down": [],
        "caret": False,
        "focus": None,
    }


DATA_ITEM, EDIT = 50029, 50004


def test_key_trace_reports_the_focused_control_type_beside_the_hook(client, backend):
    # #1344 rule 3 (key probe 3): the hook saw nothing for keys that landed. A cell editor
    # opening moves the focus, which the trace reports as a closed UIA control type id.
    backend.set_key_events([], focus=(DATA_ITEM, EDIT))
    r = client.request(req("key_trace", phase="start", vk=S))
    assert r["result"]["focus"] == DATA_ITEM
    r = client.request(req("key_trace", phase="stop"))
    assert r["result"]["events"] == []
    assert r["result"]["focus"] == EDIT


@pytest.mark.parametrize("raw", [None, True, 49999, 50041, -1, "50004", 50004.0])
def test_focus_code_answers_only_a_uia_control_type_id(raw):
    from myco_agent import key_trace

    assert key_trace.focus_code(raw) is None


@pytest.mark.parametrize("raw", [50000, 50004, 50029, 50040])
def test_focus_code_keeps_a_uia_control_type_id(raw):
    from myco_agent import key_trace

    assert key_trace.focus_code(raw) == raw


def test_key_trace_a_dropped_modifier_shows_as_a_bare_key(client, backend):
    backend.set_key_events([(S, True, True), (S, False, True)])
    client.request(req("key_trace", phase="start", vk=S))
    r = client.request(req("key_trace", phase="stop"))
    assert [e["key"] for e in r["result"]["events"]] == ["key", "key"]


def test_key_trace_keeps_no_character_and_caps_the_events(client, backend):
    # Any key but the watched one and the modifiers is `other`; past the cap only counted.
    backend.set_key_events([(0x41 + i % 26, i % 2 == 0, False) for i in range(40)])
    client.request(req("key_trace", phase="start", vk=S))
    r = client.request(req("key_trace", phase="stop"))
    events = r["result"]["events"]
    assert len(events) == 32
    assert r["result"]["overflow"] == 8
    assert {e["key"] for e in events} <= {"key", "other"}
    assert all(set(e) == {"key", "down", "injected"} for e in events)


@pytest.mark.parametrize(
    "params",
    [{"phase": "start"}, {"phase": "start", "vk": 0}, {"phase": "start", "vk": 255},
     {"phase": "start", "vk": True}, {"phase": "start", "vk": "83"}, {"phase": "stop", "vk": S},
     {"phase": "pause"}, {}],
)
def test_key_trace_bad_params_are_bad_request(client, params):
    r = client.request(req("key_trace", **params))
    assert r["ok"] is False
    assert r["error"]["code"] == BAD_REQUEST


def test_key_trace_stop_without_start_fails(client):
    r = client.request(req("key_trace", phase="stop"))
    assert r["ok"] is False
    assert r["error"]["code"] == "OP_FAILED"


def test_key_trace_not_supported_is_op_failed():
    class Bare(OpsBackend):
        ping = session_info = launch = uia_tree = uia_invoke = lambda *a, **k: None
        screenshot = read_file = write_file = kill = uno_eval = lambda *a, **k: None

    for phase in ({"phase": "start", "vk": S}, {"phase": "stop"}):
        r = handle_request(json.dumps(req("key_trace", **phase)), Bare(), TOKEN)
        assert r["ok"] is False
        assert r["error"]["code"] == "OP_FAILED"


def test_uno_eval_active_cell_answers_kind_length_and_digest_only(client, backend):
    import hashlib

    backend.set_cell_values({"active": "4242"})
    r = client.request(req("uno_eval", call="active_cell", socket="2002"))
    assert r["ok"] is True
    assert r["result"] == {
        "call": "active_cell",
        "kind": "text",
        "length": 4,
        "digest": hashlib.sha256(b"4242").hexdigest(),
        "address": hashlib.sha256(b"0:0:0").hexdigest(),
    }
    assert "4242" not in json.dumps(r)


def test_uno_eval_active_cell_address_is_a_digest_that_moves_with_the_cursor(client, backend):
    # #1344 rule 3: Enter moves the active cell (key probe 3: E3 -> E4); the host sees the move
    # by the digest, and the address never leaves the guest.
    backend.set_cell_values({"active": "x", "active_address": "0:4:2"})
    e3 = client.request(req("uno_eval", call="active_cell", socket="2002"))["result"]
    backend.set_cell_values({"active": "x", "active_address": "0:4:3"})
    e4 = client.request(req("uno_eval", call="active_cell", socket="2002"))["result"]
    assert e3["address"] != e4["address"]
    assert e3["digest"] == e4["digest"]
    assert "0:4:" not in json.dumps([e3, e4])


def test_screenshot_saved_on_the_guest_answers_its_path_not_the_png(client, backend):
    path = "C:\\myco\\plan-shots\\run-1\\edit-qty-k1.png"
    r = client.request(req("screenshot", save_to=path))
    assert r["ok"] is True
    assert r["result"]["path"] == path
    assert r["result"]["bytes"] > 0
    assert "png_b64" not in r["result"]
    assert os.path.isfile(backend.resolve(path))


@pytest.mark.parametrize(
    "path",
    ["C:\\myco\\plan-runs\\run-1\\x.png", "C:\\myco\\plan-shots\\..\\x.png",
     "C:\\myco\\plan-shots\\run-1\\x.csv", "C:\\myco\\plan-shots\\run 1\\x.png",
     "D:\\myco\\plan-shots\\x.png",
     # #1361 round 1: an NTFS alternate data stream name after the root.
     "C:\\myco\\plan-shots\\run-1\\x.png:hidden.png", "C:\\myco\\plan-shots\\x:y.png"],
)
def test_screenshot_save_to_outside_the_shot_folder_is_bad_request(client, backend, path):
    shots = []
    take = backend.screenshot
    backend.screenshot = lambda *a: shots.append(a) or take(*a)
    r = client.request(req("screenshot", save_to=path))
    assert r["ok"] is False
    assert r["error"]["code"] == BAD_REQUEST
    assert not os.path.exists(backend.resolve(path))
    # #1361 round 1: the path is checked before any shot is taken.
    assert shots == []


def test_hook_step_records_the_event_and_always_passes_it_on():
    from myco_agent import key_trace

    rec = key_trace.KeyTraceRecorder(0x53)
    passed = object()
    # HC_ACTION: recorded (WM_KEYDOWN, injected), and passed on.
    assert key_trace.hook_step(rec, 0, 0x0100, lambda: (0x53, 0x10), lambda: passed) is passed
    # A code below 0: not recorded, still passed on.
    assert key_trace.hook_step(rec, -1, 0x0101, lambda: (0x11, 0), lambda: passed) is passed

    def broken():
        raise OSError("bad lparam")

    # A read that fails is swallowed, and the event still passes on.
    assert key_trace.hook_step(rec, 0, 0x0100, broken, lambda: passed) is passed
    assert rec.answer() == {
        "events": [{"key": "key", "down": True, "injected": True}],
        "overflow": 0,
    }


def test_cell_answer_maps_a_kind_off_the_list_to_none():
    from myco_agent import key_trace

    assert key_trace.cell_answer("Text 4242", "4242", "4242")["kind"] == "none"
    assert key_trace.cell_answer("formula", "", "=A1")["kind"] == "formula"


def test_reuse_address_is_off_on_windows_so_a_second_agent_cannot_share_the_port():
    # #1365 (C1 r11): two agents listened on 8765. On Windows SO_REUSEADDR lets a second
    # socket bind a port another already listens on, so the agent never sets it there.
    from myco_agent.server import reuse_address

    assert reuse_address("nt") is False
    assert reuse_address("posix") is True
    assert AgentServer.allow_reuse_address is reuse_address(os.name)


def test_a_second_agent_on_a_port_in_use_fails_to_bind(server):
    # The port the first agent holds cannot be taken by a second one. On POSIX this held before
    # #1365 too (SO_REUSEADDR never shares a listening port there); only the reuse_address("nt")
    # test above covers the Windows change, which this Linux run cannot exercise.
    with pytest.raises(OSError):
        AgentServer(HOST, server.server_address[1], TOKEN, FakeBackend())

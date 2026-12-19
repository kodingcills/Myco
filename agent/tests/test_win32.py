"""#1417: the Win32 declaration table (`myco_agent.win32`) and the agent's use of it.

`EXPECTED` is written from the Win32 headers, independently of the table: each function's
answer and arguments as H (a handle or another pointer-width integer), P (a pointer: buffer,
structure, out-parameter, COM pointer or callback), I (a 32-bit integer) or V (void). The table
must declare exactly these functions, and every handle pointer-width, so no handle can overflow
a C long or be truncated to a C int.
"""

import ast
import ctypes
import ctypes.wintypes as w
import importlib
import pathlib

import pytest

from fake_win32 import FakeWindows

PACKAGE = pathlib.Path(__file__).resolve().parent.parent / "myco_agent"

EXPECTED = {
    # user32: windows
    ("user32", "EnumWindows"): ("I", "PH"),
    ("user32", "IsWindowVisible"): ("I", "H"),
    ("user32", "IsWindow"): ("I", "H"),
    ("user32", "IsIconic"): ("I", "H"),
    ("user32", "GetWindowTextW"): ("I", "HPI"),
    ("user32", "GetClassNameW"): ("I", "HPI"),
    ("user32", "GetWindowThreadProcessId"): ("I", "HP"),
    ("user32", "GetWindowRect"): ("I", "HP"),
    # user32: foreground
    ("user32", "GetForegroundWindow"): ("H", ""),
    ("user32", "AttachThreadInput"): ("I", "III"),
    ("user32", "ShowWindow"): ("I", "HI"),
    ("user32", "BringWindowToTop"): ("I", "H"),
    ("user32", "SetForegroundWindow"): ("I", "H"),
    ("user32", "SetFocus"): ("H", "H"),
    ("user32", "keybd_event"): ("V", "IIIH"),
    ("user32", "GetGUIThreadInfo"): ("I", "IP"),
    ("user32", "GetAsyncKeyState"): ("I", "I"),
    # user32: screenshot
    ("user32", "GetSystemMetrics"): ("I", "I"),
    ("user32", "GetDC"): ("H", "H"),
    ("user32", "ReleaseDC"): ("I", "HH"),
    # user32: session
    ("user32", "GetProcessWindowStation"): ("H", ""),
    ("user32", "GetThreadDesktop"): ("H", "I"),
    ("user32", "GetUserObjectInformationW"): ("I", "HIPIP"),
    # user32: key trace hook
    ("user32", "SetWindowsHookExW"): ("H", "IPHI"),
    ("user32", "CallNextHookEx"): ("H", "HIHH"),
    ("user32", "UnhookWindowsHookEx"): ("I", "H"),
    ("user32", "GetMessageW"): ("I", "PHII"),
    ("user32", "PeekMessageW"): ("I", "PHIII"),
    ("user32", "PostThreadMessageW"): ("I", "IIHH"),
    # kernel32
    ("kernel32", "GetCurrentThreadId"): ("I", ""),
    ("kernel32", "GetModuleHandleW"): ("H", "P"),
    ("kernel32", "ProcessIdToSessionId"): ("I", "IP"),
    # gdi32
    ("gdi32", "CreateCompatibleDC"): ("H", "H"),
    ("gdi32", "CreateCompatibleBitmap"): ("H", "HII"),
    ("gdi32", "SelectObject"): ("H", "HH"),
    ("gdi32", "BitBlt"): ("I", "HIIIIHIII"),
    ("gdi32", "DeleteObject"): ("I", "H"),
    ("gdi32", "DeleteDC"): ("I", "H"),
    # gdiplus
    ("gdiplus", "GdiplusStartup"): ("I", "PPP"),
    ("gdiplus", "GdiplusShutdown"): ("V", "H"),
    ("gdiplus", "GdipCreateBitmapFromHBITMAP"): ("I", "HHP"),
    ("gdiplus", "GdipSaveImageToStream"): ("I", "PPPP"),
    ("gdiplus", "GdipDisposeImage"): ("I", "P"),
    # ole32 / oleacc
    ("ole32", "CreateStreamOnHGlobal"): ("I", "HIP"),
    ("oleacc", "AccessibleObjectFromWindow"): ("I", "HIPP"),
}

#: Pointer-width integers, by identity. On Linux and macOS these are the very `c_long` /
#: `c_ulong` objects (ctypes aliases them), so this runtime check cannot tell a C `long` from
#: them there; `test_table_spells_every_width_independently_of_the_host` reads the table as
#: written and can.
_POINTER_WIDTH = (ctypes.c_size_t, ctypes.c_ssize_t, w.WPARAM, w.LPARAM)
#: 32-bit integers, only when spelled explicitly (and the narrower BYTE / SHORT).
_THIRTY_TWO = (ctypes.c_int32, ctypes.c_uint32, ctypes.c_int, w.BYTE, w.SHORT)


def _kind(argtype):
    """By declared type, never by `sizeof` on the test host: a C `long` is 32 bits on Windows
    and 64 on Linux and macOS, so `c_long` / `c_ulong` (and `wintypes.DWORD` / `LONG` / `BOOL`
    built on them) answer "?" unless they are one of the named types above."""
    if argtype is None:
        return "V"
    if argtype is ctypes.c_void_p:
        # HANDLE, HWND, HDC, ... and LPVOID: H and P both accept it below.
        return "H"
    if argtype is ctypes.c_wchar_p or issubclass(argtype, ctypes._Pointer):
        return "P"
    if any(argtype is t for t in _POINTER_WIDTH):
        return "H"
    if any(argtype is t for t in _THIRTY_TWO):
        return "I"
    # Any other integer, `_type_` "l" / "L" (a C long) among them.
    return "?"


def _matches(expected, argtype):
    kind = _kind(argtype)
    if expected == "P":
        return kind == "P" or argtype is ctypes.c_void_p
    return kind == expected


@pytest.fixture()
def win32():
    import myco_agent.win32 as module

    return importlib.reload(module)


def test_table_declares_exactly_the_expected_functions(win32):
    declared = {(dll, fn) for dll, fns in win32.DECLARATIONS.items() for fn in fns}
    assert sorted(declared - set(EXPECTED)) == []
    assert sorted(set(EXPECTED) - declared) == []


@pytest.mark.parametrize("dll,function", sorted(EXPECTED))
def test_every_handle_is_pointer_width(win32, dll, function):
    restype, argtypes = win32.DECLARATIONS[dll][function]
    expected_ret, expected_args = EXPECTED[(dll, function)]
    assert _matches(expected_ret, restype), (dll, function, "restype", restype)
    assert len(argtypes) == len(expected_args), (dll, function, argtypes)
    for position, (want, argtype) in enumerate(zip(expected_args, argtypes), 1):
        assert _matches(want, argtype), (dll, function, position, argtype)


def test_handles_take_every_64_bit_value(win32):
    """A handle argument accepts above 2**31, above 2**32 and sign-extended values."""
    for value in (0x8000_1000, 0x1_0000_1000, 0xFFFF_FFFF_8000_1000, -2147479552):
        for dll, function in (("gdi32", "CreateCompatibleDC"), ("user32", "ReleaseDC")):
            argtype = win32.DECLARATIONS[dll][function][1][-1]
            argtype.from_param(value)  # raises if the declared type cannot carry it


def test_gdiplus_token_is_a_ulong_ptr(win32):
    """GdiplusStartup writes a ULONG_PTR: a 32-bit c_ulong out-parameter was overrun."""
    out = win32.DECLARATIONS["gdiplus"]["GdiplusStartup"][1][0]
    assert out._type_ is ctypes.c_size_t
    assert win32.DECLARATIONS["gdiplus"]["GdiplusShutdown"][1] == (ctypes.c_size_t,)


def test_dll_declares_each_function_and_refuses_the_rest(win32, monkeypatch):
    world = FakeWindows(0xFFFF_FFFF_8000_1000)
    world.install(monkeypatch)
    loaded = []
    real_load = win32._load_library
    monkeypatch.setattr(win32, "_load_library", lambda name: loaded.append(name) or real_load(name))
    gdi = win32.dll("gdi32")
    assert win32.dll("gdi32") is gdi and loaded == ["gdi32"]  # loaded once
    fn = gdi.CreateCompatibleDC
    assert fn.argtypes == [w.HDC] and fn.restype is w.HDC
    with pytest.raises(AttributeError, match="not declared"):
        gdi.GetPixel
    with pytest.raises(KeyError):
        win32.dll("shell32")


def test_dll_never_hands_out_the_shared_windll(win32, monkeypatch):
    world = FakeWindows(0x1000)
    world.install(monkeypatch)
    ctypes.windll.user32.GetDC.restype = ctypes.c_void_p  # as uiautomation does
    mine = win32.dll("user32").GetDC
    assert mine is not ctypes.windll.user32.GetDC
    assert not mine.shared


@pytest.mark.parametrize(
    "handle,canonical",
    [
        (None, 0),
        (0, 0),
        (0x1234, 0x1234),
        (0xFFFF_FFFF_8000_1000, -2147479552),
        (-2147479552, -2147479552),
        # Above 2**32: only the low 32 bits are significant, as main's `c_int` answer gave.
        (0x1_0000_1000, 0x1000),
        # Bit 31 set, zero-extended: main's `c_int` answer was negative.
        (0x8000_1000, -2147479552),
        (0xFFFF_FFFF, -1),
        (0x7FFF_FFFF, 0x7FFF_FFFF),
    ],
)
def test_handle_value_is_one_canonical_int(win32, handle, canonical):
    assert win32.handle_value(handle) == canonical


# B1 (#1432 round 1): main's `foreground` answered the undeclared `c_int` value of
# `GetForegroundWindow`, i.e. the low 32 bits sign-extended. These are main's values, measured by
# running main's `windows_backend.foreground()` against this fake.
MAIN_FOREGROUND_HWND = [
    (0x2_0040, 131136),
    (0xFFFF_FFFF_8001_0010, -2147418096),  # sign-extended
    (0x8001_0010, -2147418096),  # bit 31, zero-extended
    (0x1_0001_0010, 65552),  # above 2**32
]


@pytest.mark.parametrize(
    "raw,main_value",
    MAIN_FOREGROUND_HWND,
    ids=["small", "sign-extended", "bit31-zero-extended", "above-2^32"],
)
def test_handle_value_is_mains_c_int_value(win32, raw, main_value):
    assert win32.handle_value(raw) == main_value
    assert win32.handle_value(raw) == ctypes.c_int(raw & 0xFFFF_FFFF).value


@pytest.mark.parametrize(
    "raw,main_value",
    MAIN_FOREGROUND_HWND,
    ids=["small", "sign-extended", "bit31-zero-extended", "above-2^32"],
)
def test_foreground_answers_mains_hwnd_for_every_shape(wb, monkeypatch, raw, main_value):
    """The agent-facing `foreground` reply is unchanged from main for every handle shape."""
    world = FakeWindows(0x1000, windows={raw: (CALC_PID, "Calc", "SALFRAME")}, foreground=raw)
    world.install(monkeypatch)
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    assert backend.foreground() == {
        "hwnd": main_value, "pid": CALC_PID, "class": "SALFRAME", "raised": None,
    }


@pytest.mark.parametrize(
    "raw,main_value",
    MAIN_FOREGROUND_HWND,
    ids=["small", "sign-extended", "bit31-zero-extended", "above-2^32"],
)
def test_raise_matches_every_shape_by_its_canonical_value(wb, monkeypatch, raw, main_value):
    """The host sends back the `hwnd` it was answered; raising by it finds the same window, and
    `_raise_window` / `_bring_to_front` see it as already in front."""
    world = FakeWindows(
        0x1000,
        windows={raw: (CALC_PID, "Calc", "SALFRAME"), 0x2_0050: (5616, "con", "Console")},
        foreground=0x2_0050,
    )
    world.install(monkeypatch)
    monkeypatch.setattr("time.sleep", lambda s: None)
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    answer = backend.foreground(hwnd=main_value, pid=CALC_PID, timeout_s=1.0)
    assert answer == {"hwnd": main_value, "pid": CALC_PID, "class": "SALFRAME", "raised": True}
    assert world.foreground == raw
    assert backend._raise_window(wb._u32(), main_value, 0.0) is True
    assert backend._bring_to_front(main_value, 0.0) == {"ok": True}
    [(top_hwnd, _pid, _title, _cls)] = [t for t in wb._top_windows() if t[1] == CALC_PID]
    assert top_hwnd == main_value


# ------------------------------------------------------------- static: the agent's own calls

_DLL_VARS = {"u32": "user32", "g32": "gdi32", "k32": "kernel32", "gdiplus": "gdiplus",
             "ole32": "ole32"}


def _sources():
    return sorted(p for p in PACKAGE.glob("*.py"))


_LOADERS = {"windll", "oledll", "cdll", "WinDLL", "OleDLL", "CDLL", "PyDLL", "LibraryLoader"}


def test_no_module_loads_a_dll_but_win32():
    """Only `win32._load_library` loads a DLL; nothing uses the shared ctypes.windll/oledll."""
    found = {}
    for path in _sources():
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if (
                isinstance(node, ast.Attribute)
                and node.attr in _LOADERS
                and isinstance(node.value, ast.Name)
                and node.value.id == "ctypes"
            ):
                found.setdefault(path.name, []).append(node.attr)
    assert found == {"win32.py": ["WinDLL"]}


def test_every_win32_call_in_the_agent_is_in_the_table():
    """Every `<dll var>.<Function>` and `win32.dll("<dll>").<Function>` the agent names."""
    import myco_agent.win32 as win32

    named = set()
    for path in _sources():
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(node, ast.Attribute):
                continue
            value = node.value
            if isinstance(value, ast.Name) and value.id in _DLL_VARS:
                named.add((_DLL_VARS[value.id], node.attr))
            elif (
                isinstance(value, ast.Call)
                and isinstance(value.func, ast.Attribute)
                and value.func.attr == "dll"
                and value.args
                and isinstance(value.args[0], ast.Constant)
            ):
                named.add((value.args[0].value, node.attr))
    assert len(named) >= 30
    missing = sorted(
        "%s.%s" % pair for pair in named if pair[1] not in win32.DECLARATIONS.get(pair[0], {})
    )
    assert missing == []


# --------------------------------------------------- the other handle users, with wide handles

WIDE_HWND = 0xFFFF_FFFF_8001_0010  # bit 31 set: sign-extended on 64-bit Windows
SIGNED_HWND = WIDE_HWND - 2**64  # -2147418096: what a c_int answer always gave
CALC_PID = 4242


@pytest.fixture()
def wb(monkeypatch):
    import myco_agent.windows_backend as module

    return importlib.reload(module)


def _desktop(monkeypatch, foreground):
    world = FakeWindows(
        0xFFFF_FFFF_8000_1000,
        windows={WIDE_HWND: (CALC_PID, "Untitled 1 - LibreOffice Calc", "SALFRAME"),
                 0x2_0040: (5616, "myco-agent", "ConsoleWindowClass")},
        foreground=foreground,
    )
    world.install(monkeypatch)
    monkeypatch.setattr("time.sleep", lambda s: None)
    return world


def test_top_windows_answer_canonical_handles(wb, monkeypatch):
    world = _desktop(monkeypatch, 0x2_0040)
    found = wb._top_windows()
    assert found == [
        (SIGNED_HWND, CALC_PID, "Untitled 1 - LibreOffice Calc", "SALFRAME"),
        (0x2_0040, 5616, "myco-agent", "ConsoleWindowClass"),
    ]
    assert sorted({repr(c) for c in world.calls if not c.declared or c.shared}) == []


@pytest.mark.parametrize("asked", [WIDE_HWND, SIGNED_HWND], ids=["unsigned", "signed"])
def test_foreground_raises_a_sign_extended_window(wb, monkeypatch, asked):
    """The host may send the handle either way; the answer is the canonical (signed) int it
    always was (a c_int answer, sign-extended)."""
    world = _desktop(monkeypatch, 0x2_0040)
    backend = wb.WindowsBackend.__new__(wb.WindowsBackend)
    answer = backend.foreground(hwnd=asked, pid=CALC_PID, timeout_s=1.0)
    assert answer == {"hwnd": SIGNED_HWND, "pid": CALC_PID, "class": "SALFRAME", "raised": True}
    assert sorted({repr(c) for c in world.calls if not c.declared or c.shared}) == []


# ------------------------------------------------- B2: the callback types the backend builds

#: LowLevelKeyboardProc: `LRESULT CALLBACK(int nCode, WPARAM wParam, LPARAM lParam)`.
HOOKPROC = ((w.LPARAM,), (ctypes.c_int, w.WPARAM, w.LPARAM))
#: WNDENUMPROC: `BOOL CALLBACK(HWND hwnd, LPARAM lParam)`. BOOL is a 32-bit int.
WNDENUMPROC = ((w.BOOL, ctypes.c_int32), (w.HWND, w.LPARAM))


class _Stop(Exception):
    pass


def _record_winfunctype(monkeypatch):
    """Replace `ctypes.WINFUNCTYPE` with a recorder of each (restype, argtypes) it is given."""
    built = []
    make = ctypes.WINFUNCTYPE  # the fake's stand-in off Windows

    def recorder(restype, *argtypes, **kwargs):
        built.append((restype, argtypes))
        return make(restype, *argtypes, **kwargs)

    monkeypatch.setattr(ctypes, "WINFUNCTYPE", recorder, raising=False)
    return built


def _matches_signature(signature, expected):
    (restypes, argtypes) = expected
    restype, args = signature
    return any(restype is r for r in restypes) and len(args) == len(argtypes) and all(
        a is b for a, b in zip(args, argtypes)
    )


def test_key_trace_hook_proc_is_a_low_level_keyboard_proc(wb, monkeypatch):
    world = FakeWindows(0x1000)
    world.install(monkeypatch)
    built = _record_winfunctype(monkeypatch)

    def stop():
        raise _Stop()

    # Stop `_run` right after it built the proc, before it touches the message queue.
    monkeypatch.setattr(wb, "_current_thread_id", stop)
    hook = wb._KeyTraceHook(0x7E)
    with pytest.raises(_Stop):
        hook._run()
    assert len(built) == 1, built
    assert _matches_signature(built[0], HOOKPROC), built[0]
    # The proc the hook keeps alive is of that type.
    assert type(hook._proc)._restype_ is built[0][0]
    assert type(hook._proc)._argtypes_ == built[0][1]
    # lParam carries a whole pointer (a KBDLLHOOKSTRUCT*): pointer-width on every host.
    assert ctypes.sizeof(built[0][1][2]) == ctypes.sizeof(ctypes.c_void_p)
    assert ctypes.sizeof(built[0][0]) == ctypes.sizeof(ctypes.c_void_p)


def test_enum_windows_callback_is_a_wndenumproc(wb, monkeypatch):
    world = _desktop(monkeypatch, 0x2_0040)
    built = _record_winfunctype(monkeypatch)
    found = wb._top_windows()
    assert len(found) == 2
    assert len(built) == 1, built
    assert _matches_signature(built[0], WNDENUMPROC), built[0]
    # The hwnd reaches the callback whole: a sign-extended handle is not truncated.
    assert found[0][0] == SIGNED_HWND
    assert sorted({repr(c) for c in world.calls if not c.declared or c.shared}) == []


def test_callback_signature_check_rejects_narrow_types():
    """The check itself: a 32-bit return, lParam or hwnd is refused."""
    assert not _matches_signature((ctypes.c_int, HOOKPROC[1]), HOOKPROC)
    assert not _matches_signature((w.LPARAM, (ctypes.c_int, w.WPARAM, ctypes.c_int)), HOOKPROC)
    assert not _matches_signature((w.BOOL, (ctypes.c_int, w.LPARAM)), WNDENUMPROC)
    assert not _matches_signature((w.BOOL, (w.HWND,)), WNDENUMPROC)
    assert _matches_signature((ctypes.c_int32, (w.HWND, w.LPARAM)), WNDENUMPROC)


# ------------------------------------------- B3: the table as spelled, independent of the host

_WIN32_SOURCE = PACKAGE / "win32.py"

#: The Windows width of each type the table may name. A C `long` is 32 bits on Windows and 64 on
#: Linux and macOS, so `ctypes.c_long` / `c_ulong` and the `wintypes` names built on them (DWORD,
#: BOOL, UINT, LONG, ULONG, ...) are "?": a pointer-width type and a 32-bit one look alike by
#: `sizeof` on the test host. X is `c_void_p`, which H and P both accept.
_SPELLED = {
    "ctypes.c_void_p": "X",
    "ctypes.c_size_t": "H",
    "ctypes.c_ssize_t": "H",
    "ctypes.c_int": "I",
    "ctypes.c_int32": "I",
    "ctypes.c_uint32": "I",
    "ctypes.c_wchar_p": "P",
    "w.HWND": "H",
    "w.HDC": "H",
    "w.HBITMAP": "H",
    "w.HGDIOBJ": "H",
    "w.HANDLE": "H",
    "w.HINSTANCE": "H",
    "w.HMODULE": "H",
    "w.WPARAM": "H",
    "w.LPARAM": "H",
    "w.BYTE": "I",
    "w.SHORT": "I",
    "w.LPWSTR": "P",
    "w.LPCWSTR": "P",
}


def _spelled_kind(node, aliases, seen=()):
    if isinstance(node, ast.Constant) and node.value is None:
        return "V"
    if isinstance(node, ast.Name):
        if node.id in aliases and node.id not in seen:
            return _spelled_kind(aliases[node.id], aliases, seen + (node.id,))
        return "?"
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and ast.unparse(node.func) == "ctypes.POINTER"
    ):
        return "P"
    if isinstance(node, ast.Attribute):
        return _SPELLED.get(ast.unparse(node), "?")
    return "?"


def _spelled_matches(expected, kind):
    if kind == "X":
        return expected in "HP"
    return kind == expected


def _table_literal(value):
    """The dict literal in `DECLARATIONS = _frozen({...})`: exactly one positional argument to a
    bare `_frozen` call, and that argument a dict literal. Any other shape (a plain dict, another
    call, extra arguments, a keyword, a name) answers None, so the checks below refuse it."""
    if (
        isinstance(value, ast.Call)
        and isinstance(value.func, ast.Name)
        and value.func.id == "_frozen"
        and len(value.args) == 1
        and not value.keywords
        and isinstance(value.args[0], ast.Dict)
    ):
        return value.args[0]
    return None


def _spelled_table(source):
    tree = ast.parse(source)
    aliases = {}
    table = None
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target = node.targets[0]
            if isinstance(target, ast.Name):
                if target.id == "DECLARATIONS":
                    table = _table_literal(node.value)
                    assert table is not None, "DECLARATIONS must be _frozen({...})"
                else:
                    aliases[target.id] = node.value
    spelled = {}
    for dll_key, functions in zip(table.keys, table.values):
        for fn_key, entry in zip(functions.keys, functions.values):
            restype, argtypes = entry.elts
            spelled[(dll_key.value, fn_key.value)] = (
                _spelled_kind(restype, aliases),
                [_spelled_kind(a, aliases) for a in argtypes.elts],
            )
    return spelled


def test_table_spells_every_width_independently_of_the_host():
    """Every declared type, read as written in `win32.py` (module aliases resolved), has the
    Windows width `EXPECTED` gives it. A C `long` anywhere is refused, on any test host."""
    spelled = _spelled_table(_WIN32_SOURCE.read_text(encoding="utf-8"))
    assert sorted(spelled) == sorted(EXPECTED)
    wrong = []
    for key, (ret, args) in sorted(spelled.items()):
        want_ret, want_args = EXPECTED[key]
        if not _spelled_matches(want_ret, ret):
            wrong.append((key, "restype", ret))
        if len(args) != len(want_args):
            wrong.append((key, "arity", len(args)))
            continue
        for position, (want, kind) in enumerate(zip(want_args, args), 1):
            if not _spelled_matches(want, kind):
                wrong.append((key, position, kind))
    assert wrong == []


#: Each `ctypes.WINFUNCTYPE(...)` the backend builds, by its Windows widths (restype first).
CALLBACK_KINDS = sorted(["HIHH", "IHH"])  # LowLevelKeyboardProc, WNDENUMPROC


def _callback_kinds(source, win32_source):
    """The Windows widths of every `ctypes.WINFUNCTYPE(...)` call's types, as written:
    `wintypes.X` read as `w.X`, `win32.X` resolved through `win32.py`'s aliases."""
    aliases = {}
    for node in ast.parse(win32_source).body:
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
            aliases[node.targets[0].id] = node.value
    found = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Call) and ast.unparse(node.func) == "ctypes.WINFUNCTYPE":
            kinds = ""
            for arg in node.args:
                text = ast.unparse(arg)
                if text.startswith("win32."):
                    kind = _spelled_kind(ast.Name(id=text[len("win32."):]), aliases)
                else:
                    kind = _spelled_kind(ast.parse(text.replace("wintypes.", "w.", 1)).body[0]
                                         .value, aliases)
                kinds += "H" if kind == "X" else kind
            found.append(kinds)
    return sorted(found)


def test_callbacks_spell_every_width_independently_of_the_host():
    """B2 on any host: a C `long` (`ctypes.c_long`, `wintypes.BOOL`, ...) in a callback type is
    refused, though on Linux it is the same object as `LPARAM`."""
    source = (PACKAGE / "windows_backend.py").read_text(encoding="utf-8")
    assert _callback_kinds(source, _WIN32_SOURCE.read_text(encoding="utf-8")) == CALLBACK_KINDS


@pytest.mark.parametrize(
    "old,new",
    [
        ("WINFUNCTYPE(win32.LRESULT,", "WINFUNCTYPE(ctypes.c_long,"),
        ("WINFUNCTYPE(win32.BOOL,", "WINFUNCTYPE(wintypes.BOOL,"),
        ("wintypes.WPARAM, wintypes.LPARAM)", "wintypes.WPARAM, ctypes.c_int)"),
    ],
    ids=["hook-c_long", "enum-wintypes-BOOL", "hook-lparam-c_int"],
)
def test_callback_spelling_check_refuses_narrow_or_host_types(old, new):
    source = (PACKAGE / "windows_backend.py").read_text(encoding="utf-8")
    assert source.count(old) == 1
    mutated = _callback_kinds(source.replace(old, new), _WIN32_SOURCE.read_text(encoding="utf-8"))
    assert mutated != CALLBACK_KINDS


@pytest.mark.parametrize(
    "old,new",
    [
        ('"SelectObject": (w.HGDIOBJ, (w.HDC, w.HGDIOBJ))',
         '"SelectObject": (w.HGDIOBJ, (w.HDC, ctypes.c_long))'),
        ('"GetDC": (w.HDC, (w.HWND,))', '"GetDC": (ctypes.c_ulong, (w.HWND,))'),
        ('"IsWindow": (BOOL, (w.HWND,))', '"IsWindow": (w.BOOL, (w.HWND,))'),
        ("ULONG_PTR = ctypes.c_size_t", "ULONG_PTR = ctypes.c_ulong"),
        ("DWORD = ctypes.c_uint32", "DWORD = w.DWORD"),
    ],
    ids=["c_long-arg", "c_ulong-restype", "wintypes-BOOL", "alias-c_ulong", "alias-wintypes"],
)
def test_spelled_check_refuses_a_c_long(old, new):
    """The check itself: each of these is a C long somewhere in the table, and is refused."""
    source = _WIN32_SOURCE.read_text(encoding="utf-8")
    assert source.count(old) == 1
    spelled = _spelled_table(source.replace(old, new))
    assert any("?" in (ret, *args) for ret, args in spelled.values())


# ------------------------- #1433 (N3): the table is written once, and the loader declares it


#: Calls that change a dict (or a dict inside it) in place.
_MUTATORS = {
    "update", "setdefault", "pop", "popitem", "clear",
    "__setitem__", "__delitem__", "__ior__", "__init__",
}


def _names_declarations(node):
    """Whether `node` mentions DECLARATIONS: the name, an attribute, or the string."""
    for n in ast.walk(node):
        if isinstance(n, ast.Name) and n.id == "DECLARATIONS":
            return True
        if isinstance(n, ast.Attribute) and n.attr == "DECLARATIONS":
            return True
        if isinstance(n, ast.Constant) and n.value == "DECLARATIONS":
            return True
    return False


def _declarations_writes(sources):
    """Every statement in `sources` ({file name: source}) that binds, rebinds or mutates
    DECLARATIONS or anything reached through it: [(file, line, what)]."""
    writes = []
    for name, source in sorted(sources.items()):
        for node in ast.walk(ast.parse(source)):
            targets = []
            if isinstance(node, ast.Assign):
                targets = node.targets
            elif isinstance(node, (ast.AugAssign, ast.AnnAssign, ast.NamedExpr)):
                targets = [node.target]
            elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
                targets = [node.target]
            elif isinstance(node, ast.withitem) and node.optional_vars is not None:
                targets = [node.optional_vars]
            elif isinstance(node, ast.Delete):
                writes += [
                    (name, node.lineno, "del") for t in node.targets if _names_declarations(t)
                ]
            elif isinstance(node, (ast.Global, ast.Nonlocal)) and "DECLARATIONS" in node.names:
                writes.append((name, node.lineno, "global"))
            elif isinstance(node, ast.alias) and "DECLARATIONS" in (node.name, node.asname):
                if node.asname not in (None, "DECLARATIONS") or node.name != "DECLARATIONS":
                    writes.append((name, node.lineno, "import as"))
            elif isinstance(node, ast.Call):
                func = node.func
                if (
                    isinstance(func, ast.Attribute)
                    and func.attr in _MUTATORS
                    and _names_declarations(func.value)
                ):
                    writes.append((name, node.lineno, func.attr))
                elif (
                    isinstance(func, ast.Name)
                    and func.id in ("setattr", "delattr")
                    and any(_names_declarations(a) for a in node.args)
                ):
                    writes.append((name, node.lineno, func.id))
            for target in targets:
                if isinstance(target, ast.Name) and target.id == "DECLARATIONS":
                    kind = "assign" if isinstance(node, ast.Assign) else type(node).__name__
                    writes.append((name, node.lineno, kind))
                elif _names_declarations(target):
                    writes.append((name, node.lineno, "store into"))
    return writes


def _agent_sources():
    return {p.name: p.read_text(encoding="utf-8") for p in _sources()}


def _table_line():
    tree = ast.parse(_WIN32_SOURCE.read_text(encoding="utf-8"))
    [line] = [
        node.lineno
        for node in tree.body
        if isinstance(node, ast.Assign)
        and [ast.unparse(t) for t in node.targets] == ["DECLARATIONS"]
        and _table_literal(node.value) is not None
    ]
    return line


def test_declarations_are_assigned_once_and_never_changed():
    """The only write anywhere in the agent is `win32.py`'s module-level
    `DECLARATIONS = _frozen({...})`:
    no second assignment, no subscript assignment, no in-place change. So the table the
    spelled-width check reads is the table the agent loads."""
    assert _declarations_writes(_agent_sources()) == [("win32.py", _table_line(), "assign")]


_WRITES = [
    ('DECLARATIONS["gdi32"]["SelectObject"] = (w.HGDIOBJ, (w.HDC, ctypes.c_long))', "win32.py"),
    ('DECLARATIONS["gdi32"].update(DeleteDC=(BOOL, (ctypes.c_long,)))', "win32.py"),
    ("DECLARATIONS = dict(DECLARATIONS)", "win32.py"),
    ("DECLARATIONS: dict = dict(DECLARATIONS)", "win32.py"),
    ("DECLARATIONS |= {}", "win32.py"),
    ('del DECLARATIONS["oleacc"]', "win32.py"),
    ('globals()["DECLARATIONS"] = {}', "win32.py"),
    ('setattr(threading, "x", DECLARATIONS.setdefault("shell32", {}))', "win32.py"),
    ('for DECLARATIONS["user32"]["GetDC"] in [None]:\n    pass', "win32.py"),
    ('win32.DECLARATIONS["user32"]["GetDC"] = (ctypes.c_long, ())', "windows_backend.py"),
    ('setattr(win32, "DECLARATIONS", {})', "windows_backend.py"),
    ("from .win32 import DECLARATIONS as _table", "ops.py"),
]


@pytest.mark.parametrize("line,file", _WRITES, ids=[str(i) for i in range(len(_WRITES))])
def test_declarations_write_check_refuses_every_other_write(line, file):
    """The check itself: each line, appended to the file, is a second write and is refused."""
    sources = _agent_sources()
    sources[file] = sources[file] + "\n" + line + "\n"
    writes = _declarations_writes(sources)
    assert ("win32.py", _table_line(), "assign") in writes
    assert len(writes) >= 2


def _table_as_written(win32):
    """`DECLARATIONS` as `win32.py` spells it (the literal inside `_frozen(...)`, not what
    `_frozen` answers), evaluated in the module's own namespace."""
    tree = ast.parse(_WIN32_SOURCE.read_text(encoding="utf-8"))
    [node] = [
        n for n in tree.body
        if isinstance(n, ast.Assign) and [ast.unparse(t) for t in n.targets] == ["DECLARATIONS"]
    ]
    literal = _table_literal(node.value)
    assert literal is not None
    code = compile(ast.Expression(literal), str(_WIN32_SOURCE), "eval")
    return eval(code, dict(vars(win32)))  # noqa: S307 - the module's own literal


def _same_entry(a, b):
    (ret_a, args_a), (ret_b, args_b) = a, b
    return ret_a is ret_b and len(args_a) == len(args_b) and all(
        x is y for x, y in zip(args_a, args_b)
    )


def test_the_loaded_table_is_the_table_as_written(wb):
    """With every agent module imported, each runtime entry is, type for type, the entry
    `win32.py` spells: nothing changed it at import time."""
    import myco_agent.win32 as win32

    for module in ("ops", "server", "protocol", "key_trace", "fake_backend"):
        importlib.import_module("myco_agent." + module)
    written = _table_as_written(win32)
    assert sorted(written) == sorted(win32.DECLARATIONS)
    different = sorted(
        "%s.%s" % (dll, fn)
        for dll, functions in written.items()
        for fn, entry in functions.items()
        if fn not in win32.DECLARATIONS[dll] or not _same_entry(entry, win32.DECLARATIONS[dll][fn])
    )
    assert different == []
    assert sum(map(len, written.values())) == sum(map(len, win32.DECLARATIONS.values()))


def test_every_loaded_function_is_declared_exactly_as_its_table_entry(win32, monkeypatch):
    """Not only CreateCompatibleDC: every function `dll(name)` hands out has `argtypes` and
    `restype` identical, type for type, to its table entry."""
    class Function:
        argtypes = None
        restype = "undeclared"

    class Library:
        def __init__(self):
            self.handed_out = {}

        def __getattr__(self, name):
            if name.startswith("_") or name == "handed_out":
                raise AttributeError(name)
            return self.handed_out.setdefault(name, Function())

    loaded = {}
    monkeypatch.setattr(win32, "_libraries", {})
    monkeypatch.setattr(win32, "_load_library", lambda name: loaded.setdefault(name, Library()))
    wrong = []
    for dll_name, functions in sorted(win32.DECLARATIONS.items()):
        lib = win32.dll(dll_name)
        for function, (restype, argtypes) in sorted(functions.items()):
            fn = getattr(lib, function)
            if fn.restype is not restype:
                wrong.append((dll_name, function, "restype", fn.restype))
            if fn.argtypes is None or not _same_entry((restype, argtypes), (restype, fn.argtypes)):
                wrong.append((dll_name, function, "argtypes", fn.argtypes))
    assert wrong == []
    # The loader declared the very function objects the library handed out, every one of them.
    assert sorted(loaded) == sorted(win32.DECLARATIONS)
    for dll_name, lib in loaded.items():
        assert sorted(lib.handed_out) == sorted(win32.DECLARATIONS[dll_name])


# ------------------- #1435 round 2 (B1): no write reaches the table at run time, through any alias

#: A wrong declaration a write would try to install.
_WRONG = (ctypes.c_int64, (ctypes.c_int32,))


def _alias(win32, level):
    """An alias of one level of the table: the whole table, or one DLL's functions."""
    return win32.DECLARATIONS if level == "table" else win32.DECLARATIONS["user32"]


def _a_key(level):
    """A key the alias already has, so a write would replace a live declaration."""
    return "user32" if level == "table" else "GetAsyncKeyState"


def _set(t, k):
    t[k] = _WRONG


def _set_new(t, k):
    t[k + "_new"] = _WRONG


def _del(t, k):
    del t[k]


def _ior(t, k):
    t |= {k: _WRONG}


#: Each write through an alias `t`, and what it raises. The operator forms and `dict`'s own
#: methods applied to the alias raise TypeError; a read-only mapping has no `update` /
#: `setdefault` / `pop` / `popitem` / `clear` of its own, so calling one raises AttributeError.
_ALIAS_WRITES = [
    ("subscript", _set, TypeError),
    ("subscript-new-key", _set_new, TypeError),
    ("del", _del, TypeError),
    ("in-place-or", _ior, TypeError),
    ("dict.__setitem__", lambda t, k: dict.__setitem__(t, k, _WRONG), TypeError),
    ("dict.__delitem__", lambda t, k: dict.__delitem__(t, k), TypeError),
    ("dict.update", lambda t, k: dict.update(t, {k: _WRONG}), TypeError),
    ("dict.setdefault", lambda t, k: dict.setdefault(t, k + "_new", _WRONG), TypeError),
    ("dict.pop", lambda t, k: dict.pop(t, k), TypeError),
    ("dict.popitem", lambda t, k: dict.popitem(t), TypeError),
    ("dict.clear", lambda t, k: dict.clear(t), TypeError),
    ("dict.__ior__", lambda t, k: dict.__ior__(t, {k: _WRONG}), TypeError),
    ("dict.__init__", lambda t, k: dict.__init__(t, {k: _WRONG}), TypeError),
    (".update", lambda t, k: t.update({k: _WRONG}), AttributeError),
    (".setdefault", lambda t, k: t.setdefault(k + "_new", _WRONG), AttributeError),
    (".pop", lambda t, k: t.pop(k), AttributeError),
    (".popitem", lambda t, k: t.popitem(), AttributeError),
    (".clear", lambda t, k: t.clear(), AttributeError),
]


def _assert_table_as_written(win32):
    written = _table_as_written(win32)
    assert sorted(written) == sorted(win32.DECLARATIONS)
    for dll_name, functions in written.items():
        assert sorted(functions) == sorted(win32.DECLARATIONS[dll_name])
        for fn, entry in functions.items():
            assert _same_entry(entry, win32.DECLARATIONS[dll_name][fn]), (dll_name, fn)


@pytest.mark.parametrize("level", ["table", "dll"])
@pytest.mark.parametrize(
    "write,error", [(f, e) for _, f, e in _ALIAS_WRITES], ids=[i for i, _, _ in _ALIAS_WRITES]
)
def test_no_write_through_an_alias_changes_the_table(win32, level, write, error):
    """B1: `DeclaredLibrary` reads the table lazily, so a write made before a function's first use
    would become its declaration. Every write, at both levels, raises, and changes nothing."""
    alias = _alias(win32, level)
    with pytest.raises(error):
        write(alias, _a_key(level))
    assert alias is _alias(win32, level)
    _assert_table_as_written(win32)


_UNFROZEN = [
    ("DECLARATIONS = _frozen({", "DECLARATIONS = ({", None),
    ("DECLARATIONS = _frozen({", "DECLARATIONS = dict({", None),
    ("DECLARATIONS = _frozen({", "DECLARATIONS = types.MappingProxyType({", None),
    ("DECLARATIONS = _frozen({", "DECLARATIONS = win32._frozen({", None),
    ("DECLARATIONS = _frozen({", "DECLARATIONS = _frozen(table={", None),
    ("\n})\n", "\n}, True)\n", None),
    ("DECLARATIONS = _frozen({", "_TABLE = {", ("\n})\n", "\n}\nDECLARATIONS = _frozen(_TABLE)\n")),
]


@pytest.mark.parametrize(
    "old,new,also", _UNFROZEN, ids=["plain-dict", "dict-call", "bare-proxy", "attribute",
                                    "keyword", "extra-arg", "via-name"]
)
def test_the_source_checks_refuse_any_table_but_frozen_literal(monkeypatch, old, new, also):
    """The source checks read `DECLARATIONS = _frozen({...})` and nothing else: a plain dict
    (the mutable table of round 1), another call, or a literal reached through a name is
    refused, so the table they check is the one the agent freezes."""
    source = _WIN32_SOURCE.read_text(encoding="utf-8")
    assert source.count(old) == 1
    mutated = source.replace(old, new)
    if also is not None:
        assert mutated.count(also[0]) == 1
        mutated = mutated.replace(also[0], also[1])
    with pytest.raises(AssertionError):
        _spelled_table(mutated)

    class Path:
        def read_text(self, encoding):
            return mutated

    monkeypatch.setitem(globals(), "_WIN32_SOURCE", Path())
    with pytest.raises(ValueError):
        _table_line()


def test_the_table_is_read_only_at_every_level(win32):
    """Both levels are read-only mappings, and every entry and its argtypes are tuples."""
    import types

    assert type(win32.DECLARATIONS) is types.MappingProxyType
    for dll_name, functions in win32.DECLARATIONS.items():
        assert type(functions) is types.MappingProxyType, dll_name
        for fn, entry in functions.items():
            assert type(entry) is tuple and len(entry) == 2, (dll_name, fn)
            assert type(entry[1]) is tuple, (dll_name, fn)


@pytest.mark.parametrize(
    "held,mods",
    [((), []), ((0x11, 0x5C), ["ctrl", "win"]), ((0x10, 0x12, 0x5B), ["shift", "alt", "win"])],
    ids=["none", "ctrl-rwin", "shift-alt-lwin"],
)
def test_mods_down_asks_the_declared_get_async_key_state(wb, monkeypatch, held, mods):
    """`_mods_down` itself runs (elsewhere it is monkeypatched), through the declared table, so
    a write made on its path is a failure here."""
    world = _desktop(monkeypatch, WIDE_HWND)
    world.held_vks = held
    assert wb._mods_down() == mods
    asked = [c for c in world.calls if c.name == "GetAsyncKeyState"]
    assert asked and all(c.declared and not c.shared for c in asked)
    import myco_agent.win32 as win32

    _assert_table_as_written(win32)


@pytest.mark.parametrize(
    "foreground,caret,answer",
    [
        (WIDE_HWND, 0x3_0050, True),
        (WIDE_HWND, 0, False),
        (WIDE_HWND, None, None),
        (0, 0x3_0050, None),
    ],
    ids=["caret", "no-caret", "unreadable", "no-foreground"],
)
def test_foreground_caret_asks_the_declared_get_gui_thread_info(
    wb, monkeypatch, foreground, caret, answer
):
    """`_foreground_caret` itself runs (elsewhere it is monkeypatched), through the declared
    table; a write on its path either raises or turns a True/False answer into None."""
    world = _desktop(monkeypatch, foreground)
    world.caret = caret
    assert wb._foreground_caret() is answer
    if foreground:
        asked = [c for c in world.calls if c.name == "GetGUIThreadInfo"]
        assert len(asked) == 1 and asked[0].declared and not asked[0].shared
    import myco_agent.win32 as win32

    _assert_table_as_written(win32)

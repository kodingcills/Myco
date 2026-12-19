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

_POINTER_SIZE = ctypes.sizeof(ctypes.c_void_p)


def _kind(argtype):
    """By width, not by name: off Windows `wintypes.DWORD` is the same type as `c_size_t`."""
    if argtype is None:
        return "V"
    if argtype is ctypes.c_void_p:
        # HANDLE, HWND, HDC, ... and LPVOID: H and P both accept it below.
        return "H"
    if argtype is ctypes.c_wchar_p or issubclass(argtype, ctypes._Pointer):
        return "P"
    if issubclass(argtype, ctypes._SimpleCData) and argtype._type_ in "bBhHiIlLqQ":
        size = ctypes.sizeof(argtype)
        if size == _POINTER_SIZE:
            return "H"
        if size <= 4:
            return "I"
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
        (0x1_0000_1000, 0x1_0000_1000),
    ],
)
def test_handle_value_is_one_canonical_int(win32, handle, canonical):
    assert win32.handle_value(handle) == canonical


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

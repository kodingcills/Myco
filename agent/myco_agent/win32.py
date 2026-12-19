"""#1417: every Win32 function myco-agent calls, declared once with its `argtypes` and `restype`.

C1's guest screenshot failed in 6 of 19 calls in key probe 4 with `ArgumentError: argument 1:
OverflowError: int too long to convert`. The cause: `_gdi_screenshot` called the process-wide
`ctypes.windll.user32` / `ctypes.windll.gdi32` with nothing declared, and `uiautomation` (imported
by any UIA op, including the key trace's focus reading) sets `restype = c_void_p` on
`ctypes.windll.user32.GetDC` and `ctypes.windll.gdi32.CreateCompatibleDC` / `SelectObject` at
import. From then on `GetDC` answered the full 64-bit handle, sign-extended
(`0xFFFFFFFF8xxxxxxx`) whenever the handle's bit 31 was set, and the undeclared
`CreateCompatibleDC(hdc)` could not pass it as a C `long`. Whether bit 31 is set changes from
handle to handle, hence "intermittent".

So the agent never touches `ctypes.windll` / `ctypes.oledll`. `dll(name)` answers the agent's own
library object, loaded once, with every function in `DECLARATIONS` declared, and refuses any
name the table does not declare: a call the table does not know cannot be made. Every handle
(`HWND`, `HDC`, `HBITMAP`, `HGDIOBJ`, `HANDLE`, ...) is pointer-width, so no handle value can
overflow or be truncated. `agent/tests/test_win32.py` pins the table.

The types resolve on any platform (`ctypes.wintypes` imports off Windows), so the table is
tested on Linux and macOS; only `dll()` needs Windows.
"""

import ctypes
import ctypes.wintypes as w
import threading
import types

#: 32-bit integers. On Windows these are the very types `wintypes.DWORD` / `BOOL` / `UINT` /
#: `LONG` are; off Windows `wintypes` makes DWORD and LONG 64-bit `c_ulong` / `c_long` (the same
#: types as `c_size_t` / `c_ssize_t` there), so the table spells out the width and stays
#: checkable on Linux and macOS.
DWORD = ctypes.c_uint32
UINT = ctypes.c_uint32
BOOL = ctypes.c_int32
#: An HRESULT as a plain LONG: the callers check it, so a failure is never raised by ctypes.
HRESULT = ctypes.c_int32
#: Pointer-width integers.
ULONG_PTR = ctypes.c_size_t
LRESULT = w.LPARAM
#: Any pointer argument: a buffer, a structure by reference, a COM pointer, a callback.
LPVOID = ctypes.c_void_p
LPDWORD = ctypes.POINTER(DWORD)
LPMSG = ctypes.POINTER(w.MSG)
LPRECT = ctypes.POINTER(w.RECT)


def _frozen(table):
    """#1433 (B1): `table` as a read-only mapping of read-only mappings, every entry a
    `(restype, argtypes)` tuple with `argtypes` a tuple. No write reaches it at run time, through
    any alias: an item assignment, `del` or a `dict` method raises `TypeError`, and a proxy has no
    `update` / `setdefault` / `pop` / `clear` of its own. `DeclaredLibrary` reads it lazily, so a
    mutable table would let a write made before a function's first use become its declaration."""
    return types.MappingProxyType(
        {
            dll_name: types.MappingProxyType(
                {fn: (restype, tuple(argtypes)) for fn, (restype, argtypes) in functions.items()}
            )
            for dll_name, functions in table.items()
        }
    )


#: {dll: {function: (restype, argtypes)}}, read-only (`_frozen`). A callback (`WNDENUMPROC`,
#: `HOOKPROC`) is passed as LPVOID, since `WINFUNCTYPE` exists only on Windows; ctypes passes a
#: callback object as its function pointer.
DECLARATIONS = _frozen({
    "user32": {
        # windows
        "EnumWindows": (BOOL, (LPVOID, w.LPARAM)),
        "IsWindowVisible": (BOOL, (w.HWND,)),
        "IsWindow": (BOOL, (w.HWND,)),
        "IsIconic": (BOOL, (w.HWND,)),
        "GetWindowTextW": (ctypes.c_int, (w.HWND, w.LPWSTR, ctypes.c_int)),
        "GetClassNameW": (ctypes.c_int, (w.HWND, w.LPWSTR, ctypes.c_int)),
        "GetWindowThreadProcessId": (DWORD, (w.HWND, LPDWORD)),
        "GetWindowRect": (BOOL, (w.HWND, LPRECT)),
        # foreground
        "GetForegroundWindow": (w.HWND, ()),
        "AttachThreadInput": (BOOL, (DWORD, DWORD, BOOL)),
        "ShowWindow": (BOOL, (w.HWND, ctypes.c_int)),
        "BringWindowToTop": (BOOL, (w.HWND,)),
        "SetForegroundWindow": (BOOL, (w.HWND,)),
        "SetFocus": (w.HWND, (w.HWND,)),
        "keybd_event": (None, (w.BYTE, w.BYTE, DWORD, ULONG_PTR)),
        "GetGUIThreadInfo": (BOOL, (DWORD, LPVOID)),
        "GetAsyncKeyState": (w.SHORT, (ctypes.c_int,)),
        # screenshot
        "GetSystemMetrics": (ctypes.c_int, (ctypes.c_int,)),
        "GetDC": (w.HDC, (w.HWND,)),
        "ReleaseDC": (ctypes.c_int, (w.HWND, w.HDC)),
        # session
        "GetProcessWindowStation": (w.HANDLE, ()),
        "GetThreadDesktop": (w.HANDLE, (DWORD,)),
        "GetUserObjectInformationW": (BOOL, (w.HANDLE, ctypes.c_int, LPVOID, DWORD, LPDWORD)),
        # key trace hook
        "SetWindowsHookExW": (w.HANDLE, (ctypes.c_int, LPVOID, w.HINSTANCE, DWORD)),
        "CallNextHookEx": (LRESULT, (w.HANDLE, ctypes.c_int, w.WPARAM, w.LPARAM)),
        "UnhookWindowsHookEx": (BOOL, (w.HANDLE,)),
        "GetMessageW": (BOOL, (LPMSG, w.HWND, UINT, UINT)),
        "PeekMessageW": (BOOL, (LPMSG, w.HWND, UINT, UINT, UINT)),
        "PostThreadMessageW": (BOOL, (DWORD, UINT, w.WPARAM, w.LPARAM)),
    },
    "kernel32": {
        "GetCurrentThreadId": (DWORD, ()),
        "GetModuleHandleW": (w.HMODULE, (w.LPCWSTR,)),
        "ProcessIdToSessionId": (BOOL, (DWORD, LPDWORD)),
    },
    "gdi32": {
        "CreateCompatibleDC": (w.HDC, (w.HDC,)),
        "CreateCompatibleBitmap": (w.HBITMAP, (w.HDC, ctypes.c_int, ctypes.c_int)),
        "SelectObject": (w.HGDIOBJ, (w.HDC, w.HGDIOBJ)),
        "BitBlt": (
            BOOL,
            (w.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
             w.HDC, ctypes.c_int, ctypes.c_int, DWORD),
        ),
        "DeleteObject": (BOOL, (w.HGDIOBJ,)),
        "DeleteDC": (BOOL, (w.HDC,)),
    },
    "gdiplus": {
        # GpStatus is an enum (int). The token is a ULONG_PTR: a 32-bit c_ulong is too small.
        "GdiplusStartup": (ctypes.c_int, (ctypes.POINTER(ULONG_PTR), LPVOID, LPVOID)),
        "GdiplusShutdown": (None, (ULONG_PTR,)),
        "GdipCreateBitmapFromHBITMAP": (
            ctypes.c_int, (w.HBITMAP, w.HANDLE, ctypes.POINTER(LPVOID))
        ),
        "GdipSaveImageToStream": (ctypes.c_int, (LPVOID, LPVOID, LPVOID, LPVOID)),
        "GdipDisposeImage": (ctypes.c_int, (LPVOID,)),
    },
    "ole32": {
        "CreateStreamOnHGlobal": (HRESULT, (w.HANDLE, BOOL, LPVOID)),
    },
    "oleacc": {
        "AccessibleObjectFromWindow": (HRESULT, (w.HWND, DWORD, LPVOID, LPVOID)),
    },
})


def _load_library(name):
    """The agent's own library object: a new `WinDLL`, never the shared `ctypes.windll` one,
    whose function declarations other packages (uiautomation) change."""
    return ctypes.WinDLL(name, use_last_error=True)


class DeclaredLibrary:
    """A loaded DLL whose functions are all declared from `DECLARATIONS`; any other name is
    refused (AttributeError)."""

    def __init__(self, name, lib):
        self._name = name
        self._lib = lib
        self._table = DECLARATIONS[name]
        self._functions = {}

    def __getattr__(self, function):
        if function.startswith("_") or function not in self._table:
            raise AttributeError(
                "%s.%s is not declared in myco_agent.win32.DECLARATIONS" % (self._name, function)
            )
        fn = self._functions.get(function)
        if fn is None:
            restype, argtypes = self._table[function]
            fn = getattr(self._lib, function)
            fn.argtypes = list(argtypes)
            fn.restype = restype
            self._functions[function] = fn
        return fn


_libraries = {}
_lock = threading.Lock()


def dll(name):
    """The declared library `name` (a key of `DECLARATIONS`), loaded once per process."""
    with _lock:
        lib = _libraries.get(name)
        if lib is None:
            if name not in DECLARATIONS:
                raise KeyError("no Win32 declarations for %r" % name)
            lib = DeclaredLibrary(name, _load_library(name))
            _libraries[name] = lib
        return lib


def handle_value(handle):
    """A handle (an int, a `c_void_p` answer, or None) as one canonical int: its low 32 bits,
    sign-extended. This is exactly the value main's undeclared `c_int` answer gave, for every
    handle shape: `0x80010010`, `0xFFFFFFFF80010010` and `-2147418096` all answer -2147418096,
    and `0x100010010` answers 65552. Only the low 32 bits of a user or GDI handle are significant
    on 64-bit Windows, so this loses nothing, and two forms of one handle compare equal."""
    if handle is None:
        return 0
    return ctypes.c_int32(int(handle) & 0xFFFFFFFF).value

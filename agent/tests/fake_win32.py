"""#1417: a fake Win32 layer that converts arguments and answers the way ctypes does on 64-bit
Windows, so the agent's Win32 paths run off Windows with handles of any width.

- A function with no `argtypes` converts each int argument as ctypes' default does, to a C
  `long`, which is 32 bits on Windows: anything outside [-2**31, 2**32) raises
  `ctypes.ArgumentError("argument N: OverflowError: int too long to convert")`, the text of
  key probe 4 (`test_fake_overflow_text_is_ctypes_own` pins it against real ctypes). The callee
  sees the low 32 bits.
- A declared argument goes through its type's real `from_param`; a pointer-width one passes
  all 64 bits.
- The answer is converted by `restype`, `c_int` when none was set (ctypes' default): a 64-bit
  handle answered as `c_int` comes back truncated and sign-extended.
- GDI and user handles are matched by their low 32 bits, as Windows does, so the fake fails a
  call only where ctypes itself would (or where the handle is not one it issued).

It replaces `ctypes.windll`, `ctypes.oledll`, `ctypes.WinDLL` and `ctypes.OleDLL`, so it drives
the agent whichever of them it loads its functions from.
"""

import ctypes
import ctypes.wintypes as wintypes
import sys
import types

MASK32 = 0xFFFFFFFF
MASK64 = 0xFFFFFFFFFFFFFFFF

#: Pointer-width integer types: a declared argument of one passes all 64 bits.
_WIDE = {ctypes.c_void_p, ctypes.c_size_t, ctypes.c_ssize_t, wintypes.WPARAM, wintypes.LPARAM}

#: A 64x48 "PNG" the fake GDI+ encodes.
FAKE_PNG = b"\x89PNG\r\n\x1a\n" + b"fake-shot" * 8


def undeclared_overflow(position):
    return ctypes.ArgumentError(
        "argument %d: OverflowError: int too long to convert" % position
    )


class FakeFunction:
    def __init__(self, world, dll, name, impl, shared):
        self.world = world
        self.dll = dll
        self.name = name
        self.impl = impl
        self.shared = shared
        self.argtypes = None
        self._restype = ctypes.c_int
        self.restype_set = False

    @property
    def restype(self):
        return self._restype

    @restype.setter
    def restype(self, value):
        self._restype = value
        self.restype_set = True

    def _convert(self, args):
        received = []
        if self.argtypes is None:
            for position, arg in enumerate(args, 1):
                if arg is None:
                    received.append(0)
                elif isinstance(arg, int):
                    if not -(2**31) <= arg < 2**32:
                        raise undeclared_overflow(position)
                    received.append(arg & MASK32)
                else:
                    received.append(arg)
            return received
        if len(args) != len(self.argtypes):
            raise TypeError(
                "%s takes %d arguments (%d given)" % (self.name, len(self.argtypes), len(args))
            )
        for position, (argtype, arg) in enumerate(zip(self.argtypes, args), 1):
            try:
                argtype.from_param(arg)
            except Exception as exc:
                raise ctypes.ArgumentError(
                    "argument %d: %s: %s" % (position, type(exc).__name__, exc)
                ) from exc
            if argtype in _WIDE and isinstance(arg, int):
                received.append(arg & MASK64)
            elif argtype in _WIDE and arg is None:
                received.append(0)
            else:
                received.append(arg)
        return received

    def _answer(self, value):
        restype = self._restype
        if restype is None:
            return None
        if value is None:
            value = 0
        return restype(value & MASK64).value

    def __call__(self, *args):
        self.world.calls.append(
            Call(self.dll, self.name, self.argtypes is not None, self.restype_set, self.shared)
        )
        return self._answer(self.impl(*self._convert(args)))


class Call:
    """One call the agent made: which function, whether it was declared, and whether it went
    through a shared `ctypes.windll` / `ctypes.oledll` object."""

    def __init__(self, dll, name, argtypes_set, restype_set, shared):
        self.dll = dll
        self.name = name
        self.declared = argtypes_set and restype_set
        self.shared = shared

    def __repr__(self):
        return "%s.%s" % (self.dll, self.name)


class FakeLibrary:
    def __init__(self, world, dll, shared=False):
        self._world = world
        self._dll = dll
        self._shared = shared

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        impl = self._world.impl(self._dll, name)
        fn = FakeFunction(self._world, self._dll, name, impl, self._shared)
        setattr(self, name, fn)  # cached on the object, as ctypes does
        return fn


class FakeSharedLoader:
    """`ctypes.windll` / `ctypes.oledll`: one library object per DLL, shared process-wide."""

    def __init__(self, world):
        self._world = world

    def __getattr__(self, dll):
        if dll.startswith("_"):
            raise AttributeError(dll)
        lib = self._world.shared.get(dll)
        if lib is None:
            lib = self._world.shared[dll] = FakeLibrary(self._world, dll, shared=True)
        return lib


def _arg_value(arg):
    """A pointer argument's value (an int, a c_void_p, or None)."""
    if arg is None:
        return 0
    if isinstance(arg, int):
        return arg
    return getattr(arg, "value", None) or 0


class FakeWindows:
    """A desktop's GDI, user32 and GDI+ as far as the agent's screenshot, window and foreground
    paths use them. Handles are issued from `base` up, in steps of 0x10."""

    def __init__(self, base, windows=None, foreground=None):
        self.base = base
        self.next = 0
        self.calls = []
        self.shared = {}
        self.objects = {}  # low 32 bits -> kind
        self.selected = {}  # mem DC low32 -> object (full value)
        self.stock = {}  # mem DC low32 -> its stock bitmap
        self.stream = None
        # {hwnd: (pid, title, class)} for EnumWindows
        self.windows = windows or {}
        self.foreground = foreground

    # ----- handles

    def issue(self, kind):
        handle = (self.base + 0x10 * self.next) & MASK64
        self.next += 1
        self.objects[handle & MASK32] = kind
        return handle

    def kind(self, handle):
        return self.objects.get(_arg_value(handle) & MASK32)

    def live(self):
        return sorted(k for k in self.objects.values() if k != "stock_bitmap")

    # ----- install

    def install(self, monkeypatch):
        monkeypatch.setattr(ctypes, "windll", FakeSharedLoader(self), raising=False)
        monkeypatch.setattr(ctypes, "oledll", FakeSharedLoader(self), raising=False)
        monkeypatch.setattr(
            ctypes, "WinDLL", lambda name, *a, **k: FakeLibrary(self, name), raising=False
        )
        monkeypatch.setattr(
            ctypes, "OleDLL", lambda name, *a, **k: FakeLibrary(self, name), raising=False
        )
        monkeypatch.setattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, raising=False)
        monkeypatch.setattr(ctypes, "HRESULT", ctypes.c_long, raising=False)
        monkeypatch.setitem(sys.modules, "comtypes", _fake_comtypes(self))
        win32 = sys.modules.get("myco_agent.win32")
        if win32 is not None:
            monkeypatch.setattr(win32, "_libraries", {})

    def impl(self, dll, name):
        fn = getattr(self, "%s_%s" % (dll.lower(), name), None)
        if fn is None:
            raise AttributeError("function '%s' not found in fake %s" % (name, dll))
        return fn

    # ----- user32

    def user32_GetSystemMetrics(self, index):
        return {76: 0, 77: 0, 78: 64, 79: 48}[index]

    def user32_GetDC(self, hwnd):
        return self.issue("screen_dc")

    def user32_ReleaseDC(self, hwnd, hdc):
        if self.kind(hdc) != "screen_dc":
            return 0
        del self.objects[_arg_value(hdc) & MASK32]
        return 1

    def user32_EnumWindows(self, callback, lparam):
        for hwnd in self.windows:
            if not callback(hwnd, lparam):
                break
        return 1

    def _window(self, hwnd):
        value = _arg_value(hwnd) & MASK32
        for known, info in self.windows.items():
            if known & MASK32 == value:
                return known, info
        return None, None

    def user32_IsWindowVisible(self, hwnd):
        return 1 if self._window(hwnd)[0] is not None else 0

    def user32_IsWindow(self, hwnd):
        return self.user32_IsWindowVisible(hwnd)

    def user32_IsIconic(self, hwnd):
        return 0

    def user32_GetWindowThreadProcessId(self, hwnd, pid_ref):
        known, info = self._window(hwnd)
        if known is None:
            return 0
        if pid_ref:
            pid_ref._obj.value = info[0]
        return 7

    def user32_GetWindowTextW(self, hwnd, buf, size):
        buf.value = (self._window(hwnd)[1] or (0, "", ""))[1]
        return len(buf.value)

    def user32_GetClassNameW(self, hwnd, buf, size):
        buf.value = (self._window(hwnd)[1] or (0, "", ""))[2]
        return len(buf.value)

    def user32_GetForegroundWindow(self):
        return self.foreground or 0

    def user32_AttachThreadInput(self, a, b, attach):
        return 1

    def user32_BringWindowToTop(self, hwnd):
        return 1

    def user32_SetForegroundWindow(self, hwnd):
        known, _ = self._window(hwnd)
        if known is None:
            return 0
        self.foreground = known
        return 1

    def user32_ShowWindow(self, hwnd, cmd):
        return 1

    # ----- user32: modifier state and the caret (#1435 round 2)
    #
    # `held_vks` are the virtual keys `GetAsyncKeyState` answers as down (bit 15 set); every
    # other key answers only bit 0 ("pressed since the last call"), which is not "down". `caret`
    # is the foreground thread's caret window: None makes `GetGUIThreadInfo` fail.

    held_vks = ()
    caret = None

    def user32_GetAsyncKeyState(self, vk):
        return 0x8000 if vk in self.held_vks else 0x0001

    def user32_GetGUIThreadInfo(self, thread, info_ref):
        if self.caret is None or not thread:
            return 0
        info = info_ref._obj
        if info.cbSize != ctypes.sizeof(info):
            return 0
        info.hwndCaret = self.caret
        return 1

    # ----- user32: the low-level keyboard hook (#1433)
    #
    # `hook_events` are the (nCode, wParam, lParam) the input system delivers to the installed
    # proc while the hook's thread pumps its queue: the first `GetMessageW` calls the proc once
    # per event, through its real ctypes callback, then answers WM_QUIT (0). `CallNextHookEx`
    # records what it is handed in `forwarded` and answers the next of `next_hook_answers`; the
    # proc's own answers land in `hook_answers`.

    hook_events = ()
    next_hook_answers = ()

    def user32_PeekMessageW(self, msg, hwnd, first, last, remove):
        return 0

    def user32_SetWindowsHookExW(self, id_hook, proc, module, thread_id):
        self.hooks_installed = getattr(self, "hooks_installed", []) + [(id_hook, proc)]
        self.hook_proc = proc
        self.hook_handle = self.issue("hook")
        self.forwarded = []
        self.hook_answers = []
        self.unhooked = []
        return self.hook_handle

    def user32_GetMessageW(self, msg, hwnd, first, last):
        events, self.hook_events = list(self.hook_events), ()
        for code, wparam, lparam in events:
            self.hook_answers.append(self.hook_proc(code, wparam, lparam))
        return 0  # WM_QUIT

    def user32_CallNextHookEx(self, hhook, code, wparam, lparam):
        self.forwarded.append((hhook, code, wparam, lparam))
        answers = list(self.next_hook_answers)
        self.next_hook_answers = answers[1:]
        return answers[0] if answers else 0

    def user32_UnhookWindowsHookEx(self, hhook):
        self.unhooked.append(hhook)
        if self.kind(hhook) != "hook":
            return 0
        del self.objects[_arg_value(hhook) & MASK32]
        return 1

    # ----- kernel32

    def kernel32_GetCurrentThreadId(self):
        return 1

    def kernel32_GetModuleHandleW(self, name):
        return 0x7FF6_0000_0000  # the agent's python.exe image base

    # ----- gdi32

    def gdi32_CreateCompatibleDC(self, hdc):
        if self.kind(hdc) != "screen_dc":
            return 0
        dc = self.issue("mem_dc")
        self.selected[dc & MASK32] = self.stock[dc & MASK32] = self.issue("stock_bitmap")
        return dc

    def gdi32_CreateCompatibleBitmap(self, hdc, w, h):
        if self.kind(hdc) not in ("screen_dc", "mem_dc"):
            return 0
        return self.issue("bitmap")

    def gdi32_SelectObject(self, hdc, obj):
        if self.kind(hdc) != "mem_dc" or self.kind(obj) not in ("bitmap", "stock_bitmap"):
            return 0
        key = _arg_value(hdc) & MASK32
        previous = self.selected[key]
        self.selected[key] = _arg_value(obj)
        return previous

    def gdi32_BitBlt(self, dst, x, y, w, h, src, sx, sy, rop):
        return 1 if self.kind(dst) == "mem_dc" and self.kind(src) == "screen_dc" else 0

    def gdi32_DeleteObject(self, obj):
        key = _arg_value(obj) & MASK32
        if self.objects.get(key) != "bitmap":
            return 0
        if any(v & MASK32 == key for v in self.selected.values()):
            return 0  # still selected into a DC: GDI does not delete it
        del self.objects[key]
        return 1

    def gdi32_DeleteDC(self, hdc):
        key = _arg_value(hdc) & MASK32
        if self.objects.get(key) != "mem_dc":
            return 0
        # The DC's own stock bitmap goes with it; a bitmap still selected into it does not (it
        # is orphaned: a leak).
        self.selected.pop(key)
        self.objects.pop(self.stock.pop(key) & MASK32, None)
        del self.objects[key]
        return 1

    # ----- gdiplus / ole32

    def gdiplus_GdiplusStartup(self, token_ref, input_ref, output):
        token_ref._obj.value = 0x5150
        return 0

    def gdiplus_GdiplusShutdown(self, token):
        return 0

    def gdiplus_GdipCreateBitmapFromHBITMAP(self, hbmp, hpal, out_ref):
        if self.kind(hbmp) != "bitmap":
            return 2  # InvalidParameter
        key = _arg_value(hbmp) & MASK32
        if any(v & MASK32 == key for v in self.selected.values()):
            # #1433 (N1): GDI+ must not be handed a bitmap still selected into a DC.
            return 2
        out_ref._obj.value = self.issue("gp_bitmap")
        return 0

    def gdiplus_GdipSaveImageToStream(self, image, stream, clsid, params):
        if self.kind(image) != "gp_bitmap" or self.stream is None:
            return 2
        self.stream["data"] = FAKE_PNG
        return 0

    def gdiplus_GdipDisposeImage(self, image):
        if self.kind(image) != "gp_bitmap":
            return 2
        del self.objects[_arg_value(image) & MASK32]
        return 0

    #: The HRESULTs the fake's COM entry points answer (#1433, N4): S_OK unless a test sets one.
    stream_hr = 0
    msaa_hr = 0

    def ole32_CreateStreamOnHGlobal(self, hglobal, delete, out_ref):
        self.stream = {"data": b"", "pos": 0}
        return self.stream_hr

    def oleacc_AccessibleObjectFromWindow(self, hwnd, object_id, riid, out_ref):
        self.msaa_calls = getattr(self, "msaa_calls", []) + [(hwnd, object_id)]
        return self.msaa_hr


def _fake_comtypes(world):
    """Just enough of comtypes for `_hbitmap_to_png`'s IStream: a POINTER(interface) whose
    Seek/Read read the fake GDI+'s stream."""
    module = types.ModuleType("comtypes")

    def seek(self, offset, origin, pos_ref):
        world.stream["pos"] = 0
        return 0

    def read(self, buf, size, got_ref):
        stream = world.stream
        chunk = stream["data"][stream["pos"]: stream["pos"] + size]
        ctypes.memmove(buf, chunk, len(chunk))
        stream["pos"] += len(chunk)
        got_ref._obj.value = len(chunk)
        return 0

    class _InterfaceType(type(ctypes.Structure)):
        """An interface's POINTER type gets the IStream methods once the interface exists."""

        def __init__(cls, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if cls.__name__ != "IUnknown":
                pointer = ctypes.POINTER(cls)
                pointer.Seek = seek
                pointer.Read = read

    class IUnknown(ctypes.Structure, metaclass=_InterfaceType):
        _fields_ = [("lpVtbl", ctypes.c_void_p)]

    module.IUnknown = IUnknown
    module.GUID = lambda text: text
    module.STDMETHOD = lambda *args: args
    return module

import abc
import sys


class OpsBackend(abc.ABC):
    @abc.abstractmethod
    def ping(self):
        ...

    @abc.abstractmethod
    def session_info(self):
        ...

    @abc.abstractmethod
    def launch(self, argv, cwd=None):
        ...

    @abc.abstractmethod
    def uia_tree(self, pid=None, title=None, depth=8):
        ...

    @abc.abstractmethod
    def uia_invoke(self, runtime_id, action, value=None):
        ...

    @abc.abstractmethod
    def screenshot(self, pid=None, rect=None):
        ...

    @abc.abstractmethod
    def read_file(self, path):
        ...

    @abc.abstractmethod
    def write_file(self, path, data):
        ...

    @abc.abstractmethod
    def kill(self, pid=None, image_name=None):
        ...

    @abc.abstractmethod
    def uno_eval(self, call, sheet=None, cell=None, socket=None):
        ...

    def foreground(self, hwnd=None, pid=None):
        """#1350: the foreground window as {hwnd, pid, class, raised}; raise `hwnd` first when
        given. Not abstract, so a backend without it answers OP_FAILED, never a guess."""
        from .protocol import OpError

        raise OpError("OP_FAILED", "foreground is not supported by this backend")

    def key_trace_start(self, vk):
        """#1359: begin recording the key events the guest processes, watching for `vk`;
        answers `{mods_down, caret}`. Not abstract: a backend without it answers OP_FAILED."""
        from .protocol import OpError

        raise OpError("OP_FAILED", "key_trace is not supported by this backend")

    def key_trace_stop(self):
        """#1359: end the trace; answers `{events, overflow, mods_down, caret}`."""
        from .protocol import OpError

        raise OpError("OP_FAILED", "key_trace is not supported by this backend")


def select_backend(name=None):
    if name is None:
        name = "windows" if sys.platform == "win32" else "fake"
    if name == "windows":
        from myco_agent.windows_backend import WindowsBackend
        return WindowsBackend()
    if name == "fake":
        from myco_agent.fake_backend import FakeBackend
        return FakeBackend()
    raise ValueError(f"unknown backend: {name!r}")

from . import AGENT_MANIFEST, AGENT_VERSION, SESSION_ID
from .protocol import OpError, op


@op("ping")
def ping(backend, params):
    info = backend.ping()
    # #1354: the manifest hash goes last, so no backend field can replace it.
    return {
        "agent_version": AGENT_VERSION,
        "session_id": SESSION_ID,
        **info,
        "agent_manifest": AGENT_MANIFEST,
    }


@op("session_info")
def session_info(backend, params):
    return backend.session_info()


@op("launch", required={"argv": list}, optional={"cwd": str})
def launch(backend, params):
    if not params["argv"] or not all(isinstance(a, str) for a in params["argv"]):
        raise OpError("BAD_REQUEST", "argv must be a non-empty list of strings")
    return backend.launch(params["argv"], params.get("cwd"))


@op("uia_tree", optional={"pid": int, "title": str, "depth": int})
def uia_tree(backend, params):
    return backend.uia_tree(
        params.get("pid"), params.get("title"), params.get("depth", 8)
    )


@op(
    "uia_invoke",
    required={"runtime_id": list, "action": str},
    optional={"value": str, "keys": str, "cell": str},
)
def uia_invoke(backend, params):
    if params["action"] not in ("invoke", "select", "set_value", "keys"):
        raise OpError("BAD_REQUEST", "action must be invoke, select, set_value or keys")
    return backend.uia_invoke(
        params["runtime_id"], params["action"],
        value=params.get("value"), keys=params.get("keys"), cell=params.get("cell"),
    )


#: #1359: where `screenshot` may save on the guest (`save_to`): the plan run's shot folder only.
SHOT_ROOT = "C:\\myco\\plan-shots\\"
_SHOT_CHARS = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:\\._-")


def _check_shot_path(path):
    if (
        not path.startswith(SHOT_ROOT)
        or not path.endswith(".png")
        or ".." in path
        # #1361 round 1: no `:` after the root (an NTFS alternate data stream name).
        or ":" in path[len(SHOT_ROOT):]
        or len(path) > 200
        or not set(path) <= _SHOT_CHARS
    ):
        raise OpError("BAD_REQUEST", "save_to must be a .png under the plan-shots folder")


@op("screenshot", optional={"pid": int, "rect": list, "save_to": str})
def screenshot(backend, params):
    save_to = params.get("save_to")
    # #1361 round 1: the path is checked before the shot is taken.
    if save_to is not None:
        _check_shot_path(save_to)
    shot = backend.screenshot(params.get("pid"), params.get("rect"))
    if save_to is None:
        return shot
    # #1359: saved on the guest, so the PNG never crosses the tunnel; the answer is its path.
    written = backend.write_file(save_to, shot["png_b64"])
    return {"path": save_to, "bytes": written["bytes"]}


@op("read_file", required={"path": str})
def read_file(backend, params):
    return backend.read_file(params["path"])


@op("write_file", required={"path": str, "data_b64": str})
def write_file(backend, params):
    return backend.write_file(params["path"], params["data_b64"])


@op("kill", optional={"pid": int, "image_name": str})
def kill(backend, params):
    if params.get("pid") is None and params.get("image_name") is None:
        raise OpError("BAD_REQUEST", "one of pid or image_name is required")
    return backend.kill(params.get("pid"), params.get("image_name"))


@op("foreground", optional={"hwnd": int, "pid": int})
def foreground(backend, params):
    """#1350: the window holding the foreground. Given `hwnd` and `pid` (together), first
    raise that window by its handle; the backend sends no key to do it."""
    hwnd = params.get("hwnd")
    pid = params.get("pid")
    if (hwnd is None) != (pid is None):
        raise OpError("BAD_REQUEST", "hwnd and pid go together")
    if hwnd is not None and (
        isinstance(hwnd, bool) or isinstance(pid, bool) or hwnd <= 0 or pid <= 0
    ):
        raise OpError("BAD_REQUEST", "hwnd and pid must be positive integers")
    return backend.foreground(hwnd, pid)


@op("key_trace", required={"phase": str}, optional={"vk": int})
def key_trace(backend, params):
    """#1359: the guest's key trace. `start` (with `vk`, the virtual-key code of the key to
    watch for) begins recording the key events the guest processes; `stop` ends it and answers
    them as closed codes (`key_trace.py`). The backend sends no key."""
    phase = params["phase"]
    vk = params.get("vk")
    if phase == "start":
        if vk is None or isinstance(vk, bool) or not 1 <= vk <= 254:
            raise OpError("BAD_REQUEST", "start needs vk, an integer 1-254")
        return backend.key_trace_start(vk)
    if phase == "stop":
        if vk is not None:
            raise OpError("BAD_REQUEST", "stop takes no vk")
        return backend.key_trace_stop()
    raise OpError("BAD_REQUEST", "phase must be start or stop")


@op(
    "uno_eval",
    required={"call": str},
    optional={"sheet": str, "cell": str, "socket": str},
)
def uno_eval(backend, params):
    # `active_cell` (#1359): the active cell's kind, shown length and content digest, no text.
    if params["call"] not in (
        "get_value", "get_string", "get_error", "is_modified", "active_cell"
    ):
        raise OpError("BAD_REQUEST", "unsupported uno call")
    return backend.uno_eval(
        params["call"], params.get("sheet"), params.get("cell"), params.get("socket")
    )

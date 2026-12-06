"""Preflight for the R1 slide-pane task before the runner binds a trial (#1145)."""

import re
import time
import xml.etree.ElementTree as ET

from myco_profile_capture import (
    Desktop, GUEST_PROFILE, PROFILE_LIMIT, close_libreoffice, reopen_impress,
)

SLIDE_PANE_TASK = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf"
PANE_PATH = "/org.openoffice.Office.Impress/MultiPaneGUI/SlideSorterBar/Visible"
IMPRESS_COMPONENT = PANE_PATH.split("/")[1]
OOR = "{http://openoffice.org/2001/registry}"
STATE = "{https://accessibility.ubuntu.example.org/ns/state}"


class SetupInvalid(RuntimeError):
    """The starting state could not be proved."""


def _xml(text):
    if not isinstance(text, str) or "<!DOCTYPE" in text:
        raise ValueError("expected XML without a DTD")
    return ET.fromstring(text)


def _explicit_hidden_profile(data):
    if not isinstance(data, bytes) or not 0 < len(data) <= PROFILE_LIMIT:
        return False
    root = _xml(data.decode("utf-8"))
    if root.tag != OOR + "items" or (root.text or "").strip():
        return False
    props = []
    target = PANE_PATH + "/ImpressView"
    for item in root:
        path = item.get(OOR + "path", "")
        component = re.match(r"^/([A-Za-z]\w*(?:\.[A-Za-z]\w*)+)(?:/|$)", path, re.ASCII)
        if item.tag != "item" or not component or (item.tail or "").strip():
            return False
        if component[1].lower() != IMPRESS_COMPONENT.lower():
            continue
        if component[1] != IMPRESS_COMPONENT or item.attrib != {OOR + "path": path} \
                or not re.fullmatch(r"/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*", path) \
                or (item.text or "").strip():
            return False
        related = target == path or target.startswith(path + "/") or path.startswith(target + "/")
        for child in item:
            if related and child.tag in ("node", "value"):
                return False
            if path == PANE_PATH and child.get(OOR + "name") == "ImpressView":
                props.append(child)
    if len(props) != 1:
        return False
    prop = props[0]
    if prop.tag != "prop" or prop.attrib != {OOR + "name": "ImpressView", OOR + "op": "fuse"}:
        return False
    return (len(prop) == 1 and prop[0].tag == "value" and not prop[0].attrib
            and not len(prop[0]) and prop[0].text == "false"
            and not (prop.text or "").strip() and not (prop[0].tail or "").strip())


def _impress_ui(controller):
    root = _xml(controller.get_accessibility_tree())
    if root.tag != "desktop-frame":
        raise ValueError("expected the desktop accessibility tree")
    apps = root.findall("./application[@name='soffice']")
    if len(apps) != 1:
        raise ValueError("expected one LibreOffice application")

    def showing(node):
        return node.get(STATE + "showing") == "true" and node.get(STATE + "visible") == "true"

    frames = [node for node in apps[0].iter("frame") if showing(node)]
    if len(frames) != 1 or not frames[0].get("name", "").endswith(" - LibreOffice Impress"):
        raise ValueError("expected one visible Impress window")
    frame = frames[0]
    dialogs = [node for node in apps[0].iter("dialog") if showing(node)]
    documents = [node for node in frame.iter("document-presentation") if showing(node)]
    if dialogs or frame.get(STATE + "active") != "true" or len(documents) != 1:
        raise ValueError("expected an active Impress presentation without a dialog")
    return "visible" if any(
        node.get("name") == "Slides View" for node in frame.iter()
    ) else "hidden"


def prepare_slide_pane(env, example, sleep=time.sleep):
    """Run stock setup once, persist its hidden state and confirm the reopened starting state."""
    stage = "stock setup"
    try:
        env.reset(example)
        stage = "initial hidden pane"
        if _impress_ui(env.controller) != "hidden":
            raise ValueError(stage)
        desktop = Desktop(env.provider.desktop_call, env.path_to_vm)
        stage = "clean close"
        if close_libreoffice(desktop) is not True:
            raise ValueError(stage)
        stage = "reopen"
        reopen_impress(desktop)
        sleep(1)
        # Match the confirmed model-free setup: dismiss the startup picker once with Escape.
        stage = "template picker dismissal"
        reply = env.controller.execute_python_command("pyautogui.press('esc')")
        if not isinstance(reply, dict) or type(reply.get("returncode")) is not int \
                or reply["returncode"] != 0 or reply.get("error") != "":
            raise ValueError(stage)
        sleep(1)
        stage = "reopened hidden pane"
        if _impress_ui(env.controller) != "hidden":
            raise ValueError(stage)
        stage = "explicit persisted ImpressView=false"
        status, data = env.provider.read_guest_file(env.path_to_vm, GUEST_PROFILE, PROFILE_LIMIT)
        if status != "present" or not _explicit_hidden_profile(data):
            raise ValueError(stage)
    except Exception as exc:
        raise SetupInvalid("SETUP_INVALID: " + stage) from exc

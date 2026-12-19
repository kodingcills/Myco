#!/usr/bin/env python3
"""Type values into an open Calc document through VCL (UITest) and save (#1428).

The helper of `scripts/c1-autoinput-repro.ts`, which launches soffice with C1's exact
profile and CSV filter and reads the saved file back. This script only connects to that
soffice over its UNO socket, types each `CELL=TEXT` into Calc's grid window key by key
(UITest `TYPE`, Calc's own input path, so AutoInput and AutoCorrect apply as they do for a
person or a model typing), presses Enter after each, then presses Ctrl+S.

`.uno:EnterString` (the #1425 round trip) does not go through AutoInput, which is why this
helper types through VCL instead.

Usage:
  c1-autoinput-repro.py --port 2002 --edit C4=60 [--edit D7=2020 ...] [--timeout 60]

It prints one JSON object: the edits it typed and whether the save was sent.
"""

import argparse
import json
import re
import sys
import time

CELL_RE = re.compile(r"^[A-Z]{1,3}[1-9][0-9]{0,6}$")


def parse_args(argv):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", required=True, type=int)
    p.add_argument("--edit", action="append", required=True, help="CELL=TEXT")
    p.add_argument("--timeout", type=float, default=60.0)
    args = p.parse_args(argv)
    edits = []
    for e in args.edit:
        cell, sep, text = e.partition("=")
        if not sep or not CELL_RE.match(cell):
            p.error("not a CELL=TEXT edit: %r" % e)
        edits.append((cell, text))
    args.edits = edits
    return args


def connect(port, deadline):
    import uno  # noqa: PLC0415 - only importable where LibreOffice's Python bridge is installed

    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext(
        "com.sun.star.bridge.UnoUrlResolver", local
    )
    last = None
    while time.monotonic() < deadline:
        try:
            return resolver.resolve(
                "uno:socket,host=127.0.0.1,port=%d;urp;StarOffice.ComponentContext" % port
            )
        except Exception as exc:  # NoConnectException until soffice is listening
            last = exc
            time.sleep(0.25)
    raise RuntimeError("soffice did not accept a UNO connection in time: %s" % last)


def props(**kv):
    import uno  # noqa: PLC0415

    out = []
    for name, value in kv.items():
        pv = uno.createUnoStruct("com.sun.star.beans.PropertyValue")
        pv.Name = name
        pv.Value = value
        out.append(pv)
    return tuple(out)


def wait_document(ctx, deadline):
    desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    while time.monotonic() < deadline:
        doc = desktop.getCurrentComponent()
        if doc is not None and doc.supportsService("com.sun.star.sheet.SpreadsheetDocument"):
            return doc
        time.sleep(0.25)
    raise RuntimeError("Calc did not open the document in time")


def grid_window(ctx, deadline):
    ui = ctx.ServiceManager.createInstanceWithContext("org.libreoffice.uitest.UITest", ctx)
    if ui is None:
        raise RuntimeError("this LibreOffice has no UITest service")
    last = None
    while time.monotonic() < deadline:
        try:
            return ui.getTopFocusWindow().getChild("grid_window")
        except Exception as exc:  # the frame may not have focus yet
            last = exc
            time.sleep(0.25)
    raise RuntimeError("no Calc grid window: %s" % last)


def main(argv):
    args = parse_args(argv)
    deadline = time.monotonic() + args.timeout
    ctx = connect(args.port, deadline)
    doc = wait_document(ctx, deadline)
    grid = grid_window(ctx, deadline)
    for cell, text in args.edits:
        grid.executeAction("SELECT", props(CELL=cell))
        grid.executeAction("TYPE", props(TEXT=text))
        grid.executeAction("TYPE", props(KEYCODE="RETURN"))
    grid.executeAction("TYPE", props(KEYCODE="CTRL+s"))
    # Wait until the save has gone through: the document is no longer modified.
    while doc.isModified() and time.monotonic() < deadline:
        time.sleep(0.25)
    saved = not doc.isModified()
    print(json.dumps({"edits": [list(e) for e in args.edits], "saved": saved}))
    return 0 if saved else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

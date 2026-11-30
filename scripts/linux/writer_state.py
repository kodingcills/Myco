#!/usr/bin/env python3
"""Read-only text and structure of a live headless Writer (track I, i-v3, myco.state/v1).

The Writer half of the `myco-state` backend (GitHub #942, from the #875 B1 ruling): the
`state_text` tool. It connects as a UNO client to the soffice the HOST harness started for
ONE trial, on the same read-only accept pipe the Calc reader uses (`calc_state.py`, lead
ruling 4 of #856), finds the one text document loaded there, performs ONE read and prints
one JSON object on stdout:

  {"ok": true, "data": {...}}         or         {"ok": false, "code": "CODE"}

Rules this script keeps (test/state/state-scope.test.ts enforces the first two, as for the
Calc reader):

- it only reads: no setter, no dispatch, no store, no close, no load;
- it takes no file path: the document is the one already open in the trial's soffice, and
  its URL/location is never printed;
- it reads only the trial's own document: exactly one text document must be loaded, and its
  RuntimeUID must be the one the harness bound (`--uid`); anything else is
  DOCUMENT_UNAVAILABLE, so a gold file or another trial's file opened in its place is never
  read;
- every failure is a code; exception text (which can carry host paths) is never printed;
- every output is bounded by the caps passed in the request, re-checked by the TS server;
- it reports, document-wide, the two taints the server withholds on:
  * `documentPathFunctions`: a text field that shows the document's own location or runs
    code (a file-name, template-name, macro or script field) anywhere in the document;
  * `documentForeignContent`: content pulled in from outside the document (a linked or DDE
    section, a DDE or database field, a DDE or database field master).
  A place the scan cannot read raises, so the read fails closed (BACKEND_ERROR).

Usage (the request is one JSON object on stdin):
  writer_state.py --pipe NAME --uid UID [--timeout 20]
  stdin: {"op": "text", "from": 0, "maxBlocks": 30, "textCaps": {...}}
"""

import argparse
import json
import sys
import time

from calc_state import DOC_UID, Refusal, clip, connect

OPS = ("text",)

TEXT_DOCUMENT = "com.sun.star.text.TextDocument"
FIELD_PREFIX = "com.sun.star.text.textfield."

# Text fields whose shown text is the document's own location, or code's output: a field's
# result reaches the body text the tool returns, so any of these anywhere withholds it.
PATH_FIELDS = frozenset(("filename", "templatename", "macro", "script"))
# Text fields whose shown text comes from outside the document.
FOREIGN_FIELDS = frozenset((
    "dde", "database", "databasename", "databasenextset", "databasenumberofset",
    "databasesetnumber",
))
# Field masters that pull content from outside (they exist even after their fields are gone).
FOREIGN_MASTERS = (".fieldmaster.dde.", ".fieldmaster.database")

# Writer's ParaAdjust values (com.sun.star.style.ParagraphAdjust).
ALIGNMENTS = {0: "left", 1: "right", 2: "justify", 3: "center", 4: "stretch"}


def the_text_document(ctx, uid):
    desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    docs = []
    enum = desktop.getComponents().createEnumeration()
    while enum.hasMoreElements():
        comp = enum.nextElement()
        try:
            if comp.supportsService(TEXT_DOCUMENT):
                docs.append(comp)
        except Exception:
            continue
    if len(docs) != 1:
        # None loaded yet, or more than one: the reader never guesses which is the trial's.
        raise Refusal("DOCUMENT_UNAVAILABLE")
    if str(docs[0].getPropertyValue("RuntimeUID")) != uid:
        # Not the document the harness bound (closed, reloaded, or another file instead).
        raise Refusal("DOCUMENT_UNAVAILABLE")
    return docs[0]


def field_kinds(field):
    """The lower-case field kinds a text field implements, e.g. {"filename"}."""
    kinds = set()
    for name in field.getSupportedServiceNames():
        lower = name.lower()
        if lower.startswith(FIELD_PREFIX):
            kinds.add(lower[len(FIELD_PREFIX):])
    return kinds


def document_taints(doc):
    """(path, foreign): the two document-wide taints. Raises if a place cannot be read."""
    path = False
    foreign = False
    enum = doc.getTextFields().createEnumeration()
    while enum.hasMoreElements():
        kinds = field_kinds(enum.nextElement())
        if kinds & PATH_FIELDS:
            path = True
        if kinds & FOREIGN_FIELDS:
            foreign = True
    for name in doc.getTextFieldMasters().getElementNames():
        lower = name.lower()
        if any(marker in lower for marker in FOREIGN_MASTERS):
            foreign = True
    sections = doc.getTextSections()
    for name in sections.getElementNames():
        section = sections.getByName(name)
        if section.FileLink.FileURL or section.DDECommandFile or section.DDECommandType:
            foreign = True
    return path, foreign


def paragraph_block(index, para, caps):
    adjust = para.ParaAdjust
    if adjust not in ALIGNMENTS:
        raise Refusal("BACKEND_ERROR")
    text, cut = clip(para.getString(), caps["maxTextChars"])
    block = {
        "index": index,
        "kind": "paragraph",
        "style": clip(para.ParaStyleName or "", caps["maxNameChars"])[0],
        "outlineLevel": int(para.OutlineLevel),
        "alignment": ALIGNMENTS[adjust],
        "text": text,
    }
    if cut:
        block["truncated"] = True
    return block


def table_block(index, table, caps):
    names = list(table.getCellNames())
    listed = names[: caps["maxTableCells"]]
    cells = []
    for ref in listed:
        text, cut = clip(table.getCellByName(ref).getString(), caps["maxTextChars"])
        cell = {"ref": ref, "text": text}
        if cut:
            cell["truncated"] = True
        cells.append(cell)
    return {
        "index": index,
        "kind": "table",
        "name": clip(table.getName() or "", caps["maxNameChars"])[0],
        "rows": table.getRows().getCount(),
        "columns": table.getColumns().getCount(),
        "cells": cells,
        "cellsOmitted": len(names) - len(listed),
    }


def op_text(doc, req):
    caps = req["textCaps"]
    first = req["from"]
    limit = req["maxBlocks"]
    for value in (first, limit):
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise Refusal("INVALID_REQUEST")
    blocks = []
    count = 0
    enum = doc.getText().createEnumeration()
    while enum.hasMoreElements():
        element = enum.nextElement()
        if element.supportsService("com.sun.star.text.Paragraph"):
            make = paragraph_block
        elif element.supportsService("com.sun.star.text.TextTable"):
            make = table_block
        else:
            raise Refusal("BACKEND_ERROR")  # an element kind this reader does not know
        if first <= count < first + limit:
            blocks.append(make(count, element, caps))
        count += 1
    # Scanned after the read, as the Calc reader does, so the flags describe what was read.
    path, foreign = document_taints(doc)
    return {
        "blockCount": count,
        "from": first,
        "blocks": blocks,
        "truncated": first + len(blocks) < count,
        "documentPathFunctions": path,
        "documentForeignContent": foreign,
    }


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pipe", required=True)
    parser.add_argument("--uid", required=True)
    parser.add_argument("--timeout", type=float, default=20.0)
    args = parser.parse_args(argv)
    try:
        req = json.loads(sys.stdin.read())
        if not isinstance(req, dict) or req.get("op") not in OPS:
            raise Refusal("INVALID_REQUEST")
        if not DOC_UID.fullmatch(args.uid):
            raise Refusal("INVALID_REQUEST")
        ctx = connect(args.pipe, time.monotonic() + args.timeout)
        doc = the_text_document(ctx, args.uid)
        data = op_text(doc, req)
        print(json.dumps({"ok": True, "data": data}))
        return 0
    except Refusal as refusal:
        print(json.dumps({"ok": False, "code": refusal.code}))
        return 3
    except Exception as exc:  # never print the message: it can carry host paths
        print(json.dumps({"ok": False, "code": "BACKEND_ERROR", "diag": type(exc).__name__}))
        return 4


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

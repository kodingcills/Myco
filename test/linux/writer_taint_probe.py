#!/usr/bin/env python3
"""TEST ONLY: what an agent (or a tampered harness) can do in Writer that the reader must see.

The Writer state e2e (test/linux/writer-state-e2e.test.ts) uses this as its GUI stand-in, on
the trial's soffice pipe:

  uid                       the RuntimeUID of the one text document open (the binding)
  field-filename [FORMAT]   Insert > Field > File Name at the end of the body (FORMAT 3:
                            name and extension only, so no host path is shown)
  drop-fields               remove every text field
  link-section URL          Insert > Section, Link: a section showing the file at URL, and
                            report the section's text, so the test proves the linked
                            content really is in the live document
  drop-sections             remove every section (its text goes with it)
  open URL                  open the file at URL too, so two text documents are open
  close-other UID           close every text document whose RuntimeUID is not UID
  swap URL                  open URL and close the trial's document, so the one text
                            document open is another file

It is not part of the arm and is never on an agent's PATH. Prints one JSON object; exception
text is printed because this runs only in tests, never in a trial.
"""

import argparse
import json
import sys
import time

import uno
from com.sun.star.beans import PropertyValue

TEXT_DOCUMENT = "com.sun.star.text.TextDocument"


def connect(pipe):
    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext(
        "com.sun.star.bridge.UnoUrlResolver", local
    )
    deadline = time.monotonic() + 30
    while True:
        try:
            return resolver.resolve("uno:pipe,name=%s;urp;StarOffice.ComponentContext" % pipe)
        except Exception:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.2)


def text_docs(desktop):
    out = []
    enum = desktop.getComponents().createEnumeration()
    while enum.hasMoreElements():
        comp = enum.nextElement()
        if comp.supportsService(TEXT_DOCUMENT):
            out.append(comp)
    return out


def hidden():
    prop = PropertyValue()
    prop.Name = "Hidden"
    prop.Value = True
    return (prop,)


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--pipe", required=True)
    parser.add_argument("command")
    parser.add_argument("args", nargs="*")
    a = parser.parse_args(argv)
    ctx = connect(a.pipe)
    desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    docs = text_docs(desktop)
    doc = docs[0] if docs else None
    out = {"ok": True}
    if a.command == "uid":
        if len(docs) != 1:
            return {"ok": False, "error": "%d text documents open" % len(docs)}
        out["uid"] = str(doc.getPropertyValue("RuntimeUID"))
    elif a.command == "field-filename":
        field = doc.createInstance("com.sun.star.text.TextField.FileName")
        if a.args:
            # com.sun.star.text.FilenameDisplayFormat: 0 FULL, 1 PATH, 2 NAME, 3 NAME_AND_EXT
            field.FileFormat = int(a.args[0])
        text = doc.getText()
        text.insertTextContent(text.getEnd(), field, False)
        out["shown"] = field.getPresentation(False)
    elif a.command == "drop-fields":
        enum = doc.getTextFields().createEnumeration()
        fields = []
        while enum.hasMoreElements():
            fields.append(enum.nextElement())
        for field in fields:
            field.dispose()
        out["dropped"] = len(fields)
    elif a.command == "link-section":
        text = doc.getText()
        section = doc.createInstance("com.sun.star.text.TextSection")
        text.insertTextContent(text.getEnd(), section, False)
        link = uno.createUnoStruct("com.sun.star.text.SectionFileLink")
        link.FileURL = a.args[0]
        section.FileLink = link
        try:
            doc.updateLinks()
        except Exception:
            pass
        out["sectionText"] = section.getAnchor().getString()
    elif a.command == "drop-sections":
        sections = doc.getTextSections()
        names = list(sections.getElementNames())
        for name in names:
            section = sections.getByName(name)
            anchor = section.getAnchor()
            anchor.setString("")
            section.dispose()
        out["dropped"] = len(names)
    elif a.command == "open":
        desktop.loadComponentFromURL(a.args[0], "_blank", 0, hidden())
        out["open"] = len(text_docs(desktop))
    elif a.command == "close-other":
        for d in text_docs(desktop):
            if str(d.getPropertyValue("RuntimeUID")) != a.args[0]:
                d.close(True)
        out["open"] = len(text_docs(desktop))
    elif a.command == "swap":
        desktop.loadComponentFromURL(a.args[0], "_blank", 0, hidden())
        doc.close(True)
        out["open"] = len(text_docs(desktop))
    else:
        return {"ok": False, "error": "unknown command"}
    return out


if __name__ == "__main__":
    try:
        result = main(sys.argv[1:])
    except Exception as exc:
        result = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    print(json.dumps(result))

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import myco_todo


class WidgetCenterTest(unittest.TestCase):
    """Headless: the geometry rule, without a display.

    The GUI test above skips wherever Tk is unavailable, which is most CI
    images. This one always runs, so a change to the coordinate rule cannot
    pass unnoticed.
    """

    class FakeWidget:
        def __init__(self, rootx, rooty, width, height):
            self._rootx, self._rooty = rootx, rooty
            self._width, self._height = width, height

        def winfo_rootx(self):
            return self._rootx

        def winfo_rooty(self):
            return self._rooty

        def winfo_width(self):
            return self._width

        def winfo_height(self):
            return self._height

    def test_centre_is_screen_absolute(self):
        """`clickAt` takes screen coordinates, so the centre must be too.

        One case pins both properties at once: the value is the widget's centre
        (not a corner), and it is in screen space (no window origin removed).
        The round-1 bug published `rootx - toplevel_rootx + w//2`, which for a
        window at screen (100, 85) gave (194, 19) instead of (294, 104) — a
        click on the title bar, silently.
        """
        # Widget at screen (144, 92), 300x24 -> centre (294, 104).
        widget = self.FakeWidget(144, 92, 300, 24)
        self.assertEqual(myco_todo.TodoApp.widget_center(widget),
                         {"x": 294, "y": 104, "width": 300, "height": 24})
        # A different window origin must not shift the answer: same widget
        # geometry, different absolute position, different centre.
        moved = self.FakeWidget(144 + 37, 92 + 11, 300, 24)
        self.assertEqual(myco_todo.TodoApp.widget_center(moved),
                         {"x": 331, "y": 115, "width": 300, "height": 24})

    def test_unmapped_widget_has_no_centre(self):
        for width, height in ((1, 24), (300, 1), (0, 0)):
            widget = self.FakeWidget(0, 0, width, height)
            self.assertIsNone(myco_todo.TodoApp.widget_center(widget),
                              f"{width}x{height} is not mapped")

    def test_broken_widget_does_not_raise(self):
        class Broken:
            def winfo_rootx(self):
                raise RuntimeError("gone")

        self.assertIsNone(myco_todo.TodoApp.widget_center(Broken()))


class AtomicPublishTest(unittest.TestCase):
    """Headless: `publish_state` replaces the state file atomically (docs/architecture/runtime.md,
    ADR-0016: "write-tmp-then-rename, so `observe` never reads torn JSON mid-mutation").

    Behavioural, without a display: a fake app object stands in for the Tk widgets.
    - The published file is a new file renamed over the old one (its inode changes), never
      the old file rewritten in place, which a concurrent reader could see half-written.
    - When writing the new state fails part way, the old state is still there, whole, and
      no staged file is left beside it.

    Not covered: that the staged file is fsynced (the publisher does not fsync; a crash of
    the guest, not of the app, can still lose the newest state), and readers other than
    `observe`.
    """

    class FakeTk:
        END = "end"

    class FakeListbox:
        def __init__(self, rows):
            self.rows = rows

        def get(self, first, last=None):
            return tuple(self.rows) if last is not None else self.rows[first]

        def curselection(self):
            return ()

    class FakeLabel:
        def __init__(self, text):
            self.text = text

        def cget(self, key):
            return self.text

    class FakeVar:
        def get(self):
            return ""

    def fake_app(self, state_file, status_text):
        app = object.__new__(myco_todo.TodoApp)
        app.state_file = state_file
        app.listbox = self.FakeListbox(["buy milk"])
        app.status = self.FakeLabel(status_text)
        app.entry_text = self.FakeVar()
        app.entry = None
        app.save_button = None
        return app

    def setUp(self):
        patcher = patch.object(myco_todo, "tk", self.FakeTk, create=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.state = self.dir / "widgets.json"
        self.old = '{"status_text": "old"}'
        self.state.write_text(self.old, encoding="utf-8")

    def test_publish_renames_a_new_file_over_the_old_one(self):
        before = os.stat(self.state).st_ino
        # Hold the old file open, as a reader mid-read would: its content must not change.
        with open(self.state, encoding="utf-8") as reader:
            myco_todo.TodoApp.publish_state(self.fake_app(self.state, "added: buy milk"))
            self.assertEqual(reader.read(), self.old, "the old file was rewritten in place")
        self.assertNotEqual(os.stat(self.state).st_ino, before, "not replaced by a rename")
        published = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(published["status_text"], "added: buy milk")
        self.assertEqual(published["listbox_rows"], ["buy milk"])
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["widgets.json"])

    def test_a_failed_write_leaves_the_old_state_whole_and_no_staged_file(self):
        class Unserialisable:
            pass

        # json.dump writes the keys before status_text, then raises on this value.
        with self.assertRaises(TypeError):
            myco_todo.TodoApp.publish_state(self.fake_app(self.state, Unserialisable()))
        self.assertEqual(self.state.read_text(encoding="utf-8"), self.old)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["widgets.json"])

    def test_no_state_file_publishes_nothing(self):
        myco_todo.TodoApp.publish_state(self.fake_app(None, "x"))
        self.assertEqual(self.state.read_text(encoding="utf-8"), self.old)


class TodoGuiTest(unittest.TestCase):
    def test_entry_save_and_publication(self):
        try:
            import tkinter
        except ImportError as error:
            self.skipTest(str(error))
        try:
            root = tkinter.Tk()
        except tkinter.TclError as error:
            self.skipTest(str(error))
        self.addCleanup(root.destroy)

        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp) / "store.json"
            state = Path(temp) / "widgets.json"
            with patch.dict(os.environ, {"MYCO_TODO_STATE_FILE": str(state)}):
                with patch.object(tkinter, "Tk", return_value=root), patch.object(root, "mainloop"):
                    self.assertEqual(myco_todo.main(["--store", str(store)]), 0)

                widgets = root.winfo_children()
                entry, add, rows, save, _status = widgets
                for text in ("buy milk", "BUG hidden"):
                    entry.insert(0, text)
                    self.assertEqual(json.loads(state.read_text())["entry_text"], text)
                    add.invoke()
                save.invoke()
                self.assertEqual(rows.get(0, "end"), ("buy milk", "BUG hidden"))
                self.assertEqual(myco_todo.load_items(store), ["buy milk"])
                published = json.loads(state.read_text())
                # TIF-122: the runner's global route clicks these points, so a
                # missing or malformed record is a REQ-03 gap at run time.
                entry_field = published.pop("entry_field")
                save_button = published.pop("save_button")
                for name, geom in (("entry_field", entry_field), ("save_button", save_button)):
                    self.assertIsNotNone(geom, f"{name} must be published once mapped")
                    self.assertEqual(sorted(geom), ["height", "width", "x", "y"])
                    for key, value in geom.items():
                        self.assertIsInstance(value, int, f"{name}.{key} must be an int")
                    self.assertGreater(geom["width"], 1)
                    self.assertGreater(geom["height"], 1)
                # The Save button sits below the entry in a vertical stack, so
                # these are genuinely different points (not both 0,0).
                self.assertNotEqual((entry_field["x"], entry_field["y"]),
                                    (save_button["x"], save_button["y"]))
                self.assertGreater(save_button["y"], entry_field["y"])
                self.assertEqual(published, {
                    "listbox_rows": ["buy milk", "BUG hidden"],
                    "listbox_selection": [],
                    "status_text": "saved 2 item(s)",
                    "entry_text": "",
                })

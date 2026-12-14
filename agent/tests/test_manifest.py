"""#1354: the agent's own identity, the manifest hash of its ``myco_agent/**`` sources.

The C1 run computes the same hash in TypeScript (``src/baseline/agent-manifest.ts``) and refuses
an agent that reports another. ``test/baseline/agent-manifest.test.ts`` builds the same golden
tree and pins the same ``GOLDEN``.
"""

import hashlib
import os

from myco_agent import AGENT_MANIFEST
from myco_agent.fake_backend import FakeBackend
from myco_agent.manifest import manifest_hash, manifest_lines, own_manifest
from myco_agent.protocol import handle_request

# The same files, bytes and paths as GOLDEN_FILES in test/baseline/agent-manifest.test.ts.
# The tree tells the global sort by path from any walk order (#1355 round 1, N3):
# - ``a.py`` sorts before ``a/x.py`` ("." < "/"), but a walk that sorts each folder visits the
#   folder ``a`` before the file ``a.py``.
# - ``z.py`` sorts after ``sub/...``, but ``os.walk`` yields a folder's own files before its
#   subfolders, so without the final sort ``z.py`` comes too early.
# - ``__pycache__`` holds a file that is not ``.pyc``, so only leaving the folder out drops it.
GOLDEN_FILES = {
    "z.py": b"last by path\n",
    "sub/deep.py": b"",
    "ops.py": b"def ping():\r\n    return 'pong'\r\n",
    "a/x.py": b"in the folder a\n",
    "__init__.py": b"A = 1\n",
    "sub/Z.txt": b"upper case sorts first\n",
    "a.py": b"beside the folder a\n",
    "__pycache__/ops.cpython-313.pyc": b"compiled, left out",
    "__pycache__/notes.txt": b"not .pyc, left out with its folder\n",
    "__pycache__/ops.cpython-313.pyc.1234": b"a temp file, left out with its folder",
    "sub/__pycache__/deep.cpython-313.pyc": b"compiled, left out",
    "sub/__pycache__/notes.txt": b"not .pyc, left out with its folder\n",
    "stale.pyc": b"left out",
    "old.pyo": b"left out",
}
GOLDEN = "14e5fce2e0f55bea223593e0383f4f030269405f98524426fed6be3956affefc"

PACKAGE_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "myco_agent")


def golden_tree(tmp_path):
    pkg = tmp_path / "myco_agent"
    for rel, data in GOLDEN_FILES.items():
        path = pkg.joinpath(*rel.split("/"))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return str(pkg)


def test_golden_tree_matches_the_host(tmp_path):
    pkg = golden_tree(tmp_path)
    assert [line.split("  ")[1] for line in manifest_lines(pkg)] == [
        "myco_agent/__init__.py",
        "myco_agent/a.py",
        "myco_agent/a/x.py",
        "myco_agent/ops.py",
        "myco_agent/sub/Z.txt",
        "myco_agent/sub/deep.py",
        "myco_agent/z.py",
    ]
    assert manifest_lines(pkg)[0] == (
        hashlib.sha256(b"A = 1\n").hexdigest() + "  myco_agent/__init__.py"
    )
    assert manifest_hash(pkg) == GOLDEN


def test_a_changed_source_changes_the_hash_and_a_cache_file_does_not(tmp_path):
    base = manifest_hash(golden_tree(tmp_path / "a"))
    pkg = golden_tree(tmp_path / "b")
    with open(os.path.join(pkg, "__pycache__", "new.cpython-313.pyc"), "wb") as fh:
        fh.write(b"new")
    assert manifest_hash(pkg) == base
    with open(os.path.join(pkg, "ops.py"), "ab") as fh:
        fh.write(b"# changed\n")
    assert manifest_hash(pkg) != base


def test_a_symlinked_file_or_folder_is_left_out(tmp_path):
    # #1355 round 2, N4: the same rule as the host (test/baseline/agent-manifest.test.ts).
    base = manifest_hash(golden_tree(tmp_path / "a"))
    pkg = golden_tree(tmp_path / "b")
    os.symlink(os.path.join(pkg, "ops.py"), os.path.join(pkg, "link.py"))
    os.symlink(os.path.join(pkg, "sub"), os.path.join(pkg, "linkdir"), target_is_directory=True)
    assert manifest_hash(pkg) == base


def test_the_agent_reports_its_own_hash_in_ping():
    response = handle_request(
        b'{"id": 1, "token": "t", "op": "ping", "params": {}}', FakeBackend(), "t"
    )
    assert response["ok"] is True
    reported = response["result"]["agent_manifest"]
    assert reported == AGENT_MANIFEST == own_manifest() == manifest_hash(PACKAGE_DIR)
    assert len(reported) == 64 and all(c in "0123456789abcdef" for c in reported)


def test_no_backend_field_replaces_the_hash():
    class Backend(FakeBackend):
        def ping(self):
            return {**super().ping(), "agent_manifest": "not-the-hash"}

    response = handle_request(
        b'{"id": 1, "token": "t", "op": "ping", "params": {}}', Backend(), "t"
    )
    assert response["result"]["agent_manifest"] == AGENT_MANIFEST


def test_an_unreadable_package_reports_no_hash(monkeypatch):
    import myco_agent.manifest as manifest

    def unreadable(_):
        raise OSError("unreadable")

    monkeypatch.setattr(manifest, "manifest_hash", unreadable)
    assert manifest.own_manifest() is None

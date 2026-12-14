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
GOLDEN_FILES = {
    "__init__.py": b"A = 1\n",
    "ops.py": b"def ping():\r\n    return 'pong'\r\n",
    "sub/deep.py": b"",
    "sub/Z.txt": b"upper case sorts first\n",
    "__pycache__/ops.cpython-313.pyc": b"compiled, left out",
    "sub/__pycache__/deep.cpython-313.pyc": b"compiled, left out",
    "stale.pyc": b"left out",
    "old.pyo": b"left out",
}
GOLDEN = "caed9cab7f00617afcfd2e65b1a7145bee1873d20592e512ac50b1b09c4cccc6"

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
        "myco_agent/ops.py",
        "myco_agent/sub/Z.txt",
        "myco_agent/sub/deep.py",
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

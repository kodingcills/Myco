"""The agent's own identity (#1354): a manifest hash of its ``myco_agent/**`` sources.

``ping`` reports it as ``agent_manifest``. The host computes the same hash over the package in
the run's checkout, the working tree it deploys (``src/baseline/agent-manifest.ts``), and refuses
a C1 run whose guest agent reports any other hash, or none: C1 r9 ran the snapshot's 2026-11-22
agent, not the agent the run was started from.

The manifest is one line per regular file under the package folder,
``<sha256 hex>  myco_agent/<path with / separators>``, each ending in ``\\n`` and sorted by
path. ``__pycache__`` folders and ``.pyc`` / ``.pyo`` files are left out: Python writes them as
it runs. Symlinks are left out too. The hash is the sha256 of the manifest's UTF-8 bytes.
"""

import hashlib
import os

PACKAGE = "myco_agent"


def manifest_lines(package_dir):
    rows = []
    for root, dirs, files in os.walk(package_dir, followlinks=False):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for name in files:
            if name.endswith((".pyc", ".pyo")):
                continue
            path = os.path.join(root, name)
            if os.path.islink(path) or not os.path.isfile(path):
                continue
            rel = os.path.relpath(path, package_dir).replace(os.sep, "/")
            with open(path, "rb") as fh:
                digest = hashlib.sha256(fh.read()).hexdigest()
            rows.append((f"{PACKAGE}/{rel}", digest))
    rows.sort()
    return [f"{digest}  {path}" for path, digest in rows]


def manifest_hash(package_dir):
    text = "".join(line + "\n" for line in manifest_lines(package_dir))
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def own_manifest():
    """This package's hash, or None when it cannot be read (the host then refuses the run)."""
    try:
        return manifest_hash(os.path.dirname(os.path.abspath(__file__)))
    except OSError:
        return None

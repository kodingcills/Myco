/**
 * #1354: the myco-agent manifest hash (`src/baseline/agent-manifest.ts`), the identity a C1 run
 * checks the guest's agent by. The agent computes it in Python (`agent/myco_agent/manifest.py`)
 * and the run in TypeScript, so both are pinned to the same hash of one golden tree:
 * `agent/tests/test_manifest.py` builds the same tree and expects the same `GOLDEN`.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_MANIFEST_PATTERN,
  agentManifestHash,
  agentManifestLines,
  reportedAgentManifest,
} from "../../src/baseline/agent-manifest.ts";
import { C1_RUN_AGENT_SOURCE } from "../../src/planner/c1-guest.ts";
import { testManifestHash } from "../helpers/agent-manifest.ts";
import { tempDir } from "../helpers/tmp.ts";

/**
 * The golden tree: the same files, bytes and paths as `agent/tests/test_manifest.py`. It tells
 * the global sort by path from any walk order (#1355 round 1, N3):
 * - `a.py` sorts before `a/x.py` ("." < "/"), but a walk that sorts each folder visits the
 *   folder `a` before the file `a.py`.
 * - `z.py` sorts after `sub/...`, but Python's `os.walk` yields a folder's own files before its
 *   subfolders, so without the final sort `z.py` comes too early.
 * - `__pycache__` holds a file that is not `.pyc`, so only leaving the folder out drops it.
 * The files are written out of path order, so the folder's own listing order is not the answer.
 */
const GOLDEN_FILES: Record<string, string> = {
  "z.py": "last by path\n",
  "sub/deep.py": "",
  "ops.py": "def ping():\r\n    return 'pong'\r\n",
  "a/x.py": "in the folder a\n",
  "__init__.py": "A = 1\n",
  "sub/Z.txt": "upper case sorts first\n",
  "a.py": "beside the folder a\n",
  "__pycache__/ops.cpython-313.pyc": "compiled, left out",
  "__pycache__/notes.txt": "not .pyc, left out with its folder\n",
  "__pycache__/ops.cpython-313.pyc.1234": "a temp file, left out with its folder",
  "sub/__pycache__/deep.cpython-313.pyc": "compiled, left out",
  "sub/__pycache__/notes.txt": "not .pyc, left out with its folder\n",
  "stale.pyc": "left out",
  "old.pyo": "left out",
};
const GOLDEN = "14e5fce2e0f55bea223593e0383f4f030269405f98524426fed6be3956affefc";

function goldenTree(): string {
  const pkg = join(tempDir("myco-agent-manifest-"), "myco_agent");
  for (const [rel, text] of Object.entries(GOLDEN_FILES)) {
    const path = join(pkg, ...rel.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return pkg;
}

describe("#1354: the myco-agent manifest hash", () => {
  it("the golden tree: the lines, sorted by path, caches left out, and the hash Python pins too", () => {
    const pkg = goldenTree();
    expect(agentManifestLines(pkg)).toEqual([
      "06edbcf4336165a271e6524025a6439c3caa3246fd0796f116772279707a5325  myco_agent/__init__.py",
      expect.stringMatching(/^[0-9a-f]{64} {2}myco_agent\/a\.py$/),
      expect.stringMatching(/^[0-9a-f]{64} {2}myco_agent\/a\/x\.py$/),
      expect.stringMatching(/^[0-9a-f]{64} {2}myco_agent\/ops\.py$/),
      expect.stringMatching(/^[0-9a-f]{64} {2}myco_agent\/sub\/Z\.txt$/),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  myco_agent/sub/deep.py",
      expect.stringMatching(/^[0-9a-f]{64} {2}myco_agent\/z\.py$/),
    ]);
    expect(agentManifestHash(pkg)).toBe(GOLDEN);
    expect(testManifestHash(pkg)).toBe(GOLDEN);
  });

  it("any change to a source's bytes, name or place changes the hash; a cache file does not", () => {
    const base = agentManifestHash(goldenTree());
    const changed = (edit: (pkg: string) => void) => {
      const pkg = goldenTree();
      edit(pkg);
      return agentManifestHash(pkg);
    };
    expect(
      changed((p) => writeFileSync(join(p, "ops.py"), "def ping():\n    return 'pong'\n")),
    ).not.toBe(base);
    expect(changed((p) => writeFileSync(join(p, "extra.py"), ""))).not.toBe(base);
    expect(changed((p) => writeFileSync(join(p, "sub", "__init__.py"), ""))).not.toBe(base);
    expect(changed((p) => writeFileSync(join(p, "__pycache__", "x.pyc"), "new"))).toBe(base);
    expect(changed((p) => symlinkSync(join(p, "ops.py"), join(p, "link.py")))).toBe(base);
    // #1355 round 2, N4: a symlinked folder is left out too, as in agent/tests/test_manifest.py.
    expect(changed((p) => symlinkSync(join(p, "sub"), join(p, "linkdir"), "dir"))).toBe(base);
  });

  it("an empty or missing package is refused, never hashed", () => {
    const empty = join(tempDir("myco-agent-manifest-empty-"), "myco_agent");
    mkdirSync(join(empty, "__pycache__"), { recursive: true });
    writeFileSync(join(empty, "__pycache__", "x.pyc"), "x");
    expect(() => agentManifestHash(empty)).toThrow();
    expect(() => agentManifestHash(join(empty, "missing"))).toThrow();
  });

  it("the run's own agent (this checkout's agent/myco_agent) hashes the same both ways", () => {
    const pkg = join(C1_RUN_AGENT_SOURCE.dir, "myco_agent");
    expect(agentManifestHash(pkg)).toMatch(AGENT_MANIFEST_PATTERN);
    expect(agentManifestHash(pkg)).toBe(testManifestHash(pkg));
    expect(C1_RUN_AGENT_SOURCE.deployScript).toBe(
      join(C1_RUN_AGENT_SOURCE.dir, "bootstrap", "deploy-to-vm.sh"),
    );
  });

  it("a reported hash is kept only as 64 lowercase hex; anything else reads as none", () => {
    const hash = "a".repeat(64);
    expect(reportedAgentManifest({ agent_manifest: hash })).toBe(hash);
    for (const pong of [
      {},
      { agent_manifest: null },
      { agent_manifest: "A".repeat(64) },
      { agent_manifest: "a".repeat(63) },
      { agent_manifest: `${hash}\n` },
      { agent_manifest: "C:\\Users\\operator\\secret-path" },
      { agent_manifest: 7 },
      null,
      "pong",
    ])
      expect(reportedAgentManifest(pong)).toBeNull();
  });
});

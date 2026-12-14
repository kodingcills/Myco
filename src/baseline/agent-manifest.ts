/**
 * The myco-agent's identity (#1354, Track V): the manifest hash of its `myco_agent/**` sources.
 *
 * C1 r9 (`c1-live-001-r9`) ran the myco-agent frozen in the `cua-c1-base` snapshot
 * (2026-11-22), not the agent in the run's checkout, so #1351's guest-side `foreground()` never
 * reached the guest. The agent now reports this hash of its own package in `ping`
 * (`agent/myco_agent/manifest.py`, `agent_manifest`), and the C1 run computes it here over the
 * package in its own checkout (the working tree the deploy copies) and refuses any other answer (`src/planner/c1-guest.ts`).
 *
 * The manifest, the same on both sides: one line per regular file under the package folder,
 * `<sha256 hex>  myco_agent/<path with / separators>\n`, sorted by path; `__pycache__` folders,
 * `.pyc` / `.pyo` files and symlinks left out. The hash is the sha256 of the manifest's UTF-8
 * bytes. `test/baseline/agent-manifest.test.ts` and `agent/tests/test_manifest.py` pin one
 * golden tree to the same hash.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A manifest hash as the agent reports it: 64 lowercase hex characters. */
export const AGENT_MANIFEST_PATTERN = /^[0-9a-f]{64}$/;

/** The package's manifest lines, sorted by path. Throws if the folder cannot be read. */
export function agentManifestLines(packageDir: string): string[] {
  const rows: { path: string; digest: string }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "__pycache__") walk(join(dir, entry.name), rel);
        continue;
      }
      if (!entry.isFile() || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
      const digest = createHash("sha256")
        .update(readFileSync(join(dir, entry.name)))
        .digest("hex");
      rows.push({ path: rel, digest });
    }
  };
  walk(packageDir, "myco_agent");
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return rows.map((r) => `${r.digest}  ${r.path}`);
}

/**
 * The manifest hash of the agent package at `packageDir` (`<repo>/agent/myco_agent`). Throws
 * if the folder cannot be read or holds no file: a run never expects the empty package.
 */
export function agentManifestHash(packageDir: string): string {
  const lines = agentManifestLines(packageDir);
  if (lines.length === 0) throw new Error("the agent package holds no file");
  return createHash("sha256")
    .update(lines.map((l) => `${l}\n`).join(""), "utf8")
    .digest("hex");
}

/** The agent's reported hash if it is one (64 lowercase hex), else null. Never echoes it. */
export function reportedAgentManifest(pong: unknown): string | null {
  if (pong === null || typeof pong !== "object") return null;
  const value = (pong as { readonly agent_manifest?: unknown }).agent_manifest;
  return typeof value === "string" && AGENT_MANIFEST_PATTERN.test(value) ? value : null;
}

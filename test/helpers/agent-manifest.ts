/**
 * #1354: the tests' own reading of the myco-agent manifest hash, written apart from
 * `src/baseline/agent-manifest.ts` and `agent/myco_agent/manifest.py` so a test that compares
 * against it checks them rather than repeating them.
 *
 * The rule: every regular file under the package folder, minus `__pycache__` folders and
 * `.pyc` / `.pyo` files, as `<sha256 hex>  myco_agent/<posix path>\n`, sorted by path; the hash
 * is the sha256 of that text.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function testManifestHash(packageDir: string): string {
  const rows: [string, string][] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "__pycache__") walk(path, name);
      } else if (entry.isFile() && !/\.py[co]$/.test(entry.name)) {
        rows.push([
          `myco_agent/${name}`,
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        ]);
      }
    }
  };
  walk(packageDir, "");
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const text = rows.map(([path, digest]) => `${digest}  ${path}\n`).join("");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A hash no tree here has: the snapshot's 2026-11-22 agent, or any other stale one. */
export const STALE_AGENT_MANIFEST = "22e8f104".repeat(8);

/**
 * No-prose audit P2-4: agent instructions never point at a repo path that does not exist.
 * Covers the auto-loaded root files (`CLAUDE.md`, `AGENTS.md`) and every `docs/agents/*.md`
 * file. A pointer to a missing file sends every session looking for it (`AGENTS.md` once
 * named a `GLOSSARY.md` and a `docs/adr/` that were never created).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");

const AGENT_DOCS = [
  "CLAUDE.md",
  "AGENTS.md",
  ...readdirSync(join(ROOT, "docs", "agents"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/agents/${f}`),
];

/**
 * Paths a file names on purpose although they are absent: `docs/agents/domain.md` is an
 * installed skill's contract, which reads a glossary and ADRs "if they exist" and creates
 * them lazily. Any other file naming these still fails.
 */
const OPTIONAL: Readonly<Record<string, readonly string[]>> = {
  "docs/agents/domain.md": ["GLOSSARY.md", "GLOSSARY-MAP.md", "docs/adr/"],
};

const TOP_LEVEL = new Set(readdirSync(ROOT).filter((e) => e !== ".git" && e !== "node_modules"));

/**
 * Every backticked token in `text` that names a path in this repo, with any `:line` suffix
 * dropped. A token is a repo path when it has no whitespace, glob, placeholder, variable or
 * home marker, is not absolute, and either starts with a top-level entry of the repo
 * (`src/...`, `docs/...`, `.github/...`) or is a root doc name (`GLOSSARY.md`).
 */
function repoPaths(text: string, topLevel: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const token = (m[1] as string).replace(/:\d[\d,-]*$/, "");
    if (/[\s*?<>{}$~=|]/.test(token) || token.startsWith("/") || token.includes("://")) continue;
    const first = token.split("/")[0] as string;
    const rootDoc = !token.includes("/") && /^[A-Z][A-Za-z0-9_-]*\.md$/.test(token);
    if ((token.includes("/") && topLevel.has(first)) || rootDoc) out.push(token);
  }
  return out;
}

function missing(path: string): boolean {
  const abs = join(ROOT, path);
  if (!existsSync(abs)) return true;
  return path.endsWith("/") && !statSync(abs).isDirectory();
}

describe("agent instructions point only at repo paths that exist", () => {
  for (const file of AGENT_DOCS) {
    it(file, () => {
      const allowed = new Set(OPTIONAL[file] ?? []);
      const text = readFileSync(join(ROOT, file), "utf8");
      const dead = repoPaths(text, TOP_LEVEL).filter((p) => !allowed.has(p) && missing(p));
      expect(dead, `${file} points at paths that do not exist`).toEqual([]);
    });
  }

  it("every optional path is still absent (otherwise drop it from OPTIONAL)", () => {
    for (const paths of Object.values(OPTIONAL))
      for (const p of paths) expect(missing(p), p).toBe(true);
  });

  it("the path reader keeps repo paths and skips commands, globs and host paths", () => {
    const text = [
      "`src/a.ts:14-20` `docs/adr/` `GLOSSARY.md` `.github/x.yml`",
      "`docs/backlog/*.md` `src/<context>/x` `~/.myco/secrets` `/proc/1/environ`",
      "`myco.gate/v1` `kodingcills/Myco` `credentials.txt` `git log` `PATH=/usr/bin`",
    ].join("\n");
    expect(repoPaths(text, new Set(["src", "docs", ".github"]))).toEqual([
      "src/a.ts",
      "docs/adr/",
      "GLOSSARY.md",
      ".github/x.yml",
    ]);
  });
});

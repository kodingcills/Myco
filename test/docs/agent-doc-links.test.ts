/**
 * No-prose audit P2-4: agent instructions never point at a repo path that does not exist.
 * Covers the auto-loaded root files (`CLAUDE.md`, `AGENTS.md`) and every Markdown file under
 * `docs/agents/`, at any depth. A pointer to a missing file sends every session looking for
 * it (`AGENTS.md` once named a `GLOSSARY.md` and a `docs/adr/` that were never created).
 *
 * A reference is any word (split on whitespace, `|` and `=`), in backticks (including each
 * word of a backticked command) or in plain text, that names a repo path, with a leading `@`
 * import marker or `./` dropped; and any relative Markdown link target, with or without a
 * title. A `:line` suffix must not point past the end of the file.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");

/** The root agent files plus every `.md` under `docs/agents/`, recursively. */
function agentDocs(root: string): string[] {
  const dir = join(root, "docs", "agents");
  const nested = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".md") && statSync(join(dir, f)).isFile())
    .map((f) => `docs/agents/${f.split(sep).join("/")}`)
    .sort();
  return ["CLAUDE.md", "AGENTS.md", ...nested];
}

/**
 * Paths a file names on purpose although they are absent: `docs/agents/domain.md` is an
 * installed skill's contract, which reads a glossary and ADRs "if they exist" and creates
 * them lazily. Any other file naming these still fails.
 */
const OPTIONAL: Readonly<Record<string, readonly string[]>> = {
  "docs/agents/domain.md": ["GLOSSARY.md", "GLOSSARY-MAP.md", "docs/adr/"],
};

const topLevelOf = (root: string): Set<string> =>
  new Set(readdirSync(root).filter((e) => e !== ".git" && e !== "node_modules"));

interface Ref {
  readonly path: string;
  /** Line numbers from a `:14`, `:14-20` or `:14,20` suffix; empty when there is none. */
  readonly lines: readonly number[];
}

/**
 * The repo path a single word names, or null. A word names a repo path when, after
 * surrounding punctuation, a leading `@` (an import) or `./`, and any `:line` suffix are
 * dropped, it has no glob, placeholder,
 * variable or home marker, is not absolute, a URL or a flag, and either starts with a
 * top-level entry of the repo (`src/...`, `docs/...`, `.github/...`) or is a root doc name
 * (`GLOSSARY.md`).
 */
function wordRef(word: string, topLevel: ReadonlySet<string>): Ref | null {
  let w = word
    .replace(/^[("'[]+/, "")
    .replace(/[.,;:)\]"'!?]+$/, "")
    .replace(/^@/, "")
    .replace(/^(?:\.\/)+/, "");
  let lines: number[] = [];
  const suffix = /:(\d+(?:[-,]\d+)*)$/.exec(w);
  if (suffix) {
    lines = (suffix[1] as string).split(/[-,]/).map(Number);
    w = w.slice(0, suffix.index);
  }
  if (w === "" || /[*?<>{}$~=|\\]/.test(w) || /^[/-]/.test(w) || w.includes("://")) return null;
  const first = w.split("/")[0] as string;
  const rootDoc = !w.includes("/") && /^[A-Z][A-Za-z0-9_-]*\.md$/.test(w);
  return (w.includes("/") && topLevel.has(first)) || rootDoc ? { path: w, lines } : null;
}

/** Every repo path `text` (the contents of repo file `from`) refers to. */
function refs(text: string, from: string, topLevel: ReadonlySet<string>): Ref[] {
  const out: Ref[] = [];
  const words: string[] = [];
  // Inline code spans: every word, so a path inside a backticked command counts.
  const plain = text.replace(/`([^`\n]+)`/g, (_, code: string) => {
    words.push(...code.split(/\s+/));
    return " ";
  });
  // Relative Markdown links, with or without a title, resolve against the linking file's
  // directory.
  const link = /\]\(([^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;
  const unlinked = plain.replace(link, (_, target: string) => {
    const bare = target.replace(/#.*$/, "");
    if (bare !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(bare) && !bare.startsWith("/")) {
      const path = relative(ROOT, normalize(join(ROOT, dirname(from), bare)))
        .split(sep)
        .join("/");
      out.push({ path: bare.endsWith("/") ? `${path}/` : path, lines: [] });
    }
    return "]";
  });
  // Plain text, fenced blocks included.
  words.push(...unlinked.split(/\s+/));
  // A table cell (`|docs/x.md|`) and a flag value (`--config=docs/x.md`) are words of their
  // own; a URL stays whole so its query string is not read as a path.
  const pieces = words
    .flatMap((w) => w.split("|"))
    .flatMap((w) => (w.includes("://") ? [w] : w.split("=")));
  for (const word of pieces) {
    const ref = wordRef(word, topLevel);
    if (ref) out.push(ref);
  }
  return out;
}

/** Why `ref` is dead under `root`, or null when it resolves. */
function deadReason(ref: Ref, root: string): string | null {
  const abs = join(root, ref.path);
  if (!existsSync(abs)) return `${ref.path}: missing`;
  const isDir = statSync(abs).isDirectory();
  if (ref.path.endsWith("/") && !isDir) return `${ref.path}: not a directory`;
  if (ref.lines.length > 0 && !isDir) {
    const count = readFileSync(abs, "utf8").replace(/\n$/, "").split("\n").length;
    const max = Math.max(...ref.lines);
    if (max > count) return `${ref.path}:${max}: past the end (${count} lines)`;
  }
  return null;
}

/** Every dead reference in `text`, the contents of repo file `from`. */
function deadRefs(text: string, from: string, root = ROOT): string[] {
  const allowed = new Set(OPTIONAL[from] ?? []);
  return refs(text, from, topLevelOf(root))
    .filter((r) => !allowed.has(r.path))
    .map((r) => deadReason(r, root))
    .filter((r): r is string => r !== null);
}

describe("agent instructions point only at repo paths that exist", () => {
  for (const file of agentDocs(ROOT)) {
    it(file, () => {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect(deadRefs(text, file), `${file} points at paths that do not exist`).toEqual([]);
    });
  }

  it("every optional path is still absent (otherwise drop it from OPTIONAL)", () => {
    for (const paths of Object.values(OPTIONAL))
      for (const p of paths) expect(existsSync(join(ROOT, p)), p).toBe(false);
  });
});

describe("the dead-path check, on violating fixtures", () => {
  const dead = (text: string) => deadRefs(text, "docs/agents/fixture.md");

  it("a missing path in a backticked token", () => {
    expect(dead("Read `docs/no-such-dir/x.md`.")).toHaveLength(1);
  });

  it("a missing path inside a backticked command", () => {
    expect(dead("Run `pnpm exec tsx scripts/no-such-script.ts --pr <n>` first.")).toHaveLength(1);
  });

  it("a missing path in plain text, and in a fenced block", () => {
    expect(dead("See docs/architecture/no-such-file.md for more.")).toHaveLength(1);
    expect(dead("```sh\npython3 scripts/no-such.py\n```")).toHaveLength(1);
  });

  it("a missing relative Markdown link target", () => {
    expect(dead("[x](no-such-file.md)")).toHaveLength(1);
    expect(dead("[x](../no-such-dir/y.md)")).toHaveLength(1);
  });

  it("a :line suffix past the end of the file", () => {
    const file = "docs/agents/domain.md";
    const lines = readFileSync(join(ROOT, file), "utf8").replace(/\n$/, "").split("\n").length;
    expect(dead(`\`${file}:${lines + 1}\``)).toHaveLength(1);
    expect(dead(`${file}:1-${lines + 1}.`)).toHaveLength(1);
    expect(dead(`\`${file}:${lines}\``)).toEqual([]);
  });

  it("a trailing slash on a file", () => {
    expect(dead("`docs/agents/domain.md/`")).toHaveLength(1);
  });

  it("existing paths and non-paths report nothing", () => {
    const text = [
      "`src/` `docs/agents/domain.md:1` `AGENTS.md` `.github/` docs/agents/ (see CLAUDE.md:1).",
      "`pnpm exec vitest run test/docs` `git config core.hooksPath .githooks`",
      "[ok](domain.md) [up](../../AGENTS.md#x) [web](https://example.com/a/b.md)",
      "`docs/backlog/*.md` `src/<context>/x` `~/.myco/secrets` `/proc/1/environ`",
      "`myco.gate/v1` `kodingcills/Myco` `credentials.txt` `PATH=/usr/bin` and/or https://x.y/src/z",
    ].join("\n");
    expect(dead(text)).toEqual([]);
  });

  // Fixture files under test/docs/fixtures/agent-doc-links/, read as if they sat in
  // docs/agents/: each violating file names exactly these missing paths.
  const FIXTURES = join(import.meta.dirname, "fixtures", "agent-doc-links");
  const fixture = (name: string) => dead(readFileSync(join(FIXTURES, name), "utf8"));
  const violating: Readonly<Record<string, readonly string[]>> = {
    "at-import.md": ["AGENTZ.md", "docs/agents/no-such.md"],
    "dot-slash.md": ["scripts/no-such.sh"],
    "flag-equals.md": ["scripts/no-such.json"],
    "link-title.md": ["docs/agents/no-such.md", "docs/agents/no-such-either.md"],
    "table-cell.md": ["docs/agents/no-such.md"],
  };
  for (const [name, missing] of Object.entries(violating)) {
    it(`fixture ${name}: reports each missing path`, () => {
      const found = fixture(name);
      expect(found).toHaveLength(missing.length);
      for (const path of missing) expect(found.join("\n")).toContain(path);
    });
  }

  it("fixture clean.md: the same shapes naming existing paths report nothing", () => {
    expect(fixture("clean.md")).toEqual([]);
  });

  it("the walk finds Markdown files nested under docs/agents/", () => {
    const tmp = mkdtempSync(join(tmpdir(), "myco-agent-docs-"));
    try {
      mkdirSync(join(tmp, "docs", "agents", "sub", "deeper"), { recursive: true });
      writeFileSync(join(tmp, "docs", "agents", "top.md"), "");
      writeFileSync(join(tmp, "docs", "agents", "sub", "deeper", "nested.md"), "");
      expect(agentDocs(tmp)).toEqual(
        expect.arrayContaining(["docs/agents/top.md", "docs/agents/sub/deeper/nested.md"]),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

/**
 * HTML for the benchmark site (#667, track G): one static page, no script, no external
 * resource, no runtime dependency. Every piece of text from the repository is escaped before
 * any markup is added. The Markdown renderer covers the subset `docs/benchmark/public/` uses
 * (headings, paragraphs, `-` and numbered lists with indented continuation lines, fenced code,
 * pipe tables, inline code, bold, links); anything else is shown as escaped text.
 */
import type { SiteResultRow } from "./results.ts";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Renders a link: `href` as written in the Markdown, `label` already HTML. */
export type LinkFn = (href: string, label: string) => string;

const LINK = /\[((?:`[^`]*`|[^\]`])+)\]\(([^)\s]+)\)/g;

/** A private-use character that marks where an inline code span was taken out. */
const SLOT = "";

/**
 * Inline code first (its content is never formatted): each span is set aside behind a
 * placeholder, the rest is escaped and bold is applied over the whole line (so a bold run may
 * contain code), then the code goes back.
 */
function spans(text: string): string {
  const codes: string[] = [];
  const marked = text.replaceAll(SLOT, "").replace(/`([^`]*)`/g, (_, c: string) => {
    codes.push(`<code>${escapeHtml(c)}</code>`);
    return `${SLOT}${codes.length - 1}${SLOT}`;
  });
  return escapeHtml(marked)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(new RegExp(`${SLOT}(\\d+)${SLOT}`, "g"), (_, i: string) => codes[Number(i)] ?? "");
}

export function inline(text: string, link: LinkFn): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(LINK)) {
    out += spans(text.slice(last, m.index));
    out += link(m[2] as string, spans(m[1] as string));
    last = (m.index as number) + m[0].length;
  }
  return out + spans(text.slice(last));
}

/** Splits a table line into cells on `|` outside inline code. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let code = false;
  for (const ch of line.trim().replace(/^\|/, "").replace(/\|$/, "")) {
    if (ch === "`") code = !code;
    if (ch === "|" && !code) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const LIST_ITEM = /^([-*]|\d+\.)\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
/** A code fence, at any indentation (a list item may hold one). */
const isFence = (line: string) => line.trimStart().startsWith("```");
const startsBlock = (line: string) =>
  isFence(line) || HEADING.test(line) || line.startsWith("|") || LIST_ITEM.test(line);

/**
 * Markdown (the subset above) to HTML. Headings move down by `shift` levels (at most h6), so a
 * page's own `#` title sits under the site's.
 */
export function markdownToHtml(md: string, link: LinkFn, shift = 0): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (isFence(line)) {
      const indent = line.length - line.trimStart().length;
      const body: string[] = [];
      i++;
      while (i < lines.length && !isFence(lines[i] as string)) {
        const l = lines[i++] as string;
        // Drop the fence's own indentation, never text.
        body.push(l.slice(Math.min(indent, l.length - l.trimStart().length)));
      }
      i++;
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    const h = HEADING.exec(line);
    if (h !== null) {
      const level = Math.min((h[1] as string).length + shift, 6);
      out.push(`<h${level}>${inline(h[2] as string, link)}</h${level}>`);
      i++;
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] as string).startsWith("|"))
        rows.push(cells(lines[i++] as string));
      const sep = rows[1]?.every((c) => /^:?-+:?$/.test(c)) === true;
      const head = sep ? (rows[0] as string[]) : null;
      const body = sep ? rows.slice(2) : rows;
      const td = (tag: string, r: string[]) =>
        `<tr>${r.map((c) => `<${tag}>${inline(c, link)}</${tag}>`).join("")}</tr>`;
      out.push(
        `<div class="scroll"><table>${head === null ? "" : `<thead>${td("th", head)}</thead>`}<tbody>${body.map((r) => td("td", r)).join("")}</tbody></table></div>`,
      );
      continue;
    }
    const first = LIST_ITEM.exec(line);
    if (first !== null) {
      const ordered = /\d/.test(first[1] as string);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] as string;
        const item = LIST_ITEM.exec(cur);
        if (item !== null) items.push(item[2] as string);
        else if (cur.startsWith(" ") && cur.trim() !== "" && !isFence(cur) && items.length > 0)
          items[items.length - 1] += ` ${cur.trim()}`;
        else break;
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t, link)}</li>`).join("")}</${tag}>`);
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] as string).trim() !== "" &&
      !startsBlock(lines[i] as string)
    )
      para.push((lines[i++] as string).trim());
    out.push(`<p>${inline(para.join(" "), link)}</p>`);
  }
  return out.join("\n");
}

/** One rendered methodology page. */
export interface SitePage {
  /** Anchor id on the site. */
  readonly id: string;
  /** The page's file name in `docs/benchmark/public/`. */
  readonly file: string;
  readonly html: string;
}

/** The facts the page shows besides results. */
export interface SiteView {
  readonly commit: string;
  readonly taskSet: {
    readonly version: string;
    readonly tasksSha256: string;
    readonly tasks: readonly {
      readonly taskId: string;
      readonly faultClass: string;
      readonly satisfiable: boolean;
      readonly inDemo: boolean;
      readonly instruction: string;
    }[];
  };
  readonly grader: {
    readonly version: string;
    readonly entry: string;
    readonly closureSha256: string;
    readonly modules: readonly { readonly path: string; readonly sha256: string }[];
  };
  readonly packs: readonly {
    readonly pack: string;
    readonly sha256: string;
    readonly digests: string;
  }[];
  readonly admittedTaskSets: readonly string[];
  readonly rows: readonly SiteResultRow[];
  readonly pages: readonly SitePage[];
}

/** Marks the results section, so a test can read exactly what it holds. */
export const RESULTS_BEGIN = "<!-- results:begin -->";
export const RESULTS_END = "<!-- results:end -->";

const RESULT_COLUMNS: readonly [string, (r: SiteResultRow) => string][] = [
  ["Row", (r) => r.row],
  ["Metric", (r) => r.metric],
  ["Value", (r) => r.value],
  ["Interval", (r) => r.interval ?? "none"],
  ["Task set", (r) => r.taskSet],
  ["n", (r) => String(r.n)],
  ["Model", (r) => r.model],
  ["Baseline", (r) => r.baseline],
  ["Grader", (r) => r.grader],
  ["Live or mock", (r) => r.mode],
  ["Bar", (r) => r.bar],
  ["Pack (sha256)", (r) => `${r.pack} (${r.packSha256})`],
];

function resultsSection(v: SiteView): string {
  const packs =
    v.packs.length === 0
      ? "none committed"
      : v.packs
          .map(
            (p) =>
              `${escapeHtml(p.pack)} (<code>${escapeHtml(p.sha256)}</code>, the SHA-256 of <code>${escapeHtml(p.digests)}</code>)`,
          )
          .join(", ");
  const admitted =
    v.admittedTaskSets.length === 0 ? "none yet" : escapeHtml(v.admittedTaskSets.join(", "));
  const facts = `<ul><li>Evidence packs read: ${packs}</li><li>Task sets admitted for public results: ${admitted}</li></ul>`;
  const rule =
    "<p>A number appears here only when it is recomputed at build time from a committed, digest-verified M2 evidence pack of live runs, and only for an admitted task set. Digest-verified: every file of the pack, and its attempt anchor, is pinned by SHA-256 in the pack's committed digest manifest (<code>docs/research/experiments/pack-digests/&lt;pack&gt;.sha256</code>, checkable with <code>sha256sum -c</code> from <code>docs/research/experiments</code>), and the build refuses a pack with any file missing, extra or changed. The manifest's bytes must be exactly the canonical form (LF line ends, no byte-order mark, no trailing whitespace, a final newline, lines sorted by path), and the digest shown for a pack is the SHA-256 of the committed manifest file, byte for byte. Every line states its task set, n, model, baseline, grader, and live or mock. Mock, simulated, smoke, plumbing, experiment and test-fixture numbers are refused, and the build fails on any of them.</p>";
  if (v.rows.length === 0)
    return `<div class="pending" role="status"><p><strong>No verified results yet.</strong></p>${rule}${facts}</div>`;
  const head = RESULT_COLUMNS.map(([h]) => `<th>${h}</th>`).join("");
  const body = v.rows
    .map(
      (r) => `<tr>${RESULT_COLUMNS.map(([, f]) => `<td>${escapeHtml(f(r))}</td>`).join("")}</tr>`,
    )
    .join("");
  return `${rule}${facts}<div class="scroll"><table class="results"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function taskSetSection(v: SiteView): string {
  const t = v.taskSet;
  const byClass = new Map<string, number>();
  for (const task of t.tasks) byClass.set(task.faultClass, (byClass.get(task.faultClass) ?? 0) + 1);
  const classes = [...byClass.entries()].map(([c, n]) => `${escapeHtml(c)}: ${n}`).join(", ");
  const satisfiable = t.tasks.filter((x) => x.satisfiable).length;
  const rows = t.tasks
    .map(
      (x) =>
        `<tr><td>${escapeHtml(x.taskId)}</td><td>${escapeHtml(x.faultClass)}</td><td>${x.satisfiable ? "yes" : "no"}</td><td>${x.inDemo ? "yes" : "no"}</td><td>${escapeHtml(x.instruction)}</td></tr>`,
    )
    .join("");
  return [
    `<p>The task set itself, not a result. <code>tasks.jsonl</code> SHA-256 <code>${t.tasksSha256}</code>, checked against the published pin before it is read.</p>`,
    `<ul><li>Tasks: ${t.tasks.length} (${satisfiable} satisfiable, ${t.tasks.length - satisfiable} unsatisfiable)</li><li>By fault class: ${classes}</li></ul>`,
    `<details><summary>Every task</summary><div class="scroll"><table><thead><tr><th>Task</th><th>Fault class</th><th>Satisfiable</th><th>Demo subset</th><th>Instruction</th></tr></thead><tbody>${rows}</tbody></table></div></details>`,
  ].join("\n");
}

function graderSection(v: SiteView): string {
  const g = v.grader;
  const mods = g.modules
    .map(
      (m) =>
        `<tr><td><code>${escapeHtml(m.path)}</code></td><td><code>${m.sha256}</code></td></tr>`,
    )
    .join("");
  return [
    `<p><code>${escapeHtml(g.version)}</code>, the independent grader. It reads only the saved document, the pristine task file and the task's intent; it never sees the agent's claim, the arm or any gate verdict (grading protocol, section 1, below).</p>`,
    `<p>It shares no code with the gate. Every module below is <code>${escapeHtml(g.entry)}</code> itself or lies in <code>src/benchmark/grade/</code> or <code>schemas/</code>, and this build refuses any other import. The repository's independence test (<code>test/benchmark/independence.test.ts</code>) also fails if a grader module imports anything outside the grader directory (Node built-ins aside), names a gate module, or reaches a process launcher.</p>`,
    `<p>Code: <code>${escapeHtml(g.entry)}</code> and every module it imports, SHA-256 <code>${g.closureSha256}</code> over the list below.</p>`,
    `<details><summary>Grader modules</summary><div class="scroll"><table><thead><tr><th>Module</th><th>SHA-256</th></tr></thead><tbody>${mods}</tbody></table></div></details>`,
  ].join("\n");
}

const STYLE = `:root{--bg:#fbfbf9;--fg:#1c1c1a;--muted:#5d5d58;--line:#dcdcd6;--panel:#f1f1ec;--accent:#2f5d50}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#e9e9e4;--muted:#a3a39c;--line:#3a3a36;--panel:#20201e;--accent:#8cc5b3}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:72rem;margin:0 auto;padding:2rem 1rem 4rem}h1{font-size:1.9rem;line-height:1.2;margin:0 0 .5rem}
h2{font-size:1.4rem;margin:2.5rem 0 .75rem;padding-top:1rem;border-top:1px solid var(--line)}h3{font-size:1.15rem;margin:1.75rem 0 .5rem}h4,h5,h6{font-size:1rem;margin:1.25rem 0 .4rem}
a{color:var(--accent)}code{font:.88em/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
pre{background:var(--panel);padding:.75rem;overflow-x:auto;border-radius:6px}pre code{overflow-wrap:normal}
.meta{color:var(--muted)}nav ul{display:flex;flex-wrap:wrap;gap:.25rem 1.25rem;padding:0;list-style:none}
.scroll{overflow-x:auto}table{border-collapse:collapse;margin:.75rem 0;font-size:.92rem}th,td{border:1px solid var(--line);padding:.35rem .55rem;text-align:left;vertical-align:top}
th{background:var(--panel)}.pending{background:var(--panel);border-left:4px solid var(--accent);padding:.75rem 1rem;border-radius:4px}
details{margin:.75rem 0}summary{cursor:pointer;color:var(--accent)}`;

/** The whole page. Deterministic: the same view gives the same bytes. */
export function renderPage(v: SiteView): string {
  const nav = [
    ["results", "Results"],
    ["task-set", "Task set"],
    ["grader", "Grader"],
    ...v.pages.map((p) => [p.id, p.file] as const),
  ]
    .map(([id, label]) => `<li><a href="#${id}">${escapeHtml(label as string)}</a></li>`)
    .join("");
  const pages = v.pages
    .map((p) => `<section id="${p.id}" class="doc">\n${p.html}\n</section>`)
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Myco false-completion benchmark</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>
<h1>Myco false-completion benchmark</h1>
<p class="meta">A static page built from commit <code>${escapeHtml(v.commit)}</code>. It runs no script and loads nothing else. There is no leaderboard.</p>
<nav><ul>${nav}</ul></nav>
</header>
<section id="results">
<h2>Results</h2>
${RESULTS_BEGIN}
${resultsSection(v)}
${RESULTS_END}
</section>
<section id="task-set">
<h2>Task set: ${escapeHtml(v.taskSet.version)}</h2>
${taskSetSection(v)}
</section>
<section id="grader">
<h2>Grader</h2>
${graderSection(v)}
</section>
<section id="methodology">
<h2>Methodology</h2>
<p>The public benchmark pages, rendered from <code>docs/benchmark/public/</code> at the same commit.</p>
</section>
${pages}
</main>
</body>
</html>
`;
}

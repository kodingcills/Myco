/**
 * The static false-completion site (#667, track G): built from a git commit, locally and in
 * CI only. No deploy, no hosting, no publish step; nothing is published before the M2-end
 * announcement.
 *
 * What the page shows, all read from the commit:
 *  - the fc-v1 task set, from its committed `tasks.jsonl`, checked against the published
 *    SHA-256 pin (`src/benchmark/published-tasks.ts`) before it is parsed;
 *  - the independent grader: its version and the SHA-256 of every module of the grader CLI's
 *    import closure (`graderClosure`, the release's own walk);
 *  - the methodology and grading protocol, rendered from `docs/benchmark/public/`;
 *  - the results table, filled ONLY from committed M2 evidence packs rechecked at build time
 *    (`./packs.ts`) whose rows pass the result rule (`./results.ts`). With none, the table says
 *    "No verified results yet" and shows no number.
 *
 * Fail closed: ANY finding (a pack that is not digest-pinned, fails its check or carries a
 * non-result marker or label, a refused row, a task set or grader the release walk refuses, a
 * leak in the output) refuses the whole build, lists every finding, and writes nothing. The
 * output is leak-scanned with the release's scan (`assertClean`: host paths, this machine's user
 * and host names, configured identity strings, secret-shaped strings). Every file is written
 * with mode 0644, whatever the umask.
 *
 * Same commit, same bytes: this module reads its data from `o.reader`'s commit, and the CLI
 * (`scripts/benchmark-site.ts`) runs it only from a clean checkout of that very commit
 * (`./checkout.ts`), so the rules it runs are that commit's too.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { GRADER_VERSION } from "../grade/grade.ts";
import { PUBLISHED_TASK_SETS, parsePublishedTasks } from "../published-tasks.ts";
import {
  assertClean,
  type BundleFile,
  type CommitReader,
  graderClosure,
  RELEASE_TASK_SET,
  ReleaseRefusal,
  type ScanOptions,
  sha256Hex,
} from "../release/package.ts";
import { assertFreshOut, destinationInside } from "../requests.ts";
import { collectPacks, type PackReport, validateRunsLive } from "./packs.ts";
import { escapeHtml, markdownToHtml, renderPage, type SitePage } from "./render.ts";
import {
  ADMITTED_TASK_SETS,
  type AdmittedTaskSet,
  rowRefusals,
  type SiteResultRow,
} from "./results.ts";

/** The grader CLI whose import closure the site digests. */
export const GRADER_CLI = "scripts/benchmark-grade.ts";
/**
 * Where a module of the grader CLI's closure may live: the CLI itself, the grader's own
 * directory and the schemas. Any other import (another script, a gate module) refuses the
 * build, which is what lets the page say the grader shares no code with the gate.
 */
export const SITE_GRADER_TREES: readonly string[] = [
  GRADER_CLI,
  "src/benchmark/grade/",
  "schemas/",
];
/**
 * The public pages rendered as the methodology, in page order: the release bundle's own three
 * (`RELEASE_REPO_FILES`). `reproduce-linux.md` is left out, as the release leaves it out: its
 * shell examples hold a temp-directory path the leak scan refuses. Links to it keep their label.
 */
export const PUBLIC_DIR = "docs/benchmark/public/";
export const PUBLIC_PAGES: readonly string[] = [
  "README.md",
  "task-set-card.md",
  "grading-protocol.md",
];
/** The files the build writes. */
export const SITE_FILES = {
  page: "index.html",
  results: "results.json",
  sums: "SHA256SUMS",
} as const;

export class SiteRefusal extends Error {
  constructor(readonly findings: readonly string[]) {
    super(`benchmark site refused: ${findings.length} finding(s)\n${findings.join("\n")}`);
    this.name = "SiteRefusal";
  }
}

export interface SiteOptions {
  /** The commit to build from (`gitReader`). */
  readonly reader: CommitReader;
  readonly outDir: string;
  /** TEST SEAM: the task-set allowlist. Production callers never pass it. */
  readonly admitted?: Readonly<Record<string, AdmittedTaskSet>>;
  /** validate-live over a pack's run directories (default: the M2 pack CLI's). */
  readonly validateRuns?: (runsDir: string, expect: number) => { ok: boolean; detail: string };
  readonly scan?: ScanOptions;
}

export interface SiteResult {
  readonly commit: string;
  readonly outDir: string;
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
  readonly packs: readonly PackReport[];
  readonly rows: number;
}

const pageId = (file: string) => `doc-${file.replace(/\.md$/, "")}`;

/**
 * In-site links for the public pages, and plain `https:` links; any other link (a repo path,
 * `javascript:`, `data:`, an href that would break out of the attribute) keeps its label only.
 */
export function siteLink(href: string, label: string): string {
  const [file, frag] = href.split("#", 2) as [string, string | undefined];
  if (PUBLIC_PAGES.includes(file)) return `<a href="#${pageId(file)}">${label}</a>`;
  if (file === "" && frag !== undefined) return label;
  if (/^https:\/\/[^\s"<>]+$/.test(href)) return `<a href="${escapeHtml(href)}">${label}</a>`;
  return label;
}

/** Everything the page needs, read and checked; throws `SiteRefusal` with every finding. */
function gather(o: SiteOptions) {
  const findings: string[] = [];
  const { reader } = o;

  const version = RELEASE_TASK_SET;
  const pub = PUBLISHED_TASK_SETS[version];
  let taskSet: {
    version: string;
    tasksSha256: string;
    tasks: ReturnType<typeof parsePublishedTasks>;
  } | null = null;
  try {
    if (pub === undefined) throw new Error(`task set ${version} is not published`);
    const bytes = reader.read(`${pub.bundle}/tasks.jsonl`);
    taskSet = {
      version,
      tasksSha256: sha256Hex(bytes),
      tasks: parsePublishedTasks(version, bytes),
    };
  } catch (e) {
    findings.push(`task set: ${(e as Error).message}`);
  }

  let modules: { path: string; sha256: string }[] = [];
  try {
    modules = graderClosure(reader, [GRADER_CLI], SITE_GRADER_TREES).map((path) => ({
      path,
      sha256: sha256Hex(reader.read(path)),
    }));
  } catch (e) {
    if (!(e instanceof ReleaseRefusal)) throw e;
    findings.push(...e.findings.map((f) => `grader: ${f}`));
  }
  const closureSha256 = sha256Hex(
    new TextEncoder().encode(modules.map((m) => `${m.sha256}  ${m.path}\n`).join("")),
  );
  const grader = { version: GRADER_VERSION, entry: GRADER_CLI, closureSha256, modules };

  const pages: SitePage[] = [];
  for (const file of PUBLIC_PAGES) {
    const path = `${PUBLIC_DIR}${file}`;
    if (reader.list(path).length !== 1) {
      findings.push(`${path}: missing from the commit`);
      continue;
    }
    const md = new TextDecoder().decode(reader.read(path));
    pages.push({ id: pageId(file), file, html: markdownToHtml(md, siteLink, 1) });
  }

  const collected = collectPacks(
    reader,
    { version: GRADER_VERSION, closureSha256 },
    o.validateRuns ?? validateRunsLive,
  );
  findings.push(...collected.refusals);
  const admitted = o.admitted ?? ADMITTED_TASK_SETS;
  for (const row of collected.rows) findings.push(...rowRefusals(row, admitted));

  if (findings.length > 0 || taskSet === null) throw new SiteRefusal(findings);
  return { taskSet, grader, pages, packs: collected.packs, rows: collected.rows, admitted };
}

/**
 * Builds the site from `o.reader`'s commit into `o.outDir` (absent, or an empty directory).
 * Throws `SiteRefusal` and writes nothing on any finding; `RequestBuildError` when `outDir`
 * is not fresh.
 */
export function buildSite(o: SiteOptions): SiteResult {
  const g = gather(o);
  const rows: readonly SiteResultRow[] = g.rows;
  const admittedTaskSets = Object.keys(g.admitted).sort();
  const page = renderPage({
    commit: o.reader.commit,
    taskSet: g.taskSet,
    grader: g.grader,
    packs: g.packs,
    admittedTaskSets,
    rows,
    pages: g.pages,
  });
  const results = {
    commit: o.reader.commit,
    taskSet: { version: g.taskSet.version, tasksSha256: g.taskSet.tasksSha256 },
    grader: { version: g.grader.version, closureSha256: g.grader.closureSha256 },
    admittedTaskSets,
    packs: g.packs,
    rows,
  };
  const enc = new TextEncoder();
  const files: BundleFile[] = [
    { path: SITE_FILES.page, bytes: enc.encode(page) },
    { path: SITE_FILES.results, bytes: enc.encode(`${JSON.stringify(results, null, 2)}\n`) },
  ];
  files.push({
    path: SITE_FILES.sums,
    bytes: enc.encode(files.map((f) => `${sha256Hex(f.bytes)}  ${f.path}\n`).join("")),
  });
  try {
    assertClean(files, o.scan ?? {});
  } catch (e) {
    if (e instanceof ReleaseRefusal) throw new SiteRefusal(e.findings.map((f) => `output: ${f}`));
    throw e;
  }
  assertFreshOut(o.outDir);
  mkdirSync(o.outDir, { recursive: true });
  for (const f of files) {
    const dest = destinationInside(o.outDir, f.path);
    writeFileSync(dest, f.bytes, { flag: "wx" });
    // The umask narrows the mode `writeFileSync` asks for; set it outright.
    chmodSync(dest, 0o644);
  }
  return {
    commit: o.reader.commit,
    outDir: o.outDir,
    files: files.map((f) => ({ path: f.path, sha256: sha256Hex(f.bytes) })),
    packs: g.packs,
    rows: rows.length,
  };
}

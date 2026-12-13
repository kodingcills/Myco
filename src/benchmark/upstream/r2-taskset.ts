/**
 * R2 task-set importer (R2 draft open item 4, #1308): derives the R2 candidate set, its
 * metadata-only exclusions, the primary set and the fallback set from a pinned OSWorld checkout,
 * by the rules the R2 pre-registration draft states
 * (`docs/benchmark/upstream/r2-public-prereg-draft-v1.json`, `taskSelection.candidateRule`,
 * `taskSelection.exclusionRule` and the task-metadata conditions of `taskSelection.fallbackRule`).
 *
 * Inputs, and nothing else: the license file (checked against the pin, as `importSubset` does),
 * `evaluation_examples/test_all.json` (its `multi_apps` list) and each listed task file under
 * `evaluation_examples/examples/multi_apps/`. From each task file it reads only `id`,
 * `related_apps`, `proxy`, `config`, `evaluator` and `instruction`, never `source` (a citation
 * the harness never fetches). `taskFileSha256` is the SHA-256 of the file's raw bytes.
 *
 * It never reads an outcome, a gate spec or a run. It decides nothing beyond the stated rules:
 * the R2 draft, not this module, is the record, and a test compares the two.
 *
 * Pure: reads through an `UpstreamReader`.
 */
import { ImportError, sha256Hex, type UpstreamPin, type UpstreamReader } from "./import.ts";

/**
 * The pinned git-object snapshot the R2 task-set test derives from offline (built and checked by
 * scripts/r2-taskset-snapshot.ts; read through ./git-snapshot.ts).
 */
export const R2_SNAPSHOT_PATH = "benchmark/upstream/r2-taskset/osworld-0ad41bee-r2-inputs.json.gz";

export const R2_DOMAIN = "multi_apps";
export const R2_EXAMPLES_ROOT = "evaluation_examples";

/** In precedence order (exclusionRule.precedence). */
export const R2_EXCLUSION_REASONS = [
  "SETUP_NEEDS_CREDENTIALS",
  "NEEDS_SOCAT",
  "NEEDS_PROXY",
  "NEEDS_LIVE_SITE",
] as const;
export type R2ExclusionReason = (typeof R2_EXCLUSION_REASONS)[number];

/**
 * related_apps normalisation (candidateRule): lower-case, runs of '_' and whitespace to one space.
 * Nothing else (no trim): the draft states nothing else.
 */
export const normaliseApp = (a: string) => a.toLowerCase().replace(/[_\s]+/g, " ");
export const LIBREOFFICE_APP = /libreoffice|\bcalc\b|writer|impress/;

/** Config step types that need Google account credentials (SETUP_NEEDS_CREDENTIALS). */
const CREDENTIAL_STEPS = new Set(["googledrive", "login"]);
/**
 * Commands that install packages from a live repository (NEEDS_LIVE_SITE: "apt-get, apt or pip
 * install"): the program word `apt-get`, `apt` or `pip` (whole), then `install` (whole), then its
 * arguments up to the end of that shell command (`&&`, `||`, `;`, `|` or a newline). Only an
 * install triggers it, as the draft states; an `apt-get update` or `apt update` is no trigger, and
 * is read only so a reason text may name it.
 *
 * Open reading, for the freeze step: whether `pip3 install x` or `apt-get -y install x` are "apt-get,
 * apt or pip install" the draft's wording does not settle. This reading does not match them; no
 * test asserts either way, and no task at the pin has either form, so the derived set is the same
 * under both readings.
 */
const LIVE_INSTALL = /(?<![\w-])(apt-get|apt|pip)\s+install(?![\w-])([^&|;\n]*)/g;
const APT_UPDATE = /(?<![\w-])(apt-get|apt)\s+update(?![\w-])/g;
const URL_RE = /https?:\/\/[^\s"'<>\\)\]]+/g;
const ALLOWED_HOST = "huggingface.co";

/** The metadata behind each exclusion reason, so a reader can check the stated reason text. */
export interface R2ExclusionEvidence {
  /** Config step types needing credentials, sorted, unique. */
  readonly credentialSteps: readonly string[];
  /** Where a command runs socat: "config" and/or "postconfig". */
  readonly socatIn: readonly string[];
  readonly proxy: boolean;
  /** Hosts other than huggingface.co, by where they appear, each sorted, unique. */
  readonly liveHosts: {
    readonly config: readonly string[];
    readonly evaluator: readonly string[];
    readonly instruction: readonly string[];
  };
  /**
   * Live-repository install commands in the config, in order, each with its arguments and with
   * runs of whitespace as one space (e.g. "apt-get install sysstat").
   */
  readonly liveInstalls: readonly string[];
  /** `apt-get update` / `apt update` commands in the config, in order (no trigger; see above). */
  readonly aptUpdates: readonly string[];
  readonly chromeInRelatedApps: boolean;
}

export interface R2Candidate {
  readonly taskId: string;
  readonly taskFile: string;
  readonly taskFileSha256: string;
  readonly relatedApps: readonly string[];
  /** Reasons that apply, in precedence order; empty means the task is in the primary set. */
  readonly excluded: readonly R2ExclusionReason[];
  readonly evidence: R2ExclusionEvidence;
}

export interface R2TaskSet {
  readonly upstream: { readonly repo: string; readonly commit: string };
  /** Every candidate, sorted by task id. */
  readonly candidates: readonly R2Candidate[];
  /** Primary-set task ids (candidates with no exclusion reason), sorted. */
  readonly primary: readonly string[];
  /**
   * Candidate ids that meet the fallbackRule's metadata conditions, before exclusion, sorted. The
   * fallback set after exclusion is these ids that are also in `primary`.
   */
  readonly fallback: readonly string[];
}

/**
 * fallbackRule, as the draft states it: every related_apps entry, normalised, matches this; the
 * config has no launch step and no command naming one of FALLBACK_PROGRAMS; every config open
 * step opens a file with one of FALLBACK_OPEN_TYPES (the types the draft lists as the image's
 * mimeapps.list mapping to LibreOffice). Task metadata only.
 */
export const FALLBACK_APP = /^(libreoffice( (calc|writer|impress))?|calc|writer|impress)$/;
export const FALLBACK_PROGRAMS = [
  "nautilus",
  "gnome-terminal",
  "google-chrome",
  "socat",
  "vlc",
  "code",
  "thunderbird",
  "gimp",
] as const;
export const FALLBACK_OPEN_TYPES = [".xlsx", ".ods", ".docx", ".odt", ".pptx", ".odp"] as const;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAMES_PROGRAM = new RegExp(
  `(?<![\\w-])(${FALLBACK_PROGRAMS.map(escapeRe).join("|")})(?![\\w-])`,
);

/** Does one task file's metadata meet the fallbackRule's conditions? */
export function meetsFallbackRule(task: Record<string, unknown>): boolean {
  const apps = asList(task.related_apps);
  if (apps.length === 0) return false;
  if (!apps.every((a) => typeof a === "string" && FALLBACK_APP.test(normaliseApp(a)))) return false;
  for (const step of asList(task.config)) {
    if (!isObject(step)) return false;
    if (step.type === "launch") return false;
    if (NAMES_PROGRAM.test(commandText(step))) return false;
    if (step.type === "open") {
      const path = isObject(step.parameters) ? step.parameters.path : undefined;
      if (typeof path !== "string") return false;
      const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
      const dot = base.lastIndexOf(".");
      const type = dot > 0 ? base.slice(dot) : "";
      if (!(FALLBACK_OPEN_TYPES as readonly string[]).includes(type)) return false;
    }
  }
  return true;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function asList(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function readJson(reader: UpstreamReader, rel: string): unknown {
  // A reader failure (e.g. a snapshot object that does not verify) propagates as itself.
  const bytes = reader.readFile(rel);
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new ImportError(`UNREADABLE_JSON ${rel}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The command a launch, command or execute step runs, as one string ("" if none). */
function commandText(step: unknown): string {
  if (!isObject(step) || !isObject(step.parameters)) return "";
  const cmd = step.parameters.command;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(cmd)) return cmd.filter((c) => typeof c === "string").join(" ");
  return "";
}

function hostsIn(text: string): string[] {
  const hosts = new Set<string>();
  for (const m of text.matchAll(URL_RE)) {
    let host: string;
    try {
      host = new URL(m[0]).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (host !== ALLOWED_HOST) hosts.add(host);
  }
  return [...hosts].sort();
}

/** The exclusion evidence for one task file's metadata. */
export function exclusionEvidence(task: Record<string, unknown>): R2ExclusionEvidence {
  const config = asList(task.config);
  const evaluator = isObject(task.evaluator) ? task.evaluator : {};
  const postconfig = asList(evaluator.postconfig);
  const stepType = (s: unknown) => (isObject(s) && typeof s.type === "string" ? s.type : "");
  const credentialSteps = [
    ...new Set(config.map(stepType).filter((t) => CREDENTIAL_STEPS.has(t))),
  ].sort();
  const runsSocat = (steps: unknown[]) => steps.some((s) => /\bsocat\b/.test(commandText(s)));
  const socatIn = [
    ...(runsSocat(config) ? ["config"] : []),
    ...(runsSocat(postconfig) ? ["postconfig"] : []),
  ];
  const liveInstalls: string[] = [];
  const aptUpdates: string[] = [];
  for (const s of config) {
    const cmd = commandText(s);
    for (const m of cmd.matchAll(LIVE_INSTALL))
      liveInstalls.push(`${m[1]} install ${m[2] as string}`.replace(/\s+/g, " ").trim());
    for (const m of cmd.matchAll(APT_UPDATE)) aptUpdates.push(`${m[1]} update`);
  }
  const apps = asList(task.related_apps).filter((a): a is string => typeof a === "string");
  return {
    credentialSteps,
    socatIn,
    proxy: task.proxy === true,
    liveHosts: {
      config: hostsIn(JSON.stringify(config)),
      evaluator: hostsIn(JSON.stringify(evaluator)),
      instruction: hostsIn(typeof task.instruction === "string" ? task.instruction : ""),
    },
    liveInstalls,
    aptUpdates,
    chromeInRelatedApps: apps.some((a) => normaliseApp(a) === "chrome"),
  };
}

/** The reasons that apply, in precedence order. */
export function exclusionReasons(e: R2ExclusionEvidence): R2ExclusionReason[] {
  const applies: Record<R2ExclusionReason, boolean> = {
    SETUP_NEEDS_CREDENTIALS: e.credentialSteps.length > 0,
    NEEDS_SOCAT: e.socatIn.length > 0,
    NEEDS_PROXY: e.proxy,
    NEEDS_LIVE_SITE:
      e.liveHosts.config.length > 0 ||
      e.liveHosts.evaluator.length > 0 ||
      e.liveHosts.instruction.length > 0 ||
      e.liveInstalls.length > 0 ||
      e.chromeInRelatedApps,
  };
  return R2_EXCLUSION_REASONS.filter((r) => applies[r]);
}

/**
 * Does a recorded reason text state what the metadata shows? Checks only what the text claims
 * that the metadata decides: the credential steps, where socat runs, proxy, the live hosts (every
 * host the text names is one the metadata has, and the reverse), the install commands, and
 * whether chrome is in related_apps.
 *
 * A NEEDS_LIVE_SITE text is clauses joined by "; ", each at most once and each one of:
 * "host <h>" or "hosts <h>, <h>" (with " in the instruction" when the hosts appear only there),
 * "config runs <part> and <part> …", "chrome in related_apps". Each part of "config runs" is one
 * install command with its arguments, or an `apt-get update` / `apt update` the config runs; the
 * install commands stated must be exactly the ones derived, in order. Free words are allowed only
 * as one parenthesised note at the end (the test pins the notes by exact text). Any other clause
 * or part (a negation, an extra claim, a repeated clause) is "unreadable clause".
 */
export function reasonTextProblems(
  reason: R2ExclusionReason,
  text: string,
  e: R2ExclusionEvidence,
): string[] {
  const p: string[] = [];
  switch (reason) {
    case "SETUP_NEEDS_CREDENTIALS":
      if (text !== `config steps ${e.credentialSteps.join(", ")}`) p.push("credential steps");
      break;
    case "NEEDS_SOCAT":
      if (text !== `socat in ${e.socatIn.join(" and ")}`) p.push("socat location");
      break;
    case "NEEDS_PROXY":
      if (text !== "proxy: true") p.push("proxy");
      break;
    case "NEEDS_LIVE_SITE": {
      const body = /^(.*?)(?: \([^()]*\))?$/.exec(text)?.[1] ?? text;
      let hostClause: { word: string; hosts: string[]; inInstruction: boolean } | undefined;
      let runs: string | undefined;
      let chrome = false;
      let unreadable = false;
      for (const clause of body.split("; ")) {
        const h = /^(hosts?) (\S.*?)( in the instruction)?$/.exec(clause);
        const r = /^config runs (\S.*)$/.exec(clause);
        if (h !== null && hostClause === undefined)
          hostClause = {
            word: h[1] as string,
            hosts: (h[2] as string).split(", "),
            inInstruction: h[3] !== undefined,
          };
        else if (r !== null && runs === undefined) runs = r[1] as string;
        else if (clause === "chrome in related_apps" && !chrome) chrome = true;
        else unreadable = true;
      }
      const statedInstalls: string[] = [];
      let updates = true;
      for (const part of runs === undefined ? [] : runs.split(" and ")) {
        if (/^(apt-get|apt) update$/.test(part)) updates &&= e.aptUpdates.includes(part);
        else if (/^(apt-get|apt|pip) install \S/.test(part)) statedInstalls.push(part);
        else unreadable = true;
      }
      if (unreadable) p.push("unreadable clause");
      const { config, evaluator, instruction } = e.liveHosts;
      const hosts = [...new Set([...config, ...evaluator, ...instruction])].sort();
      const stated = hostClause?.hosts ?? [];
      if (
        JSON.stringify(stated) !== JSON.stringify(hosts) ||
        (hostClause !== undefined && hostClause.word !== (hosts.length === 1 ? "host" : "hosts"))
      )
        p.push("hosts");
      const instructionOnly = instruction.length > 0 && config.length + evaluator.length === 0;
      if ((hostClause?.inInstruction ?? false) !== instructionOnly) p.push("host location");
      if (chrome !== e.chromeInRelatedApps) p.push("chrome");
      if (JSON.stringify(statedInstalls) !== JSON.stringify(e.liveInstalls)) p.push("installs");
      if (!updates) p.push("updates");
      break;
    }
  }
  return p;
}

const sortedJson = (xs: readonly string[]) => JSON.stringify([...xs].sort());

/**
 * Every difference between a derived R2 task set and the R2 draft's record of it
 * (`taskSelection`): added, removed or reordered tasks; a changed task file, hash or
 * related_apps; a changed exclusion (added, dropped, reasons, first reason, or a reason text that
 * is not a string or does not state the metadata); a changed primary or fallback membership; and
 * counts, including the numbers `exclusionRule.counts.statement` restates, the fallback counts,
 * the three fallback ids and hashes `fallbackRule.derivation` restates, and the counts
 * `primaryRule.requires`, `provenance` and `disjointFromR1` restate, that no longer restate the
 * derived sets. Empty means the draft
 * is exactly what the pinned importer derives. Fails closed: a missing, empty or malformed
 * record is a difference, never a pass.
 */
export function r2DraftDrift(derived: R2TaskSet, draft: unknown): string[] {
  const p: string[] = [];
  if (!isObject(draft)) return ["DRAFT_NOT_AN_OBJECT"];
  const sel = draft.taskSelection;
  if (!isObject(sel)) return ["NO_TASK_SELECTION"];
  const up = sel.upstream;
  if (!isObject(up) || up.commit !== derived.upstream.commit || up.repo !== derived.upstream.repo)
    p.push("UPSTREAM_PIN_DIFFERS");
  const tasks = sel.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return [...p, "NO_TASKS"];
  const rule = sel.exclusionRule;
  if (!isObject(rule) || !Array.isArray(rule.exclusions)) return [...p, "NO_EXCLUSIONS"];

  const byId = new Map(derived.candidates.map((c) => [c.taskId, c]));
  const primarySet = new Set(derived.primary);
  const fallbackAfter = new Set(derived.fallback.filter((id) => primarySet.has(id)));
  const recorded = new Map<string, Record<string, unknown>>();
  for (const t of tasks) {
    if (!isObject(t) || typeof t.taskId !== "string") {
      p.push("MALFORMED_TASK");
      continue;
    }
    if (recorded.has(t.taskId)) p.push(`DUPLICATE_TASK ${t.taskId}`);
    recorded.set(t.taskId, t);
  }
  for (const id of recorded.keys()) if (!byId.has(id)) p.push(`TASK_NOT_DERIVED ${id}`);
  for (const id of byId.keys()) if (!recorded.has(id)) p.push(`TASK_NOT_RECORDED ${id}`);
  const order = tasks.map((t) => (isObject(t) ? t.taskId : undefined));
  if (JSON.stringify(order) !== JSON.stringify(derived.candidates.map((c) => c.taskId)))
    p.push("TASK_ORDER_DIFFERS");
  for (const [id, t] of recorded) {
    const c = byId.get(id);
    if (c === undefined) continue;
    if (t.taskFile !== c.taskFile) p.push(`TASK_FILE_DIFFERS ${id}`);
    if (t.taskFileSha256 !== c.taskFileSha256) p.push(`HASH_DIFFERS ${id}`);
    if (JSON.stringify(t.relatedApps) !== JSON.stringify(c.relatedApps))
      p.push(`RELATED_APPS_DIFFER ${id}`);
    if (!Array.isArray(t.excluded) || sortedJson(t.excluded as string[]) !== sortedJson(c.excluded))
      p.push(`EXCLUDED_DIFFERS ${id}`);
    if (t.inPrimarySet !== (c.excluded.length === 0)) p.push(`PRIMARY_MEMBERSHIP_DIFFERS ${id}`);
    if (t.inFallbackSet !== fallbackAfter.has(id)) p.push(`FALLBACK_MEMBERSHIP_DIFFERS ${id}`);
  }

  const exclusions = new Map<string, Record<string, unknown>>();
  for (const e of rule.exclusions) {
    if (!isObject(e) || typeof e.taskId !== "string" || !isObject(e.reasons)) {
      p.push("MALFORMED_EXCLUSION");
      continue;
    }
    if (exclusions.has(e.taskId)) p.push(`DUPLICATE_EXCLUSION ${e.taskId}`);
    exclusions.set(e.taskId, e);
  }
  for (const c of derived.candidates) {
    const e = exclusions.get(c.taskId);
    if (c.excluded.length === 0) {
      if (e !== undefined) p.push(`EXCLUSION_NOT_DERIVED ${c.taskId}`);
      continue;
    }
    if (e === undefined) {
      p.push(`EXCLUSION_NOT_RECORDED ${c.taskId}`);
      continue;
    }
    if (e.firstReason !== c.excluded[0]) p.push(`FIRST_REASON_DIFFERS ${c.taskId}`);
    const reasons = e.reasons as Record<string, unknown>;
    if (sortedJson(Object.keys(reasons)) !== sortedJson(c.excluded))
      p.push(`REASONS_DIFFER ${c.taskId}`);
    for (const r of c.excluded) {
      // A missing reason is REASONS_DIFFER above; a present one must be a string.
      if (!Object.hasOwn(reasons, r)) continue;
      const text = reasons[r];
      if (typeof text !== "string") {
        p.push(`REASON_TEXT_NOT_A_STRING ${c.taskId} ${r}`);
        continue;
      }
      for (const what of reasonTextProblems(r, text, c.evidence))
        p.push(`REASON_TEXT_DIFFERS ${c.taskId} ${r}: ${what}`);
    }
  }
  for (const id of exclusions.keys()) if (!byId.has(id)) p.push(`EXCLUSION_NOT_A_CANDIDATE ${id}`);

  const excluded = derived.candidates.filter((c) => c.excluded.length > 0);
  const count = (f: (c: R2Candidate) => boolean) => excluded.filter(f).length;
  const want = {
    candidates: derived.candidates.length,
    excluded: excluded.length,
    primaryAfterExclusion: derived.primary.length,
    byFirstReason: Object.fromEntries(
      R2_EXCLUSION_REASONS.map((r) => [r, count((c) => c.excluded[0] === r)]),
    ),
    byAnyReason: Object.fromEntries(
      R2_EXCLUSION_REASONS.map((r) => [r, count((c) => c.excluded.includes(r))]),
    ),
    fallbackBeforeExclusion: derived.fallback.length,
    fallbackAfterExclusion: fallbackAfter.size,
  };
  const counts = isObject(rule.counts) ? rule.counts : {};
  for (const [k, v] of Object.entries(want))
    if (!sameCount(counts[k], v)) p.push(`COUNT_DIFFERS exclusionRule.${k}`);
  for (const what of countsStatementProblems(counts.statement, want))
    p.push(`STATEMENT_DIFFERS exclusionRule.counts.statement: ${what}`);
  const cand = isObject(sel.candidateRule) ? sel.candidateRule : {};
  if (cand.count !== want.candidates) p.push("COUNT_DIFFERS candidateRule.count");
  const prim = isObject(sel.primaryRule) ? sel.primaryRule : {};
  if (prim.count !== want.primaryAfterExclusion) p.push("COUNT_DIFFERS primaryRule.count");
  if (prim.countBeforeExclusion !== want.candidates)
    p.push("COUNT_DIFFERS primaryRule.countBeforeExclusion");
  const fb = isObject(sel.fallbackRule) ? sel.fallbackRule : {};
  if (fb.count !== want.fallbackAfterExclusion) p.push("COUNT_DIFFERS fallbackRule.count");
  if (fb.countBeforeExclusion !== want.fallbackBeforeExclusion)
    p.push("COUNT_DIFFERS fallbackRule.countBeforeExclusion");
  p.push(...fallbackDerivationProblems(fb.derivation, derived));
  p.push(...restatedCountProblems(sel, want.candidates, want.primaryAfterExclusion));
  return p;
}

/**
 * A recorded count equals the derived one: a number exactly, or a by-reason object with exactly
 * the derived keys, each with exactly the derived number (the draft states no key order).
 */
function sameCount(recorded: unknown, want: number | Record<string, number>): boolean {
  if (typeof want === "number") return recorded === want;
  if (!isObject(recorded)) return false;
  return (
    sortedJson(Object.keys(recorded)) === sortedJson(Object.keys(want)) &&
    Object.entries(want).every(([k, v]) => recorded[k] === v)
  );
}

/**
 * Three free-text fields of `taskSelection` restate a derived count, each exactly once:
 * `primaryRule.requires` ("these <primary> tasks'"), `provenance` ("The <candidates> candidate
 * ids ") and `disjointFromR1` ("<n> of the <candidates> candidate ids "). Each must restate the
 * derived number; a missing, repeated or unreadable restatement is drift. The rest of those
 * texts is not derived here.
 */
function restatedCountProblems(
  sel: Record<string, unknown>,
  candidates: number,
  primary: number,
): string[] {
  const prim = isObject(sel.primaryRule) ? sel.primaryRule : {};
  const fields: [string, unknown, RegExp, number][] = [
    ["primaryRule.requires", prim.requires, /\bthese (\d+) tasks'/g, primary],
    ["provenance", sel.provenance, /\bThe (\d+) candidate ids /g, candidates],
    ["disjointFromR1", sel.disjointFromR1, /\b\d+ of the (\d+) candidate ids /g, candidates],
  ];
  const p: string[] = [];
  for (const [name, value, re, want] of fields) {
    const found = typeof value === "string" ? [...value.matchAll(re)] : [];
    if (found.length !== 1) p.push(`RESTATED_COUNT_UNREADABLE ${name}`);
    else if (Number((found[0] as RegExpMatchArray)[1]) !== want)
      p.push(`RESTATED_COUNT_DIFFERS ${name}`);
  }
  return p;
}

/**
 * `fallbackRule.derivation` restates the fallback tasks (before exclusion) with their task-file
 * hashes: "Remaining: <id8> (taskFileSha256 <hash>), <id8> (<hash>), …." Those pairs must be the
 * derived ones, in id order. Its round-1 part (which of the round-1 rule's tasks drop, and why)
 * restates a rule this draft no longer states and is out of item 4's scope, as is
 * `fallbackRule.roundOneCount`.
 */
function fallbackDerivationProblems(derivation: unknown, derived: R2TaskSet): string[] {
  const unreadable = ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"];
  if (typeof derivation !== "string") return unreadable;
  const m = /(?:^|\. )Remaining: (.*?)\.(?: |$)/s.exec(derivation);
  if (m === null) return unreadable;
  const stated: string[] = [];
  for (const [i, entry] of (m[1] as string).split(", ").entries()) {
    const e = new RegExp(
      `^([0-9a-f]{8}) \\(${i === 0 ? "taskFileSha256 " : ""}([0-9a-f]{64})\\)$`,
    ).exec(entry);
    if (e === null) return unreadable;
    stated.push(`${e[1]} ${e[2]}`);
  }
  const hash = new Map(derived.candidates.map((c) => [c.taskId, c.taskFileSha256]));
  const want = derived.fallback.map((id) => `${id.slice(0, 8)} ${hash.get(id)}`);
  return JSON.stringify(stated) === JSON.stringify(want)
    ? []
    : ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"];
}

/**
 * Does `exclusionRule.counts.statement` restate the derived counts? It must open with
 * "Primary: <candidates> candidates before, <primary> after (-<n> <REASON>, …, by first reason)."
 * listing every reason with a non-zero first-reason count, in precedence order, then directly
 * "Fallback: the narrowed rule gives <n> tasks, and exclusion removes <none|n> of them
 * (<before> before, <after> after)." (none for zero, as the record writes it; n is never 0). Its later sentences, on the round-1 fallback, restate history
 * from a rule this draft no longer states; they are not derived here (out of item 4's scope), and
 * the test pins them by exact text.
 */
export function countsStatementProblems(
  statement: unknown,
  want: {
    readonly candidates: number;
    readonly primaryAfterExclusion: number;
    readonly byFirstReason: Record<string, number>;
    readonly fallbackBeforeExclusion: number;
    readonly fallbackAfterExclusion: number;
  },
): string[] {
  if (typeof statement !== "string") return ["not a string"];
  const p: string[] = [];
  const prim =
    /^Primary: (\d+) candidates before, (\d+) after \(([^()]*), by first reason\)\. /.exec(
      statement,
    );
  if (prim === null) p.push("primary sentence unreadable");
  else {
    if (Number(prim[1]) !== want.candidates) p.push("primary before");
    if (Number(prim[2]) !== want.primaryAfterExclusion) p.push("primary after");
    const listed = (prim[3] as string).split(", ");
    const expected = R2_EXCLUSION_REASONS.filter((r) => (want.byFirstReason[r] ?? 0) > 0).map(
      (r) => `-${want.byFirstReason[r]} ${r}`,
    );
    if (JSON.stringify(listed) !== JSON.stringify(expected)) p.push("by first reason");
  }
  // The fallback sentence follows the primary sentence directly; if that is unreadable, it is
  // looked for as any sentence.
  const fallbackSentence =
    "Fallback: the narrowed rule gives (\\d+) tasks?, and exclusion removes (none|[1-9]\\d*) of them \\((\\d+) before, (\\d+) after\\)\\.";
  const fb =
    prim === null
      ? new RegExp(`(?:^|\\. )${fallbackSentence}`).exec(statement)
      : new RegExp(`^${fallbackSentence}`).exec(statement.slice(prim[0].length));
  if (fb === null) p.push("fallback sentence unreadable");
  else {
    const removed = fb[2] === "none" ? 0 : Number(fb[2]);
    if (Number(fb[1]) !== want.fallbackBeforeExclusion) p.push("fallback gives");
    if (removed !== want.fallbackBeforeExclusion - want.fallbackAfterExclusion)
      p.push("fallback removes");
    if (Number(fb[3]) !== want.fallbackBeforeExclusion) p.push("fallback before");
    if (Number(fb[4]) !== want.fallbackAfterExclusion) p.push("fallback after");
  }
  return p;
}

/**
 * Derive the R2 task set from a checkout at `pin`. Fails closed (ImportError) on a changed
 * license, a missing or malformed listing, a bad or duplicate id, a missing or unreadable task
 * file, or a task file whose id does not match.
 */
export function deriveR2TaskSet(reader: UpstreamReader, pin: UpstreamPin): R2TaskSet {
  if (sha256Hex(reader.readFile(pin.licenseFile)) !== pin.licenseSha256)
    throw new ImportError("LICENSE_CHANGED");
  const listed = readJson(reader, `${R2_EXAMPLES_ROOT}/test_all.json`);
  if (!isObject(listed)) throw new ImportError("TEST_ALL_NOT_AN_OBJECT");
  const ids = listed[R2_DOMAIN];
  if (!Array.isArray(ids) || ids.length === 0)
    throw new ImportError(`DOMAIN_NOT_LISTED ${R2_DOMAIN}`);
  const seen = new Set<string>();
  const candidates: R2Candidate[] = [];
  const fallback: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id))
      throw new ImportError(`BAD_TASK_ID ${R2_DOMAIN}`);
    if (seen.has(id)) throw new ImportError(`DUPLICATE_TASK_ID ${id}`);
    seen.add(id);
    const taskFile = `${R2_EXAMPLES_ROOT}/examples/${R2_DOMAIN}/${id}.json`;
    if (!reader.exists(taskFile)) throw new ImportError(`TASK_FILE_MISSING ${taskFile}`);
    const raw = reader.readFile(taskFile);
    const task = readJson(reader, taskFile);
    if (!isObject(task) || task.id !== id) throw new ImportError(`TASK_ID_MISMATCH ${taskFile}`);
    if (!Array.isArray(task.related_apps)) throw new ImportError(`NO_RELATED_APPS ${taskFile}`);
    const relatedApps = task.related_apps.filter((a): a is string => typeof a === "string");
    if (!relatedApps.some((a) => LIBREOFFICE_APP.test(normaliseApp(a)))) continue;
    const evidence = exclusionEvidence(task);
    if (meetsFallbackRule(task)) fallback.push(id);
    candidates.push({
      taskId: id,
      taskFile,
      taskFileSha256: sha256Hex(raw),
      relatedApps,
      excluded: exclusionReasons(evidence),
      evidence,
    });
  }
  candidates.sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  return {
    upstream: { repo: pin.repo, commit: pin.commit },
    candidates,
    primary: candidates.filter((c) => c.excluded.length === 0).map((c) => c.taskId),
    fallback: fallback.sort(),
  };
}

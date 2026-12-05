/**
 * Track P pre-registration p-v2 (draft, GitHub #858): the OSWorld `multi_apps` LibreOffice
 * subset, its per-task placement (fleet or VM), asset licence record and the per-step
 * checkpoint oracles the gate still needs.
 *
 * Two inputs, both committed under `docs/product/capability-prereg/p-v2/`:
 *  - `upstream-snapshot.json`: facts read from OSWorld at pin `0ad41bee` for EVERY task id that
 *    `evaluation_examples/test_all.json` lists under `multi_apps` (101 ids), in that file's
 *    order: each task config's path and SHA-256, its raw `related_apps`, its config step types
 *    and launched programs, the URL sources it names, its evaluator getter types and
 *    functions. `extractSnapshot` builds it from a local checkout (filesystem only, no
 *    network); the snapshot records the SHA-256 of `test_all.json` and of `LICENSE`.
 *    Snapshot schema `/2` (this extractor) records every http(s) URL in any string of the task
 *    config, so a gold file named by a `cloud_file` getter's `path` is included (a
 *    `cache_file` getter's `path` is a relative cache path, not a URL: see `GOLD_FILE_GETTERS`).
 *    A `/1` snapshot (the earlier extractor) read only members named `url` and so misses those
 *    gold files: `buildManifest` marks its source lists incomplete and never records "none"
 *    from it (fail closed).
 *  - `tasks.json`: `buildManifest(snapshot)`, the selected tasks. It is never edited by hand;
 *    the test rebuilds it from the snapshot and requires byte equality.
 *
 * Selection rule (stated once, here and in the pre-registration): a `multi_apps` id is
 * selected iff its `related_apps`, each entry trimmed, lower-cased and mapped through
 * `LIBREOFFICE_ALIASES`, names at least one LibreOffice app. Nothing else is looked at: no
 * task is dropped for difficulty, feasibility, evaluator, the other apps it needs, its assets
 * or its placement. The exclusion list is empty.
 *
 * Placement rule (fail closed): `fleet` iff every related app is a LibreOffice app, every
 * config step type is in `FLEET_STEP_TYPES`, every launched program is in
 * `FLEET_PROGRAMS` (a shell or interpreter is never: its script is not read), and every
 * evaluator getter is in `FLEET_GETTERS`. Anything else, including anything unknown, is
 * `vm`, with one reason code per cause. The fleet image is #741's (LibreOffice calc, writer
 * and impress on openbox; no terminal, file manager, browser or mail client).
 *
 * This module imports nothing from the gate or the grader.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "./cross-app-prereg.ts";

/** What `extractSnapshot` writes: every URL in any string of the task config. */
export const P_V2_SNAPSHOT_SCHEMA = "myco.p-v2.upstream-snapshot/2" as const;
/** The earlier extractor's schema: only members named `url` were read (gold files missed). */
export const P_V2_SNAPSHOT_SCHEMA_V1 = "myco.p-v2.upstream-snapshot/1" as const;
export type SnapshotSchema = typeof P_V2_SNAPSHOT_SCHEMA | typeof P_V2_SNAPSHOT_SCHEMA_V1;
export const P_V2_MANIFEST_SCHEMA = "myco.p-v2.tasks/1" as const;
export const P_V2_TASK_SET = "osworld-multi-apps-lo-v1" as const;
export const P_V2_DIR = "docs/product/capability-prereg/p-v2";
export const P_V2_SNAPSHOT_PATH = `${P_V2_DIR}/upstream-snapshot.json`;
export const P_V2_MANIFEST_PATH = `${P_V2_DIR}/tasks.json`;

export const OSWORLD_REPO = "https://github.com/xlang-ai/OSWorld";
export const OSWORLD_COMMIT = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
export const OSWORLD_LICENSE = "Apache-2.0";
/** SHA-256 of OSWorld's LICENSE at the pin (the value #741 pins too). */
export const OSWORLD_LICENSE_SHA256 =
  "a8d1d88a0f9cce3cdbff73b03a80dc5e5d69e3ba2443946c268815a550c9e0ec";
export const TEST_ALL_PATH = "evaluation_examples/test_all.json";
export const MULTI_APPS = "multi_apps";

export const SELECTION_RULE =
  "Every task id that evaluation_examples/test_all.json lists under multi_apps at OSWorld 0ad41bee56565efe7bb3c3a5ebc67590a1b8276f whose task config's related_apps, each entry trimmed, lower-cased and mapped through the alias table (libreoffice_calc|calc -> calc, libreoffice_writer|writer -> writer, libreoffice_impress|impress -> impress, libreoffice -> unspecified), names at least one LibreOffice app. Nothing else is looked at: no task is dropped for difficulty, feasibility, evaluator, the other apps it needs, its assets or its placement. The exclusion list is empty; any entry must be decided before any run, with a reason code, never for difficulty or outcome.";

/** Raw `related_apps` entry (trimmed, lower-cased) -> LibreOffice app. */
export const LIBREOFFICE_ALIASES: Readonly<Record<string, string>> = {
  libreoffice_calc: "calc",
  calc: "calc",
  libreoffice_writer: "writer",
  writer: "writer",
  libreoffice_impress: "impress",
  impress: "impress",
  libreoffice: "unspecified",
};

/** Config step types the fleet supports without reading any script. */
export const FLEET_STEP_TYPES: ReadonlySet<string> = new Set([
  "download",
  "open",
  "sleep",
  "activate_window",
  "launch",
  "execute",
  "command",
]);
/** Programs a fleet step may launch (first token of the command). */
export const FLEET_PROGRAMS: ReadonlySet<string> = new Set([
  "libreoffice",
  "soffice",
  "mkdir",
  "touch",
  "echo",
]);
/** Evaluator getters that read a file (from the desktop or the task's cloud copy) or a rule. */
export const FLEET_GETTERS: ReadonlySet<string> = new Set([
  "vm_file",
  "cloud_file",
  "cache_file",
  "local_file",
  "content_from_vm_file",
  "rule",
]);

const LAUNCH_STEPS: ReadonlySet<string> = new Set(["launch", "execute", "command"]);

export interface UpstreamTaskFacts {
  readonly taskId: string;
  readonly taskFile: string;
  readonly taskFileSha256: string;
  /** `related_apps` exactly as upstream writes it ([] when absent or not a list). */
  readonly relatedApps: readonly string[];
  /** Distinct config step types, sorted. */
  readonly configStepTypes: readonly string[];
  /** Distinct programs launched by launch/execute/command steps (first token), sorted. */
  readonly launchedPrograms: readonly string[];
  /**
   * Distinct URL sources (host plus up to 3 path segments). Schema `/2`: every http(s) URL in
   * any string of the task config, gold files (a `cloud_file` getter's `path`) included.
   * Schema `/1`: only members named `url`, so gold-file URLs are missing.
   */
  readonly urlSources: readonly string[];
  /** Distinct evaluator getter types (result and expected), sorted. */
  readonly getterTypes: readonly string[];
  /** Evaluator functions in upstream's order. */
  readonly evaluatorFuncs: readonly string[];
}

export interface UpstreamSnapshot {
  readonly schema: SnapshotSchema;
  readonly upstream: {
    readonly repo: string;
    readonly commit: string;
    readonly license: string;
    readonly licenseSha256: string;
    readonly testAll: string;
    readonly testAllSha256: string;
    readonly domain: typeof MULTI_APPS;
  };
  readonly tasks: readonly UpstreamTaskFacts[];
}

export type Placement = "fleet" | "vm";

export interface ManifestTask {
  readonly taskId: string;
  readonly taskFile: string;
  readonly taskFileSha256: string;
  readonly relatedApps: readonly string[];
  readonly libreOfficeApps: readonly string[];
  readonly otherApps: readonly string[];
  readonly infeasible: boolean;
  readonly placement: { readonly target: Placement; readonly reasons: readonly string[] };
  readonly assets: {
    readonly sources: readonly string[];
    /** True only when the snapshot's extractor records every URL (schema `/2`). */
    readonly sourcesComplete: boolean;
    /** One code per gold-file getter whose URL the snapshot did not extract (`/1` only). */
    readonly notExtracted: readonly string[];
    readonly taskConfigLicence: string;
    readonly fileLicence: string;
  };
  readonly checkpointOracles: readonly string[];
}

export interface CheckpointOracleFamily {
  readonly id: string;
  readonly reads: string;
  readonly status: string;
  readonly r5SelfTest: string;
  readonly tasks: number;
}

export interface Manifest {
  readonly schema: typeof P_V2_MANIFEST_SCHEMA;
  readonly taskSetVersion: typeof P_V2_TASK_SET;
  readonly upstream: UpstreamSnapshot["upstream"];
  readonly snapshotSha256: string;
  readonly selectionRule: string;
  readonly exclusions: Readonly<Record<string, string>>;
  readonly counts: {
    readonly multiApps: number;
    readonly selected: number;
    readonly infeasible: number;
    readonly perLibreOfficeApp: Readonly<Record<string, number>>;
    readonly multipleLibreOfficeApps: number;
    readonly perPlacement: Readonly<Record<Placement, number>>;
    /** Selected tasks whose source list is complete (every task under a `/2` snapshot). */
    readonly sourcesComplete: number;
    /** Selected tasks with a gold-file getter whose URL is not in the snapshot (`/1`). */
    readonly goldFileUrlsNotExtracted: number;
  };
  readonly checkpointOracleFamilies: readonly CheckpointOracleFamily[];
  readonly tasks: readonly ManifestTask[];
}

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const sortedUnique = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

const normal = (app: string): string => app.trim().toLowerCase();

/** The LibreOffice app a raw `related_apps` entry names, or null. */
export function libreOfficeApp(raw: string): string | null {
  return Object.hasOwn(LIBREOFFICE_ALIASES, normal(raw))
    ? (LIBREOFFICE_ALIASES[normal(raw)] as string)
    : null;
}

/** The selection rule: at least one related app is a LibreOffice app. */
export function isSelected(t: UpstreamTaskFacts): boolean {
  return t.relatedApps.some((a) => libreOfficeApp(a) !== null);
}

/** The placement rule: `fleet` only when no reason code applies (fail closed). */
export function placement(t: UpstreamTaskFacts): {
  target: Placement;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (t.relatedApps.length === 0) reasons.push("APPS_UNKNOWN");
  for (const a of sortedUnique(t.relatedApps.map(normal)))
    if (libreOfficeApp(a) === null) reasons.push(`APP_NOT_ON_FLEET:${a}`);
  for (const s of t.configStepTypes)
    if (!FLEET_STEP_TYPES.has(s)) reasons.push(`STEP_NOT_ON_FLEET:${s}`);
  for (const p of t.launchedPrograms)
    if (!FLEET_PROGRAMS.has(p)) reasons.push(`PROGRAM_NOT_ON_FLEET:${p}`);
  for (const g of t.getterTypes)
    if (!FLEET_GETTERS.has(g)) reasons.push(`GETTER_NOT_ON_FLEET:${g}`);
  return { target: reasons.length === 0 ? "fleet" : "vm", reasons };
}

/** Upstream app name (lower-cased) -> the checkpoint oracle family the gate would need. */
export const ORACLE_FAMILY_OF_APP: Readonly<Record<string, string>> = {
  calc: "lo-calc-saved-state",
  writer: "lo-writer-saved-state",
  impress: "lo-impress-saved-state",
  os: "fs-state",
  terminal: "fs-state",
  chrome: "chrome-state",
  browser: "chrome-state",
  thunderbird: "thunderbird-state",
  gimp: "image-file-state",
  image: "image-file-state",
  pdf: "pdf-file-state",
  vlc: "vlc-state",
  vs_code: "vscode-state",
  vscode: "vscode-state",
};

export const ORACLE_FAMILY_READS: Readonly<Record<string, string>> = {
  "lo-calc-saved-state":
    "the spreadsheet as saved on disk after the step (xlsx, ods or csv: cells, formulas, sheets)",
  "lo-writer-saved-state":
    "the text document as saved on disk after the step (docx or odt: paragraphs, tables, styles the task names)",
  "lo-impress-saved-state":
    "the presentation as saved on disk after the step (pptx or odp: slides, text, media the task names)",
  "fs-state": "the files and directories the task names (existence, names, bytes) after the step",
  "chrome-state": "the browser's persisted state the task names (open tabs, bookmarks, settings)",
  "thunderbird-state": "the mail client's persisted state the task names (messages, folders)",
  "image-file-state": "the image files the task names after the step",
  "pdf-file-state": "the PDF files the task names after the step",
  "vlc-state": "the media player's persisted state the task names (playlist, settings)",
  "vscode-state": "the editor's persisted state the task names (files, settings, extensions)",
};

/** The checkpoint oracle families a task needs: one per app it touches, sorted. */
export function checkpointOracles(t: UpstreamTaskFacts): string[] {
  const out: string[] = [];
  for (const raw of t.relatedApps) {
    const lo = libreOfficeApp(raw);
    if (lo === "unspecified")
      out.push("lo-calc-saved-state", "lo-writer-saved-state", "lo-impress-saved-state");
    else {
      const key = lo ?? normal(raw);
      out.push(ORACLE_FAMILY_OF_APP[key] ?? `unmapped:${key}`);
    }
  }
  return sortedUnique(out);
}

const ASSET_FILE_LICENCE_UNVERIFIED =
  "UNVERIFIED: no per-file licence is stated at the pin; covered by the pending asset-license ruling (#741)";
const ASSET_SOURCES_INCOMPLETE =
  "UNVERIFIED: the source list is incomplete (snapshot schema /1 read only members named url, so gold-file URLs in getter paths are missing); re-extract at the pin before any licence is recorded";

/**
 * Evaluator getters whose `path` names a gold file fetched from a URL. Only `cloud_file`: at the
 * pin, `desktop_env/evaluators/getters/file.py:55` documents its `path` as "the url to download
 * from". `cache_file` is not one: `file.py:235` documents its `path` as "relative path in cache
 * dir" and `:238` joins it to `env.cache_dir`; that file is written by a command step's `stdout`
 * (`desktop_env/controllers/setup.py:679-680`), not downloaded.
 */
export const GOLD_FILE_GETTERS: ReadonlySet<string> = new Set(["cloud_file"]);

function manifestTask(t: UpstreamTaskFacts, sourcesComplete: boolean): ManifestTask {
  const notExtracted = sourcesComplete
    ? []
    : t.getterTypes
        .filter((g) => GOLD_FILE_GETTERS.has(g))
        .map((g) => `GOLD_FILE_URLS_NOT_EXTRACTED:${g}`);
  const libreOfficeApps = sortedUnique(
    t.relatedApps.map(libreOfficeApp).filter((a): a is string => a !== null),
  );
  const otherApps = sortedUnique(
    t.relatedApps.filter((a) => libreOfficeApp(a) === null).map(normal),
  );
  return {
    taskId: t.taskId,
    taskFile: t.taskFile,
    taskFileSha256: t.taskFileSha256,
    relatedApps: [...t.relatedApps],
    libreOfficeApps,
    otherApps,
    infeasible: t.evaluatorFuncs.includes("infeasible"),
    placement: placement(t),
    assets: {
      sources: [...t.urlSources],
      sourcesComplete,
      notExtracted,
      taskConfigLicence: `${OSWORLD_LICENSE} (OSWorld LICENSE at the pin, sha256 ${OSWORLD_LICENSE_SHA256})`,
      fileLicence: !sourcesComplete
        ? ASSET_SOURCES_INCOMPLETE
        : t.urlSources.length === 0
          ? "none: the task config names no http(s) URL (no downloaded task file or gold file)"
          : ASSET_FILE_LICENCE_UNVERIFIED,
    },
    checkpointOracles: checkpointOracles(t),
  };
}

/** Two-space JSON with a trailing newline (what the script writes; biome may reflow it). */
export const prettyJson = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

/**
 * The digest of a JSON document: SHA-256 over its canonical JSON (keys sorted, no
 * whitespace; p-v1's rule), so reformatting the committed file does not change it.
 */
export const jsonDigest = (v: unknown): string => sha256Hex(canonicalJson(v));

/** The manifest of the selected tasks, in the snapshot's (upstream's) order. */
export function buildManifest(snapshot: UpstreamSnapshot): Manifest {
  const complete = snapshot.schema === P_V2_SNAPSHOT_SCHEMA;
  const tasks = snapshot.tasks.filter(isSelected).map((t) => manifestTask(t, complete));
  const perApp: Record<string, number> = {};
  for (const t of tasks) for (const a of t.libreOfficeApps) perApp[a] = (perApp[a] ?? 0) + 1;
  const famCount: Record<string, number> = {};
  for (const t of tasks) for (const f of t.checkpointOracles) famCount[f] = (famCount[f] ?? 0) + 1;
  return {
    schema: P_V2_MANIFEST_SCHEMA,
    taskSetVersion: P_V2_TASK_SET,
    upstream: snapshot.upstream,
    snapshotSha256: jsonDigest(snapshot),
    selectionRule: SELECTION_RULE,
    exclusions: {},
    counts: {
      multiApps: snapshot.tasks.length,
      selected: tasks.length,
      infeasible: tasks.filter((t) => t.infeasible).length,
      perLibreOfficeApp: Object.fromEntries(Object.entries(perApp).sort()),
      multipleLibreOfficeApps: tasks.filter(
        (t) => t.libreOfficeApps.filter((a) => a !== "unspecified").length >= 2,
      ).length,
      perPlacement: {
        fleet: tasks.filter((t) => t.placement.target === "fleet").length,
        vm: tasks.filter((t) => t.placement.target === "vm").length,
      },
      sourcesComplete: tasks.filter((t) => t.assets.sourcesComplete).length,
      goldFileUrlsNotExtracted: tasks.filter((t) => t.assets.notExtracted.length > 0).length,
    },
    checkpointOracleFamilies: Object.keys(famCount)
      .sort()
      .map((id) => ({
        id,
        reads: ORACLE_FAMILY_READS[id] ?? "UNMAPPED: no family defined for this app",
        status: "required work: not built",
        r5SelfTest:
          "required: must pass the R5 oracle-mutation self-test on its claimed classes before any B+P trial uses it",
        tasks: famCount[id] as number,
      })),
    tasks,
  };
}

// ---------------------------------------------------------------- extraction

function programOf(command: unknown): string | null {
  if (Array.isArray(command)) return typeof command[0] === "string" ? command[0] : null;
  if (typeof command === "string") return command.trim().split(/\s+/)[0] ?? null;
  return null;
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>()[\]{}\\]+/g;

/**
 * Every http(s) URL in any string anywhere in a parsed task config: download `url`s, a
 * `cloud_file` getter's `path` (a string or a list), a Drive upload's `url`, URLs inside
 * commands, rules and the instruction. Keys are not read. Over-inclusion only adds sources
 * (fail closed): a web page the instruction names is listed although it is not a file.
 */
function* urlStrings(v: unknown): Generator<string> {
  if (typeof v === "string")
    for (const m of v.matchAll(URL_IN_TEXT)) yield m[0].replace(/[.,;:!?]+$/, "");
  else if (Array.isArray(v)) for (const x of v) yield* urlStrings(x);
  else if (isRecord(v)) for (const x of Object.values(v)) yield* urlStrings(x);
}

/** `host/seg1/seg2/seg3` (no query, no fragment); null for anything that is not http(s). */
export function urlSource(url: string): string | null {
  const m = /^https?:\/\/([^/?#]+)([^?#]*)/.exec(url);
  if (m === null) return null;
  const segs = (m[2] ?? "")
    .split("/")
    .filter((s) => s.length > 0)
    .slice(0, 3);
  return [m[1] as string, ...segs].join("/");
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

/** The facts of one parsed task config (pure). */
export function taskFacts(taskId: string, taskFile: string, bytes: string): UpstreamTaskFacts {
  const cfg: unknown = JSON.parse(bytes);
  if (!isRecord(cfg)) throw new Error(`${taskFile}: task config is not an object`);
  const steps = Array.isArray(cfg.config) ? cfg.config.filter(isRecord) : [];
  const evaluator = isRecord(cfg.evaluator) ? cfg.evaluator : {};
  const getters = [...asList(evaluator.result), ...asList(evaluator.expected)]
    .filter(isRecord)
    .map((g) => g.type)
    .filter((x): x is string => typeof x === "string");
  return {
    taskId,
    taskFile,
    taskFileSha256: sha256Hex(bytes),
    relatedApps: Array.isArray(cfg.related_apps)
      ? cfg.related_apps.filter((a): a is string => typeof a === "string")
      : [],
    configStepTypes: sortedUnique(
      steps.map((s) => s.type).filter((x): x is string => typeof x === "string"),
    ),
    launchedPrograms: sortedUnique(
      steps
        .filter((s) => typeof s.type === "string" && LAUNCH_STEPS.has(s.type))
        .map((s) => programOf(isRecord(s.parameters) ? s.parameters.command : undefined))
        .map((p) => p ?? "UNREADABLE"),
    ),
    urlSources: sortedUnique(
      [...urlStrings(cfg)].map(urlSource).filter((x): x is string => x !== null),
    ),
    getterTypes: sortedUnique(getters),
    evaluatorFuncs: asList(evaluator.func).filter((x): x is string => typeof x === "string"),
  };
}

/**
 * Build the snapshot from a local OSWorld checkout at the pin (filesystem only). Refuses a
 * checkout whose LICENSE bytes differ from the pin's; the caller checks the commit
 * (`scripts/p-v2.ts snapshot` runs `git rev-parse HEAD` there).
 */
export function extractSnapshot(
  checkout: string,
  licenseSha256: string = OSWORLD_LICENSE_SHA256,
): UpstreamSnapshot {
  const licence = readFileSync(join(checkout, "LICENSE"));
  if (sha256Hex(licence) !== licenseSha256)
    throw new Error("LICENSE_MISMATCH: the checkout's LICENSE is not the pinned one");
  const testAllBytes = readFileSync(join(checkout, TEST_ALL_PATH), "utf8");
  const testAll: unknown = JSON.parse(testAllBytes);
  const ids = isRecord(testAll) ? testAll[MULTI_APPS] : undefined;
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string"))
    throw new Error("TEST_ALL_MALFORMED: multi_apps is not a list of ids");
  return {
    schema: P_V2_SNAPSHOT_SCHEMA,
    upstream: {
      repo: OSWORLD_REPO,
      commit: OSWORLD_COMMIT,
      license: OSWORLD_LICENSE,
      licenseSha256,
      testAll: TEST_ALL_PATH,
      testAllSha256: sha256Hex(testAllBytes),
      domain: MULTI_APPS,
    },
    tasks: (ids as string[]).map((id) => {
      const taskFile = `evaluation_examples/examples/${MULTI_APPS}/${id}.json`;
      return taskFacts(id, taskFile, readFileSync(join(checkout, taskFile), "utf8"));
    }),
  };
}

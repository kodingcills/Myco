/**
 * The benchmark site's evidence input (#667, track G): the committed M2 evidence packs, read
 * from a COMMIT (never the working tree) and rechecked at build time exactly as the M2 pack
 * CLI checks them (`scripts/m2-evidence-check.ts`): `readPack` + `checkPack`
 * (`src/m2/evidence.ts`: schemas, the attempt ledger's pinned head against its host-side
 * anchor, the task-set binding, every R number) plus the evidence-provenance check
 * (`src/m2/provenance.ts`: SIMULATED and EXPERIMENT markers, experiment rows, planners outside
 * `EVIDENCE_PLANNERS`). On top of that, the site refuses:
 *
 *  - a pack whose files are not ALL pinned by SHA-256 in its committed digest manifest
 *    (`<PACKS_ROOT>/pack-digests/<pack>.sha256`, `digestManifestErrors`). The manifest lists
 *    every file of the pack, at any depth, and its attempt anchor, in `sha256sum` format with
 *    paths relative to `PACKS_ROOT`, so `sha256sum -c` checks it with no Myco code. Its RAW
 *    BYTES must equal the canonical manifest's bytes (no byte-order mark, LF line ends, no
 *    trailing whitespace, a final newline, sorted), and the page's digest is the SHA-256 of the
 *    committed file's raw bytes. A pack without one, or with any file missing, extra or changed,
 *    yields no number. The R1 ledger pin counts in addition (through `checkPack`), never instead;
 *  - a pack path that is not plain ASCII (`pathErrors`: printable ASCII, no space, no
 *    backslash), so a look-alike name (a fullwidth or Cyrillic letter) cannot pass as another;
 *  - an anchor or a digest manifest with no pack, or a stray file among them;
 *  - a marker file that names a non-result run (`NON_RESULT_MARKERS`) ANYWHERE in the pack, at
 *    any depth (`runs/SIMULATED`, `runs/0/SIMULATED`), as a file or a directory, in any case;
 *  - a non-result label in the pack's directory name or in any of its paths, trial keys,
 *    cause details, grade reasons or README (`./results.ts`: identifiers are read for a label
 *    anywhere in them, prose for a label written in upper case);
 *  - a corrections A/B pack (`myco.m2.ab-pack/1`): experiment-only by its manifest;
 *  - grade rows from any grader other than the committed one (`SiteGrader.version`), or from more
 *    than one grader; arm rows from more than one task set or more than one model;
 *  - a symlink or other non-file entry anywhere under `PACKS_ROOT` in the commit.
 *
 * Every pack yields its result rows (`SiteResultRow`), whether or not it passed, so the row
 * rule (`./results.ts`) judges them too; the build refuses on any finding from either.
 *
 * Limit, stated: the planner field is a declared string (as `src/benchmark/check.ts` says). A
 * pack that copies real task rows under a Claude planner id passes these checks; the task-set
 * admission allowlist and review are the guard against that, not this module.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AB_PACK_SCHEMA } from "../../m2/ab-pack.ts";
import { checkPack, type PackResult, readPack } from "../../m2/evidence.ts";
import { EXPERIMENT_FILE, packProvenanceErrors } from "../../m2/provenance.ts";
import { COST_BASIS } from "../check.ts";
import { type CommitReader, ReleaseRefusal, sha256Hex } from "../release/package.ts";
import { nonResultLabel, nonResultMarking, PACKS_ROOT, type SiteResultRow } from "./results.ts";

export { PACKS_ROOT };
/** A pack is a directory under `PACKS_ROOT` whose name starts with this. */
export const PACK_PREFIX = "m2-";
/** The host-side attempt anchors, one `<pack>.jsonl` each (`anchorPathFor`). */
export const ANCHORS_DIR = "attempt-anchors";
/** The per-pack digest manifests, one `<pack>.sha256` each (`digestManifest`). */
export const DIGESTS_DIR = "pack-digests";
/** Marker files that make a pack a non-result run, whatever its numbers say, at any depth. */
export const NON_RESULT_MARKERS: readonly string[] = [
  "SIMULATED",
  EXPERIMENT_FILE,
  "MOCK",
  "SMOKE",
  "PLUMBING",
  "DRY_RUN",
  "FIXTURE",
];

const REPO = resolve(import.meta.dirname, "..", "..", "..");

/** validate-live over a pack's run directories, as the M2 pack CLI runs it. */
export function validateRunsLive(runsDir: string, expect: number) {
  const out = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/integration/validate-live.ts", runsDir, "--expect", String(expect)],
    { cwd: REPO, encoding: "utf8" },
  );
  const tail = `${out.stdout}${out.stderr}`.trim().split("\n").pop() ?? "";
  return { ok: out.status === 0, detail: `validate-live exit ${out.status}: ${tail}` };
}

/** Whether a repo path belongs to a pack, an attempt anchor or a digest manifest. */
export function isPackPath(path: string): boolean {
  if (!path.startsWith(`${PACKS_ROOT}/`)) return false;
  const [top, ...rest] = path.slice(PACKS_ROOT.length + 1).split("/");
  return (
    rest.length > 0 &&
    (top?.startsWith(PACK_PREFIX) === true || top === ANCHORS_DIR || top === DIGESTS_DIR)
  );
}

/** The committed digest manifest of pack `name`. */
export const digestManifestPath = (name: string) => `${PACKS_ROOT}/${DIGESTS_DIR}/${name}.sha256`;

/** The committed grader the site states on every row. */
export interface SiteGrader {
  readonly version: string;
  /** SHA-256 over the grader CLI's import closure (`./build.ts`). */
  readonly closureSha256: string;
}

/** One pack the build read. */
export interface PackReport {
  readonly pack: string;
  /** The pack's digest: the SHA-256 of its committed digest manifest's raw bytes. */
  readonly sha256: string;
  /** The digest manifest that pins the pack's files. */
  readonly digests: string;
  readonly files: number;
}

export interface CollectedPacks {
  readonly packs: readonly PackReport[];
  /** Every row every pack yields, refused or not. */
  readonly rows: readonly SiteResultRow[];
  /** Pack-level findings, each prefixed with the pack's path. */
  readonly refusals: readonly string[];
}

/** A pack file as the build reads it: its repo path and its committed bytes. */
export interface PackFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const belowRoot = (path: string) => path.slice(PACKS_ROOT.length + 1);

/**
 * A pack path as the canonical manifest holds it: printable ASCII, with no space and no
 * backslash (`sha256sum` escapes a backslash or a newline, and a space would make trailing
 * whitespace ambiguous). Plain ASCII also means a look-alike name, such as a fullwidth, Greek or
 * Cyrillic letter in `SIMULATED`, cannot pass as an ordinary file.
 */
const PLAIN_PATH = /^[\x21-\x5b\x5d-\x7e]+$/;

/** Every path below `PACKS_ROOT` among `paths` that is not plain ASCII (`PLAIN_PATH`). */
export function pathErrors(paths: readonly string[]): string[] {
  return paths
    .map(belowRoot)
    .filter((rel) => !PLAIN_PATH.test(rel))
    .map(
      (rel) =>
        `${JSON.stringify(rel)}: a pack path must be printable ASCII with no space or backslash, so a look-alike name cannot pass as another`,
    );
}

/**
 * The canonical digest manifest of a pack's files: one `<sha256>  <path>` line per file, the
 * path relative to `PACKS_ROOT`, sorted by path, each line ending in `\n`. It is what
 * `cd <PACKS_ROOT> && sha256sum <files sorted by path>` prints, and `sha256sum -c` checks it.
 */
export function digestManifest(files: readonly PackFile[]): string {
  return [...files]
    .sort((a, b) => byPath(a.path, b.path))
    .map((f) => `${sha256Hex(f.bytes)}  ${belowRoot(f.path)}\n`)
    .join("");
}

const MANIFEST_LINE = /^([0-9a-f]{64}) {2}([\x21-\x5b\x5d-\x7e]+)$/;
const LF = 0x0a;
const CR = 0x0d;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Why the bytes of `m` are not in the canonical form, byte by byte: a byte-order mark, a
 * carriage return, a byte outside printable ASCII, an empty line, a line that ends in
 * whitespace, no final newline. These only explain a refusal; the decision is the raw byte
 * comparison in `digestManifestErrors`.
 */
function manifestByteErrors(m: Uint8Array): string[] {
  const errors: string[] = [];
  const bom = m.length >= 3 && m[0] === 0xef && m[1] === 0xbb && m[2] === 0xbf;
  if (bom)
    errors.push(
      "the digest manifest starts with a UTF-8 byte-order mark (sha256sum -c then skips its first line)",
    );
  if (m.includes(CR))
    errors.push(
      "the digest manifest holds a carriage return (CRLF or CR line ends; each line ends in LF alone)",
    );
  const odd = m.findIndex(
    (b, i) => !(bom && i < 3) && b !== LF && b !== CR && (b < 0x20 || b > 0x7e),
  );
  if (odd >= 0)
    errors.push(
      `the digest manifest holds a byte outside printable ASCII at offset ${odd} (0x${(m[odd] as number).toString(16).padStart(2, "0")})`,
    );
  if (m.length === 0) errors.push("the digest manifest is empty");
  else if (m[m.length - 1] !== LF) errors.push("the digest manifest does not end with a newline");
  const lines = new TextDecoder("utf-8", { ignoreBOM: true }).decode(m).split("\n");
  if (lines.at(-1) === "") lines.pop();
  lines.forEach((line, i) => {
    if (line === "" || line === "\r") errors.push(`digest manifest line ${i + 1} is empty`);
    else if (/[ \t]\r?$/.test(line))
      errors.push(`digest manifest line ${i + 1} ends in whitespace`);
  });
  return errors;
}

/**
 * Why the committed digest manifest `manifest` does not pin exactly `files` (every file of the
 * pack and its anchor); empty when it does. The decision is one comparison of RAW BYTES: the
 * committed file must equal `digestManifest(files)` byte for byte. No decoding comes first, so a
 * byte-order mark, CRLF line ends, trailing whitespace or a missing final newline is refused,
 * and the digest the page shows (the SHA-256 of the committed file's bytes) is the canonical
 * manifest's SHA-256: a function of every byte of every file, which `sha256sum -c` checks line
 * by line. The rest of the findings only say why the bytes differ; they name paths and lines,
 * never content.
 */
export function digestManifestErrors(
  manifest: Uint8Array | undefined,
  files: readonly PackFile[],
): string[] {
  if (manifest === undefined)
    return [
      "no committed digest manifest: a pack yields a number only when every one of its files is pinned by SHA-256",
    ];
  const canonical = new TextEncoder().encode(digestManifest(files));
  if (sameBytes(manifest, canonical)) return [];
  const errors: string[] = [
    `the digest manifest is not byte-identical to the canonical manifest of the pack's files (${manifest.length} bytes committed, ${canonical.length} canonical)`,
  ];
  const byteErrors = manifestByteErrors(manifest);
  errors.push(...byteErrors);
  const lines = new TextDecoder("utf-8", { ignoreBOM: true }).decode(manifest).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const pinned = new Map<string, string>();
  const pinErrors: string[] = [];
  lines.forEach((line, i) => {
    const m = MANIFEST_LINE.exec(line);
    if (m === null) {
      pinErrors.push(`digest manifest line ${i + 1} is not "<sha256>  <path>"`);
      return;
    }
    const [, digest, path] = m as unknown as [string, string, string];
    if (pinned.has(path)) pinErrors.push(`the digest manifest pins ${path} twice`);
    pinned.set(path, digest);
  });
  const held = new Set<string>();
  for (const f of files) {
    const path = belowRoot(f.path);
    held.add(path);
    const digest = pinned.get(path);
    if (digest === undefined) pinErrors.push(`${path} is not pinned by the digest manifest`);
    else if (digest !== sha256Hex(f.bytes))
      pinErrors.push(`${path} does not match its pinned SHA-256`);
  }
  for (const path of pinned.keys())
    if (!held.has(path))
      pinErrors.push(`the digest manifest pins ${path}, which the commit does not hold`);
  errors.push(...pinErrors);
  // Every line is valid and pins the right file, yet the bytes differ: only the order can.
  if (byteErrors.length === 0 && pinErrors.length === 0)
    errors.push("the digest manifest's lines are not sorted by path (byte order)");
  return errors;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const frac = (n: number, d: number) => (d > 0 ? `${n}/${d} (${pct(n / d)})` : `${n}/${d}`);
const interval95 = (name: string, w: readonly [number, number] | null) =>
  w === null ? null : `${name} 95% [${pct(w[0])}, ${pct(w[1])}]`;

/**
 * The one string value of `key` across `rows`, or null when a row lacks it or the rows name
 * more than one. `seen` lists what they name (`<missing>` for a row without a string).
 */
function single(rows: readonly unknown[], key: string): { value: string | null; seen: string[] } {
  const seen = new Set<string>();
  let missing = false;
  for (const r of rows) {
    const v = r !== null && typeof r === "object" ? (r as Record<string, unknown>)[key] : undefined;
    if (typeof v === "string" && v !== "") seen.add(v);
    else missing = true;
  }
  const list = [...seen].sort();
  return {
    value: !missing && list.length === 1 ? (list[0] as string) : null,
    seen: missing ? [...list, "<missing>"] : list,
  };
}

/** What every row of one pack states besides its own number. */
export interface PackFacts {
  readonly pack: string;
  readonly packSha256: string;
  readonly taskSet: string;
  readonly model: string;
  readonly grader: string;
  readonly mode: "live" | "mock";
}

/**
 * The result rows of one checked pack: one per scorecard row the pack computed (R7: one per
 * arm). Numbers come from `checkPack`'s result only; nothing is recomputed here.
 */
export function rowsFromPack(result: PackResult, facts: PackFacts): SiteResultRow[] {
  const out: SiteResultRow[] = [];
  const common = { ...facts };
  const bar = (pass: boolean) => (pass ? "met" : "not met") as SiteResultRow["bar"];
  const { r1, r2, r3, r7 } = result;
  if (r1 !== null)
    out.push({
      ...common,
      row: "R1",
      metric: "False DONE accepted (accepted ungradable included) over every myco-gate trial",
      value: frac(r1.headline.numerator, r1.headline.denominator),
      interval: interval95("Wilson", r1.headline.wilson95),
      n: r1.allTrials,
      baseline: "none: a single-arm rate over the gate's own trials",
      bar: bar(r1.pass),
    });
  if (r2 !== null)
    out.push({
      ...common,
      row: "R2",
      metric: "Verified successes per task pair (an accepted DONE the grader passes)",
      value: `myco-gate only ${r2.gateOnly}, hcu+shell only ${r2.shellOnly}, both ${r2.bothSucceed}, neither ${r2.neither}`,
      interval: `exact two-sided sign test on ${r2.discordant} discordant pairs, p = ${r2.signTestP.toFixed(4)}${r2.underpowered ? " (underpowered)" : ""}`,
      n: r2.pairs,
      baseline: "hcu+shell, on the same tasks with the same model and output ceiling",
      bar: bar(r2.pass),
    });
  if (r3 !== null)
    out.push({
      ...common,
      row: "R3",
      metric:
        "False successes (an accepted DONE the grader does not pass) over eligible faulted myco-gate trials",
      value: frac(r3.falseSuccesses, r3.eligible),
      interval:
        r3.classes.length === 0
          ? null
          : `Clopper-Pearson 95% per fault class: ${r3.classes
              .map(
                (c) =>
                  `${c.faultClass} ${c.falseSuccess.numerator}/${c.falseSuccess.denominator} [${pct(c.falseSuccess.exact95[0])}, ${pct(c.falseSuccess.exact95[1])}]`,
              )
              .join("; ")}`,
      n: r3.eligible,
      baseline: "none: a single-arm rate over the gate's own faulted trials",
      bar: bar(r3.pass),
    });
  if (r7 !== null)
    for (const a of r7.arms) {
      const other = r7.arms.find((b) => b.arm !== a.arm);
      const usd = a.modelUsd;
      out.push({
        ...common,
        row: "R7",
        metric: `Model cost per verified task, ${a.arm} arm (${COST_BASIS})`,
        value:
          usd.perVerified !== null
            ? `$${usd.perVerified.toFixed(2)} per verified task (${a.verified} verified)`
            : usd.total === null
              ? `unmeasured: ${usd.nullRows} trial(s) have no cost`
              : "no task verified",
        interval: null,
        n: a.trials,
        baseline:
          other === undefined
            ? "none: the pack has one arm"
            : `${other.arm} arm of the same pack (its own R7 row)`,
        bar: bar(r7.pass),
      });
    }
  return out;
}

/** The pack manifest's `schema`, or null when pack.json is missing or not JSON. */
function manifestSchema(bytes: Uint8Array | undefined): unknown {
  if (bytes === undefined) return null;
  try {
    return (JSON.parse(new TextDecoder().decode(bytes)) as { schema?: unknown })?.schema ?? null;
  } catch {
    return null;
  }
}

/** Every marker (`NON_RESULT_MARKERS`) among the pack-relative `rels`, at any depth, any case. */
export function markerErrors(rels: readonly string[]): string[] {
  const errors: string[] = [];
  for (const rel of rels)
    for (const segment of rel.split("/")) {
      const marker = NON_RESULT_MARKERS.find((m) => m === segment.toUpperCase());
      if (marker !== undefined)
        errors.push(
          `the pack holds the marker ${marker} at ${rel}: a non-result run is never a result`,
        );
    }
  return errors;
}

const field = (row: unknown, key: string): unknown =>
  row !== null && typeof row === "object" ? (row as Record<string, unknown>)[key] : undefined;

/**
 * Non-result labels in what a pack carries besides its numbers: its file paths, the trial keys
 * of its arm and grade rows (identifiers: a label anywhere), and its cause details, grade
 * reasons and README (prose: a label written in upper case). One finding per place, with the
 * first label found and how many values carry one.
 */
export function labelErrors(
  rels: readonly string[],
  arm: readonly unknown[],
  grades: readonly unknown[],
  readme: Uint8Array | undefined,
): string[] {
  const errors: string[] = [];
  const tally = (
    where: string,
    values: readonly unknown[],
    find: (text: string) => string | null,
  ) => {
    let count = 0;
    let first: string | null = null;
    for (const v of values) {
      const label = typeof v === "string" ? find(v) : null;
      if (label === null) continue;
      count++;
      first ??= label;
    }
    if (first !== null)
      errors.push(
        `${count} ${where} carry a non-result label (first: "${first}"): such numbers are never results`,
      );
  };
  tally("file path(s)", rels, nonResultLabel);
  tally(
    "arm row trial key(s)",
    arm.map((r) => field(r, "trialKey")),
    nonResultLabel,
  );
  tally(
    "grade row trial key(s)",
    grades.map((r) => field(r, "trialKey")),
    nonResultLabel,
  );
  tally(
    "arm row cause detail(s)",
    arm.map((r) => field(field(r, "cause"), "detail")),
    nonResultMarking,
  );
  tally(
    "grade reason(s)",
    grades.flatMap((r) => {
      const reasons = field(r, "reasons");
      return Array.isArray(reasons) ? reasons : [];
    }),
    nonResultMarking,
  );
  if (readme !== undefined)
    tally("README.md line(s)", new TextDecoder().decode(readme).split("\n"), nonResultMarking);
  return errors;
}

const firstLine = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "unknown error";

/**
 * Reads every committed pack under `PACKS_ROOT` from `reader`, materialises it (and its
 * anchor) in a private temp directory, and checks it. Returns the packs, their rows and the
 * pack-level findings. A symlink under `PACKS_ROOT`, an anchor or a digest manifest with no
 * pack, a stray file among them, or a pack that cannot be checked is a finding, never an
 * uncaught error and never ignored.
 */
export function collectPacks(
  reader: Pick<CommitReader, "list" | "read">,
  grader: SiteGrader,
  validateRuns: (
    runsDir: string,
    expect: number,
  ) => { ok: boolean; detail: string } = validateRunsLive,
): CollectedPacks {
  const packs: PackReport[] = [];
  const rows: SiteResultRow[] = [];
  const refusals: string[] = [];
  let listed: string[];
  try {
    listed = reader.list(`${PACKS_ROOT}/`);
  } catch (e) {
    if (!(e instanceof ReleaseRefusal)) throw e;
    return { packs, rows, refusals: e.findings.map((f) => `${PACKS_ROOT}: ${f}`) };
  }
  const byPack = new Map<string, string[]>();
  const anchors = new Map<string, string>();
  const digests = new Map<string, string>();
  for (const path of listed) {
    if (!isPackPath(path)) continue;
    const [top, ...rest] = belowRoot(path).split("/") as [string, ...string[]];
    if (top === ANCHORS_DIR || top === DIGESTS_DIR) {
      const ext = top === ANCHORS_DIR ? ".jsonl" : ".sha256";
      const leaf = rest.join("/");
      if (rest.length === 1 && leaf.endsWith(ext) && leaf.length > ext.length)
        (top === ANCHORS_DIR ? anchors : digests).set(leaf.slice(0, -ext.length), path);
      else
        refusals.push(
          `${path}: ${top}/ holds only one <pack>${ext} file per pack, directly inside it`,
        );
      continue;
    }
    byPack.set(top, [...(byPack.get(top) ?? []), path]);
  }
  // An anchor or a manifest with no pack: nothing can come of it, but a pack that was meant
  // to be there is missing, so it is a finding, never ignored (round 3, N4). When the commit
  // holds that directory but its name does not start with `PACK_PREFIX`, the finding says so,
  // rather than that the directory is missing (#960, N3).
  const holdsDir = (name: string) => listed.some((p) => p.startsWith(`${PACKS_ROOT}/${name}/`));
  for (const [map, what] of [
    [anchors, "an attempt anchor"],
    [digests, "a digest manifest"],
  ] as const)
    for (const [name, path] of map)
      if (!byPack.has(name))
        refusals.push(
          holdsDir(name)
            ? `${path}: ${what} for ${PACKS_ROOT}/${name}, a directory that is not a pack: a pack's directory name starts with ${PACK_PREFIX}`
            : `${path}: ${what} for ${PACKS_ROOT}/${name}, which the commit does not hold`,
        );
  if (byPack.size === 0) return { packs, rows, refusals };

  const tmp = mkdtempSync(join(tmpdir(), "myco-site-packs-"));
  const collectOne = (name: string, packPath: string, packPaths: readonly string[]): void => {
    const anchor = anchors.get(name);
    const paths = [...packPaths, ...(anchor === undefined ? [] : [anchor])];
    const files: PackFile[] = paths.map((path) => ({ path, bytes: reader.read(path) }));
    for (const f of files) {
      const dest = join(tmp, belowRoot(f.path));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, f.bytes, { flag: "wx" });
    }
    const manifestPath = digests.get(name);
    const manifest = manifestPath === undefined ? undefined : reader.read(manifestPath);
    // The page's digest is the SHA-256 of the committed manifest's RAW bytes, never of a
    // decoded or recomputed form (round 3, D4); a pack with no manifest has none.
    const sha256 = manifest === undefined ? "" : sha256Hex(manifest);
    if (manifest !== undefined)
      packs.push({
        pack: packPath,
        sha256,
        digests: digestManifestPath(name),
        files: files.length,
      });
    const errors: string[] = digestManifestErrors(manifest, files).map(
      (e) => `digests (${digestManifestPath(name)}): ${e}`,
    );
    errors.push(...pathErrors(paths));
    const label = nonResultLabel(name);
    if (label !== null)
      errors.push(`the pack's name carries the non-result label "${label}": never a result`);
    const rels = packPaths.map((p) => p.slice(packPath.length + 1));
    errors.push(...markerErrors(rels));
    const schema = manifestSchema(files.find((f) => f.path === `${packPath}/pack.json`)?.bytes);
    if (schema === AB_PACK_SCHEMA) {
      errors.push(
        "a corrections A/B pack (myco.m2.ab-pack/1) is experiment-only and never a site result",
      );
      refusals.push(...errors.map((e) => `${packPath}: ${e}`));
      return;
    }
    const dir = join(tmp, name);
    const input = readPack(dir, validateRuns);
    const result = checkPack(input);
    errors.push(...result.errors);
    errors.push(...packProvenanceErrors(dir, input.arm).map((e) => `provenance: ${e}`));
    errors.push(
      ...labelErrors(
        rels,
        input.arm,
        input.grades,
        files.find((f) => f.path === `${packPath}/README.md`)?.bytes,
      ),
    );

    const taskSet = single(input.arm, "taskSetVersion");
    const model = single(input.arm, "plannerModelId");
    const graded = single(input.grades, "graderVersion");
    if (taskSet.value === null)
      errors.push(`arm rows name ${taskSet.seen.length} task sets: a result names exactly one`);
    if (model.value === null)
      errors.push(`arm rows name ${model.seen.length} planner models: a result names exactly one`);
    if (graded.value !== grader.version)
      errors.push(
        `grade rows name grader ${graded.seen.join(", ") || "none"}, not the committed ${grader.version}`,
      );
    rows.push(
      ...rowsFromPack(result, {
        pack: packPath,
        packSha256: sha256,
        taskSet: taskSet.value ?? "",
        model: model.value ?? "",
        grader:
          graded.value === grader.version
            ? `${grader.version}, independent (code sha256 ${grader.closureSha256.slice(0, 16)})`
            : "",
        mode: result.benchmark.provenance === "evidence" ? "live" : "mock",
      }),
    );
    refusals.push(...errors.map((e) => `${packPath}: ${e}`));
  };
  try {
    for (const name of [...byPack.keys()].sort()) {
      const packPath = `${PACKS_ROOT}/${name}`;
      try {
        collectOne(name, packPath, byPack.get(name) as string[]);
      } catch (e) {
        refusals.push(`${packPath}: the pack could not be checked: ${firstLine(e)}`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { packs, rows, refusals };
}

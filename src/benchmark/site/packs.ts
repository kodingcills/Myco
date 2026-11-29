/**
 * The benchmark site's evidence input (#667, track G): the committed M2 evidence packs, read
 * from a COMMIT (never the working tree) and rechecked at build time exactly as the M2 pack
 * CLI checks them (`scripts/m2-evidence-check.ts`): `readPack` + `checkPack`
 * (`src/m2/evidence.ts`: schemas, the attempt ledger's pinned head against its host-side
 * anchor, the task-set binding, every R number) plus the evidence-provenance check
 * (`src/m2/provenance.ts`: SIMULATED and EXPERIMENT markers, experiment rows, planners outside
 * `EVIDENCE_PLANNERS`). On top of that, the site refuses:
 *
 *  - a corrections A/B pack (`myco.m2.ab-pack/1`): experiment-only by its manifest;
 *  - a marker file that names a non-result run (`NON_RESULT_MARKERS`) and a pack whose
 *    directory name carries a non-result label (`m2-smoke-...`, `m2-mock-...`);
 *  - grade rows from any grader other than the committed one (`SiteGrader.version`), or from more
 *    than one grader; arm rows from more than one task set or more than one model;
 *  - a pack file that is uncommitted or modified in the working tree (`uncommittedPackPaths`).
 *
 * Every pack yields its result rows (`SiteResultRow`), whether or not it passed, so the row
 * rule (`./results.ts`) judges them too; the build refuses on any finding from either.
 *
 * Limit, stated: the planner field is a declared string (as `src/benchmark/check.ts` says). A
 * pack that copies real task rows under a Claude planner id passes these checks; the task-set
 * admission allowlist and review are the guard against that, not this module.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AB_PACK_SCHEMA } from "../../m2/ab-pack.ts";
import { checkPack, type PackResult, readPack } from "../../m2/evidence.ts";
import { EXPERIMENT_FILE, packProvenanceErrors } from "../../m2/provenance.ts";
import { COST_BASIS } from "../check.ts";
import { type CommitReader, sha256Hex } from "../release/package.ts";
import { nonResultLabel, type SiteResultRow } from "./results.ts";

/** Where the committed packs live (the M2 pack CLI's default root). */
export const PACKS_ROOT = "docs/research/experiments";
/** A pack is a directory under `PACKS_ROOT` whose name starts with this. */
export const PACK_PREFIX = "m2-";
/** The host-side attempt anchors, one `<pack>.jsonl` each (`anchorPathFor`). */
export const ANCHORS_DIR = "attempt-anchors";
/** Marker files that make a pack directory a non-result run, whatever its numbers say. */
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

/** Whether a repo path belongs to a pack or to an attempt anchor. */
export function isPackPath(path: string): boolean {
  if (!path.startsWith(`${PACKS_ROOT}/`)) return false;
  const [top, ...rest] = path.slice(PACKS_ROOT.length + 1).split("/");
  return rest.length > 0 && (top?.startsWith(PACK_PREFIX) === true || top === ANCHORS_DIR);
}

/**
 * Pack and anchor paths that are untracked, modified, staged or deleted in the working tree at
 * `repoDir`: evidence the build cannot read from a commit, so it refuses rather than ignore it.
 */
export function uncommittedPackPaths(repoDir: string): string[] {
  const out = execFileSync(
    "git",
    ["-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", PACKS_ROOT],
    { maxBuffer: 64 * 1024 * 1024 },
  ).toString("utf8");
  const items = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const e = items[i] as string;
    if (e.length < 4) continue;
    paths.push(e.slice(3));
    // A rename or copy is followed by its source path.
    if (e[0] === "R" || e[0] === "C") i++;
  }
  return paths.filter(isPackPath).sort();
}

/** The committed grader the site states on every row. */
export interface SiteGrader {
  readonly version: string;
  /** SHA-256 over the grader CLI's import closure (`./build.ts`). */
  readonly closureSha256: string;
}

/** One pack the build read. */
export interface PackReport {
  readonly pack: string;
  readonly sha256: string;
  readonly files: number;
}

export interface CollectedPacks {
  readonly packs: readonly PackReport[];
  /** Every row every pack yields, refused or not. */
  readonly rows: readonly SiteResultRow[];
  /** Pack-level findings, each prefixed with the pack's path. */
  readonly refusals: readonly string[];
}

/**
 * SHA-256 over a pack's committed files: one `<sha256>  <path>` line per file, sorted by path.
 * Changing, adding or removing any file changes it.
 */
export function packDigest(files: readonly { path: string; bytes: Uint8Array }[]): string {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${sha256Hex(f.bytes)}  ${f.path}\n`)
    .join("");
  return sha256Hex(new TextEncoder().encode(lines));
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

/**
 * Reads every committed pack under `PACKS_ROOT` from `reader`, materialises it (and its
 * anchor) in a private temp directory, and checks it. Returns the packs, their rows and the
 * pack-level findings.
 */
export function collectPacks(
  reader: Pick<CommitReader, "list" | "read">,
  grader: SiteGrader,
  validateRuns: (
    runsDir: string,
    expect: number,
  ) => { ok: boolean; detail: string } = validateRunsLive,
): CollectedPacks {
  const byPack = new Map<string, string[]>();
  const anchors = new Map<string, string>();
  for (const path of reader.list(`${PACKS_ROOT}/`)) {
    if (!isPackPath(path)) continue;
    const [top, ...rest] = path.slice(PACKS_ROOT.length + 1).split("/") as [string, ...string[]];
    if (top === ANCHORS_DIR) {
      if (rest.length === 1 && (rest[0] as string).endsWith(".jsonl"))
        anchors.set((rest[0] as string).slice(0, -".jsonl".length), path);
      continue;
    }
    byPack.set(top, [...(byPack.get(top) ?? []), path]);
  }
  const packs: PackReport[] = [];
  const rows: SiteResultRow[] = [];
  const refusals: string[] = [];
  if (byPack.size === 0) return { packs, rows, refusals };

  const tmp = mkdtempSync(join(tmpdir(), "myco-site-packs-"));
  try {
    for (const name of [...byPack.keys()].sort()) {
      const packPath = `${PACKS_ROOT}/${name}`;
      const anchor = anchors.get(name);
      const paths = [...(byPack.get(name) as string[]), ...(anchor === undefined ? [] : [anchor])];
      const files = paths.map((path) => ({ path, bytes: reader.read(path) }));
      for (const f of files) {
        const dest = join(tmp, f.path.slice(PACKS_ROOT.length + 1));
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, f.bytes, { flag: "wx" });
      }
      const sha256 = packDigest(files);
      packs.push({ pack: packPath, sha256, files: files.length });
      const errors: string[] = [];
      const label = nonResultLabel(name);
      if (label !== null)
        errors.push(`the pack's name carries the non-result label "${label}": never a result`);
      for (const marker of NON_RESULT_MARKERS)
        if (paths.includes(`${packPath}/${marker}`))
          errors.push(`the pack carries a ${marker} marker: a non-result run is never a result`);
      const schema = manifestSchema(files.find((f) => f.path === `${packPath}/pack.json`)?.bytes);
      if (schema === AB_PACK_SCHEMA) {
        errors.push(
          "a corrections A/B pack (myco.m2.ab-pack/1) is experiment-only and never a site result",
        );
        refusals.push(...errors.map((e) => `${packPath}: ${e}`));
        continue;
      }
      const dir = join(tmp, name);
      const input = readPack(dir, validateRuns);
      const result = checkPack(input);
      errors.push(...result.errors);
      errors.push(...packProvenanceErrors(dir, input.arm).map((e) => `provenance: ${e}`));

      const taskSet = single(input.arm, "taskSetVersion");
      const model = single(input.arm, "plannerModelId");
      const graded = single(input.grades, "graderVersion");
      if (taskSet.value === null)
        errors.push(`arm rows name ${taskSet.seen.length} task sets: a result names exactly one`);
      if (model.value === null)
        errors.push(
          `arm rows name ${model.seen.length} planner models: a result names exactly one`,
        );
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
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { packs, rows, refusals };
}

/**
 * The offline supervisor ledger for a measured-R1 results root that `scripts/r1-supervise.sh` did
 * not drive (outer-loop ruling 2026-12-09 14:2xZ on #1242, N8 / #1236). `gradeMeasuredR1Root`
 * (src/benchmark/upstream/r1-attempts.ts) joins RECORD.md with `supervise/ledger.tsv` and refuses
 * a root without one; this writes that ledger, once, from the supervisor's own cause rules.
 *
 * For each RECORD.md line, in append order, it runs the supervisor classifier
 * (`scripts/r1-supervise-classify.ts`, from this checkout) on `<root>/<run id>` as the supervisor's
 * `subscription_class` does (`"$TSX" "$CLASSIFY" "$ROOT/<run id>"`: one process per run, that one
 * argument, stdout only, stderr dropped, trailing newlines dropped). It loads the script with
 * node's tsx loader (`node --import tsx`, the classifier's own documented form) and
 * TSX_DISABLE_CACHE=1 rather than the tsx CLI: same classifier and output, but no IPC socket or
 * cache in TMPDIR (the CLI's socket fails on a long TMPDIR, which would make every line
 * CLASSIFIER_FAILED). It maps the answer as the supervisor's `classify()` does for a recorded run:
 *  - `CLEAN` is `RECORDED`;
 *  - `USAGE_LIMIT`, `POSSIBLE_USAGE_LIMIT`, `TRANSIENT_RATE_LIMIT`, `AUTH`, `BILLING` and
 *    `UNREADABLE` pass through unchanged;
 *  - a non-zero exit, a signal, a spawn error or any other output is `CLASSIFIER_FAILED` (never a
 *    guess). The supervisor's shell does this with `|| echo CLASSIFIER_FAILED` and `*)`.
 * Task and arm come from the RECORD.md line. Each ledger line is what `ledger_add` writes:
 * `<run id>\t<cause>\t<task id>\t<arm id>\t<date -u +%FT%TZ>\n`.
 *
 * Refusals (nothing is written):
 *  - the root looks live (in place only): a process (`ps`) runs `plan/orch.sh`,
 *    `r1-supervise.sh`, `r1-evidence-watchdog.sh` or `r1-evidence-drive.sh` with the root on its
 *    command line; `plan/PAUSE` exists; a `drive-logs/<run id>.watchdog.log` has no
 *    `WATCHDOG ... END driver_exit=` line (an unfinished trial); or the VM lock file
 *    (`MYCO_VM_LOCK_PATH`, default /tmp/myco-win11.vm.lock, as scripts/vm-lock.sh) names a run in
 *    the root and its holder pid is alive or unreadable. The lock file is only read: vm-lock.sh
 *    leaves its last holder's text in place, so a dead holder naming the last trial is a
 *    finished run, not a live one;
 *  - `supervise/ledger.tsv` already exists (never overwritten; the final write is exclusive), or
 *    `supervise` exists and is not a real directory;
 *  - RECORD.md is missing, not a regular file, or fails `parseRecordLines` (the grader's parser);
 *  - the classifier or its tsx is missing from this checkout.
 *
 * `--copy-to <dir>` copies instead of writing in place, for a root that is still live: it reads
 * RECORD.md once (complete lines only), copies that text and each listed run directory into the
 * new directory `<dir>` (which must not exist and must not be inside the root), and writes the
 * ledger there. A RECORD.md line is the driver's last act, after the trial's processes are gone,
 * so every copied run is finished. The live root is only read.
 *
 *   node_modules/.bin/tsx scripts/r1-offline-ledger.ts <results root> [--copy-to <dir>]
 *
 * Prints one `<cause>\t<count>` line per cause and the ledger path. Exit: 0 ledger written;
 * 1 ledger written, but at least one line is CLASSIFIER_FAILED; 2 usage, missing classifier, or a
 * bad RECORD.md or copy target; 3 the root looks live; 4 the ledger already exists.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseRecordLines,
  R1_RECORD_FILE,
  R1_SUPERVISE_LEDGER_FILE,
  type R1RecordLine,
} from "../src/benchmark/upstream/r1-attempts.ts";
import { isEntryPoint } from "./entry-point.ts";

const HERE = resolve(import.meta.dirname, "..");
export const CLASSIFIER = join(HERE, "scripts/r1-supervise-classify.ts");
/** tsx's node loader (the package's "." export). */
export const TSX_LOADER = join(HERE, "node_modules/tsx/dist/loader.mjs");
export const DEFAULT_CLASSIFIER: readonly string[] = [
  process.execPath,
  "--import",
  pathToFileURL(TSX_LOADER).href,
  CLASSIFIER,
];
export const DEFAULT_VM_LOCK = "/tmp/myco-win11.vm.lock";

/** Classifier words the supervisor writes to the ledger unchanged (its `classify()` case). */
const PASS_THROUGH: ReadonlySet<string> = new Set([
  "USAGE_LIMIT",
  "POSSIBLE_USAGE_LIMIT",
  "TRANSIENT_RATE_LIMIT",
  "AUTH",
  "BILLING",
  "UNREADABLE",
]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LIVE_SCRIPTS = [
  "plan/orch.sh",
  "r1-supervise.sh",
  "r1-evidence-watchdog.sh",
  "r1-evidence-drive.sh",
];

export interface OfflineLedgerOptions {
  readonly root: string;
  /** Copy RECORD.md and the listed run directories here and write the ledger in the copy. */
  readonly copyTo?: string;
  /** The VM lock file to read (default: MYCO_VM_LOCK_PATH, else /tmp/myco-win11.vm.lock). */
  readonly lockFile?: string;
  /** The classifier command; the run directory is appended (default: DEFAULT_CLASSIFIER). */
  readonly classifier?: readonly string[];
  /** Command lines of running processes (default: `ps -A -o command=`). */
  readonly processes?: () => readonly string[];
  readonly now?: () => Date;
}

export interface OfflineLedgerLine {
  readonly runId: string;
  readonly cause: string;
  readonly taskId: string;
  readonly arm: string;
}

export type OfflineLedgerResult =
  | {
      readonly ok: true;
      readonly ledgerPath: string;
      readonly lines: readonly OfflineLedgerLine[];
      readonly counts: Readonly<Record<string, number>>;
    }
  | { readonly ok: false; readonly exit: 2 | 3 | 4; readonly codes: readonly string[] };

/** `date -u +%FT%TZ`. */
export const utcStamp = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The ledger cause for one classifier run, as the supervisor's shell maps it. */
export function causeOf(status: number | null, stdout: string | null, failed: boolean): string {
  if (failed || status !== 0 || stdout === null) return "CLASSIFIER_FAILED";
  const word = stdout.replace(/\n+$/, "");
  if (word === "CLEAN") return "RECORDED";
  return PASS_THROUGH.has(word) ? word : "CLASSIFIER_FAILED";
}

function classify(cmd: readonly string[], runDir: string): string {
  const [bin, ...args] = cmd;
  if (bin === undefined) return "CLASSIFIER_FAILED";
  const r = spawnSync(bin, [...args, runDir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, TSX_DISABLE_CACHE: "1" },
    timeout: 300_000,
    maxBuffer: 1 << 20,
  });
  return causeOf(r.status, r.stdout, r.error !== undefined || r.signal !== null);
}

function defaultProcesses(): readonly string[] {
  const r = spawnSync("ps", ["-A", "-o", "command="], { encoding: "utf8", maxBuffer: 16 << 20 });
  // Fail closed: a process list that cannot be read is treated as a live root.
  if (r.status !== 0 || typeof r.stdout !== "string") return ["<ps failed> plan/orch.sh <unknown>"];
  return r.stdout.split("\n");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const isRealDir = (p: string) => existsSync(p) && lstatSync(p).isDirectory();

/** Reasons the root looks live; empty when it does not. */
export function liveRootCodes(
  root: string,
  lockFile: string,
  processes: () => readonly string[],
): string[] {
  const codes: string[] = [];
  const paths = new Set([resolve(root)]);
  try {
    paths.add(realpathSync(root));
  } catch {}
  for (const line of processes()) {
    if (!LIVE_SCRIPTS.some((s) => line.includes(s))) continue;
    if ([...paths].some((p) => line.split(/\s+/).some((a) => a === p || a.startsWith(`${p}/`)))) {
      codes.push(`LIVE_PROCESS:${line.trim().slice(0, 1000)}`);
    }
  }
  if (existsSync(join(root, "plan", "PAUSE"))) codes.push("LIVE_PLAN_PAUSE");
  const logs = join(root, "drive-logs");
  if (isRealDir(logs)) {
    for (const name of readdirSync(logs).sort()) {
      if (!name.endsWith(".watchdog.log") || name.includes(".watchdog.refused-")) continue;
      const text = readFileSync(join(logs, name), "utf8");
      if (!/WATCHDOG.*END driver_exit=/.test(text)) {
        codes.push(`LIVE_UNFINISHED_TRIAL:${name.slice(0, -".watchdog.log".length)}`);
      }
    }
  }
  if (existsSync(lockFile)) {
    const text = readFileSync(lockFile, "utf8").trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const named = tokens
      .flatMap((t) => [t, t.replace(/^r1-evidence-drive-/, "")])
      .filter(
        (t) =>
          ID.test(t) && (existsSync(join(root, t)) || existsSync(join(logs, `${t}.watchdog.log`))),
      );
    if (named.length > 0) {
      const pid = /^[1-9][0-9]*$/.test(tokens[0] ?? "") ? Number(tokens[0]) : null;
      if (pid === null || pidAlive(pid)) codes.push(`LIVE_VM_LOCK:${named[0]}`);
    }
  }
  return codes;
}

function readRecord(root: string): { ok: true; text: string } | { ok: false; code: string } {
  const p = join(root, R1_RECORD_FILE);
  if (!existsSync(p)) return { ok: false, code: "RECORD_MISSING" };
  if (!lstatSync(p).isFile()) return { ok: false, code: "RECORD_NOT_REGULAR_FILE" };
  return { ok: true, text: readFileSync(p, "utf8") };
}

const ledgerExists = (dir: string) => existsSync(join(dir, R1_SUPERVISE_LEDGER_FILE));

/** Write `<dir>/supervise/ledger.tsv` for RECORD lines (dir already checked). */
function writeLedger(
  dir: string,
  records: readonly R1RecordLine[],
  cmd: readonly string[],
  now: () => Date,
): OfflineLedgerResult {
  const sup = join(dir, dirname(R1_SUPERVISE_LEDGER_FILE));
  if (existsSync(sup) && !isRealDir(sup)) {
    return { ok: false, exit: 2, codes: ["SUPERVISE_NOT_A_DIRECTORY"] };
  }
  const lines: OfflineLedgerLine[] = records.map((r) => ({
    runId: r.runId,
    cause: classify(cmd, join(dir, r.runId)),
    taskId: r.taskId,
    arm: r.arm,
  }));
  const text = lines
    .map((l) => `${l.runId}\t${l.cause}\t${l.taskId}\t${l.arm}\t${utcStamp(now())}\n`)
    .join("");
  mkdirSync(sup, { recursive: true });
  const ledgerPath = join(dir, R1_SUPERVISE_LEDGER_FILE);
  try {
    writeFileSync(ledgerPath, text, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      return { ok: false, exit: 4, codes: ["LEDGER_EXISTS"] };
    }
    throw e;
  }
  const counts: Record<string, number> = {};
  for (const l of lines) counts[l.cause] = (counts[l.cause] ?? 0) + 1;
  return { ok: true, ledgerPath, lines, counts };
}

/** Write the offline ledger for a results root (module comment). */
export function writeOfflineLedger(opts: OfflineLedgerOptions): OfflineLedgerResult {
  const root = opts.root;
  const cmd = opts.classifier ?? DEFAULT_CLASSIFIER;
  const now = opts.now ?? (() => new Date());
  if (!isRealDir(root)) return { ok: false, exit: 2, codes: ["RESULTS_ROOT_MISSING"] };
  if (!opts.classifier && !(existsSync(TSX_LOADER) && existsSync(CLASSIFIER))) {
    return { ok: false, exit: 2, codes: ["CLASSIFIER_MISSING"] };
  }
  const record = readRecord(root);
  if (!record.ok) return { ok: false, exit: 2, codes: [record.code] };

  if (opts.copyTo === undefined) {
    if (ledgerExists(root)) return { ok: false, exit: 4, codes: ["LEDGER_EXISTS"] };
    const live = liveRootCodes(
      root,
      opts.lockFile ?? process.env.MYCO_VM_LOCK_PATH ?? DEFAULT_VM_LOCK,
      opts.processes ?? defaultProcesses,
    );
    if (live.length > 0) return { ok: false, exit: 3, codes: live };
    const parsed = parseRecordLines(record.text);
    if (!parsed.ok) return { ok: false, exit: 2, codes: parsed.codes };
    return writeLedger(root, parsed.value, cmd, now);
  }

  // Copy mode: the root is only read.
  const dest = resolve(opts.copyTo);
  if (existsSync(dest)) return { ok: false, exit: 2, codes: ["COPY_TARGET_EXISTS"] };
  if (!isRealDir(dirname(dest)))
    return { ok: false, exit: 2, codes: ["COPY_TARGET_PARENT_MISSING"] };
  const realRoot = realpathSync(root);
  const destIn = join(realpathSync(dirname(dest)), relative(dirname(dest), dest));
  if (destIn === realRoot || destIn.startsWith(realRoot + sep)) {
    return { ok: false, exit: 2, codes: ["COPY_TARGET_INSIDE_ROOT"] };
  }
  // Complete lines only: a line being appended right now is left for a later copy.
  const text = record.text.slice(0, record.text.lastIndexOf("\n") + 1);
  const parsed = parseRecordLines(text);
  if (!parsed.ok) return { ok: false, exit: 2, codes: parsed.codes };
  mkdirSync(dest);
  writeFileSync(join(dest, R1_RECORD_FILE), text, { flag: "wx" });
  for (const r of parsed.value) {
    const src = join(root, r.runId);
    // A missing run directory stays missing: the classifier reads it as UNREADABLE.
    if (!existsSync(src)) continue;
    cpSync(src, join(dest, r.runId), {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
  }
  return writeLedger(dest, parsed.value, cmd, now);
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  let root: string | undefined;
  let copyTo: string | undefined;
  let bad = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--copy-to" && args[i + 1] !== undefined) copyTo = args[++i];
    else if (!a.startsWith("--") && root === undefined) root = a;
    else bad = true;
  }
  if (bad || root === undefined) {
    process.stderr.write("Usage: r1-offline-ledger.ts <results root> [--copy-to <dir>]\n");
    process.exit(2);
  }
  const r = writeOfflineLedger({ root, ...(copyTo === undefined ? {} : { copyTo }) });
  if (!r.ok) {
    process.stderr.write(`REFUSED: ${r.codes.join("\n  ")}\n`);
    process.exit(r.exit);
  }
  for (const [cause, n] of Object.entries(r.counts).sort())
    process.stdout.write(`${cause}\t${n}\n`);
  process.stdout.write(`TOTAL\t${r.lines.length}\nLEDGER\t${r.ledgerPath}\n`);
  process.exit(r.counts.CLASSIFIER_FAILED ? 1 : 0);
}

/**
 * Track Q (replayable proof): a bundle's input (`ProofRunInput`) from an R1 pilot run directory
 * (#674). The first writer of `RUN.json` that reads what a real run leaves on disk, so the Q1
 * integrity bar ("100% of bundles from the measurement run verify") can be measured on real
 * runs once they exist. This module only READS the run directory; it changes no runner file,
 * and `writePilotBundle` refuses an output path inside the run directory or its external
 * anchor directory (`assertPilotOutside`), so `export-pilot` has no write path into either.
 * `trials/`, `trials/<trialKey>/`, the progress ledger and #518's ledger must not be symlinks.
 * The run directory is resolved to its real path once and must be a directory there (else
 * refused, before anything is read); it is pinned by device and inode, and every run file is
 * read through that path, each read pinned too (`readPinned`) and refused unless the file's real
 * path is the path it was read by, so a component of that path that was a directory at the pin
 * and is a link at the read cannot send a read elsewhere (#1005 B6). `writePilotBundle` is given
 * those directories and the run's anchor directory found from that real path, so a link to the
 * run that changes during the command cannot narrow what `--out` is checked against (#851 round
 * 2 B3, #1005 B4). The anchor file itself is found from the run as named, and its read is pinned.
 *
 * The run directory is the R1 pilot's `--out`, or one corrections A/B arm directory (the same
 * runner writes both). Read, for one trial key:
 *
 *  - `pilot-progress.jsonl` (`src/pilot/ledger.ts`, read with its own `loadLedger`): the
 *    header's `simulated` flag, the trial's start line (task id, run id) and its end line with
 *    the arm row (arm, `persistedSha256`). An open attempt (no end), an end without an arm row
 *    (a crash closure) or an arm row for another trial or task is refused.
 *  - the `SIMULATED` marker file: if present, the run is simulated whatever the header says
 *    (fail toward "never evidence").
 *  - `trials/<trialKey>/gate-tasks.json` (the gate registry the harness wrote for the trial)
 *    and `trials/<trialKey>/doc.csv` (the document captured after stop, the bytes the grader
 *    reads): evidence records, by digest only, with their paths relative to the trial
 *    directory, so `verify --evidence-dir <run>/trials/<trialKey>` re-checks the files.
 *    `doc.csv` must hash to the arm row's `persistedSha256`, and must be absent when that is
 *    null. `gate-tasks.json` must hash to the arm row's `gateTasksSha256` when the row records
 *    one (#737 item 2; rows written before #737 record none). Each must be a regular file (a
 *    symlink is refused).
 *  - `trials/<trialKey>/gate-result.json` (#737 item 1, `src/pilot/gate-result.ts`): the gate's
 *    post-stop result, codes only, which the runner writes exactly when the gate decided and
 *    binds by `gateResultSha256` on the arm row. It becomes an evidence record and a verdict
 *    record (see below).
 *  - `attempts.jsonl` (#518), when present: the ledger, with the head taken from its EXTERNAL
 *    anchor (`anchorPathFor`, outside the run directory), checked by #518's own `verifyAnchor`.
 *    A ledger with no anchor, or one that disagrees with it, is refused. The R1 pilot alone
 *    does not write #518's ledger (only the A/B arm directories do), so its bundles carry none.
 *
 * The verdict record (#737 item 1). A Q verdict record needs the gate's reason codes, evidence
 * refs and oracle (`verified` requires `ORACLE_PASS`), and codes are never inferred or invented.
 * So it is carried only from a `gate-result.json` the arm row binds (`gateResultSha256`): the
 * file must hash to that digest, parse as the closed codes-only shape (`parseGateResultRecord`),
 * name this trial's task and run, agree with the arm row's gate verdict, and any persisted-state
 * ref in it must be the arm row's `persistedSha256`; a `verified` must cite that document; an
 * oracle it names must be the bound `gate-tasks.json` entry's (family, version, spec digest). In a
 * run whose progress header carries `GATE_BINDING`, the trial's task is the one its trial key
 * names under the header's `trialKeyPrefix`, and the header's `gateTasks` (both written from the
 * plan before any trial) says per task which digest `gateTasksSha256` must be and whether the
 * trial must bind a gate decision; a row that disagrees, or a start line that names another task,
 * attempt or run id than its key, is refused, whatever its own `gate` says (`checkGateBinding`).
 * The progress
 * ledger has no external anchor, so a consistent rewrite of it and the trial files together is
 * not detected (stated limit, docs/architecture/replayable-proof.md). The record cites the `gate-result` evidence
 * and, when its persisted-state ref is the captured document, `persisted-doc`. A row with no
 * `gateResultSha256` (the gate did not decide, or a row written before #737) carries no verdict
 * record, and a `gate-result.json` on disk that the row does not bind is refused.
 * `pilotProofInput` reports which as `verdictCarried`.
 *
 * Every refusal is a `ProofExportError` with a code and a structural message: never a path, a
 * key or a value from the directory (the loader's own errors, which quote the path, are
 * replaced).
 */
import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { benchmarkArmRowSchema } from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import { buildRegistry, type TaskEntry } from "../gate/gate.ts";
import { anchorPathFor, type LedgerHead, verifyAnchor } from "../m2/attempt-ledger.ts";
import {
  GATE_BINDING,
  GATE_RESULT_FILE,
  GATE_TASKS_FILE,
  type GateResultRecord,
  headerGateTask,
  headerTrialOf,
  parseGateResultRecord,
  TRIAL_KEY_PREFIX,
} from "../pilot/gate-result.ts";
import {
  type AttemptRecord,
  type LedgerState,
  PROGRESS_FILE,
  parseLedger,
} from "../pilot/ledger.ts";
import { SIMULATED_FILE } from "../pilot/runner.ts";
import { ProofExportError, type ProofRunInput, type ProofStep } from "./bundle.ts";
import { CLOSED_ID } from "./closed.ts";
import { parseLedgerJsonl, sha256Hex, verifyLedgerChain } from "./ledger.ts";
import {
  type FixedRoot,
  isInside,
  readPinned,
  realOf,
  refuseSymlinkOut,
  replaceFile,
  resolveOut,
  UNRESOLVABLE_ROOT,
} from "./safe-out.ts";

/** The #518 ledger file of an arm directory (`R1AttemptSink`, `src/pilot/ab.ts`). */
export const PILOT_ATTEMPTS_FILE = "attempts.jsonl";
/** The gate registry the runner writes into each trial directory (the runner's own name). */
export const PILOT_GATE_TASKS_FILE = GATE_TASKS_FILE;
/** The gate's post-stop result, codes only, the runner writes when the gate decided (#737). */
export const PILOT_GATE_RESULT_FILE = GATE_RESULT_FILE;
/** The captured document the runner writes into each trial directory (`GATE_STATE_FILE`). */
export const PILOT_DOC_FILE = "doc.csv";

/** Closed evidence ids and kinds of a pilot bundle (constants of this code, not run values). */
export const PILOT_EVIDENCE = {
  gateTasks: { evidenceId: "gate-tasks", evidenceKind: "gate-registry" },
  doc: { evidenceId: "persisted-doc", evidenceKind: "persisted-document" },
  gateResult: { evidenceId: "gate-result", evidenceKind: "gate-result" },
} as const;

export interface PilotProofInput {
  readonly input: ProofRunInput;
  /** Where `verify --evidence-dir` re-checks this bundle's evidence: the trial directory. */
  readonly evidenceDir: string;
  /** Whether the bundle carries a verdict record from a bound `gate-result.json` (see header). */
  readonly verdictCarried: boolean;
  /**
   * The input directories fixed by what was actually read (#851 round 2 B3): the run's real
   * directory (pinned by device and inode) and its anchor's directory, and the real directory of
   * every file read (`readPinned`). `writePilotBundle` checks `--out` against them too.
   */
  readonly roots: readonly FixedRoot[];
}

/** The code of a pinned read whose real directory cannot be confirmed: the write is unsafe. */
const PIN_CODE = "PROOF_PILOT_OUT";

const fail = (code: string, message: string): never => {
  throw new ProofExportError(code, message);
};

/** Whether a directory entry exists at `path` (a symlink counts, even a dangling one). */
function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Refuse `path` when it is a symlink (dangling or not); absent is allowed. */
function refuseSymlink(path: string, code: string, what: string): void {
  if (entryExists(path) && lstatSync(path).isSymbolicLink()) fail(code, `${what} is a symlink`);
}

/**
 * Refuse an output path that would write into the run: inside `runDir` or inside the directory
 * of its external #518 anchor. The output path is resolved once, the way the kernel resolves it
 * (`resolveOut`: a `..` after a symlink, or one the kernel could not resolve, is refused); each
 * root is compared as the kernel and as a textual reader would reach it (`isInside`). A symlink
 * at the output path itself is refused outright (a dangling one would otherwise create its
 * target). `export-pilot` never writes into what it reads.
 */
export function assertPilotOutside(runDir: string, out: string): void {
  const target = resolveOut(out, "PROOF_PILOT_OUT");
  refuseSymlinkOut(target, "PROOF_PILOT_OUT");
  for (const root of pilotRoots(runDir))
    if (isInside(target, root)) fail("PROOF_PILOT_OUT", "the output path is inside the run");
}

/** The directory of `dir`'s external anchor, or `UNRESOLVABLE_ROOT` when it cannot be formed. */
function anchorDirOf(dir: string): string {
  try {
    return dirname(anchorPathFor(dir));
  } catch {
    // `path.resolve` of a relative path needs the working directory, which may be gone (#851 N2).
    return UNRESOLVABLE_ROOT;
  }
}

/**
 * The path roots of `export-pilot`: the run directory and its anchor's directory, each as named
 * and the anchor's also from the run's real path. They are resolved when they are checked, so
 * they cover the run as its path names it then; what was actually read is covered by the
 * `FixedRoot`s of `pilotProofInput` (see `safe-out.ts`).
 */
function pilotRoots(runDir: string): string[] {
  const realRun = realOf(runDir);
  return [
    runDir,
    anchorDirOf(runDir),
    // An unresolvable run directory contributes a root that contains everything, never the run
    // as named (#834 B1).
    realRun === undefined ? UNRESOLVABLE_ROOT : anchorDirOf(realRun),
  ];
}

/**
 * Write a pilot bundle to `out` after `assertPilotOutside`, through a temporary file in the
 * real directory of the resolved target and a rename onto it: the rename replaces the directory
 * entry, so an existing `out` that is a hard link to a run file is unlinked, never written through.
 * `replaceFile` is given the path roots and `read` (the `roots` of `pilotProofInput`: the
 * directories actually read) and checks them again immediately before the rename (#793; the
 * remaining window is stated in `safe-out.ts`).
 */
export function writePilotBundle(
  runDir: string,
  out: string,
  text: string,
  read: readonly FixedRoot[] = [],
): void {
  assertPilotOutside(runDir, out);
  replaceFile(out, text, [...pilotRoots(runDir), ...read], "PROOF_PILOT_OUT");
}

/**
 * Refuse (`PIN_CODE`) a pinned read of a run file whose real path is not the path it was read
 * by (#1005 B6). Every run file is read as a path under the pinned real run directory, so the
 * two are equal unless a component of that path (the run directory itself, or one above it) was
 * a directory when it was pinned and a link when the file was opened: the file then came from
 * another directory, whose anchor directory is not a fixed root.
 */
function assertReadAt(root: FixedRoot, path: string): void {
  if (root.pin?.real !== path)
    fail(PIN_CODE, "an input file was not read from the pinned run directory");
}

/**
 * Read `path` pinned (`readPinned`), adding the directory it was read from to `roots`. A run
 * file (`inRun`) must be read at `path` itself (`assertReadAt`); the anchor lies outside the run.
 */
function readInto(path: string, roots: FixedRoot[], inRun: boolean): Buffer {
  const { bytes, root } = readPinned(path, PIN_CODE);
  if (inRun) assertReadAt(root, path);
  roots.push(root);
  return bytes;
}

/** The bytes of a regular file under the trial directory, or null when it is absent. */
function regularFile(path: string, name: string, roots: FixedRoot[]): Uint8Array | null {
  if (!existsSync(path)) {
    // `existsSync` follows links: a dangling symlink reads as absent, so look at the link too.
    try {
      lstatSync(path);
    } catch {
      return null;
    }
    return fail("PROOF_PILOT_EVIDENCE", `${name} is not a regular file`);
  }
  if (!lstatSync(path).isFile()) fail("PROOF_PILOT_EVIDENCE", `${name} is not a regular file`);
  return new Uint8Array(readInto(path, roots, true));
}

/**
 * Resolve the run directory once and pin it (#851 round 2 B3): its real path, which must be an
 * existing entry (else refused, `PROOF_PILOT_OUT`), is the directory every run file is read
 * through. That directory and its anchor's directory are added to `roots` (fixed, the
 * directory pinned by its device and inode). An entry that is not a directory is refused
 * (`PROOF_PILOT_PROGRESS`, it holds no progress ledger) and nothing is read: reading it as named
 * would read through a path that pinned nothing, which a raced link can turn back into the real
 * run, leaving that run's anchor directory uncovered (#1005 B4). A directory pinned here can
 * still be replaced by a link before a read; each read is therefore bound to this path
 * (`assertReadAt`, #1005 B6).
 */
function pinRunDir(runDir: string, roots: FixedRoot[]): string {
  const real = realOf(runDir);
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = real === undefined ? undefined : lstatSync(real);
  } catch {
    st = undefined;
  }
  if (real === undefined || st === undefined)
    return fail(PIN_CODE, "the run directory cannot be confirmed");
  if (!st.isDirectory()) return fail("PROOF_PILOT_PROGRESS", "the run is not a directory");
  // `real` is an absolute real path, so its anchor's directory is too.
  roots.push(
    { dir: real, pin: { real, dev: st.dev, ino: st.ino } },
    { dir: dirname(anchorPathFor(real)) },
  );
  return real;
}

/** The progress ledger, read pinned (the directory it was read from is added to `roots`). */
function loadProgress(runDir: string, roots: FixedRoot[]): LedgerState {
  const path = join(runDir, PROGRESS_FILE);
  refuseSymlink(path, "PROOF_PILOT_PROGRESS", "the progress ledger");
  if (!existsSync(path)) return fail("PROOF_PILOT_PROGRESS", "the run has no progress ledger");
  let read: ReturnType<typeof readPinned>;
  try {
    read = readPinned(path, PIN_CODE);
  } catch (e) {
    if (e instanceof ProofExportError) throw e;
    return fail("PROOF_PILOT_PROGRESS", "the progress ledger does not load");
  }
  assertReadAt(read.root, path);
  roots.push(read.root);
  try {
    return parseLedger(read.bytes.toString("utf8"), path);
  } catch {
    // The loader's message quotes the path and line: never passed on.
    return fail("PROOF_PILOT_PROGRESS", "the progress ledger does not load");
  }
}

function findAttempt(state: LedgerState, trialKey: string): AttemptRecord {
  const found: AttemptRecord[] = [];
  for (const list of state.byTask.values())
    for (const r of list) if (r.start.trialKey === trialKey) found.push(r);
  if (found.length !== 1)
    fail("PROOF_PILOT_TRIAL", `the trial key is in the progress ledger ${found.length} times`);
  return found[0] as AttemptRecord;
}

function readJsonlLines(
  path: string,
  code: string,
  what: string,
  roots: FixedRoot[],
  inRun: boolean,
): unknown[] {
  const parsed = parseLedgerJsonl(readInto(path, roots, inRun).toString("utf8"));
  if (parsed.errors.length > 0) fail(code, `${what} has a line that is not JSON`);
  return parsed.lines;
}

/** #518's ledger and its external anchor's last head, or undefined when there is no ledger. */
function loadAttemptLedger(
  at: string,
  runDir: string,
  trialKey: string,
  roots: FixedRoot[],
): { lines: unknown[]; head: LedgerHead; trialKey: string } | undefined {
  // The ledger is read where the run is read (`at`); its anchor is found from the run as named.
  const path = join(at, PILOT_ATTEMPTS_FILE);
  if (!entryExists(path)) return undefined;
  // A symlink (even a dangling one, which `existsSync` would read as "no ledger") is refused.
  if (!lstatSync(path).isFile())
    fail("PROOF_LEDGER_CHAIN", "the attempt ledger is not a regular file");
  const lines = readJsonlLines(path, "PROOF_LEDGER_CHAIN", "the attempt ledger", roots, true);
  const anchorPath = anchorPathFor(runDir);
  if (!existsSync(anchorPath))
    return fail("PROOF_LEDGER_ANCHOR", "the attempt ledger has no external anchor");
  const anchor = readJsonlLines(
    anchorPath,
    "PROOF_LEDGER_ANCHOR",
    "the external anchor",
    roots,
    false,
  );
  const { events, errors } = verifyLedgerChain(lines);
  if (errors.length > 0) fail("PROOF_LEDGER_CHAIN", errors.join("; "));
  // #518's messages may quote a value: only their count is passed on.
  const anchorErrors = verifyAnchor(anchor, events, undefined);
  if (anchorErrors.length > 0)
    fail(
      "PROOF_LEDGER_ANCHOR",
      `the attempt ledger disagrees with its external anchor (${anchorErrors.length} issues)`,
    );
  const last = anchor.at(-1) as LedgerHead;
  return { lines, head: { events: last.events, headSha256: last.headSha256 }, trialKey };
}

/**
 * Build the `ProofRunInput` of one trial of a pilot run directory (see the header). The result
 * goes through `exportProofBundle` like any `RUN.json`: the allowlist, the identity guard and
 * the self-verify all still apply.
 */
export function pilotProofInput(runDir: string, trialKey: string): PilotProofInput {
  // The trial key names a directory: only a closed id (no separator, no `..`) is joined.
  if (!CLOSED_ID.test(trialKey)) fail("PROOF_PILOT_TRIAL", "the trial key is not a closed id");
  const roots: FixedRoot[] = [];
  // Every run file is read through the run's real path, resolved once and a directory there: a
  // raced link to the run cannot send one read to another directory (#851 round 2 B3, #1005 B4).
  // The anchor keeps its own path.
  const at = pinRunDir(runDir, roots);
  const state = loadProgress(at, roots);
  if (state.header === null) fail("PROOF_PILOT_PROGRESS", "the progress ledger has no header");
  const record = findAttempt(state, trialKey);
  const end = record.end;
  if (end === null) return fail("PROOF_PILOT_OPEN", "the trial has no end (still open)");
  const row = end.armRow;
  if (row === null) return fail("PROOF_PILOT_OPEN", "the trial's end has no arm row");
  if (row.trialKey !== trialKey || row.taskId !== record.start.taskId)
    fail("PROOF_PILOT_MISMATCH", "the arm row is not this trial's");
  // #756: a plumbing-check run shows the plumbing works; it is never evidence, so it never
  // becomes a proof bundle (the Q bar is measured on measurement runs only).
  if (Object.hasOwn(state.header as object, "plumbing") || Object.hasOwn(row as object, "plumbing"))
    fail("PROOF_PILOT_PLUMBING", "a plumbing-check run is never evidence");

  const trialDir = join(at, "trials", trialKey);
  // The evidence files are read through these directories: neither may be a symlink.
  refuseSymlink(join(at, "trials"), "PROOF_PILOT_EVIDENCE", "the trials directory");
  refuseSymlink(trialDir, "PROOF_PILOT_EVIDENCE", "the trial directory");
  checkGateBinding(state.header, trialKey, record.start, end, row);
  const steps: ProofStep[] = [];
  const gateTasks = regularFile(
    join(trialDir, PILOT_GATE_TASKS_FILE),
    PILOT_GATE_TASKS_FILE,
    roots,
  );
  // #737 item 2: a row that binds the registry must find exactly those bytes on disk.
  if (row.gateTasksSha256 !== undefined) {
    if (gateTasks === null)
      fail("PROOF_PILOT_EVIDENCE", "the arm row bound a gate registry that is not on disk");
    else if (sha256Hex(gateTasks) !== row.gateTasksSha256)
      fail("PROOF_PILOT_EVIDENCE", "the gate registry on disk is not the one the arm row bound");
  }
  if (gateTasks !== null)
    steps.push({
      kind: "evidence",
      ...PILOT_EVIDENCE.gateTasks,
      mediaType: "application/json",
      path: PILOT_GATE_TASKS_FILE,
      content: gateTasks,
    });
  const doc = regularFile(join(trialDir, PILOT_DOC_FILE), PILOT_DOC_FILE, roots);
  if (row.persistedSha256 === null) {
    if (doc !== null)
      fail("PROOF_PILOT_EVIDENCE", "a document is on disk but the arm row recorded none");
  } else {
    if (doc === null)
      return fail("PROOF_PILOT_EVIDENCE", "the arm row recorded a document that is not on disk");
    // Hash here (not only in the bundle), so a swapped file is refused before export.
    if (sha256Hex(doc) !== row.persistedSha256)
      fail("PROOF_PILOT_EVIDENCE", "the document on disk is not the one the arm row recorded");
    steps.push({
      kind: "evidence",
      ...PILOT_EVIDENCE.doc,
      mediaType: "text/csv",
      path: PILOT_DOC_FILE,
      content: doc,
    });
  }
  if (steps.length === 0) fail("PROOF_PILOT_EVIDENCE", "the trial directory holds no evidence");
  const verdictSteps = gateResultSteps(trialDir, row, record, doc !== null, gateTasks, roots);
  steps.push(...verdictSteps);

  const simulated =
    // Any entry counts as the marker, even a dangling symlink (fail toward "never evidence").
    (state.header as { simulated: boolean }).simulated || entryExists(join(at, SIMULATED_FILE));
  const ledger = loadAttemptLedger(at, runDir, trialKey, roots);
  return {
    input: {
      runId: record.start.runId,
      taskId: record.start.taskId,
      arm: row.arm,
      simulated,
      steps,
      ...(ledger === undefined ? {} : { ledger }),
    },
    evidenceDir: join(runDir, "trials", trialKey),
    verdictCarried: verdictSteps.length > 0,
    roots,
  };
}

/**
 * The task `taskId` of a trial's `gate-tasks.json` as the gate's own `buildRegistry` reads it
 * (family, spec digest), or undefined when the file is absent, does not parse or lacks it.
 */
function boundGateTask(
  bytes: Uint8Array | null,
  taskId: string,
): { family: string; version: string; specSha256: string } | undefined {
  if (bytes === null) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
      tasks?: unknown;
    };
    if (!Array.isArray(parsed.tasks)) return undefined;
    const task = buildRegistry(parsed.tasks as TaskEntry[]).get(taskId);
    return task === undefined
      ? undefined
      : { family: task.family.id, version: task.family.version, specSha256: task.specSha256 };
  } catch {
    return undefined;
  }
}

type PilotEnd = NonNullable<AttemptRecord["end"]>;
type PilotArmRow = NonNullable<PilotEnd["armRow"]>;

/**
 * #737, round-2 D1: in a run whose progress header carries `GATE_BINDING`, what the row must
 * bind is read from the header's `gateTasks`, written by the runner from the plan before any
 * trial, never from the row being checked (its `gate` is as editable as its digests). Runs
 * written before #737 carry no marker and read as before; any other marker value, or a marked
 * header with no well-formed entry for the task, is refused (fail closed).
 *
 * #1001 (round-3 D1): "the task" is the one the trial key names under the header's
 * `trialKeyPrefix` (`headerTrialOf`), never the trial's own `start.taskId` or `armRow.taskId`,
 * which a rewrite of the trial's lines can retarget onto a task the gate does not register. A
 * marked header with no well-formed prefix, or a trial key that is not one the runner writes
 * under it, is refused; so is a start line whose task, attempt or run id is not the key's. Then:
 *  - the row must be schema-valid (`benchmarkArmRowSchema`), so a malformed `gate` never reads
 *    as "not called";
 *  - its `gateTasksSha256` must be the header's digest for the task;
 *  - a task the gate registers was always decided by the gate: the end is `decided`, the gate
 *    was called and the row binds `gateResultSha256`. A harness-faulted trial of such a task
 *    binds no gate decision, so it never exports (a harness fault is never evidence);
 *  - a task the gate does not register was never sent to the gate: `called` is false, and a
 *    decided row says `unregistrable`.
 */
function checkGateBinding(
  header: LedgerState["header"],
  trialKey: string,
  start: AttemptRecord["start"],
  end: PilotEnd,
  row: PilotArmRow,
): void {
  const binding = (header as { gateBinding?: unknown }).gateBinding;
  if (binding === undefined) return;
  if (binding !== GATE_BINDING)
    fail("PROOF_PILOT_PROGRESS", "the progress header names an unknown gate binding");
  const prefix = (header as { trialKeyPrefix?: unknown }).trialKeyPrefix;
  if (typeof prefix !== "string" || !TRIAL_KEY_PREFIX.test(prefix))
    fail("PROOF_PILOT_PROGRESS", "the progress header binds no trial-key prefix");
  const trial =
    headerTrialOf(header, trialKey) ??
    fail("PROOF_PILOT_MISMATCH", "the trial key is not one the runner writes under the header");
  if (start.taskId !== trial.taskId || start.attempt !== trial.attempt || start.runId !== trialKey)
    fail("PROOF_PILOT_MISMATCH", "the trial's task, attempt or run id is not its trial key's");
  const bound =
    headerGateTask(header, trial.taskId) ??
    fail("PROOF_PILOT_PROGRESS", "the progress header binds no gate registry for the task");
  if (validateSchema(row, benchmarkArmRowSchema).length > 0)
    fail("PROOF_PILOT_EVIDENCE", "the arm row is not schema-valid");
  if (row.gateTasksSha256 === undefined)
    fail("PROOF_PILOT_EVIDENCE", "the run binds the gate registry but the arm row bound none");
  if (row.gateTasksSha256 !== bound.sha256)
    fail("PROOF_PILOT_EVIDENCE", "the arm row's gate registry is not the one the header bound");
  const gate = row.gate;
  if (bound.registrable) {
    if (end.outcome !== "decided" || gate?.called !== true || row.gateResultSha256 === undefined)
      fail(
        "PROOF_PILOT_EVIDENCE",
        "the header registers the task with the gate but the trial binds no gate decision",
      );
  } else if (
    gate === null ||
    gate.called ||
    row.gateResultSha256 !== undefined ||
    (end.outcome === "decided" && gate.unregistrable !== true)
  )
    fail("PROOF_PILOT_EVIDENCE", "the header has the task unregistrable but the row disagrees");
}

/**
 * The `gate-result` evidence record and the verdict record of a trial whose arm row binds a
 * persisted gate result (#737 item 1), or none when it binds none (see the header for every
 * check). `docRecorded` says whether `persisted-doc` is already an evidence record.
 */
function gateResultSteps(
  trialDir: string,
  row: NonNullable<NonNullable<AttemptRecord["end"]>["armRow"]>,
  record: AttemptRecord,
  docRecorded: boolean,
  gateTasks: Uint8Array | null,
  roots: FixedRoot[],
): ProofStep[] {
  const bytes = regularFile(join(trialDir, PILOT_GATE_RESULT_FILE), PILOT_GATE_RESULT_FILE, roots);
  if (row.gateResultSha256 === undefined) {
    // An unbound result could say anything: it never becomes a verdict record.
    if (bytes !== null)
      fail("PROOF_PILOT_EVIDENCE", "a gate result is on disk but the arm row bound none");
    return [];
  }
  if (bytes === null)
    return fail("PROOF_PILOT_EVIDENCE", "the arm row bound a gate result that is not on disk");
  if (sha256Hex(bytes) !== row.gateResultSha256)
    fail("PROOF_PILOT_EVIDENCE", "the gate result on disk is not the one the arm row bound");
  const result: GateResultRecord | undefined = parseGateResultRecord(
    new TextDecoder("utf-8", { fatal: false }).decode(bytes),
  );
  if (result === undefined)
    return fail("PROOF_PILOT_VERDICT", "the gate result is not the closed codes-only shape");
  if (result.taskId !== record.start.taskId || result.runId !== record.start.runId)
    fail("PROOF_PILOT_VERDICT", "the gate result is for another task or run");
  if (row.gate === null || !row.gate.called || row.gate.verdict !== result.verdict)
    fail("PROOF_PILOT_VERDICT", "the gate result disagrees with the arm row's gate verdict");
  const persisted = result.evidenceRefs.filter((r) => r.kind === "persisted-state");
  if (persisted.some((r) => r.sha256 !== row.persistedSha256))
    fail("PROOF_PILOT_VERDICT", "the gate result's document is not the one the arm row recorded");
  // A `verified` is decided on the persisted document: its record always cites it.
  if (result.verdict === "verified" && (persisted.length === 0 || !docRecorded))
    fail("PROOF_PILOT_VERDICT", "a verified gate result cites no captured document");
  // Round-2 N5: the oracle that decided must be the bound registry's, for this task: its family
  // id and version and the spec digest the gate's own `buildRegistry` records from
  // `gate-tasks.json`.
  if (result.oracle !== undefined) {
    const task = boundGateTask(gateTasks, result.taskId);
    if (
      task === undefined ||
      task.family !== result.oracle.family ||
      task.version !== result.oracle.version ||
      task.specSha256 !== result.oracle.specSha256
    )
      fail("PROOF_PILOT_VERDICT", "the gate result's oracle is not the bound registry's spec");
  }
  const evidence: string[] = [PILOT_EVIDENCE.gateResult.evidenceId];
  if (docRecorded && persisted.length > 0) evidence.push(PILOT_EVIDENCE.doc.evidenceId);
  return [
    {
      kind: "evidence",
      ...PILOT_EVIDENCE.gateResult,
      mediaType: "application/json",
      path: PILOT_GATE_RESULT_FILE,
      content: bytes,
    },
    {
      kind: "verdict",
      taskId: result.taskId,
      runId: result.runId,
      verdict: result.verdict,
      accepted: result.accepted,
      reasonCodes: [...result.reasonCodes],
      evidence,
      ...(result.oracle === undefined ? {} : { oracle: { ...result.oracle } }),
    },
  ];
}

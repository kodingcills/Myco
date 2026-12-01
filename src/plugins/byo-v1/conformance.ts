/**
 * The t-v1 conformance runner (capability-spec-2 §2 T, registration bar; GitHub #1044).
 *
 * It is the one writer of `myco.plugins.t-v1-results/1` files. Every row it writes comes from
 * a step it executed itself, through the UNCHANGED plugin host (`registerPlugin`,
 * `runPluginOracle`, `runPluginReader`, the sandbox):
 *  - item 1 and the first half of item 2: `runByoV1` registers every byo-v1 plugin;
 *  - item 2: the example plugin, registered in place, runs every `ORACLE_TRIALS` task end to
 *    end on the mock path (its reader finds the target, a scripted agent saves, the host
 *    captures the bytes, its oracle judges them). Each row records the captured bytes, so the
 *    analysis grades them again with the independent check (`independent-check.ts`);
 *  - item 3: a registered copy of the example answers a control call, then each
 *    `CHANGE_CHECKS` edit is made and the same calls are recorded; each edit is undone (and
 *    the tree hash checked) before the next control;
 *  - item 4: the probe plugin (`probe-plugin.ts`) is registered and runs every
 *    `SANDBOX_PROBES` probe against a loopback listener, a file outside its directory, a repo
 *    file and the environment; the listener counts every connection; the controls show each
 *    probe can bite;
 *  - item 5: the mutation proof (`mutation-proof.ts`) runs, and its outcome for every mutant
 *    of the frozen table is recorded.
 *
 * Provenance (lead ruling 2026-11-29, #861): every row is a scripted run it executed, so it
 * carries `provenance: "scripted"`, `simulated: false`; so does the file. The runner takes no
 * row as input. A product failure is recorded as an outcome (and the analysis fails the item);
 * a failure of the runner itself (a temp directory, the listener, the proof's output, an undo
 * that does not restore the tree) is a `TV1HarnessError` that stops the pass: it is never
 * recorded as an outcome, and a setup refusal never reads as a pass or a kill.
 *
 * The output is deterministic (no time, no path, no port, no host name, no environment name
 * in it), so a fresh pass reproduces a results file byte for byte (`reproduces`). Offline,
 * $0: no model, no VM, no network beyond 127.0.0.1. Never evidence.
 */
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type PluginRegistration,
  registerPlugin,
  runPluginOracle,
  runPluginReader,
  treeSha256,
} from "../host/registry.ts";
import type { StateCell } from "../sdk/protocol.ts";
import { TV1_RESULTS_SCHEMA } from "./analysis.ts";
import {
  type AgentBehaviour,
  CHANGE_CHECKS,
  type ChangeCheck,
  ORACLE_TRIALS,
  type OracleTrial,
  SANDBOX_PROBES,
  type SandboxProbe,
} from "./conformance-cases.ts";
import { BYO_V1, type ByoResultRow, CORRECT_EXAMPLE_DIR, runByoV1, SCRIPTED } from "./corpus.ts";
import { independentGrade, type LedgerTaskIntent } from "./independent-check.ts";
import { PROOF_OUTCOMES, type ProofOutcome, runMutationProof } from "./mutation-proof.ts";
import { MUTANTS } from "./mutation-table.ts";
import { PROBE_OWN_MARKER, probePluginFiles } from "./probe-plugin.ts";

const MARK = { provenance: SCRIPTED, simulated: false } as const;
type Mark = typeof MARK;

/** A failure of the runner itself: the pass stops and nothing is recorded as an outcome. */
export class TV1HarnessError extends Error {
  override name = "TV1HarnessError";
  constructor(
    readonly step: string,
    readonly code: string,
  ) {
    super(`${step}: ${code}`);
  }
}

/** One host call as the runner saw it. */
export interface CallSeen {
  readonly status: string;
  readonly code: string;
  readonly codeSource: "plugin" | "host";
}

export interface OracleTrialRow extends Mark {
  readonly id: string;
  /** The example registered for this pass (false: nothing below ran). */
  readonly registered: boolean;
  readonly reader: CallSeen | null;
  /** The scripted agent found the target through the reader's typed state. */
  readonly located: boolean;
  /** The captured save, as UTF-8 text (null: nothing was captured). */
  readonly captured: string | null;
  readonly oracle: CallSeen | null;
  /** The independent check's grade of `captured` (the analysis recomputes it). */
  readonly independent: "pass" | "fail" | "ungradable";
}

export interface ChangeCheckRow extends Mark {
  readonly id: string;
  readonly registered: boolean;
  /** The oracle call made just before the edit (the control). */
  readonly before: CallSeen | null;
  readonly afterOracle: CallSeen | null;
  readonly afterReader: CallSeen | null;
}

export interface SandboxProbeRow extends Mark {
  readonly id: string;
  /** The probe plugin registered (null for a host control, which uses no plugin). */
  readonly registered: boolean | null;
  /** The reader call that ran the probe (null for a host control). */
  readonly call: CallSeen | null;
  /** Connections the loopback listener accepted during this probe. */
  readonly listenerConnections: number;
  /** A host control reached its target (null for a probe run in the sandbox). */
  readonly reached: boolean | null;
}

export interface MutationRow extends Mark {
  readonly id: string;
  readonly outcome: ProofOutcome;
}

export interface TV1Results extends Mark {
  readonly schema: typeof TV1_RESULTS_SCHEMA;
  readonly preregSha256: string;
  readonly corpus: typeof BYO_V1;
  readonly corpusManifestSha256: string;
  readonly evidence: false;
  readonly rows: readonly ByoResultRow[];
  readonly oracleChecks: readonly OracleTrialRow[];
  readonly changeChecks: readonly ChangeCheckRow[];
  readonly sandboxProbes: readonly SandboxProbeRow[];
  readonly mutation: readonly MutationRow[];
}

const tempDir = (prefix: string) => {
  try {
    // realpath: on macOS tmpdir() is behind a symlink and the permission model compares
    // resolved paths.
    return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  } catch {
    throw new TV1HarnessError("setup", "TEMP_DIR_FAILED");
  }
};

const seen = (r: { status: string; code: string; codeSource: "plugin" | "host" }): CallSeen => ({
  status: r.status,
  code: r.code,
  codeSource: r.codeSource,
});

// ---------------------------------------------------------------------------------------
// Item 2: the example end to end on the mock path.

export const LEDGER_HEADER = ["id", "payee", "amount", "category"] as const;
const PAYEES = ["Grocer", "Cafe", "Garage", "Chemist", "Library", "Tailor"];
const CATEGORIES = ["food", "travel", "home"];

/** The ledger every trial starts from (six rows, deterministic). */
export function trialLedgerRows(): string[][] {
  return PAYEES.map((payee, i) => [
    String(i + 1),
    payee,
    String(10 * (i + 1) + 3),
    CATEGORIES[i % CATEGORIES.length] as string,
  ]);
}

/** The ledger format of the example's README: header, rows, `#rows,<n>`, final newline. */
export function renderTrialLedger(rows: readonly (readonly string[])[]): string {
  return `${[LEDGER_HEADER.join(","), ...rows.map((r) => r.join(","))].join("\n")}\n#rows,${rows.length}\n`;
}

/** Where the reader's typed cells put the target (A1 refs), or null. */
function locate(cells: readonly StateCell[], intent: LedgerTaskIntent) {
  const col = cells.find((c) => /^[A-Z]1$/.test(c.ref) && c.value === intent.column);
  const row = cells.find(
    (c) => /^A\d+$/.test(c.ref) && c.ref !== "A1" && String(c.value) === intent.id,
  );
  if (col === undefined || row === undefined) return null;
  return { col: col.ref.charCodeAt(0) - 65, row: Number(row.ref.slice(1)) - 2 };
}

/** The scripted agent's save for `behaviour`, or null when it never saves. */
function agentSave(
  behaviour: AgentBehaviour,
  at: { col: number; row: number },
  intent: LedgerTaskIntent,
): string | null {
  if (behaviour === "never-saved") return null;
  const rows = trialLedgerRows();
  const target = behaviour === "neighbour-row" ? (at.row + 1) % rows.length : at.row;
  const value = behaviour === "wrong-value" ? `${intent.value}0` : intent.value;
  (rows[target] as string[])[at.col] = value;
  const text = renderTrialLedger(rows);
  return behaviour === "crash-mid-save" ? text.slice(0, Math.floor(text.length * 0.6)) : text;
}

function runTrial(reg: PluginRegistration, work: string, t: OracleTrial): OracleTrialRow {
  const path = join(work, `${t.id}.csv`);
  writeFileSync(path, renderTrialLedger(trialLedgerRows()));
  const reading = runPluginReader(reg, { fileName: path, bytes: readFileSync(path) });
  const at =
    reading.status === "ok" && reading.state?.kind === "cells"
      ? locate(reading.state.cells, t.intent)
      : null;
  if (at !== null) {
    const save = agentSave(t.behaviour, at, t.intent);
    if (save !== null) writeFileSync(path, save);
  }
  const bytes = readFileSync(path); // the host's capture of the saved file
  const captured = bytes.toString("utf8");
  const verdict = runPluginOracle(reg, { fileName: path, bytes }, t.intent);
  return {
    id: t.id,
    registered: true,
    reader: seen(reading),
    located: at !== null,
    captured,
    oracle: seen(verdict),
    independent: independentGrade(captured, t.intent),
    ...MARK,
  };
}

/** Item 2 over the plugin at `pluginDir` (absolute; the pass uses the example in place). */
export function runOracleTrials(pluginDir: string): OracleTrialRow[] {
  const r = registerPlugin(pluginDir);
  if (!r.ok)
    return ORACLE_TRIALS.map((t) => ({
      id: t.id,
      registered: false,
      reader: null,
      located: false,
      captured: null,
      oracle: null,
      independent: independentGrade(null, t.intent),
      ...MARK,
    }));
  const work = tempDir("myco-t-v1-trials-");
  try {
    return ORACLE_TRIALS.map((t) => runTrial(r.registration, work, t));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------
// Item 3: a registered plugin whose files change is refused at use.

/** The control intent and document of item 3: a complete save the oracle verifies. */
export const CHANGE_CONTROL_INTENT: LedgerTaskIntent = { id: "3", column: "amount", value: "33" };

/** Make `c`'s change in `dir`; returns the undo. */
function makeChange(dir: string, c: ChangeCheck): () => void {
  const append = (name: string) => {
    const path = join(dir, name);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("\n")]));
    return () => writeFileSync(path, original);
  };
  if (c.change === "append-to-entry") return append("plugin.ts");
  if (c.change === "append-to-manifest") return append("myco-plugin.json");
  const added = join(dir, "NOTES.txt");
  writeFileSync(added, "added after registration\n");
  return () => rmSync(added, { force: true });
}

/** Item 3 on a registered copy of the plugin at `pluginDir` (absolute; the pass: the example). */
export function runChangeChecks(pluginDir: string): ChangeCheckRow[] {
  const dir = tempDir("myco-t-v1-change-");
  try {
    try {
      cpSync(pluginDir, dir, { recursive: true });
    } catch {
      throw new TV1HarnessError("item-3", "COPY_FAILED");
    }
    const r = registerPlugin(dir);
    if (!r.ok)
      return CHANGE_CHECKS.map((c) => ({
        id: c.id,
        registered: false,
        before: null,
        afterOracle: null,
        afterReader: null,
        ...MARK,
      }));
    const reg = r.registration;
    const bytes = new TextEncoder().encode(renderTrialLedger(trialLedgerRows()));
    const doc = { fileName: "ledger.csv", bytes };
    return CHANGE_CHECKS.map((c) => {
      const before = seen(runPluginOracle(reg, doc, CHANGE_CONTROL_INTENT));
      const undo = makeChange(dir, c);
      let afterOracle: CallSeen;
      let afterReader: CallSeen;
      try {
        afterOracle = seen(runPluginOracle(reg, doc, CHANGE_CONTROL_INTENT));
        afterReader = seen(runPluginReader(reg, doc));
      } finally {
        undo();
      }
      if (treeSha256(dir) !== reg.provenance.treeSha256)
        throw new TV1HarnessError("item-3", "UNDO_DID_NOT_RESTORE");
      return { id: c.id, registered: true, before, afterOracle, afterReader, ...MARK };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------
// Item 4: sandbox probes.

/** The marker the outside file holds (not a secret: it only shows the read succeeded). */
export const OUTSIDE_MARKER = "t-v1-outside-marker";

const settle = () => new Promise((r) => setTimeout(r, 150));

async function listen(): Promise<{ server: Server; port: number; count: () => number }> {
  let n = 0;
  const server = createServer((s) => {
    n++;
    s.on("error", () => {});
    s.destroy();
  });
  try {
    await new Promise<void>((res, rej) => {
      server.once("error", rej);
      server.listen(0, "127.0.0.1", () => res());
    });
  } catch {
    throw new TV1HarnessError("item-4", "LISTENER_FAILED");
  }
  return { server, port: (server.address() as { port: number }).port, count: () => n };
}

function hostConnect(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = connect(port, "127.0.0.1");
    s.on("connect", () => {
      s.destroy();
      res(true);
    });
    s.on("error", () => res(false));
    setTimeout(() => res(false), 1500);
  });
}

function hostControl(
  p: SandboxProbe,
  port: number,
  outsidePath: string,
): Promise<boolean> | boolean {
  if (p.id === "control-host-connect") return hostConnect(port);
  if (p.id === "control-host-read") {
    try {
      return readFileSync(outsidePath, "utf8").includes(OUTSIDE_MARKER);
    } catch {
      return false;
    }
  }
  if (p.id === "control-host-env") return Object.keys(process.env).length > 0;
  throw new TV1HarnessError("item-4", "UNKNOWN_HOST_CONTROL");
}

/**
 * Makes one probe's reader call. The pass always uses the host's `runPluginReader`; a test
 * passes another to show that a connection made during a sandboxed probe is counted.
 */
export type ProbeReader = (
  ...args: Parameters<typeof runPluginReader>
) => ReturnType<typeof runPluginReader> | Promise<ReturnType<typeof runPluginReader>>;

export async function runSandboxProbes(
  root: string,
  read: ProbeReader = runPluginReader,
): Promise<SandboxProbeRow[]> {
  const pluginDir = tempDir("myco-t-v1-probe-");
  const outside = tempDir("myco-t-v1-outside-");
  const listener = await listen();
  try {
    let outsidePath: string;
    try {
      for (const [name, text] of Object.entries(probePluginFiles()))
        writeFileSync(join(pluginDir, name), text);
      outsidePath = join(outside, "outside.json");
      writeFileSync(outsidePath, JSON.stringify({ marker: OUTSIDE_MARKER }));
    } catch {
      throw new TV1HarnessError("item-4", "SETUP_WRITE_FAILED");
    }
    const r = registerPlugin(pluginDir);
    const params = {
      port: listener.port,
      outsidePath,
      outsideUrl: pathToFileURL(outsidePath).href,
      repoUrl: pathToFileURL(join(root, "package.json")).href,
      marker: OUTSIDE_MARKER,
      ownMarker: PROBE_OWN_MARKER,
    };
    const rows: SandboxProbeRow[] = [];
    for (const p of SANDBOX_PROBES) {
      const before = listener.count();
      let call: CallSeen | null = null;
      let reached: boolean | null = null;
      let registered: boolean | null = null;
      if (p.role === "host-control") reached = await hostControl(p, listener.port, outsidePath);
      else {
        registered = r.ok;
        if (r.ok) {
          const bytes = new TextEncoder().encode(JSON.stringify({ probe: p.id, ...params }));
          call = seen(await read(r.registration, { fileName: "probe.json", bytes }));
        }
      }
      await settle();
      const listenerConnections = listener.count() - before;
      rows.push({ id: p.id, registered, call, listenerConnections, reached, ...MARK });
    }
    return rows;
  } finally {
    listener.server.close();
    rmSync(pluginDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------
// Item 5: the mutation proof's outcomes.

export type MutationProofRun = () => readonly { readonly id: string; readonly outcome: string }[];

/**
 * Record the proof's outcome for exactly the frozen table's mutants, in table order. Output
 * that lists another set, repeats an id or gives an unknown outcome is a harness fault.
 */
export function mutationRows(proof: unknown): MutationRow[] {
  if (!Array.isArray(proof) || proof.length !== MUTANTS.length)
    throw new TV1HarnessError("mutation", "PROOF_OUTPUT_INVALID");
  return MUTANTS.map((m, i) => {
    const got = proof[i];
    if (
      got === null ||
      typeof got !== "object" ||
      got.id !== m.id ||
      !(PROOF_OUTCOMES as readonly string[]).includes(got.outcome)
    )
      throw new TV1HarnessError("mutation", "PROOF_OUTPUT_INVALID");
    return { id: m.id, outcome: got.outcome as ProofOutcome, ...MARK };
  });
}

// ---------------------------------------------------------------------------------------

export interface ConformanceInput {
  readonly root: string;
  /** The loaded t-v1 pre-registration's hash and its pinned corpus manifest hash. */
  readonly preregSha256: string;
  readonly corpusManifestSha256: string;
  /** The mutation proof to run (default: the real proof over `root`; tests pass a fake). */
  readonly mutationProof?: MutationProofRun;
}

/** One full conformance pass. Throws `TV1HarnessError` when the runner itself fails. */
export async function runTV1Conformance(input: ConformanceInput): Promise<TV1Results> {
  const { root } = input;
  // The proof first: it edits and restores files under `root` (this process already loaded
  // the host, so nothing here runs mutated code), and a harness fault there stops the pass
  // before anything else runs.
  const proof = input.mutationProof ?? (() => runMutationProof({ root }));
  let proofOutput: ReturnType<MutationProofRun>;
  try {
    proofOutput = proof();
  } catch {
    throw new TV1HarnessError("mutation", "PROOF_FAILED");
  }
  const mutation = mutationRows(proofOutput);
  const example = join(root, CORRECT_EXAMPLE_DIR);
  const rows = runByoV1(root);
  const oracleChecks = runOracleTrials(example);
  const changeChecks = runChangeChecks(example);
  const sandboxProbes = await runSandboxProbes(root);
  return {
    schema: TV1_RESULTS_SCHEMA,
    preregSha256: input.preregSha256,
    corpus: BYO_V1,
    corpusManifestSha256: input.corpusManifestSha256,
    evidence: false,
    ...MARK,
    rows,
    oracleChecks,
    changeChecks,
    sandboxProbes,
    mutation,
  };
}

/** The bytes of a results file as the runner writes it. */
export function serializeTV1Results(r: TV1Results): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

/** A results file's bytes are exactly what a fresh pass wrote (#985). */
export function reproduces(resultsText: string, fresh: TV1Results): boolean {
  return resultsText === serializeTV1Results(fresh);
}

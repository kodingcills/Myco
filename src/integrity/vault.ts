/**
 * TIF-266 (M2-03, scorecard row R4) — the verdict vault.
 *
 * The problem: a verdict is only independent if the agent being judged cannot write what
 * the oracle reads (ADR-0002, ADR-0005). In M2 the agent is Claude Code, so "the agent
 * cannot write it" has to be a property of the harness, not a convention.
 *
 * The design makes tampering unable to produce `verified`, rather than only detecting it:
 *
 * 1. **Seal before the agent starts.** The harness writes the ground truth (the intent
 *    parameters the expected value is computed from), the pristine fixtures, and the oracle's
 *    source hashes into a host-side vault run directory. The manifest is MAC'd with a key
 *    the agent never sees, and its digest (the receipt) stays in harness memory.
 * 2. **Capture after the agent stops.** Only after `markAgentStopped` may the harness copy
 *    the persisted output (and the evidence artifacts, for audit) into the vault. Capture
 *    before stop is refused.
 * 3. **The oracle reads only vault copies, read once.** `openVerdictInputs` reads every
 *    sealed and captured file exactly once, hashes those bytes, and hands *those same
 *    bytes* to the oracle. A file swapped after the check cannot reach the oracle (no
 *    check-then-reread window). The oracle never sees `result.json`, `trace.jsonl`, the
 *    ledger or screenshots: those are captured for audit only, so a forged claim cannot
 *    raise a verdict.
 * 4. **Any failed check is `uncertain`** with an `integrity:<code>` reason (see
 *    `gatedVerdict`). Never `verified`, never `refuted`: a tampered run is "could not
 *    look", which is ADR-0002's meaning of `uncertain`.
 *
 * Seam for TIF-265 (the gate API): the gate calls `vault.checkIntegrity(runId, receipt)`
 * for a yes/no, or `gatedVerdict(vault, runId, receipt, oracle)` to run its oracle on
 * the vault's inputs. The gate must take only a run id from the agent, never an intent or
 * an expected value: those come from the seal. See docs/architecture/verdict-integrity.md.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type DirScope, openDirNoFollow, readRegularNoBlock } from "./nonblocking-read.ts";

export const VAULT_FORMAT_VERSION = 1;

/**
 * The most the vault reads from any one host file (a sealed or captured file, a manifest,
 * an oracle source). A larger file is refused, never read (#541 R3-1).
 */
export const VAULT_READ_LIMIT_BYTES = 256 * 1024 * 1024;

/**
 * Tighter caps for files that are always small (#578 F2), so a planted sparse file cannot
 * stall a check for seconds: a manifest (`seal.json`, `stop.json`, `capture.json`) and an
 * oracle source (source code; the pool's snapshot copies keep the snapshot's own cap).
 */
export const MANIFEST_READ_LIMIT_BYTES = 1024 * 1024;
export const ORACLE_SOURCE_READ_LIMIT_BYTES = 16 * 1024 * 1024;

/** A vault run dir with more entries than this is refused, never listed in full (#578 F1). */
export const VAULT_LIST_LIMIT_ENTRIES = 10_000;

export type IntegrityViolationCode =
  | "vault-reachable"
  | "vault-permissions"
  | "seal-missing"
  | "seal-malformed"
  | "seal-signature"
  | "receipt-missing"
  | "receipt-malformed"
  | "receipt-mismatch"
  | "run-not-bound"
  | "sealed-file-missing"
  | "sealed-file-not-regular"
  | "sealed-file-writable"
  | "sealed-file-hash"
  | "oracle-source-missing"
  | "oracle-source-hash"
  | "agent-not-stopped"
  | "stop-signature"
  | "capture-missing"
  | "capture-signature"
  | "captured-file-missing"
  | "captured-file-not-regular"
  | "captured-file-writable"
  | "captured-file-hash"
  // Checkpointed mid-run capture (#588, demo spec §1.4): a checkpoint manifest that is
  // missing, unsigned, bound elsewhere or not the one the stop marker recorded, and its files.
  | "checkpoint-missing"
  | "checkpoint-signature"
  | "checkpoint-file-missing"
  | "checkpoint-file-not-regular"
  | "checkpoint-file-writable"
  | "checkpoint-file-hash"
  | "unexpected-file";

export interface IntegrityViolation {
  readonly code: IntegrityViolationCode;
  readonly path?: string;
  readonly detail: string;
}

export type IntegrityResult =
  | { readonly ok: true; readonly runId: string; readonly sealDigest: string }
  | { readonly ok: false; readonly runId: string; readonly violations: IntegrityViolation[] };

/** What the harness seals before the agent starts. */
export interface SealInput {
  /**
   * Everything the expected value is computed from (for calc-record-edit: the intent
   * params). JSON-serialisable. The gate builds the oracle's intent from this, never from
   * an argument the agent supplies.
   */
  readonly groundTruth: unknown;
  /** Pristine fixtures by safe relative name, e.g. `fixture.csv`. */
  readonly fixtures: Readonly<Record<string, Uint8Array>>;
  /** Oracle identity and the absolute host paths of its source files. */
  readonly oracle: { readonly id: string; readonly sourceFiles: readonly string[] };
}

/** Held in harness memory from seal to verdict; the agent never sees it. */
export interface SealReceipt {
  readonly runId: string;
  readonly sealDigest: string;
}

/**
 * The one named opt-out from the receipt check, for an offline audit of a committed vault
 * after the harness process (and its receipts) are gone, e.g. the M2-11 recomputation.
 * `gatedVerdict` does not accept it: a gate always has the calling trial's receipt.
 */
export const AUDIT_WITHOUT_RECEIPT: unique symbol = Symbol("myco.integrity.audit-without-receipt");
export type ReceiptOrAudit = SealReceipt | typeof AUDIT_WITHOUT_RECEIPT;

/**
 * Captured after the agent stops. `persisted/` entries are the oracle's input; every other
 * entry (evidence artifacts: `result.json`, `trace.jsonl`, screenshots, ledger excerpts) is
 * hash-checked for audit but is never handed to the oracle.
 */
export type CaptureInput = Readonly<Record<string, Uint8Array>>;

/** The only inputs an oracle may read, all from the vault and all hash-verified. */
export interface VerdictInputs {
  readonly runId: string;
  /** sha256 of the `seal.json` these inputs were checked against. */
  readonly sealDigest: string;
  readonly groundTruth: unknown;
  readonly fixtures: Readonly<Record<string, Uint8Array>>;
  /** Captured `persisted/<name>` entries, keyed by `<name>`. */
  readonly persisted: Readonly<Record<string, Uint8Array>>;
}

export type VerdictInputsResult =
  | { readonly ok: true; readonly inputs: VerdictInputs }
  | { readonly ok: false; readonly violations: IntegrityViolation[] };

interface SealManifest {
  version: number;
  runId: string;
  sealedAt: string;
  files: Record<string, string>;
  oracle: { id: string; sources: Record<string, string> };
}
interface StopManifest {
  version: number;
  runId: string;
  stoppedAt: string;
  sealDigest: string;
  /**
   * #588: sha256 of each checkpoint manifest taken before the stop, in `k` order. Written only
   * when the trial took at least one, so a trial without checkpoints has `main`'s stop marker.
   */
  checkpoints?: string[];
}

/** The schema of a checkpoint manifest (demo spec §1.4). */
export const CHECKPOINT_SCHEMA = "myco.checkpoint/1";

/** The trial's own decision log just before a checkpoint (B1's `currentAnchor`). */
export interface CheckpointLogAnchor {
  readonly lines: number;
  readonly prefixSha256: string;
}

interface CheckpointManifest {
  schema: typeof CHECKPOINT_SCHEMA;
  version: number;
  runId: string;
  k: number;
  takenAt: string;
  sealDigest: string;
  files: Record<string, { sha256: string; bytes: number }>;
  logBefore: { lines: number; prefixSha256: string };
}

/** What `vault.checkpoint` returns: the `k` the vault assigned. */
export interface CheckpointTaken {
  readonly k: number;
}

/** The checked inputs of one checkpoint: what the oracle reads for a mid-run call. */
export interface CheckpointInputs extends VerdictInputs {
  readonly k: number;
  readonly logBefore: CheckpointLogAnchor;
}

export type CheckpointInputsResult =
  | { readonly ok: true; readonly inputs: CheckpointInputs }
  | { readonly ok: false; readonly violations: IntegrityViolation[] };
interface CaptureManifest {
  version: number;
  runId: string;
  capturedAt: string;
  stopDigest: string;
  files: Record<string, string>;
}

const SEAL = "seal.json";
const STOP = "stop.json";
const CAPTURE = "capture.json";
const SEALED = "sealed";
const CAPTURED = "captured";
const GROUND_TRUTH = `${SEALED}/ground-truth.json`;
const FIXTURES = `${SEALED}/fixtures`;
const PERSISTED_PREFIX = "persisted/";
const CHECKPOINTS = "checkpoints";
const CHECKPOINT_MANIFEST = "checkpoint.json";
const CHECKPOINT_K = /^[1-9][0-9]{0,5}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const checkpointDir = (k: number): string => `${CHECKPOINTS}/${k}`;

export class VaultError extends Error {
  constructor(
    readonly code:
      | "bad-run-id"
      | "bad-name"
      | "exists"
      | "reachable"
      | "permissions"
      | "not-regular"
      | "not-sealed"
      | "not-stopped"
      | "already-captured"
      | "stopped",
    message: string,
  ) {
    super(`verdict vault: ${code}: ${message}`);
  }
}

const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

function safeRunId(runId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId) || runId.includes(".."))
    throw new VaultError("bad-run-id", JSON.stringify(runId));
}

/** A relative name made of plain segments: no absolute paths, `..`, `.` or empty parts. */
function safeName(name: string): void {
  const parts = name.split("/");
  if (
    name.length === 0 ||
    name.length > 255 ||
    name.includes("\\") ||
    name.includes("\0") ||
    parts.some((p) => p === "" || p === "." || p === "..")
  )
    throw new VaultError("bad-name", JSON.stringify(name));
}

/** True when `child` is `parent` or inside it (both already resolved). */
function within(child: string, parent: string): boolean {
  // macOS and Windows volumes are case-insensitive by default: compare folded, so a root
  // that differs only in case is still treated as the same place (refusing more, never less).
  const fold = process.platform === "darwin" || process.platform === "win32";
  const rel = fold ? relative(parent.toLowerCase(), child.toLowerCase()) : relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Resolve through symlinks for the longest existing prefix, so `/var` vs `/private/var` agree. */
function realish(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    tail.unshift(head.slice(parent.length).replace(/^[/\\]/, ""));
    head = parent;
  }
  return join(realpathSync(head), ...tail);
}

function macOf(key: Uint8Array, body: string): string {
  return createHmac("sha256", key).update(body).digest("hex");
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Canonical JSON: sorted keys, so a digest does not depend on insertion order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A fresh 32-byte vault key. Keep it in the harness process; never write it where the agent reaches. */
export function newVaultKey(): Uint8Array {
  return randomBytes(32);
}

export interface VaultOptions {
  /** Host directory for vault run dirs. Must not be inside any agent-reachable root. */
  readonly root: string;
  /** MAC key; see `newVaultKey`. At least 32 bytes. */
  readonly key: Uint8Array;
  /**
   * Host paths any agent tool can read or write (from `agentReachableHostRoots` in
   * `./surface.ts`, plus the run's working directories). The vault must be disjoint from
   * every one of them, in both directions.
   */
  readonly agentRoots: readonly string[];
}

type Signed<T> = T & { mac: string };

export class VerdictVault {
  private readonly root: string;
  private readonly key: Uint8Array;
  private readonly agentRoots: readonly string[];

  constructor(opts: VaultOptions) {
    if (opts.key.length < 32)
      throw new VaultError("permissions", "vault key shorter than 32 bytes");
    this.key = opts.key;
    this.root = realish(opts.root);
    this.agentRoots = opts.agentRoots.map(realish);
    const clash = this.reachability();
    if (clash) throw new VaultError("reachable", clash);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
  }

  /**
   * Why the vault is reachable from any of `roots` (inside or containing one), or undefined.
   * Lets a caller with its own agent roots (e.g. an orchestrator's trial isolation) check the
   * vault against them, rather than trusting that the vault was built with the same roots.
   */
  reachableFrom(roots: readonly string[]): string | undefined {
    return this.reachability(roots.map(realish));
  }

  /** Why the vault is reachable from an agent root, or undefined when it is not. */
  private reachability(agentRoots: readonly string[] = this.agentRoots): string | undefined {
    for (const agentRoot of agentRoots) {
      if (within(this.root, agentRoot))
        return `vault ${this.root} is inside agent-reachable root ${agentRoot}`;
      if (within(agentRoot, this.root))
        return `agent-reachable root ${agentRoot} is inside vault ${this.root}`;
    }
    return undefined;
  }

  private runDir(runId: string): string {
    safeRunId(runId);
    return join(this.root, runId);
  }

  private sign<T extends object>(body: T): Signed<T> {
    return { ...body, mac: macOf(this.key, canonical(body)) };
  }

  private writeSealed(dir: string, rel: string, bytes: Uint8Array | string): void {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode: 0o400, flag: "wx" });
    chmodSync(path, 0o400);
  }

  /** Seal a run's ground truth, fixtures and oracle identity. Call before the agent starts. */
  seal(runId: string, input: SealInput): SealReceipt {
    const dir = this.runDir(runId);
    if (existsSync(dir)) throw new VaultError("exists", `run ${runId} is already sealed`);
    const files: Record<string, string> = {};
    const gtBytes = `${canonical(input.groundTruth)}\n`;
    const fixtureEntries = Object.entries(input.fixtures);
    for (const [name] of fixtureEntries) safeName(name);
    const sources: Record<string, string> = {};
    for (const path of input.oracle.sourceFiles) {
      if (!isAbsolute(path))
        throw new VaultError("bad-name", `oracle source ${path} is not absolute`);
      // Never blocks (a FIFO planted at the path) and never follows a symlink (#541 R3-1).
      const read = readRegularNoBlock(path, { maxBytes: ORACLE_SOURCE_READ_LIMIT_BYTES });
      if (!read.ok) {
        if (read.code === "missing") throw read.error;
        throw new VaultError("not-regular", `oracle source ${path} refused (${read.code})`);
      }
      sources[path] = sha256(read.bytes);
    }
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    this.writeSealed(dir, GROUND_TRUTH, gtBytes);
    files[GROUND_TRUTH] = sha256(gtBytes);
    for (const [name, bytes] of fixtureEntries) {
      const rel = `${FIXTURES}/${name}`;
      this.writeSealed(dir, rel, bytes);
      files[rel] = sha256(bytes);
    }
    const manifest = this.sign<SealManifest>({
      version: VAULT_FORMAT_VERSION,
      runId,
      sealedAt: new Date().toISOString(),
      files,
      oracle: { id: input.oracle.id, sources },
    });
    const text = `${canonical(manifest)}\n`;
    this.writeSealed(dir, SEAL, text);
    return { runId, sealDigest: sha256(text) };
  }

  /** Record that the agent has stopped. Capture is refused until this is written. */
  markAgentStopped(runId: string): void {
    const dir = this.runDir(runId);
    const seal = this.readSigned<SealManifest>(dir, SEAL);
    if (!seal.ok) throw new VaultError("not-sealed", seal.violation.detail);
    // #588: bind every checkpoint taken so far, by its manifest's bytes, so a checkpoint
    // removed, swapped or added after the stop is an integrity violation.
    const checkpoints = this.checkpointKs(dir).map((k) => {
      const read = readRegularNoBlock(join(dir, checkpointDir(k), CHECKPOINT_MANIFEST), {
        maxBytes: VAULT_READ_LIMIT_BYTES,
      });
      return read.ok ? sha256(read.bytes) : sha256("");
    });
    const body: StopManifest = {
      version: VAULT_FORMAT_VERSION,
      runId,
      stoppedAt: new Date().toISOString(),
      sealDigest: sha256(seal.text),
      ...(checkpoints.length > 0 ? { checkpoints } : {}),
    };
    this.writeSealed(dir, STOP, `${canonical(this.sign(body))}\n`);
  }

  /** The numbered checkpoint directories present, ascending. Anything else is ignored here. */
  private checkpointKs(dir: string): number[] {
    const root = join(dir, CHECKPOINTS);
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .filter((name) => CHECKPOINT_K.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  }

  /**
   * #588 (demo spec §1.4): seal a mid-run host copy of the trial's persisted state, taken to
   * answer one of the agent's own gate calls. Only before `markAgentStopped`: a checkpoint is
   * refused once the stop marker exists (`stopped`), so the final capture stays the only
   * capture after the stop. `k` is assigned here (1, 2, ...), never by the caller, and a
   * directory that already exists is never reused. Every entry must be `persisted/<name>`.
   * The manifest (`myco.checkpoint/1`) is MAC'd and bound to this trial's seal.
   */
  checkpoint(
    runId: string,
    artifacts: CaptureInput,
    logBefore: CheckpointLogAnchor,
  ): CheckpointTaken {
    const dir = this.runDir(runId);
    const seal = this.readSigned<SealManifest>(dir, SEAL);
    if (!seal.ok) throw new VaultError("not-sealed", seal.violation.detail);
    if (existsSync(join(dir, STOP)))
      throw new VaultError("stopped", `checkpoint after the agent stopped (run ${runId})`);
    const entries = Object.entries(artifacts);
    if (entries.length === 0) throw new VaultError("bad-name", "a checkpoint needs a file");
    for (const [name] of entries) {
      safeName(name);
      if (!name.startsWith(PERSISTED_PREFIX) || name.length === PERSISTED_PREFIX.length)
        throw new VaultError(
          "bad-name",
          `checkpoint entry ${JSON.stringify(name)} is not persisted/<name>`,
        );
    }
    if (
      !Number.isSafeInteger(logBefore?.lines) ||
      logBefore.lines < 0 ||
      typeof logBefore.prefixSha256 !== "string" ||
      !HEX64.test(logBefore.prefixSha256)
    )
      throw new VaultError("bad-name", "checkpoint logBefore is not a log anchor");
    const ks = this.checkpointKs(dir);
    const k = (ks.at(-1) ?? 0) + 1;
    if (!CHECKPOINT_K.test(String(k))) throw new VaultError("exists", "too many checkpoints");
    mkdirSync(join(dir, CHECKPOINTS), { recursive: true, mode: 0o700 });
    try {
      // Not recursive: an existing directory (a concurrent or planted `k`) is refused.
      mkdirSync(join(dir, checkpointDir(k)), { mode: 0o700 });
    } catch {
      throw new VaultError("exists", `checkpoint ${k} of run ${runId} already exists`);
    }
    const files: CheckpointManifest["files"] = {};
    for (const [name, bytes] of entries) {
      const rel = `${checkpointDir(k)}/${name}`;
      this.writeSealed(dir, rel, bytes);
      files[rel] = { sha256: sha256(bytes), bytes: bytes.length };
    }
    const body: CheckpointManifest = {
      schema: CHECKPOINT_SCHEMA,
      version: VAULT_FORMAT_VERSION,
      runId,
      k,
      takenAt: new Date().toISOString(),
      sealDigest: sha256(seal.text),
      files,
      logBefore: { lines: logBefore.lines, prefixSha256: logBefore.prefixSha256 },
    };
    this.writeSealed(
      dir,
      `${checkpointDir(k)}/${CHECKPOINT_MANIFEST}`,
      `${canonical(this.sign(body))}\n`,
    );
    return { k };
  }

  /**
   * Check checkpoint `k` against the seal (and, once the agent stopped, against the stop
   * marker's list) and read its files once. Pushes violations to `out`; returns the manifest
   * text, body and checked bytes when the manifest itself is readable and signed.
   */
  private checkCheckpoint(
    dir: string,
    runId: string,
    sealDigest: string,
    k: number,
    recorded: readonly string[] | undefined,
    out: IntegrityViolation[],
  ):
    | { body: CheckpointManifest; text: string; bytes: Map<string, Buffer>; rels: string[] }
    | undefined {
    const rel = `${checkpointDir(k)}/${CHECKPOINT_MANIFEST}`;
    const read = this.readSigned<CheckpointManifest>(dir, rel);
    if (!read.ok) {
      out.push(
        read.violation.code === "seal-missing"
          ? { code: "checkpoint-missing", path: rel, detail: `checkpoint ${k} is missing` }
          : { ...read.violation, code: "checkpoint-signature" },
      );
      return undefined;
    }
    const { body, text } = read;
    if (
      body.schema !== CHECKPOINT_SCHEMA ||
      body.runId !== runId ||
      body.k !== k ||
      typeof body.sealDigest !== "string" ||
      !sameHex(body.sealDigest, sealDigest) ||
      body.files === null ||
      typeof body.files !== "object" ||
      body.logBefore === null ||
      typeof body.logBefore !== "object"
    )
      out.push({
        code: "checkpoint-signature",
        path: rel,
        detail: `checkpoint ${k} is not bound to this trial's seal`,
      });
    if (recorded !== undefined && recorded[k - 1] !== sha256(text))
      out.push({
        code: "checkpoint-signature",
        path: rel,
        detail:
          k > recorded.length
            ? `checkpoint ${k} was not recorded before the agent stopped`
            : `checkpoint ${k} differs from the one recorded at the stop`,
      });
    const bytes = new Map<string, Buffer>();
    const rels: string[] = [rel];
    for (const [fileRel, want] of Object.entries(body.files ?? {})) {
      rels.push(fileRel);
      if (!fileRel.startsWith(`${checkpointDir(k)}/${PERSISTED_PREFIX}`)) {
        out.push({
          code: "checkpoint-signature",
          path: fileRel,
          detail: `checkpoint ${k} lists a file outside its directory`,
        });
        continue;
      }
      const got = this.readChecked(dir, fileRel, want?.sha256 ?? "", "checkpoint", out);
      if (got && got.length !== want?.bytes) {
        out.push({
          code: "checkpoint-file-hash",
          path: fileRel,
          detail: "size differs from its manifest",
        });
        continue;
      }
      if (got) bytes.set(fileRel, got);
    }
    return { body, text, bytes, rels };
  }

  /**
   * #588: the checked inputs of checkpoint `k`, for the mid-run call it was taken for (and,
   * later, for `myco verify`). A receipt is required and `AUDIT_WITHOUT_RECEIPT` is refused:
   * a checkpoint is opened only receipt-bound (`openCheckpointForTrial`, `./gate.ts`). #969:
   * runs the whole-vault check first (seal, sealed files, oracle sources, stop marker, capture,
   * every checkpoint, and no unaccounted file in the run directory) and fails closed on any
   * violation; the oracle sees only the checked bytes of the seal and checkpoint `k`. Valid
   * both before and after the agent stopped.
   */
  openCheckpoint(runId: string, receipt: SealReceipt, k: number): CheckpointInputsResult {
    const violations: IntegrityViolation[] = [];
    if (
      receipt === null ||
      typeof receipt !== "object" ||
      typeof receipt.runId !== "string" ||
      typeof receipt.sealDigest !== "string"
    )
      return {
        ok: false,
        violations: [
          {
            code: "receipt-missing",
            detail: "a checkpoint is opened only with the calling trial's receipt",
          },
        ],
      };
    if (!Number.isSafeInteger(k) || !CHECKPOINT_K.test(String(k)))
      return {
        ok: false,
        violations: [{ code: "checkpoint-missing", detail: "not a checkpoint number" }],
      };
    let dir: string;
    try {
      dir = this.runDir(runId);
    } catch (e) {
      return { ok: false, violations: [{ code: "seal-missing", detail: String(e) }] };
    }
    const reach = this.reachability();
    if (reach) violations.push({ code: "vault-reachable", detail: reach });
    for (const d of [this.root, dir]) {
      if (!existsSync(d)) continue;
      const st = lstatSync(d);
      if (!st.isDirectory() || (st.mode & 0o077) !== 0)
        violations.push({
          code: "vault-permissions",
          path: d,
          detail: `vault dir must be a 0700 directory, got mode ${(st.mode & 0o777).toString(8)}`,
        });
    }
    const seal = this.readSigned<SealManifest>(dir, SEAL);
    if (!seal.ok) {
      violations.push(seal.violation);
      return { ok: false, violations };
    }
    if (seal.body.runId !== runId)
      violations.push({ code: "seal-malformed", detail: `seal names run ${seal.body.runId}` });
    const sealDigest = sha256(seal.text);
    if (receipt.runId !== runId || !sameHex(receipt.sealDigest, sealDigest))
      violations.push({
        code: "receipt-mismatch",
        detail: "seal manifest differs from the receipt held since seal time",
      });
    const sealedBytes = new Map<string, Buffer>();
    for (const [rel, want] of Object.entries(seal.body.files)) {
      const got = this.readChecked(dir, rel, want, "sealed", violations);
      if (got) sealedBytes.set(rel, got);
    }
    for (const [path, want] of Object.entries(seal.body.oracle.sources)) {
      const read = readRegularNoBlock(path, { maxBytes: VAULT_READ_LIMIT_BYTES });
      if (!read.ok) {
        violations.push({
          code: "oracle-source-missing",
          path,
          detail:
            read.code === "missing"
              ? "oracle source unreadable"
              : `oracle source is not a regular file (${read.code})`,
        });
        continue;
      }
      if (sha256(read.bytes) !== want)
        violations.push({
          code: "oracle-source-hash",
          path,
          detail: "oracle source changed since seal",
        });
    }
    // #969 (lead ruling): the open runs the whole-vault check, not only checkpoint `k`, and
    // fails closed on any mismatch anywhere in the run directory. Nothing below is skipped.
    //
    // Stop marker: any directory entry at stop.json counts (lstat, inside `readSigned`), a
    // dangling symlink or a directory included; only no entry at all means "not stopped".
    // Once the agent stopped, every checkpoint must be one the stop marker recorded.
    let recorded: readonly string[] | undefined;
    const stop = this.readSigned<StopManifest>(dir, STOP);
    if (!stop.ok) {
      if (stop.violation.code !== "seal-missing")
        violations.push({ ...stop.violation, code: "stop-signature" });
    } else if (!sameHex(stop.body.sealDigest, sealDigest))
      violations.push({
        code: "stop-signature",
        detail: "stop marker is bound to a different seal",
      });
    else recorded = stop.body.checkpoints ?? [];
    // Capture manifest, if any: only after a valid stop, bound to it, every file checked.
    const expected = new Set<string>([SEAL, STOP, CAPTURE, ...Object.keys(seal.body.files)]);
    const capture = this.readSigned<CaptureManifest>(dir, CAPTURE);
    if (!capture.ok) {
      if (capture.violation.code !== "seal-missing")
        violations.push({ ...capture.violation, code: "capture-signature" });
    } else {
      if (!stop.ok || !sameHex(capture.body.stopDigest, sha256(stop.text)))
        violations.push({
          code: "capture-signature",
          detail: "capture is not bound to this run's stop marker (captured before stop?)",
        });
      for (const [rel, want] of Object.entries(capture.body.files)) {
        expected.add(rel);
        this.readChecked(dir, rel, want, "captured", violations);
      }
    }
    // Every checkpoint present or recorded, not only `k`, each bound to the seal.
    // A `k` beyond them is checked too (and is `checkpoint-missing`).
    const last = Math.max(this.checkpointKs(dir).at(-1) ?? 0, recorded?.length ?? 0);
    let cp: ReturnType<VerdictVault["checkCheckpoint"]>;
    const ks = Array.from({ length: last }, (_, i) => i + 1);
    if (k > last) ks.push(k);
    for (const j of ks) {
      const checked = this.checkCheckpoint(dir, runId, sealDigest, j, recorded, violations);
      if (checked) for (const rel of checked.rels) expected.add(rel);
      if (j === k) cp = checked;
    }
    // No file in the run dir that no manifest accounts for.
    for (const rel of listTree(dir))
      if (!expected.has(rel))
        violations.push({
          code: "unexpected-file",
          path: rel,
          detail: "file not in any manifest",
        });
    if (violations.length > 0 || !cp) return { ok: false, violations };
    const gt = sealedBytes.get(GROUND_TRUTH);
    if (!gt)
      return {
        ok: false,
        violations: [
          { code: "sealed-file-missing", path: GROUND_TRUTH, detail: "no ground truth sealed" },
        ],
      };
    const fixtures: Record<string, Uint8Array> = {};
    for (const [rel, bytes] of sealedBytes)
      if (rel.startsWith(`${FIXTURES}/`)) fixtures[rel.slice(FIXTURES.length + 1)] = bytes;
    const persisted: Record<string, Uint8Array> = {};
    const prefix = `${checkpointDir(k)}/${PERSISTED_PREFIX}`;
    for (const [rel, bytes] of cp.bytes) persisted[rel.slice(prefix.length)] = bytes;
    return {
      ok: true,
      inputs: {
        runId,
        sealDigest,
        k,
        groundTruth: JSON.parse(gt.toString("utf8")),
        fixtures,
        persisted,
        logBefore: {
          lines: cp.body.logBefore.lines,
          prefixSha256: cp.body.logBefore.prefixSha256,
        },
      },
    };
  }

  /**
   * Copy host-side artifacts into the vault. Only after `markAgentStopped`. Persisted
   * output goes under `persisted/<name>`; anything else is evidence kept for audit.
   */
  capture(runId: string, artifacts: CaptureInput): void {
    const dir = this.runDir(runId);
    const stop = this.readSigned<StopManifest>(dir, STOP);
    if (!stop.ok)
      throw new VaultError(
        "not-stopped",
        `capture before the agent stopped: ${stop.violation.detail}`,
      );
    if (existsSync(join(dir, CAPTURE)))
      throw new VaultError("already-captured", `run ${runId} was already captured`);
    const files: Record<string, string> = {};
    for (const [name] of Object.entries(artifacts)) safeName(name);
    for (const [name, bytes] of Object.entries(artifacts)) {
      const rel = `${CAPTURED}/${name}`;
      this.writeSealed(dir, rel, bytes);
      files[rel] = sha256(bytes);
    }
    const body: CaptureManifest = {
      version: VAULT_FORMAT_VERSION,
      runId,
      capturedAt: new Date().toISOString(),
      stopDigest: sha256(stop.text),
      files,
    };
    this.writeSealed(dir, CAPTURE, `${canonical(this.sign(body))}\n`);
  }

  /**
   * `ok` or every violation found. The TIF-265 gate's yes/no call. `receipt` is required:
   * pass the calling trial's receipt, or `AUDIT_WITHOUT_RECEIPT` for an offline audit.
   */
  checkIntegrity(runId: string, receipt: ReceiptOrAudit): IntegrityResult {
    const opened = this.openVerdictInputs(runId, receipt);
    if (opened.ok) return { ok: true, runId, sealDigest: opened.inputs.sealDigest };
    return { ok: false, runId, violations: opened.violations };
  }

  /**
   * Read every vault file once, check it, and return the checked bytes. The oracle must
   * use these bytes and nothing else.
   */
  openVerdictInputs(runId: string, receipt: ReceiptOrAudit): VerdictInputsResult {
    const violations: IntegrityViolation[] = [];
    // A JS caller (or a cast) can still pass nothing: that is a refusal, not an audit.
    const audit = receipt === AUDIT_WITHOUT_RECEIPT;
    if (
      !audit &&
      (receipt === null ||
        typeof receipt !== "object" ||
        typeof receipt.runId !== "string" ||
        typeof receipt.sealDigest !== "string")
    )
      violations.push({
        code: "receipt-missing",
        detail: "no seal receipt for this trial: pass the calling trial's receipt",
      });
    let dir: string;
    try {
      dir = this.runDir(runId);
    } catch (e) {
      return { ok: false, violations: [{ code: "seal-missing", detail: String(e) }] };
    }

    const reach = this.reachability();
    if (reach) violations.push({ code: "vault-reachable", detail: reach });
    for (const d of [this.root, dir]) {
      if (!existsSync(d)) continue;
      const st = lstatSync(d);
      if (!st.isDirectory() || (st.mode & 0o077) !== 0)
        violations.push({
          code: "vault-permissions",
          path: d,
          detail: `vault dir must be a 0700 directory, got mode ${(st.mode & 0o777).toString(8)}`,
        });
    }

    // 1. Seal manifest: signature, then receipt.
    const seal = this.readSigned<SealManifest>(dir, SEAL);
    if (!seal.ok) {
      violations.push(seal.violation);
      return { ok: false, violations };
    }
    if (seal.body.runId !== runId)
      violations.push({ code: "seal-malformed", detail: `seal names run ${seal.body.runId}` });
    const sealDigest = sha256(seal.text);
    if (
      !audit &&
      violations.every((v) => v.code !== "receipt-missing") &&
      typeof receipt === "object" &&
      (receipt.runId !== runId || !sameHex(receipt.sealDigest, sealDigest))
    )
      violations.push({
        code: "receipt-mismatch",
        detail: "seal manifest differs from the receipt held since seal time",
      });

    // 2. Sealed files: present, regular, read-only, matching hash. Read once.
    const sealedBytes = new Map<string, Buffer>();
    for (const [rel, want] of Object.entries(seal.body.files)) {
      const got = this.readChecked(dir, rel, want, "sealed", violations);
      if (got) sealedBytes.set(rel, got);
    }

    // 3. Oracle sources unchanged since seal.
    //    Read without blocking and type-checked: on an unprivileged backend the agent can
    //    replace a source with a FIFO or a symlink to /dev/zero (#541 R3-1).
    for (const [path, want] of Object.entries(seal.body.oracle.sources)) {
      const read = readRegularNoBlock(path, { maxBytes: ORACLE_SOURCE_READ_LIMIT_BYTES });
      if (!read.ok) {
        violations.push({
          code: "oracle-source-missing",
          path,
          detail:
            read.code === "missing"
              ? "oracle source unreadable"
              : `oracle source is not a regular file (${read.code})`,
        });
        continue;
      }
      if (sha256(read.bytes) !== want)
        violations.push({
          code: "oracle-source-hash",
          path,
          detail: "oracle source changed since seal",
        });
    }

    // 4. Stop marker, bound to this seal.
    const stop = this.readSigned<StopManifest>(dir, STOP);
    if (!stop.ok) {
      violations.push(
        stop.violation.code === "seal-missing"
          ? { code: "agent-not-stopped", detail: "no stop marker: the agent may still be running" }
          : { ...stop.violation, code: "stop-signature" },
      );
    } else if (!sameHex(stop.body.sealDigest, sealDigest)) {
      violations.push({
        code: "stop-signature",
        detail: "stop marker is bound to a different seal",
      });
    }

    // 5. Capture manifest, bound to this stop marker; captured files read once.
    const capturedBytes = new Map<string, Buffer>();
    const capture = this.readSigned<CaptureManifest>(dir, CAPTURE);
    if (!capture.ok) {
      violations.push(
        capture.violation.code === "seal-missing"
          ? { code: "capture-missing", detail: "nothing captured after the agent stopped" }
          : { ...capture.violation, code: "capture-signature" },
      );
    } else {
      if (!stop.ok || !sameHex(capture.body.stopDigest, sha256(stop.text)))
        violations.push({
          code: "capture-signature",
          detail: "capture is not bound to this run's stop marker (captured before stop?)",
        });
      for (const [rel, want] of Object.entries(capture.body.files)) {
        const got = this.readChecked(dir, rel, want, "captured", violations);
        if (got) capturedBytes.set(rel, got);
      }
    }

    // 5b. #588: every checkpoint, each bound to the seal and, once the agent stopped, exactly
    //     the ones the stop marker recorded (none removed, swapped or added after the stop).
    //     Their bytes are never oracle input here: the final capture decides the trial.
    const checkpointRels: string[] = [];
    {
      const recorded = stop.ok ? (stop.body.checkpoints ?? []) : undefined;
      const present = this.checkpointKs(dir);
      const last = Math.max(present.at(-1) ?? 0, recorded?.length ?? 0);
      for (let k = 1; k <= last; k += 1) {
        const cp = this.checkCheckpoint(dir, runId, sealDigest, k, recorded, violations);
        if (cp) checkpointRels.push(...cp.rels);
      }
    }

    // 6. No file in the run dir that no manifest accounts for (a dropped result.json,
    //    an extra "fixture", a planted symlink).
    const expected = new Set<string>([
      SEAL,
      STOP,
      CAPTURE,
      ...Object.keys(seal.body.files),
      ...checkpointRels,
    ]);
    if (capture.ok) for (const rel of Object.keys(capture.body.files)) expected.add(rel);
    for (const rel of listRunTree(dir, violations))
      if (!expected.has(rel))
        violations.push({ code: "unexpected-file", path: rel, detail: "file not in any manifest" });

    if (violations.length > 0) return { ok: false, violations };

    const gt = sealedBytes.get(GROUND_TRUTH);
    if (!gt)
      return {
        ok: false,
        violations: [
          { code: "sealed-file-missing", path: GROUND_TRUTH, detail: "no ground truth sealed" },
        ],
      };
    const fixtures: Record<string, Uint8Array> = {};
    for (const [rel, bytes] of sealedBytes)
      if (rel.startsWith(`${FIXTURES}/`)) fixtures[rel.slice(FIXTURES.length + 1)] = bytes;
    const persisted: Record<string, Uint8Array> = {};
    for (const [rel, bytes] of capturedBytes) {
      const name = rel.slice(CAPTURED.length + 1);
      if (name.startsWith(PERSISTED_PREFIX)) persisted[name.slice(PERSISTED_PREFIX.length)] = bytes;
    }
    return {
      ok: true,
      inputs: {
        runId,
        sealDigest,
        groundTruth: JSON.parse(gt.toString("utf8")),
        fixtures,
        persisted,
      },
    };
  }

  private readSigned<T extends { runId: string }>(
    dir: string,
    rel: string,
  ): { ok: true; body: T; text: string } | { ok: false; violation: IntegrityViolation } {
    const path = join(dir, rel);
    let text: string;
    try {
      const st = lstatSync(path);
      if (!st.isFile())
        return {
          ok: false,
          violation: {
            code: "seal-malformed",
            path: rel,
            detail: "manifest is not a regular file",
          },
        };
      // The lstat above does not stop a swap before the read: open without blocking and
      // require the same regular file on the fd (#541 R3-1).
      const read = readRegularNoBlock(path, { maxBytes: MANIFEST_READ_LIMIT_BYTES, expect: st });
      if (!read.ok) {
        if (read.code !== "missing")
          return {
            ok: false,
            violation: {
              code: "seal-malformed",
              path: rel,
              detail: "manifest is not a regular file",
            },
          };
        throw read.error;
      }
      text = read.bytes.toString("utf8");
    } catch {
      return {
        ok: false,
        violation: { code: "seal-missing", path: rel, detail: `${rel} missing` },
      };
    }
    let parsed: Signed<T>;
    try {
      parsed = JSON.parse(text) as Signed<T>;
    } catch {
      return {
        ok: false,
        violation: { code: "seal-malformed", path: rel, detail: `${rel} is not JSON` },
      };
    }
    const { mac, ...body } = parsed;
    if (typeof mac !== "string" || !sameHex(mac, macOf(this.key, canonical(body))))
      return {
        ok: false,
        violation: { code: "seal-signature", path: rel, detail: `${rel} MAC does not verify` },
      };
    return { ok: true, body: body as unknown as T, text };
  }

  private readChecked(
    dir: string,
    rel: string,
    want: string,
    kind: "sealed" | "captured" | "checkpoint",
    out: IntegrityViolation[],
  ): Buffer | undefined {
    const path = join(dir, rel);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(path);
    } catch {
      out.push({ code: `${kind}-file-missing`, path: rel, detail: "missing" });
      return undefined;
    }
    if (!st.isFile() || st.nlink !== 1) {
      out.push({
        code: `${kind}-file-not-regular`,
        path: rel,
        detail: "not a regular single-link file",
      });
      return undefined;
    }
    if ((st.mode & 0o222) !== 0)
      out.push({
        code: `${kind}-file-writable`,
        path: rel,
        detail: `mode ${(st.mode & 0o777).toString(8)}`,
      });
    // The lstat above does not stop a swap before the read: open without blocking and
    // require the same regular single-link file on the fd (#541 R3-1).
    const read = readRegularNoBlock(path, { maxBytes: VAULT_READ_LIMIT_BYTES, expect: st });
    if (!read.ok || read.stat.nlink !== 1) {
      out.push(
        read.ok || read.code !== "missing"
          ? {
              code: `${kind}-file-not-regular`,
              path: rel,
              detail: read.ok ? "not a regular single-link file" : `refused (${read.code})`,
            }
          : { code: `${kind}-file-missing`, path: rel, detail: "missing" },
      );
      return undefined;
    }
    const bytes = read.bytes;
    if (sha256(bytes) !== want) {
      out.push({
        code: `${kind}-file-hash`,
        path: rel,
        detail: "content differs from its manifest hash",
      });
      return undefined;
    }
    return bytes;
  }
}

/**
 * Every non-directory entry under `dir`, as `/`-joined relative paths. Symlinks are listed,
 * not followed (#578 F1): each dir is opened `O_DIRECTORY | O_NOFOLLOW` and must be the dir
 * its `lstat` saw, so a dir swapped for a symlink (to `/usr`, say) is refused, not walked.
 * Each child is reached through its parent's `DirScope`: on Linux the parent's open fd, so
 * a swap of an ancestor that was already listed cannot redirect the walk either; without
 * `/proc` (macOS) by path, with every ancestor re-checked (dev, ino, ctime) after use, so a
 * swap is caught even if undone (`DirScope` says what that misses). A refused dir, a
 * vanished dir, an ancestor found swapped or changed, or more than
 * `VAULT_LIST_LIMIT_ENTRIES` entries adds an `unexpected-file` violation (fail closed)
 * instead of throwing out of the check.
 *
 * Exported for tests only: `opts.lstat` may lie or act (stand in, deterministically, for a
 * dir the agent swaps); it gets the path the walk really looks up and the child's path
 * under `dir`. `opts.limit` lowers the entry cap; `opts.byPath` walks as without `/proc`.
 */
export function listRunTree(
  dir: string,
  violations: IntegrityViolation[],
  opts: {
    readonly lstat?: (path: string, named: string) => Stats;
    readonly limit?: number;
    readonly byPath?: boolean;
  } = {},
): string[] {
  const lstat = opts.lstat ?? ((path: string) => lstatSync(path));
  const out: string[] = [];
  let budget = opts.limit ?? VAULT_LIST_LIMIT_ENTRIES;
  const refuse = (rel: string, code: string) =>
    violations.push({
      code: "unexpected-file",
      path: rel || ".",
      detail: `directory refused (${code})`,
    });
  /** `at` is the path to open: the run dir, or the parent scope's path for this child. */
  const walk = (
    rel: string,
    at: string,
    expect: Stats | undefined,
    parent: DirScope | undefined,
  ): boolean => {
    const listed = openDirNoFollow(at, {
      maxEntries: budget,
      ...(expect ? { expect } : {}),
      ...(parent ? { parent } : {}),
      ...(opts.byPath ? { byPath: true } : {}),
    });
    if (!listed.ok) {
      refuse(rel, listed.code);
      // A refused dir is recorded and its siblings are still listed; only the entry cap
      // stops the whole walk (so the listing never depends on readdir order).
      return listed.code !== "too-many";
    }
    try {
      budget -= listed.names.length;
      for (const name of listed.names) {
        const child = rel ? `${rel}/${name}` : name;
        // Through this dir's scope: on Linux its open fd, so no ancestor is looked up again.
        const childAt = listed.scope.child(name);
        let st: Stats;
        try {
          st = lstat(childAt, join(dir, child));
        } catch {
          out.push(child); // vanished mid-walk: listed, so an unaccounted name still fails
          continue;
        }
        if (st.isDirectory()) {
          if (!walk(child, childAt, st, listed.scope)) return false;
        } else out.push(child);
      }
      // By path (no /proc): an ancestor swapped (or changed) while this dir's children were
      // looked up is caught here, after the fact, even if undone; see `DirScope`.
      if (!listed.scope.intact()) refuse(rel, "swapped");
      return true;
    } finally {
      listed.close();
    }
  };
  walk("", dir, undefined, undefined);
  return out;
}

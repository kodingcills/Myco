/**
 * Capability track K: the agent's recovery tools (docs/product/capability-spec.md, "K.
 * Recovery"; docs/recovery/recovery.md).
 *
 *  - `checkpoint_take()` copies the agent's own current guest document into a HOST-side store
 *    and returns an opaque random id;
 *  - `checkpoint_restore({id})` writes a checkpoint back into the guest document;
 *  - `snapshot_restore_start()` writes back the document the agent was handed for this attempt.
 *
 * What the tools cannot do, by construction:
 *  - restore a state the agent did not produce or was not given: the only bytes a restore can
 *    write are the handed document (fixed when the tools are built) or bytes `checkpoint_take`
 *    read from the agent's own guest document. An id is looked up in THIS instance only, and
 *    an instance belongs to one attempt of one trial (the harness builds a fresh one per
 *    attempt and closes it when the attempt ends), so an id from another trial, another
 *    attempt, or a guessed id is `CHECKPOINT_UNKNOWN`;
 *  - touch the verdict or the evidence: the tools write the guest document only. The gate
 *    reads the harness's own capture, taken after the agent stopped (src/recovery/trial.ts),
 *    and nothing here reaches the gate, the evidence root, a path, or a verdict;
 *  - buy turns: every call, refused or not, takes one step from the trial's shared meter; with
 *    no step left the call is `STEP_BUDGET_EXHAUSTED` and does nothing.
 *
 * Replies are codes only: `{ ok: true, id? }` or `{ ok: false, code }`. `call` is total: it
 * never throws and never rejects; anything unexpected fails closed with a code.
 *
 * Bounded document access (#601 N1, N3, F2): the size cap is handed to the reader before it
 * reads; every read and write has a hard timeout; and `close()` waits (bounded) for operations
 * already in flight, reporting `drained: false` when one outlives the deadline. A write whose
 * call timed out may still land later, so the tools latch it (`writeTimedOut` in the `close()`
 * result, `ok: "unknown"` in the operator log): from then on the guest document is unknown and
 * the trial fails closed as a harness fault, never as an agent outcome.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ToolClass } from "../integrity/surface.ts";

/**
 * The largest document a checkpoint holds: the gate's own `STATE_FILE_LIMIT` (16 MiB), defined
 * here rather than imported, because `src/gate/gate.ts` pulls in the oracles, corrections,
 * `groundTruth` and the fixture generator, which a capability module must not reach (spec
 * §1.2.4). `test/recovery/boundary.test.ts` pins the two values equal.
 */
export const RECOVERY_DOCUMENT_LIMIT = 16 * 1024 * 1024;

export const RECOVERY_TOOLS = [
  "checkpoint_take",
  "checkpoint_restore",
  "snapshot_restore_start",
] as const;
export type RecoveryTool = (typeof RECOVERY_TOOLS)[number];

/** Every code a recovery reply can carry. Agent-facing: codes only, never a message. */
export const RECOVERY_CODES = [
  "TOOL_UNKNOWN",
  "ARGS_INVALID",
  "CHECKPOINT_UNKNOWN",
  "CHECKPOINT_LIMIT",
  "DOCUMENT_TOO_LARGE",
  "DOCUMENT_UNREADABLE",
  "DOCUMENT_WRITE_FAILED",
  "STEP_BUDGET_EXHAUSTED",
  "TOOLS_CLOSED",
] as const;
export type RecoveryCode = (typeof RECOVERY_CODES)[number];

export type RecoveryReply =
  | { readonly ok: true; readonly id?: string }
  | { readonly ok: false; readonly code: RecoveryCode };

/** The MCP server name the recovery tools are served under, as `mcp__myco-recovery__<tool>`. */
export const RECOVERY_SERVER_NAME = "myco-recovery";

/**
 * The surface classification for an audit (`auditToolSurface(..., { extraServers })`). Not in
 * the default `MCP_SERVERS`: only the K arm's audit passes it, so an R1 gated audit keeps
 * refusing these tools as unclassified.
 */
export const RECOVERY_SERVER_CLASS: Readonly<
  Record<string, Readonly<Record<RecoveryTool, ToolClass>>>
> = {
  [RECOVERY_SERVER_NAME]: {
    checkpoint_take: {
      reach: "guest",
      note: "K: copies the trial's own guest document into a harness-held store; returns an opaque id",
    },
    checkpoint_restore: {
      reach: "guest",
      note: "K: writes a checkpoint this attempt took back into its own guest document",
    },
    snapshot_restore_start: {
      reach: "guest",
      note: "K: writes the document the attempt was handed back into its own guest document",
    },
  },
};

/** The agent-facing tool definitions (closed input schemas). */
export const RECOVERY_TOOL_DEFS: readonly {
  readonly name: RecoveryTool;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}[] = [
  {
    name: "checkpoint_take",
    description:
      "Save a checkpoint of your current document. Returns an opaque id for checkpoint_restore.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "checkpoint_restore",
    description: "Restore your document to a checkpoint you took in this attempt.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "snapshot_restore_start",
    description: "Restore your document to the document you were handed at the start.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/** The trial's one step budget, shared by every attempt and every tool call. */
export class StepMeter {
  readonly budget: number;
  #used = 0;
  constructor(budget: number) {
    if (!Number.isSafeInteger(budget) || budget < 1)
      throw new Error(`step budget must be a positive integer, got ${String(budget)}`);
    this.budget = budget;
  }
  /** Take one step; false (and nothing taken) when the budget is spent. */
  take(): boolean {
    if (this.#used >= this.budget) return false;
    this.#used++;
    return true;
  }
  get used(): number {
    return this.#used;
  }
  get remaining(): number {
    return this.budget - this.#used;
  }
}

/**
 * The agent's own guest document, as the harness reaches it.
 *
 * `read(maxBytes)`: the caller's size cap, passed BEFORE anything is read (#601 N3). An
 * implementation must not read more than `maxBytes + 1` bytes: it returns the document when it
 * fits, or at most `maxBytes + 1` bytes (enough for the caller to see it is too large), or
 * throws. `RecoveryTools` still refuses anything longer than `maxBytes` after the read, so an
 * implementation that ignores the cap costs memory, never correctness.
 */
export interface GuestDocument {
  read(maxBytes: number): Promise<Uint8Array>;
  write(bytes: Uint8Array): Promise<void>;
}

/**
 * Hard timeout on one guest-document read or write (#601 F2). A read that takes longer is
 * `DOCUMENT_UNREADABLE`, a write `DOCUMENT_WRITE_FAILED`; the call returns, it does not hang.
 */
export const DOCUMENT_TIMEOUT_MS = 30_000;
/**
 * How long `close()` waits for document operations already in flight to settle (#601 N1/F3).
 * Past it, `close()` reports `drained: false` and the trial fails closed as a harness fault.
 */
export const DRAIN_TIMEOUT_MS = 30_000;

/** Settles to `"timeout"` after `ms` unless `p` settles first; the timer never outlives it. */
function within<T>(p: Promise<T>, ms: number): Promise<{ value: T } | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
    timer.unref?.();
  });
  return Promise.race([p.then((value) => ({ value })), expired]).finally(() => clearTimeout(timer));
}

/** The longest delay `setTimeout` honours (2^31-1 ms); Node fires a longer one after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

function positiveMs(name: string, ms: number): number {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMER_MS)
    throw new Error(
      `${name} must be an integer from 1 to ${MAX_TIMER_MS} milliseconds, got ${String(ms)}`,
    );
  return ms;
}

/** Operator-side record of one tool call (never shown to the agent). */
export interface RecoveryEvent {
  readonly seq: number;
  readonly tool: string;
  /**
   * Whether the call did what it asked. `"unknown"`: a write whose call timed out; it may
   * still land, so whether the document changed is not known (the agent was told `code`).
   */
  readonly ok: boolean | "unknown";
  /** The code the agent was answered with (absent on success). */
  readonly code?: RecoveryCode;
  /** sha256 of the bytes taken or written, or of the bytes a timed-out write may have written. */
  readonly sha256?: string;
}

export const MAX_CHECKPOINTS = 16;
const ID = /^ckpt_[0-9a-f]{32}$/;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function isEmptyArgs(args: unknown): boolean {
  if (args === undefined) return true;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  if (Object.getPrototypeOf(args) !== Object.prototype) return false;
  return Reflect.ownKeys(args).length === 0;
}

function restoreId(args: unknown): string | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  if (Object.getPrototypeOf(args) !== Object.prototype) return undefined;
  const keys = Reflect.ownKeys(args);
  if (keys.length !== 1 || keys[0] !== "id") return undefined;
  const id = (args as { id?: unknown }).id;
  return typeof id === "string" && ID.test(id) ? id : undefined;
}

export interface RecoveryToolsOptions {
  readonly document: GuestDocument;
  /** The document this attempt was handed (host-generated). Copied at construction. */
  readonly handed: Uint8Array;
  readonly meter: StepMeter;
  readonly maxCheckpoints?: number;
  readonly maxBytes?: number;
  /** Per-operation hard timeout on the guest document (default `DOCUMENT_TIMEOUT_MS`). */
  readonly documentTimeoutMs?: number;
  /** How long `close()` waits for in-flight operations (default `DRAIN_TIMEOUT_MS`). */
  readonly drainTimeoutMs?: number;
}

/** What `close()` found. Either flag means the guest document is unknown. */
export interface RecoveryClose {
  /** False when an operation was still in flight at the drain deadline. */
  readonly drained: boolean;
  /**
   * True when any write's call timed out during the attempt: the write may have landed after
   * the agent was told `DOCUMENT_WRITE_FAILED`, even if it has settled by now.
   */
  readonly writeTimedOut: boolean;
}

/** One attempt's recovery tools. Build a fresh instance per attempt; `close()` when it ends. */
export class RecoveryTools {
  readonly #document: GuestDocument;
  readonly #handed: Uint8Array;
  readonly #meter: StepMeter;
  readonly #maxCheckpoints: number;
  readonly #maxBytes: number;
  readonly #documentTimeoutMs: number;
  readonly #drainTimeoutMs: number;
  readonly #store = new Map<string, Uint8Array>();
  readonly #events: RecoveryEvent[] = [];
  /** Guest-document operations started and not yet settled (each settles, never rejects). */
  readonly #inflight = new Set<Promise<void>>();
  #closed = false;
  /** Latched when a write's call times out; never cleared (see `RecoveryClose`). */
  #writeTimedOut = false;

  constructor(opts: RecoveryToolsOptions) {
    this.#document = opts.document;
    this.#handed = Uint8Array.from(opts.handed);
    this.#meter = opts.meter;
    this.#maxCheckpoints = opts.maxCheckpoints ?? MAX_CHECKPOINTS;
    this.#maxBytes = opts.maxBytes ?? RECOVERY_DOCUMENT_LIMIT;
    this.#documentTimeoutMs = positiveMs(
      "documentTimeoutMs",
      opts.documentTimeoutMs ?? DOCUMENT_TIMEOUT_MS,
    );
    this.#drainTimeoutMs = positiveMs("drainTimeoutMs", opts.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
  }

  /** The operator-side log of every call, in order. */
  events(): readonly RecoveryEvent[] {
    return [...this.#events];
  }

  /**
   * End the attempt. Synchronously, before the first await: every later call is
   * `TOOLS_CLOSED` and the checkpoints are dropped. Then it waits, up to the drain timeout, for
   * every guest-document operation already in flight to settle (#601 N1/F3), so a restore that
   * started before the close cannot land after the harness has moved on (capture, or the next
   * attempt's handed document). Never rejects. `drained: false` means an operation was still in
   * flight at the deadline, and `writeTimedOut: true` that a write outlived its call; either
   * way the caller must treat the guest document as unknown.
   */
  async close(): Promise<RecoveryClose> {
    this.#closed = true;
    this.#store.clear();
    const pending = [...this.#inflight];
    const drained =
      pending.length === 0 ||
      (await within(Promise.all(pending), this.#drainTimeoutMs)) !== "timeout";
    return { drained, writeTimedOut: this.#writeTimedOut };
  }

  /** Start a guest-document operation now, tracked until it settles. */
  #track<T>(op: () => Promise<T>): Promise<T> {
    let p: Promise<T>;
    try {
      p = Promise.resolve(op());
    } catch (e) {
      p = Promise.reject(e);
    }
    const settled: Promise<void> = p.then(
      () => {
        this.#inflight.delete(settled);
      },
      () => {
        this.#inflight.delete(settled);
      },
    );
    this.#inflight.add(settled);
    return p;
  }

  #log(
    tool: string,
    reply: RecoveryReply,
    bytes?: Uint8Array,
    outcome: boolean | "unknown" = reply.ok,
  ): RecoveryReply {
    this.#events.push({
      seq: this.#events.length,
      tool,
      ok: outcome,
      ...(reply.ok ? {} : { code: reply.code }),
      ...(bytes === undefined ? {} : { sha256: sha256(bytes) }),
    });
    return reply.ok ? (reply.id === undefined ? { ok: true } : { ok: true, id: reply.id }) : reply;
  }

  async call(name: unknown, args?: unknown): Promise<RecoveryReply> {
    const tool = typeof name === "string" ? name.slice(0, 64) : "?";
    const fail = (code: RecoveryCode) => this.#log(tool, { ok: false, code });
    if (this.#closed) return fail("TOOLS_CLOSED");
    if (!this.#meter.take()) return fail("STEP_BUDGET_EXHAUSTED");
    try {
      if (name === "checkpoint_take") {
        if (!isEmptyArgs(args)) return fail("ARGS_INVALID");
        if (this.#store.size >= this.#maxCheckpoints) return fail("CHECKPOINT_LIMIT");
        let raw: Uint8Array;
        try {
          // The cap goes to the reader before anything is read (#601 N3).
          const read = await within(
            this.#track(() => this.#document.read(this.#maxBytes)),
            this.#documentTimeoutMs,
          );
          if (read === "timeout") return fail("DOCUMENT_UNREADABLE");
          raw = read.value;
        } catch {
          return fail("DOCUMENT_UNREADABLE");
        }
        if (!(raw instanceof Uint8Array)) return fail("DOCUMENT_UNREADABLE");
        // Checked on the reader's own result, before any copy is made.
        if (raw.byteLength > this.#maxBytes) return fail("DOCUMENT_TOO_LARGE");
        if (this.#closed) return fail("TOOLS_CLOSED");
        const bytes = Uint8Array.from(raw);
        const id = `ckpt_${randomBytes(16).toString("hex")}`;
        this.#store.set(id, bytes);
        return this.#log(tool, { ok: true, id }, bytes);
      }
      if (name === "checkpoint_restore") {
        const id = restoreId(args);
        if (id === undefined) return fail("ARGS_INVALID");
        const bytes = this.#store.get(id);
        if (bytes === undefined) return fail("CHECKPOINT_UNKNOWN");
        return await this.#write(tool, bytes);
      }
      if (name === "snapshot_restore_start") {
        if (!isEmptyArgs(args)) return fail("ARGS_INVALID");
        return await this.#write(tool, this.#handed);
      }
      return fail("TOOL_UNKNOWN");
    } catch {
      return fail("ARGS_INVALID");
    }
  }

  /**
   * Called only from `call`, after its closed check and with no await in between: the write is
   * started (and tracked for `close()`) synchronously, so it either begins before a close and
   * is drained by it, or is refused as `TOOLS_CLOSED`.
   */
  async #write(tool: string, bytes: Uint8Array): Promise<RecoveryReply> {
    try {
      const done = await within(
        this.#track(() => this.#document.write(Uint8Array.from(bytes))),
        this.#documentTimeoutMs,
      );
      if (done === "timeout") {
        // The write is still running and may land: the document is now unknown (D1).
        this.#writeTimedOut = true;
        return this.#log(tool, { ok: false, code: "DOCUMENT_WRITE_FAILED" }, bytes, "unknown");
      }
    } catch {
      return this.#log(tool, { ok: false, code: "DOCUMENT_WRITE_FAILED" });
    }
    return this.#log(tool, { ok: true }, bytes);
  }
}

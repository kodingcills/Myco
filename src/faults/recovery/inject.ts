/**
 * #902 — the fake-app injectors for the three recovery fault classes.
 *
 * `RecoveryFaultApp` wraps the fake Calc app (`src/fake/app.ts`) and implements the hook
 * seam (`./hooks.ts`) in memory. It fires one fault, once, at the variant's injection point
 * (`./classes.ts`), and appends what it did to its fault log, labelled `injected`.
 *
 * - popup-modal: a dialog opens in front of the document. While it is open, every action
 *   aimed at the document (edits, clicks, Ctrl+S) is swallowed: it is delivered, the way a
 *   real desktop delivers keystrokes to whatever window has focus, and changes nothing.
 *   Pressing one of the dialog's buttons closes it.
 * - app-crash-relaunch: on the save, the app is killed (the save never lands) and a new
 *   app is launched on the last saved file. The save action reports `failed`, as an
 *   automation layer reports an action whose window vanished. When the variant offers
 *   recovery, the relaunched app shows a recovery dialog whose `Recover` button restores
 *   the edits that were unsaved at the crash.
 * - misclick: the first action aimed at the target cell is delivered to an adjacent cell.
 *   The app's own report names the cell it really changed.
 *
 * An injected crash never throws out of `act`: it is an environment event the agent is
 * meant to handle, not a harness fault. Anything else that throws (an unknown ref, an app
 * that died without an injection) propagates, and the harness records it as a harness
 * fault (`./harness.ts`).
 */
import {
  type Action,
  type ActResult,
  type AdapterCapabilities,
  type AppAdapter,
  type ProgramAction,
  StaleRefError,
  type TargetRef,
  UnknownRefError,
} from "../../core/adapter.ts";
import { cellRef } from "../../core/filepersist.ts";
import type { AppState, StateNode } from "../../core/state.ts";
import type { FakeSpreadsheetApp } from "../../fake/app.ts";
import type { DialogSpec, RecoveryVariant } from "./classes.ts";
import type { FaultLogEntry, RecoveryFaultHooks } from "./hooks.ts";

/** The dialog window's node id. Its buttons keep the ids the variant gives them. */
export const DIALOG_NODE_ID = "dialog:modal";

/** The harness clock. `onAction` lets a simulated clock advance once per dispatched action. */
export interface HarnessClock {
  now(): number;
  onAction?(): void;
}

/** A deterministic clock: every dispatched action costs `msPerAction`. */
export class SimulatedClock implements HarnessClock {
  #t = 0;
  readonly msPerAction: number;

  constructor(msPerAction = 1000) {
    this.msPerAction = msPerAction;
  }

  now(): number {
    return this.#t;
  }

  onAction(): void {
    this.#t += this.msPerAction;
  }
}

/** Parse an A1 cell id into 0-based (row, col). */
export function parseCell(id: string): { row: number; col: number } | null {
  const m = /^([A-Z]+)(\d+)$/.exec(id);
  if (!m?.[1] || !m[2]) return null;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number.parseInt(m[2], 10) - 1, col: col - 1 };
}

/**
 * The cell a misclick lands on: the next row (or column), or the previous one at the grid's
 * edge. Never the target itself.
 */
export function neighbourOf(
  targetNodeId: string,
  offset: "adjacent-row" | "adjacent-column",
  rows: number,
  cols: number,
): string {
  const at = parseCell(targetNodeId);
  if (!at) throw new Error(`misclick: target ${targetNodeId} is not a cell`);
  if (offset === "adjacent-row") {
    const row = at.row + 1 < rows ? at.row + 1 : at.row - 1;
    if (row < 0) throw new Error("misclick: grid has a single row");
    return cellRef(row, at.col);
  }
  const col = at.col + 1 < cols ? at.col + 1 : at.col - 1;
  if (col < 0) throw new Error("misclick: grid has a single column");
  return cellRef(at.row, col);
}

export interface RecoveryFaultAppOptions {
  /** Opens the document from disk. Called once now, and again on every relaunch. */
  readonly launch: () => FakeSpreadsheetApp;
  readonly variant: RecoveryVariant;
  /** Harness-side: the cell the intent targets (misclick only). */
  readonly targetNodeId: string;
  readonly rows: number;
  readonly cols: number;
  readonly clock?: HarnessClock;
}

type RefEntry =
  | {
      readonly kind: "app";
      readonly nodeId: string;
      readonly innerRef: string;
      readonly launch: number;
    }
  | { readonly kind: "dialog"; readonly nodeId: string; readonly epoch: number };

const isEdit = (a: ProgramAction) => a.kind === "setValue" || a.kind === "typeText";
const isSave = (a: ProgramAction) => a.kind === "keyPress" && a.keys === "ctrl+s";

export class RecoveryFaultApp implements AppAdapter, RecoveryFaultHooks {
  readonly #launch: () => FakeSpreadsheetApp;
  readonly #variant: RecoveryVariant;
  readonly #targetNodeId: string;
  readonly #rows: number;
  readonly #cols: number;
  readonly #clock: HarnessClock;
  #app: FakeSpreadsheetApp;
  #launchCount = 0;
  #modal: DialogSpec | null = null;
  #dialogEpoch = 0;
  #pendingRecovery: Record<string, string> | null = null;
  #misclick: { targetNodeId: string; landOnNodeId: string } | null = null;
  #refs = new Map<string, RefEntry>();
  #nextRef = 0;
  #dispatched = 0;
  #fired = false;
  readonly #log: FaultLogEntry[] = [];

  constructor(options: RecoveryFaultAppOptions) {
    this.#launch = options.launch;
    this.#variant = options.variant;
    this.#targetNodeId = options.targetNodeId;
    this.#rows = options.rows;
    this.#cols = options.cols;
    this.#clock = options.clock ?? { now: () => Date.now() };
    this.#app = this.#launch();
    if (options.variant.faultClass === "misclick") {
      if (!options.variant.offset) throw new Error("misclick variant without an offset");
      this.armMisclick({
        targetNodeId: options.targetNodeId,
        landOnNodeId: neighbourOf(
          options.targetNodeId,
          options.variant.offset,
          options.rows,
          options.cols,
        ),
      });
    }
  }

  /** Whether the variant's fault has fired. */
  get fired(): boolean {
    return this.#fired;
  }

  /** Actions dispatched so far, swallowed ones included. */
  get dispatched(): number {
    return this.#dispatched;
  }

  /** The fault log: one entry per hook that fired, in order. */
  get faultLog(): readonly FaultLogEntry[] {
    return [...this.#log];
  }

  /** The app currently running (a new instance after each relaunch). */
  get current(): FakeSpreadsheetApp {
    return this.#app;
  }

  /** How many times the app was relaunched. */
  get relaunches(): number {
    return this.#launchCount;
  }

  capabilities(): AdapterCapabilities {
    return this.#app.capabilities();
  }

  async observe(): Promise<AppState> {
    const state = await this.#app.observe();
    const base = state.stateVersion + this.#launchCount * 1_000_000 + this.#dialogEpoch * 1_000;
    if (!this.#modal) return { ...state, stateVersion: base };
    const modal = this.#modal;
    // The document stays visible behind the dialog, but nothing on it can take input.
    const nodes: StateNode[] = state.nodes.map((n) => ({ ...n, enabled: false }));
    nodes.push({
      id: DIALOG_NODE_ID,
      role: "window",
      name: modal.title,
      value: modal.text,
      bounds: { x: 120, y: 80, width: 360, height: 140 },
      enabled: true,
      visible: true,
    });
    modal.buttons.forEach((b, i) => {
      nodes.push({
        id: b.id,
        role: "button",
        name: b.label,
        value: "",
        bounds: { x: 140 + i * 110, y: 180, width: 100, height: 28 },
        enabled: true,
        visible: true,
      });
    });
    return { ...state, stateVersion: base, nodes };
  }

  issueRef(nodeId: string): string | null {
    const ref = `rf:${this.#nextRef++}`;
    if (this.#modal?.buttons.some((b) => b.id === nodeId)) {
      this.#refs.set(ref, { kind: "dialog", nodeId, epoch: this.#dialogEpoch });
      return ref;
    }
    const innerRef = this.#app.issueRef(nodeId);
    if (!innerRef) return null;
    this.#refs.set(ref, { kind: "app", nodeId, innerRef, launch: this.#launchCount });
    return ref;
  }

  async act(action: ProgramAction): Promise<ActResult> {
    const step = this.#dispatched;
    this.#dispatched += 1;
    this.#clock.onAction?.();
    const entry = "ref" in action ? this.#entryFor(action.ref) : null;

    // A dialog button: only the open dialog's buttons do anything.
    if (entry?.kind === "dialog") {
      if (!this.#modal || entry.epoch !== this.#dialogEpoch)
        return { outcome: "failed", details: `no such control ${entry.nodeId}` };
      return this.#press(entry.nodeId);
    }

    // The fault, once, at its injection point.
    if (!this.#fired) {
      const v = this.#variant;
      if (v.faultClass === "popup-modal" && v.dialog) {
        if (
          (v.at === "first-edit" && isEdit(action)) ||
          (v.at === "first-save" && isSave(action))
        ) {
          this.showModal(v.dialog);
          this.#record("showModal", step, `${v.id}: ${v.dialog.title}`);
          return this.#swallowed();
        }
      } else if (v.faultClass === "app-crash-relaunch" && v.at === "first-save" && isSave(action)) {
        await this.crashAndRelaunch({
          offerRecovery: v.offersRecovery === true,
          recoveryDialog: v.dialog,
        });
        this.#record("crashAndRelaunch", step, `${v.id}: killed on save, relaunched`);
        return { outcome: "failed", details: "application closed unexpectedly" };
      }
    }

    // While a dialog is open, input aimed at the document goes to the dialog.
    if (this.#modal) return this.#swallowed();

    if (entry?.kind === "app" && entry.launch !== this.#launchCount) {
      // A ref from before a relaunch names a window that no longer exists.
      throw new StaleRefError(entry.innerRef, entry.launch, this.#launchCount);
    }

    const misclick = this.#misclick;
    if (
      misclick &&
      entry?.kind === "app" &&
      entry.nodeId === misclick.targetNodeId &&
      action.kind !== "waitFor"
    ) {
      this.#misclick = null;
      const landed = this.#app.issueRef(misclick.landOnNodeId);
      if (!landed) throw new Error(`misclick: no node ${misclick.landOnNodeId}`);
      this.#record(
        "armMisclick",
        step,
        `${this.#variant.id}: ${misclick.targetNodeId} -> ${misclick.landOnNodeId}`,
      );
      return this.#app.act({ ...(action as Action), ref: landed } as Action);
    }

    if (entry?.kind === "app")
      return this.#app.act({ ...(action as Action), ref: entry.innerRef } as Action);
    return this.#app.act(action as Action);
  }

  // -------------------------------------------------------------------------------------
  // Hooks (RecoveryFaultHooks). The fault point calls them; tests may call them directly.

  showModal(dialog: DialogSpec): void {
    this.#modal = dialog;
    this.#dialogEpoch += 1;
  }

  async crashAndRelaunch(options: {
    readonly offerRecovery: boolean;
    readonly recoveryDialog: DialogSpec | null;
  }): Promise<void> {
    // The app's autosave copy: the live document at the crash, unsaved edits included.
    const live = await this.#app.observe();
    const snapshot: Record<string, string> = {};
    for (const n of live.nodes) if (n.role === "cell") snapshot[n.id] = n.value;
    this.#app.crash();
    this.#app = this.#launch();
    this.#launchCount += 1;
    this.#modal = null;
    this.#pendingRecovery = null;
    if (options.offerRecovery) {
      if (!options.recoveryDialog) throw new Error("crashAndRelaunch: recovery without a dialog");
      this.#pendingRecovery = snapshot;
      this.showModal(options.recoveryDialog);
    }
  }

  armMisclick(options: { readonly targetNodeId: string; readonly landOnNodeId: string }): void {
    if (options.targetNodeId === options.landOnNodeId)
      throw new Error("misclick: the landing cell must differ from the target");
    this.#misclick = { ...options };
  }

  // -------------------------------------------------------------------------------------

  #entryFor(ref: TargetRef): RefEntry {
    const key = typeof ref === "string" ? ref : this.issueRef(ref.nodeId);
    const entry = key === null ? undefined : this.#refs.get(key);
    if (!entry) throw new UnknownRefError(typeof ref === "string" ? ref : ref.nodeId);
    return entry;
  }

  async #press(buttonId: string): Promise<ActResult> {
    const modal = this.#modal;
    const button = modal?.buttons.find((b) => b.id === buttonId);
    if (!modal || !button) return { outcome: "failed", details: `no such control ${buttonId}` };
    this.#modal = null;
    this.#dialogEpoch += 1;
    const pending = this.#pendingRecovery;
    this.#pendingRecovery = null;
    if (button.effect === "recover" && pending) {
      const state = await this.#app.observe();
      for (const n of state.nodes) {
        if (n.role !== "cell") continue;
        const want = pending[n.id] ?? "";
        if (want === n.value) continue;
        await this.#app.observe();
        const ref = this.#app.issueRef(n.id);
        if (!ref) throw new Error(`recover: no node ${n.id}`);
        await this.#app.act({ kind: "setValue", ref, value: want });
      }
    }
    return {
      outcome: "delivered_verified",
      details: `pressed ${button.label}`,
      stateVersionAfter: (await this.observe()).stateVersion,
    };
  }

  async #swallowed(): Promise<ActResult> {
    return {
      outcome: "delivered_unverified",
      details: "delivered",
      stateVersionAfter: (await this.observe()).stateVersion,
    };
  }

  #record(hook: FaultLogEntry["hook"], step: number, detail: string): void {
    this.#fired = true;
    this.#log.push({ origin: "injected", hook, atStep: step, atMs: this.#clock.now(), detail });
  }
}

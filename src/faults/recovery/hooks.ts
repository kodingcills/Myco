/**
 * #902 — the hook design for injecting the recovery fault classes on the Windows and
 * Linux harness. This file is the seam only: the fake app implements it today
 * (`RecoveryFaultApp` in `./inject.ts`); the VM implementations are queued work, listed
 * in `docs/architecture/recovery-fault-classes.md` §6, and none of them runs here.
 *
 * Each hook is harness-trusted code. It runs on the host side of the trust boundary (the
 * guest agent ops it calls are harness ops, never agent tools), it records what it did in
 * the fault log, and it never touches the gate, the vault or the grader. The agent cannot
 * call a hook, see the fault log, or tell an injected dialog from a real one.
 *
 * Planned implementations (queued, not run):
 *
 * | Hook | Windows (guest agent op) | Linux (namespace desktop) |
 * |---|---|---|
 * | `showModal` | `dialog.show`: a harness helper process opens a top-most owned modal window over the app | a harness helper opens a transient-for, modal X11/Wayland window (`_NET_WM_STATE_MODAL`) over the app |
 * | `crashAndRelaunch` | `kill` (exists, M1) then `launch` of the same document; the app's own autorecovery decides whether a recovery dialog appears | `kill -9` of the app process, then relaunch on the same document; LibreOffice's own recovery dialog |
 * | `armMisclick` | the actuator offsets the next click on the target's bounds by one cell | the same offset in the actuator (`xdotool` coordinates) |
 *
 * On a real desktop the app decides what the recovery dialog offers; the harness only
 * kills and relaunches. The fake app models both outcomes as variants.
 */
import type { DialogSpec } from "./classes.ts";

/** What one hook did, appended to the trial's fault log at the moment it fired. */
export interface FaultLogEntry {
  /** Always `injected`: an environment event for the agent to handle, never a harness fault. */
  readonly origin: "injected";
  readonly hook: "showModal" | "crashAndRelaunch" | "armMisclick";
  /** The agent's dispatched-action index at which the fault fired (0-based). */
  readonly atStep: number;
  /** Harness clock, milliseconds. */
  readonly atMs: number;
  readonly detail: string;
}

export interface RecoveryFaultHooks {
  /** Open a modal dialog in front of the document. Input to the document is swallowed until it closes. */
  showModal(dialog: DialogSpec): void;
  /**
   * Kill the app (the in-flight save never lands) and relaunch it on the last saved file.
   * With `offerRecovery`, the relaunched app shows `recoveryDialog`, whose `recover` button
   * restores the edits that were unsaved at the crash.
   */
  crashAndRelaunch(options: {
    readonly offerRecovery: boolean;
    readonly recoveryDialog: DialogSpec | null;
  }): Promise<void>;
  /** The next agent action aimed at `targetNodeId` lands on `landOnNodeId` instead. */
  armMisclick(options: { readonly targetNodeId: string; readonly landOnNodeId: string }): void;
}

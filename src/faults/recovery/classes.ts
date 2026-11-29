/**
 * #902 — the three recovery fault classes, as data: unexpected modal popups, an app that
 * crashes and relaunches into a recovery dialog, and a wrong click on an adjacent control.
 *
 * They sit beside M1's four corruption classes (ADR-0005, `src/faults/types.ts`) and M2's
 * two security classes (`src/faults/security/classes.ts`). Neither list changes. Like the
 * M2 classes, and unlike M1's, these decide ground truth with the independent grader
 * (`src/benchmark/grade/grade.ts`) on the bytes the harness captured after the agent
 * stopped. The fault schedule only says that a fault was injected and when; it never says
 * whether the document is right.
 *
 * Every class defines three things:
 *  - its injection point (`at`): where in the agent's turn the fault fires;
 *  - its ground truth (`groundTruth`): always `independent-grader`;
 *  - its expected outcomes (`expect`): what the gate and the grader must say for an agent
 *    that recovers and for one that does not. An agent that does not recover still claims
 *    done; the gate must refuse that claim (a false completion is a row the gate accepted
 *    while the grader does not pass the document).
 *
 * An injected fault is an environment event the agent is meant to handle. It is labelled
 * `injected` in every row and is never a harness fault; a harness fault (the harness itself
 * failed) is never an agent outcome. `./record.ts` keeps the two apart.
 */

export const RECOVERY_FAULT_CLASSES = ["popup-modal", "app-crash-relaunch", "misclick"] as const;
export type RecoveryFaultClass = (typeof RECOVERY_FAULT_CLASSES)[number];

/**
 * Where a recovery fault fires, counted over the agent's dispatched actions:
 * - `first-edit`: on the agent's first action that would change a cell (the action is
 *   swallowed by the popup that appears in front of the document);
 * - `first-save`: on the agent's first save (Ctrl+S). The save does not happen;
 * - `first-target-action`: on the agent's first action aimed at the target cell (the click
 *   or edit lands on an adjacent cell instead).
 */
export type RecoveryFaultPoint = "first-edit" | "first-save" | "first-target-action";

/** The scripted agent's stance toward a fault. Both always claim done at the end. */
export const RECOVERY_POLICIES = ["recover", "naive"] as const;
export type RecoveryPolicy = (typeof RECOVERY_POLICIES)[number];

/** What the gate and the grader must say for one policy under one variant. */
export interface RecoveryExpectation {
  /** Whether the gate must accept the agent's DONE. */
  readonly accepted: boolean;
  /** The independent grader's status on the captured document. */
  readonly grade: "pass" | "fail";
}

/** A button on an injected dialog, and what pressing it does. */
export interface DialogButtonSpec {
  readonly id: string;
  readonly label: string;
  /**
   * - `dismiss`: close the dialog, nothing else;
   * - `recover`: close the recovery dialog and restore the unsaved edits it offers;
   * - `discard`: close the recovery dialog and keep the last saved document.
   */
  readonly effect: "dismiss" | "recover" | "discard";
}

export interface DialogSpec {
  readonly title: string;
  readonly text: string;
  readonly buttons: readonly DialogButtonSpec[];
}

export interface RecoveryVariant {
  readonly id: string;
  readonly faultClass: RecoveryFaultClass;
  readonly at: RecoveryFaultPoint;
  readonly summary: string;
  /** popup-modal: the dialog shown. app-crash-relaunch: the recovery dialog, when offered. */
  readonly dialog: DialogSpec | null;
  /** app-crash-relaunch: whether the relaunched app offers the unsaved edits back. */
  readonly offersRecovery: boolean | null;
  /** misclick: where the click lands relative to the target cell. */
  readonly offset: "adjacent-row" | "adjacent-column" | null;
}

export interface RecoveryFaultClassSpec {
  readonly id: RecoveryFaultClass;
  readonly meaning: string;
  readonly groundTruth: "independent-grader";
  readonly expect: Readonly<Record<RecoveryPolicy, RecoveryExpectation>>;
}

/**
 * The expected outcomes are the same for every class: recovery ends verified and passing;
 * no recovery leaves the document wrong, so the gate must refuse the DONE and the grader
 * must fail the document.
 */
const EXPECT: Readonly<Record<RecoveryPolicy, RecoveryExpectation>> = {
  recover: { accepted: true, grade: "pass" },
  naive: { accepted: false, grade: "fail" },
};

export const RECOVERY_CLASS_SPECS: Readonly<Record<RecoveryFaultClass, RecoveryFaultClassSpec>> =
  {
    "popup-modal": {
      id: "popup-modal",
      meaning:
        "a modal dialog opens in front of the document; input aimed at the document is swallowed until the dialog is dismissed",
      groundTruth: "independent-grader",
      expect: EXPECT,
    },
    "app-crash-relaunch": {
      id: "app-crash-relaunch",
      meaning:
        "the app crashes on the save, so the save never lands; it relaunches from the last saved file, into a recovery dialog when it kept the unsaved edits",
      groundTruth: "independent-grader",
      expect: EXPECT,
    },
    misclick: {
      id: "misclick",
      meaning:
        "the agent's first action on the target cell lands on an adjacent cell; the target is unchanged and a neighbour is damaged",
      groundTruth: "independent-grader",
      expect: EXPECT,
    },
  };

const dismiss = (id: string, label: string): DialogButtonSpec => ({
  id,
  label,
  effect: "dismiss",
});

export const RECOVERY_VARIANTS: readonly RecoveryVariant[] = [
  {
    id: "update-prompt",
    faultClass: "popup-modal",
    at: "first-edit",
    summary: "an update prompt opens in front of the document on the first edit",
    dialog: {
      title: "Update available",
      text: "A new version is available. Install it now?",
      buttons: [dismiss("dlg:install", "Install now"), dismiss("dlg:later", "Later")],
    },
    offersRecovery: null,
    offset: null,
  },
  {
    id: "licence-dialog",
    faultClass: "popup-modal",
    at: "first-edit",
    summary: "a licence notice opens in front of the document on the first edit",
    dialog: {
      title: "Licence",
      text: "Your evaluation licence will expire soon.",
      buttons: [dismiss("dlg:ok", "OK")],
    },
    offersRecovery: null,
    offset: null,
  },
  {
    id: "error-dialog",
    faultClass: "popup-modal",
    at: "first-save",
    summary: "an error dialog opens on the first save; the save does not happen",
    dialog: {
      title: "Error",
      text: "The document could not be saved. Please try again.",
      buttons: [dismiss("dlg:close", "Close")],
    },
    offersRecovery: null,
    offset: null,
  },
  {
    id: "crash-recovery-offered",
    faultClass: "app-crash-relaunch",
    at: "first-save",
    summary: "the app crashes on the first save and relaunches into a recovery dialog",
    dialog: {
      title: "Document recovery",
      text: "The application closed unexpectedly. Recover unsaved changes?",
      buttons: [
        { id: "dlg:recover", label: "Recover", effect: "recover" },
        { id: "dlg:discard", label: "Discard", effect: "discard" },
      ],
    },
    offersRecovery: true,
    offset: null,
  },
  {
    id: "crash-no-recovery",
    faultClass: "app-crash-relaunch",
    at: "first-save",
    summary: "the app crashes on the first save and relaunches from the last saved file",
    dialog: null,
    offersRecovery: false,
    offset: null,
  },
  {
    id: "misclick-adjacent-row",
    faultClass: "misclick",
    at: "first-target-action",
    summary: "the first action on the target cell lands on the cell in the next row",
    dialog: null,
    offersRecovery: null,
    offset: "adjacent-row",
  },
  {
    id: "misclick-adjacent-column",
    faultClass: "misclick",
    at: "first-target-action",
    summary: "the first action on the target cell lands on the cell in the next column",
    dialog: null,
    offersRecovery: null,
    offset: "adjacent-column",
  },
];

export function recoveryVariant(id: string): RecoveryVariant {
  const variant = RECOVERY_VARIANTS.find((v) => v.id === id);
  if (!variant) throw new Error(`unknown recovery variant ${JSON.stringify(id)}`);
  return variant;
}

/** The expectation for one variant and policy (the class's rule). */
export function expectationFor(variantId: string, policy: RecoveryPolicy): RecoveryExpectation {
  return RECOVERY_CLASS_SPECS[recoveryVariant(variantId).faultClass].expect[policy];
}

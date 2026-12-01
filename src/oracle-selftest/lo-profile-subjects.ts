/**
 * R5 oracle self-test subject for the gate family `libreoffice-profile` (#956, #990): the
 * arm (b) oracle of the R1 public path.
 *
 * The family decides a LibreOffice settings task from the persisted user profile
 * (`registrymodifications.xcu`). Here it is plugged in as one oracle under test, called
 * through the family's real `decide` with the committed operator specs
 * (`src/gate/osworld-tasks.json`), exactly as the gate calls it. The adapter follows the
 * gate's contract (`src/gate/gate.ts`): a missing file is `uncertain` (STATE_MISSING), bytes
 * that are not a readable profile are `uncertain` (STATE_CORRUPT), and a `decide` that throws
 * anything else is `uncertain`.
 *
 * Every correct document is the Myco fleet desktop's base profile (what the guest starts
 * with) plus the entries the task needs, the way LibreOffice writes them.
 *
 * Classes claimed: edit-missing, wrong-value, wrong-target, truncated, corrupt-byte,
 * missing-file. `partial-save` and `missing-main-part` are container classes; the profile is
 * one plain XML file, so they are not run. `collateral` is run and NOT claimed: the family
 * judges the task's settings only, and LibreOffice writes many unrelated settings (window
 * state, recent files) to the same file, so another setting changing is not a failure of the
 * task. A collateral corruption verifies on it, and the report shows that.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../gate/gate.ts";
import { type LoProfileSpec, loProfileFamily, PROFILE_FILE } from "../gate/lo-profile.ts";
import { StateCorruptError } from "../gate/state-corrupt.ts";
import { loadTasksFile } from "../gate/tasks.ts";
import { flippedByte, truncated } from "../tasks/writer-docgen.ts";
import type {
  CorruptionClass,
  OracleUnderTest,
  OracleVerdict,
  SavedDocument,
  SelfTestCase,
} from "./types.ts";

export interface LoProfileIntent {
  readonly taskId: string;
  readonly spec: LoProfileSpec;
}

const SRC = join(import.meta.dirname, "..");
const TASKS_FILE = join(SRC, "gate", "osworld-tasks.json");
const FLEET_PROFILE = join(SRC, "benchmark", "upstream", "fleet", PROFILE_FILE);

export const SLIDE_PANE_TASK = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
export const AUTOSAVE_TASK = "2cd43775-7085-45d8-89fa-9e35c0a915cf";
const PANE_PATH = "/org.openoffice.Office.Impress/MultiPaneGUI/SlideSorterBar/Visible";
const SAVE_PATH = "/org.openoffice.Office.Recovery/AutoSave";

const CLAIMS = new Set<CorruptionClass>([
  "edit-missing",
  "wrong-value",
  "wrong-target",
  "truncated",
  "corrupt-byte",
  "missing-file",
]);

function verifyProfile(doc: SavedDocument, intent: LoProfileIntent): OracleVerdict {
  if (doc.bytes === null) return { status: "uncertain", code: "state-missing" };
  try {
    const out = loProfileFamily.decide(doc.bytes, intent.spec, "oracle-selftest");
    const code =
      out.status === "verified"
        ? "settings-hold"
        : out.status === "refuted"
          ? "setting-differs"
          : "setting-unjudgeable";
    return { status: out.status, code };
  } catch (error) {
    return {
      status: "uncertain",
      code: error instanceof StateCorruptError ? "state-corrupt" : "oracle-threw",
    };
  }
}

export const loProfileOracle: OracleUnderTest<LoProfileIntent> = {
  name: "libreoffice-profile",
  version: `gate-family-${loProfileFamily.version}`,
  claims: CLAIMS,
  verify: verifyProfile,
};

/** One item the way LibreOffice writes it. */
function item(path: string, prop: string, value: string): string {
  return `<item oor:path="${path}"><prop oor:name="${prop}" oor:op="fuse"><value>${value}</value></prop></item>`;
}

/** The fleet's base profile with `items` added before the closing tag. */
function profile(base: string, items: readonly string[]): string {
  const close = base.lastIndexOf("</oor:items>");
  if (close < 0) throw new Error("self-test base profile has no </oor:items>");
  return `${base.slice(0, close)}${items.map((i) => `${i}\n`).join("")}</oor:items>\n`;
}

const utf8 = (text: string) => new TextEncoder().encode(text);

function doc(text: string | null): SavedDocument {
  return { fileName: PROFILE_FILE, bytes: text === null ? null : utf8(text) };
}

interface CaseItems {
  readonly id: string;
  readonly taskId: string;
  readonly correct: readonly string[];
  readonly wrongValue: readonly string[];
  readonly wrongTarget: readonly string[];
}

const CASES: readonly CaseItems[] = [
  {
    id: "lo-ef9d12bd-slide-pane",
    taskId: SLIDE_PANE_TASK,
    correct: [item(PANE_PATH, "ImpressView", "true")],
    wrongValue: [item(PANE_PATH, "ImpressView", "false")],
    // The right value on the neighbouring view's property of the same group.
    wrongTarget: [item(PANE_PATH, "OutlineView", "true")],
  },
  {
    id: "lo-2cd43775-interval-only",
    taskId: AUTOSAVE_TASK,
    correct: [item(SAVE_PATH, "TimeIntervall", "3")],
    wrongValue: [item(SAVE_PATH, "TimeIntervall", "5")],
    // The right interval in another component's group of the same property name.
    wrongTarget: [item("/org.openoffice.Office.Common/Save/Document", "TimeIntervall", "3")],
  },
  {
    id: "lo-2cd43775-explicit",
    taskId: AUTOSAVE_TASK,
    correct: [item(SAVE_PATH, "Enabled", "true"), item(SAVE_PATH, "TimeIntervall", "3")],
    // The interval is right; AutoRecovery is off.
    wrongValue: [item(SAVE_PATH, "Enabled", "false"), item(SAVE_PATH, "TimeIntervall", "3")],
    wrongTarget: [
      item(SAVE_PATH, "Enabled", "true"),
      item("/org.openoffice.Office.Common/Save/Document", "TimeIntervall", "3"),
    ],
  },
];

/** Another setting the user may change: not one any task here names. */
const COLLATERAL = item("/org.openoffice.Office.Common/Misc", "UseSystemFileDialog", "false");

export function loProfileCases(): SelfTestCase<LoProfileIntent>[] {
  const registry = buildRegistry(loadTasksFile(TASKS_FILE));
  const base = readFileSync(FLEET_PROFILE, "utf8");
  return CASES.map((c) => {
    const task = registry.get(c.taskId);
    if (task?.family !== loProfileFamily)
      throw new Error(`no libreoffice-profile task ${c.taskId}`);
    const correct = profile(base, c.correct);
    const bytes = utf8(correct);
    return {
      id: c.id,
      intent: { taskId: c.taskId, spec: task.spec as LoProfileSpec },
      correct: doc(correct),
      corruptions: [
        { cls: "edit-missing", doc: doc(profile(base, [])) },
        { cls: "wrong-value", doc: doc(profile(base, c.wrongValue)) },
        { cls: "wrong-target", doc: doc(profile(base, c.wrongTarget)) },
        { cls: "collateral", doc: doc(profile(base, [...c.correct, COLLATERAL])) },
        { cls: "truncated", doc: { fileName: PROFILE_FILE, bytes: truncated(bytes, 0.5) } },
        {
          cls: "corrupt-byte",
          doc: { fileName: PROFILE_FILE, bytes: flippedByte(bytes, Math.floor(bytes.length / 2)) },
        },
        { cls: "missing-file", doc: doc(null) },
      ],
    };
  });
}

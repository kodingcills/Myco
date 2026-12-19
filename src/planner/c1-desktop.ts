/**
 * The live C1 desktop for `myco plan run --live` (capability track V, #1224, slice 5b-1).
 *
 * A live step acts on the C1 Windows guest: the Cua channel the C1 baseline arm drives (one Calc
 * window, screenshots, pixel actions) and the myco-agent file reader. The connection comes
 * through the `PlanRunLive.guest` seam: from the shell, `scripts/myco-plan.ts` fills it with
 * the real guest connection (`c1ShellGuest`, slice 5b-2); tests fill it with fakes. Rulings
 * (#1224, outer loop 2026-12-11 04:20Z and 06:02Z; coordinator 2026-12-11):
 *
 * - **Calc only.** The guest runs the Calc done-checks (`C1_DONE_CHECK_KINDS`). `myco plan run`
 *   refuses a live plan with any other step before approval (exit 3); `c1WatchList` refuses one
 *   here too. There is no Windows-to-OSWorld mapping.
 * - **The fixed guest folder.** A step's working copy is its state file under
 *   `C:\myco\plan-runs\<runId>\`, `/` written as `\` (`c1GuestPath`). The run id and every path
 *   segment are safe ids, so a guest path never leaves that folder. The model never names a path.
 *   Every segment must also name exactly itself on Windows (round 2, B1): a trailing dot or
 *   space (Win32 strips them, so `fixture.csv.` is `fixture.csv`) or a device name (`NUL`,
 *   `COM1.csv`) is refused by `c1GuestPath` and, before approval, by `c1PlanRefusal`, which
 *   also refuses a step whose state file is another step's sealed fixture.
 * - **Policed.** Every `execute` goes through `policedPlanDesktop` (`src/policy/actuators.ts`,
 *   actuator `plan-desktop.execute`), with one policy guard per step from `startPolicy`, bound to
 *   `{ runId, taskId: stepId }`. The unpoliced desktop below is private to this module: the only
 *   desktop it hands out is the policed one. A refusal throws, the guest never sees the action,
 *   and the step ends `AGENT_FAILED`.
 * - **The policy scope (ruling 2).** `documentDir` is the guest run folder, judged through its
 *   host side: the run directory `<evidenceRoot>/<runId>/`, where every captured file lands at the
 *   same relative path. `originalDocument` is the step's sealed fixture there; with none, it is
 *   `C1_NO_ORIGINAL`, an empty file in the run directory whose name is not a safe id, so no state
 *   file, no landed write and no Save can name it. A Save writes the working copy (allowed by a
 *   `write-scope` rule); a Save whose working copy is the sealed fixture is refused by
 *   `no-overwrite-original`.
 * - **The watch list** is the APPROVED step's state file (`c1WatchList`, from the registry the
 *   operator approved), never anything a model reply says. After each forwarded action that does
 *   not end the trial, the desktop reads exactly those files back from the guest, each capped at
 *   `C1_READ_MAX_BYTES`. A read that fails or answers anything but bytes is a harness fault
 *   (`guest-readback`, below); a read over the cap is the agent's (its own actions made the file
 *   that large), so the step ends `AGENT_FAILED`. Either way nothing of that action lands. The
 *   bytes are reported as the action's writes, and the adapter lands them through `landWrites`
 *   under the approved registry's write guard (`real-agent.ts`). The desktop never writes the
 *   evidence, never seals and never decides; the gate decides.
 * - **Harness faults are never agent outcomes** (CLAUDE.md section 6; #1224, run
 *   `c1-live-001-r2`). The rule: a failure of the machinery under the agent (setting up the
 *   step's desktop, opening the guest, observing it, delivering an action, including a valid
 *   action the delivery layer refused to route, reading a watched file back) throws a
 *   `PlanHarnessFault` with a closed code (`C1_HARNESS_FAULT_CODES`), and the run halts
 *   `HARNESS_HALT` (exit 11, no outcome). What the agent decided stays the agent's: a model
 *   reply with no decision, the turn budget, a policy refusal of the model's action, a
 *   read-back over the cap, and a write the landing guard refuses end the step `AGENT_FAILED`. The guest connection is opened when the step's desktop is made
 *   and awaited by its first screenshot, so a set-up fault surfaces there with the stage it
 *   failed at (`guest-setup-<stage>`, `C1_GUEST_SETUP_STAGES`), before any model call. No error
 *   text, path or token is kept: the code is all the trace records.
 *
 * - **The Windows key (#1339; #1224 runs c1-live-001-r3, r5, r6).** The policy (`chord.ts`)
 *   reads a Meta, Cmd or Super modifier as the command key: Meta+S is a Save, Meta+C a copy,
 *   exactly as Ctrl+S and Ctrl+C. The guest is Windows, where that modifier is the Windows key,
 *   so Meta+S sent as written would be a Windows-key chord, not Calc's Save (what Cua's Windows
 *   driver does with a `cmd`/`meta`/`super` name is not in this repo), while the policy has
 *   charged a Save. So a chord the policy ALLOWED is sent to the guest with its Meta modifier
 *   written as Ctrl (`c1GuestKey`), and the guest does what the policy judged and counted. Ctrl
 *   and Meta together is never allowed (`chordEffect`), so the rewrite cannot turn a refused
 *   chord into an allowed one. Every other action is sent unchanged.
 * - **The guest log (#1339, codes only).** Per forwarded action, `guestRecords()` keeps its
 *   `actionSeq`, whether its Meta was sent as Ctrl, the delivery outcome, mode and escalation,
 *   whether the working copy read back after it is still the staged seed, and Calc's UNO
 *   modified flag after it. The action's class is NOT repeated here: it is the policy log's
 *   `effect` (#1334) at the same `actionSeq`. No text, no key, no coordinate and no path. A
 *   read of the flag that fails is `null`, never a fault: it is an observation for the trace
 *   only, and nothing decides on it.
 *
 *   How it reads. Calc sets its modified flag only when a cell edit is COMMITTED (Enter, Tab,
 *   or a Save that reaches Calc commits first); typed text still in the cell editor leaves it
 *   false. So `documentModified: false` after a `type_text` is what a healthy run reads too,
 *   and proves nothing. The decisive readings are:
 *   - `documentModified: true` on any action: the edit reached the document.
 *   - after a `save` action (policy `effect`), `documentModified` false before it and `true`
 *     after it with `copy: seed`: the Save reached Calc (only a Save could have committed the
 *     pending edit) and nothing was written, for example a dialog.
 *   - `copy: changed`: a write landed.
 *   The log CANNOT separate "the typing was lost and the Save rewrote the unedited document"
 *   from "the edit was pending and the Save chord never reached Calc": both read
 *   `documentModified: false` and `copy: seed` on every action, whenever Calc's rewrite of the
 *   unedited copy leaves its bytes equal. Telling a write of equal bytes from no write needs
 *   the file's mtime, which no guest-agent op returns (`read_file` gives the bytes, so their
 *   size adds nothing to the byte comparison). On LibreOffice 24.2 (Linux) the rewrite does NOT
 *   leave them equal (Calc quotes the text cells), so there the first case reads `changed`;
 *   the guest's own build is unconfirmed. r7 needs the coordinator's manual no-reset guest read
 *   of the working copy's mtime for that pair.
 *
 * - **The save check (#1344; #1224 run c1-live-001-r7).** In r7 a foreground Ctrl+S was reported
 *   delivered on a document Calc had flagged modified, with no dialog on screen, and Calc never
 *   saved. The host sends the chord whole (the escalation repeats the background attempt's key,
 *   pid and window with only the mode added); what Cua's Windows driver then does with it is not
 *   in this repo. So a Save chord on a flagged document must change the copy or clear the flag
 *   within the settle reads, or the run halts `guest-save-not-taken` (a delivery fault, never the
 *   agent's), unless another Calc window, a dialog, was listed before it. A Save on an unflagged
 *   document with a typed edit still in the cell editor is judged the same way, except that only
 *   a changed copy, or the flag going true and then clearing, counts. The log also keeps each
 *   Cua attempt's answer class and the window list around each key, closed codes only, for r8.
 * - **The foreground escalation (#1350; run c1-live-001-r8).** In r8 the foreground Ctrl+S went
 *   to myco-agent's console window, which held the foreground over Calc. The guest connection
 *   now raises Calc's window by its handle and verifies the foreground before a foreground key
 *   (the C1 channel's foreground probe, `src/baseline/c1.ts`); one it cannot verify is not
 *   sent and halts `guest-foreground-unverified`. The log keeps each escalation's foreground
 *   as closed codes.
 * - **The key trace (#1359; run c1-live-001-r10).** In r10 a foreground Ctrl+S went to Calc's
 *   verified frame and still did not save. Around each foreground key, myco-agent traces the
 *   key events the guest's input system processes and reads the active cell over UNO (the
 *   channel's `keyTrace`). The log keeps them as closed codes and counts (`keyTrace`), with a
 *   verdict on the chord's modifiers (`chordModifier`). A key that arrived with a modifier the
 *   chord names missing, or with another held, and did not save, halts
 *   `guest-chord-modifiers-wrong`. A key that names a modifier whose trace cannot confirm it,
 *   and that was not a Save that took, halts `guest-chord-unverified` (#1361), unless #1348's
 *   halt already fired, or (#1410) the hook recorded no event at all (blind) and the trace
 *   shows the chord's own effect, one the key with a modifier dropped cannot have, with the
 *   modifiers held read and only its own (#1436; `chordProof`, `chordEffectSeen`; logged as
 *   `effectSeen`).
 * - **Keys as Cua takes them (#1344, key probe 3, 2026-12-17).** Cua's `press_key` takes one key
 *   name in `key` and the modifiers apart in `modifiers`; the harness sent `key: "ctrl+s"`, and
 *   Cua's foreground delivery typed a plain `s` into the cell, so no Save ever saved. The channel
 *   (`src/baseline/c1.ts`, `cuaPressKeyArgs`) now sends `{ key: "s", modifiers: ["ctrl"] }` on both
 *   attempts, and a command chord (Ctrl, Alt or Win) without the model's `x`/`y` (Cua clicks
 *   there first, which put the cell into edit mode). A key Cua cannot express halts
 *   `guest-key-unmapped`, unsent. The probe also found the key hook blind to keys that landed:
 *   its empty trace is `hook-saw-none`, never "nothing arrived", and the log adds `arrival`,
 *   read from Calc's flag, the active cell, the focused element and the caret around the key.
 * - **Cua's unlisted codes (#1406).** An attempt whose Cua code is off the closed list keeps it
 *   as `unlistedCode` (`[a-z0-9_]`, capped) beside `code: "other"`, and an error answer keeps
 *   Cua's message as `note` (printable ASCII, capped): the guest log's one free-text field, for
 *   the operator only. The desktop's answer to the agent stays the closed outcome alone.
 * - **The screenshot after a Save (#1430; #1224 runs r15, r16).** The agent saved the right edit
 *   and never claimed done. The screenshot the agent is shown at the turn after each Save chord
 *   is kept on the host next to the trace, capped (`keepAfterSaveShot`), and `afterSaveShots()`
 *   points to it. What the agent is shown is unchanged; keeping it never faults.
 *
 * Known limits: nothing on the guest reads the control under a point or with focus, so every
 * click is `uncertain` (an `irreversible-action` rule holds it) and every typed text may be a
 * credential (a `no-credential-input` rule holds it). So a live Calc config cannot declare
 * either rule, and menu clicks (File, Save As) go unjudged; the watch list and the landing
 * guard still protect the host evidence. `no-credential-input` covers `type_text` only: the
 * same characters entered one `press_key` at a time are not held (as `keyFacts` on main). The
 * agent protocol has no ranged read, so the cap is checked on the bytes the reader returns,
 * after the transfer.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type C1CellSnapshot,
  type C1ForegroundRecord,
  type C1ForegroundSnapshot,
  type C1KeyEvent,
  type C1KeyTrace,
  type C1TraceMod,
  type C1WindowSnapshot,
  type C1WindowsRefused,
  CUA_NOTE_MAX,
  CUA_UNLISTED_CODE_MAX,
  type CuaAttemptClass,
  CuaKeyUnmapped,
  type CuaOutcome,
  cuaKey,
  type DeliveryMode,
  focusCode,
  type Screenshot,
  traceEvents,
} from "../baseline/c1.ts";
import { outcomeEndsTrial } from "../baseline/hcu-shell/loop-policy.ts";
import type { Action } from "../baseline/index.ts";
import { isSafeId } from "../gate/api.ts";
import { FAMILIES } from "../gate/families.ts";
import type { GateTask, TaskRegistry } from "../gate/gate.ts";
import { NO_APPROVALS, policedPlanDesktop } from "../policy/actuators.ts";
import { chordEffect, type GuestChord, parseGuestChord } from "../policy/chord.ts";
import type { TrialScope } from "../policy/engine.ts";
import { type PolicyEffectRecord, type PolicyGuard, startPolicy } from "../policy/guard.ts";
import { win32PathKey, win32SegmentProblem } from "../policy/win32-name.ts";
import { isSafeRelative } from "./agents.ts";
import { type DesktopEffect, type PlanDesktop, RealAgentRefused } from "./real-agent.ts";
import { type AgentStep, PlanHarnessFault } from "./run.ts";

/** The done-check kinds a live step on the C1 guest may have: the Calc checks. */
export const C1_DONE_CHECK_KINDS = ["calc-record-edit", "calc-multi-step"] as const;

export function isC1DoneCheckKind(family: string): boolean {
  return (C1_DONE_CHECK_KINDS as readonly string[]).includes(family);
}

/** The guest folder every plan run's working copies live under (coordinator ruling 1). */
export const C1_GUEST_RUN_ROOT = "C:\\myco\\plan-runs\\";

/** The most bytes one watched file read back from the guest may hold. */
export const C1_READ_MAX_BYTES = 8 * 1024 * 1024;

/** The stand-in for the original document when a step has no sealed fixture. Not a safe id. */
export const C1_NO_ORIGINAL = ".myco-plan-no-original";

/**
 * Whether `rel` names exactly itself in the guest folder: a safe relative path whose every
 * segment is a plain Windows file name (`win32SegmentProblem`: no trailing dot or space, no
 * device name). Win32 would open `fixture.csv.` as `fixture.csv` and `NUL` as a device.
 */
export function isC1GuestRelative(rel: unknown): rel is string {
  return (
    isSafeRelative(rel) && rel.split("/").every((seg) => win32SegmentProblem(seg) === undefined)
  );
}

/** `C:\myco\plan-runs\<runId>\`. */
export function c1GuestRunDir(runId: string): string {
  if (!isSafeId(runId) || win32SegmentProblem(runId) !== undefined)
    throw new RealAgentRefused("the run id is not a safe id the guest keeps as written");
  return `${C1_GUEST_RUN_ROOT}${runId}\\`;
}

/**
 * The guest path of `rel` (a safe relative path under the run), `/` written as `\`. A segment
 * Win32 would rewrite or read as a device is refused (`isC1GuestRelative`), so the path the
 * guest opens is the path the host judged.
 */
export function c1GuestPath(runId: string, rel: string): string {
  if (!isC1GuestRelative(rel))
    throw new RealAgentRefused(
      "a guest path must be a safe relative path the guest keeps as written",
    );
  return `${c1GuestRunDir(runId)}${rel.split("/").join("\\")}`;
}

/** The plan fields `c1PlanRefusal` reads: each step's id and done-check. */
export interface C1PlanStep {
  readonly id: string;
  readonly doneCheck: {
    readonly family: string;
    readonly stateFile: string;
    readonly spec: unknown;
  };
}

/**
 * Why a live plan's file names cannot run on the C1 guest, or undefined. `myco plan run` checks
 * it before approval (exit 3), so no key is read and the guest never opens:
 *
 * - the run id, every step's state file and every step's sealed fixture must each name exactly
 *   itself on the guest (`isC1GuestRelative`): no trailing dot or space, no device name;
 * - no step's state file may be another step's sealed fixture, compared as the guest names
 *   files (`win32PathKey`: letter case and trailing dots and spaces fold). Otherwise that
 *   step's Save would overwrite the other step's fixture on the guest before the landing guard
 *   refused the read-back. A step whose state file is its OWN fixture is left to the policy
 *   (`no-overwrite-original`) and the landing guard, which hold it.
 *
 * The message names a step id and never a path.
 */
export function c1PlanRefusal(runId: string, steps: readonly C1PlanStep[]): string | undefined {
  if (!isSafeId(runId) || win32SegmentProblem(runId) !== undefined)
    return "the run id is not a name the Windows guest keeps as written";
  const fixtures = new Map<string, string>();
  for (const step of steps) {
    const { family, stateFile, spec } = step.doneCheck;
    if (!isC1GuestRelative(stateFile))
      return `step "${step.id}": its state file is not a name the Windows guest keeps as written (a trailing dot or space, or a device name)`;
    const fixture = FAMILIES.get(family)?.sealedFixture?.(spec)?.file;
    if (fixture === undefined) continue;
    if (!isC1GuestRelative(fixture))
      return `step "${step.id}": its sealed fixture is not a name the Windows guest keeps as written (a trailing dot or space, or a device name)`;
    fixtures.set(win32PathKey(fixture), step.id);
  }
  for (const step of steps) {
    const owner = fixtures.get(win32PathKey(step.doneCheck.stateFile));
    if (owner !== undefined && owner !== step.id)
      return `step "${step.id}": its state file is the sealed fixture of step "${owner}" on the Windows guest`;
  }
  return undefined;
}

/** The files a step's desktop reads back after each action: the approved state file. */
export function c1WatchList(task: GateTask): readonly string[] {
  if (!isC1DoneCheckKind(task.family.id))
    throw new RealAgentRefused("the C1 guest runs Calc done-checks only");
  return Object.freeze([task.stateFile]);
}

/** The Cua channel to the guest's Calc window, as the C1 baseline arm's channel has it. */
export interface C1Channel {
  screenshot(): Promise<Screenshot>;
  execute(action: Action): Promise<{
    readonly outcome: CuaOutcome;
    readonly deliveryMode?: DeliveryMode;
    readonly escalated?: boolean;
    readonly verified?: boolean;
    /**
     * Each attempt's Cua answer as closed codes (`cuaAttemptClass`); for the guest log only. Raw:
     * the desktop checks it against the closed lists and logs null for anything else.
     */
    readonly attempts?: unknown;
    /**
     * A foreground escalation's foreground (`C1ForegroundRecord`, #1350). Raw: the desktop
     * checks it against the closed lists. Present and not verified (or off the lists): the key
     * was not sent, and the run halts `guest-foreground-unverified`.
     */
    readonly foreground?: unknown;
    /**
     * A foreground key's key trace (`C1KeyTrace`, #1359). Raw: the desktop checks it against
     * the closed lists and logs null for anything else.
     */
    readonly keyTrace?: unknown;
  }>;
  /**
   * Cua's window list as closed codes (`C1WindowSnapshot`), a list Cua refused as `{ refused }`
   * (`C1WindowsRefused`, #1406), or null; for the guest log only. Raw: the desktop checks it.
   */
  windows?(): Promise<unknown>;
}

/** The guest file reader (myco-agent `read_file`, as `AgentClient.readFile`). */
export interface C1GuestFiles {
  readFile(path: string): Promise<Uint8Array>;
}

/** One step's connection to the guest. */
export interface C1GuestConnection {
  readonly channel: C1Channel;
  readonly files: C1GuestFiles;
  /**
   * Calc's modified flag for the open document (UNO `isModified`), for the guest log only.
   * Optional: a connection without it logs `null`.
   */
  readonly documentModified?: () => Promise<unknown>;
  /**
   * Waits `ms` between the save check's reads (#1344). Optional: without it the desktop waits on
   * a timer. `c1ShellGuest` passes the shell's own sleep.
   */
  readonly settle?: (ms: number) => Promise<void>;
}

/**
 * The save check's reads (#1344): after a Save chord, the copy and Calc's flag are read up to
 * this many more times, `C1_SAVE_SETTLE_MS` apart, before the Save is judged not taken. Calc
 * acts on a key after Cua has answered, so the first read can come before the write.
 */
export const C1_SAVE_SETTLE_POLLS = 10;
export const C1_SAVE_SETTLE_MS = 500;

/** A chord's key as the guest's Cua `press_key` names it: `s`, `enter`, `f2`. */
function chordKeyName(chord: GuestChord): string {
  return chord.key.startsWith("char:") ? chord.key.slice("char:".length) : chord.key;
}

/**
 * The key a policy-allowed `press_key` is sent to the Windows guest as (#1339). The policy reads
 * Meta (Cmd, Super) as the command key; on Windows that modifier is the Windows key, so a chord
 * with Meta and without Ctrl is sent as the same chord with Ctrl in Meta's place, written
 * `ctrl[+shift]+<key>` (the spelling the C1 prompt's example uses). Every other key, and anything
 * the guest's chord parse refuses, is returned exactly as given.
 */
export function c1GuestKey(key: string): { readonly key: string; readonly metaAsCtrl: boolean } {
  const chord = parseGuestChord(key);
  if (chord === null || !chord.mods.has("meta") || chord.mods.has("ctrl"))
    return { key, metaAsCtrl: false };
  const mods = ["ctrl", ...(["shift", "alt"] as const).filter((m) => chord.mods.has(m))];
  return { key: [...mods, chordKeyName(chord)].join("+"), metaAsCtrl: true };
}

/**
 * Whether a key commits or cancels the cell editor's edit in Calc: Enter, Tab or Escape, with
 * Shift at most. Ctrl+Enter breaks the line inside the cell, so it does not.
 */
export function commitsEdit(key: string): boolean {
  const chord = parseGuestChord(key);
  return (
    chord !== null &&
    (chord.key === "enter" || chord.key === "tab" || chord.key === "escape") &&
    [...chord.mods].every((m) => m === "shift")
  );
}

/**
 * Whether a key types into the cell editor in Calc, as `type_text` does: one printable character
 * or Space, with Shift at most (#1345 round 3, D1). A chord with Ctrl, Meta or Alt is a command,
 * and any other key without them (an arrow, F2, Backspace) is not typing: it starts no edit the
 * save check would wait for, so an unedited Save after it stays unjudged. Backspace and Delete
 * are the exception the save check adds on its own (`erasesInCell`, #1440 round 2).
 */
export function typesIntoCell(key: string): boolean {
  const chord = parseGuestChord(key);
  return (
    chord !== null &&
    (chord.key.startsWith("char:") || chord.key === "space") &&
    [...chord.mods].every((m) => m === "shift")
  );
}

/**
 * Whether a key is Backspace or Delete, with any modifiers (#1440 round 2, the coordinator's
 * fail-closed rule). In Calc's cell editor (after F2, typing or a double click) either key edits
 * the text with the flag still false; on a selected cell, Backspace opens the Delete Contents
 * dialog and Delete clears the cell. The host cannot tell which, so a Save after either is
 * judged: a lost one halts (a false halt at worst, never a wrong outcome).
 */
export function erasesInCell(key: string): boolean {
  const chord = parseGuestChord(key);
  return chord !== null && (chord.key === "backspace" || chord.key === "delete");
}

/** The guest log's schema (`guestRecords()`). */
export const C1_GUEST_LOG_SCHEMA = "myco.planner.c1-guest-log/1";

/** One forwarded action, as the guest log keeps it: closed codes only. */
export interface C1GuestActionRecord {
  /**
   * The action's place in the step, as the policy log numbers it: the reader joins it with the
   * policy log's entry at the same `actionSeq` for the action's class (`effect`, #1334). It is
   * counted here (forwarded actions, from 1), and it matches the policy's count only because
   * every refusal ends the step and every fault halts the run, so no unforwarded decision is
   * ever followed by a forwarded one.
   */
  readonly actionSeq: number;
  /** `press_key` only: whether its Meta modifier was sent to Windows as Ctrl; else null. */
  readonly metaSentAsCtrl: boolean | null;
  readonly outcome: CuaOutcome;
  readonly deliveryMode: DeliveryMode | null;
  readonly escalated: boolean | null;
  /**
   * The working copy read back after the action, against the copy as staged (never against an
   * earlier read-back): still byte-identical to it (`seed`), not (`changed`), or not compared
   * (`unknown`: no seed was read at set-up, or the read-back failed). A Save that rewrites the
   * same bytes reads `seed`: the log has no write time.
   */
  readonly copy: "seed" | "changed" | "unknown";
  /** Calc's UNO modified flag after the action; null when the read failed or is unavailable. */
  readonly documentModified: boolean | null;
  /**
   * Each Cua attempt's answer as closed codes (#1344): the background attempt, then the
   * foreground escalation if there was one. Null when the channel gave none it could check.
   */
  readonly cua: readonly CuaAttemptClass[] | null;
  /**
   * `press_key` only: Cua's window list just before the key was sent, as closed codes. A list
   * Cua refused is `{ refused }`, the refusal's attempt class (#1406), for the operator only.
   */
  readonly windowsBefore: C1WindowsRecord;
  /** `press_key` only: the same, right after Cua answered (before any save-check wait). */
  readonly windowsAfter: C1WindowsRecord;
  /**
   * A Save chord only (#1344): whether it took. Judged when Calc's flag read true before it
   * (taken: the copy changed or the flag cleared within the settle reads), or read false with
   * an edit pending in the cell editor (taken: the copy changed, or the flag read true and then
   * cleared). Null for every other action, and for a Save with no flag reading, or with the flag
   * false and no edit pending, where Calc rewrites the same bytes and the log cannot tell.
   */
  readonly saveTaken: boolean | null;
  /**
   * A foreground escalation only (#1350): whether Calc's window was verified to hold the
   * foreground before the key, and the foreground window at the key and right after Cua
   * answered, as closed codes. Null for an action delivered in the background, or over a
   * channel that does not read the foreground.
   */
  readonly foreground: C1ForegroundRecord | null;
  /**
   * A foreground `press_key` only (#1359, for run c1-live-001-r11): what the guest's own probes
   * saw around the key, as closed codes and counts (`C1KeyTraceRecord`). Null for any other
   * action, over a channel without the probes, and for a record off the closed lists.
   */
  readonly keyTrace: C1KeyTraceRecord | null;
}

/**
 * Whether the key the guest saw arrive had the chord's modifiers held (#1359), judged at the
 * first key-down of the chord's own key in the trace, from the modifiers the guest reported held
 * before the key and the modifier events seen since:
 * - `held`: exactly the chord's modifiers; `dropped`: one of them was not held (r7's
 *   `drop-mods` shape: Ctrl+S arrives as `s`); `extra`: all of them and another one as well,
 *   including a key that needs none arriving with one held (`s` with a stuck Ctrl, #1361 r1);
 * - `none-needed`: the key needs no modifier and arrived with none held, or was not seen;
 * - `hook-saw-none` (#1344; was `no-key-events`): the trace saw no key-down of the key. This is
 *   NOT "nothing arrived": key probe 3 (2026-12-17) saw the hook record no event for three keys
 *   that all visibly landed in Calc. The hook does not see input posted to a window, and may not
 *   see Cua's. Whether anything arrived is `C1KeyTraceRecord.arrival`;
 * - `unreadable`: no trace (the probe failed, or answered off the closed lists), or no reading
 *   of the modifiers held before the key (#1361 r1: a verdict would be a guess), for a key that
 *   needs a modifier.
 */
export type C1ChordModifier =
  | "held"
  | "dropped"
  | "extra"
  | "none-needed"
  | "hook-saw-none"
  | "unreadable";

/**
 * Whether the key is known to have reached Calc (#1344 rule 3), from every reading of the trace,
 * not the hook alone:
 * - `hook-saw-key`: the hook saw a key-down of the key's own key;
 * - `effect-seen`: the hook saw none, but Calc changed around the key: its modified flag, the
 *   active cell's content or address, the focused element's control type, or the caret. Some key
 *   arrived (key probe 3's `x` and `enter` would read this);
 * - `no-effect-seen`: the hook saw none and every reading was taken and none changed. Still NOT
 *   proof that nothing arrived (a key can have no visible effect), only that nothing was seen;
 * - `unreadable`: the hook saw none and a reading is missing.
 * An observation for the guest log only: no halt decides on it, and it never lifts one.
 */
export type C1KeyArrival = "hook-saw-key" | "effect-seen" | "no-effect-seen" | "unreadable";

/** The key's arrival as `C1KeyArrival` names it, from a checked trace. */
export function keyArrival(trace: C1KeyTrace): C1KeyArrival {
  if (trace.events?.some((e) => e.key === "key" && e.down) === true) return "hook-saw-key";
  const changed = <T>(a: T | null | undefined, b: T | null | undefined): boolean | null =>
    a === null || a === undefined || b === null || b === undefined ? null : a !== b;
  const readings = [
    changed(trace.modifiedBefore, trace.modifiedAfter),
    trace.cellSame === null ? null : !trace.cellSame,
    trace.cellMoved ?? null,
    changed(trace.focusBefore, trace.focusAfter),
    changed(trace.caretBefore, trace.caretAfter),
  ];
  if (readings.includes(true)) return "effect-seen";
  return readings.every((r) => r === false) ? "no-effect-seen" : "unreadable";
}

/** The key trace as the guest log keeps it: the channel's trace, the verdicts, and the edit. */
export interface C1KeyTraceRecord extends C1KeyTrace {
  readonly modifier: C1ChordModifier;
  /** Whether the key is known to have reached Calc, from every reading (#1344 rule 3). */
  readonly arrival: C1KeyArrival;
  /**
   * #1410: whether the trace shows the chord's own effect (`chordEffectSeen`): true seen, false
   * not seen, null when the chord has no effect rule. Only true lifts `guest-chord-unverified`.
   * #1436: false whenever the hook recorded any event (it was not blind), or a modifier beyond
   * the chord's own was read held, or the modifiers held were not read, whatever Calc showed.
   */
  readonly effectSeen: boolean | null;
  /**
   * Whether the host had a typed edit pending in the cell editor at the key (a `type_text` or
   * printable key with no committing key since: the save check's own reading).
   */
  readonly editPending: boolean;
}

/** One step's guest log. */
export interface C1GuestLog {
  readonly schema: typeof C1_GUEST_LOG_SCHEMA;
  readonly runId: string;
  readonly stepId: string;
  readonly actions: readonly C1GuestActionRecord[];
}

const DELIVERY_MODES: readonly unknown[] = ["background", "foreground"];

/** What the connector is opened on: the step and its working copy in the fixed guest folder. */
export interface C1StepTarget {
  readonly runId: string;
  readonly stepId: string;
  /** `C:\myco\plan-runs\<runId>\`. */
  readonly guestDir: string;
  /** The step's working copy: its state file under `guestDir`. */
  readonly guestStateFile: string;
  /** The approved step's state file, relative to the run (slice 5b-2). */
  readonly stateFile: string;
  /**
   * The same file on the host: `<evidenceRoot>/<runId>/<stateFile>` at the run directory's
   * real path. The real connector stages these bytes to `guestStateFile` (slice 5b-2).
   */
  readonly hostStateFile: string;
  /** `--guest-vm`, absolute and checked: the operator's VM folder (slice 5b-2). */
  readonly guestVm: string;
}

/**
 * Opens a step's guest connection. From the shell, `scripts/myco-plan.ts` passes the real one
 * (`c1ShellGuest`, `src/planner/c1-guest.ts`, slice 5b-2); tests pass fakes.
 */
export type C1GuestConnector = (
  target: C1StepTarget,
) => C1GuestConnection | Promise<C1GuestConnection>;

const CUA_OUTCOMES: readonly string[] = [
  "routing-refused",
  "delivered",
  "delivered-stalled",
  "save-failed",
];

/**
 * The stages of opening a step's guest connection, in order (`c1ShellGuest`'s `connect`): the
 * one VM folder of the run; the once-per-run set-up (`C1_PREFLIGHT_STAGES`: the Cua driver,
 * the agent in the run's checkout deployed (`agent-deploy`, #1354), no agent left after its stop
 * (`agent-stopped`, #1365), myco-agent started with no window, the token read, the tunnel, the
 * ping, exactly one agent on the port (`agent-unique`, #1365), and the agent checked to be the one in the run's checkout
 * (`agent-identity`, #1354: a stale agent, as C1 r9 ran, halts here)); then per step the host working
 * copy, the previous Calc ended, the working copy and the plan run's Calc profile staged and
 * read back (`stage`), Calc launched, its
 * window found, UNO readiness, the Cua MCP channel, and the C1 channel opened over it
 * (`channel`, in `c1-guest.ts`).
 * `unclassified` is a connector that failed without naming a stage (any connector but
 * `c1ShellGuest`).
 */
export const C1_GUEST_SETUP_STAGES = [
  "vm",
  "driver",
  "agent-deploy",
  "agent-stopped",
  "agent-start",
  "token",
  "tunnel",
  "ping",
  "agent-unique",
  "agent-identity",
  "working-copy",
  "cleanup",
  "stage",
  "launch",
  "window",
  "uno",
  "mcp",
  "channel",
  "unclassified",
] as const;
export type C1GuestSetupStage = (typeof C1_GUEST_SETUP_STAGES)[number];

/**
 * Every harness fault the C1 desktop and guest connection halt a run with (closed):
 *  - `desktop-setup-*`: making the step's desktop, before the guest is opened: the step's
 *    done-check in the approved registry (`task`), the run directory (`run-dir`), the policy
 *    scope's stand-in (`scope`), the step's policy guard or a config changed after it was
 *    checked (`policy`), the guest paths (`target`);
 *  - `guest-setup-<stage>`: opening the guest connection (`C1_GUEST_SETUP_STAGES`), and its
 *    first screenshot (`guest-setup-screenshot`);
 *  - `guest-screenshot`, `guest-execute`, `guest-routing-refused`, `guest-readback`: a later
 *    screenshot, a forwarded action the channel failed to deliver or answered with no known
 *    outcome (it may still have reached the guest), a valid action the delivery layer refused
 *    to route (`routing-refused`, a harness cause in both baseline arms: `loopEndCause`), and
 *    a watched file the guest failed to read back or answered with no bytes;
 *  - `guest-save-not-taken` (#1344, run c1-live-001-r7): a Save chord the channel delivered, on
 *    a document Calc flagged modified (or with a typed edit still in the cell editor), with no
 *    other Calc window (a dialog) listed before it, that did not save within the settle reads. The
 *    key was reported delivered and the Save did not happen: a delivery fault, not the agent's.
 *  - `guest-foreground-unverified` (#1350, run c1-live-001-r8): an action the delivery layer
 *    would only take in the foreground, where Calc's window could not be raised and verified
 *    to hold the foreground (another window held it, or the foreground could not be read). The
 *    key was not sent: the harness could not aim it, so it is never the agent's.
 *  - `guest-chord-modifiers-wrong` (#1359, run c1-live-001-r10): a foreground chord whose key
 *    the guest's key trace saw arrive without every modifier the chord names held (`dropped`:
 *    Ctrl+S arrived as `s`), or with another modifier held as well (`extra`), and that did not
 *    save. The harness delivered a different key from the one the policy judged: never the
 *    agent's. It is checked before `guest-save-not-taken`, which it makes specific.
 *  - `guest-chord-unverified` (#1361 round 1): a foreground chord that names a modifier whose
 *    modifiers the guest's key trace could not confirm (`hook-saw-none` or `unreadable`, or a
 *    trace record off the closed lists), and whose effect was not verified (a Save that took,
 *    or, #1410, for `hook-saw-none` only and only when the hook recorded no event at all, the
 *    chord's own effect read in its trace with the modifiers held read and only its own:
 *    `chordEffectSeen`).
 *    The harness cannot say Calc got the key the policy judged: never the agent's. It is checked
 *    after `guest-save-not-taken`, which names an observed fault and so stays the code for a
 *    Save seen not to take with no dialog listed.
 *  - `guest-key-unmapped` (#1344, key probe 3): a policy-allowed `press_key` whose key Cua's
 *    `press_key` schema cannot express (`cuaKey` in `src/baseline/c1.ts`: Insert, F13 and up,
 *    punctuation other than `-`, and Backspace or `-` with a modifier; #1418 maps Backspace and
 *    `-` bare, proven live). Never sent, and never sent as written: the harness cannot deliver
 *    the key the policy judged, so it is never the agent's.
 */
export const C1_HARNESS_FAULT_CODES = [
  "desktop-setup-task",
  "desktop-setup-run-dir",
  "desktop-setup-scope",
  "desktop-setup-policy",
  "desktop-setup-target",
  ...C1_GUEST_SETUP_STAGES.map((stage) => `guest-setup-${stage}` as const),
  "guest-setup-screenshot",
  "guest-screenshot",
  "guest-execute",
  "guest-routing-refused",
  "guest-readback",
  "guest-save-not-taken",
  "guest-foreground-unverified",
  "guest-chord-modifiers-wrong",
  "guest-chord-unverified",
  "guest-key-unmapped",
] as const;
export type C1HarnessFaultCode = (typeof C1_HARNESS_FAULT_CODES)[number];

/** A C1 harness fault with one of the closed codes. */
export function c1HarnessFault(code: C1HarnessFaultCode): PlanHarnessFault {
  return new PlanHarnessFault(code);
}

/** The fault for a guest connection that failed at `stage`. */
export function c1GuestSetupFault(stage: C1GuestSetupStage): PlanHarnessFault {
  return c1HarnessFault(`guest-setup-${stage}`);
}

/** `error` if it is a C1 harness fault with a closed code, else the fault for `fallback`. */
function asC1HarnessFault(error: unknown, fallback: C1HarnessFaultCode): PlanHarnessFault {
  if (
    error instanceof PlanHarnessFault &&
    (C1_HARNESS_FAULT_CODES as readonly string[]).includes(error.code)
  )
    return error;
  return c1HarnessFault(fallback);
}

/** `run()`, with any throw turned into the harness fault `code` (its error text dropped). */
function atStage<T>(code: C1HarnessFaultCode, run: () => T): T {
  try {
    return run();
  } catch {
    throw c1HarnessFault(code);
  }
}

async function readCapped(
  files: C1GuestFiles,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  let bytes: unknown;
  try {
    bytes = await files.readFile(path);
  } catch {
    // The guest's read failed: the harness's observation, not the agent's doing.
    throw c1HarnessFault("guest-readback");
  }
  if (!(bytes instanceof Uint8Array)) throw c1HarnessFault("guest-readback");
  // The agent's own actions made the file this large: the agent's outcome.
  if (bytes.byteLength > maxBytes)
    throw new RealAgentRefused(
      "a watched file read back from the guest is over the size cap; the step ended",
    );
  return new Uint8Array(bytes);
}

const ATTEMPT_CODES: readonly unknown[] = [
  "background_unavailable",
  "background_occluded",
  "background_uipi_blocked",
  "tool_invocation_failed",
  "other",
  null,
];
const ATTEMPT_EFFECTS: readonly unknown[] = ["applied", "unverifiable", "refused", "other", null];
const ATTEMPT_PATHS: readonly unknown[] = ["pixel", "key_events", "key_events_fg", null];
const ATTEMPT_EVENT_KINDS: readonly unknown[] = ["key_combo", "other", null];

/** One channel-supplied attempt class, rebuilt field by field from the closed lists, or null. */
function checkedAttempt(value: unknown): CuaAttemptClass | null {
  if (value === null || typeof value !== "object") return null;
  const a = value as Record<string, unknown>;
  if (
    typeof a.isError !== "boolean" ||
    typeof a.verified !== "boolean" ||
    !ATTEMPT_CODES.includes(a.code) ||
    !ATTEMPT_EFFECTS.includes(a.effect) ||
    !ATTEMPT_PATHS.includes(a.path) ||
    !ATTEMPT_EVENT_KINDS.includes(a.eventKind) ||
    (a.foregroundRestored !== null && typeof a.foregroundRestored !== "boolean") ||
    // #1406: an unlisted code only beside `code: "other"`, in the attempt's closed charset.
    (a.unlistedCode !== undefined &&
      (a.code !== "other" ||
        typeof a.unlistedCode !== "string" ||
        !new RegExp(`^[a-z0-9_]{1,${CUA_UNLISTED_CODE_MAX}}$`).test(a.unlistedCode))) ||
    // #1406: Cua's message, printable ASCII and capped (the operator's only free text).
    (a.note !== undefined &&
      (typeof a.note !== "string" ||
        !new RegExp(`^[\\x20-\\x7e]{1,${CUA_NOTE_MAX}}$`).test(a.note)))
  )
    return null;
  return Object.freeze({
    isError: a.isError,
    code: a.code as CuaAttemptClass["code"],
    effect: a.effect as CuaAttemptClass["effect"],
    path: a.path as CuaAttemptClass["path"],
    eventKind: a.eventKind as CuaAttemptClass["eventKind"],
    foregroundRestored: a.foregroundRestored as boolean | null,
    verified: a.verified,
    ...(a.unlistedCode === undefined ? {} : { unlistedCode: a.unlistedCode as string }),
    ...(a.note === undefined ? {} : { note: a.note as string }),
  });
}

/** The channel's attempts (one or two), each checked; null if any is off the closed lists. */
function checkedAttempts(value: unknown): readonly CuaAttemptClass[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return null;
  const out: CuaAttemptClass[] = [];
  for (const item of value) {
    const checked = checkedAttempt(item);
    if (checked === null) return null;
    out.push(checked);
  }
  return Object.freeze(out);
}

const WINDOW_KINDS: readonly unknown[] = ["target", "calc", "other", "none"];
const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** A channel-supplied window snapshot, rebuilt from the closed lists, or null. */
function checkedWindows(value: unknown): C1WindowSnapshot | null {
  if (value === null || typeof value !== "object") return null;
  const w = value as Record<string, unknown>;
  if (
    typeof w.targetListed !== "boolean" ||
    !count(w.otherCalcWindows) ||
    !count(w.otherWindows) ||
    !WINDOW_KINDS.includes(w.firstListed) ||
    !(WINDOW_KINDS.includes(w.foreground) || w.foreground === "unknown")
  )
    return null;
  return Object.freeze({
    targetListed: w.targetListed,
    otherCalcWindows: w.otherCalcWindows,
    otherWindows: w.otherWindows,
    firstListed: w.firstListed as C1WindowSnapshot["firstListed"],
    foreground: w.foreground as C1WindowSnapshot["foreground"],
  });
}

/**
 * A window reading as the guest log keeps it: the list as closed codes, a list Cua refused as its
 * attempt class (#1406: `checkedAttempt`, and an error answer only), or null when not read.
 */
export type C1WindowsRecord = C1WindowSnapshot | C1WindowsRefused | null;

/** Whether a window reading is a list (not a refusal, not null). */
function listed(value: C1WindowsRecord): value is C1WindowSnapshot {
  return value !== null && !("refused" in value);
}

/** A channel-supplied window reading, rebuilt from the closed lists, or null. */
function checkedWindowsRecord(value: unknown): C1WindowsRecord {
  if (value !== null && typeof value === "object" && "refused" in value) {
    const keys = Object.keys(value);
    if (keys.length !== 1) return null;
    const refused = checkedAttempt((value as { refused: unknown }).refused);
    if (refused === null || !refused.isError) return null;
    return Object.freeze({ refused });
  }
  return checkedWindows(value);
}

const FOREGROUND_KINDS: readonly unknown[] = ["target", "calc", "other", "none"];
const FOREGROUND_CLASSES: readonly unknown[] = [
  "calc-frame",
  "calc-other",
  "console",
  "other",
  "none",
];

/** One foreground snapshot, rebuilt from the closed lists; null when null or off them. */
function checkedForegroundSnapshot(value: unknown): C1ForegroundSnapshot | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const s = value as Record<string, unknown>;
  if (!FOREGROUND_KINDS.includes(s.kind) || !FOREGROUND_CLASSES.includes(s.windowClass))
    return undefined;
  return Object.freeze({
    kind: s.kind as C1ForegroundSnapshot["kind"],
    windowClass: s.windowClass as C1ForegroundSnapshot["windowClass"],
  });
}

/**
 * A channel-supplied foreground record (#1350), rebuilt from the closed lists. Undefined when
 * the channel gave none; null when it gave one off the lists (which the desktop treats as a
 * foreground not verified: fail closed). A record that says verified must name the target or a
 * Calc window at the key.
 */
function checkedForeground(value: unknown): C1ForegroundRecord | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return null;
  const f = value as Record<string, unknown>;
  const atChord = checkedForegroundSnapshot(f.atChord);
  const after = checkedForegroundSnapshot(f.after);
  if (typeof f.verified !== "boolean" || atChord === undefined || after === undefined) return null;
  if (f.verified && (atChord === null || (atChord.kind !== "target" && atChord.kind !== "calc")))
    return null;
  return Object.freeze({ verified: f.verified, atChord, after });
}

const CHORD_TRACE_MODS: readonly unknown[] = ["ctrl", "shift", "alt", "win"];
const CHORD_CELL_KINDS: readonly unknown[] = ["empty", "value", "text", "formula", "range", "none"];

/**
 * The guest folder the chord probes save their screenshots in (#1359): `C:\myco\plan-shots\`.
 * Outside `C:\myco\plan-runs\`, so no state file, sealed fixture or Save can name it.
 */
export const C1_GUEST_SHOT_ROOT = "C:\\myco\\plan-shots\\";

/** A screenshot path the guest log keeps: under the shot root, `.png`, a closed charset. */
function isShotPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 200 &&
    value.startsWith(C1_GUEST_SHOT_ROOT) &&
    /^[A-Za-z0-9:\\._-]+\.png$/.test(value) &&
    !value.includes("..")
  );
}

function checkedTraceMods(value: unknown): readonly C1TraceMod[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.every((m) => CHORD_TRACE_MODS.includes(m))) return undefined;
  return Object.freeze([...new Set(value as C1TraceMod[])]);
}

function checkedCell(value: unknown): C1CellSnapshot | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const c = value as Record<string, unknown>;
  if (!CHORD_CELL_KINDS.includes(c.kind) || !count(c.length)) return undefined;
  return Object.freeze({ kind: c.kind as C1CellSnapshot["kind"], length: c.length });
}

const nullableBoolean = (v: unknown): v is boolean | null => v === null || typeof v === "boolean";

/**
 * A channel-supplied chord trace (#1359), rebuilt field by field from the closed lists (any other
 * key is dropped). Null when the channel gave none, or one off the lists: the trace is an
 * observation, so an off-list one is no reading, never a verdict.
 */
function checkedKeyTrace(value: unknown): C1KeyTrace | null {
  if (value === undefined || value === null || typeof value !== "object") return null;
  const t = value as Record<string, unknown>;
  const trace =
    t.events === null && t.overflow === null
      ? { events: null, overflow: null }
      : traceEvents({ events: t.events, overflow: t.overflow });
  if (trace.events === null && (t.events !== null || t.overflow !== null)) return null;
  const modsBefore = checkedTraceMods(t.modsBefore);
  const modsAfter = checkedTraceMods(t.modsAfter);
  const cellBefore = checkedCell(t.cellBefore);
  const cellAfter = checkedCell(t.cellAfter);
  if (
    modsBefore === undefined ||
    modsAfter === undefined ||
    cellBefore === undefined ||
    cellAfter === undefined ||
    !nullableBoolean(t.caretBefore) ||
    !nullableBoolean(t.caretAfter) ||
    !nullableBoolean(t.cellSame) ||
    !(t.screenshot === null || isShotPath(t.screenshot))
  )
    return null;
  // #1344 rule 3: the readings beside the hook. Absent (a channel that predates them) is null; a
  // value off the closed lists makes the whole record no reading, as for every other field.
  const optionalBoolean = (v: unknown) => (v === undefined ? null : v);
  const optionalFocus = (v: unknown) =>
    v === undefined || v === null ? null : focusCode(v) === null ? undefined : (v as number);
  const modifiedBefore = optionalBoolean(t.modifiedBefore);
  const modifiedAfter = optionalBoolean(t.modifiedAfter);
  const cellMoved = optionalBoolean(t.cellMoved);
  const focusBefore = optionalFocus(t.focusBefore);
  const focusAfter = optionalFocus(t.focusAfter);
  if (
    !nullableBoolean(modifiedBefore) ||
    !nullableBoolean(modifiedAfter) ||
    !nullableBoolean(cellMoved) ||
    focusBefore === undefined ||
    focusAfter === undefined
  )
    return null;
  return {
    modifiedBefore,
    modifiedAfter,
    cellMoved,
    focusBefore,
    focusAfter,
    events: trace.events,
    overflow: trace.overflow,
    modsBefore,
    modsAfter,
    caretBefore: t.caretBefore,
    caretAfter: t.caretAfter,
    cellBefore,
    cellAfter,
    cellSame: t.cellSame,
    screenshot: t.screenshot as string | null,
  };
}

/**
 * The modifier verdict for a key as sent and the trace the guest took of it (#1359;
 * `C1ChordModifier`). Meta is the Windows key on the guest (`win`), though `c1GuestKey` has
 * already sent an allowed Meta chord as Ctrl.
 */
export function chordModifier(
  sentKey: string,
  events: readonly C1KeyEvent[] | null,
  modsBefore: readonly C1TraceMod[] | null,
): C1ChordModifier {
  const chord = parseGuestChord(sentKey);
  if (chord === null) return "unreadable";
  const needed = new Set<C1TraceMod>(
    [...chord.mods].map((m) => (m === "meta" ? "win" : m) as C1TraceMod),
  );
  // A plain key (#1361 round 1): with no trace, or no reading of the modifiers held before it,
  // there is nothing to judge, and it needs none.
  if (needed.size === 0 && (events === null || modsBefore === null)) return "none-needed";
  if (events === null) return "unreadable";
  // #1361 round 1: with no reading of the modifiers held before the key, a verdict on them would
  // be a guess (an unread stuck Ctrl would read `dropped`): no verdict.
  if (modsBefore === null) return "unreadable";
  const held = new Set<C1TraceMod>(modsBefore);
  for (const event of events) {
    if (event.key === "key") {
      if (!event.down) continue;
      if ([...needed].some((m) => !held.has(m))) return "dropped";
      // A plain key that arrived with a modifier held (#1361 round 1: `s` with a stuck Ctrl is
      // Ctrl+S to Calc) is `extra`, as a chord with one more modifier is.
      if (held.size > needed.size) return "extra";
      return needed.size === 0 ? "none-needed" : "held";
    }
    if (event.key === "other") continue;
    if (event.down) held.add(event.key);
    else held.delete(event.key);
  }
  return needed.size === 0 ? "none-needed" : "hook-saw-none";
}

/**
 * Whether a key as sent names a modifier itself (`ctrl+z`, `shift+tab`), as the guest parses it
 * (#1361 round 1). A capital letter's implied Shift (`A`) and a plain key (`enter`) name none;
 * nor does a key the guest would refuse, which it never sends.
 */
export function namesModifier(key: string): boolean {
  return parseGuestChord(key) !== null && key.split("+").filter((p) => p.trim() !== "").length > 1;
}

/**
 * How a chord that names a modifier is confirmed delivered when the key hook cannot confirm its
 * modifiers (#1410). The hook is blind to some keys that land (key probe 3, #1344; key probe 4,
 * #1409), so a chord also counts when Calc shows an effect that the chord has and that the same
 * key with a named modifier dropped cannot have. Each rule reads what the key trace already
 * takes, before the key (the cell and flag before the foreground raise, the modifiers held when
 * the trace starts) and right after Cua answers:
 * - `save`: Ctrl+S, by the save check (#1344, #1408), never here;
 * - `cell`: Ctrl+Z, Ctrl+Y, Ctrl+X, Ctrl+V. The selection was one cell before the key, and the
 *   active cell's content or its address changed (an undo moves the cursor back to the cell it
 *   reverted; a paste can leave a range selected). With Ctrl dropped, the key is a plain letter,
 *   which only opens the cell editor: Calc's cell keeps its content and address until a commit
 *   (key probe 4's `x`: modified false to false, the cell unchanged);
 * - `selection`: Ctrl+A. One cell selected before, a range after. A plain `a` selects nothing;
 * - `modified`: Ctrl+B, Ctrl+I, Ctrl+U. Calc's modified flag read false before and true after.
 *   A plain letter in the cell editor leaves the flag false (key probe 4's `x`);
 * - `hook`: every other allowed chord. Its effect is also the effect of the key with a modifier
 *   dropped, or the harness has no reading of it: Ctrl+C (the clipboard), Ctrl+Shift+Z (with
 *   Shift dropped it is Ctrl+Z), Ctrl or Ctrl+Shift with an arrow, Home, End, PageUp or PageDown
 *   (the plain key moves the cell too, and the address is only a digest), Ctrl+Backspace and
 *   Ctrl+Delete, and every Shift-only chord (Cua clicks the model's point before a Shift-only
 *   chord, Rule 2 of #1408, and that click alone can change the cell and the selection).
 * A chord is sent to Windows with Ctrl in Meta's place (`c1GuestKey`), so the key as sent is the
 * one read here. A key that names no modifier needs no confirmation (null). An effect counts only
 * when the hook recorded no event at all, and the trace read the modifiers held and they are the
 * chord's own (#1436: `hookBlindWithOwnModifiers`): a hook that recorded any event was not blind,
 * and its verdicts decide alone; an extra modifier makes the key another chord; and a chord
 * whose modifiers were not read (`unreadable`) is never lifted.
 */
export type C1ChordProof = "save" | "cell" | "selection" | "modified" | "hook";

const PROOF_WITH_CTRL: Readonly<Record<string, C1ChordProof>> = {
  "char:s": "save",
  "char:z": "cell",
  "char:y": "cell",
  "char:x": "cell",
  "char:v": "cell",
  "char:a": "selection",
  "char:b": "modified",
  "char:i": "modified",
  "char:u": "modified",
};

/** The chord's `C1ChordProof`, from the key as sent; null for a key that names no modifier. */
export function chordProof(sentKey: string): C1ChordProof | null {
  if (!namesModifier(sentKey)) return null;
  const chord = parseGuestChord(sentKey);
  if (chord === null) return null;
  if (chord.mods.size !== 1 || !chord.mods.has("ctrl")) return "hook";
  return Object.hasOwn(PROOF_WITH_CTRL, chord.key)
    ? (PROOF_WITH_CTRL[chord.key] as C1ChordProof)
    : "hook";
}

/** A reading of one cell (not a range, and not "no selection"). */
const oneCell = (snap: C1KeyTrace["cellBefore"]): boolean =>
  snap !== null && snap.kind !== "range" && snap.kind !== "none";

/**
 * Whether the effect may count at all: the hook was blind, and the modifiers held were read and
 * are only the chord's own (#1436).
 * - **Blind (round 3, G1).** The effect rule exists for one case only, a hook that is blind. Key
 *   probes 3 and 4 showed that a blind hook records no event at all for a delivered foreground
 *   key. So the hook must have recorded no event (`events` read and empty) and none past the cap
 *   (`overflow` read and 0). Any recorded event (the key, another key, any modifier, down or up)
 *   means the hook was not blind, and the hook-based verdicts decide alone: a key seen going down
 *   with Ctrl is another chord (Ctrl+Y is a redo; Ctrl+X, Ctrl+V, Ctrl+A, Ctrl+I, Ctrl+U each
 *   show an effect a rule accepts), and so is a plain Enter, which commits and moves the cursor.
 * - **Only its own modifiers held (round 1, F1).** Calc gets the key with every modifier held, so
 *   an extra one makes it another chord, whose effect can be the one the rule reads: Ctrl+Z with
 *   Shift held is Ctrl+Shift+Z, a redo, and Ctrl+Y with Shift held is Ctrl+Shift+Y, Calc's Repeat,
 *   which writes into the active cell. The modifiers held must have been read before the key and
 *   after Cua answered (`modsBefore`, `modsAfter` not null), and neither may hold one outside the
 *   chord's own. `modsAfter` is required too because `modsBefore` is read when the trace starts:
 *   a modifier pressed after that and still held at the stop reading (a stuck one) reaches the
 *   key and shows only there; a correct chord's own Ctrl is allowed in it.
 * A missing reading fails either test.
 */
function hookBlindWithOwnModifiers(sentKey: string, trace: C1KeyTrace): boolean {
  const chord = parseGuestChord(sentKey);
  if (chord === null) return false;
  if (trace.events === null || trace.events.length !== 0 || trace.overflow !== 0) return false;
  const own = new Set<string>([...chord.mods].map((m) => (m === "meta" ? "win" : m)));
  if (trace.modsBefore === null || trace.modsAfter === null) return false;
  return [...trace.modsBefore, ...trace.modsAfter].every((m) => own.has(m));
}

/**
 * Whether the key trace shows the effect `C1ChordProof` names for the key as sent (#1410): true
 * when seen, false when the chord has an effect rule and the trace does not show it (a reading
 * missing counts as not seen), null when the chord has no effect rule (`save`, `hook`, or a key
 * that names no modifier). Only `true` ever lifts `guest-chord-unverified`. #1436: an effect
 * counts only when the hook recorded no event at all (`events` empty, `overflow` 0) and the
 * modifiers held were read before and after the key and are the chord's own
 * (`hookBlindWithOwnModifiers`); otherwise it is false, as the hook was not blind (its verdicts
 * decide alone) or the effect may be another chord's.
 */
export function chordEffectSeen(sentKey: string, trace: C1KeyTrace): boolean | null {
  const proof = chordProof(sentKey);
  if (proof !== "cell" && proof !== "selection" && proof !== "modified") return null;
  if (!hookBlindWithOwnModifiers(sentKey, trace)) return false;
  switch (proof) {
    case "cell":
      return (
        oneCell(trace.cellBefore) &&
        trace.cellAfter !== null &&
        trace.cellAfter.kind !== "none" &&
        (trace.cellSame === false || trace.cellMoved === true)
      );
    case "selection":
      return oneCell(trace.cellBefore) && trace.cellAfter?.kind === "range";
    case "modified":
      return trace.modifiedBefore === false && trace.modifiedAfter === true;
  }
}

/**
 * The screenshot after a Save (#1430). The screenshot the agent is shown at the turn after a Save
 * chord it sent (`chordEffect` `save`, as the policy counts it) is kept on the host, next to the
 * run's trace, so the next live run shows what the agent saw after saving. Each kept image is at
 * most `C1_AFTER_SAVE_SHOT_MAX_BYTES`, and a run keeps at most `C1_AFTER_SAVE_SHOTS_MAX`. Keeping
 * one is an observation for the operator: it never faults, and the agent's view is unchanged.
 */
export const C1_AFTER_SAVE_SHOT_MAX_BYTES = 4 * 1024 * 1024;
export const C1_AFTER_SAVE_SHOTS_MAX = 16;

/** What became of one screenshot after a Save. */
export const C1_AFTER_SAVE_SHOT_RESULTS = [
  "kept",
  "over-size-cap",
  "over-count-cap",
  "not-written",
  "no-dir",
] as const;
export type C1AfterSaveShotResult = (typeof C1_AFTER_SAVE_SHOT_RESULTS)[number];

/** One screenshot after a Save, as the trace points to it. Closed values and a built name only. */
export interface C1AfterSaveShotRecord {
  readonly stepId: string;
  /** The Save's `actionSeq` (policy, guest and decision logs). */
  readonly afterActionSeq: number;
  /** The image's identity: the decision log's `shot` for the turn that was shown it. */
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: Screenshot["mimeType"];
  readonly result: C1AfterSaveShotResult;
  /**
   * `kept` only: the file, relative to the trace's directory
   * (`<trace name>.after-save/<stepId>-after-<actionSeq>.png`); else null.
   */
  readonly file: string | null;
}

/** Where a run keeps its screenshots after a Save, and how many it has kept so far. */
interface AfterSaveShots {
  /** The host directory, absolute; undefined when the run keeps none (`no-dir`). */
  readonly dir: string | undefined;
  readonly records: C1AfterSaveShotRecord[];
  kept: number;
}

/**
 * #1430 round 2 (B1): `dir` is the run's own screenshot directory. It is a real directory, not a
 * symlink (`lstat`), and its real path is its own name under the real path of the directory that
 * holds it (the trace's). A symlink at `dir`, whether to a directory outside the run, inside it,
 * or dangling, fails this. Throws when `dir` cannot be read; the caller records `not-written`.
 */
function isOwnShotDir(dir: string): boolean {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  return realpathSync(dir) === join(realpathSync(dirname(dir)), basename(dir));
}

function keepAfterSaveShot(
  shots: AfterSaveShots,
  stepId: string,
  afterActionSeq: number,
  screenshot: Screenshot,
): void {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(String(screenshot.data), "base64");
  } catch {
    return;
  }
  const mimeType = screenshot.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
  const name = `${stepId}-after-${afterActionSeq}.${mimeType === "image/jpeg" ? "jpg" : "png"}`;
  let result: C1AfterSaveShotResult;
  let file: string | null = null;
  if (shots.dir === undefined) result = "no-dir";
  else if (bytes.byteLength > C1_AFTER_SAVE_SHOT_MAX_BYTES) result = "over-size-cap";
  else if (shots.kept >= C1_AFTER_SAVE_SHOTS_MAX) result = "over-count-cap";
  else {
    try {
      mkdirSync(shots.dir, { recursive: true });
      // `wx` guards only the file's own name. The directory must be the run's own: a real
      // directory, not a symlink (to anywhere, inside the run directory too), at the expected
      // path under the trace's directory. Anything else is refused and recorded `not-written`.
      if (!isOwnShotDir(shots.dir)) result = "not-written";
      else {
        writeFileSync(join(shots.dir, name), bytes, { flag: "wx" });
        shots.kept += 1;
        result = "kept";
        file = `${basename(shots.dir)}/${name}`;
      }
    } catch {
      result = "not-written";
    }
  }
  shots.records.push(
    Object.freeze({
      stepId,
      afterActionSeq,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.byteLength,
      mimeType,
      result,
      file,
    }),
  );
}

/** A watched file: its path relative to the run, and the same file on the guest. */
interface WatchedFile {
  readonly to: string;
  readonly guestPath: string;
}

/**
 * The unpoliced desktop over one step's connection. Private: `c1DesktopFactory` hands it out
 * only inside `policedPlanDesktop`. A connection that failed, a screenshot or a delivery the
 * channel failed, and a read-back the guest failed throw `PlanHarnessFault`s.
 */
function c1Desktop(
  connection: Promise<C1GuestConnection>,
  watch: readonly WatchedFile[],
  log: {
    readonly seed: Uint8Array | undefined;
    readonly actions: C1GuestActionRecord[];
    /** The working copy as last read back (the seed before the first action). */
    last: Uint8Array | undefined;
  },
  afterSave: { readonly stepId: string; readonly shots: AfterSaveShots },
): PlanDesktop {
  let screenshots = 0;
  /** The `actionSeq` of a Save chord whose next screenshot has not been taken yet (#1430). */
  let savedAt: number | undefined;
  /**
   * A delivered `type_text` or printable key in this step with no committing key since (the
   * save check).
   */
  let pendingEdit = false;
  /**
   * A delivered Backspace or Delete in this step since the last Save that took (#1440 round 2,
   * `erasesInCell`). Only a taken Save clears it: no committing key does, so the next Save after
   * one is judged whether or not the cell editor was open.
   */
  let pendingErase = false;
  /** Calc's modified flag, or null: any failure or non-boolean answer is no reading. */
  const modifiedFlag = async (conn: C1GuestConnection): Promise<boolean | null> => {
    if (conn.documentModified === undefined) return null;
    try {
      const value = await conn.documentModified();
      return typeof value === "boolean" ? value : null;
    } catch {
      return null;
    }
  };
  const opened = async (): Promise<C1GuestConnection> => {
    try {
      return await connection;
    } catch (error) {
      throw asC1HarnessFault(error, "guest-setup-unclassified");
    }
  };
  return {
    async screenshot() {
      const { channel } = await opened();
      const first = screenshots === 0;
      screenshots += 1;
      let shot: Screenshot;
      try {
        shot = await channel.screenshot();
      } catch {
        throw c1HarnessFault(first ? "guest-setup-screenshot" : "guest-screenshot");
      }
      // #1430: the screenshot the agent is shown after a Save is kept on the host. Returned as
      // it came: what the agent sees is unchanged.
      if (savedAt !== undefined) {
        const seq = savedAt;
        savedAt = undefined;
        keepAfterSaveShot(afterSave.shots, afterSave.stepId, seq, shot);
      }
      return shot;
    },
    async execute(action: Action): Promise<DesktopEffect> {
      const conn = await opened();
      const { channel, files } = conn;
      // The Windows key (#1339): a policy-allowed chord's Meta is sent as Ctrl, so the guest
      // does what the policy judged and counted. Any other action is sent as it came.
      const args = action.arguments as { readonly key?: unknown };
      const isKey = action.tool === "press_key" && typeof args.key === "string";
      const sent = isKey ? c1GuestKey(args.key as string) : undefined;
      const forwarded: Action =
        sent?.metaAsCtrl === true
          ? { tool: action.tool, arguments: { ...(action.arguments as object), key: sent.key } }
          : action;
      // #1344 (key probe 3): the channel sends a key to Cua as `key` + `modifiers`. A key Cua's
      // schema cannot express is never sent, and never sent as written: the harness cannot
      // deliver what the policy judged, a harness halt with its own code before Cua is called.
      if (sent !== undefined && cuaKey(sent.key) === null)
        throw c1HarnessFault("guest-key-unmapped");
      // A Save chord as the policy counted it, by the key the guest is sent (#1344).
      const isSave = sent !== undefined && chordEffect(sent.key) === "save";
      // Cua's window list around a key (#1344): an observation only, never a fault.
      const windows = async (): Promise<C1WindowsRecord> => {
        if (!isKey || channel.windows === undefined) return null;
        try {
          return checkedWindowsRecord(await channel.windows());
        } catch {
          return null;
        }
      };
      const windowsBefore = await windows();
      const modifiedBefore = isSave ? await modifiedFlag(conn) : null;
      let delivered: Awaited<ReturnType<C1Channel["execute"]>>;
      try {
        delivered = await channel.execute(forwarded);
      } catch (error) {
        // The channel's own refusal of an unmappable key (`CuaKeyUnmapped`): nothing was sent.
        if (error instanceof CuaKeyUnmapped) throw c1HarnessFault("guest-key-unmapped");
        throw c1HarnessFault("guest-execute");
      }
      const outcome: unknown = delivered?.outcome;
      if (typeof outcome !== "string" || !CUA_OUTCOMES.includes(outcome))
        throw c1HarnessFault("guest-execute");
      // #1350: an escalation whose foreground was not verified (or reported off the closed
      // lists) sent no key. The harness could not aim it at Calc: a harness halt with its own
      // code, never the agent's. Logged first, with the foreground it found, for the next run.
      const foreground = checkedForeground(delivered.foreground);
      // #1359: a foreground key's key trace, with the verdict on its modifiers and the edit
      // the host had pending at the key (before this action changes it).
      const trace = isKey ? checkedKeyTrace(delivered.keyTrace) : null;
      const chord: C1KeyTraceRecord | null =
        trace === null || sent === undefined
          ? null
          : Object.freeze({
              ...trace,
              modifier: chordModifier(sent.key, trace.events, trace.modsBefore),
              arrival: keyArrival(trace),
              effectSeen: chordEffectSeen(sent.key, trace),
              editPending: pendingEdit || pendingErase,
            });
      let windowsAfter: C1WindowsRecord = null;
      const note = (
        copy: C1GuestActionRecord["copy"],
        documentModified: boolean | null,
        saveTaken: boolean | null = null,
      ) => {
        const mode: unknown = delivered.deliveryMode;
        const escalated: unknown = delivered.escalated;
        log.actions.push(
          Object.freeze({
            actionSeq: log.actions.length + 1,
            metaSentAsCtrl: sent === undefined ? null : sent.metaAsCtrl,
            outcome: outcome as CuaOutcome,
            deliveryMode: DELIVERY_MODES.includes(mode) ? (mode as DeliveryMode) : null,
            escalated: typeof escalated === "boolean" ? escalated : null,
            copy,
            documentModified,
            cua: checkedAttempts(delivered.attempts),
            windowsBefore,
            windowsAfter,
            saveTaken,
            foreground: foreground ?? null,
            keyTrace: chord,
          }),
        );
      };
      if (foreground === null || foreground?.verified === false) {
        note("unknown", null);
        throw c1HarnessFault("guest-foreground-unverified");
      }
      // The delivery layer declined a valid action: a harness cause, as both baseline arms
      // record it (`loopEndCause`, `loop-policy.ts`). Nothing is read back and nothing lands.
      // Logged first (#1406): Cua's own refusal (an unlisted code and its note) is the one
      // record the operator has of why it refused.
      if (outcome === "routing-refused") {
        note("unknown", null);
        throw c1HarnessFault("guest-routing-refused");
      }
      windowsAfter = await windows();
      // The step ends on this outcome before anything lands, so nothing is read back. Kept for
      // a future ending outcome: today only `routing-refused` ends a trial, and it threw above.
      if (outcomeEndsTrial(outcome)) {
        note("unknown", null);
        return { outcome: outcome as CuaOutcome, writes: [] };
      }
      const readBack = async () => {
        const read = [];
        try {
          for (const { to, guestPath } of watch)
            read.push({ to, bytes: await readCapped(files, guestPath, C1_READ_MAX_BYTES) });
        } catch (error) {
          // The action was delivered; the read-back that failed (or ran over the cap) ends the
          // step as before. The log still keeps the action.
          note("unknown", null);
          throw error;
        }
        return read;
      };
      let writes = await readBack();
      // The watch list is the step's one state file: its read-back is the working copy.
      let copy = writes[0]?.bytes;
      let modifiedAfter = await modifiedFlag(conn);
      // The save check (#1344, run c1-live-001-r7). A Save chord on a document Calc had flagged
      // modified takes when the copy changes or the flag clears. Calc acts on the key after Cua
      // has answered, so the copy and the flag are read again, a settle apart, before judging.
      // A Save straight from the cell editor (round 3): Calc keeps typed text in the editor with
      // the flag false until a commit, and a Save that reaches Calc commits the edit and writes
      // it. So a Save whose flag read false is judged too while an edit typed in this step (a
      // `type_text` or a printable key) has had no committing key since. It takes only when the
      // copy changes, or the flag reads true and then clears: a false flag alone is what it read
      // before the Save. A Save with no pending edit stays unjudged: its bytes may or may not
      // change (re-quoting on the first Save, identical after), so the log cannot tell.
      // #1440 round 2 (fail-closed): a Backspace or Delete delivered since the last Save that
      // took counts as a pending edit too (`pendingErase`), so the Save after it is judged.
      let saveTaken: boolean | null = null;
      const flagged = modifiedBefore === true;
      if (isSave && (flagged || (modifiedBefore === false && (pendingEdit || pendingErase)))) {
        const previous = log.last;
        let flagSet = modifiedAfter === true;
        const took = () =>
          ((flagged || flagSet) && modifiedAfter === false) ||
          (copy !== undefined && previous !== undefined && !Buffer.from(copy).equals(previous));
        const settle =
          conn.settle ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
        for (let poll = 0; poll < C1_SAVE_SETTLE_POLLS && !took(); poll++) {
          await settle(C1_SAVE_SETTLE_MS);
          writes = await readBack();
          copy = writes[0]?.bytes;
          modifiedAfter = await modifiedFlag(conn);
          if (modifiedAfter === true) flagSet = true;
        }
        saveTaken = took();
      }
      // The pending edit: set by a delivered `type_text` or a delivered printable key (one
      // character or Space, Shift at most: `typesIntoCell`), whether Cua answered `delivered` or
      // `delivered-stalled`; cleared by a committing key (Enter, Tab or Escape, with Shift at
      // most) or a Save that took. Nothing else clears it: a click need not commit (a toolbar or
      // a scrollbar does not, and in a formula a click on a cell inserts a reference).
      if (action.tool === "type_text" || (sent !== undefined && typesIntoCell(sent.key)))
        pendingEdit = true;
      else if (saveTaken === true || (sent !== undefined && commitsEdit(sent.key)))
        pendingEdit = false;
      // The pending erase: set by a delivered Backspace or Delete (any modifiers), cleared only
      // by a Save that took. A Save judged not taken (a dialog up) leaves it, so the next is
      // judged too.
      if (sent !== undefined && erasesInCell(sent.key)) pendingErase = true;
      else if (saveTaken === true) pendingErase = false;
      note(
        log.seed === undefined || copy === undefined
          ? "unknown"
          : Buffer.from(copy).equals(log.seed)
            ? "seed"
            : "changed",
        modifiedAfter,
        saveTaken,
      );
      log.last = copy;
      // #1359: the guest saw the chord's key arrive with the wrong modifiers held, and it did not
      // save. The harness sent a different key from the one the policy judged (r7's `drop-mods`
      // shape): a delivery fault with its own code, never the agent's. Checked before the Save
      // check's halt, which it makes specific; a Save that took is not wrong, whatever the trace.
      // Any key with a needed modifier counts, a capital letter's implied Shift included
      // (`A` seen without Shift is `dropped`, #1361 round 3), though `A` names no modifier.
      if ((chord?.modifier === "dropped" || chord?.modifier === "extra") && saveTaken !== true)
        throw c1HarnessFault("guest-chord-modifiers-wrong");
      // A Save reported delivered that did not happen, with no Calc dialog listed before it to
      // have taken the key: a delivery fault, never the agent's (CLAUDE.md section 6). Nothing of
      // the action lands. With a dialog up (the agent's or Calc's), the Save is logged not taken
      // and the step goes on; with no window list, it is not known to be up, and the run halts.
      // A list Cua refused (#1406) is no list either.
      if (saveTaken === false && !(listed(windowsBefore) && windowsBefore.otherCalcWindows > 0))
        throw c1HarnessFault("guest-save-not-taken");
      // #1361 round 1 (B1): a foreground chord that names a modifier, whose modifiers the guest's
      // trace could not confirm (`hook-saw-none`: a key the hook did not see, r11's
      // favoured H4 shape; `unreadable`: the probes failed, or the channel's record was off the
      // closed lists), and whose effect was not independently verified (a Save that took). The
      // harness cannot say the key the policy judged is the key Calc got: a delivery fault with
      // its own code, never the agent's. Checked after #1348's halt, which names an observed
      // fault and so stays the more specific code for a Save seen not to take with no dialog.
      // #1410: a chord whose own effect the trace shows (`effectSeen`, `chordEffectSeen`) is
      // delivered: the effect is one the key with a modifier dropped cannot have. Only a seen
      // effect lifts the halt; a reading that is missing, or a chord with no effect rule, halts.
      // A record off the closed lists has no readings, so it still halts. #1436: only
      // `hook-saw-none` can be lifted, and only when the hook recorded no event at all (`events`
      // empty, `overflow` 0: a blind hook) and the modifiers held were read and are the chord's
      // own (`chordEffectSeen` checks both); `unreadable` (no reading of the modifiers held, or
      // no trace) always halts, since an unread extra modifier makes it another chord.
      if (
        saveTaken !== true &&
        sent !== undefined &&
        namesModifier(sent.key) &&
        (chord === null
          ? delivered.deliveryMode === "foreground" && delivered.keyTrace !== undefined
          : chord.modifier === "unreadable" ||
            (chord.modifier === "hook-saw-none" && chord.effectSeen !== true))
      )
        throw c1HarnessFault("guest-chord-unverified");
      // #1430: a Save chord went through; the next screenshot is the one the agent sees after it.
      if (isSave) savedAt = log.actions.length;
      // #1434: a Save the save check judged taken (the guest log's `saveTaken: true`) is the only
      // one reported; the agent's next turn carries `SAVE_TAKEN`. Unjudged or not taken: nothing.
      return {
        outcome: outcome as CuaOutcome,
        writes,
        ...(saveTaken === true ? { saveTaken: true as const } : {}),
      };
    },
  };
}

/** The run directory, created if missing, at its real path. */
function realRunDir(evidenceRoot: string, runId: string): string {
  const dir = join(evidenceRoot, runId);
  try {
    mkdirSync(dir, { recursive: true });
    return realpathSync.native(dir);
  } catch {
    throw new RealAgentRefused("the run directory could not be opened");
  }
}

/** The policy scope of a step (ruling 2): the run directory and the step's original document. */
export function planStepScope(runDir: string, task: GateTask): TrialScope {
  const fixture = task.family.sealedFixture?.(task.spec)?.file;
  if (fixture !== undefined)
    return { documentDir: runDir, originalDocument: join(runDir, ...fixture.split("/")) };
  const standIn = join(runDir, C1_NO_ORIGINAL);
  try {
    writeFileSync(standIn, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST")
      throw new RealAgentRefused("the stand-in for the original document could not be made");
  }
  const stat = lstatSync(standIn, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile() || stat.size !== 0)
    throw new RealAgentRefused(
      "the stand-in for the original document is not an empty regular file",
    );
  return { documentDir: runDir, originalDocument: standIn };
}

export interface C1DesktopOptions {
  /** The approved registry: the watch list and the scope come from it, never from a reply. */
  readonly tasks: TaskRegistry;
  readonly evidenceRoot: string;
  readonly runId: string;
  /** The host policy config (`--policy-config`), absolute, already checked once. */
  readonly policyConfig: string;
  /** The digest of the config as it was checked: a step whose guard reads other bytes is refused. */
  readonly policySha256: string;
  /** `--guest-vm`, absolute and checked; handed to the connector in each step's target. */
  readonly guestVm: string;
  readonly connect: C1GuestConnector;
  /**
   * #1430: the host directory the screenshots after a Save are kept in, absolute (`myco plan run`
   * passes `<trace>.after-save`, next to the trace). Without it none is kept, and each is
   * recorded `no-dir`.
   */
  readonly afterSaveShotDir?: string;
}

/**
 * The step's working copy on the host as it is before the step acts (the bytes the guest
 * connection stages), for the guest log's seed comparison only; undefined when it is not a
 * regular file within the read cap. Never throws: the connection's own `working-copy` stage
 * decides whether a missing or oversized copy halts the run.
 */
function seedBytes(path: string): Uint8Array | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile() || stat.size > C1_READ_MAX_BYTES) return undefined;
    return new Uint8Array(readFileSync(path));
  } catch {
    return undefined;
  }
}

/**
 * The live desktop factory for the C1 guest: per step, the watch list, a policy guard and the
 * guest connection, and the policed desktop over them. `records()` is each started guard's
 * decision log, in step order, for the run trace: `myco.policy.log/2`, each entry with its
 * action's class and the destructive operations it spent (#1334). `guestRecords()` is each
 * step's guest log (#1339), in the same order. `afterSaveShots()` points to each screenshot the
 * agent was shown after a Save (#1430), in the order they were taken.
 */
export function c1DesktopFactory(options: C1DesktopOptions): {
  desktop(step: AgentStep): PlanDesktop;
  records(): readonly PolicyEffectRecord[];
  guestRecords(): readonly C1GuestLog[];
  afterSaveShots(): readonly C1AfterSaveShotRecord[];
} {
  const { tasks, evidenceRoot, runId, policyConfig, policySha256, guestVm, connect } = options;
  const guards: PolicyGuard[] = [];
  const logs: { readonly stepId: string; readonly actions: C1GuestActionRecord[] }[] = [];
  const shots: AfterSaveShots = { dir: options.afterSaveShotDir, records: [], kept: 0 };
  return {
    afterSaveShots: () => Object.freeze([...shots.records]),
    records: () => guards.map((guard) => guard.effectRecord()),
    guestRecords: () =>
      logs.map((l) =>
        Object.freeze({
          schema: C1_GUEST_LOG_SCHEMA,
          runId,
          stepId: l.stepId,
          actions: Object.freeze([...l.actions]),
        }),
      ),
    // Every throw here is a harness fault (`desktop-setup-*`): the agent has not acted yet.
    desktop(step) {
      const { task, watch } = atStage("desktop-setup-task", () => {
        const registered = tasks.get(step.id);
        if (registered === undefined)
          throw new RealAgentRefused("the step has no registered done-check");
        return { task: registered, watch: c1WatchList(registered) };
      });
      const runDir = atStage("desktop-setup-run-dir", () => realRunDir(evidenceRoot, runId));
      const scope = atStage("desktop-setup-scope", () => planStepScope(runDir, task));
      const guard = atStage("desktop-setup-policy", () => {
        const started = startPolicy({
          configPath: policyConfig,
          scope,
          trial: { runId, taskId: step.id },
          // The live model is given no tool; it acts only through this desktop.
          grantedTools: [],
          agentRoots: [evidenceRoot],
        });
        if (!started.ok)
          throw new RealAgentRefused(
            `the step's policy guard did not start (${started.code}); nothing ran`,
          );
        if (started.guard.configSha256 !== policySha256)
          throw new RealAgentRefused("the policy config changed after it was checked; nothing ran");
        return started.guard;
      });
      guards.push(guard);
      const workingCopy = join(runDir, ...task.stateFile.split("/"));
      const { target, watched } = atStage("desktop-setup-target", () => ({
        target: Object.freeze({
          runId,
          stepId: step.id,
          guestDir: c1GuestRunDir(runId),
          guestStateFile: c1GuestPath(runId, task.stateFile),
          stateFile: task.stateFile,
          hostStateFile: workingCopy,
          guestVm,
        }) satisfies C1StepTarget,
        watched: watch.map((to) => Object.freeze({ to, guestPath: c1GuestPath(runId, to) })),
      }));
      // Read before the connection stages it: the seed the guest log compares read-backs with.
      const seed = seedBytes(workingCopy);
      const log = { seed, actions: [] as C1GuestActionRecord[], last: seed };
      logs.push({ stepId: step.id, actions: log.actions });
      const connection = Promise.resolve().then(() => connect(target));
      // Awaited by the first screenshot, which turns a failure into its harness fault; this
      // only keeps a refusal from going unhandled.
      connection.catch(() => {});
      // `policedPlanDesktop` throws only for a working copy that is not an absolute, resolved
      // path; this one is joined under the run directory's real path, so it cannot.
      const afterSave = { stepId: step.id, shots };
      return policedPlanDesktop(c1Desktop(connection, watched, log, afterSave), guard, {
        trigger: NO_APPROVALS,
        workingCopy,
        // Nothing on the guest reads what has focus, so a credential field cannot be ruled out:
        // a config that declares `no-credential-input` holds every typed text (fail closed).
        focusIsCredential: () => true,
      });
    },
  };
}

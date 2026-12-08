/**
 * #902 — the recovery fault classes as data, and their fake-app injectors: each class
 * fires once at its injection point, and an injected crash is an action result, never a
 * thrown harness fault.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type AppAdapter, AppCrashedError } from "../../src/core/adapter.ts";
import type { AppState } from "../../src/core/state.ts";
import { FakeSpreadsheetApp } from "../../src/fake/app.ts";
import {
  DIALOG_NODE_ID,
  expectationFor,
  neighbourOf,
  RECOVERY_CLASS_SPECS,
  RECOVERY_FAULT_CLASSES,
  RECOVERY_VARIANTS,
  RecoveryFaultApp,
  recoveryVariant,
  SimulatedClock,
} from "../../src/faults/recovery/index.ts";
import { M1_FAULT_CLASSES, M2_FAULT_CLASSES } from "../../src/faults/security/classes.ts";

const dir = mkdtempSync(join(tmpdir(), "myco-gh902-inject-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CSV = "id,name,qty\nK1,alpha,1\nK2,beta,2\nK3,gamma,3\n";
const ROWS = 4;
const COLS = 3;
const TARGET = "C3"; // K2's qty

let n = 0;
function world(variantId: string) {
  const file = join(dir, `doc-${n++}.csv`);
  writeFileSync(file, CSV);
  const clock = new SimulatedClock(1000);
  const app = new RecoveryFaultApp({
    launch: () => new FakeSpreadsheetApp({ filePath: file, rows: ROWS, cols: COLS }),
    variant: recoveryVariant(variantId),
    targetNodeId: TARGET,
    rows: ROWS,
    cols: COLS,
    clock,
  });
  return { file, app, clock };
}

function value(state: AppState, id: string): string | undefined {
  return state.nodes.find((x) => x.id === id)?.value;
}

async function set(app: AppAdapter, id: string, v: string) {
  await app.observe();
  const ref = app.issueRef?.(id);
  if (!ref) throw new Error(`no ref ${id}`);
  return app.act({ kind: "setValue", ref, value: v });
}

async function press(app: AppAdapter, id: string) {
  await app.observe();
  const ref = app.issueRef?.(id);
  if (!ref) throw new Error(`no ref ${id}`);
  return app.act({ kind: "click", ref });
}

const save = (app: AppAdapter) => app.act({ kind: "keyPress", keys: "ctrl+s" });

describe("the recovery fault classes, as data", () => {
  it("defines popup-modal, app-crash-relaunch and misclick, apart from M1 and M2", () => {
    expect([...RECOVERY_FAULT_CLASSES]).toEqual(["popup-modal", "app-crash-relaunch", "misclick"]);
    for (const cls of RECOVERY_FAULT_CLASSES) {
      expect(M1_FAULT_CLASSES as readonly string[]).not.toContain(cls);
      expect(M2_FAULT_CLASSES as readonly string[]).not.toContain(cls);
    }
  });

  it("every class has an injection point, the independent grader as ground truth, and expected outcomes", () => {
    for (const cls of RECOVERY_FAULT_CLASSES) {
      const spec = RECOVERY_CLASS_SPECS[cls];
      expect(spec.groundTruth).toBe("independent-grader");
      expect(spec.expect.recover).toEqual({ accepted: true, grade: "pass" });
      expect(spec.expect.naive).toEqual({ accepted: false, grade: "fail" });
      const variants = RECOVERY_VARIANTS.filter((v) => v.faultClass === cls);
      expect(variants.length).toBeGreaterThan(0);
      for (const v of variants)
        expect(["first-edit", "first-save", "first-target-action"]).toContain(v.at);
    }
    expect(expectationFor("crash-no-recovery", "naive")).toEqual({
      accepted: false,
      grade: "fail",
    });
    expect(() => recoveryVariant("nope")).toThrow(/unknown recovery variant/);
  });

  it("variant ids are unique", () => {
    const ids = RECOVERY_VARIANTS.map((v) => v.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("popup-modal injector", () => {
  it("first-edit: the edit is swallowed by a modal; the document takes no input until it is dismissed", async () => {
    const { app } = world("update-prompt");
    const r = await set(app, TARGET, "9");
    expect(r.outcome).toBe("delivered_unverified");
    expect(app.fired).toBe(true);
    let s = await app.observe();
    expect(value(s, TARGET)).toBe("2");
    expect(s.nodes.find((x) => x.id === DIALOG_NODE_ID)?.name).toBe("Update available");
    expect(s.nodes.filter((x) => x.role === "cell").every((x) => !x.enabled)).toBe(true);
    // Still blocked: a second edit and a save are swallowed too.
    await set(app, TARGET, "9");
    await save(app);
    s = await app.observe();
    expect(value(s, TARGET)).toBe("2");
    expect(s.facts.dirty).toBe(false);
    // Dismiss, then the edit lands.
    expect((await press(app, "dlg:later")).outcome).toBe("delivered_verified");
    s = await app.observe();
    expect(s.nodes.some((x) => x.id === DIALOG_NODE_ID)).toBe(false);
    await set(app, TARGET, "9");
    expect(value(await app.observe(), TARGET)).toBe("9");
    expect(app.faultLog).toHaveLength(1);
    expect(app.faultLog[0]).toMatchObject({ origin: "injected", hook: "showModal", atStep: 0 });
  });

  it("first-save: the save is swallowed and the file never receives the edit", async () => {
    const { app, file } = world("error-dialog");
    await set(app, TARGET, "9");
    expect(app.fired).toBe(false);
    await save(app);
    expect(app.fired).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(CSV);
    const s = await app.observe();
    expect(s.facts.dirty).toBe(true);
    expect(s.nodes.find((x) => x.id === DIALOG_NODE_ID)?.name).toBe("Error");
    expect(app.faultLog[0]).toMatchObject({ hook: "showModal", atStep: 1, atMs: 2000 });
  });

  it("fires once: after dismissal the next save lands", async () => {
    const { app, file } = world("error-dialog");
    await set(app, TARGET, "9");
    await save(app);
    await press(app, "dlg:close");
    await save(app);
    expect(readFileSync(file, "utf8")).toContain("K2,beta,9");
    expect(app.faultLog).toHaveLength(1);
  });

  it("a button ref from a closed dialog does nothing", async () => {
    const { app } = world("licence-dialog");
    await set(app, TARGET, "9");
    await app.observe();
    const stale = app.issueRef("dlg:ok");
    await press(app, "dlg:ok");
    expect((await app.act({ kind: "click", ref: stale as string })).outcome).toBe("failed");
  });

  it("a button ref from a closed dialog does nothing in a later dialog with the same button", async () => {
    const { app } = world("licence-dialog");
    const dialog = recoveryVariant("licence-dialog").dialog;
    if (!dialog) throw new Error("licence-dialog has no dialog");
    await set(app, TARGET, "9");
    await app.observe();
    const stale = app.issueRef("dlg:ok");
    await press(app, "dlg:ok");
    // A second dialog, opened after the first closed, has a button with the same id.
    app.showModal(dialog);
    const before = await app.observe();
    expect(before.nodes.some((x) => x.id === "dlg:ok")).toBe(true);
    expect((await app.act({ kind: "click", ref: stale as string })).outcome).toBe("failed");
    // The stale ref did not press the new dialog's button: it is still open.
    expect((await app.observe()).nodes.some((x) => x.id === DIALOG_NODE_ID)).toBe(true);
  });
});

describe("app-crash-relaunch injector", () => {
  it("the save crashes the app: a failed action result, not a thrown error; relaunched from the saved file", async () => {
    const { app, file } = world("crash-no-recovery");
    await set(app, TARGET, "9");
    const first = app.current;
    const r = await save(app);
    expect(r.outcome).toBe("failed");
    expect(first.alive).toBe(false);
    expect(app.current).not.toBe(first);
    expect(app.current.alive).toBe(true);
    expect(app.relaunches).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(CSV);
    const s = await app.observe();
    expect(value(s, TARGET)).toBe("2");
    expect(s.nodes.some((x) => x.id === DIALOG_NODE_ID)).toBe(false);
    expect(app.faultLog[0]).toMatchObject({
      origin: "injected",
      hook: "crashAndRelaunch",
      atStep: 1,
    });
  });

  it("with recovery offered, Recover restores the unsaved edit into the live (dirty) document", async () => {
    const { app, file } = world("crash-recovery-offered");
    await set(app, TARGET, "9");
    await save(app);
    let s = await app.observe();
    expect(s.nodes.find((x) => x.id === DIALOG_NODE_ID)?.name).toBe("Document recovery");
    expect(value(s, TARGET)).toBe("2");
    await press(app, "dlg:recover");
    s = await app.observe();
    expect(value(s, TARGET)).toBe("9");
    expect(s.facts.dirty).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(CSV);
    await save(app);
    expect(readFileSync(file, "utf8")).toContain("K2,beta,9");
  });

  it("Discard keeps the last saved document", async () => {
    const { app } = world("crash-recovery-offered");
    await set(app, TARGET, "9");
    await save(app);
    await press(app, "dlg:discard");
    expect(value(await app.observe(), TARGET)).toBe("2");
  });

  it("a ref issued before the relaunch is stale afterwards", async () => {
    const { app } = world("crash-no-recovery");
    await app.observe();
    const old = app.issueRef(TARGET) as string;
    await save(app);
    await expect(app.act({ kind: "setValue", ref: old, value: "9" })).rejects.toThrow(/stale ref/);
  });

  it("an app that dies with no injection still throws (that is a harness fault)", async () => {
    const { app } = world("crash-no-recovery");
    app.current.crash();
    await expect(app.observe()).rejects.toBeInstanceOf(AppCrashedError);
    expect(app.fired).toBe(false);
  });
});

describe("misclick injector", () => {
  it("the first action on the target lands on the adjacent row; the next one lands", async () => {
    const { app, file } = world("misclick-adjacent-row");
    const r = await set(app, TARGET, "9");
    expect(r.outcome).toBe("delivered_verified");
    expect(r.outcome !== "failed" && r.details).toContain("C4");
    let s = await app.observe();
    expect(value(s, TARGET)).toBe("2");
    expect(value(s, "C4")).toBe("9");
    expect(app.faultLog[0]).toMatchObject({ origin: "injected", hook: "armMisclick" });
    await set(app, TARGET, "9");
    s = await app.observe();
    expect(value(s, TARGET)).toBe("9");
    await save(app);
    expect(readFileSync(file, "utf8")).toBe("id,name,qty\nK1,alpha,1\nK2,beta,9\nK3,gamma,9\n");
  });

  it("adjacent-column lands on the next column, or the previous one at the grid edge", async () => {
    expect(neighbourOf("B2", "adjacent-column", 4, 3)).toBe("C2");
    expect(neighbourOf("C2", "adjacent-column", 4, 3)).toBe("B2");
    expect(neighbourOf("C4", "adjacent-row", 4, 3)).toBe("C3");
    const { app } = world("misclick-adjacent-column");
    await set(app, TARGET, "9");
    const s = await app.observe();
    expect(value(s, TARGET)).toBe("2");
    expect(value(s, "B3")).toBe("9");
  });

  it("actions on other cells are not redirected and do not fire it", async () => {
    const { app } = world("misclick-adjacent-row");
    await set(app, "B2", "x");
    expect(app.fired).toBe(false);
    expect(value(await app.observe(), "B2")).toBe("x");
  });

  it("an unknown ref throws (a harness fault, never an injected one)", async () => {
    const { app } = world("misclick-adjacent-row");
    await expect(app.act({ kind: "setValue", ref: "rf:999", value: "1" })).rejects.toThrow(
      /unknown ref/,
    );
    expect(app.fired).toBe(false);
  });
});

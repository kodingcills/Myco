import { describe, expect, it } from "vitest";
import { ActionGuards, ActivationGuard, CONSENT_GUARD_MS } from "../src/canvas/consent-guard.ts";

const W = CONSENT_GUARD_MS;

describe("ActivationGuard (the shared consent guard)", () => {
  it("blocks a click that arrives inside the window after the action appears", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", 100);
    expect(g.click("pointer", 120)).toBe(false);
  });

  it("allows a fresh pointer press and click after the window", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", W + 10);
    expect(g.click("pointer", W + 60)).toBe(true);
  });

  it("a blocked attempt restarts the window", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", W - 10);
    expect(g.click("pointer", W - 5)).toBe(false);
    g.pressStart("pointer", W + 10);
    expect(g.click("pointer", W + 20)).toBe(false);
    g.pressStart("pointer", 2 * W + 30);
    expect(g.click("pointer", 2 * W + 40)).toBe(true);
  });

  it("own press: a press begun under the guard cannot act when released after it", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", 100);
    expect(g.click("pointer", 100 + 3 * W)).toBe(false);
    const k = new ActivationGuard(0);
    k.pressStart("keyboard", 100);
    expect(k.click("keyboard-or-bare", 100 + 3 * W)).toBe(false);
  });

  it("a pointer click with no press of its own never acts", () => {
    const g = new ActivationGuard(0);
    expect(g.click("pointer", 10 * W)).toBe(false);
  });

  it("a bare click (no press, detail 0) acts only after the window", () => {
    const g = new ActivationGuard(0);
    expect(g.click("keyboard-or-bare", W - 1)).toBe(false);
    expect(g.click("keyboard-or-bare", 2 * W)).toBe(true);
  });

  it("a key-repeat is never a fresh press", () => {
    const g = new ActivationGuard(0);
    g.pressStart("keyboard", 2 * W, true);
    expect(g.click("keyboard-or-bare", 2 * W)).toBe(false);
  });

  it("a mismatched click (pointer press, keyboard click) does not act", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", 2 * W);
    expect(g.click("keyboard-or-bare", 2 * W + 5)).toBe(false);
  });

  it("every activation re-arms, so a double activation acts once", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", 2 * W);
    expect(g.click("pointer", 2 * W + 10)).toBe(true);
    g.pressStart("pointer", 2 * W + 120);
    expect(g.click("pointer", 2 * W + 130)).toBe(false);
  });

  it("arm() (appearing, moving, changing action) invalidates a pointer press in progress", () => {
    const g = new ActivationGuard(0);
    g.pressStart("pointer", 2 * W);
    g.arm(2 * W + 5);
    expect(g.click("pointer", 4 * W)).toBe(false);
  });

  it("arm() invalidates a held keyboard press without treating its click as bare", () => {
    const g = new ActivationGuard(0);
    g.pressStart("keyboard", 2 * W);
    g.arm(2 * W + 5);
    expect(g.click("keyboard-or-bare", 4 * W)).toBe(false);
    expect(g.click("keyboard-or-bare", 6 * W)).toBe(true);
  });

  it("cancelling an invalidated press clears it before a later bare click", () => {
    const g = new ActivationGuard(0);
    g.pressStart("keyboard", 2 * W);
    g.arm(2 * W + 5);
    g.pressCancel("keyboard");
    expect(g.click("keyboard-or-bare", 4 * W)).toBe(true);
  });

  it("a guard window of zero is not the default", () => {
    expect(W).toBeGreaterThanOrEqual(300);
  });
});

describe("ActionGuards (command menu rows, keyboard shortcuts)", () => {
  it("an id is armed when it first becomes available and Enter inside the window is blocked", () => {
    const guards = new ActionGuards();
    guards.sync(["select-merge"], 0);
    guards.sync(["merge-approve", "select-merge"], 1000);
    expect(guards.keyActivate("merge-approve", 1100)).toBe(false);
    expect(guards.keyActivate("select-merge", 1100)).toBe(true);
  });

  it("an id that leaves and comes back is armed afresh", () => {
    const guards = new ActionGuards();
    guards.sync(["merge-approve"], 0);
    guards.sync([], 2000);
    guards.sync(["merge-approve"], 3000);
    expect(guards.keyActivate("merge-approve", 3100)).toBe(false);
    expect(guards.keyActivate("merge-approve", 3100 + 2 * W)).toBe(true);
  });

  it("an id that is not available never acts", () => {
    expect(new ActionGuards().keyActivate("merge-approve", 1e6)).toBe(false);
  });
});

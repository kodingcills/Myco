/**
 * One shared consent guard for every action that can appear without operator input: Approve,
 * Reject, I'll do it, Approve instead, Undo, Answer, Hand back, Retry, Fork and Take over, on the
 * needs-you strip, the cards, the Focus rail and header, the quick toolbar, the command menu and
 * the keyboard shortcuts.
 *
 * The rule: no such action can be triggered by input that began before that action appeared.
 *
 * - Appearing arms the guard. Appearing means mounting, changing identity (another action in the
 *   same place), becoming available again, or moving on screen without the operator's input.
 * - For `CONSENT_GUARD_MS` after it is armed, every attempt is blocked, and a blocked attempt
 *   re-arms the window, so a burst of inputs aimed at the previous target cannot outlast it.
 * - Own press: a pointer or keyboard activation counts only when its press (pointer-down or
 *   key-down) began on this very action after the window. A press that began under the guard
 *   stays blocked even if it is released after the window. A key-repeat is never a fresh press.
 * - A bare activation (a click with no press of its own, as an assistive tool sends it) is a
 *   single instant, so it began when it arrived. It counts only after the window, like a fresh
 *   press. A pointer click (`detail > 0`) with no press of its own never counts.
 * - Every activation, allowed or not, re-arms the window, so a double activation acts once.
 */
export const CONSENT_GUARD_MS = 500;

export type PressInput = "pointer" | "keyboard";
/** What delivered the click: a pointer click (`detail > 0`), or a click with `detail === 0`. */
export type ClickInput = "pointer" | "keyboard-or-bare";

type PressState = { input: PressInput; blocked: boolean } | null;

export class ActivationGuard {
  private guardUntil = Number.NEGATIVE_INFINITY;
  private press: PressState = null;

  constructor(
    now?: number,
    private readonly windowMs: number = CONSENT_GUARD_MS,
  ) {
    if (now !== undefined) this.arm(now);
  }

  /** The action appeared (or moved, or changed): nothing may act for the next window. */
  arm(now: number): void {
    this.guardUntil = now + this.windowMs;
    // A held Space can still generate a click on release after the button changes.
    if (this.press) this.press.blocked = true;
  }

  /** True while the window is open. */
  guarding(now: number): boolean {
    return now < this.guardUntil;
  }

  /** A pointer-down or key-down began on this action. */
  pressStart(input: PressInput, now: number, repeat = false): void {
    const blocked = repeat || this.guarding(now);
    if (blocked) this.guardUntil = now + this.windowMs;
    this.press = { input, blocked };
  }

  /** The press ended without a click on this action (pointer cancelled, focus left). */
  pressCancel(input?: PressInput): void {
    if (input === undefined || this.press?.input === input) this.press = null;
  }

  /** A click reached this action. Returns whether it may act. */
  click(input: ClickInput, now: number): boolean {
    const press = this.press;
    this.press = null;
    const open = now >= this.guardUntil;
    this.guardUntil = now + this.windowMs;
    if (!open) return false;
    if (press?.blocked) return false;
    if (press === null) return input === "keyboard-or-bare";
    return input === "pointer" ? press.input === "pointer" : press.input === "keyboard";
  }

  /**
   * One atomic keyboard activation that has no separate click (Enter in the command menu, a
   * shortcut key): a key-down that is its own press and click.
   */
  keyActivate(now: number, repeat = false): boolean {
    this.pressStart("keyboard", now, repeat);
    return this.click("keyboard-or-bare", now);
  }
}

/**
 * Guards for actions that are not buttons of their own (command menu rows reached with Enter,
 * keyboard shortcuts), keyed by action id. `sync` arms the ids that just became available and
 * forgets the ones that went away, so an id that comes back is armed afresh.
 */
export class ActionGuards {
  private readonly guards = new Map<string, ActivationGuard>();

  constructor(private readonly windowMs: number = CONSENT_GUARD_MS) {}

  /** The guard for an available id, created (and armed) the first time it is seen. */
  ensure(id: string, now: number): ActivationGuard {
    let guard = this.guards.get(id);
    if (!guard) {
      guard = new ActivationGuard(now, this.windowMs);
      this.guards.set(id, guard);
    }
    return guard;
  }

  sync(available: Iterable<string>, now: number): void {
    const keep = new Set(available);
    for (const id of this.guards.keys()) if (!keep.has(id)) this.guards.delete(id);
    for (const id of keep) this.ensure(id, now);
  }

  clear(): void {
    this.guards.clear();
  }

  /** A keyboard activation of an id. An id that is not available never acts. */
  keyActivate(id: string, now: number, repeat = false): boolean {
    const guard = this.guards.get(id);
    return guard ? guard.keyActivate(now, repeat) : false;
  }
}

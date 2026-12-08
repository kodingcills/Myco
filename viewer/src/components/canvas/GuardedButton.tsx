import { type ButtonHTMLAttributes, type MouseEvent, useLayoutEffect, useRef } from "react";
import { ActivationGuard } from "../../canvas/consent-guard.ts";

type NativeProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "onClick" | "onPointerDown" | "onPointerCancel" | "onKeyDown" | "type"
>;

export interface GuardedButtonProps extends NativeProps {
  /**
   * The action's identity, for example `approve:merge`. When it changes in place (React reuses
   * the button for another action) the guard re-arms, exactly as if a new button had appeared.
   */
  action: string;
  /** Runs only when the shared consent guard allows the activation. */
  onActivate: (event: MouseEvent<HTMLButtonElement>) => void;
  /**
   * An externally owned guard (the command menu shares one per row between the mouse and Enter).
   * The owner arms it when the action appears; this button still re-arms it when it moves.
   */
  guard?: ActivationGuard;
  /** Stop every click (allowed or blocked) from reaching the canvas underneath. */
  stopClickPropagation?: boolean;
}

/** Moving more than this many CSS pixels without operator input counts as appearing again. */
const MOVE_TOLERANCE_PX = 2;

/**
 * The one button every consent and recovery action uses. See `consent-guard.ts` for the rule:
 * it arms on mount, on a change of action, and when it moves on screen, and it acts only on a
 * press of its own that began after the window.
 */
export function GuardedButton({
  action,
  onActivate,
  guard,
  stopClickPropagation,
  onBlur,
  children,
  ...rest
}: GuardedButtonProps) {
  const ownGuard = useRef<ActivationGuard | null>(null);
  if (!guard && !ownGuard.current) ownGuard.current = new ActivationGuard();
  const active = guard ?? ownGuard.current!;
  const buttonRef = useRef<HTMLButtonElement>(null);
  const lastRect = useRef<{ x: number; y: number } | null>(null);
  const armedFor = useRef<{ action: string; guard?: ActivationGuard } | null>(null);

  // Appearing and changing identity arm the guard (an external guard is armed by its owner).
  useLayoutEffect(() => {
    armedFor.current = { action, guard };
    if (!guard) ownGuard.current!.arm(performance.now());
    lastRect.current = null;
  }, [action, guard]);

  // Moving on screen (the camera fits to a new state, a row is inserted above) arms it again.
  useLayoutEffect(() => {
    const el = buttonRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const last = lastRect.current;
    lastRect.current = { x: rect.x, y: rect.y };
    if (
      last &&
      (Math.abs(rect.x - last.x) > MOVE_TOLERANCE_PX ||
        Math.abs(rect.y - last.y) > MOVE_TOLERANCE_PX)
    ) {
      active.arm(performance.now());
    }
  });

  return (
    <button
      {...rest}
      ref={buttonRef}
      type="button"
      data-consent-guard={action}
      onPointerDown={(e) => {
        if (e.isPrimary && e.button === 0) active.pressStart("pointer", performance.now());
      }}
      onPointerCancel={() => active.pressCancel("pointer")}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          active.pressStart("keyboard", performance.now(), e.repeat);
        }
      }}
      onBlur={(e) => {
        active.pressCancel("keyboard");
        onBlur?.(e);
      }}
      onClick={(e) => {
        if (stopClickPropagation) e.stopPropagation();
        if (active.click(e.detail === 0 ? "keyboard-or-bare" : "pointer", performance.now())) {
          onActivate(e);
        }
      }}
    >
      {children}
    </button>
  );
}

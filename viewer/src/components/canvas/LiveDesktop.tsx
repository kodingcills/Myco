import { type PointerEvent, useLayoutEffect, useRef } from "react";
import type { DesktopInput, DesktopStreams } from "../../canvas/desktop-streams.ts";
import { GuardedButton } from "./GuardedButton.tsx";

const DESKTOP_IN_CONTROL = "You have control";
const POINTER_BUTTONS = ["left", "middle", "right"];
const NAMED_KEYS: Record<string, string> = {
  Enter: "enter",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export function LiveDesktopControl({ streams, id }: { streams: DesktopStreams; id: string }) {
  const interactive = streams.hasGrant(id);
  return (
    <>
      <span data-desktop-status data-in-control={interactive} className="type-small" role="status">
        {interactive ? DESKTOP_IN_CONTROL : streams.status(id)}
      </span>
      {interactive ? (
        <GuardedButton
          action={`desktop-handback:${id}`}
          data-canvas-btn
          data-primary="true"
          data-desktop-control
          className="type-small"
          onActivate={streams.handBack}
        >
          Hand back
        </GuardedButton>
      ) : streams.isLive(id) ? (
        <GuardedButton
          action={`desktop-takeover:${id}`}
          data-canvas-btn
          data-desktop-control
          className="type-small"
          onActivate={() => void streams.takeOver(id)}
        >
          Take over
        </GuardedButton>
      ) : null}
    </>
  );
}

export function LiveDesktopFrame({
  streams,
  id,
  name,
}: {
  streams: DesktopStreams;
  id: string;
  name: string;
}) {
  const status = streams.status(id);
  const image = streams.frame(id);
  const interactive = streams.hasGrant(id);
  const pointer = useRef<{ id: number; x: number; y: number; button: string } | undefined>(
    undefined,
  );
  const pressedKeys = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!interactive) pointer.current = undefined;
    const keys = pressedKeys.current;
    return () => {
      pointer.current = undefined;
      keys.clear();
    };
  }, [interactive]);

  function desktopPoint(event: PointerEvent<HTMLDivElement>) {
    if (!image) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = Math.min(rect.width / image.width, rect.height / image.height);
    const x = (event.clientX - rect.left - (rect.width - image.width * scale) / 2) / scale;
    const y = (event.clientY - rect.top - (rect.height - image.height * scale) / 2) / scale;
    if (x >= 0 && y >= 0 && x < image.width && y < image.height) {
      return { x: Math.floor(x), y: Math.floor(y) };
    }
  }

  function send(event: DesktopInput) {
    if (interactive) streams.send(id, event);
  }

  return (
    <div
      data-focus-frame
      data-live-desktop
      data-interactive={interactive}
      data-stream-status={status}
      role="application"
      tabIndex={interactive ? 0 : -1}
      aria-label={`Desktop frame for ${name}`}
      onContextMenu={(event) => {
        if (interactive) event.preventDefault();
      }}
      onPointerDown={(event) => {
        pointer.current = undefined;
        const button = POINTER_BUTTONS[event.button];
        const point = desktopPoint(event);
        if (!event.isPrimary || !button || !point) return;
        if (interactive) {
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        pointer.current = { id: event.pointerId, ...point, button };
      }}
      onPointerCancel={() => {
        pointer.current = undefined;
      }}
      onPointerUp={(event) => {
        const started = pointer.current;
        pointer.current = undefined;
        const point = desktopPoint(event);
        if (!started || started.id !== event.pointerId || !point) return;
        const { x, y, button } = started;
        const drag = Math.hypot(point.x - x, point.y - y) > 5;
        send(
          drag
            ? { kind: "drag", x, y, button, toX: point.x, toY: point.y }
            : { kind: "click", ...point, button },
        );
      }}
      onKeyDown={(event) => {
        if (!interactive || event.key === "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat && !pressedKeys.current.has(event.code)) return;
        const key = NAMED_KEYS[event.key] ?? event.key.toLowerCase();
        if (event.key.length !== 1 && !(event.key in NAMED_KEYS) && !/^F\d{1,2}$/.test(event.key))
          return;
        pressedKeys.current.add(event.code);
        const modifiers = [];
        if (event.ctrlKey) modifiers.push("ctrl");
        if (event.altKey) modifiers.push("alt");
        if (event.shiftKey && (event.key.length !== 1 || /^[a-z]$/i.test(event.key)))
          modifiers.push("shift");
        if (event.metaKey) modifiers.push("win");
        send({ kind: "key", key, modifiers });
      }}
      onKeyUp={(event) => pressedKeys.current.delete(event.code)}
      onBlur={() => pressedKeys.current.clear()}
    >
      {image && <img data-desktop-image src={image.src} alt="" draggable={false} />}
    </div>
  );
}

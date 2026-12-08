import { setCanvasFont } from "./canvas-font.ts";
import { CANVAS_FONT_FAMILY, canvasColor } from "./canvas-palette.ts";
import { MAX_ACTIVE_STREAMS } from "./mock-streams.ts";
import type { CanvasNode } from "./types.ts";

export const DESKTOP_LIVE = "Live";
export const DESKTOP_RECONNECTING = "Reconnecting";
export const DESKTOP_UNAVAILABLE = "No desktop connected";

type Mode = "off" | "thumbnails" | "focus";
type Point = { x: number; y: number };
export type DesktopInput =
  | ({ kind: "click"; button: string } & Point)
  | ({ kind: "drag"; button: string; toX: number; toY: number } & Point)
  | { kind: "key"; key: string; modifiers: string[] };

type FrameUpdate = {
  id: string;
  available: boolean;
  time?: number;
  remaining?: number;
  data?: string;
};
type Frame = { time: number; image: HTMLImageElement; deadline: number };
type Grant = { id: string; token: string; deadline: number };

const POLL_MS = 125;
const DISPLAY_WIDTH = 184;
const DISPLAY_HEIGHT = 92;

export function desktopStreamRequested(location: Location) {
  return (
    location.protocol === "http:" &&
    location.hostname === "127.0.0.1" &&
    new URLSearchParams(location.hash.split("?")[1]).get("live") === "1"
  );
}

export class DesktopStreams {
  private viewer = crypto.randomUUID();
  private view = { mode: "off" as Mode, ids: [] as string[], key: "off" };
  private epoch = "";
  private frames = new Map<string, Frame>();
  private unavailable = new Set<string>();
  private thumbnails = new Map<string, { canvas: HTMLCanvasElement; key: string }>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private timer?: number;
  private deadlineTimer?: number;
  private polling = false;
  private closed = false;
  private grant?: Grant;
  private requesting = false;
  private grantAttempt = 0;
  private readonly queue: DesktopInput[] = [];
  private sending = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.revision;

  private publish() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  private post(path: string, body: object, options: RequestInit = {}) {
    return fetch(`/desktop/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewer: this.viewer, ...body }),
      ...options,
    });
  }

  setView(mode: Mode, requested: string[]) {
    const ids = [...new Set(requested)].slice(0, MAX_ACTIVE_STREAMS);
    const key = [mode, ...ids].join(":");
    if (key === this.view.key || this.closed) return;
    this.handBack();
    this.view = { mode, ids, key };
    for (const id of this.frames.keys()) {
      if (!ids.includes(id)) this.frames.delete(id);
    }
    for (const id of this.thumbnails.keys()) {
      if (!ids.includes(id)) this.thumbnails.delete(id);
    }
    window.clearTimeout(this.timer);
    if (!this.polling) this.timer = window.setTimeout(() => void this.poll(), 0);
  }

  private async poll() {
    const view = this.view;
    const started = performance.now();
    const active = this.grant;
    this.polling = true;
    try {
      const response = await this.post(
        "view",
        {
          mode: view.mode,
          ids: view.ids,
          epoch: this.epoch,
          seen: Object.fromEntries(view.ids.map((id) => [id, this.frames.get(id)?.time])),
        },
        { signal: AbortSignal.timeout(1000) },
      );
      if (!response.ok) throw new Error("Desktop view unavailable");
      const update: { epoch: string; frames: FrameUpdate[]; granted: boolean } =
        await response.json();
      if (this.closed || view !== this.view) return;
      if (update.epoch !== this.epoch) {
        this.frames.clear();
        this.epoch = update.epoch;
      }
      await Promise.all(update.frames.map((frame) => this.updateFrame(frame, view, started)));
      if (this.closed || view !== this.view) return;
      if (active && active === this.grant && !update.granted) this.handBack();
    } catch {
      if (this.closed || view !== this.view) return;
      this.markDisconnected();
    } finally {
      this.polling = false;
      if (!this.closed) {
        this.updateDeadlines();
        this.publish();
        if (this.view.mode !== "off" || view !== this.view) {
          const delay =
            view === this.view ? Math.max(0, POLL_MS - (performance.now() - started)) : 0;
          this.timer = window.setTimeout(() => void this.poll(), delay);
        }
      }
    }
  }

  private async updateFrame(update: FrameUpdate, view: typeof this.view, started: number) {
    if (update.available) this.unavailable.delete(update.id);
    else this.unavailable.add(update.id);
    const previous = this.frames.get(update.id);
    if (update.time === undefined || update.remaining === undefined) {
      if (previous) previous.deadline = 0;
      return;
    }
    const deadline = started + update.remaining;
    if (!update.data) {
      if (previous?.time === update.time) previous.deadline = deadline;
      return;
    }
    const image = new Image();
    image.src = `data:image/png;base64,${update.data}`;
    try {
      await image.decode();
      if (!this.closed && view === this.view) {
        this.frames.set(update.id, { time: update.time, image, deadline });
      }
    } catch {
      if (previous) previous.deadline = 0;
    }
  }

  private markDisconnected() {
    for (const frame of this.frames.values()) frame.deadline = 0;
    this.handBack();
  }

  private updateDeadlines() {
    window.clearTimeout(this.deadlineTimer);
    const now = performance.now();
    if (this.grant && (!this.isLive(this.grant.id) || this.grant.deadline <= now)) {
      this.handBack();
    }
    const deadlines = [...this.frames.values()]
      .map((frame) => frame.deadline)
      .filter((deadline) => deadline > now);
    if (this.grant) deadlines.push(this.grant.deadline);
    if (deadlines.length) {
      this.deadlineTimer = window.setTimeout(
        () => {
          this.updateDeadlines();
          this.publish();
        },
        Math.ceil(Math.min(...deadlines) - now),
      );
    }
  }

  isLive(id: string) {
    return (this.frames.get(id)?.deadline ?? 0) > performance.now();
  }

  status(id: string) {
    if (this.isLive(id)) return DESKTOP_LIVE;
    return this.unavailable.has(id) ? DESKTOP_UNAVAILABLE : DESKTOP_RECONNECTING;
  }

  frame(id: string) {
    return this.frames.get(id)?.image;
  }

  hasGrant(id: string) {
    return this.grant?.id === id && this.grant.deadline > performance.now() && this.isLive(id);
  }

  async takeOver(id: string) {
    if (
      this.closed ||
      this.requesting ||
      this.grant ||
      this.view.mode !== "focus" ||
      this.view.ids[0] !== id ||
      !this.isLive(id)
    )
      return;
    this.requesting = true;
    const attempt = ++this.grantAttempt;
    const started = performance.now();
    const view = this.view;
    try {
      const response = await this.post("take-over", { id }, { signal: AbortSignal.timeout(1000) });
      if (!response.ok) return;
      const { token, duration }: { token: string; duration: number } = await response.json();
      if (this.closed || attempt !== this.grantAttempt || this.view !== view || !this.isLive(id)) {
        this.revoke({ id, token });
        return;
      }
      this.grant = { id, token, deadline: started + duration };
      this.updateDeadlines();
      this.publish();
    } catch {
      this.markDisconnected();
      this.publish();
    } finally {
      this.requesting = false;
    }
  }

  private revoke({ id, token }: { id: string; token: string }) {
    void this.post("hand-back", { id, token }, { keepalive: true }).catch(() => {});
  }

  handBack = () => {
    this.grantAttempt++;
    this.queue.length = 0;
    const active = this.grant;
    if (!active) return;
    this.grant = undefined;
    this.revoke(active);
    this.publish();
  };

  send(id: string, event: DesktopInput) {
    if (!this.hasGrant(id) || this.queue.length >= 16) return;
    this.queue.push(event);
    if (!this.sending) void this.flush(id);
  }

  private async flush(id: string) {
    const active = this.grant;
    this.sending = true;
    try {
      while (this.queue.length && active === this.grant && this.hasGrant(id)) {
        const response = await this.post(
          "input",
          { id, token: active?.token, event: this.queue.shift() },
          { signal: AbortSignal.timeout(1800) },
        );
        if (!response.ok) {
          if (response.status === 400) continue;
          if (active === this.grant) this.handBack();
          return;
        }
      }
    } catch {
      if (active === this.grant) this.handBack();
    } finally {
      this.sending = false;
      if (this.grant && this.grant !== active && this.queue.length) void this.flush(this.grant.id);
    }
  }

  focusClosed(id: string) {
    if (this.view.mode === "focus" && this.view.ids[0] === id) this.setView("off", []);
  }

  close() {
    this.closed = true;
    this.handBack();
    window.clearTimeout(this.timer);
    window.clearTimeout(this.deadlineTimer);
    void this.post("view", { mode: "off", ids: [] }, { keepalive: true }).catch(() => {});
  }

  getThumbnail(node: CanvasNode) {
    const id = node.desktopId;
    const status = this.status(id);
    const frame = this.frames.get(id);
    const key = `${status}:${frame?.time}`;
    let thumbnail = this.thumbnails.get(id);
    if (thumbnail?.key === key) return thumbnail.canvas;
    if (!thumbnail) {
      const canvas = document.createElement("canvas");
      canvas.width = DISPLAY_WIDTH;
      canvas.height = DISPLAY_HEIGHT;
      thumbnail = { canvas, key };
      this.thumbnails.set(id, thumbnail);
    }
    thumbnail.key = key;
    const context = thumbnail.canvas.getContext("2d");
    if (!context) return;
    context.fillStyle = canvasColor.bg.canvas;
    context.fillRect(0, 0, DISPLAY_WIDTH, DISPLAY_HEIGHT);
    if (frame) {
      const imageHeight = DISPLAY_HEIGHT - 20;
      const scale = Math.min(DISPLAY_WIDTH / frame.image.width, imageHeight / frame.image.height);
      const width = frame.image.width * scale;
      const height = frame.image.height * scale;
      context.globalAlpha = status === DESKTOP_LIVE ? 1 : 0.35;
      context.drawImage(
        frame.image,
        (DISPLAY_WIDTH - width) / 2,
        (imageHeight - height) / 2,
        width,
        height,
      );
      context.globalAlpha = 1;
    }
    setCanvasFont(context, `500 13px ${CANVAS_FONT_FAMILY}`);
    context.fillStyle = canvasColor.text.secondary;
    context.fillText(status, 6, DISPLAY_HEIGHT - 5);
    return thumbnail.canvas;
  }
}

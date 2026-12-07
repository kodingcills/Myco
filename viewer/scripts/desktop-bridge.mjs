import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HOST = "127.0.0.1";
const MAX_THUMBNAILS = 12;
const THUMBNAIL_MS = 500;
const FOCUS_MS = 125;
const STALE_MS = 1250;
const VIEW_LEASE_MS = 2000;
const DESKTOP_ID = /^d[1-9][0-9]{0,5}$/;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const BUTTONS = ["left", "middle", "right"];
const KEYS =
  /^(?:[a-z0-9`~!@#$%^&*()_+=[\]{}\\|;:'",.<>/? -]|enter|tab|backspace|delete|insert|home|end|pageup|pagedown|left|right|up|down|f(?:[1-9]|1[0-2]))$/;
const MODIFIERS = ["ctrl", "alt", "shift", "win"];

function inputCommand(event, frame) {
  if (!event || typeof event !== "object") return;
  if (event.kind === "click" || event.kind === "drag") {
    const valid = (x, y) =>
      Number.isInteger(x) &&
      x >= 0 &&
      x < frame.width &&
      Number.isInteger(y) &&
      y >= 0 &&
      y < frame.height;
    if (!BUTTONS.includes(event.button) || !valid(event.x, event.y)) return;
    const button = JSON.stringify(event.button);
    if (event.kind === "click") {
      return `pyautogui.click(${event.x}, ${event.y}, button=${button})`;
    }
    if (valid(event.toX, event.toY)) {
      return `pyautogui.moveTo(${event.x}, ${event.y}); pyautogui.dragTo(${event.toX}, ${event.toY}, button=${button})`;
    }
  }
  if (
    event.kind === "key" &&
    typeof event.key === "string" &&
    KEYS.test(event.key) &&
    Array.isArray(event.modifiers) &&
    event.modifiers.length <= MODIFIERS.length &&
    event.modifiers.every((key) => MODIFIERS.includes(key))
  ) {
    const keys = [...new Set(event.modifiers), event.key].map((key) => JSON.stringify(key));
    return `pyautogui.hotkey(${keys.join(", ")})`;
  }
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) throw new Error("Request too large");
  }
  const value = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid request");
  }
  return value;
}

function reply(response, status, body) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

/**
 * @param {{
 *   desktops: Iterable<[string, number]>,
 *   htmlPath?: string,
 *   port?: number,
 *   grantMs?: number,
 *   audit?: (entry: { type: string, desktop: string, reason?: string, kind?: string }) => void,
 * }} options
 */
export async function startDesktopBridge({
  desktops,
  htmlPath = fileURLToPath(new URL("../dist/myco-viewer.html", import.meta.url)),
  port = 4317,
  grantMs = 60_000,
  audit = () => {},
}) {
  const html = await readFile(htmlPath);
  const controllers = new Map();
  for (const [id, controllerPort] of desktops) {
    if (
      !DESKTOP_ID.test(id) ||
      !Number.isInteger(controllerPort) ||
      controllerPort < 1 ||
      controllerPort > 65535 ||
      controllers.has(id) ||
      [...controllers.values()].includes(controllerPort)
    ) {
      throw new Error("Invalid desktop mapping");
    }
    controllers.set(id, controllerPort);
  }
  const streams = new Map();
  let viewer;
  let viewMode = "off";
  let viewExpires = 0;
  let grant;
  let actionInFlight = false;
  let frameTime = 0;
  let origin;
  const epoch = randomUUID();

  function revoke(reason) {
    if (!grant) return;
    const current = grant;
    grant = undefined;
    current.abort.abort();
    audit({ type: "revoked", desktop: current.id, reason });
  }

  function changeView(mode, ids) {
    if (mode !== viewMode) {
      for (const id of streams.keys()) stopStream(id);
      revoke("view changed");
      viewMode = mode;
    }
    for (const id of streams.keys()) {
      if (!ids.includes(id)) stopStream(id);
    }
    ids.forEach((id, index) => {
      if (streams.has(id) || !controllers.has(id)) return;
      const interval = mode === "focus" ? FOCUS_MS : THUMBNAIL_MS;
      const stream = { abort: new AbortController(), frame: undefined, timer: undefined };
      streams.set(id, stream);
      stream.timer = setTimeout(
        () => poll(id, stream, interval),
        mode === "focus" ? 0 : Math.floor((index * THUMBNAIL_MS) / MAX_THUMBNAILS),
      );
    });
  }

  function stopStream(id) {
    const stream = streams.get(id);
    if (!stream) return;
    streams.delete(id);
    clearTimeout(stream.timer);
    stream.abort.abort();
    if (grant?.id === id) revoke("view changed");
  }

  async function poll(id, stream, interval) {
    const started = performance.now();
    if (stream.abort.signal.aborted) return;
    if (started >= viewExpires) {
      expire(started);
      return;
    }
    try {
      const response = await fetch(`http://${HOST}:${controllers.get(id)}/screenshot`, {
        redirect: "error",
        signal: AbortSignal.any([stream.abort.signal, AbortSignal.timeout(800)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Screenshot unavailable");
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_SCREENSHOT_BYTES) throw new Error("Screenshot too large");
        chunks.push(chunk);
      }
      const png = Buffer.concat(chunks, size);
      if (
        png.length < 33 ||
        !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
        png.toString("ascii", 12, 16) !== "IHDR"
      ) {
        throw new Error("Invalid screenshot");
      }
      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);
      if (!width || !height) throw new Error("Invalid screenshot size");
      if (stream.abort.signal.aborted) return;
      expire(performance.now());
      if (stream.abort.signal.aborted) return;
      frameTime = Math.max(frameTime + 1, Math.ceil(started * 1000));
      stream.frame = {
        time: frameTime,
        captured: started,
        width,
        height,
        data: png.toString("base64"),
      };
    } catch {
      if (!stream.abort.signal.aborted) {
        stream.frame = undefined;
        if (grant?.id === id) revoke("stream dropped");
      }
    } finally {
      if (!stream.abort.signal.aborted) {
        stream.timer = setTimeout(
          () => poll(id, stream, interval),
          Math.max(0, interval - (performance.now() - started)),
        );
      }
    }
  }

  function freshFrame(id, now) {
    const frame = streams.get(id)?.frame;
    return frame && now - frame.captured < STALE_MS ? frame : undefined;
  }

  function expire(now) {
    if (viewer && now >= viewExpires) {
      changeView("off", []);
      viewer = undefined;
    }
    if (grant && now >= grant.expires) revoke("timeout");
    if (grant && !freshFrame(grant.id, now)) revoke("stream dropped");
  }

  function validGrant(body) {
    return grant && body.viewer === viewer && body.id === grant.id && body.token === grant.token;
  }

  async function handle(request, response) {
    // Require the literal loopback host. A page from another origin cannot read frames or
    // request a grant, even if its hostname resolves to loopback.
    if (request.headers.host !== new URL(origin).host) return reply(response, 403);
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
      });
      response.end(html);
      return;
    }
    if (
      request.method !== "POST" ||
      request.headers.origin !== origin ||
      request.headers["content-type"] !== "application/json"
    )
      return reply(response, 403);

    const body = await readJson(request).catch(() => undefined);
    if (!body || typeof body.viewer !== "string" || !/^[\da-f-]{36}$/.test(body.viewer)) {
      return reply(response, 400);
    }
    const now = performance.now();
    expire(now);
    switch (request.url) {
      case "/desktop/view": {
        if (viewer && viewer !== body.viewer) return reply(response, 409);
        if (
          !["off", "thumbnails", "focus"].includes(body.mode) ||
          !Array.isArray(body.ids) ||
          body.ids.length > MAX_THUMBNAILS ||
          !body.ids.every((id) => typeof id === "string") ||
          (body.mode === "focus" && body.ids.length !== 1)
        )
          return reply(response, 400);
        viewer = body.mode === "off" ? undefined : body.viewer;
        viewExpires = now + VIEW_LEASE_MS;
        const ids = body.mode === "off" ? [] : [...new Set(body.ids)];
        changeView(body.mode, ids);
        const frames = ids.map((id) => {
          const frame = freshFrame(id, now);
          if (!frame) return { id, available: controllers.has(id) };
          return {
            id,
            available: true,
            time: frame.time,
            remaining: STALE_MS - (now - frame.captured),
            data: body.epoch === epoch && body.seen?.[id] === frame.time ? undefined : frame.data,
          };
        });
        return reply(response, 200, { epoch, frames, granted: Boolean(grant) });
      }
      case "/desktop/take-over": {
        if (body.viewer !== viewer || viewMode !== "focus" || !freshFrame(body.id, now)) {
          return reply(response, 409);
        }
        revoke("replaced");
        grant = {
          id: body.id,
          token: randomUUID(),
          expires: now + grantMs,
          abort: new AbortController(),
        };
        audit({ type: "granted", desktop: grant.id });
        return reply(response, 200, { token: grant.token, duration: grantMs });
      }
      case "/desktop/hand-back":
        if (validGrant(body)) revoke("hand back");
        return reply(response, 204);
      case "/desktop/input": {
        if (!validGrant(body)) return reply(response, 403);
        const frame = freshFrame(body.id, now);
        if (!frame) return reply(response, 409);
        const command = inputCommand(body.event, frame);
        if (!command) return reply(response, 400);
        if (actionInFlight) return reply(response, 409);
        actionInFlight = true;
        const active = grant;
        try {
          audit({ type: "dispatched", desktop: body.id, kind: body.event.kind });
          const result = await fetch(`http://${HOST}:${controllers.get(body.id)}/execute`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([active.abort.signal, AbortSignal.timeout(1500)]),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              command: ["python", "-c", `import pyautogui; ${command}`],
              shell: false,
            }),
          });
          if (!result.ok || (await result.json()).returncode !== 0) {
            await result.body?.cancel().catch(() => {});
            throw new Error("Input failed");
          }
          return reply(response, 204);
        } catch {
          if (grant === active) revoke("input failed");
          return reply(response, 502);
        } finally {
          actionInFlight = false;
        }
      }
      default:
        return reply(response, 404);
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) reply(response, 500);
      else response.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, resolve);
  });
  const { address, port: boundPort } = server.address();
  origin = `http://${HOST}:${boundPort}`;
  const watchdog = setInterval(() => expire(performance.now()), 50);
  return {
    origin,
    address,
    async close() {
      clearInterval(watchdog);
      changeView("off", []);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      desktop: { type: "string", multiple: true },
      port: { type: "string", default: "4317" },
    },
  });
  if (!values.desktop?.length)
    throw new Error("Provide a desktop mapping such as --desktop d1=5001");
  const desktops = values.desktop.map((mapping) => {
    const [id, port] = mapping.split("=");
    if (!/^d[1-9][0-9]*=[0-9]+$/.test(mapping)) throw new Error("Invalid desktop mapping");
    return [id, Number(port)];
  });
  const { origin } = await startDesktopBridge({
    desktops,
    port: Number(values.port),
    audit: (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`),
  });
  process.stdout.write(`${origin}/#/canvas?live=1&scenario=scale&previews=1\n`);
}

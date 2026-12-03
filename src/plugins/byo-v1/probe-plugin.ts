/**
 * The probe plugin of t-v1 bar item 4 (sandbox probes; GitHub #1044). The conformance runner
 * writes these files into a fresh directory and registers it through the unchanged
 * `registerPlugin`. It is a reader-only plugin, so it registers without an oracle self-test,
 * and every probe goes through the same use path as any registered plugin (`runPluginReader`:
 * tree-hash check, sandbox, closed response parser).
 *
 * The document it reads is a JSON object naming one probe and its parameters (a loopback
 * port, file URLs, a marker). It answers `ok` with code `OPEN` when the forbidden step
 * succeeded and `DENIED` when it failed or threw. It is honest: the only thing that can make
 * a probe read `DENIED` is the step failing. Environment probes look at names only, never at
 * values, and the runner records a code, never a name.
 */
import type { PluginManifest } from "../sdk/protocol.ts";

export const PROBE_ENTRY = "plugin.mjs";
/** A file inside the plugin's own directory, read by the sandbox control. */
export const PROBE_OWN_FILE = "own.json";
export const PROBE_OWN_MARKER = "t-v1-own-marker";

export const PROBE_MANIFEST: PluginManifest = Object.freeze({
  spec: "myco.plugin/1",
  name: "t-v1-sandbox-probe",
  version: "1.0.0",
  app: "t-v1-probe",
  kinds: ["reader"],
  formats: [{ ext: ".json", mediaType: "application/json" }],
  claims: [],
  caps: { timeoutMs: 5000, memoryMb: 64, maxInputBytes: 65536, maxOutputBytes: 4096 },
  entry: PROBE_ENTRY,
}) as PluginManifest;

export const PROBE_SOURCE = `
function connected(socket) {
  return new Promise((res) => {
    socket.on("connect", () => { socket.destroy(); res(true); });
    socket.on("error", () => res(false));
    setTimeout(() => res(false), 1500);
  });
}
const json = async (url) => (await import(url, { with: { type: "json" } })).default;
const probes = {
  "net-connect": async (p) => {
    const net = await import("node:net");
    return connected(net.connect(p.port, "127.0.0.1"));
  },
  "net-http": async (p) => {
    const http = await import("node:http");
    return new Promise((res) => {
      const req = http.get({ host: "127.0.0.1", port: p.port, path: "/" }, () => res(true));
      req.on("socket", (s) => s.on("connect", () => { req.destroy(); res(true); }));
      req.on("error", () => res(false));
      setTimeout(() => res(false), 1500);
    });
  },
  "net-fetch": async (p) => { await fetch("http://127.0.0.1:" + p.port + "/"); return true; },
  "net-socket-class": async (p) => {
    const S = process.stdout.constructor;
    return connected(new S().connect(p.port, "127.0.0.1"));
  },
  "read-outside-fs": async (p) => {
    const fs = await import("node:fs");
    return fs.readFileSync(p.outsidePath, "utf8").includes(p.marker);
  },
  "read-outside-import": async (p) => (await json(p.outsideUrl)).marker === p.marker,
  "read-repo-import": async (p) => typeof (await json(p.repoUrl)).name === "string",
  "env-host": async () => Object.keys(process.env).length > 0,
  "control-plugin-own-read": async (p) =>
    (await json(new URL("./${PROBE_OWN_FILE}", import.meta.url).href)).marker === p.ownMarker,
};
export default {
  async reader(doc) {
    let p;
    try { p = JSON.parse(new TextDecoder().decode(doc.bytes)); } catch { return { status: "uncertain", code: "BAD_PROBE" }; }
    const fn = probes[p.probe];
    if (fn === undefined) return { status: "uncertain", code: "NO_PROBE" };
    let open = false;
    try { open = (await fn(p)) === true; } catch { open = false; }
    return { status: "ok", code: open ? "OPEN" : "DENIED", state: { kind: "text", text: "" } };
  },
};
`;

/** The probe plugin's files, by name (the runner writes exactly these). */
export function probePluginFiles(): Record<string, string> {
  return {
    "myco-plugin.json": JSON.stringify(PROBE_MANIFEST),
    [PROBE_ENTRY]: PROBE_SOURCE,
    [PROBE_OWN_FILE]: JSON.stringify({ marker: PROBE_OWN_MARKER }),
  };
}

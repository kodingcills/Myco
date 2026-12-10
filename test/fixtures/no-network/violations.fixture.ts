import dgram from "node:dgram";
import dns, { resolveMx } from "node:dns";
import { resolveTxt } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { expect, it } from "vitest";

// Every way a test could reach the network, each to its own target, so the
// parent test can see each one named in the failure. Every error is swallowed:
// the file must still fail (the setup's afterAll), because the request was made.

async function settle(start: () => Promise<unknown> | unknown): Promise<void> {
  try {
    await Promise.race([start(), new Promise((r) => setTimeout(r, 3000))]);
  } catch {
    // swallowed on purpose
  }
}

function socketSettles(s: net.Socket): Promise<void> {
  return new Promise((r) => {
    s.on("error", () => r());
    s.on("connect", () => {
      s.destroy();
      r();
    });
    setTimeout(() => {
      s.destroy();
      r();
    }, 3000);
  });
}

function requestSettles(req: http.ClientRequest): Promise<void> {
  return new Promise((r) => {
    req.on("error", () => r());
    req.on("response", () => r());
    setTimeout(() => {
      req.destroy();
      r();
    }, 3000);
  });
}

it("fetch", () => settle(() => fetch("https://fetch.invalid/")));
it("http.get", () => requestSettles(http.get("http://http-get.invalid/")));
it("https.request", () => {
  const req = https.request("https://https-request.invalid/");
  req.end();
  return requestSettles(req);
});
it("net.connect(port, host)", () => socketSettles(net.connect(9, "198.51.100.1")));
it("net.connect(options)", () => socketSettles(net.connect({ host: "198.51.100.2", port: 9 })));
it("new Socket().connect", () => socketSettles(new net.Socket().connect(9, "198.51.100.3")));
it("net.createConnection to IPv6", () => socketSettles(net.createConnection(9, "2001:db8::1")));
it("tls.connect", () => socketSettles(tls.connect(443, "tls.invalid")));
// Node connects over IPC only for a truthy `path`: an empty one next to a host is TCP.
it("net.connect(options) with an empty path", () =>
  socketSettles(net.connect({ host: "198.51.100.71", port: 9, path: "" })));
it("new Socket().connect(options) with an empty path", () =>
  socketSettles(new net.Socket().connect({ host: "198.51.100.72", port: 9, path: "" })));
it("tls.connect(options) with an empty path", () =>
  socketSettles(tls.connect({ host: "198.51.100.80", port: 443, path: "" })));
// Only net.connect's own normalised array is unwrapped by Node; any other array is the options.
it("new Socket().connect(array carrying host and port)", () =>
  socketSettles(
    new net.Socket().connect(
      Object.assign([{}], { host: "198.51.100.81", port: 9 }) as unknown as net.TcpNetConnectOpts,
    ),
  ));
// Node reads a first-argument string as a port whenever Number(s) >= 0, not only for digits.
// ("" is read as a port too, but Node then throws on it before any connect.)
for (const [port, host] of [
  ["0x1f90", "198.51.100.73"],
  ["80.0", "198.51.100.74"],
  [" 80", "198.51.100.76"],
  ["1e3", "198.51.100.78"],
  ["+9", "198.51.100.79"],
] as const)
  it(`new Socket().connect(${JSON.stringify(port)}, host)`, () =>
    socketSettles(new net.Socket().connect(port as unknown as number, host)));
it("dns.lookup", () => settle(() => new Promise((r) => dns.lookup("lookup.invalid", r))));
it("dns.promises.resolve4", () => settle(() => dns.promises.resolve4("resolve4.invalid")));
it("named import from node:dns/promises", () => settle(() => resolveTxt("esm.invalid")));
it("named import from node:dns", () =>
  settle(() => new Promise((r) => resolveMx("esm-dns.invalid", r))));
it("dns.Resolver", () =>
  settle(() => new Promise((r) => new dns.Resolver().resolve4("resolver.invalid", r))));
// resolveTlsa (Node 22.15+) on each of the four DNS entry points; skipped where absent.
type Tlsa = (host: string, ...rest: unknown[]) => unknown;
const tlsa = (o: object): Tlsa | undefined => (o as { resolveTlsa?: Tlsa }).resolveTlsa;
it("dns.resolveTlsa (callback, promises, both Resolvers)", async () => {
  const cb = tlsa(dns);
  if (cb) await settle(() => new Promise((r) => cb.call(dns, "tlsa-cb.invalid", r)));
  const pr = tlsa(dns.promises);
  if (pr) await settle(() => pr.call(dns.promises, "tlsa-promises.invalid"));
  const res = new dns.Resolver();
  const rcb = tlsa(res);
  if (rcb) await settle(() => new Promise((r) => rcb.call(res, "tlsa-resolver.invalid", r)));
  const pres = new dns.promises.Resolver();
  const rpr = tlsa(pres);
  if (rpr) await settle(() => rpr.call(pres, "tlsa-presolver.invalid"));
});
it("udp send", () =>
  settle(() => {
    const s = dgram.createSocket("udp4");
    try {
      s.send("x", 9, "198.51.100.4");
    } finally {
      s.close();
    }
  }));
it("udp connect", () =>
  settle(() => {
    const s = dgram.createSocket("udp4");
    try {
      s.connect(9, "198.51.100.5");
    } finally {
      s.close();
    }
  }));
it("WebSocket", () =>
  settle(
    () =>
      new Promise((r) => {
        const ws = new WebSocket("ws://websocket.invalid/");
        ws.onerror = r;
        ws.onopen = r;
      }),
  ));
it("every attempt was made", () => expect(true).toBe(true));

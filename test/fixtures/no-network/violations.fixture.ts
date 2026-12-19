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
it("dns.resolve4 on localhost (callback and promises)", async () => {
  await settle(() => new Promise((r) => dns.resolve4("localhost", r)));
  await settle(() => dns.promises.resolve4("localhost"));
  await settle(() => dns.promises.resolve4("promises-resolve4.localhost"));
});
it("dns.resolve6 on ::1", () => settle(() => dns.promises.resolve6("::1")));
it("dns.reverse on loopback (callback and promises)", async () => {
  await settle(() => new Promise((r) => dns.reverse("127.0.0.1", r)));
  await settle(() => dns.promises.reverse("127.0.0.1"));
  await settle(() => dns.promises.reverse("127.0.0.2"));
});
it("dns.Resolver and dns.promises.Resolver on local names after setServers", async () => {
  const res = new dns.Resolver();
  res.setServers(["1.1.1.1"]);
  await settle(() => new Promise((r) => res.resolve4("localhost", r)));
  await settle(() => new Promise((r) => res.resolve4("resolver-local.localhost", r)));
  await settle(() => new Promise((r) => res.reverse("127.0.0.3", r)));

  const pres = new dns.promises.Resolver();
  pres.setServers(["1.1.1.1"]);
  await settle(() => pres.resolve4("localhost"));
  await settle(() => pres.resolve4("presolver-local.localhost"));
  await settle(() => pres.reverse("127.0.0.4"));
});
it("caller-supplied lookup on localhost (net, Socket, createConnection, http, tls, https, dgram)", async () => {
  const lookupOne: net.LookupFunction = (_host, _opts, cb) => cb(null, "93.184.216.34", 4);
  const lookupAll: net.LookupFunction = (_host, _opts, cb) =>
    cb(null, [{ address: "1.1.1.1", family: 4 }]);
  const dgramLookup: dgram.SocketOptions["lookup"] = (_host, _opts, cb) =>
    cb(null, "93.184.216.34", 4);

  await socketSettles(
    net.connect({ host: "localhost", port: 9001, autoSelectFamily: false, lookup: lookupOne }),
  );
  await socketSettles(
    net.connect(
      Object.assign(
        {
          host: "localhost",
          port: 9002,
          autoSelectFamily: true,
          lookup: lookupAll,
        },
        { all: true },
      ),
    ),
  );
  await socketSettles(
    new net.Socket().connect({
      host: "localhost",
      port: 9003,
      autoSelectFamily: false,
      lookup: lookupOne,
    }),
  );
  await socketSettles(
    net.createConnection({
      host: "localhost",
      port: 9004,
      autoSelectFamily: false,
      lookup: lookupOne,
    }),
  );

  const httpReq = http.request({ host: "localhost", port: 9005, lookup: lookupOne });
  httpReq.end();
  await requestSettles(httpReq);

  await socketSettles(tls.connect({ host: "localhost", port: 9006, lookup: lookupOne }));

  const httpsReq = https.request({ host: "localhost", port: 9007, lookup: lookupOne });
  httpsReq.end();
  await requestSettles(httpsReq);

  await settle(
    () =>
      new Promise<void>((r) => {
        const s = dgram.createSocket({ type: "udp4", lookup: dgramLookup });
        const done = () => {
          s.close();
          r();
        };
        s.on("error", done);
        s.send("x", 9008, "localhost", done);
      }),
  );

  const lookupMixed: net.LookupFunction = (_host, _opts, cb) =>
    cb(null, [
      { address: "127.0.0.1", family: 4 },
      { address: "198.51.100.44", family: 4 },
    ]);
  await socketSettles(
    net.connect(
      Object.assign(
        { host: "localhost", port: 9009, autoSelectFamily: true, lookup: lookupMixed },
        { all: true },
      ),
    ),
  );

  const lookupThrows: net.LookupFunction = () => {
    throw new Error("boom");
  };
  await socketSettles(net.connect({ host: "localhost", port: 9010, lookup: lookupThrows }));

  const lookupBadIp: net.LookupFunction = (_host, _opts, cb) => cb(null, "not-an-ip.invalid", 4);
  await socketSettles(net.connect({ host: "localhost", port: 9011, lookup: lookupBadIp }));
});
it("every attempt was made", () => expect(true).toBe(true));

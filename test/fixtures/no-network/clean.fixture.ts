import dns from "node:dns";
import { mkdtempSync } from "node:fs";
import { createServer, get } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

// Local traffic the guard must allow: loopback by address and by name, and a Unix socket.

const server = createServer((_req, res) => res.end("ok"));
let port = 0;

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

it("fetch to 127.0.0.1", async () => {
  expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
});

it("http.get to localhost", async () => {
  const body = await new Promise<string>((resolve, reject) => {
    get(`http://localhost:${port}/`, (res) => {
      let s = "";
      res.on("data", (c) => {
        s += c;
      });
      res.on("end", () => resolve(s));
    }).on("error", reject);
  });
  expect(body).toBe("ok");
});

it("net.connect to 127.0.0.1", async () => {
  await new Promise<void>((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.destroy();
      resolve();
    });
    s.on("error", reject);
  });
});

it("dns.lookup localhost", async () => {
  const address = await new Promise<string>((resolve, reject) =>
    dns.lookup("localhost", (err, a) => (err ? reject(err) : resolve(a))),
  );
  expect(address).toMatch(/^(127\.|::1$)/);
  const promised = await dns.promises.lookup("localhost");
  expect(promised.address).toMatch(/^(127\.|::1$)/);
});

it("net.connect to localhost with lookup: undefined", async () => {
  await new Promise<void>((resolve, reject) => {
    const s = net.connect({ host: "localhost", port, lookup: undefined }, () => {
      s.destroy();
      resolve();
    });
    s.on("error", reject);
  });
});

it("net.connect to localhost with caller lookup returning loopback (single and all: true)", async () => {
  const single: net.LookupFunction = (_h, _o, cb) => cb(null, "127.0.0.1", 4);
  await new Promise<void>((resolve, reject) => {
    const s = net.connect(
      { host: "localhost", port, autoSelectFamily: false, lookup: single },
      () => {
        s.destroy();
        resolve();
      },
    );
    s.on("error", reject);
  });
  const allLoopback: net.LookupFunction = (_h, _o, cb) =>
    cb(null, [{ address: "127.0.0.1", family: 4 }]);
  await new Promise<void>((resolve, reject) => {
    const s = net.connect(
      Object.assign(
        { host: "localhost", port, autoSelectFamily: true, lookup: allLoopback },
        { all: true },
      ),
      () => {
        s.destroy();
        resolve();
      },
    );
    s.on("error", reject);
  });
});

it("a Unix socket", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "no-net-")), "s.sock");
  const unix = net.createServer((c) => c.end());
  await new Promise<void>((r) => unix.listen(path, r));
  await new Promise<void>((resolve, reject) => {
    const s = net.connect(path, () => {
      s.destroy();
      resolve();
    });
    s.on("error", reject);
  });
  await new Promise<void>((r) => unix.close(() => r()));
});

// Node connects over IPC whenever `path` is truthy (a host next to it is ignored), and reads
// a first-argument string as a path when Number(s) is not >= 0. Each must still reach the socket.
it("a Unix socket through every Socket#connect shape", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "no-net-")), "s.sock");
  const unix = net.createServer((c) => c.end());
  await new Promise<void>((r) => unix.listen(path, r));
  const reaches = (start: (s: net.Socket, done: () => void) => void): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const s = new net.Socket();
      s.on("error", reject);
      start(s, () => {
        s.destroy();
        resolve();
      });
    });
  await reaches((s, done) => s.connect(path, done));
  await reaches((s, done) => s.connect({ path }, done));
  await reaches((s, done) => s.connect({ path, host: "198.51.100.90", port: 9 }, done));
  await new Promise<void>((resolve, reject) => {
    const s = net.connect({ path, host: "198.51.100.91", port: 9 }, () => {
      s.destroy();
      resolve();
    });
    s.on("error", reject);
  });
  await new Promise<void>((r) => unix.close(() => r()));
});

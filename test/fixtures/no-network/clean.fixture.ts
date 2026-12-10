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

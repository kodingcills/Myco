/**
 * Security guard for docs/handoff/security.md (T1/T6, #1254):
 * "The operator endpoint binds `127.0.0.1` on the host and has no option to bind anything else."
 *
 * `test/handoff/boundary.test.ts` asserts `server.url`, which `startOperatorServer` builds from
 * a string literal regardless of the socket's actual bind address. This file pins:
 *  1. The real OS socket address (`server.address()`) is `{ address: "127.0.0.1", family: "IPv4" }`
 *     and matches `server.port`, with exactly one TCP listener opened and `[::1]` refusing connects.
 *  2. The host argument passed to `net.Server.prototype.listen` is literally `"127.0.0.1"` (never
 *     omitted, never `"localhost"` which can resolve to `::1` or another interface, never wildcard).
 *  3. Cast-in host/bind options and environment variables cannot change the bind address.
 *  4. The `StartOperatorServerOptions` interface and `startOperatorServer` signature expose no
 *     bind/host option, `src/handoff/operator-server.ts` does not read `process` / `node:process`,
 *     and `operator-server.ts` holds the sole server/listener under `src/handoff/`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import net, { type AddressInfo } from "node:net";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HandoffBroker } from "../../src/handoff/broker.ts";
import {
  newOperatorToken,
  OPERATOR_BASE,
  type OperatorServer,
  type StartOperatorServerOptions,
  startOperatorServer,
} from "../../src/handoff/operator-server.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const HANDOFF_DIR = join(ROOT, "src", "handoff");
const OPERATOR_SERVER_FILE = join(HANDOFF_DIR, "operator-server.ts");

interface CapturedListen {
  readonly server: net.Server;
  readonly args: readonly unknown[];
}

const openServers: OperatorServer[] = [];
const activeRestores: (() => void)[] = [];

afterEach(async () => {
  while (activeRestores.length > 0) activeRestores.pop()?.();
  while (openServers.length > 0) await openServers.pop()?.close();
});

function newBroker(): HandoffBroker {
  return new HandoffBroker({ runId: "run-bind-guard", taskId: "df-s01", timeoutMs: 60_000 });
}

/** Spy on `net.Server.prototype.listen` while letting the real OS listen execute. */
function captureListens(): CapturedListen[] {
  const listens: CapturedListen[] = [];
  const orig = net.Server.prototype.listen;
  const spy = vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (
    this: net.Server,
    ...args: unknown[]
  ) {
    listens.push({ server: this, args });
    return (orig as (...a: unknown[]) => net.Server).apply(this, args);
  });
  activeRestores.push(() => spy.mockRestore());
  return listens;
}

/**
 * Extract the explicit TCP host argument passed to `net.Server.prototype.listen`.
 * Returns `undefined` when host is omitted, non-string, or when listening on IPC/fd/handle.
 */
function extractListenHost(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (first !== null && typeof first === "object") {
    const o = first as Record<string, unknown>;
    if ("path" in o || "fd" in o || "handle" in o) return undefined;
    return typeof o.host === "string" ? o.host : undefined;
  }
  if (typeof first === "string" && !(Number(first) >= 0)) return undefined;
  return typeof args[1] === "string" ? args[1] : undefined;
}

/** Probe whether a TCP connect to `host:port` is refused (returns true on error, false if connected). */
function tcpConnectRefused(host: string, port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host, port });
    const done = (refused: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolvePromise(refused);
    };
    socket.setTimeout(2_000, () => done(true));
    socket.once("connect", () => done(false));
    socket.once("error", () => done(true));
  });
}

function httpGetStatus(port: number): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: `${OPERATOR_BASE}/pending`,
        headers: { host: `127.0.0.1:${port}` },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolvePromise(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function assertPinnedToLoopbackV4(
  listens: readonly CapturedListen[],
  started: OperatorServer,
): void {
  expect(listens).toHaveLength(1);
  const captured = listens[0];
  expect(captured).toBeDefined();
  if (!captured) return;

  expect(captured.server.listening).toBe(true);

  const addr = captured.server.address();
  expect(addr).not.toBeNull();
  expect(typeof addr).toBe("object");
  const info = addr as AddressInfo;
  expect(info.address).toBe("127.0.0.1");
  expect(info.family).toBe("IPv4");
  expect(info.port).toBe(started.port);
  expect(extractListenHost(captured.args)).toBe("127.0.0.1");
  expect(started.port).toBeGreaterThan(0);
  expect(started.url).toBe(`http://127.0.0.1:${started.port}`);
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(p)) out.push(p);
  }
  return out;
}

/** Collect any reference to `process` or `node:process` in a TypeScript source string. */
function processReferences(source: string, fileName = "x.ts"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const isProcessSpec = (s: string) => s === "process" || s === "node:process";
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
        if (isProcessSpec(n.moduleSpecifier.text)) hits.push(`import:${n.moduleSpecifier.text}`);
      }
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      if (isProcessSpec(n.text)) hits.push(`string:${n.text}`);
    } else if (ts.isIdentifier(n) && n.text === "process") {
      const parent = n.parent;
      const isNonGlobalProp =
        ts.isPropertyAccessExpression(parent) &&
        parent.name === n &&
        !(ts.isIdentifier(parent.expression) && parent.expression.text === "globalThis");
      const isObjectPropKey = ts.isPropertyAssignment(parent) && parent.name === n;
      if (!isNonGlobalProp && !isObjectPropKey) hits.push("identifier:process");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/** Collect every server-creation or `.listen(...)` call in a TypeScript source string. */
function listenerCalls(source: string, fileName = "x.ts"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const SERVER_FACTORIES = new Set(["createServer", "createSecureServer", "createSocket"]);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isIdentifier(callee) && SERVER_FACTORIES.has(callee.text)) {
        hits.push(callee.text);
      } else if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        if (name === "listen" || SERVER_FACTORIES.has(name)) hits.push(`.${name}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/** Inspect `StartOperatorServerOptions` and `startOperatorServer` declarations in source. */
function inspectStartOperatorApi(
  source: string,
  fileName = "operator-server.ts",
): {
  optionKeys: string[] | null;
  optionHasHeritage: boolean;
  optionHasIndexSig: boolean;
  startParamCount: number | null;
} {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  let optionKeys: string[] | null = null;
  let optionHasHeritage = false;
  let optionHasIndexSig = false;
  let startParamCount: number | null = null;

  const visit = (n: ts.Node): void => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === "StartOperatorServerOptions") {
      optionHasHeritage = Boolean(n.heritageClauses && n.heritageClauses.length > 0);
      optionKeys = [];
      for (const m of n.members) {
        if (ts.isIndexSignatureDeclaration(m)) {
          optionHasIndexSig = true;
        } else if (ts.isPropertySignature(m) && m.name) {
          if (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) optionKeys.push(m.name.text);
          else optionHasIndexSig = true;
        } else {
          optionHasIndexSig = true;
        }
      }
    } else if (ts.isFunctionDeclaration(n) && n.name?.text === "startOperatorServer") {
      startParamCount = n.parameters.length;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { optionKeys, optionHasHeritage, optionHasIndexSig, startParamCount };
}

describe("handoff operator endpoint bind guard (docs/handoff/security.md, #1254)", () => {
  it("binds the real OS socket to 127.0.0.1 IPv4 with an explicit host and refuses [::1]", async () => {
    const tcpServersBefore = process
      .getActiveResourcesInfo()
      .filter((k) => k === "TCPServerWrap").length;
    const listens = captureListens();
    const started = await startOperatorServer({
      channel: newBroker().operatorChannel(),
      token: newOperatorToken(),
    });
    openServers.push(started);

    const tcpServersAfter = process
      .getActiveResourcesInfo()
      .filter((k) => k === "TCPServerWrap").length;
    expect(tcpServersAfter).toBe(tcpServersBefore + 1);

    assertPinnedToLoopbackV4(listens, started);
    // Live socket answers on 127.0.0.1 (401 without bearer token) and refuses IPv6 loopback.
    expect(await httpGetStatus(started.port)).toBe(401);
    expect(await tcpConnectRefused("::1", started.port)).toBe(true);
  });

  it("binds 127.0.0.1 IPv4 when port: 0 is explicitly supplied", async () => {
    const listens = captureListens();
    const started = await startOperatorServer({
      channel: newBroker().operatorChannel(),
      token: newOperatorToken(),
      port: 0,
    });
    openServers.push(started);

    assertPinnedToLoopbackV4(listens, started);
  });

  it("ignores cast-in host/bind option fields and still binds 127.0.0.1 IPv4", async () => {
    const listens = captureListens();
    const poisoned = {
      channel: newBroker().operatorChannel(),
      token: newOperatorToken(),
      host: "0.0.0.0",
      hostname: "0.0.0.0",
      bind: "0.0.0.0",
      bindHost: "0.0.0.0",
      address: "0.0.0.0",
      listenHost: "0.0.0.0",
      listenAddress: "0.0.0.0",
      interface: "0.0.0.0",
      allowNonLoopback: true,
    } as StartOperatorServerOptions;
    const started = await startOperatorServer(poisoned);
    openServers.push(started);

    assertPinnedToLoopbackV4(listens, started);
  });

  it("ignores host/bind environment variables and still binds 127.0.0.1 IPv4", async () => {
    const vars = [
      "HOST",
      "HOSTNAME",
      "BIND_HOST",
      "LISTEN_HOST",
      "MYCO_HOST",
      "MYCO_BIND_HOST",
      "MYCO_HANDOFF_HOST",
      "MYCO_OPERATOR_HOST",
      "MYCO_OPERATOR_BIND",
    ] as const;

    for (const candidate of ["0.0.0.0", "::", "localhost"]) {
      const saved = new Map<string, string | undefined>();
      for (const name of vars) {
        saved.set(name, process.env[name]);
        process.env[name] = candidate;
      }
      try {
        const listens = captureListens();
        const started = await startOperatorServer({
          channel: newBroker().operatorChannel(),
          token: newOperatorToken(),
        });
        openServers.push(started);
        assertPinnedToLoopbackV4(listens, started);
        await started.close();
        openServers.pop();
      } finally {
        for (const [name, prev] of saved) {
          if (prev === undefined) delete process.env[name];
          else process.env[name] = prev;
        }
      }
    }
  });

  it("StartOperatorServerOptions and startOperatorServer expose no bind/host option", () => {
    // Compile-time pin: adding any new key to StartOperatorServerOptions fails `pnpm typecheck`.
    type AllowedKeys = "channel" | "token" | "allowedOrigins" | "port";
    type ExtraKeys = Exclude<keyof StartOperatorServerOptions, AllowedKeys>;
    const noExtraOptionKeys: ExtraKeys extends never ? true : never = true;
    expect(noExtraOptionKeys).toBe(true);

    const source = readFileSync(OPERATOR_SERVER_FILE, "utf8");
    const api = inspectStartOperatorApi(source);
    expect(api.optionHasHeritage).toBe(false);
    expect(api.optionHasIndexSig).toBe(false);
    expect(api.optionKeys?.slice().sort()).toEqual(["allowedOrigins", "channel", "port", "token"]);
    expect(api.startParamCount).toBe(1);
  });

  it("src/handoff/operator-server.ts reads no environment variables (no process reference)", () => {
    const source = readFileSync(OPERATOR_SERVER_FILE, "utf8");
    expect(processReferences(source, OPERATOR_SERVER_FILE)).toEqual([]);
  });

  it("src/handoff/ has exactly one server creation and one listen call, both in operator-server.ts", () => {
    const found: string[] = [];
    for (const file of tsFiles(HANDOFF_DIR)) {
      const rel = relative(HANDOFF_DIR, file);
      for (const call of listenerCalls(readFileSync(file, "utf8"), file)) {
        found.push(`${rel}: ${call}`);
      }
    }
    expect(found.sort()).toEqual([
      "operator-server.ts: .listen",
      "operator-server.ts: createServer",
    ]);
  });

  it("helper bite checks: listen host extraction and process/listener scans catch every shape", () => {
    expect(extractListenHost([0, "127.0.0.1", () => {}])).toBe("127.0.0.1");
    expect(extractListenHost([{ port: 0, host: "127.0.0.1" }, () => {}])).toBe("127.0.0.1");
    expect(extractListenHost([0, "0.0.0.0", () => {}])).toBe("0.0.0.0");
    expect(extractListenHost([0, "::", () => {}])).toBe("::");
    expect(extractListenHost([0, "::1", () => {}])).toBe("::1");
    expect(extractListenHost([0, "localhost", () => {}])).toBe("localhost");
    expect(extractListenHost([0, () => {}])).toBeUndefined();
    expect(extractListenHost([0, undefined, () => {}])).toBeUndefined();
    expect(extractListenHost([{ port: 0 }, () => {}])).toBeUndefined();
    expect(extractListenHost([{ path: "/tmp/s.sock", host: "127.0.0.1" }])).toBeUndefined();
    expect(extractListenHost(["/tmp/s.sock", () => {}])).toBeUndefined();

    expect(processReferences("const h = process.env.HOST;")).not.toEqual([]);
    expect(processReferences('import { env } from "node:process";')).not.toEqual([]);
    expect(processReferences("const h = globalThis.process.env.X;")).not.toEqual([]);
    expect(processReferences('const h = globalThis["process"].env.X;')).not.toEqual([]);
    expect(processReferences("const x = { process: 1 }; const y = x.process;")).toEqual([]);

    expect(listenerCalls("createServer().listen(0, '0.0.0.0');")).toEqual([
      ".listen",
      "createServer",
    ]);
  });
});

import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { afterAll } from "vitest";

/**
 * Tests use fakes: no network, no live model, no paid API (CLAUDE.md §7).
 *
 * In every test process, a TCP, TLS, HTTP, `fetch`, UDP or DNS request to a host
 * that is not this machine is refused with `ERR_MYCO_NO_NETWORK`, and the test
 * file that made it fails, even when its code catches the error. Loopback names
 * and addresses, this machine's own interface addresses and IPC (Unix socket,
 * named pipe) connects are allowed, so local servers keep working. A connect is
 * IPC exactly when Node makes it one: a truthy `path` option, or a first argument
 * that is a string Node does not read as a port (`Number(s) >= 0` is false); see
 * `connectTarget`. This machine's host name is not local: a connection to it by
 * name is refused.
 *
 * Not covered: processes a test spawns (their own runtime is not patched),
 * worker threads, code that opens a socket without `net.Socket#connect`,
 * `dgram` or `dns` (native code, a `process.binding` handle), vitest
 * `globalSetup` files (they run before this setup), the Playwright e2e files
 * (not vitest), DNS `resolve*` and `reverse` calls on local names (they always
 * query the configured name server, which is normally another host; only
 * `lookup*` reads the hosts file), and a connect whose caller-supplied `lookup`
 * option returns a remote address (the guard decides from `options.host`).
 */

const NO_NETWORK = "ERR_MYCO_NO_NETWORK";
const STATE = Symbol.for("myco.test.no-network");

interface GuardState {
  attempts: string[];
}

const LOCAL_NAMES = new Set(["localhost", "localhost.", "0.0.0.0", "::", "::1"]);

function localAddresses(): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) out.add(a.address.toLowerCase());
  return out;
}

export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (LOCAL_NAMES.has(h) || h.endsWith(".localhost")) return true;
  const v4 = h.startsWith("::ffff:") ? h.slice(7) : h;
  if (net.isIPv4(v4) && v4.startsWith("127.")) return true;
  return localAddresses().has(h);
}

function refusal(what: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `no network in tests (CLAUDE.md §7, test/setup/no-network.ts): ${what}`,
  );
  err.code = NO_NETWORK;
  return err;
}

function state(): GuardState {
  const g = globalThis as { [STATE]?: GuardState };
  g[STATE] ??= { attempts: [] };
  return g[STATE];
}

function record(what: string): NodeJS.ErrnoException {
  state().attempts.push(what);
  return refusal(what);
}

/**
 * Node's private `normalizedArgsSymbol`, read off an array its own `net._normalizeArgs`
 * returns (lib/net.js exports it; Node's tls.js uses it). Without it (a Node that stops
 * exporting it), every array is taken as normalised, as before.
 */
const NORMALIZED: symbol | undefined = (() => {
  const normalize = (net as { _normalizeArgs?: (a: unknown[]) => object })._normalizeArgs;
  return typeof normalize === "function"
    ? Object.getOwnPropertySymbols(normalize([]))[0]
    : undefined;
})();

function isNormalized(a: unknown[]): boolean {
  return NORMALIZED === undefined || Reflect.get(a, NORMALIZED) === true;
}

/**
 * Where a `Socket#connect` call is going: a host, or an IPC path. Decided as Node's
 * lib/net.js decides it, so no call Node sends over TCP is taken for IPC:
 * - `normalizeArgs`: an object first argument is the options; a string is a pipe path only
 *   when `isPipeName` holds (`Number(s) >= 0` is false); anything else is the port, with
 *   `args[1]` as the host when it is a string.
 * - `Socket.prototype.connect`: `const pipe = !!path`, so only a truthy `path` is IPC.
 * - `lookupAndConnect`: an empty or missing host is `localhost`.
 * - `Socket.prototype.connect` unwraps an array only when it carries `normalizedArgsSymbol`
 *   (net.connect's own `[options, cb]`); any other array is itself the options object.
 */
function connectTarget(args: unknown[]): { host: string; port: string } | { path: unknown } {
  let first = args[0];
  if (Array.isArray(first) && isNormalized(first)) first = first[0];
  if (first !== null && typeof first === "object") {
    const o = first as { host?: unknown; port?: unknown; path?: unknown };
    if (o.path) return { path: o.path };
    return { host: o.host ? String(o.host) : "localhost", port: String(o.port) };
  }
  if (typeof first === "string" && !(Number(first) >= 0)) return { path: first };
  const host = typeof args[1] === "string" && args[1] !== "" ? args[1] : "localhost";
  return { host, port: String(first) };
}

function lastFunction(args: unknown[]): ((...a: unknown[]) => void) | undefined {
  const f = args.at(-1);
  return typeof f === "function" ? (f as (...a: unknown[]) => void) : undefined;
}

/**
 * Every query method `target` has, own or inherited: `lookup*`, `resolve*` and `reverse`.
 * Found at run time, so a method this Node version adds (`resolveTlsa`, ...) is wrapped
 * too, with no list to keep up to date.
 */
function dnsMethods(target: object): string[] {
  const names = new Set<string>();
  for (let o: object | null = target; o !== null && o !== Object.prototype; ) {
    for (const n of Object.getOwnPropertyNames(o))
      if (/^(lookup|resolve|reverse)/.test(n)) names.add(n);
    o = Object.getPrototypeOf(o) as object | null;
  }
  return [...names];
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown;

function wrapDns(target: Record<string, unknown>, promises: boolean): void {
  for (const name of dnsMethods(target)) {
    const original = target[name];
    if (typeof original !== "function") continue;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const host = typeof args[0] === "string" ? args[0] : "";
      if (isLocalHost(host)) return (original as AnyFn).apply(this, args);
      const err = record(`dns.${name}(${host})`);
      if (promises) return Promise.reject(err);
      const cb = lastFunction(args);
      if (cb === undefined) throw err;
      process.nextTick(() => cb(err));
      return undefined;
    };
    target[name] = wrapped;
  }
}

function install(): void {
  const connect = net.Socket.prototype.connect as AnyFn;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const t = connectTarget(args);
    if ("path" in t || isLocalHost(t.host)) return connect.apply(this, args) as net.Socket;
    const err = record(`connect ${t.host}:${t.port}`);
    process.nextTick(() => this.destroy(err));
    return this;
  } as typeof net.Socket.prototype.connect;

  const send = dgram.Socket.prototype.send as AnyFn;
  dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: unknown[]) {
    const host = args.slice(1).find((a): a is string => typeof a === "string");
    if (host !== undefined && !isLocalHost(host)) throw record(`udp send ${host}`);
    return send.apply(this, args);
  } as typeof dgram.Socket.prototype.send;
  const udpConnect = dgram.Socket.prototype.connect as AnyFn;
  dgram.Socket.prototype.connect = function (this: dgram.Socket, ...args: unknown[]) {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    if (!isLocalHost(host)) throw record(`udp connect ${host}`);
    return udpConnect.apply(this, args);
  } as typeof dgram.Socket.prototype.connect;

  wrapDns(dns as unknown as Record<string, unknown>, false);
  wrapDns(dns.promises as unknown as Record<string, unknown>, true);
  wrapDns(dns.Resolver.prototype as unknown as Record<string, unknown>, false);
  wrapDns(dns.promises.Resolver.prototype as unknown as Record<string, unknown>, true);
  syncBuiltinESMExports();
}

const INSTALLED = Symbol.for("myco.test.no-network.installed");
const g = globalThis as { [INSTALLED]?: true };
if (g[INSTALLED] !== true) {
  install();
  g[INSTALLED] = true;
}
// One file at a time runs in a worker: start this file with an empty record.
state().attempts = [];

afterAll(() => {
  const attempts = state().attempts;
  state().attempts = [];
  if (attempts.length > 0)
    throw refusal(
      `${attempts.length} network request(s) in this file: ${[...new Set(attempts)].join(", ")}`,
    );
});

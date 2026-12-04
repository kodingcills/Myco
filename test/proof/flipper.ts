/**
 * Drives `link-flipper.mjs`: a separate process that changes one directory entry in a tight
 * loop, for the #851 tests that race the proof CLI against a REAL concurrent writer (not a
 * mocked call order). Local files only, no network.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "link-flipper.mjs");

export type FlipMode = "absent" | "elsewhere" | "file" | "dir";

export interface Flipper {
  /** Stop the flipper, wait for it to exit, and return how many flips it made. */
  stop(): Promise<number>;
}

/**
 * Start flipping `link` (`mode`: `link -> a` alternating with no entry, `link -> b`, a plain
 * file with `b`'s bytes, or the directory `b` renamed into place and back), each state held for
 * a random time in [0, `dwellMs`] ms. Resolves
 * once the first flip is done. `stopFile` must not exist yet.
 */
export function startFlipper(
  link: string,
  mode: FlipMode,
  a: string,
  b: string,
  stopFile: string,
  dwellMs = 0,
): Promise<Flipper> {
  const child = spawn(process.execPath, [SCRIPT, link, mode, a, b, stopFile, String(dwellMs)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString();
  });
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString();
  });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  const stop = async (): Promise<number> => {
    writeFileSync(stopFile, "stop\n");
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const code = await exited;
    clearTimeout(timer);
    const m = /flips (\d+)/.exec(out);
    if (code !== 0 || m === null) throw new Error(`flipper failed (${code}): ${err}`);
    return Number(m[1]);
  };
  return new Promise((resolve, reject) => {
    const onData = () => {
      if (!out.includes("ready\n")) return;
      child.stdout.off("data", onData);
      resolve({ stop });
    };
    child.stdout.on("data", onData);
    void exited.then((code) => reject(new Error(`flipper exited early (${code}): ${err}`)));
  });
}

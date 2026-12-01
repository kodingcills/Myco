/**
 * #1007: the D3 disk watcher (`watchDisk`, test/plugins/helpers.ts) must deliver its report, and
 * a missing or partial report must fail loudly instead of reading as `undefined` sizes.
 *
 * The CI flake: `maxSize` came back `undefined` (job 142041656946). `watchDisk` waited for the
 * watcher's "exit" event and then parsed its stdout. While the synchronous sandbox call blocks
 * the test's event loop, every child it spawns and reaps leaves a SIGCHLD queued for that loop.
 * libuv handles a signal at the end of a poll batch and reaps every exited child then, so a
 * watcher that writes its report and exits while an earlier callback of that batch runs is
 * reported exited before its stdout is read. Under CI load the batch is slow for many reasons;
 * the test below makes it slow on purpose.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupPlugins, tempDir, watchDisk, watcherReport } from "./helpers.ts";

afterEach(cleanupPlugins);

const busy = (ms: number) => {
  const t = Date.now() + ms;
  while (Date.now() < t) {}
};

describe("#1007: the disk watcher's report is read even when the watcher is reaped first", () => {
  it("a watcher reaped in the same poll batch as a stale SIGCHLD still reports", async () => {
    const dir = tempDir("myco-plugin-1007-");
    const go = join(dir, "go");
    const wrote = join(dir, "wrote");
    // A second child whose output this loop reads in the batch that also handles the stale
    // SIGCHLD; its slow callback is the window in which the watcher writes its report and exits.
    const noise = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs");
process.stdout.write("a");
const poll = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(go)})) return;
  clearInterval(poll);
  process.stdout.write("b", () => fs.writeFileSync(${JSON.stringify(wrote)}, ""));
}, 2);
setTimeout(() => {}, 20000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let noiseOut = "";
    let slow = false;
    noise.stdout?.on("data", (d) => {
      noiseOut += d.toString("utf8");
      if (slow) {
        slow = false;
        busy(1000); // the watcher sees its stop file, writes its report and exits meanwhile
      }
    });
    try {
      await new Promise<void>((r) => {
        const t = setInterval(() => {
          if (noiseOut.includes("a")) {
            clearInterval(t);
            r();
          }
        }, 5);
      });
      slow = true;
      const w = await watchDisk(() => {
        // The synchronous call: the second child's output arrives while this loop is blocked,
        // and a child spawned and reaped here leaves a SIGCHLD queued for it.
        writeFileSync(go, "");
        const deadline = Date.now() + 15000;
        while (!existsSync(wrote) && Date.now() < deadline) busy(2);
        spawnSync(process.execPath, ["-e", ""]);
        return existsSync(wrote);
      });
      expect(w.result).toBe(true); // the window really was set up
      expect(noiseOut).toBe("ab");
      expect(w).toMatchObject({ maxSize: 0, maxAlloc: 0, seen: 0 });
    } finally {
      noise.kill();
    }
  }, 30_000);
});

describe("#1007: a missing or partial watcher report fails with a clear message", () => {
  it("a well-formed report is returned as numbers (control)", () => {
    expect(watcherReport('ready\n{"maxSize":4608,"maxAlloc":8192,"seen":3}\n', 0, null)).toEqual({
      maxSize: 4608,
      maxAlloc: 8192,
      seen: 3,
    });
  });

  it("no report line: the watcher took no sample of the disk", () => {
    expect(() => watcherReport("ready\n", 0, null)).toThrow(
      'disk watcher: no report, so no sample of the disk (exit code 0, signal null, stdout "ready\\n")',
    );
    expect(() => watcherReport("ready\n", null, "SIGKILL")).toThrow(/signal SIGKILL/);
    expect(() => watcherReport("", null, "SIGKILL")).toThrow(/no report/);
  });

  it("a report without a size never reads as undefined", () => {
    expect(() => watcherReport("ready\n{}\n", 0, null)).toThrow(/report has no maxSize/);
    expect(() => watcherReport('ready\n{"maxSize":1,"seen":1}\n', 0, null)).toThrow(
      /report has no maxAlloc/,
    );
    expect(() => watcherReport('ready\n{"maxSize":1,"maxAlloc":1}\n', 0, null)).toThrow(
      /report has no seen/,
    );
    expect(() => watcherReport('ready\n{"maxSize":"1","maxAlloc":1,"seen":1}\n', 0, null)).toThrow(
      /report has no maxSize/,
    );
    expect(() => watcherReport('ready\n{"maxSize":-1,"maxAlloc":1,"seen":1}\n', 0, null)).toThrow(
      /report has no maxSize/,
    );
  });

  it("a truncated report is malformed, not empty", () => {
    expect(() => watcherReport('ready\n{"maxSize":1,"maxAl', null, "SIGKILL")).toThrow(
      /malformed report/,
    );
  });
});

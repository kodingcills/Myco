/**
 * #604 N4 (and #606 S3's "fsync the end line before the back-off"): every line the pilot's
 * progress ledger appends is fsynced before the append returns, after its bytes are written.
 * `node:fs` is wrapped (pass-through spies) so the test sees each fsync and what the file held
 * at that moment. When an append creates the file, its directory is fsynced too (#890 round 1,
 * N-2), so a power loss right after the header cannot lose the file itself.
 *
 * This file imports the ledger only (#890 round 2, B2): the runner's "end line on disk before the
 * back-off" case is in `transient-durability.test.ts`; that every append is fsynced before it
 * returns is pinned here.
 */
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fsyncs: { path: string; text: string }[] = [];
const fdPaths = new Map<number, string>();
/** A directory's fsync is recorded with this text (a directory has no file text). */
const DIR = "<directory>";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const openSync = vi.fn((...args: Parameters<typeof fs.openSync>) => {
    const fd = fs.openSync(...args);
    fdPaths.set(fd, String(args[0]));
    return fd;
  });
  const fsyncSync = vi.fn((fd: number) => {
    const path = fdPaths.get(fd) ?? "?";
    const text = fs.statSync(path).isDirectory() ? DIR : fs.readFileSync(path, "utf8");
    fsyncs.push({ path, text });
    return fs.fsyncSync(fd);
  });
  return { ...fs, default: { ...fs, openSync, fsyncSync }, openSync, fsyncSync };
});

const { AttemptLedger, loadLedger } = await import("../../src/pilot/ledger.ts");

const tmp = () => realFs.mkdtempSync(join(tmpdir(), "myco-ledger-fsync-"));
/** The fsyncs of the progress file itself (not of its directory). */
const fileSyncs = (path: string) => fsyncs.filter((f) => f.path === path);

beforeEach(() => {
  fsyncs.length = 0;
});

describe("#604 N4: every ledger line is fsynced after it is written", () => {
  it("header, start, end and transient-reopen: one fsync each, with the line already in the file", () => {
    const path = join(tmp(), "pilot-progress.jsonl");
    const ledger = new AttemptLedger(path, false);
    const steps: (() => void)[] = [
      () => ledger.header({ configSha256: "0".repeat(64), simulated: false, plannerModelId: "m" }),
      () =>
        ledger.start({
          taskId: "t",
          attempt: 1,
          trialKey: "k-a1",
          runId: "k-a1",
          supersedes: null,
        }),
      () =>
        ledger.end({
          trialKey: "k-a1",
          outcome: "harness-fault",
          harnessClass: "rate-limit",
          recovered: false,
          armRow: null,
          cost: null,
          faultMessage: "API Error: 429",
        }),
      () =>
        ledger.transientReopen({ taskId: "t", afterAttempt: 1, leadDecision: "d", operator: "o" }),
    ];
    for (const [i, step] of steps.entries()) {
      step();
      expect(fileSyncs(path)).toHaveLength(i + 1);
      const synced = fileSyncs(path)[i] as { path: string; text: string };
      expect(synced.path).toBe(path);
      // At fsync time the file already ends with this step's complete line.
      expect(synced.text).toBe(realFs.readFileSync(path, "utf8"));
      expect(synced.text.endsWith("\n")).toBe(true);
      expect(synced.text.trimEnd().split("\n")).toHaveLength(i + 1);
    }
    expect(loadLedger(path).reopens.get("t")).toBe(1);
  });

  it("closing a torn last line fsyncs the marker and then the new line", () => {
    const path = join(tmp(), "pilot-progress.jsonl");
    realFs.writeFileSync(
      path,
      '{"schema":"myco.pilot.header/1","configSha256":"0","simulated":false,"plannerModelId":"m"}\n{"sch',
    );
    new AttemptLedger(path, true).start({
      taskId: "t",
      attempt: 1,
      trialKey: "k-a1",
      runId: "k-a1",
      supersedes: null,
    });
    // The file already existed, so its directory is not fsynced again.
    expect(fsyncs).toHaveLength(2);
    expect(fsyncs[0]?.text.endsWith('"event":"torn-previous-line"')).toBe(false);
    expect(fsyncs[0]?.text).toMatch(/\{"sch\n\{[^\n]*"torn-previous-line"[^\n]*\}\n$/);
    expect(fsyncs[1]?.text).toBe(realFs.readFileSync(path, "utf8"));
  });

  it("#890 N-2: the append that creates the file fsyncs the file, then its directory, once", () => {
    const path = join(tmp(), "pilot-progress.jsonl");
    const ledger = new AttemptLedger(path, false);
    ledger.header({ configSha256: "0".repeat(64), simulated: false, plannerModelId: "m" });
    expect(fsyncs.map((f) => [f.path, f.text === DIR])).toEqual([
      [path, false],
      [dirname(path), true],
    ]);
    // Later appends find the file: no further directory fsync.
    ledger.start({ taskId: "t", attempt: 1, trialKey: "k-a1", runId: "k-a1", supersedes: null });
    expect(fsyncs.filter((f) => f.text === DIR)).toHaveLength(1);
    expect(fsyncs).toHaveLength(3);
  });
});

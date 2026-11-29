/**
 * #604 N4 (and #606 S3's "fsync the end line before the back-off"): every line the pilot's
 * progress ledger appends is fsynced before the append returns, after its bytes are written.
 * `node:fs` is wrapped (pass-through spies) so the test sees each fsync and what the file held
 * at that moment.
 */
import * as realFs from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fsyncs: { path: string; text: string }[] = [];
const fdPaths = new Map<number, string>();

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const openSync = vi.fn((...args: Parameters<typeof fs.openSync>) => {
    const fd = fs.openSync(...args);
    fdPaths.set(fd, String(args[0]));
    return fd;
  });
  const fsyncSync = vi.fn((fd: number) => {
    const path = fdPaths.get(fd) ?? "?";
    fsyncs.push({ path, text: fs.readFileSync(path, "utf8") });
    return fs.fsyncSync(fd);
  });
  return { ...fs, default: { ...fs, openSync, fsyncSync }, openSync, fsyncSync };
});

const { AttemptLedger, loadLedger } = await import("../../src/pilot/ledger.ts");
const { runPilot } = await import("../../src/pilot/runner.ts");
const { HarnessFault } = await import("../../src/pilot/claude-cli.ts");
const { fakeDriver, virtualClock } = await import("../../src/pilot/dry-run.ts");
const { configSha256 } = await import("../../src/pilot/config.ts");
const { config, PUBLISHED, ROOT, SOURCES, tmp } = await import("./helpers.ts");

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
      expect(fsyncs).toHaveLength(i + 1);
      const synced = fsyncs[i] as { path: string; text: string };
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
    expect(fsyncs).toHaveLength(2);
    expect(fsyncs[0]?.text.endsWith('"event":"torn-previous-line"')).toBe(false);
    expect(fsyncs[0]?.text).toMatch(/\{"sch\n\{[^\n]*"torn-previous-line"[^\n]*\}\n$/);
    expect(fsyncs[1]?.text).toBe(realFs.readFileSync(path, "utf8"));
  });

  it("a runner's rate-limit end is durable before the back-off sleep starts", async () => {
    const out = tmp();
    const cfg = config();
    const clock = virtualClock();
    const atSleep: string[] = [];
    let n = 0;
    await runPilot({
      config: cfg,
      published: PUBLISHED,
      outDir: out,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver: {
        ...fakeDriver({
          beforeAgent: () => {
            if (++n === 1) throw new HarnessFault("rate-limit", "API Error: 429");
          },
        }),
        simulated: false,
      },
      plannerModelId: "claude-sonnet-5-5",
      liveLaunchSha256: configSha256(cfg),
      only: ["fc-v1-001"],
      sleep: async (ms) => {
        // The last fsynced text, when the back-off begins.
        atSleep.push(fsyncs.at(-1)?.text ?? "");
        await clock.sleep(ms);
      },
      now: clock.now,
    });
    expect(atSleep.length).toBeGreaterThan(0);
    const lastSynced = (atSleep[0] as string).trimEnd().split("\n").pop() as string;
    expect(JSON.parse(lastSynced)).toMatchObject({ event: "end", harnessClass: "rate-limit" });
  });
});

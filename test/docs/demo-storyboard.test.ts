/**
 * docs/product/demo-storyboard.md and the README's "Getting started": every operator command is
 * runnable on main (and is run here, with its stated exit code), a watch demo that "serves until
 * Ctrl-C" (started here as written, read over loopback, then stopped), or marked "lands with
 * #<issue>" (#1019, the demo clip: its line is run here too, to prove it is still refused).
 * No VM, no model, no network beyond loopback: the commands are the mock gate demo,
 * `myco-gate check` and `myco verify` on its output, the mock watch demo (#513, #715), the
 * corrections-loop test (#514) and a `myco init --dry-run` into a scratch project with a
 * scratch HOME (#512).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { S0_TASKS } from "../../src/discovery/s0-sequence.js";
import { SCENARIOS } from "../../src/gate/demo.js";

const ROOT = join(import.meta.dirname, "..", "..");
const DOC = readFileSync(join(ROOT, "docs/product/demo-storyboard.md"), "utf8");
const README = readFileSync(join(ROOT, "README.md"), "utf8");
/** The open issues a pending line may wait on: #1019 (demo frames, timeline, clip). */
const PENDING_ISSUES = new Set(["1019"]);
/** `# exit N`, or for `myco init` on Linux: `# exit 0 (1 on Linux without LibreOffice)`. */
const EXIT = / # exit (\d+)( \(1 on Linux without LibreOffice\))?$/;
const PENDING = /# \(?lands with #(\d+)/;
/** A watch demo: it prints its URL and `demo finished: PASS`, then serves until Ctrl-C. */
const SERVES = / {2,}# serves until Ctrl-C\b/;
const SERVE_LINE = /^pnpm myco-watch --demo (todo-items|calc-multi-step) --port 0( |$)/;
/** The run each watch family's beats point at. */
const SERVE_RUN: Record<string, string> = {
  "todo-items": "demo-df-s02",
  "calc-multi-step": "ms-slip-then-repair-retry",
};

function shellLines(markdown: string): string[] {
  const lines: string[] = [];
  for (const block of markdown.matchAll(/```sh\n([\s\S]*?)```/g))
    for (const line of (block[1] ?? "").split("\n"))
      if (line.trim() !== "" && !line.trim().startsWith("#")) lines.push(line.trim());
  return lines;
}

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

/** Shot-list rows: `| # | Time | Seconds | On screen | Narration | Operator runs |`. */
function shotRows(markdown: string): string[][] {
  return [...markdown.matchAll(/^\| \d+ \| \d:\d\d–\d:\d\d \|.*\|$/gm)].map((m) =>
    m[0]
      .slice(1, -1)
      .split(" | ")
      .map((c) => c.trim()),
  );
}

function flag(line: string, name: string): string | undefined {
  return new RegExp(`${name} "?([^" ]+)"?`).exec(line)?.[1];
}

function run(line: string, env: Record<string, string>) {
  return spawnSync("bash", ["-c", line], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
}

/** A served watch demo: stdout so far, and a stop that kills its whole process group. */
type Served = { child: ChildProcess; out: () => string; stop: () => void };

function serve(line: string, env: Record<string, string>): Served {
  const child = spawn("bash", ["-c", line], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout?.setEncoding("utf8").on("data", (c: string) => {
    out += c;
  });
  child.stderr?.setEncoding("utf8").on("data", (c: string) => {
    out += c;
  });
  const stop = () => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  };
  return { child, out: () => out, stop };
}

async function waitFor(served: Served, text: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!served.out().includes(text)) {
    if (served.child.exitCode !== null) throw new Error(`exited early:\n${served.out()}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${text}:\n${served.out()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function fetchLoopback(
  url: string,
): Promise<{ status: number; type: string; mock: boolean; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        body += c;
      });
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          type: res.headers["content-type"] ?? "",
          mock: res.headers["x-myco-mock"] === "1",
          body,
        }),
      );
    }).on("error", reject);
  });
}

/** The storyboard's own words, whitespace-folded, so a reflowed paragraph still matches. */
const FLAT = DOC.replace(/\s+/g, " ");

const lines = shellLines(DOC);
const pending = lines.filter((l) => PENDING.test(l));
const serving = lines.filter((l) => SERVES.test(l));
const setup = lines.filter((l): l is string => l === "OUT=$(mktemp -d)");
const runnable = lines.filter(
  (l) => !pending.includes(l) && !serving.includes(l) && !setup.includes(l),
);

const readmeLines = shellLines(section(README, "Getting started"));
const readmePending = readmeLines.filter((l) => PENDING.test(l));
const readmeServing = readmeLines.filter((l) => SERVES.test(l));
/** README lines with a placeholder path: shown for the reader's own project, not run here. */
const readmeTemplate = readmeLines.filter((l) => l.startsWith("/path/to/"));
const readmeRunnable = readmeLines.filter(
  (l) =>
    !readmePending.includes(l) &&
    !readmeServing.includes(l) &&
    !readmeTemplate.includes(l) &&
    !l.startsWith("pnpm install "),
);

describe("demo storyboard commands", () => {
  const out = mkdtempSync(join(tmpdir(), "myco-storyboard-"));
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("marks every command as runnable (with an exit code), serving, or pending a known issue", () => {
    expect(setup).toHaveLength(1);
    expect(runnable.length).toBeGreaterThanOrEqual(5);
    expect(pending.length).toBeGreaterThanOrEqual(1);
    for (const line of [...pending, ...readmePending]) {
      const issue = PENDING.exec(line)?.[1] ?? "";
      expect(PENDING_ISSUES, line).toContain(issue);
      // Only the clip export waits on #1019; every other demo piece runs on main.
      expect(line, line).toMatch(/bin\/myco" clip export /);
    }
    // The clip export is never offered as runnable or serving.
    for (const line of [...runnable, ...serving, ...readmeRunnable, ...readmeServing])
      expect(line).not.toMatch(/clip export/);
    for (const line of runnable) expect(line, line).toMatch(EXIT);
    // The Linux allowance is only for `myco init`, whose Linux checks need LibreOffice.
    for (const line of runnable.filter((l) => EXIT.exec(l)?.[2]))
      expect(line).toMatch(/bin\/myco" init --dry-run /);
    // The watch demo appears only as a serving line, on a free port, one per demo family.
    for (const line of [...runnable, ...readmeRunnable]) expect(line).not.toMatch(/myco-watch/);
    for (const line of [...serving, ...readmeServing]) expect(line, line).toMatch(SERVE_LINE);
    expect(new Set(serving.map((l) => SERVE_LINE.exec(l)?.[1]))).toEqual(
      new Set(Object.keys(SERVE_RUN)),
    );
    expect(readmeServing).toHaveLength(1);
    // `myco verify` is runnable on main and re-verifies at least one verified and one refuted run.
    const verifies = runnable.filter((l) => /bin\/myco" verify /.test(l));
    expect(verifies.map((l) => EXIT.exec(l)?.[1]).sort()).toEqual(["0", "1"]);
    // Nothing here is stale: no line or note still waits on the merged watch view (#513).
    expect(DOC).not.toMatch(/lands with #513/);
    expect(README).not.toMatch(/lands with #513/);
    expect(readmeTemplate).toEqual([expect.stringMatching(/myco init --dry-run --project /)]);
  });

  it("never tells the operator to run a relative bin/myco (it targets the Myco checkout)", () => {
    for (const [name, text] of [
      ["storyboard", DOC],
      ["README", README],
    ] as const) {
      const relative = [...text.matchAll(/(^|[^\w/.-])(\.\/)?bin\/myco\b/gm)].map((m) => m[0]);
      expect(relative, name).toEqual([]);
    }
    for (const line of readmeTemplate)
      expect(line).toMatch(/^\/path\/to\/Myco\/bin\/myco init --dry-run --project \S+ /);
    // Every storyboard `myco init` keeps `--project` (without it, init configures the cwd).
    const inits = [...DOC.matchAll(/[^\n`]*myco"? init[^\n`]*/g)].map((m) => m[0]);
    expect(inits.length).toBeGreaterThanOrEqual(2);
    for (const line of inits.filter((l) => /bin\/myco"? init/.test(l)))
      expect(line, line).toMatch(/init --dry-run --project /);
  });

  it("the status table's pending rows are exactly the pending issues", () => {
    const table = section(DOC, "Status of the pieces");
    const notYet = [...table.matchAll(/\| no \(lands with #(\d+)\) \|$/gm)].map((m) => m[1]);
    expect(new Set(notYet)).toEqual(PENDING_ISSUES);
    expect(notYet).toHaveLength(PENDING_ISSUES.size);
    const rows = table.split("\n").filter((r) => /^\| (?!Piece|---)/.test(r));
    for (const row of rows) expect(row, row).toMatch(/\| (yes|no \(lands with #\d+\)) \|$/);
    // Every demo piece has a row: watch view, scrubber, verify and clip. Only the clip waits.
    const status = (piece: RegExp) =>
      rows
        .find((r) => piece.test(r))
        ?.split(" | ")
        .at(-1);
    expect(status(/`myco-watch`/)).toBe("yes |");
    expect(status(/Replay scrubber/)).toBe("yes |");
    expect(status(/`myco verify`/)).toBe("yes |");
    expect(status(/`myco clip export`/)).toBe("no (lands with #1019) |");
  });

  it("the README's getting started never promises a write to a home config", () => {
    const start = section(README, "Getting started");
    expect(start).not.toMatch(/~\/\.claude|~\/\.codex|\.claude\.json|--global/);
    expect(start).toContain("your project's `.mcp.json`");
  });

  it("beat 3 describes the tamper payload the demo actually sends", () => {
    const tamper = SCENARIOS.find((s) => s.runId === "demo-df-s02" && s.tamper)?.tamper;
    const sent = (tamper?.items ?? []) as string[];
    const task = S0_TASKS.find((t) => t.id === "df-s02");
    const quote = /`not persisted: ([^`]+)`/.exec(DOC)?.[1] ?? "";
    const missing = quote.split(", ");
    const saved = (task?.items ?? []).filter((item) => !missing.includes(item));
    expect(missing).toHaveLength(2);
    // The agent sends the items that DID persist, not the missing ones.
    expect([...sent].sort()).toEqual([...saved].sort());
    for (const item of missing) expect(sent).not.toContain(item);
    const narration = shotRows(DOC)[2]?.[4] ?? "";
    const counts = ["zero", "one", "two", "three", "four"];
    expect(narration).toContain(`only the ${counts[sent.length]} that saved`);
    expect(narration).not.toMatch(/missing items|items that did not|unsaved items/i);
  });

  it("the shot list has 8 contiguous beats, each with all six cells, summing to 90 s", () => {
    const rows = shotRows(DOC);
    expect(rows).toHaveLength(8);
    let clock = 0;
    const mmss = (t: string) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
    rows.forEach((row, i) => {
      expect(row, row.join(" | ")).toHaveLength(6);
      for (const cell of row) expect(cell, row.join(" | ")).not.toBe("");
      expect(row[0]).toBe(String(i + 1));
      const [from, to] = (row[1] ?? "").split("–");
      expect(mmss(from ?? ""), row[1]).toBe(clock);
      expect(mmss(to ?? "") - clock, row[1]).toBe(Number(row[2]));
      clock = mmss(to ?? "");
    });
    expect(clock).toBe(90);
    const total = /^Total: ([\d + ]+) = 90 seconds\.$/m.exec(DOC)?.[1];
    expect(total).toBe(rows.map((r) => r[2]).join(" + "));
  });

  it("runs every main-today command with its stated exit code and the quoted output", () => {
    let stdout = "";
    for (const line of runnable) {
      const [, code, linuxAllowance] = EXIT.exec(line) ?? [];
      const isInit = /bin\/myco" init /.test(line);
      const home = mkdtempSync(join(tmpdir(), "myco-storyboard-home-"));
      const result = run(line, isInit ? { OUT: out, HOME: home } : { OUT: out });
      const missingCalc =
        process.platform === "linux" && /^ {2}MISSING {2}(soffice|python)/im.test(result.stdout);
      const expected = linuxAllowance && missingCalc ? 1 : Number(code);
      expect(result.status, `${line}\n${result.stdout}\n${result.stderr}`).toBe(expected);
      if (isInit) {
        // A dry run: the plan names both project files, and nothing lands anywhere.
        expect(result.stdout).toContain("DRY RUN: nothing written.");
        expect(result.stdout).toContain(join(out, "project", ".mcp.json"));
        expect(result.stdout).toContain(join(out, "project", ".codex", "config.toml"));
        expect(readdirSync(join(out, "project"))).toEqual([]);
        expect(readdirSync(home)).toEqual([]);
      }
      rmSync(home, { recursive: true, force: true });
      stdout += result.stdout;
    }
    const quoted = [
      "refuted (not accepted): ORACLE_FAIL, CLAIM_RECORDED",
      "not persisted: bug: login page crashes on save, BUG: token expires too early",
      "step 2: TARGET_MISMATCH: cell C4 (record EMP-0003, column qty) does not hold the requested value",
      "verified (accepted): ORACLE_PASS, CLAIM_RECORDED",
      'correction: {"kind":"target_value_mismatch","step":2,"cell":"C4","record":"EMP-0003","column":"qty","expected":"4242","observed":"4224"}',
      // `myco verify` on the Calc demo's runs: mock, never evidence.
      "verified (mock, not evidence): ORACLE_PASS",
      "refuted (mock, not evidence): ORACLE_FAIL, TARGET_MISMATCH",
    ];
    for (const text of quoted) {
      expect(stdout).toContain(text);
      expect(DOC).toContain(text);
    }

    // Every `check` line names a run the demo actually logged for that task.
    for (const line of runnable.filter((l) => / check /.test(l))) {
      const root = (flag(line, "--evidence-root") ?? "").replace("$OUT", out);
      const log = join(root, "..", "gate-decisions.jsonl");
      expect(existsSync(log), line).toBe(true);
      const pairs = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).request as { taskId: string; runId: string })
        .map((r) => `${r.taskId}/${r.runId}`);
      expect(pairs, line).toContain(`${flag(line, "--task")}/${flag(line, "--run")}`);
    }

    // Beat 2 shows the run's whole timeline: one numbered call per decision the demo logged
    // for demo-df-s02 (the watch view reads this same log), with its verdict and first code.
    const beat2 = shotRows(DOC)[1]?.[3] ?? "";
    expect(beat2).toContain("run `demo-df-s02`");
    const decisions = readFileSync(join(out, "todo", "gate-decisions.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as { verdict: string; reasonCodes: string[]; request: { runId: string } },
      )
      .filter((d) => d.request.runId === "demo-df-s02");
    expect(decisions.length).toBeGreaterThanOrEqual(2);
    decisions.forEach((d, i) => {
      const call = new RegExp(`Call ${i + 1}[^.]*\`${d.verdict}\`[^.]*\`${d.reasonCodes[0]}\``);
      expect(beat2, `call ${i + 1}: ${d.verdict} ${d.reasonCodes[0]}`).toMatch(call);
    });
    expect(beat2).not.toContain(`Call ${decisions.length + 1}`);
    expect(beat2).toContain(`${["one", "two", "three", "four"][decisions.length - 1]} entries`);

    // The pending clip line is still refused on main, as the storyboard says, and writes no
    // GIF. When #1019 makes it run, this fails until the line is moved to the runnable block.
    for (const line of pending) {
      const result = run(line, { OUT: out });
      expect(result.status, `${line}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain("myco clip: refused: CLIP_TIMELINE");
      expect(line).toContain("refused today with CLIP_TIMELINE");
      const gif = (flag(line, "--out") ?? "").replace("$OUT", out);
      expect(gif).toMatch(/\.gif$/);
      expect(existsSync(gif), gif).toBe(false);
    }
    expect(DOC).toContain("`myco clip: refused: CLIP_TIMELINE`");
  }, 180_000);

  it.each([
    ...serving.map((line) => ["storyboard", line] as const),
    ...readmeServing.map((line) => ["README", line] as const),
  ])(
    "serves the %s watch demo as written: page, MOCK frame, timeline and clip as stated: %s",
    async (_, line) => {
      const family = SERVE_LINE.exec(line)?.[1] ?? "";
      const runId = SERVE_RUN[family] ?? "";
      const scratch = mkdtempSync(join(tmpdir(), "myco-storyboard-watch-"));
      const served = serve(line, { OUT: scratch });
      try {
        await waitFor(served, "demo finished: PASS");
        const url = /myco watch \(demo [^)]*mock, no VM\): (http:\/\/127\.0\.0\.1:\d+\/)/.exec(
          served.out(),
        )?.[1];
        expect(url, served.out()).toBeDefined();
        const page = await fetchLoopback(url ?? "");
        expect(page.status).toBe(200);
        const frame = await fetchLoopback(`${url}frames/${runId}/0`);
        expect(frame.status).toBe(200);
        expect(frame.type).toContain("image/svg+xml");
        expect(frame.body).toContain("MOCK · NOT EVIDENCE");
        const timeline = await fetchLoopback(`${url}timeline/${runId}`);
        expect(timeline.status).toBe(200);
        const body = JSON.parse(timeline.body) as Record<string, unknown>;
        expect(body).toMatchObject({ runId, mock: true, watermark: "MOCK · NOT EVIDENCE" });
        const frameCount = body.frameCount as number;
        expect(frameCount).toBeGreaterThan(0);
        // The storyboard's join claim for this family, kept true both ways: a doc edit or a
        // behaviour change alone fails here.
        const clip = await fetchLoopback(`${url}clip/${runId}/0/${frameCount - 1}.gif`);
        expect(clip.mock, `${clip.status} ${clip.body.slice(0, 80)}`).toBe(true);
        if (family === "todo-items") {
          // Nothing is pinned until #1019 (pending): no timeline, so no clip either.
          expect(body).toMatchObject({ joined: false, code: "TL_NO_TIMELINE", decisions: [] });
          expect(FLAT).toContain(
            "for `demo-df-s02` the page says `replay: frames and decisions not joined (TL_NO_TIMELINE); nothing is pinned`",
          );
          expect(clip.status).toBe(422);
          expect(clip.body).toBe("CLIP_TIMELINE\n");
          expect(FLAT).toContain(
            "The `todo-items` watch page's `/clip` route answers 422 `CLIP_TIMELINE`",
          );
        } else {
          // #847: the Calc watch demo writes each run's own log and timeline, so it joins.
          expect(body).toMatchObject({ joined: true, code: null, unanchored: [] });
          const claim =
            /run `ms-slip-then-repair-retry` pins (call 1 \(`\w+`\) to frame \d+ and call 2 \(`\w+`\) to frame \d+) of its (\d+) frames, no call is left unpinned/.exec(
              FLAT,
            );
          expect(claim, "the storyboard's pinned-calls sentence").not.toBeNull();
          // The page numbers frames from 1 ("pinned to frame <frame + 1>").
          const decisions = body.decisions as { call: number; verdict: string; frame: number }[];
          expect(
            decisions
              .map((d) => `call ${d.call} (\`${d.verdict}\`) to frame ${d.frame + 1}`)
              .join(" and "),
          ).toBe(claim?.[1]);
          expect(String(frameCount)).toBe(claim?.[2]);
          expect(FLAT).toContain(`\`ms-slip-then-repair-retry\` has ${frameCount} frames`);
          expect(clip.status).toBe(200);
          expect(clip.type).toBe("image/gif");
          expect(clip.body.startsWith("GIF89a")).toBe(true);
          expect(FLAT).toContain(
            "its `/clip/<run>/<from>/<to>.gif` route answers 200 with a MOCK-watermarked preview GIF (mock, not evidence)",
          );
        }
        // `--out` keeps the demo output where the line says.
        const kept = flag(line, "--out")?.replace("$OUT", scratch);
        if (kept !== undefined)
          expect(existsSync(join(kept, "gate-decisions.jsonl")), kept).toBe(true);
      } finally {
        served.stop();
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it("runs the README's main-today demo line and backs its stated outcome", () => {
    expect(readmeRunnable).toEqual([
      expect.stringMatching(/^pnpm myco-gate demo --transport mock /),
    ]);
    const line = (readmeRunnable[0] ?? "").replace(/\s+#.*$/, "");
    const result = run(line, {});
    expect(result.status, `${line}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("DEMO: PASS");
    expect(README).toContain("The demo exits 0 and prints `DEMO: PASS`");
  }, 60_000);
});

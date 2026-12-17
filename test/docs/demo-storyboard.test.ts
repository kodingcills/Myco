/**
 * docs/product/demo-storyboard.md and the README's "Getting started": every operator command is
 * runnable on main (and is run here, with its stated exit code), or a watch view that "serves
 * until Ctrl-C" (started here as written, read over loopback, then stopped). No line is pending:
 * since #1025 the demo records each run, and the clip export runs (a "lands with #<issue>" line
 * fails here). No VM, no model, no network beyond loopback: the commands are the mock gate demo,
 * `myco-gate check`, `myco verify` and `myco clip export` on its output, the mock watch demo
 * (#513, #715), the replay of a recorded run (#1025), the corrections-loop test (#514) and a
 * `myco init --dry-run` into a scratch project with a scratch HOME (#512).
 *
 * Of the README's Getting started lines, this file runs the gate demo and the watch line. The
 * Linux Calc demo and the init lines run in the newcomer path job (test/init/newcomer-path.test.ts),
 * and the three `myco plan run` lines in test/planner/examples.test.ts.
 */
import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { S0_TASKS } from "../../src/discovery/s0-sequence.js";
import { SCENARIOS } from "../../src/gate/demo.js";
import { BAND_H, MOCK_RED, watermarkMask } from "../../src/watch/clip/band.js";
import { spawnInGroup } from "../helpers/spawn-group.ts";
import { decodeGif } from "../watch/gif-decode.js";

const ROOT = join(import.meta.dirname, "..", "..");
const DOC = readFileSync(join(ROOT, "docs/product/demo-storyboard.md"), "utf8");
const README = readFileSync(join(ROOT, "README.md"), "utf8");
/** `# exit N`, or for `myco init` on Linux: `# exit 0 (1 on Linux without LibreOffice)`. */
const EXIT = / # exit (\d+)( \(1 on Linux without LibreOffice\))?$/;
/** A line still waiting on an issue. None is left since #1025; one appearing fails here. */
const PENDING = /lands with #(\d+)/;
/** A watch view: it prints its URL, then serves until Ctrl-C. */
const SERVES = / {2,}# serves until Ctrl-C\b/;
/** A live watch demo: it also prints `demo finished: PASS`. */
const SERVE_LINE = /^pnpm myco-watch --demo (todo-items|calc-multi-step) --port 0( |$)/;
/** The replay of the Calc run the runnable lines recorded, with that run's own log (#1025). */
const REPLAY_LINE =
  /^pnpm myco-watch --demo-frames "\$OUT\/calc\/replay" --run (ms-slip-then-repair-retry) --task calc-ms-demo --decision-log "\$OUT\/calc\/replay\/ms-slip-then-repair-retry\/gate-decisions\.jsonl" --port 0 /;
/** The run each watch family's beats point at. */
const SERVE_RUN: Record<string, string> = {
  "todo-items": "demo-df-s02",
  "calc-multi-step": "ms-slip-then-repair-retry",
};
/** The run's own log, which the demo records per run (#1025), and the log shared by all runs. */
const OWN_LOG = '"$OUT/calc/replay/ms-slip-then-repair-retry/gate-decisions.jsonl"';
const SHARED_LOG = '"$OUT/calc/gate-decisions.jsonl"';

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

/** A served watch demo: stdout so far, and a stop that signals and reaps its whole process group. */
type Served = { child: ChildProcess; out: () => string; stop: () => Promise<void> };

function serve(line: string, env: Record<string, string>): Served {
  const group = spawnInGroup("bash", ["-c", line], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  group.child.stdout?.setEncoding("utf8").on("data", (c: string) => {
    out += c;
  });
  group.child.stderr?.setEncoding("utf8").on("data", (c: string) => {
    out += c;
  });
  const stop = async () => {
    await group.reap({ signal: "SIGTERM", escalateAfterMs: 2_000, timeoutMs: 10_000 });
  };
  return { child: group.child, out: () => out, stop };
}

async function waitFor(served: Served, text: string | RegExp, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  const seen = () =>
    typeof text === "string" ? served.out().includes(text) : text.test(served.out());
  while (!seen()) {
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

  it("marks every command as runnable (with an exit code) or serving; none is pending", () => {
    expect(setup).toHaveLength(1);
    expect(runnable.length).toBeGreaterThanOrEqual(5);
    // Nothing waits on an issue any more (#1025 made the clip export run), in a line or a note.
    expect(pending).toEqual([]);
    expect(readmePending).toEqual([]);
    expect(DOC).not.toMatch(PENDING);
    expect(README).not.toMatch(PENDING);
    expect(FLAT).not.toMatch(/until #1019|#1019 lands|refused today/);
    // The clip export is one runnable line (exit 0) that reads the recorded run with its own log.
    const clips = runnable.filter((l) => /clip export/.test(l));
    expect(clips).toEqual([expect.stringMatching(/^"\$PWD\/bin\/myco" clip export /)]);
    expect(EXIT.exec(clips[0] ?? "")?.[1]).toBe("0");
    expect(flag(clips[0] ?? "", "--demo-frames")).toBe("$OUT/calc/replay");
    expect(clips[0]).toContain(`--decision-log ${OWN_LOG} `);
    for (const line of [...serving, ...readmeRunnable, ...readmeServing])
      expect(line).not.toMatch(/clip export/);
    // No line hands the shared log to a command that binds to one run's log.
    for (const line of [...runnable, ...serving]) expect(line).not.toContain(SHARED_LOG);
    for (const line of runnable) expect(line, line).toMatch(EXIT);
    // The Linux allowance is only for `myco init`, whose Linux checks need LibreOffice.
    for (const line of runnable.filter((l) => EXIT.exec(l)?.[2]))
      expect(line).toMatch(/bin\/myco" init --dry-run /);
    // The watch view appears only as a serving line, on a free port: one live demo per family,
    // and one replay of the recorded Calc run.
    for (const line of [...runnable, ...readmeRunnable]) expect(line).not.toMatch(/myco-watch/);
    for (const line of serving)
      expect(SERVE_LINE.test(line) || REPLAY_LINE.test(line), line).toBe(true);
    for (const line of readmeServing) expect(line, line).toMatch(SERVE_LINE);
    expect(new Set(serving.map((l) => SERVE_LINE.exec(l)?.[1]).filter(Boolean))).toEqual(
      new Set(Object.keys(SERVE_RUN)),
    );
    expect(serving.filter((l) => REPLAY_LINE.test(l))).toHaveLength(1);
    expect(readmeServing).toHaveLength(1);
    // `myco verify` is runnable on main and re-verifies at least one verified and one refuted
    // run, and the verified run once more bound to its own recorded log.
    const verifies = runnable.filter((l) => /bin\/myco" verify /.test(l));
    expect(verifies.map((l) => EXIT.exec(l)?.[1]).sort()).toEqual(["0", "0", "1"]);
    const bound = verifies.filter((l) => l.includes("--decision-log"));
    expect(bound).toEqual([expect.stringContaining(`--decision-log ${OWN_LOG}  # exit 0`)]);
    // Nothing here is stale: no line or note still waits on the merged watch view (#513).
    expect(DOC).not.toMatch(/lands with #513/);
    expect(README).not.toMatch(/lands with #513/);
    // The README's Getting started ends with init on the reader's project: the dry run, then
    // the same with writes. Both name --project; neither is run here (the newcomer path job
    // runs them on a fresh clone).
    expect(readmeTemplate).toEqual([
      expect.stringMatching(/myco init --dry-run --project /),
      expect.stringMatching(/myco init --project /),
    ]);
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
      expect(line).toMatch(/^\/path\/to\/Myco\/bin\/myco init (--dry-run )?--project \S+( |$)/);
    // Every storyboard `myco init` keeps `--project` (without it, init configures the cwd).
    const inits = [...DOC.matchAll(/[^\n`]*myco"? init[^\n`]*/g)].map((m) => m[0]);
    expect(inits.length).toBeGreaterThanOrEqual(2);
    for (const line of inits.filter((l) => /bin\/myco"? init/.test(l)))
      expect(line, line).toMatch(/init --dry-run --project /);
  });

  it("the status table says every piece is on main, the clip export and recorded replay too", () => {
    const table = section(DOC, "Status of the pieces");
    const rows = table.split("\n").filter((r) => /^\| (?!Piece|---)/.test(r));
    for (const row of rows) expect(row, row).toMatch(/\| yes \|$/);
    // Every demo piece has a row: watch view, scrubber, verify, recorded replay and clip.
    const status = (piece: RegExp) =>
      rows
        .find((r) => piece.test(r))
        ?.split(" | ")
        .at(-1);
    expect(status(/`myco-watch`/)).toBe("yes |");
    expect(status(/Replay scrubber/)).toBe("yes |");
    expect(status(/`myco verify`/)).toBe("yes |");
    expect(status(/`myco-watch --demo-frames`/)).toBe("yes |");
    expect(status(/`myco clip export`/)).toBe("yes |");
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
    const outputs = new Map<string, string>();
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
      outputs.set(line, result.stdout);
    }
    const quoted = [
      "refuted (not accepted): ORACLE_FAIL, CLAIM_RECORDED",
      // The agent's copy: code-keyed reason lines (H-16, #1045).
      "the oracle ran on the persisted state and found the task not done",
      "a cell the task targets does not hold the value the task asked for",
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

    // #1025: the demo recorded each run's frames, records, timeline and own log.
    const recorded = join(out, "calc", "replay", "ms-slip-then-repair-retry");
    for (const file of ["frames.jsonl", "timeline.jsonl", "gate-decisions.jsonl"])
      expect(existsSync(join(recorded, file)), file).toBe(true);
    expect(FLAT).toContain(
      "its SVG frames, the records they were drawn from, its `timeline.jsonl` and its own `gate-decisions.jsonl`",
    );

    // The clip export ran (exit 0 above) and wrote a GIF whose every frame carries the MOCK
    // watermark, as the storyboard says. A refusal or an unmarked frame fails here.
    const clipLine = runnable.find((l) => /clip export/.test(l)) ?? "";
    const gifPath = (flag(clipLine, "--out") ?? "").replace("$OUT", out);
    expect(gifPath).toMatch(/\.gif$/);
    expect(stdout).toContain("wrote a MOCK preview (not evidence)");
    expect(DOC).toContain("`wrote a MOCK preview (not evidence)`");
    const gif = decodeGif(readFileSync(gifPath));
    expect(readFileSync(gifPath).subarray(0, 6).toString("latin1")).toBe("GIF89a");
    expect(gif.frames.length).toBeGreaterThanOrEqual(11);
    const mask = watermarkMask(gif.width, gif.height - BAND_H);
    expect(mask.includes(1)).toBe(true);
    gif.frames.forEach((frame, i) => {
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p], `GIF frame ${i} pixel ${p}`).toBe(MOCK_RED);
    });
    expect(FLAT).toContain("Every frame of the GIF carries the `MOCK` watermark");
    expect(FLAT).toContain("exports the retried run's 11 frames as a GIF");
    expect(clipLine).toContain("--from 0 --to 10 ");

    // ...and it still fails closed, as the storyboard says: with the shared log, or without the
    // recorded frames (the guest frames hold no timeline), it is refused and writes nothing.
    const refusedGif = join(out, "refused.gif");
    for (const variant of [
      clipLine.replace(OWN_LOG, SHARED_LOG),
      clipLine.replace('--demo-frames "$OUT/calc/replay"', '--frames "$OUT/calc/guest"'),
    ]) {
      expect(variant).not.toBe(clipLine);
      const line = variant.replace('--out "$OUT/clip.gif"', '--out "$OUT/refused.gif"');
      const result = run(line.replace(/\s+#.*$/, ""), { OUT: out });
      expect(result.status, `${line}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain("myco clip: refused: CLIP_TIMELINE");
      expect(existsSync(refusedGif), line).toBe(false);
    }
    expect(FLAT).toContain(
      "With the shared log, or without the recorded frames, it prints `myco clip: refused: CLIP_TIMELINE`, exits 1 and writes nothing.",
    );

    // `myco verify` bound to the run's own log verifies with no verify code; with the shared log
    // it does not bind to one run. Both as the storyboard says.
    const boundVerify = runnable.find((l) => /bin\/myco" verify .*--decision-log/.test(l)) ?? "";
    const own = outputs.get(boundVerify) ?? "";
    expect(own).toContain("verified (mock, not evidence): ORACLE_PASS");
    expect(own).not.toMatch(/VERIFY_/);
    expect(FLAT).toContain(
      "re-verifies the retried run bound to its own decision log and gives the same `verified (mock, not evidence): ORACLE_PASS`",
    );
    const shared = run(boundVerify.replace(OWN_LOG, SHARED_LOG).replace(/\s+#.*$/, ""), {
      OUT: out,
    });
    expect(shared.status, `${shared.stdout}\n${shared.stderr}`).toBe(2);
    const sharedText = "uncertain (mock, not evidence): ORACLE_PASS, VERIFY_LOG_BINDING";
    expect(shared.stdout).toContain(sharedText);
    expect(FLAT).toContain(`\`${sharedText}\` and exits 2`);
  }, 240_000);

  it.each([
    ...serving.map((line) => ["storyboard", line] as const),
    ...readmeServing.map((line) => ["README", line] as const),
  ])(
    "serves the %s watch demo as written: page, MOCK frame, timeline and clip as stated: %s",
    async (_, line) => {
      const replayRun = REPLAY_LINE.exec(line)?.[1];
      const family = replayRun === undefined ? (SERVE_LINE.exec(line)?.[1] ?? "") : "replay";
      const runId = replayRun ?? SERVE_RUN[family] ?? "";
      const scratch = mkdtempSync(join(tmpdir(), "myco-storyboard-watch-"));
      // The replay reads what the runnable lines recorded under the shared $OUT (run above).
      if (replayRun !== undefined)
        expect(existsSync(join(out, "calc", "replay", replayRun, "timeline.jsonl"))).toBe(true);
      const served = serve(line, { OUT: replayRun === undefined ? scratch : out });
      try {
        if (replayRun === undefined) await waitFor(served, "demo finished: PASS");
        else await waitFor(served, /myco watch \(read-only\): http:\/\/127\.0\.0\.1:\d+\/\n/);
        const url = (/myco watch \(demo [^)]*mock, no VM\): (http:\/\/127\.0\.0\.1:\d+\/)/.exec(
          served.out(),
        ) ?? /myco watch \(read-only\): (http:\/\/127\.0\.0\.1:\d+\/)/.exec(served.out()))?.[1];
        if (replayRun !== undefined)
          expect(FLAT).toContain("it prints `myco watch (read-only): http://127.0.0.1:<port>/`");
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
          // The live todo page binds one task while its demo binds two: nothing is pinned, no clip.
          expect(body).toMatchObject({ joined: false, code: "TL_NO_TIMELINE", decisions: [] });
          expect(FLAT).toContain(
            "for `demo-df-s02` the page says `replay: frames and decisions not joined (TL_NO_TIMELINE); nothing is pinned`",
          );
          expect(clip.status).toBe(422);
          expect(clip.body).toBe("CLIP_TIMELINE\n");
          expect(FLAT).toContain(
            "The `todo-items` watch page's `/clip` route answers 422 `CLIP_TIMELINE`",
          );
          expect(new Set(SCENARIOS.map((s) => s.taskId)).size).toBe(2);
          expect(FLAT).toContain("its demo binds two tasks and the live page joins with one");
        } else if (family === "replay") {
          // #1025: the recorded Calc run replays joined from its own files and log.
          expect(body).toMatchObject({ joined: true, code: null, unanchored: [] });
          const claim =
            /The replay is joined like the live Calc page: (call 1 \(`\w+`\) is pinned to frame \d+ and call 2 \(`\w+`\) to frame \d+) of its (\d+) frames, no call is left unpinned, and its `\/clip` route answers 200 with a MOCK-watermarked preview GIF \(mock, not evidence\)/.exec(
              FLAT,
            );
          expect(claim, "the storyboard's replay sentence").not.toBeNull();
          const decisions = body.decisions as { call: number; verdict: string; frame: number }[];
          const said = decisions.map((d) => `call ${d.call} (\`${d.verdict}\`)`);
          const at = decisions.map((d) => `frame ${d.frame + 1}`);
          expect(`${said[0]} is pinned to ${at[0]} and ${said[1]} to ${at[1]}`).toBe(claim?.[1]);
          expect(decisions).toHaveLength(2);
          expect(String(frameCount)).toBe(claim?.[2]);
          expect(clip.status).toBe(200);
          expect(clip.type).toBe("image/gif");
          expect(clip.body.startsWith("GIF89a")).toBe(true);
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
        // `--out` keeps the live demo output where the line says.
        const kept = flag(line, "--out")?.replace("$OUT", scratch);
        if (kept !== undefined)
          expect(existsSync(join(kept, "gate-decisions.jsonl")), kept).toBe(true);
      } finally {
        await served.stop();
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it("runs the README's main-today demo line and backs its stated outcome", () => {
    // Only the gate demo runs here. The Linux Calc demo needs LibreOffice (the newcomer path
    // job installs it and runs the whole block on a fresh clone), and the three plan runs are
    // run as written by test/planner/examples.test.ts.
    expect(readmeRunnable).toEqual([
      expect.stringMatching(/^pnpm myco-gate demo --transport mock /),
      expect.stringMatching(/^pnpm myco-linux --demo /),
      expect.stringMatching(/^pnpm myco plan run --plan .* --approve-all /),
      expect.stringMatching(/^pnpm myco plan run --plan .* --approvals /),
      expect.stringMatching(/^pnpm myco plan run --recorded .* --approve-all /),
    ]);
    const line = (readmeRunnable[0] ?? "").replace(/\s+#.*$/, "");
    const result = run(line, {});
    expect(result.status, `${line}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("DEMO: PASS");
    expect(README).toContain("The demo exits 0 and prints `DEMO: PASS`");
  }, 60_000);
});

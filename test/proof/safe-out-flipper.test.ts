/**
 * #851 round 2 B3: `export` against a REAL concurrent flipper. A separate process changes the
 * link RUN.json is named through in a tight loop while `export` runs again and again with
 * `--out` in the link's real directory (`run/`). Undisturbed, that `--out` is refused. Under the
 * race, an export may read the real run or the other entry; whatever it read, it must never
 * write into the directory it read from. Every file is read pinned (`readPinned`,
 * `src/proof/safe-out.ts`), so the directory a file was really read from is an input directory
 * whatever the link does. Local files only, no network.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, main } from "../../src/proof/cli.ts";
import { sampleRun } from "./fixture.ts";
import { type FlipMode, startFlipper } from "./flipper.ts";

const cli = (argv: string[]) => {
  const out: string[] = [];
  const io: CliIo = { out: (t) => out.push(t), err: () => {} };
  return { code: main(argv, io), out: out.join("") };
};

const made: string[] = [];
afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** RUN.json text whose policy step has id `policyId` (which run was read), evidence inline. */
function runJson(policyId: string): string {
  const run = sampleRun();
  const steps = run.steps.map((s) => {
    if (s.kind === "policy") return { ...s, policyId };
    if (s.kind !== "evidence") return s;
    return {
      ...s,
      content: typeof s.content === "string" ? s.content : new TextDecoder().decode(s.content),
    };
  });
  return JSON.stringify({ ...run, steps });
}

/** The policy id a written bundle carries: which RUN.json the export read. */
function policyOf(bundleText: string): string | undefined {
  if (bundleText.includes('"pol-real"')) return "pol-real";
  if (bundleText.includes('"pol-else"')) return "pol-else";
  return undefined;
}

/**
 * `root/run/RUN.json` (policy id `pol-real`), `root/else/RUN.json` and `root/else.json` (policy
 * id `pol-else`), and `root/in/RUN.json`, the link the flipper changes.
 */
function layout() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "proof-flipper-")));
  made.push(root);
  const runDir = join(root, "run");
  const elseDir = join(root, "else");
  const inDir = join(root, "in");
  for (const d of [runDir, elseDir, inDir]) mkdirSync(d);
  const real = join(runDir, "RUN.json");
  writeFileSync(real, runJson("pol-real"));
  writeFileSync(join(elseDir, "RUN.json"), runJson("pol-else"));
  writeFileSync(join(root, "else.json"), runJson("pol-else"));
  const input = join(inDir, "RUN.json");
  symlinkSync(real, input);
  return { root, runDir, elseDir, real, input };
}

const ITERATIONS = 600;
/** Runs that must reach the coded refusal (`PROOF_OUT`) before a run counts as live. */
const LIVE = 20;
const live = (tally: Map<string, number>) => tally.get("PROOF_OUT") ?? 0;

describe("export under a real concurrent flipper never writes into the directory it read (#851 round 2 B3)", () => {
  it("undisturbed: the export of the linked RUN.json with --out in its real directory is refused, and elsewhere it succeeds", () => {
    const l = layout();
    const r = cli(["export", l.input, "--out", join(l.runDir, "out.json")]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: "PROOF_OUT" });
    const ok = cli(["export", l.input, "--out", join(l.root, "out.json")]);
    expect(ok.code, ok.out).toBe(0);
    expect(policyOf(readFileSync(join(l.root, "out.json"), "utf8"))).toBe("pol-real");
  });

  // Each mode flat out and with each state held up to 1 ms (long enough for a whole read).
  const modes: [FlipMode, number, string][] = [
    ["absent", 0, "the link alternates with no entry"],
    ["absent", 1, "the link alternates with no entry, each held up to 1 ms"],
    ["elsewhere", 0, "the link alternates with a link to another run"],
    ["elsewhere", 1, "the link alternates with a link to another run, each held up to 1 ms"],
    ["file", 0, "the link alternates with a plain file"],
    ["file", 1, "the link alternates with a plain file, each held up to 1 ms"],
  ];
  for (const [mode, dwellMs, what] of modes) {
    it(`${what}: no export that read the real run writes into run/, none leaves a temporary file there`, async () => {
      const l = layout();
      const out = join(l.runDir, "out.json");
      const other = mode === "file" ? join(l.root, "else.json") : join(l.elseDir, "RUN.json");
      const stop = join(l.root, "stop");
      const flipper = await startFlipper(l.input, mode, l.real, other, stop, dwellMs);
      const tally = new Map<string, number>();
      const intoRun: string[] = [];
      try {
        // At least ITERATIONS runs, and on until LIVE runs got past the usage check (under load
        // the flipper can sit in one state for a long time), within a time cap.
        const deadline = Date.now() + 30_000;
        for (let i = 0; i < ITERATIONS || (live(tally) < LIVE && Date.now() < deadline); i++) {
          const r = cli(["export", l.input, "--out", out]);
          let key = `exit ${r.code}`;
          if (r.out !== "") {
            const parsed = JSON.parse(r.out) as { ok: boolean; code?: string };
            key = parsed.ok ? "written" : String(parsed.code);
          }
          tally.set(key, (tally.get(key) ?? 0) + 1);
          if (existsSync(out)) {
            // A write into run/ is allowed only for an export that read nothing from run/.
            const read = policyOf(readFileSync(out, "utf8")) ?? "unknown";
            intoRun.push(read);
            tally.set(`into run/ after reading ${read}`, intoRun.filter((p) => p === read).length);
            unlinkSync(out);
          }
        }
      } finally {
        await flipper.stop().then((flips) => tally.set("flips", flips));
      }
      const summary = JSON.stringify([...tally]);
      expect(tally.get("flips") ?? 0, summary).toBeGreaterThan(0);
      // The race was live: some exports read the real run and were refused for it.
      expect(tally.get("PROOF_OUT") ?? 0, summary).toBeGreaterThan(0);
      // Every write into run/ came from an export that read the other entry only.
      expect(
        intoRun.filter((p) => p !== "pol-else"),
        summary,
      ).toEqual([]);
      expect(readdirSync(l.runDir), summary).toEqual(["RUN.json"]);
    }, 120_000);
  }
});

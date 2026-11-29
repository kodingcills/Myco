/**
 * The shared leak guard, as a CI gate (TIF-98, part 1). In the core smoke set
 * (`SMOKE` in scripts/ci-plan.py), so it runs on every PR whatever the plan mode.
 *
 *  1. Every tracked file is clean outside `src/leak-guard/allowlist.json`.
 *  2. Every outward-bound writer, run on fixtures, produces files and a log that are clean.
 *  3. Revert check: a username, a home path and a key-shaped string seeded into a produced
 *     output, and into a committed fixture, are each caught, fail closed, and no value is
 *     printed (also through the `pnpm leak-guard` CLI).
 *  4. Fail closed: a writer that cannot run, an unreadable output, a malformed, unjustified
 *     or stale allowlist entry are findings, never a pass.
 *
 * All seeded values are generated fakes (`zq...` names, a runtime-assembled key shape).
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostIdentity, type Identity, mergeIdentity } from "../../src/leak-guard/detect.ts";
import {
  ALLOWLIST_PATH,
  type Finding,
  formatFindings,
  scanDir,
  scanTracked,
} from "../../src/leak-guard/scan.ts";
import { PRODUCERS, type Produced, runProducers } from "./produce.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ALLOWLIST = readFileSync(join(ROOT, ALLOWLIST_PATH), "utf8");

/** Seeds: generated fakes, assembled at runtime (no literal leak or key in this file). */
const SEED_USER = ["zq", "leak", "user"].join("");
const SEED_HOST = ["zq", "leak", "host", "-01"].join("");
const SEED_HOME = ["C:", "Users", "Zq Person", "AppData", "x.json"].join("\\");
const SEED_KEY = ["sk", "ant", "api03", "Zq".repeat(14)].join("-");
const SEEDS = { username: SEED_USER, "home-path": SEED_HOME, "key-shaped": SEED_KEY } as const;
const PLANTED: Identity = mergeIdentity(hostIdentity(ROOT), {
  users: [SEED_USER],
  hosts: [SEED_HOST],
});

const made: string[] = [];
const scratch = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `myco-leak-guard-${p}-`));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) {
    try {
      chmodSync(d, 0o700);
    } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

/** No seeded value (in any spelling a JSON encoder would give it) appears in a report. */
function expectNoValue(report: string) {
  for (const v of [...Object.values(SEEDS), SEED_HOST, "Zq Person"]) {
    expect(report.includes(v)).toBe(false);
    expect(report.includes(JSON.stringify(v).slice(1, -1))).toBe(false);
  }
}

function firstFile(dir: string): string {
  const walk = (d: string): string | null => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        const f = walk(p);
        if (f !== null) return f;
      } else if (e.name.endsWith(".json") || e.name.endsWith(".jsonl")) return p;
    }
    return null;
  };
  const f = walk(dir);
  if (f === null) throw new Error("writer produced no JSON file");
  return f;
}

describe("leak guard: the repo and every writer are clean (CI gate, fail closed)", () => {
  it("no tracked file leaks a username, home path, hostname or key outside the allowlist", () => {
    const { findings, files } = scanTracked(ROOT, hostIdentity(ROOT), ALLOWLIST);
    expect(files).toBeGreaterThan(100);
    // file:line class only; run `pnpm leak-guard` locally for the same report.
    expect(formatFindings(findings)).toBe("");
  });

  it("…and none leaks under a GitHub-hosted runner's identity either (a workstation run sees what CI sees)", () => {
    // The detector looks for the scanning host's own home and checkout path in every spelling,
    // so a tracked file can be clean on a workstation and dirty on a runner (a comment quoting
    // the runner's home did exactly that). Built at runtime: no literal home path in this file.
    const runnerPaths = ["home", "Users"].flatMap((root) => {
      const home = ["", root, "runner"].join("/");
      return [home, [home, "work", "Myco", "Myco"].join("/")];
    });
    const ci = mergeIdentity(hostIdentity(ROOT), { users: ["runner"], paths: runnerPaths });
    expect(formatFindings(scanTracked(ROOT, ci, ALLOWLIST).findings)).toBe("");
  });

  it("every outward writer, run on fixtures, writes files and a log with no leak", async () => {
    const counts = new Map<string, number>();
    const result = await runProducers(hostIdentity(ROOT), PRODUCERS, (name, p) => {
      let n = 0;
      const walk = (d: string) => {
        for (const e of readdirSync(d, { withFileTypes: true }))
          e.isDirectory() ? walk(join(d, e.name)) : n++;
      };
      walk(p.outDir);
      counts.set(name, n);
      return p;
    });
    expect(formatFindings(result.findings)).toBe("");
    expect(result.producers).toEqual([
      "episode-export",
      "dataset-export",
      "proof-bundle",
      "outward-helper",
    ]);
    for (const name of result.producers) expect(counts.get(name) ?? 0).toBeGreaterThan(0);
  });
});

describe("leak guard: revert check (seed a leak; the guard must catch it and print no value)", () => {
  for (const [klass, value] of Object.entries(SEEDS)) {
    it(`a ${klass} seeded into each writer's produced output is caught`, async () => {
      const mutate = (_name: string, p: Produced): Produced => {
        appendFileSync(firstFile(p.outDir), `\n{"note":${JSON.stringify(`seeded ${value}`)}}\n`);
        return p;
      };
      const { findings } = await runProducers(PLANTED, PRODUCERS, mutate);
      for (const name of PRODUCERS.map((p) => p.name)) {
        const mine = findings.filter((f) => f.file.startsWith(`writer:${name}/`));
        expect(mine.map((f) => f.class)).toContain(klass);
      }
      expectNoValue(formatFindings(findings));
    });

    it(`a ${klass} seeded into a writer's log is caught`, async () => {
      const mutate = (_n: string, p: Produced): Produced => ({ ...p, log: `${p.log}\n${value}` });
      const { findings } = await runProducers(PLANTED, PRODUCERS, mutate);
      const logs = findings.filter((f) => f.file.endsWith("/<log>"));
      expect(logs.filter((f) => f.class === klass)).toHaveLength(PRODUCERS.length);
      expectNoValue(formatFindings(findings));
    });

    it(`a ${klass} seeded into a committed fixture is caught (file and line, no value)`, () => {
      const repo = scratch("repo");
      execFileSync("git", ["init", "-q"], { cwd: repo });
      mkdirSync(join(repo, "test", "fixtures"), { recursive: true });
      writeFileSync(join(repo, "test", "fixtures", "clean.json"), '{"ok":true}\n');
      writeFileSync(
        join(repo, "test", "fixtures", "seeded.json"),
        `{\n  "ok": true,\n  "path": ${JSON.stringify(value)}\n}\n`,
      );
      execFileSync("git", ["add", "."], { cwd: repo });
      const { findings } = scanTracked(repo, PLANTED, ALLOWLIST, [
        "test/fixtures/clean.json",
        "test/fixtures/seeded.json",
      ]);
      expect(findings).toContainEqual({ file: "test/fixtures/seeded.json", line: 3, class: klass });
      expect(findings.every((f) => f.file === "test/fixtures/seeded.json")).toBe(true);
      expectNoValue(formatFindings(findings));
    });
  }

  it("a hostname seeded into a produced output is caught", async () => {
    const mutate = (_n: string, p: Produced): Produced => {
      appendFileSync(firstFile(p.outDir), `\n{"host":"${SEED_HOST}.local"}\n`);
      return p;
    };
    const { findings } = await runProducers(PLANTED, PRODUCERS, mutate);
    expect(findings.filter((f) => f.class === "hostname")).toHaveLength(PRODUCERS.length);
    expectNoValue(formatFindings(findings));
  });

  it("`pnpm leak-guard` exits 1 on a seeded output dir and prints location and class only", () => {
    const dir = scratch("cli");
    mkdirSync(join(dir, "episodes"));
    writeFileSync(
      join(dir, "episodes", "e.json"),
      [
        '{"a":1,',
        `"u":"${SEED_USER}",`,
        `"p":${JSON.stringify(SEED_HOME)},`,
        `"k":"${SEED_KEY}"}`,
      ].join("\n"),
    );
    // A file NAME that leaks is withheld too.
    writeFileSync(join(dir, `${SEED_USER}.log`), "ok\n");
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(ROOT, "scripts", "leak-guard.ts"),
        "--scan-only",
        "--scan",
        dir,
        "--plant-user",
        SEED_USER,
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    const out = run.stdout + run.stderr;
    expect(out).toContain("--scan#0/episodes/e.json:2 username");
    expect(out).toContain("--scan#0/episodes/e.json:3 home-path");
    expect(out).toContain("--scan#0/episodes/e.json:4 key-shaped");
    expect(out).toMatch(/--scan#0\/<name withheld #\d+>:0 username/);
    expect(out).toContain("leak-guard: FAIL");
    expectNoValue(out);
  });
});

describe("leak guard: fails closed", () => {
  it("a writer that throws is a finding, not a skip", async () => {
    const broken = {
      name: "broken",
      run: (): Produced => {
        throw new Error(`cannot write ${SEED_HOME}`);
      },
    };
    const { findings } = await runProducers(PLANTED, [broken]);
    expect(findings).toEqual([{ file: "writer:broken", line: 0, class: "unscannable" }]);
    expectNoValue(formatFindings(findings));
  });

  it.skipIf(process.getuid?.() === 0)(
    "an output directory that cannot be read is a finding",
    () => {
      const dir = scratch("locked");
      mkdirSync(join(dir, "sub"));
      chmodSync(join(dir, "sub"), 0o000);
      const findings: Finding[] = scanDir(dir, "out", PLANTED);
      chmodSync(join(dir, "sub"), 0o700);
      expect(findings.map((f) => f.class)).toContain("unscannable");
    },
  );

  it("B4: a tracked symlink is scanned as its link text, dangling or live, never followed", () => {
    const repo = scratch("symlink");
    const outside = scratch("target");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(repo, "docs"));
    // Dangling: a macOS home path of a synthetic account (assembled at runtime, never created).
    const dangling = ["", "Users", ["zq", "link", "acct"].join(""), "Library", "x.plist"].join("/");
    symlinkSync(dangling, join(repo, "docs", "a-link"));
    // Live: the target exists and is clean; only the link TEXT names a path that must not leak.
    writeFileSync(join(outside, "clean.txt"), "clean\n");
    symlinkSync(join(outside, "clean.txt"), join(repo, "docs", "b-link"));
    execFileSync("git", ["add", "."], { cwd: repo });
    const modes = execFileSync("git", ["ls-files", "-s"], { cwd: repo, encoding: "utf8" });
    expect(modes.match(/^120000 /gm)?.length).toBe(2);
    const identity = mergeIdentity(PLANTED, { paths: [outside] });
    const { findings } = scanTracked(repo, identity, ALLOWLIST, ["docs/a-link", "docs/b-link"]);
    expect(findings).toEqual([
      { file: "docs/a-link", line: 1, class: "home-path" },
      { file: "docs/b-link", line: 1, class: "home-path" },
    ]);
    const report = formatFindings(findings);
    expect(report.includes(dangling)).toBe(false);
    expect(report.includes(outside)).toBe(false);
    // The full scan (no `only`) sees them too.
    const full = scanTracked(repo, identity, ALLOWLIST).findings.filter(
      (f) => f.class === "home-path",
    );
    expect(full.map((f) => f.file)).toEqual(["docs/a-link", "docs/b-link"]);
  });

  // Root reads any file, so this runs on CI's non-root runners only (V17).
  it.skipIf(process.getuid?.() === 0)(
    "a tracked file that cannot be read is a finding, not a skip (V17)",
    () => {
      const repo = scratch("unreadable");
      execFileSync("git", ["init", "-q"], { cwd: repo });
      writeFileSync(join(repo, "locked.md"), `see ${SEED_HOME}\n`);
      execFileSync("git", ["add", "."], { cwd: repo });
      chmodSync(join(repo, "locked.md"), 0o000);
      const { findings } = scanTracked(repo, PLANTED, ALLOWLIST, ["locked.md"]);
      chmodSync(join(repo, "locked.md"), 0o600);
      expect(findings).toEqual([{ file: "locked.md", line: 0, class: "unscannable" }]);
    },
  );

  it("B4: a tracked file staged but deleted from the working tree is a finding, not a skip", () => {
    const repo = scratch("deleted");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "gone.md"), `see ${SEED_HOME}\n`);
    writeFileSync(join(repo, "kept.md"), "clean\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    rmSync(join(repo, "gone.md"));
    expect(scanTracked(repo, PLANTED, ALLOWLIST, ["gone.md", "kept.md"]).findings).toEqual([
      { file: "gone.md", line: 0, class: "missing" },
    ]);
    // A dangling symlink is NOT missing: it is scanned as its link text.
    symlinkSync("nowhere", join(repo, "gone.md"));
    expect(scanTracked(repo, PLANTED, ALLOWLIST, ["gone.md"]).findings).toEqual([]);
  });

  it("a tracked file whose NAME leaks is a finding, with the name withheld (V7)", () => {
    const repo = scratch("name");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const leaky = `notes-${SEED_USER}.md`;
    writeFileSync(join(repo, leaky), "clean\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    const { findings } = scanTracked(repo, PLANTED, ALLOWLIST, [leaky]);
    expect(findings).toEqual([{ file: "<name withheld #0>", line: 0, class: "username" }]);
    expectNoValue(formatFindings(findings));
  });

  it("an entry IN USE still needs its justification: without one it is rejected, not honoured", () => {
    const repo = scratch("justify");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    // A planted placeholder home path (account `zqx`), assembled at runtime.
    writeFileSync(join(repo, "doc.md"), `see ${["", "home", "zqx", "notes"].join("/")}\n`);
    execFileSync("git", ["add", "."], { cwd: repo });
    const run = (allowlist: object) =>
      scanTracked(repo, PLANTED, JSON.stringify(allowlist))
        .findings.map((f) => f.class)
        .sort();
    const reason = "a documented placeholder account";
    expect(run({ accounts: [{ account: "zqx", reason }], files: [] })).toEqual([]);
    expect(run({ accounts: [{ account: "zqx", reason: "" }], files: [] })).toEqual([
      "allowlist",
      "home-path",
    ]);
    expect(run({ accounts: [{ account: "zqx", reason: "short" }], files: [] })).toEqual([
      "allowlist",
      "home-path",
    ]);
    const file = { file: "doc.md", classes: ["home-path"] };
    expect(run({ accounts: [], files: [{ ...file, reason }] })).toEqual([]);
    expect(run({ accounts: [], files: [{ ...file, reason: "short" }] })).toEqual([
      "allowlist",
      "home-path",
    ]);
  });

  it("a malformed allowlist, an unjustified entry and a stale entry are findings", () => {
    const repo = scratch("allow");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "clean\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    const run = (allowlist: string) =>
      scanTracked(repo, PLANTED, allowlist).findings.map((f) => f.class);
    expect(run("{not json")).toEqual(["allowlist"]);
    expect(run(JSON.stringify({ accounts: [{ account: "zqx", reason: "" }], files: [] }))).toEqual([
      "allowlist",
    ]);
    expect(
      run(
        JSON.stringify({
          accounts: [],
          files: [{ file: "a.txt", classes: ["nope"], reason: "long enough reason" }],
        }),
      ),
    ).toEqual(["allowlist"]);
    // Well-formed but suppressing nothing: stale.
    expect(
      run(
        JSON.stringify({
          accounts: [{ account: "zqx", reason: "a placeholder in docs" }],
          files: [],
        }),
      ),
    ).toEqual(["allowlist"]);
    expect(
      run(
        JSON.stringify({
          accounts: [],
          files: [{ file: "a.txt", classes: ["home-path"], reason: "quotes a benchmark path" }],
        }),
      ),
    ).toEqual(["allowlist"]);
    // A host-dependent (username/hostname) file entry cannot be proven stale off its machine.
    expect(
      run(
        JSON.stringify({
          accounts: [],
          files: [{ file: "a.txt", classes: ["username"], reason: "first-name doc anchor slug" }],
        }),
      ),
    ).toEqual([]);
  });

  it("the committed allowlist justifies every entry", () => {
    const parsed = JSON.parse(ALLOWLIST) as {
      accounts: { reason: string }[];
      files: { reason: string }[];
    };
    for (const e of [...parsed.accounts, ...parsed.files])
      expect(e.reason.trim().length).toBeGreaterThanOrEqual(10);
    expect(statSync(join(ROOT, ALLOWLIST_PATH)).isFile()).toBe(true);
  });
});

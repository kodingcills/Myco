/**
 * #604 F3: a repo-wide guard that every test subprocess which could reach a live `claude`
 * launch runs with the trap `claude` first on PATH, `VITEST: "1"`, an explicit env and a
 * timeout (the three locks of `test/pilot/launch-guard.test.ts`, PR #598 round 2, D2). It scans
 * `src/`, `scripts/` and `test/`; the scanner is `test/subprocess-guard-scan.ts`, and its rules
 * are shown here on synthetic sources too, so a weakened rule fails this file.
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  constDefinition,
  guardProblems,
  hasInlineTrap,
  hasTrap,
  liveCapable,
  liveScripts,
  relativeImports,
  stripComments,
  subprocessCalls,
  TRAP_HELPERS,
  tsFiles,
  VITEST_HELPERS,
} from "./subprocess-guard-scan.ts";
import { trapClaude } from "./trap-claude.ts";

const ROOT = join(import.meta.dirname, "..");
const SELF = new Set(
  ["subprocess-guard.test.ts", "subprocess-guard-scan.ts"].map((f) => join(ROOT, "test", f)),
);

describe("#604 F3: the repo's tests", () => {
  const live = liveScripts(ROOT);

  it("finds the live-capable scripts by import graph (the known launch CLIs among them)", () => {
    for (const s of ["m2-r1-pilot.ts", "m2-corrections-ab-run.ts", "m2-hcu-shell-run.ts"])
      expect(live).toContain(s);
  });

  it("every test subprocess that could reach a live claude has the trap, VITEST, an env and a timeout", () => {
    const problems = tsFiles(join(ROOT, "test"))
      .filter((f) => !SELF.has(f))
      .flatMap((f) => guardProblems(relative(ROOT, f), readFileSync(f, "utf8"), live))
      .map((p) => `${p.file}:${p.line}: ${p.why}`);
    expect(problems).toEqual([]);
  });

  it("each shared trap helper is itself a trap (and trapClaude sets VITEST)", () => {
    for (const [name, file] of Object.entries(TRAP_HELPERS)) {
      const src = readFileSync(join(ROOT, file), "utf8");
      expect(src, file).toMatch(new RegExp(`export function ${name}\\(`));
      expect(hasInlineTrap(src), file).toBe(true);
    }
    // In code, not in a comment (#890 VF-16: the doc comment alone used to satisfy this).
    for (const file of Object.values(VITEST_HELPERS))
      expect(stripComments(readFileSync(join(ROOT, file), "utf8"))).toMatch(/\bVITEST: "1"/);
  });

  it("#890 VF-16, N-5: trapClaude().env() always has VITEST=1 and the trap first on PATH", () => {
    const t = trapClaude("myco-guard-trap-");
    const overs: Record<string, string>[] = [
      {},
      { VITEST: "0" },
      { PATH: "/elsewhere" },
      { HOME: "/h", X: "y" },
    ];
    for (const over of overs) {
      const env = t.env(over);
      expect(env.VITEST, JSON.stringify(over)).toBe("1");
      expect(env.PATH?.split(":")[0], JSON.stringify(over)).toBe(t.dir);
    }
    expect(t.env({ PATH: "/elsewhere" }).PATH).toBe(`${t.dir}:/elsewhere`);
    expect(t.env({ HOME: "/h", X: "y" })).toMatchObject({ HOME: "/h", X: "y" });
  });

  it("the scan reaches the files that run those scripts (not vacuous)", () => {
    const inScope = tsFiles(join(ROOT, "test"))
      .filter((f) => !SELF.has(f))
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        return live.some((s) => src.includes(s)) && subprocessCalls(src).length > 0;
      })
      .map((f) => relative(ROOT, f));
    for (const f of [
      "test/pilot/launch-guard.test.ts",
      "test/pilot/ab-stage0-cases.ts",
      "test/baseline/hcu-shell-live/cli.test.ts",
      "test/pilot/transient-durability.test.ts",
    ])
      expect(inScope).toContain(f);
  });
});

// ---------------------------------------------------------------------------------------------
// The rules, on synthetic sources
// ---------------------------------------------------------------------------------------------

/** `${name}` as source text (a template placeholder inside the synthetic sources). */
const v = (name: string) => `\${${name}}`;

const TRAP = [
  'const TRAP = tmp("t-");',
  'writeFileSync(join(TRAP, "claude"), "#!/bin/sh\\nexit 97\\n");',
  'chmodSync(join(TRAP, "claude"), 0o755);',
  `const env = { PATH: \`${v("TRAP")}:${v("process.env.PATH")}\`, HOME: tmp(), VITEST: "1" };`,
].join("\n");
const CALL =
  'spawnSync("npx", ["tsx", "scripts/live.ts"], { env, encoding: "utf8", timeout: 45_000 });';
const good = `${TRAP}\n${CALL}\n`;
const why = (src: string) => guardProblems("t.ts", src, ["live.ts"]).map((p) => p.why);

describe("#604 F3: the guard's rules", () => {
  it("a file with the trap, VITEST, env and timeout passes", () => {
    expect(why(good)).toEqual([]);
  });

  it("flags a missing timeout", () => {
    expect(why(good.replace(", timeout: 45_000", ""))).toEqual(["spawnSync has no timeout"]);
  });

  it("flags a missing env, and process.env passed whole", () => {
    expect(why(good.replace("{ env, ", "{ "))).toEqual(["spawnSync passes no explicit env"]);
    expect(why(good.replace("{ env, ", "{ env: process.env, "))).toEqual([
      "spawnSync passes process.env whole (the trap PATH and VITEST must be what the child gets)",
    ]);
    expect(why(good.replace("{ env, ", "{ env: { ...process.env, VITEST: '1' }, "))).toHaveLength(
      1,
    );
    // Reading one variable is fine.
    expect(why(good.replace("{ env, ", "{ env: { HOME: process.env.HOME }, "))).toEqual([]);
  });

  it("flags a missing VITEST and a missing trap", () => {
    expect(why(good.replace('VITEST: "1"', 'X: "1"'))).toEqual([
      'runs live.ts without VITEST: "1"',
    ]);
    // Without the trap first on PATH, or without a complete trap, the call's own PATH is not a
    // trap-first PATH either.
    const noTrap = [
      "spawnSync sets a PATH that does not start with the trap directory",
      "runs live.ts without a trap claude first on PATH",
    ];
    expect(why(good.replace(`\`${v("TRAP")}:`, `\`${v("process.env.PATH")}:`))).toEqual(noTrap);
    expect(why(good.replace('chmodSync(join(TRAP, "claude"), 0o755);', ""))).toEqual(noTrap);
    expect(hasTrap(TRAP)).toBe(true);
    expect(hasTrap(TRAP.replace('"claude"), "#!', '"claudex"), "#!'))).toBe(false);
  });

  it("a trap through a bound path, or `PATH = ...delimiter`, counts; half a trap does not", () => {
    const [dir, delim, before] = [v("dir"), v("delimiter"), v("before")];
    const bound = [
      'const bin = join(dir, "claude");',
      'writeFileSync(bin, "#!/bin/sh\\nexit 97\\n");',
      "chmodSync(bin, 0o755);",
      `process.env.PATH = \`${dir}${delim}${before}\`;`,
    ].join("\n");
    expect(hasInlineTrap(bound)).toBe(true);
    expect(hasInlineTrap(bound.replace("chmodSync(bin, 0o755);", ""))).toBe(false);
    expect(hasInlineTrap(bound.replace(`\`${dir}${delim}`, `\`${v("other")}${delim}`))).toBe(false);
    expect(
      hasInlineTrap(bound.replace(`\`${dir}${delim}${before}\``, `\`${before}:${dir}\``)),
    ).toBe(false);
  });

  it("a call that sets PATH itself must put the trap directory first", () => {
    const own = `${TRAP}\nspawnSync("npx", ["tsx", "scripts/live.ts"], { env: { PATH: process.env.PATH ?? "", VITEST: "1" }, timeout: 1 });\n`;
    expect(why(own)).toEqual(["spawnSync sets a PATH that does not start with the trap directory"]);
    const later = `${TRAP}\nspawnSync("npx", ["tsx", "scripts/live.ts"], { env: { PATH: \`${v("before")}:${v("TRAP")}\`, VITEST: "1" }, timeout: 1 });\n`;
    expect(why(later)).toEqual([
      "spawnSync sets a PATH that does not start with the trap directory",
    ]);
    const first = `${TRAP}\nspawnSync("npx", ["tsx", "scripts/live.ts"], { env: { PATH: \`${v("TRAP")}:x\`, VITEST: "1" }, timeout: 1 });\n`;
    expect(why(first)).toEqual([]);
    // A trapClaude() result: its env() or `${t.dir}` first.
    const use = 'import { trapClaude } from "../trap-claude.ts";\nconst t = trapClaude();\n';
    const viaDir = `${use}spawnSync("npx", ["tsx", "scripts/live.ts"], { env: { PATH: \`${v("t.dir")}:x\`, VITEST: "1" }, timeout: 1 });\n`;
    expect(why(viaDir)).toEqual([]);
    expect(why(viaDir.replace(v("t.dir"), v("other")))).toEqual([
      "spawnSync sets a PATH that does not start with the trap directory",
    ]);
    // process.env.PATH is the trap-first PATH only in a file using useClaudeTrap.
    const hcu = `import { useClaudeTrap } from "./helpers.ts";\nconst h = useClaudeTrap();\nspawnSync("bash", ["-c", s], { env: { PATH: process.env.PATH ?? "", VITEST: "1" }, timeout: 1 });\n// scripts/live.ts\n`;
    expect(why(hcu)).toEqual([]);
  });

  it("a shared helper counts only when imported from its own file and called", () => {
    const use = 'import { trapClaude } from "../trap-claude.ts";\nconst trap = trapClaude();\n';
    expect(hasTrap(use)).toBe(true);
    expect(hasTrap(use.replace("const trap = trapClaude();", ""))).toBe(false);
    expect(hasTrap(use.replace("../trap-claude.ts", "./elsewhere.ts"))).toBe(false);
    const call = 'spawnSync("npx", ["tsx", "scripts/live.ts"], { env: trap.env(), timeout: 1 });';
    expect(why(`${use}${call}\n`)).toEqual([]);
    // useClaudeTrap is a trap but sets no VITEST: the file must set it itself.
    const hcu = `import { useClaudeTrap } from "./helpers.ts";\nconst t = useClaudeTrap();\n${call}\n`;
    expect(why(hcu)).toEqual(['runs live.ts without VITEST: "1"']);
    expect(why(hcu.replace("env: trap.env()", 'env: { VITEST: "1" }'))).toEqual([]);
  });

  it("follows the script path and the options through constants", () => {
    const viaConst = `${TRAP}\nconst CLI = join(ROOT, "scripts", "live.ts");\nconst opts = { env, timeout: 1 };\nspawnSync(process.execPath, ["--import", "tsx", CLI], opts);\n`;
    expect(why(viaConst)).toEqual([]);
    expect(why(viaConst.replace("{ env, timeout: 1 }", "{ env }"))).toEqual([
      "spawnSync has no timeout",
    ]);
    // A multi-line arrow helper, as the repo's tests write it.
    const helper = `${TRAP}\nconst CLI = "scripts/live.ts";\nconst cli = (a: string[]) =>\n  spawnSync("npx", ["tsx", CLI, ...a], {\n    env,\n  });\n`;
    expect(why(helper)).toEqual(["spawnSync has no timeout"]);
  });

  it("checks runner calls in an in-scope file even when the script comes in as a parameter", () => {
    const param = `${TRAP}\n// runs scripts/live.ts\nconst run = (script: string) => execFileSync("node", [script], { env });\n`;
    expect(why(param)).toEqual(["execFileSync has no timeout"]);
  });

  it("every subprocess callee is seen; methods named exec/spawn are not", () => {
    for (const callee of ["spawnSync", "execFileSync", "execSync", "spawn", "execFile", "exec"])
      expect(why(good.replace("spawnSync(", `${callee}(`))).toEqual([]);
    for (const callee of ["spawnSync", "execFileSync", "execSync", "spawn", "execFile", "exec"])
      expect(
        why(good.replace("spawnSync(", `${callee}(`).replace(", timeout: 45_000", "")),
      ).toEqual([`${callee} has no timeout`]);
    expect(subprocessCalls("re.exec(x); o.spawn(y); fakeSpawn(z);")).toEqual([]);
  });

  it("a file that never names a live-capable script, or never spawns, is out of scope", () => {
    expect(why(CALL.replace("live.ts", "other.ts"))).toEqual([]);
    expect(why('const x = "scripts/live.ts";\n')).toEqual([]);
    // A non-runner call (git) that names no live script is not checked.
    expect(why(`${good}\nspawnSync("git", ["status"], { cwd: dir });\n`)).toEqual([]);
  });

  it("liveCapable: a module naming the claude command, and every module importing it, transitively", () => {
    const sources = new Map([
      ["/r/src/deps.ts", 'export const cmd = { command: "claude" };'],
      ["/r/src/mid.ts", 'import { cmd } from "./deps.ts";'],
      ["/r/scripts/top.ts", 'import "../src/mid.ts";'],
      ["/r/scripts/lazy.ts", 'const m = await import("../src/mid.ts");'],
      ["/r/scripts/reexp.ts", 'export { cmd } from "../src/deps.ts";'],
      ["/r/scripts/clean.ts", 'import { x } from "../src/other.ts";'],
      ["/r/src/other.ts", 'export const x = "claudette";'],
    ]);
    expect([...liveCapable(sources)].sort()).toEqual([
      "/r/scripts/lazy.ts",
      "/r/scripts/reexp.ts",
      "/r/scripts/top.ts",
      "/r/src/deps.ts",
      "/r/src/mid.ts",
    ]);
    expect(relativeImports("/r/a/b.ts", 'import { y } from "../c/d.ts";')).toEqual(["/r/c/d.ts"]);
  });

  it("a constant resolves to the definition in scope at the call", () => {
    const scoped = `${TRAP}\nconst cli = (env: Record<string, string>) =>\n  spawnSync("npx", ["tsx", "scripts/live.ts"], { env, timeout: 1 });\nit("x", () => {\n  const env = { PATH: "/bin" };\n});\n`;
    // The later, indented \`env\` belongs to another test: it is not the call's.
    expect(why(scoped)).toEqual([]);
    expect(constDefinition("  const a = 1;\nf(a);\nconst a = 2;\n", "a", 15)?.trim()).toBe("1");
    expect(constDefinition("f(a);\n  const a = 1;\nconst a = 2;\n", "a", 0)?.trim()).toBe("2");
    // A comment naming PATH is not a PATH the call sets.
    const commented = `${TRAP}\nspawnSync("npx", ["tsx", "scripts/live.ts"], {\n  env,\n  // PATH: "/bin" was the old value\n  timeout: 1,\n});\n`;
    expect(why(commented)).toEqual([]);
  });

  it("constDefinition reads one statement", () => {
    const src = 'const A = join(ROOT, "x.ts");\nconst B = {\n  timeout: 1,\n};\nconst C = 2;\n';
    expect(constDefinition(src, "A")?.trim()).toBe('join(ROOT, "x.ts")');
    expect(constDefinition(src, "B")).toContain("timeout: 1");
    expect(constDefinition(src, "B")).not.toContain("C = 2");
    expect(constDefinition(src, "Z")).toBeNull();
  });
});

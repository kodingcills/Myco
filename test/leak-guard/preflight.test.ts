/**
 * The builder preflight (TIF-98, part 3): `pnpm leak-guard` runs the same checks CI runs, with
 * the same writers, and every builder-facing document requires it before every push.
 *
 *  1. `pnpm leak-guard` is `tsx scripts/leak-guard.ts`.
 *  2. On the repo it scans every tracked file AND runs every producer CI runs (`PRODUCERS`),
 *     prints the summary and `leak-guard: PASS`, and exits 0. A usage error exits 2 (the exit-1
 *     case, findings, is `leak-guard.test.ts`).
 *  3. AGENTS.md, CONTRIBUTING.md, the PR template and the builder brief template
 *     (`docs/agents/builder-briefs.md`) require it before every push, with the result stated in
 *     a PR comment; the verifier brief keeps the verifier's own leak check.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PRODUCERS } from "./produce.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const preflight = (args: readonly string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", join(ROOT, "scripts", "leak-guard.ts"), ...args],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );

describe("`pnpm leak-guard`: the builder preflight runs CI's checks", () => {
  it("is the package script `tsx scripts/leak-guard.ts`", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["leak-guard"]).toBe("tsx scripts/leak-guard.ts");
  });

  it("scans every tracked file and runs every producer CI runs, then passes (exit 0)", () => {
    const run = preflight([]);
    const out = run.stdout + run.stderr;
    expect(run.status, out).toBe(0);
    const summary = /leak-guard: (\d+) tracked file\(s\), (\d+) writer\(s\) \[([^\]]*)\]/.exec(out);
    expect(summary, out).not.toBeNull();
    expect(Number(summary?.[1])).toBeGreaterThan(1000);
    expect(summary?.[3]?.split(", ")).toEqual(PRODUCERS.map((p) => p.name));
    expect(Number(summary?.[2])).toBe(PRODUCERS.length);
    expect(out).toContain("leak-guard: PASS");
  }, 120_000);

  it("a usage error exits 2 and prints the usage", () => {
    for (const args of [["--scan"], ["--scan-only"], ["--bogus"]]) {
      const run = preflight(args);
      expect(run.status, args.join(" ")).toBe(2);
      expect(run.stderr).toContain("usage: pnpm leak-guard");
    }
  });
});

describe("every builder-facing document requires the preflight before every push", () => {
  it("AGENTS.md: a preflight section, before every push, result stated in the PR comment", () => {
    const text = read("AGENTS.md");
    expect(text).toContain("### Leak guard preflight (TIF-98, required before every push)");
    expect(text).toContain(
      "Run `pnpm leak-guard` before every push and state the result in your PR comment",
    );
    expect(text).toContain("`src/leak-guard/serialize.ts`");
  });

  it("CONTRIBUTING.md and the PR template", () => {
    expect(read("CONTRIBUTING.md")).toContain("### Before you push: the leak guard (TIF-98)");
    expect(read("CONTRIBUTING.md")).toMatch(/Run it before \*\*every\*\* push/);
    expect(read(".github/PULL_REQUEST_TEMPLATE.md")).toContain(
      "- [ ] `pnpm leak-guard` passes before every push (result stated in a PR comment)",
    );
  });

  it("the builder brief template has the preflight, the stated result and the stop rule", () => {
    const brief = read("docs/agents/builder-briefs.md");
    expect(brief).toContain("**Preflight before EVERY push.** Run `pnpm leak-guard`");
    expect(brief).toContain("`leak-guard: PASS @ <sha8>`");
    expect(brief).toContain("**On a guard block or tool refusal:** stop and report");
    expect(brief).toContain("`src/leak-guard/serialize.ts`");
  });

  it("verifiers keep their own leak check (defence in depth)", () => {
    expect(read("docs/agents/verifier-briefs.md")).toContain("**Leak check (your own).**");
  });
});

/**
 * `examples/planner/` cannot rot (newcomer-path ruling 2026-12-11 04:35Z). The three
 * `myco plan run` lines a newcomer copies, from docs/planner/plan-run.md "Try it" and the
 * README's Getting started block, are the same lines, and each one, run here as written from
 * the repo root, exits 0 with an `ALL_VERIFIED` trace in which every step of the example plan
 * was verified and accepted by the real gate. No model, no network, no VM: the scripted agent
 * copies fixture state and the recorded proposer replays a recording.
 *
 * Each line makes its own directories with `mktemp -d`. macOS `mktemp -d` ignores `TMPDIR`,
 * so the test puts a `mktemp` first on `PATH` that answers only `mktemp -d`, with a fresh
 * directory under a scratch directory per line (any other use exits 97 and fails the line).
 * The test can then find the trace the line wrote, and the scratch directory is removed after.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../helpers/tmp.ts";
import { markedBlock } from "../init/newcomer-lib.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");
const EXAMPLES = "examples/planner";

/** The commands of the first ```sh block under `## <heading>` (comments and blanks dropped). */
function firstShBlock(markdown: string, heading: string): string[] {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start === -1) throw new Error(`no "## ${heading}"`);
  const end = markdown.indexOf("\n## ", start + 1);
  const section = markdown.slice(start, end === -1 ? undefined : end);
  const block = /```sh\n([\s\S]*?)```/.exec(section);
  if (block === null) throw new Error(`no sh block under "## ${heading}"`);
  return (block[1] ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

function filesNamed(dir: string, name: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...filesNamed(p, name));
    else if (entry === name) out.push(p);
  }
  return out;
}

/** The system mktemp, found once, before the shim is on PATH. */
const MKTEMP = spawnSync("bash", ["-c", "command -v mktemp"], { encoding: "utf8" }).stdout.trim();

/** A bin dir whose `mktemp -d` makes a fresh directory under `root`; anything else exits 97. */
function mktempShim(root: string): string {
  const bin = join(root, "bin");
  const made = join(root, "made");
  mkdirSync(bin);
  mkdirSync(made);
  const shim = join(bin, "mktemp");
  writeFileSync(
    shim,
    `#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "-d" ] || exit 97\nexec '${MKTEMP}' -d '${made}/tmp.XXXXXX'\n`,
  );
  chmodSync(shim, 0o755);
  return bin;
}

const docLines = firstShBlock(read("docs/planner/plan-run.md"), "Try it");
const readmeLines = markedBlock(read("README.md"), "readme-getting-started").filter((l) =>
  l.startsWith("pnpm myco plan run "),
);

interface Trace {
  schema: string;
  source: string;
  approval: string;
  exit: { code: number; name: string };
  verified: string[];
  rounds: { stepId: string; verdict: string; accepted: boolean }[];
}

describe("examples/planner: the documented plan runs end ALL_VERIFIED", () => {
  it("the plan-run.md walkthrough and the README's Getting started run the same three lines", () => {
    expect(docLines).toHaveLength(3);
    expect(readmeLines).toEqual(docLines);
    for (const line of docLines) {
      // Approval is never implicit: each line names it.
      expect(line, line).toMatch(
        / --approve-all | --approvals examples\/planner\/approvals\.json /,
      );
      expect(line, line).toContain(` --agent scripted:${EXAMPLES}/agent.json `);
      expect(line, line).toMatch(/ > \/dev\/null$/);
    }
  });

  it("the recording replays the same plan the plan file holds", () => {
    const plan = JSON.parse(read(`${EXAMPLES}/plan.json`)) as unknown;
    const recording = JSON.parse(read(`${EXAMPLES}/recorded-goal.json`)) as {
      goal: string;
      response: string;
    };
    expect(JSON.parse(recording.response)).toEqual(plan);
    // The README and plan-run.md pass the recorded goal word for word.
    const recorded = docLines.find((l) => l.includes("--recorded "));
    expect(recorded).toContain(`--goal "${recording.goal}"`);
  });

  it.each(docLines.map((line, i) => [i + 1, line] as const))(
    "line %i exits 0 as written, with every step verified by the gate",
    (_, line) => {
      const scratch = tempDir("myco-plan-example-");
      expect(MKTEMP).toMatch(/^\/.*mktemp$/);
      const bin = mktempShim(scratch);
      const r = spawnSync("bash", ["-c", line], {
        cwd: REPO,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          MYCO_PLANNER_SEAL_STORE: tempDir("myco-plan-example-seals-"),
        },
        encoding: "utf8",
        timeout: 90_000,
      });
      expect(r.status, `${line}\n${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stderr).toContain("myco plan run: ALL_VERIFIED (exit 0)");

      const traces = filesNamed(scratch, "trace.json");
      expect(traces, "the line wrote exactly one trace under its own mktemp dir").toHaveLength(1);
      const trace = JSON.parse(readFileSync(traces[0] as string, "utf8")) as Trace;
      expect(trace.schema).toBe("myco.planner.run-trace/1");
      expect(trace.exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
      expect(trace.source).toBe(line.includes("--recorded ") ? "recorded-proposer" : "plan-file");
      expect(trace.approval).toBe(line.includes("--approvals ") ? "approvals-file" : "approve-all");
      expect([...trace.verified].sort()).toEqual(["bread", "eggs", "milk"]);
      expect(trace.verified[0]).toBe("milk");
      expect(trace.rounds).toHaveLength(3);
      for (const round of trace.rounds)
        expect(round, round.stepId).toMatchObject({ verdict: "verified", accepted: true });
    },
    120_000,
  );
});

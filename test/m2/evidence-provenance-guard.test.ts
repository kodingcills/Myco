import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { manifest, r1Trials, type Trial, writePack } from "./pack-fixture.ts";

// CLAUDE.md §6: simulated, MOCK, smoke and plumbing rows are never evidence.
// `scripts/m2-evidence-check.ts` is the gate every committed m2 evidence pack goes through. It
// also runs in `m2 evidence and scorecard`, which is not a required check; this file runs it in
// the required `check` job (its name puts it in the safety set, so every PR runs it).
//
// Two parts:
//  1. the committed packs under docs/research/experiments/m2-* pass the checker;
//  2. an R1 pack that passes the checker cleanly is refused, with the reason asserted, when it
//     is marked simulated or experiment-only, when its rows come from a planner that is not a
//     Claude model (a scripted or mock planner), and when a row carries a label the closed row
//     schema does not know (`simulated`, `smoke`, `plumbing`, `provenance`).
//
// Not covered here: directories without the m2- prefix (the script does not read them), and
// rows that never become a committed pack (the R1 bar's own refusals are under test/benchmark/).

const repo = resolve(import.meta.dirname, "..", "..");
const experiments = join(repo, "docs", "research", "experiments");
const tsx = join(repo, "node_modules", ".bin", "tsx");

interface PackResult {
  pack: string;
  result: { ok: boolean; errors: string[] };
}

function check(root?: string): { status: number | null; out: string; packs: PackResult[] } {
  const args = [join(repo, "scripts", "m2-evidence-check.ts"), "--all"];
  if (root !== undefined) args.push("--root", root);
  // The JSON report goes to a file, not a pipe: the checker writes it and then calls
  // process.exit(), and on macOS a pipe write is asynchronous, so a report larger than the
  // pipe buffer (a dozen fixture packs is about 90 KB) would be cut off. File writes are
  // synchronous on every platform.
  const outDir = mkdtempSync(join(tmpdir(), "evidence-guard-out-"));
  const outFile = join(outDir, "report.json");
  const fd = openSync(outFile, "w");
  let res: ReturnType<typeof spawnSync>;
  try {
    res = spawnSync(tsx, args, {
      cwd: repo,
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", fd, "pipe"],
    });
  } finally {
    closeSync(fd);
  }
  const stdout = readFileSync(outFile, "utf8");
  rmSync(outDir, { recursive: true, force: true });
  let packs: PackResult[] = [];
  try {
    packs = (JSON.parse(stdout) as { packs: PackResult[] }).packs;
  } catch {
    // Left empty: the assertions below then fail with the output attached.
  }
  const spawnError = res.error === undefined ? "" : `\nspawn error: ${res.error.message}`;
  return { status: res.status, out: `${stdout}\n${String(res.stderr)}${spawnError}`, packs };
}

describe("committed evidence packs pass the evidence checker", () => {
  test("there is at least one committed m2 pack, and every one passes", () => {
    const packs = readdirSync(experiments).filter(
      (e) => e.startsWith("m2-") && statSync(join(experiments, e)).isDirectory(),
    );
    expect(packs.length).toBeGreaterThan(0);
    const { status, out } = check();
    expect(status, out).toBe(0);
  });
});

/** The fixture R1 pack's trials with `edit` applied to every arm row (or only the first). */
function editRows(edit: (row: Record<string, unknown>) => void, firstOnly = false): Trial[] {
  return r1Trials().map((t, i) => {
    if (firstOnly && i > 0) return t;
    const arm = { ...t.arm } as Record<string, unknown>;
    edit(arm);
    return { ...t, arm: arm as unknown as Trial["arm"] };
  });
}

/** Each planted pack, by directory name, and the reason the checker must give for it. */
const PLANTS: ReadonlyArray<{
  name: string;
  label: string;
  trials: () => Trial[];
  after?: (dir: string) => void;
  reason: RegExp;
  /** The pack is otherwise valid, so every error the checker gives is this refusal. */
  only?: true;
}> = [
  {
    name: "m2-fx-simulated-marker",
    label: "a SIMULATED marker file",
    trials: r1Trials,
    after: (d) => writeFileSync(join(d, "SIMULATED"), ""),
    // The pack layout check refuses the stray file too; the provenance reason must be there.
    reason: /^provenance: .*SIMULATED marker/,
  },
  {
    name: "m2-fx-experiment-marker",
    label: "an EXPERIMENT marker file",
    trials: r1Trials,
    after: (d) => writeFileSync(join(d, "EXPERIMENT"), ""),
    reason: /^provenance: .*EXPERIMENT marker/,
  },
  {
    name: "m2-fx-experiment-row",
    label: "a row labelled experiment-only",
    trials: () =>
      editRows(
        (r) =>
          Object.assign(r, {
            experiment: { id: "corrections-ab", stage: 1, arm: "off", seed: "s1" },
          }),
        true,
      ),
    reason: /^provenance: 1 arm row\(s\) labelled experiment-only/,
  },
  {
    name: "m2-fx-scripted-planner",
    label: "rows from a scripted planner",
    trials: () => editRows((r) => Object.assign(r, { plannerModelId: "simulated:scripted" })),
    reason: /^provenance: 100 arm row\(s\) without evidence provenance/,
    only: true,
  },
  {
    name: "m2-fx-mock-planner",
    label: "rows from a mock planner",
    trials: () => editRows((r) => Object.assign(r, { plannerModelId: "mock" })),
    reason: /^provenance: 100 arm row\(s\) without evidence provenance/,
    only: true,
  },
  {
    name: "m2-fx-one-mock-row",
    label: "one row from a MOCK planner among Claude rows",
    // The ledger check also refuses a mixed planner; the provenance reason must be there.
    trials: () => editRows((r) => Object.assign(r, { plannerModelId: "MOCK" }), true),
    reason: /^provenance: 1 arm row\(s\) without evidence provenance/,
  },
  {
    name: "m2-fx-plumbing-row",
    label: "a plumbing-check row",
    trials: () => editRows((r) => Object.assign(r, { plumbing: true }), true),
    reason: /1 plumbing-check row\(s\) .*never evidence/,
  },
  // No row field marks a row simulated, smoke or mock: the arm row schema is closed, so a row
  // carrying such a label is refused as an unknown property.
  ...(["simulated", "smoke", "provenance"] as const).map((field) => ({
    name: `m2-fx-row-${field}`,
    label: `a row carrying a ${field} label (closed row schema)`,
    trials: () =>
      editRows((r) => Object.assign(r, { [field]: field === "provenance" ? "mock" : true }), true),
    reason: new RegExp(`unexpected property "${field}"`),
  })),
];

describe("an evidence pack is refused on provenance, with the reason", () => {
  let packs: PackResult[] = [];
  let out = "";
  let root = "";
  afterAll(() => {
    // The root sits in its own temp directory; remove that whole directory.
    if (root !== "") rmSync(dirname(root), { recursive: true, force: true });
  });
  beforeAll(() => {
    // One checker run over every planted pack and a clean control, side by side.
    root = join(mkdtempSync(join(tmpdir(), "evidence-guard-")), "experiments");
    mkdirSync(root);
    writePack("m2-fx-clean", r1Trials(), manifest(), root);
    for (const p of PLANTS) {
      const dir = writePack(p.name, p.trials(), manifest(), root);
      p.after?.(dir);
    }
    const res = check(root);
    packs = res.packs;
    out = res.out;
  }, 120_000);

  const resultFor = (name: string) => {
    const hit = packs.find((p) => p.pack.endsWith(name));
    if (hit === undefined) throw new Error(`no result for ${name}\n${out}`);
    return hit.result;
  };

  test("the clean fixture R1 pack passes (the refusals below are the plants)", () => {
    expect(resultFor("m2-fx-clean"), out).toEqual(
      expect.objectContaining({ ok: true, errors: [] }),
    );
  });

  for (const p of PLANTS)
    test(`${p.label} is refused`, () => {
      const r = resultFor(p.name);
      expect(r.ok, out).toBe(false);
      expect(
        r.errors.some((e) => p.reason.test(e)),
        JSON.stringify(r.errors),
      ).toBe(true);
      if (p.only) expect(r.errors.filter((e) => !p.reason.test(e))).toEqual([]);
    });
});

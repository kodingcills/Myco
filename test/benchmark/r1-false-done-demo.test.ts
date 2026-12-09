/**
 * The false-done demo (src/benchmark/upstream/r1-false-done-demo.ts, r1-false-done-page.ts) on
 * synthetic measured-R1 roots in temp dirs: RECORD.md, supervise/ledger.tsv and the DONE hook's
 * `myco-decisions/<run id>.jsonl` laid out as the driver, supervisor and recorder write them.
 * Grading goes through `gradeMeasuredR1Root` with its `gradeRun` seam faked (no run stamp, no
 * VM). The real root is never touched.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildFalseDoneDemo,
  type FalseDoneDemo,
  GATE_ARM,
  missDiscrepancy,
  NO_GATE_ARM,
  ROOT_CAUSE_URL,
  SELF_CHECK_ARM,
} from "../../src/benchmark/upstream/r1-false-done-demo.ts";
import {
  missSentence,
  partialScoreSentence,
  refusedButPassedSentence,
  refusedThenAcceptedSentence,
  renderFalseDoneStoryboard,
  scopeSentence,
  uncertainCatchesSentence,
} from "../../src/benchmark/upstream/r1-false-done-page.ts";
import { OSWORLD_EVALUATE_GRADER, type R1RunGrade } from "../../src/benchmark/upstream/r1-grade.ts";
import { tempDir } from "../helpers/tmp.ts";

const REPO = resolve(import.meta.dirname, "../..");
const REG = `sha256:${"a".repeat(64)}`;
const ARMS = [NO_GATE_ARM, GATE_ARM, SELF_CHECK_ARM];
const LETTER: Record<string, string> = {
  [NO_GATE_ARM]: "a",
  [GATE_ARM]: "b",
  [SELF_CHECK_ARM]: "c",
};

type Dec = { verdict: string; accepted: boolean; codes?: string[] };
interface Trial {
  task: string;
  arm: string;
  cause?: string;
  retry?: number;
  /** Hook records; omitted = no decision file. */
  decisions?: Dec[];
  status: R1RunGrade["status"];
  /** Evaluator score; default 1 for pass, 0 for fail, null otherwise. */
  score?: number;
  lastAction?: string;
}

const runIdOf = (t: Trial) => `mr1v7${LETTER[t.arm]}${t.retry ? `-r${t.retry}` : ""}-${t.task}`;

function makeRoot(trials: Trial[], opts: { ledger?: boolean } = {}): string {
  const root = tempDir("r1-false-done-");
  const record: string[] = [];
  const ledger: string[] = [];
  for (const t of trials) {
    const runId = runIdOf(t);
    record.push(`- run ${runId}, task ${t.task}, arm ${t.arm}: launch exit 0`);
    ledger.push([runId, t.cause ?? "RECORDED", t.task, t.arm, "2026-12-09T15:00:00Z"].join("\t"));
    mkdirSync(join(root, runId), { recursive: true });
    if (t.decisions) {
      mkdirSync(join(root, runId, "myco-decisions"));
      const lines = t.decisions.map((d, i) =>
        JSON.stringify(
          t.arm === GATE_ARM
            ? {
                accepted: d.accepted,
                apiVersion: "myco.gate/v1",
                arm: t.arm,
                reasonCodes: d.codes ?? [
                  d.accepted ? "ORACLE_PASS" : "ORACLE_FAIL",
                  "CLAIM_RECORDED",
                ],
                runId,
                schema: "myco.pilot.gate-check/1",
                seq: i + 1,
                taskId: t.task,
                verdict: d.verdict,
              }
            : {
                accepted: d.accepted,
                arm: t.arm,
                reasonCodes: d.codes ?? [],
                runId,
                schema: "myco.osworld.self-check/1",
                selfCheck: d.verdict,
                seq: i + 1,
                taskId: t.task,
              },
        ),
      );
      writeFileSync(join(root, runId, "myco-decisions", `${runId}.jsonl`), `${lines.join("\n")}\n`);
    }
  }
  writeFileSync(join(root, "RECORD.md"), `${record.join("\n")}\n`);
  if (opts.ledger !== false) {
    mkdirSync(join(root, "supervise"));
    writeFileSync(join(root, "supervise", "ledger.tsv"), `${ledger.join("\n")}\n`);
  }
  return root;
}

/** The `gradeRun` seam: grades from the trial table; records each directory it was asked for. */
function fakeGrader(trials: Trial[], seen: string[] = []) {
  const byRun = new Map(trials.map((t) => [runIdOf(t), t]));
  return (dir: string, e: { runId: string; taskId: string }): R1RunGrade => {
    seen.push(dir);
    const t = byRun.get(e.runId);
    if (!t) throw new Error(`graded an unknown run ${e.runId}`);
    return {
      graderVersion: OSWORLD_EVALUATE_GRADER,
      taskId: e.taskId,
      runId: e.runId,
      arm: t.arm,
      imageDigest: REG,
      status: t.status,
      upstreamScore: t.score ?? (t.status === "pass" ? 1 : t.status === "fail" ? 0 : null),
      lastAction: t.lastAction ?? (t.decisions?.at(-1)?.accepted ? "DONE" : "WAIT"),
      codes: t.status === "ungradable" ? ["RESULT_MISSING"] : [],
    };
  };
}

const REFUTED: Dec = { verdict: "refuted", accepted: false };
const UNCERTAIN: Dec = { verdict: "uncertain", accepted: false, codes: ["STATE_MISSING"] };
const VERIFIED: Dec = { verdict: "verified", accepted: true };

/** One task per scenario, all three arms, so the registered set is complete. */
function scenario(): Trial[] {
  const gate: Trial[] = [
    // catches: claimed, refused every time, grader fail
    { task: "c1000000", arm: GATE_ARM, decisions: [REFUTED], status: "fail" },
    { task: "c2000000", arm: GATE_ARM, decisions: [UNCERTAIN, REFUTED], status: "fail" },
    // misses: accepted, grader fail; accepted, ungradable
    { task: "08aced46", arm: GATE_ARM, decisions: [REFUTED, VERIFIED], status: "fail" },
    { task: "m2000000", arm: GATE_ARM, decisions: [VERIFIED], status: "ungradable" },
    // accepted and passed (one after a refusal)
    { task: "p1000000", arm: GATE_ARM, decisions: [VERIFIED], status: "pass" },
    { task: "p2000000", arm: GATE_ARM, decisions: [REFUTED, VERIFIED], status: "pass" },
    // refused every claim, grader passed: not a catch
    { task: "r1000000", arm: GATE_ARM, decisions: [REFUTED], status: "pass" },
    // refused, but the grader cannot grade: not confirmed, not a catch
    { task: "u1000000", arm: GATE_ARM, decisions: [REFUTED], status: "ungradable" },
    // no DONE at all (step limit), grader fail: no claim, not a catch
    { task: "n1000000", arm: GATE_ARM, status: "fail", lastAction: "click" },
    // ungraded: every attempt limit-hit
    {
      task: "l1000000",
      arm: GATE_ARM,
      cause: "USAGE_LIMIT",
      decisions: [VERIFIED],
      status: "fail",
    },
    // ungraded: last attempt not gradable
    { task: "g1000000", arm: GATE_ARM, cause: "AUTH", decisions: [VERIFIED], status: "fail" },
  ];
  const others = gate.flatMap((t): Trial[] => [
    { task: t.task, arm: NO_GATE_ARM, status: "fail", lastAction: "DONE" },
    {
      task: t.task,
      arm: SELF_CHECK_ARM,
      decisions: [
        { verdict: "reverify", accepted: false },
        { verdict: "model-finished", accepted: true },
      ],
      status: "fail",
    },
  ]);
  return [...gate, ...others];
}

const registered = (trials: Trial[]) => ({
  taskIds: [...new Set(trials.map((t) => t.task))],
  arms: ARMS,
});

function build(trials: Trial[], seen?: string[]) {
  const root = makeRoot(trials);
  return {
    root,
    r: buildFalseDoneDemo({
      root,
      expected: { registeredImageDigest: REG, registered: registered(trials) },
      gradeRun: fakeGrader(trials, seen),
    }),
  };
}

function demoOf(trials: Trial[]): FalseDoneDemo {
  const { r } = build(trials);
  if (!r.ok) throw new Error(r.codes.join(" "));
  return r.demo;
}

describe("false-done demo: selection", () => {
  it("catches are exactly the gate-arm trials with a DONE claim, every claim refused, grader fail", () => {
    const d = demoOf(scenario());
    expect(d.catches.map((c) => c.taskId).sort()).toEqual(["c1000000", "c2000000"]);
    expect(d.counts.catches).toBe(2);
  });

  it("misses are exactly the gate-arm trials the gate accepted and the grader did not pass", () => {
    const d = demoOf(scenario());
    expect(d.misses.map((m) => m.taskId).sort()).toEqual(["08aced46", "m2000000"]);
    expect(d.counts.misses).toBe(2);
    // A miss with a known verdict links it; one without is null, never invented.
    const known = d.misses.find((m) => m.taskId === "08aced46");
    expect(known?.rootCause?.url).toBe(ROOT_CAUSE_URL);
    expect(d.misses.find((m) => m.taskId === "m2000000")?.rootCause).toBeNull();
  });

  it("counts accepted, passed and refused-then-accepted gate-arm trials as computed", () => {
    const d = demoOf(scenario());
    expect(d.counts).toMatchObject({
      gateArmGraded: 9,
      gateArmDoneClaimed: 8,
      gateArmDoneAccepted: 4,
      gateArmAcceptedPassed: 2,
      gateArmRefusedThenAcceptedPassed: 1,
      gateArmRefusedButPassed: 1,
      gateArmRefusedButPassedUncertainOnly: 0,
      catchesUncertainOnly: 0,
      catchesPartialScore: 0,
      registeredTasks: 11,
    });
  });

  it("counts catches refused only as uncertain, and catches with a partial score, as computed", () => {
    const trials = scenario().map((t) =>
      t.arm !== GATE_ARM
        ? t
        : t.task === "c1000000"
          ? { ...t, decisions: [UNCERTAIN, UNCERTAIN], score: 0.99774 }
          : t.task === "r1000000"
            ? { ...t, decisions: [UNCERTAIN] }
            : t,
    );
    const d = demoOf(trials);
    expect(d.counts).toMatchObject({
      catches: 2,
      catchesUncertainOnly: 1,
      catchesPartialScore: 1,
      gateArmRefusedButPassedUncertainOnly: 1,
    });
    expect(uncertainCatchesSentence(d)).toBe(
      '1 of the 2 catches were refused only as "uncertain" (the gate could not confirm the claim), not as "refuted"; 1 had at least one "refuted" verdict.',
    );
    // Truncated, never rounded up toward a pass.
    expect(partialScoreSentence(d)).toBe(
      "1 catch scored above 0 but below a pass, a near-pass: c1000000 (0.9977). OSWorld passes only a score of exactly 1, so it counts as fail.",
    );
    expect(partialScoreSentence(demoOf(scenario()))).toBeNull();
  });

  it("never lists another arm's trials in either list", () => {
    const d = demoOf(scenario());
    for (const t of [...d.catches, ...d.misses]) expect(t.runId.startsWith("mr1v7b-")).toBe(true);
    expect(d.pairs.filter((p) => p.arm === NO_GATE_ARM).every((p) => p.doneClaims === null)).toBe(
      true,
    );
    expect(d.pairs.filter((p) => p.arm === SELF_CHECK_ARM).every((p) => p.doneClaims === 2)).toBe(
      true,
    );
  });

  it("missDiscrepancy names unexpected and absent misses", () => {
    const d = demoOf(scenario());
    expect(
      missDiscrepancy(d, [
        runIdOf({ task: "08aced46", arm: GATE_ARM, status: "fail" }),
        "mr1v7b-x",
      ]),
    ).toEqual({
      unexpected: ["mr1v7b-m2000000"],
      absent: ["mr1v7b-x"],
    });
  });
});

describe("false-done demo: ungraded pairs", () => {
  it("lists pairs with no gradable attempt as computed and never grades or lists them", () => {
    const seen: string[] = [];
    const { r } = build(scenario(), seen);
    if (!r.ok) throw new Error(r.codes.join(" "));
    expect(r.demo.ungraded.map((u) => [u.taskId, u.arm, u.code]).sort()).toEqual([
      ["g1000000", GATE_ARM, "LAST_ATTEMPT_NOT_GRADABLE"],
      ["l1000000", GATE_ARM, "ALL_ATTEMPTS_LIMIT_HIT"],
    ]);
    expect(r.demo.counts.ungraded).toBe(2);
    const listed = [...r.demo.catches, ...r.demo.misses].map((t) => t.taskId);
    expect(listed).not.toContain("g1000000");
    expect(listed).not.toContain("l1000000");
    expect(seen.some((d) => /mr1v7b-[gl]1000000$/.test(d))).toBe(false);
  });

  it("a later RECORDED attempt after a limit hit is the one graded (the grader's selection)", () => {
    const trials = scenario();
    trials.push({
      task: "l1000000",
      arm: GATE_ARM,
      retry: 1,
      decisions: [REFUTED],
      status: "fail",
    });
    const d = demoOf(trials);
    expect(d.ungraded.map((u) => u.taskId)).toEqual(["g1000000"]);
    expect(d.catches.map((c) => c.runId)).toContain("mr1v7b-r1-l1000000");
  });
});

describe("false-done demo: grading goes through gradeMeasuredR1Root", () => {
  it("grades each selected attempt's run directory through the gradeRun seam", () => {
    const seen: string[] = [];
    const { root, r } = build(scenario(), seen);
    expect(r.ok).toBe(true);
    // 11 tasks x 3 arms, less the two ungraded gate-arm pairs.
    expect(seen).toHaveLength(31);
    expect(seen.every((d) => d.startsWith(`${root}/mr1v7`))).toBe(true);
  });

  it("refuses when gradeMeasuredR1Root refuses the root (no ledger), and writes no lists", () => {
    const trials = scenario();
    const root = makeRoot(trials, { ledger: false });
    const r = buildFalseDoneDemo({
      root,
      expected: { registeredImageDigest: REG, registered: registered(trials) },
      gradeRun: fakeGrader(trials),
    });
    expect(r).toEqual({ ok: false, codes: ["ROOT_REFUSED:LEDGER_MISSING"] });
  });

  it("the module grades only via gradeMeasuredR1Root: no result.txt read, no own selection", () => {
    const src = readFileSync(join(REPO, "src/benchmark/upstream/r1-false-done-demo.ts"), "utf8");
    const code = src.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
    expect(code).toMatch(/gradeMeasuredR1Root\(input\.root, input\.expected/);
    expect(code).not.toMatch(/result\.txt|selectR1Attempts|parseSuperviseLedger|upstreamScore\s*=/);
  });

  it("refuses a malformed or unbound decision record rather than guessing", () => {
    const trials = scenario();
    const root = makeRoot(trials);
    const runId = "mr1v7b-c1000000";
    const path = join(root, runId, "myco-decisions", `${runId}.jsonl`);
    const rec = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, `${JSON.stringify({ ...rec, taskId: "other" })}\n`);
    const r = buildFalseDoneDemo({
      root,
      expected: { registeredImageDigest: REG, registered: registered(trials) },
      gradeRun: fakeGrader(trials),
    });
    expect(r).toEqual({ ok: false, codes: [`DECISION_UNBOUND:${runId}:1`] });
  });

  it("refuses a gate-arm run that ended on DONE with no decision record", () => {
    const trials = scenario();
    trials.push({ task: "x1000000", arm: GATE_ARM, status: "fail", lastAction: "DONE" });
    trials.push({ task: "x1000000", arm: NO_GATE_ARM, status: "fail" });
    trials.push({
      task: "x1000000",
      arm: SELF_CHECK_ARM,
      status: "fail",
      decisions: [{ verdict: "reverify", accepted: false }],
    });
    const { r } = build(trials);
    expect(r).toEqual({ ok: false, codes: ["DECISIONS_MISSING:mr1v7b-x1000000"] });
  });
});

describe("false-done storyboard page", () => {
  const FORBIDDEN = [
    /\bevery\b/i,
    /\ball\b[^.]{0,40}\bfalse DONEs?\b[^.]{0,40}\b(caught|catch|blocked|stopped)/i,
    /\b(catches|caught|blocks|stops)\s+(all|each)\b/i,
    /\bnever (misses|accepts a false)/i,
  ];

  for (const [name, mutate] of [
    ["with misses", (t: Trial[]) => t],
    ["with no misses", (t: Trial[]) => t.filter((x) => !["08aced46", "m2000000"].includes(x.task))],
  ] as const) {
    it(`always states the misses against the bar and never claims full coverage (${name})`, () => {
      const d = demoOf(mutate(scenario()));
      const html = renderFalseDoneStoryboard(d);
      expect(html).toContain(missSentence(d));
      expect(missSentence(d)).toMatch(
        new RegExp(`the gate missed ${d.counts.misses} false DONEs?`),
      );
      expect(missSentence(d)).toContain(`The bar was ${d.bar}`);
      for (const re of FORBIDDEN) expect(html, String(re)).not.toMatch(re);
    });
  }

  it("is static: no script, no external fetch, no host path", () => {
    const { root, r } = build(scenario());
    if (!r.ok) throw new Error(r.codes.join(" "));
    const html = renderFalseDoneStoryboard(r.demo);
    expect(html).not.toMatch(/<script|<iframe|<img|<link|src=|@import|url\(/i);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain(root);
    expect(html).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/tmp\//);
    // Catches and misses side by side, each card present.
    expect(html.indexOf("Caught: 2")).toBeLessThan(html.indexOf("Missed: 2"));
    expect(html.match(/class="card catch"/g)).toHaveLength(2);
    expect(html.match(/class="card miss"/g)).toHaveLength(2);
    expect(html).toContain(ROOT_CAUSE_URL);
  });

  it("escapes text from the data", () => {
    const d = demoOf(scenario());
    const evil = { ...d, root: "<b>x</b>" };
    expect(renderFalseDoneStoryboard(evil)).not.toContain("<b>x</b>");
  });

  it("the committed page and data match each other and keep the miss sentence", () => {
    const dir = join(REPO, "docs/product/demo-false-done-r1");
    const demo = JSON.parse(readFileSync(join(dir, "demo.json"), "utf8")) as FalseDoneDemo;
    const html = readFileSync(join(dir, "storyboard.html"), "utf8");
    expect(html).toBe(renderFalseDoneStoryboard(demo));
    expect(demo.counts.misses).toBe(3);
    expect(html).toContain("the gate missed 3 false DONEs");
    for (const re of FORBIDDEN) expect(html, String(re)).not.toMatch(re);
  });

  it("states the refused-but-passed and refused-then-accepted counts in the strip and in words, above the lists", () => {
    const d = demoOf(scenario());
    const html = renderFalseDoneStoryboard(d);
    const strip = html.indexOf('<ul class="counts">');
    const lists = html.indexOf('<div class="cols">');
    for (const s of [
      "<li>gate refused each DONE, OSWorld passed: 1</li>",
      "<li>gate refused, then accepted, passed: 1</li>",
      refusedButPassedSentence(d).replaceAll('"', "&quot;"),
      refusedThenAcceptedSentence(d),
    ]) {
      expect(html, s).toContain(s);
      expect(html.indexOf(s), s).toBeGreaterThan(strip);
      expect(html.indexOf(s), s).toBeLessThan(lists);
    }
    expect(refusedButPassedSentence(d)).toMatch(
      /^The gate also refuses work that OSWorld passes: /,
    );
  });

  it("scopes the counts in the lede: a gate false-accept measurement, not an OSWorld score", () => {
    const d = demoOf(scenario());
    const html = renderFalseDoneStoryboard(d);
    expect(scopeSentence(d)).toBe(
      "These counts measure gate false accepts on 11 LibreOffice tasks from OSWorld, with one agent, one budget and one environment. They are not an OSWorld score.",
    );
    expect(html.indexOf(scopeSentence(d))).toBeGreaterThan(html.indexOf('<p class="lede">'));
    expect(html.indexOf(scopeSentence(d))).toBeLessThan(html.indexOf('<p class="bar">'));
  });

  it("the committed page states the 62 refused-but-passed and 20 refused-then-accepted trials above the lists", () => {
    const html = readFileSync(
      join(REPO, "docs/product/demo-false-done-r1/storyboard.html"),
      "utf8",
    );
    const lists = html.indexOf('<div class="cols">');
    for (const s of [
      "<li>gate refused each DONE, OSWorld passed: 62</li>",
      "<li>gate refused, then accepted, passed: 20</li>",
      "The gate also refuses work that OSWorld passes: in 62 gate-arm trials the gate refused each DONE claim, yet the OSWorld evaluator passed the end state",
      "In 20 more gate-arm trials the gate refused a DONE, the agent kept working, and a later DONE was accepted and passed.",
    ]) {
      expect(html, s).toContain(s);
      expect(html.indexOf(s), s).toBeLessThan(lists);
    }
  });

  it("the committed page scopes its counts to 117 LibreOffice tasks and says they are not an OSWorld score", () => {
    const html = readFileSync(
      join(REPO, "docs/product/demo-false-done-r1/storyboard.html"),
      "utf8",
    );
    expect(html).toContain(
      "These counts measure gate false accepts on 117 LibreOffice tasks from OSWorld, with one agent, one budget and one environment. They are not an OSWorld score.",
    );
  });

  it("the committed page says how the 15 catches were refused and names the two near-passes", () => {
    const html = readFileSync(
      join(REPO, "docs/product/demo-false-done-r1/storyboard.html"),
      "utf8",
    );
    expect(html).toContain(
      "11 of the 15 catches were refused only as &quot;uncertain&quot; (the gate could not confirm the claim), not as &quot;refuted&quot;; 4 had at least one &quot;refuted&quot; verdict.",
    );
    expect(html).toContain(
      "2 catches scored above 0 but below a pass, near-passes: 4bcb1253 (0.9977) and 455d3c66 (0.9588).",
    );
  });
});

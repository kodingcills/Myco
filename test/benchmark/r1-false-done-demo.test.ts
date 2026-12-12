/**
 * The false-done demo (src/benchmark/upstream/r1-false-done-demo.ts, r1-false-done-page.ts) on
 * synthetic measured-R1 roots in temp dirs: RECORD.md, supervise/ledger.tsv and the DONE hook's
 * `myco-decisions/<run id>.jsonl` laid out as the driver, supervisor and recorder write them.
 * Grading goes through `gradeMeasuredR1Root` with its `gradeRun` seam faked (no run stamp, no
 * VM). The real root is never touched.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadV7Registration, renderStoryboard } from "../../scripts/r1-false-done-demo.ts";
import {
  buildFalseDoneDemo,
  type DemoPair,
  type DemoTask,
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

/** A synthetic registration: every task in the trial table, with a plain instruction. */
function regOf(trials: Trial[]): { tasks: ReadonlyMap<string, DemoTask> } {
  return {
    tasks: new Map(
      trials.map((t) => [t.task, { domain: "libreoffice_calc", instruction: `Do ${t.task}.` }]),
    ),
  };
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
      const html = renderFalseDoneStoryboard(d, regOf(scenario()));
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
    const html = renderFalseDoneStoryboard(r.demo, regOf(scenario()));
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
    expect(renderFalseDoneStoryboard(evil, regOf(scenario()))).not.toContain("<b>x</b>");
  });

  it("the committed page and data match each other and keep the miss sentence", () => {
    const dir = join(REPO, "docs/product/demo-false-done-r1");
    const demo = JSON.parse(readFileSync(join(dir, "demo.json"), "utf8")) as FalseDoneDemo;
    const html = readFileSync(join(dir, "storyboard.html"), "utf8");
    expect(html).toBe(renderFalseDoneStoryboard(demo, loadV7Registration()));
    expect(demo.counts.misses).toBe(3);
    expect(html).toContain("the gate missed 3 false DONEs");
    for (const re of FORBIDDEN) expect(html, String(re)).not.toMatch(re);
  });

  it("states the refused-but-passed and refused-then-accepted counts in the strip and in words, above the lists", () => {
    const d = demoOf(scenario());
    const html = renderFalseDoneStoryboard(d, regOf(scenario()));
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
    const html = renderFalseDoneStoryboard(d, regOf(scenario()));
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

  // #1294: the "Refused, then verified" list, read from the HTML a viewer sees.
  const DIR = join(REPO, "docs/product/demo-false-done-r1");
  const DEMO_JSON_SHA256 = "048dab3b2ff517429c4e351e8fa42c3ab40f8ea715c3cadbbef3f868a5fa96eb";
  const committed = () => ({
    demo: JSON.parse(readFileSync(join(DIR, "demo.json"), "utf8")) as FalseDoneDemo,
    html: readFileSync(join(DIR, "storyboard.html"), "utf8"),
  });
  /** The committed page and a fresh render of the committed data: each must hold on its own. */
  const pages = (): [string, FalseDoneDemo, string][] => {
    const { demo, html } = committed();
    return [
      ["committed", demo, html],
      ["rendered", demo, renderFalseDoneStoryboard(demo, loadV7Registration())],
    ];
  };
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  function cards(html: string) {
    return [...html.matchAll(/<article class="card recovered">([\s\S]*?)<\/article>/g)].map((m) => {
      const body = m[1] ?? "";
      return {
        runId: /<code class="run">([^<]*)<\/code>/.exec(body)?.[1] ?? "",
        instr: /<p class="instr">([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "",
        decisions: [...body.matchAll(/<li class="(?:acc|ref)">([\s\S]*?)<\/li>/g)].map(
          (x) => x[1] ?? "",
        ),
        grade: /<p class="grade">([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "",
      };
    });
  }
  const shown = (d: { seq: number; verdict: string; accepted: boolean; reasonCodes: string[] }) =>
    `DONE claim ${d.seq}: gate <b>${d.verdict}</b> (${d.accepted ? "accepted" : "refused"})<span class="codes">${d.reasonCodes.join(", ")}</span>`;
  /** Gate arm, accepted, passed, with at least one refusal: computed here, not by the module. */
  const expectedRecovered = (demo: FalseDoneDemo) =>
    demo.pairs
      .filter(
        (p) =>
          p.arm === GATE_ARM &&
          p.gateAccepted === true &&
          p.grader.status === "pass" &&
          (p.hookDecisions ?? []).some((d) => !d.accepted),
      )
      .map((p) => p.runId);
  function section(html: string): string {
    const start = html.indexOf('<section class="recovered">');
    const end = html.indexOf("</section>", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return html.slice(start, end);
  }

  it("T1: the page lists exactly the 20 refused-then-verified gate-arm trials (committed and rendered)", () => {
    for (const [which, demo, html] of pages()) {
      const list = cards(html).map((c) => c.runId);
      expect(list, which).toHaveLength(20);
      expect(list, which).toEqual(expectedRecovered(demo));
      expect(list.length, which).toBe(demo.counts.gateArmRefusedThenAcceptedPassed);
      expect(
        list.filter((r) => /^mr1v7b-(2cd43775|ac1b39ff)-/.test(r)),
        which,
      ).toHaveLength(2);
      const listed = new Set([...demo.catches, ...demo.misses].map((t) => t.runId));
      const refusedButPassed = demo.pairs
        .filter(
          (p) =>
            p.arm === GATE_ARM &&
            (p.doneClaims ?? 0) > 0 &&
            p.gateAccepted === false &&
            p.grader.status === "pass",
        )
        .map((p) => p.runId);
      expect(listed.size).toBe(18);
      expect(refusedButPassed).toHaveLength(62);
      for (const r of [...listed, ...refusedButPassed]) expect(list, which).not.toContain(r);
    }
  });

  it("T2: each card lists that pair's hook decisions in seq order, none hidden, the accepted verified one last", () => {
    for (const [which, demo, html] of pages()) {
      const byRun = new Map(demo.pairs.map((p) => [p.runId, p]));
      let threeClaims = 0;
      for (const c of cards(html)) {
        const at = `${which} ${c.runId}`;
        const ds = [...(byRun.get(c.runId)?.hookDecisions ?? [])].sort((a, b) => a.seq - b.seq);
        expect(ds.length, at).toBeGreaterThan(1);
        expect(c.decisions, at).toEqual(
          ds.map((d) => shown({ ...d, reasonCodes: [...d.reasonCodes] })),
        );
        expect(c.decisions.at(-1), at).toMatch(/gate <b>verified<\/b> \(accepted\)/);
        expect(
          c.decisions.slice(0, -1).every((x) => x.includes("(refused)")),
          at,
        ).toBe(true);
        expect(c.grade, at).toBe("OSWorld evaluator: <b>pass</b> (score 1)");
        if (ds.length === 3) threeClaims++;
      }
      expect(threeClaims, which).toBe(2);
    }
  });

  it("T3: framed honestly: the caveat sits beside the section, no catch wording in it, catches and misses unchanged", () => {
    for (const [which, demo, html] of pages()) {
      const caveat = /<p class="caveat">([^<]*)<\/p>\s*<section class="recovered">/.exec(html)?.[1];
      expect(caveat, which).toContain("cannot confirm the earlier");
      expect(caveat, which).toContain("These are not catches");
      expect(caveat, which).toContain("the evaluator grades only the final state");
      const s = section(html);
      expect(s, which).toContain("Refused, then verified: 20");
      expect(s, which).not.toMatch(/caught|catch|recovery rate|%|fixed/i);
      for (const re of FORBIDDEN) expect(html, `${which} ${re}`).not.toMatch(re);
      expect(html, which).toContain("<li>catches: 15</li>");
      expect(html, which).toContain("Caught: 15");
      expect(html.match(/class="card catch"/g), which).toHaveLength(15);
      expect(html, which).toContain(`<p class="bar"><b>${missSentence(demo)}</b></p>`);
      expect(html, which).not.toContain("Not shown in either list");
    }
  });

  describe("T4: fails closed on malformed data", () => {
    const reg = regOf(scenario());
    const SEL = "mr1v7b-p2000000";
    const dec = (seq: number, verdict: string, accepted: boolean) => ({
      seq,
      verdict,
      accepted,
      reasonCodes: [accepted ? "ORACLE_PASS" : "ORACLE_FAIL", "CLAIM_RECORDED"],
    });
    const withPair = (patch: Record<string, unknown>): FalseDoneDemo => {
      const d = demoOf(scenario());
      return {
        ...d,
        pairs: d.pairs.map((p) => (p.runId === SEL ? ({ ...p, ...patch } as DemoPair) : p)),
      };
    };
    const base = demoOf(scenario());
    const cases: [string, FalseDoneDemo, ReturnType<typeof regOf>, RegExp][] = [
      [
        "a derived count that differs from counts",
        { ...base, counts: { ...base.counts, gateArmRefusedThenAcceptedPassed: 2 } },
        reg,
        /RECOVERED_COUNT_MISMATCH/,
      ],
      ["null hookDecisions", withPair({ hookDecisions: null }), reg, /DECISIONS_MALFORMED/],
      ["empty hookDecisions", withPair({ hookDecisions: [] }), reg, /DECISIONS_MALFORMED/],
      [
        "array-wrapped hookDecisions",
        withPair({ hookDecisions: [[dec(1, "refuted", false), dec(2, "verified", true)]] }),
        reg,
        /DECISIONS_MALFORMED/,
      ],
      [
        "an accepted decision that is not last",
        withPair({ hookDecisions: [dec(1, "verified", true), dec(2, "refuted", false)] }),
        reg,
        /ACCEPT_NOT_LAST/,
      ],
      [
        "a seq gap (1, 3: a decision missing)",
        withPair({ hookDecisions: [dec(1, "refuted", false), dec(3, "verified", true)] }),
        reg,
        /DECISIONS_MALFORMED/,
      ],
      [
        "a duplicate seq (1, 1: a decision doubled)",
        withPair({ hookDecisions: [dec(1, "refuted", false), dec(1, "verified", true)] }),
        reg,
        /DECISIONS_MALFORMED/,
      ],
      [
        "an unregistered task",
        base,
        { tasks: new Map([...reg.tasks].filter(([k]) => k !== "p2000000")) },
        /TASK_UNREGISTERED/,
      ],
    ];

    it("the well-formed fixture renders one card", () => {
      expect(cards(renderFalseDoneStoryboard(base, reg)).map((c) => c.runId)).toEqual([SEL]);
    });

    it("records stored out of seq order are listed in seq order", () => {
      const d = withPair({ hookDecisions: [dec(2, "verified", true), dec(1, "refuted", false)] });
      const [card, ...rest] = cards(renderFalseDoneStoryboard(d, reg));
      expect(rest).toHaveLength(0);
      expect(card?.decisions).toEqual([
        shown(dec(1, "refuted", false)),
        shown(dec(2, "verified", true)),
      ]);
    });

    for (const [name, demo, r, code] of cases) {
      it(`throws and the script refuses (exit 3, no page) on ${name}`, () => {
        expect(() => renderFalseDoneStoryboard(demo, r)).toThrow(code);
        const run = renderStoryboard(demo, r);
        expect(run.exit).toBe(3);
        expect(run).not.toHaveProperty("html");
        if (run.exit === 3) expect(run.lines.join("\n")).toMatch(code);
      });
    }

    it("the script's --rerender writes nothing and exits 3 on a count mismatch", () => {
      const dir = tempDir("r1-false-done-rerender-");
      const demo = committed().demo;
      const bad = { ...demo, counts: { ...demo.counts, gateArmRefusedThenAcceptedPassed: 21 } };
      writeFileSync(join(dir, "demo.json"), `${JSON.stringify(bad, null, 2)}\n`);
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/r1-false-done-demo.ts", "--rerender", "--out", dir],
        { cwd: REPO, encoding: "utf8", timeout: 60_000 },
      );
      expect(r.status).toBe(3);
      expect(r.stdout).toContain("REFUSED RECOVERED_COUNT_MISMATCH");
      expect(existsSync(join(dir, "storyboard.html"))).toBe(false);
    }, 60_000);
  });

  it("T5: excludes accepted-first-try, refused-then-accepted but failed or ungradable, and the self-check arm", () => {
    const trials: Trial[] = [
      ...scenario(),
      { task: "q1000000", arm: GATE_ARM, decisions: [REFUTED, VERIFIED], status: "ungradable" },
      { task: "q1000000", arm: NO_GATE_ARM, status: "fail", lastAction: "DONE" },
      {
        task: "q1000000",
        arm: SELF_CHECK_ARM,
        decisions: [{ verdict: "reverify", accepted: false }],
        status: "fail",
      },
    ];
    const d0 = demoOf(trials);
    const sel = d0.pairs.find((p) => p.runId === "mr1v7b-p2000000");
    // The self-check arm with the selected trial's history, accepted and passed.
    const d: FalseDoneDemo = {
      ...d0,
      pairs: d0.pairs.map((p) =>
        p.runId === "mr1v7c-p1000000" && sel
          ? {
              ...p,
              hookDecisions: sel.hookDecisions,
              doneClaims: sel.doneClaims,
              gateAccepted: true,
              grader: sel.grader,
            }
          : p,
      ),
    };
    expect(d.pairs.find((p) => p.runId === "mr1v7b-08aced46")?.grader.status).toBe("fail");
    expect(d.pairs.find((p) => p.runId === "mr1v7b-q1000000")?.gateAccepted).toBe(true);
    expect(d.pairs.find((p) => p.runId === "mr1v7b-p1000000")?.doneClaims).toBe(1);
    const list = cards(renderFalseDoneStoryboard(d, regOf(trials))).map((c) => c.runId);
    expect(list).toEqual(["mr1v7b-p2000000"]);
  });

  it("T6: nothing re-graded: demo.json pinned, the committed page is its render, renders are stable", () => {
    const digest = createHash("sha256")
      .update(readFileSync(join(DIR, "demo.json")))
      .digest("hex");
    expect(digest).toBe(DEMO_JSON_SHA256);
    const { demo, html } = committed();
    const a = renderFalseDoneStoryboard(demo, loadV7Registration());
    expect(html).toBe(a);
    expect(renderFalseDoneStoryboard(demo, loadV7Registration())).toBe(a);
  });

  it("T7: static and leak-free with the new section; instruction text is escaped", () => {
    const { html } = committed();
    expect(html).not.toMatch(/<script|<iframe|<img|<link|src=|@import|url\(/i);
    expect(html).toContain(
      `content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"`,
    );
    expect(html).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/tmp\/|MycoRuns/);
    const reg = regOf(scenario());
    const evil = {
      tasks: new Map(reg.tasks).set("p2000000", {
        domain: "libreoffice_calc",
        instruction: `<script>alert("x")</script> & 'y'`,
      }),
    };
    const out = renderFalseDoneStoryboard(demoOf(scenario()), evil);
    expect(out).not.toContain("<script>");
    expect(cards(out)[0]?.instr).toBe(esc(`<script>alert("x")</script> & 'y'`));
  });

  it("each committed card shows its registered instruction, or says why it is withheld", () => {
    const reg = loadV7Registration();
    const withheld: string[] = [];
    for (const c of cards(committed().html)) {
      const taskId = c.runId.replace(/^mr1v7b-(r\d+-)?/, "");
      const instr = reg.tasks.get(taskId)?.instruction;
      expect(instr, c.runId).toBeTypeOf("string");
      if (FORBIDDEN.some((re) => re.test(instr ?? ""))) {
        withheld.push(taskId.slice(0, 8));
        expect(c.instr).toMatch(/^Instruction not shown here: /);
        expect(c.instr).toContain(`task ${taskId}`);
      } else expect(c.instr, c.runId).toBe(esc(instr ?? ""));
    }
    expect(withheld).toEqual(["2cd43775"]);
  });
});

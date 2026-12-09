/**
 * N8 grading rule (#1236): which measured-R1 attempt is graded per (task, arm). Synthetic
 * fixtures only: RECORD.md lines in the driver's form and supervisor ledger lines in
 * `ledger_add`'s form (scripts/r1-supervise.sh).
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  gradeMeasuredR1Root,
  parseRecordLines,
  parseSuperviseLedger,
  type R1AttemptSelectionResult,
  selectR1Attempts,
} from "../../src/benchmark/upstream/r1-attempts.ts";
import {
  type gradeR1Run,
  OSWORLD_EVALUATE_GRADER,
  type R1RunGrade,
} from "../../src/benchmark/upstream/r1-grade.ts";

const T1 = "11111111-aaaa-4bbb-8ccc-000000000001";
const T2 = "22222222-aaaa-4bbb-8ccc-000000000002";
const REG = `sha256:${"b".repeat(64)}`;
const H = "c".repeat(64);
const AT = "2026-12-09T12:00:00Z";

const rec = (run: string, task: string, arm: string) =>
  `- run ${run}, task ${task}, arm ${arm}: turn-timeout 100 s (explicit), launch exit 0, stamp sha256 ${H}`;
const led = (run: string, cause: string, task: string, arm: string) =>
  `${run}\t${cause}\t${task}\t${arm}\t${AT}`;

function select(
  recordLines: readonly string[],
  ledgerLines: readonly string[],
  registered?: { taskIds: string[]; arms: string[] },
): R1AttemptSelectionResult {
  const r = parseRecordLines(`${recordLines.join("\n")}\n`);
  const l = parseSuperviseLedger(`${ledgerLines.join("\n")}\n`);
  if (!r.ok) return r;
  if (!l.ok) return l;
  return selectR1Attempts(r.value, l.value, registered);
}
function ok(s: R1AttemptSelectionResult) {
  if (!s.ok) throw new Error(`refused: ${s.codes.join(", ")}`);
  return s;
}

describe("N8: limit-hit attempts are excluded", () => {
  for (const cause of ["USAGE_LIMIT", "POSSIBLE_USAGE_LIMIT", "TRANSIENT_RATE_LIMIT"]) {
    it(`${cause} is excluded and the later RECORDED attempt is graded`, () => {
      const s = ok(
        select(
          [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
          [
            led(`mr1v7a-${T1}`, cause, T1, "no-gate"),
            led(`mr1v7a-r1-${T1}`, "RECORDED", T1, "no-gate"),
          ],
        ),
      );
      expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-r1-${T1}`]);
      expect(s.excluded.map((a) => [a.runId, a.cause])).toEqual([[`mr1v7a-${T1}`, cause]]);
      expect(s.ungraded).toEqual([]);
      expect(s.notes).toEqual([]);
    });

    it(`${cause} after a RECORDED attempt: the RECORDED one is still graded, not the limit hit`, () => {
      const s = ok(
        select(
          [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
          [
            led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate"),
            led(`mr1v7a-r1-${T1}`, cause, T1, "no-gate"),
          ],
        ),
      );
      expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-${T1}`]);
    });
  }
});

describe("N8: graded attempts", () => {
  it("a completed trial that saw a 429 (ledger RECORDED) is graded normally", () => {
    // The supervisor records a completed trial with a retried 429 as RECORDED, not
    // TRANSIENT_RATE_LIMIT; nothing in RECORD.md marks it otherwise.
    const s = ok(
      select(
        [rec(`mr1v7b-${T1}`, T1, "gate-before-done")],
        [led(`mr1v7b-${T1}`, "RECORDED", T1, "gate-before-done")],
      ),
    );
    expect(s.selected.map((a) => [a.runId, a.cause])).toEqual([[`mr1v7b-${T1}`, "RECORDED"]]);
    expect(s.excluded).toEqual([]);
  });

  it("a single normal attempt per pair is selected unchanged", () => {
    const lines = [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7c-${T2}`, T2, "self-check")];
    const s = ok(
      select(lines, [
        led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate"),
        led(`mr1v7c-${T2}`, "RECORDED", T2, "self-check"),
      ]),
    );
    expect(s.selected).toEqual([
      { runId: `mr1v7a-${T1}`, taskId: T1, arm: "no-gate", index: 0, suffix: 0, cause: "RECORDED" },
      {
        runId: `mr1v7c-${T2}`,
        taskId: T2,
        arm: "self-check",
        index: 1,
        suffix: 0,
        cause: "RECORDED",
      },
    ]);
    expect(s.excluded).toEqual([]);
    expect(s.superseded).toEqual([]);
    expect(s.ungraded).toEqual([]);
    expect(s.notes).toEqual([]);
  });

  it("append order beats run-id suffix order, and the disagreement is noted", () => {
    // Takeover: the r2 attempt was appended before the r1 attempt.
    const s = ok(
      select(
        [rec(`mr1v7a-r2-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
        [
          led(`mr1v7a-r2-${T1}`, "RECORDED", T1, "no-gate"),
          led(`mr1v7a-r1-${T1}`, "RECORDED", T1, "no-gate"),
        ],
      ),
    );
    expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-r1-${T1}`]);
    expect(s.superseded.map((a) => a.runId)).toEqual([`mr1v7a-r2-${T1}`]);
    expect(s.notes).toHaveLength(1);
    expect(s.notes[0]).toContain(`ORDER_DISAGREEMENT (${T1}, no-gate)`);
    expect(s.notes[0]).toContain(`append order mr1v7a-r2-${T1}, mr1v7a-r1-${T1}`);
    expect(s.notes[0]).toContain(`run-id suffix order mr1v7a-r1-${T1}, mr1v7a-r2-${T1}`);
  });

  it("matching orders give no note; ledger order does not matter", () => {
    const s = ok(
      select(
        [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
        [
          led(`mr1v7a-r1-${T1}`, "RECORDED", T1, "no-gate"),
          led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate"),
        ],
      ),
    );
    expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-r1-${T1}`]);
    expect(s.notes).toEqual([]);
  });
});

describe("N8: no gradable attempt", () => {
  it("a pair whose every attempt is limit-hit is ungraded, never graded from a limit hit", () => {
    const s = ok(
      select(
        [
          rec(`mr1v7a-${T1}`, T1, "no-gate"),
          rec(`mr1v7a-r1-${T1}`, T1, "no-gate"),
          rec(`mr1v7a-${T2}`, T2, "no-gate"),
        ],
        [
          led(`mr1v7a-${T1}`, "USAGE_LIMIT", T1, "no-gate"),
          led(`mr1v7a-r1-${T1}`, "TRANSIENT_RATE_LIMIT", T1, "no-gate"),
          led(`mr1v7a-${T2}`, "RECORDED", T2, "no-gate"),
        ],
      ),
    );
    expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-${T2}`]);
    expect(s.ungraded.map((u) => [u.taskId, u.arm, u.code, u.attempts.length])).toEqual([
      [T1, "no-gate", "ALL_ATTEMPTS_LIMIT_HIT", 2],
    ]);
    expect(s.excluded.map((a) => a.runId)).toEqual([`mr1v7a-${T1}`, `mr1v7a-r1-${T1}`]);
  });

  it("a registered pair with no RECORD line is reported NO_RECORD_LINE", () => {
    const s = ok(
      select(
        [rec(`mr1v7a-${T1}`, T1, "no-gate")],
        [led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate")],
        {
          taskIds: [T1],
          arms: ["no-gate", "self-check"],
        },
      ),
    );
    expect(s.ungraded.map((u) => [u.taskId, u.arm, u.code])).toEqual([
      [T1, "self-check", "NO_RECORD_LINE"],
    ]);
  });

  for (const cause of ["AUTH", "BILLING", "UNREADABLE", "CLASSIFIER_FAILED"]) {
    it(`a last attempt with ${cause} is never graded; an earlier RECORDED one is not substituted`, () => {
      const s = ok(
        select(
          [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
          [
            led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate"),
            led(`mr1v7a-r1-${T1}`, cause, T1, "no-gate"),
          ],
        ),
      );
      expect(s.selected).toEqual([]);
      expect(s.ungraded.map((u) => u.code)).toEqual(["LAST_ATTEMPT_NOT_GRADABLE"]);
    });
  }

  it("an AUTH attempt followed by a RECORDED one: the later attempt is graded", () => {
    const s = ok(
      select(
        [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
        [
          led(`mr1v7a-${T1}`, "AUTH", T1, "no-gate"),
          led(`mr1v7a-r1-${T1}`, "RECORDED", T1, "no-gate"),
        ],
      ),
    );
    expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-r1-${T1}`]);
    expect(s.superseded.map((a) => a.runId)).toEqual([`mr1v7a-${T1}`]);
  });
});

describe("N8: malformed or unjoinable input fails closed", () => {
  const good = rec(`mr1v7a-${T1}`, T1, "no-gate");
  const goodLed = led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate");
  const refused = (s: R1AttemptSelectionResult) => {
    expect(s.ok).toBe(false);
    return s.ok ? [] : s.codes;
  };

  it("a RECORD line that is not a run line", () => {
    expect(refused(select([good, "- run broken line"], [goodLed]))).toEqual([
      "RECORD_LINE_MALFORMED:2",
    ]);
    expect(refused(select([`# header`, good], [goodLed]))).toEqual(["RECORD_LINE_MALFORMED:1"]);
  });

  it("a duplicate RECORD run id, or a run id that does not end in its task", () => {
    expect(refused(select([good, good], [goodLed]))).toEqual([
      `RECORD_RUN_ID_DUPLICATE:mr1v7a-${T1}`,
    ]);
    expect(refused(select([rec(`mr1v7a-${T2}`, T1, "no-gate")], [goodLed]))).toEqual([
      `RECORD_RUN_ID_TASK_MISMATCH:mr1v7a-${T2}`,
    ]);
  });

  it("a ledger line that is not five tab-separated fields of the right shape", () => {
    expect(refused(select([good], [`mr1v7a-${T1} RECORDED ${T1} no-gate ${AT}`]))).toEqual([
      "LEDGER_LINE_MALFORMED:1",
    ]);
    expect(refused(select([good], [`${goodLed}\textra`]))).toEqual(["LEDGER_LINE_MALFORMED:1"]);
    expect(refused(select([good], [led(`mr1v7a-${T1}`, "recorded", T1, "no-gate")]))).toEqual([
      "LEDGER_LINE_MALFORMED:1",
    ]);
    expect(refused(select([good], [`mr1v7a-${T1}\tRECORDED\t${T1}\tno-gate\tyesterday`]))).toEqual([
      "LEDGER_LINE_MALFORMED:1",
    ]);
    // A torn last line (no timestamp yet) refuses rather than being read as a cause.
    expect(refused(select([good], [`mr1v7a-${T1}\tRECORDED\t${T1}`]))).toEqual([
      "LEDGER_LINE_MALFORMED:1",
    ]);
  });

  it("conflicting ledger lines for one run id refuse; an identical repeat does not", () => {
    expect(
      refused(select([good], [goodLed, led(`mr1v7a-${T1}`, "USAGE_LIMIT", T1, "no-gate")])),
    ).toEqual([`LEDGER_RUN_ID_CONFLICT:mr1v7a-${T1}`]);
    expect(ok(select([good], [goodLed, goodLed])).selected).toHaveLength(1);
  });

  it("a RECORD line with no ledger line refuses: the cause is never guessed", () => {
    expect(refused(select([good, rec(`mr1v7a-r1-${T1}`, T1, "no-gate")], [goodLed]))).toEqual([
      `LEDGER_ENTRY_MISSING:mr1v7a-r1-${T1}`,
    ]);
  });

  it("a ledger line whose task or arm differs from the RECORD line refuses", () => {
    expect(refused(select([good], [led(`mr1v7a-${T1}`, "RECORDED", T1, "self-check")]))).toEqual([
      `LEDGER_RECORD_MISMATCH:mr1v7a-${T1}`,
    ]);
    expect(refused(select([good], [led(`mr1v7a-${T1}`, "RECORDED", T2, "no-gate")]))).toEqual([
      `LEDGER_RECORD_MISMATCH:mr1v7a-${T1}`,
    ]);
  });

  it("a cause the supervisor never gives a recorded run refuses", () => {
    for (const cause of ["LOCK_HELD", "DRIVER_EXIT_1", "STAMP_REFUSED_30", "SOMETHING_NEW"]) {
      expect(refused(select([good], [led(`mr1v7a-${T1}`, cause, T1, "no-gate")]))).toEqual([
        `LEDGER_CAUSE_UNEXPECTED:mr1v7a-${T1}:${cause}`,
      ]);
    }
  });

  it("a ledger RECORDED line with no RECORD line refuses; non-recorded causes are ignored", () => {
    expect(
      refused(select([good], [goodLed, led(`mr1v7a-r1-${T1}`, "RECORDED", T1, "no-gate")])),
    ).toEqual([`LEDGER_RECORDED_WITHOUT_RECORD_LINE:mr1v7a-r1-${T1}`]);
    const s = ok(
      select(
        [good],
        [
          goodLed,
          led(`mr1v7b-${T1}`, "LOCK_HELD", T1, "gate-before-done"),
          led(`mr1v7c-${T1}`, "USAGE_LIMIT", T1, "self-check"),
        ],
      ),
    );
    expect(s.selected.map((a) => a.runId)).toEqual([`mr1v7a-${T1}`]);
  });

  it("a RECORD line for an unregistered pair refuses when the registered set is given", () => {
    expect(refused(select([good], [goodLed], { taskIds: [T2], arms: ["no-gate"] }))).toEqual([
      `RECORD_PAIR_NOT_REGISTERED:mr1v7a-${T1}`,
    ]);
  });
});

describe("gradeMeasuredR1Root: the measured-R1 root's grading path", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });
  function root(record: string[] | null, ledger: string[] | null): string {
    const r = mkdtempSync(join(tmpdir(), "myco-r1-attempts-"));
    roots.push(r);
    if (record) writeFileSync(join(r, "RECORD.md"), `${record.join("\n")}\n`);
    if (ledger) {
      mkdirSync(join(r, "supervise"));
      writeFileSync(join(r, "supervise", "ledger.tsv"), `${ledger.join("\n")}\n`);
    }
    return r;
  }
  const calls: { dir: string; runId: string; taskId: string; keys: string[] }[] = [];
  const fakeGrade =
    (stampArm: string | null) => (dir: string, e: Parameters<typeof gradeR1Run>[1]) => {
      calls.push({ dir, runId: e.runId, taskId: e.taskId, keys: Object.keys(e).sort() });
      return {
        graderVersion: OSWORLD_EVALUATE_GRADER,
        taskId: e.taskId,
        runId: e.runId,
        arm: stampArm,
        imageDigest: REG,
        status: "pass",
        upstreamScore: 1,
        lastAction: "DONE",
        codes: [],
      } satisfies R1RunGrade;
    };

  it("grades only the selected run directory per pair and passes the registered digests through", () => {
    calls.length = 0;
    const r = root(
      [rec(`mr1v7a-${T1}`, T1, "no-gate"), rec(`mr1v7a-r1-${T1}`, T1, "no-gate")],
      [
        led(`mr1v7a-${T1}`, "POSSIBLE_USAGE_LIMIT", T1, "no-gate"),
        led(`mr1v7a-r1-${T1}`, "RECORDED", T1, "no-gate"),
      ],
    );
    const g = gradeMeasuredR1Root(
      r,
      { registeredImageDigest: REG, registeredRunnerImageDigest: REG },
      fakeGrade("no-gate"),
    );
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    expect(g.grades.map((x) => [x.runId, x.status])).toEqual([[`mr1v7a-r1-${T1}`, "pass"]]);
    expect(calls).toEqual([
      {
        dir: join(r, `mr1v7a-r1-${T1}`),
        runId: `mr1v7a-r1-${T1}`,
        taskId: T1,
        keys: ["registeredImageDigest", "registeredRunnerImageDigest", "runId", "taskId"],
      },
    ]);
    expect(g.excluded.map((a) => a.runId)).toEqual([`mr1v7a-${T1}`]);
  });

  it("an all-limit-hit pair grades nothing and is reported ungraded", () => {
    calls.length = 0;
    const r = root(
      [rec(`mr1v7a-${T1}`, T1, "no-gate")],
      [led(`mr1v7a-${T1}`, "USAGE_LIMIT", T1, "no-gate")],
    );
    const g = gradeMeasuredR1Root(r, { registeredImageDigest: REG }, fakeGrade("no-gate"));
    expect(g.ok && g.grades).toEqual([]);
    expect(g.ok && g.ungraded.map((u) => u.code)).toEqual(["ALL_ATTEMPTS_LIMIT_HIT"]);
    expect(calls).toEqual([]);
  });

  it("a stamp arm that differs from the RECORD arm is ungradable", () => {
    const r = root(
      [rec(`mr1v7a-${T1}`, T1, "no-gate")],
      [led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate")],
    );
    const g = gradeMeasuredR1Root(r, { registeredImageDigest: REG }, fakeGrade("self-check"));
    expect(g.ok && g.grades.map((x) => [x.status, x.upstreamScore, x.codes])).toEqual([
      ["ungradable", null, ["ATTEMPT_ARM_MISMATCH"]],
    ]);
  });

  it("the default grader is gradeR1Run: a selected run with no stamp is ungradable", () => {
    const r = root(
      [rec(`mr1v7a-${T1}`, T1, "no-gate")],
      [led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate")],
    );
    const g = gradeMeasuredR1Root(r, { registeredImageDigest: REG });
    expect(g.ok && g.grades.map((x) => [x.runId, x.status, x.codes])).toEqual([
      [`mr1v7a-${T1}`, "ungradable", ["RUN_STAMP_MISSING"]],
    ]);
  });

  it("refuses a root without RECORD.md or without the supervisor ledger", () => {
    expect(gradeMeasuredR1Root(root(null, []), { registeredImageDigest: REG })).toEqual({
      ok: false,
      codes: ["RECORD_MISSING"],
    });
    expect(
      gradeMeasuredR1Root(root([rec(`mr1v7a-${T1}`, T1, "no-gate")], null), {
        registeredImageDigest: REG,
      }),
    ).toEqual({
      ok: false,
      codes: ["LEDGER_MISSING"],
    });
  });

  it("refuses a symlinked ledger, and malformed lines in either file", () => {
    const r = root([rec(`mr1v7a-${T1}`, T1, "no-gate")], null);
    const target = join(r, "elsewhere.tsv");
    writeFileSync(target, `${led(`mr1v7a-${T1}`, "RECORDED", T1, "no-gate")}\n`);
    mkdirSync(join(r, "supervise"));
    symlinkSync(target, join(r, "supervise", "ledger.tsv"));
    expect(gradeMeasuredR1Root(r, { registeredImageDigest: REG })).toEqual({
      ok: false,
      codes: ["LEDGER_NOT_REGULAR_FILE"],
    });
    const bad = root(["garbage"], ["also garbage"]);
    expect(gradeMeasuredR1Root(bad, { registeredImageDigest: REG })).toEqual({
      ok: false,
      codes: ["RECORD_LINE_MALFORMED:1", "LEDGER_LINE_MALFORMED:1"],
    });
  });
});

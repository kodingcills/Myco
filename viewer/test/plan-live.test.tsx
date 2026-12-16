import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLAN_RUN_EXIT } from "../../src/planner/cli.ts";
import {
  type OpenedFile,
  PlanView,
  READ_ATTEMPTS,
  readSnapshot,
} from "../src/components/PlanView.tsx";
import { readPlan } from "../src/data/plan.ts";
import { PLAN_RUN_EXITS } from "../src/data/plan-events.ts";
import {
  advance,
  earlierAttempt,
  type FollowState,
  QUIET_MS,
  type Snapshot,
  startFollow,
} from "../src/data/plan-follow.ts";
import { EXAMPLE_PLAN, runPlace, startPausedRun } from "./support/paused-plan-run.ts";

/**
 * #1311 part B: `#/plan` follows a running `myco plan run --events <file>` live. Every run here is
 * the real command over `examples/planner/` with its scripted agent and the real gate (no model,
 * no network, $0), held at each agent and gate hook, so the screen is checked while the run is in
 * progress, not only after it ends. At every moment the screen is built from exactly what the
 * events file holds then, through the same reader and follower the app polls with.
 */

const planText = readFileSync(EXAMPLE_PLAN, "utf8");
const planFile: OpenedFile = { name: "plan.json", text: planText };
const plan = (() => {
  const read = readPlan(planText);
  if (!read.ok) throw new Error(read.problem);
  return read.plan;
})();
const ORDER = ["milk", "bread", "eggs"];
/** Existing scripted agent for another plan (no `milk` entry), so the real runner throws on `milk`. */
const THROWING_AGENT = fileURLToPath(
  new URL("../../test/planner/fixtures/plan-run/agent-right.json", import.meta.url),
);

function render(live: FollowState, canFollow = true): string {
  return renderToStaticMarkup(
    <PlanView
      planText={undefined}
      recordingText={undefined}
      goal=""
      opened={{ plan: planFile, live }}
      canFollow={canFollow}
    />,
  );
}

/** Each step's live status word on the screen; `undefined` when the node shows none. */
function statuses(html: string): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const item of html.split("<li").slice(1)) {
    const id = /aria-label="Step ([^"]+)"/.exec(item)?.[1];
    if (id === undefined) continue;
    out[id] = /data-plan-live-status="([^"]+)"/.exec(item)?.[1];
  }
  return out;
}

function runLine(html: string): { source: string; role: string; text: string } {
  const match =
    /<div data-plan-status="true" data-plan-live-run="([^"]+)" role="([^"]+)"[^>]*><p data-plan-detail="true"[^>]*>(.*?)<\/p>/.exec(
      html,
    );
  if (!match) throw new Error("no run line on the screen");
  return { source: match[1]!, role: match[2]!, text: decode(match[3]!.replace(/<[^>]*>/g, "")) };
}

/** No step shows any live status: what a refused or replaced file must look like. */
function expectNoStatus(html: string) {
  expect(statuses(html)).toEqual({ milk: undefined, bread: undefined, eggs: undefined });
  expect(html).not.toContain("data-plan-live-status");
  expect(html).not.toContain("gate verdict");
}

const decode = (text: string) =>
  text.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

const read = (path: string): Snapshot => ({ kind: "read", text: readFileSync(path, "utf8") });

const places: ReturnType<typeof runPlace>[] = [];
afterAll(() => {
  for (const place of places.splice(0)) place.close();
});
function place() {
  const p = runPlace();
  places.push(p);
  return p;
}

interface Moment {
  readonly at: string;
  readonly html: string;
  readonly state: FollowState;
}

/**
 * Runs the command, held at every hook. At each hold (and once at the end) the follower reads the
 * events file as it is at that moment, and the screen is rendered from it.
 */
async function followRun(
  options: Parameters<typeof startPausedRun>[0],
  earlier?: FollowState,
): Promise<{ moments: Moment[]; code: number; state: FollowState }> {
  const run = startPausedRun(options);
  const moments: Moment[] = [];
  let now = 0;
  let state = startFollow(options.eventsName, now, earlier ? earlierAttempt(earlier) : undefined);
  try {
    for (;;) {
      const message = await run.next();
      now += 1;
      state = advance(state, read(run.events), now, plan);
      moments.push({
        at: message.kind === "held" ? message.at : "end",
        html: render(state),
        state,
      });
      if (message.kind === "done") return { moments, code: message.code, state };
      run.release();
    }
  } finally {
    await run.stop();
  }
}

/** Every distinct status a step showed, in the order it showed them. */
function history(moments: readonly Moment[], stepId: string): (string | undefined)[] {
  const seen: (string | undefined)[] = [];
  for (const m of moments) {
    const s = statuses(m.html)[stepId];
    if (seen.at(-1) !== s) seen.push(s);
  }
  return seen;
}

describe("#1311 B repro: a running myco plan run is followed live, in order, while it runs", () => {
  let moments: Moment[];
  let code: number;
  beforeAll(async () => {
    ({ moments, code } = await followRun({ place: place(), eventsName: "events.jsonl" }));
  }, 60_000);

  it("shows each step's status change in order at every hold of the run, before it ends", () => {
    expect(code).toBe(0);
    expect(moments.map((m) => m.at)).toEqual([
      "agent:milk",
      "gate:milk",
      "agent:bread",
      "gate:bread",
      "agent:eggs",
      "gate:eggs",
      "end",
    ]);
    const at = (name: string) => statuses(moments.find((m) => m.at === name)!.html);
    // The run starts: the first step runs, the others wait.
    expect(at("agent:milk")).toEqual({ milk: "Running", bread: "Pending", eggs: "Pending" });
    // The gate is being asked, but its verdict is not written yet: no verdict is shown.
    expect(at("gate:milk")).toEqual({ milk: "Running", bread: "Pending", eggs: "Pending" });
    expect(at("agent:bread")).toEqual({ milk: "Verified", bread: "Running", eggs: "Pending" });
    expect(at("gate:bread")).toEqual({ milk: "Verified", bread: "Running", eggs: "Pending" });
    expect(at("agent:eggs")).toEqual({ milk: "Verified", bread: "Verified", eggs: "Running" });
    expect(at("gate:eggs")).toEqual({ milk: "Verified", bread: "Verified", eggs: "Running" });
    expect(at("end")).toEqual({ milk: "Verified", bread: "Verified", eggs: "Verified" });
    for (const id of ORDER) {
      const seen = history(moments, id);
      expect(seen.at(-2)).toBe("Running");
      expect(seen.at(-1)).toBe("Verified");
    }
    expect(history(moments, "bread")).toEqual(["Pending", "Running", "Verified"]);
    expect(history(moments, "eggs")).toEqual(["Pending", "Running", "Verified"]);
  });

  it("says the run is in progress at every hold, and ended ALL_VERIFIED only at the end", () => {
    for (const m of moments.slice(0, -1)) {
      expect(runLine(m.html)).toMatchObject({ source: "following", role: "status" });
      expect(runLine(m.html).text).toMatch(/^Run example, \d+ events so far\. Following/);
    }
    const end = runLine(moments.at(-1)!.html);
    expect(end).toEqual({
      source: "ended",
      role: "status",
      text: "Run example ended: exit 0 ALL_VERIFIED.",
    });
    // An ended run is never shown as running, and following stops: a later read changes nothing.
    expect(moments.at(-1)!.html).not.toContain('data-plan-live-status="Running"');
    const last = moments.at(-1)!.state;
    expect(advance(last, { kind: "gone" }, 99, plan)).toBe(last);
  });

  it("shows no key, token or host path: only the file's name", () => {
    for (const m of moments) {
      expect(m.html).not.toContain("/tmp");
      expect(m.html).not.toContain(process.cwd());
      expect(m.html).not.toMatch(/token|secret|api[_-]?key/i);
    }
  });
});

describe("#1311 B paths: refuted, then retried", () => {
  let first: Awaited<ReturnType<typeof followRun>>;
  let retry: Awaited<ReturnType<typeof followRun>>;
  beforeAll(async () => {
    const p = place();
    first = await followRun({
      place: p,
      eventsName: "first.jsonl",
      agent: "agent-eggs-slips.json",
    });
    retry = await followRun({ place: p, eventsName: "retry.jsonl" }, first.state);
  }, 60_000);

  it("a step refuted: shown running while the gate decides, then Refuted, and the run ends STEP_REFUTED", () => {
    expect(first.code).toBe(1);
    const held = first.moments.find((m) => m.at === "gate:eggs")!;
    expect(statuses(held.html).eggs).toBe("Running");
    const end = first.moments.at(-1)!;
    expect(statuses(end.html)).toEqual({ milk: "Verified", bread: "Verified", eggs: "Refuted" });
    expect(runLine(end.html)).toEqual({
      source: "ended",
      role: "status",
      text: "Run example ended: exit 1 STEP_REFUTED at step eggs.",
    });
    expect(history(first.moments, "eggs")).toEqual(["Pending", "Running", "Refuted"]);
  });

  it("the retry (same run, a new events file) is labelled a retry, and the refuted step is retried to Verified", () => {
    expect(retry.code).toBe(0);
    for (const m of retry.moments)
      expect(m.html).toContain(
        "Retry of run example: the earlier events file, first.jsonl, ended STEP_REFUTED at step eggs.",
      );
    const held = retry.moments.find((m) => m.at === "agent:eggs")!;
    expect(statuses(held.html).eggs).toBe("Running");
    expect(held.html).toContain("Retried: first.jsonl ended with it refuted in round 3");
    expect(history(retry.moments, "eggs")).toEqual(["Pending", "Running", "Verified"]);
    expect(runLine(retry.moments.at(-1)!.html).text).toBe(
      "Run example ended: exit 0 ALL_VERIFIED.",
    );
  });

  it("a different run followed after is labelled as another run, never as a retry", () => {
    const other = { ...first.state, earlier: { ...earlierAttempt(first.state)!, runId: "run-9" } };
    const html = render(other);
    expect(html).toContain(
      "This is run example, a different run from run run-9 in first.jsonl. Nothing from first.jsonl is shown here.",
    );
    expect(html).not.toContain("Retried:");
  });
});

/** The lines of a real ALL_VERIFIED run of the example, for the paths below. */
let lines: string[];
beforeAll(async () => {
  const { state } = await followRun({ place: place(), eventsName: "lines.jsonl" });
  lines = state.text.slice(0, -1).split("\n");
  expect(lines).toHaveLength(9);
}, 60_000);

const text = (ls: readonly string[]) => ls.map((l) => `${l}\n`).join("");
const edit = (line: string, change: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(line), ...change });
/** Follow `snapshots` in turn, one second apart. */
function follow(...snapshots: Snapshot[]): FollowState {
  let state = startFollow("events.jsonl", 0);
  for (const [i, s] of snapshots.entries()) state = advance(state, s, (i + 1) * 1000, plan);
  return state;
}
const sofar = (n: number): Snapshot => ({ kind: "read", text: text(lines.slice(0, n)) });

describe("#1311 B paths: interrupted, stopped or vanished, never faked", () => {
  it("the run starts: before any step, every step is Pending", () => {
    const html = render(follow(sofar(2)));
    expect(statuses(html)).toEqual({ milk: "Pending", bread: "Pending", eggs: "Pending" });
    expect(runLine(html).source).toBe("following");
  });

  it("the file stops growing with no run-ended: labelled quiet, the running step is only 'last seen running'", () => {
    let state = follow(sofar(5));
    state = advance(state, sofar(5), 1000 + QUIET_MS - 1, plan);
    expect(state.source).toBe("following");
    state = advance(state, sofar(5), 1000 + QUIET_MS, plan);
    const html = render(state);
    expect(statuses(html)).toEqual({
      milk: "Verified",
      bread: "Last seen running",
      eggs: "Pending",
    });
    expect(runLine(html).source).toBe("quiet");
    expect(runLine(html).text).toContain("The run has not ended");
    expect(runLine(html).text).toContain("may have been interrupted");
    // New lines bring it back to following.
    state = advance(state, sofar(6), 1000 + QUIET_MS + 1, plan);
    expect(state.source).toBe("following");
    expect(statuses(render(state)).bread).toBe("Verified");
  });

  it("the file disappears mid-run: an alert, the last state as it was, and following stops", () => {
    const state = follow(sofar(5), { kind: "gone" }, sofar(9));
    const html = render(state);
    expect(state.source).toBe("gone");
    expect(runLine(html).role).toBe("alert");
    expect(runLine(html).text).toContain("is gone and the run never ended in it");
    expect(statuses(html)).toEqual({
      milk: "Verified",
      bread: "Last seen running",
      eggs: "Pending",
    });
  });

  it("the file can no longer be read: an alert, and nothing moves on", () => {
    const state = follow(sofar(5), { kind: "unreadable" }, sofar(9));
    expect(state.source).toBe("unreadable");
    expect(runLine(render(state)).role).toBe("alert");
    expect(statuses(render(state)).bread).toBe("Last seen running");
  });

  it("a last line still being written is held back, never guessed", () => {
    const half = lines[5]!.slice(0, 40);
    const state = follow({ kind: "read", text: text(lines.slice(0, 5)) + half });
    expect(statuses(render(state)).bread).toBe("Running");
  });

  it("a half-written first line with no whole lines before it is held back, not refused", () => {
    const firstHalf = lines[0]!.slice(0, 20);
    const partial = follow({ kind: "read", text: firstHalf });
    expect(partial.source).toBe("following");
    const partialHtml = render(partial);
    expect(runLine(partialHtml).role).toBe("status");
    expect(runLine(partialHtml).text).toContain("No event was written yet");
    expectNoStatus(partialHtml);
    const next = advance(partial, sofar(2), 2000, plan);
    expect(next.source).toBe("following");
    expect(statuses(render(next))).toEqual({
      milk: "Pending",
      bread: "Pending",
      eggs: "Pending",
    });
  });

  it("an empty file waits for its first event and shows no status", () => {
    const html = render(follow({ kind: "read", text: "" }));
    expect(statuses(html)).toEqual({ milk: undefined, bread: undefined, eggs: undefined });
    expect(runLine(html).text).toContain("No event was written yet");
  });
});

describe("#1311 B paths: a stale or foreign run is refused or labelled", () => {
  it("a line about another run refuses the whole file: an alert, and no step status at all", () => {
    const bad = [...lines.slice(0, 4), edit(lines[4]!, { runId: "run-9" })];
    const html = render(follow({ kind: "read", text: text(bad) }));
    expect(runLine(html).role).toBe("alert");
    expect(runLine(html).text).toContain("is about run run-9, not run example");
    expect(statuses(html)).toEqual({ milk: undefined, bread: undefined, eggs: undefined });
  });

  it("a file replaced under the viewer (its earlier lines changed) is refused, and following stops", () => {
    const before = follow(sofar(4));
    expect(statuses(render(before)).milk).toBe("Verified");
    const other = lines.map((l) => edit(l, { runId: "run-9" }));
    const state = follow(sofar(4), { kind: "read", text: text(other) }, sofar(9));
    expect(state.source).toBe("replaced");
    const html = render(state);
    expect(runLine(html).role).toBe("alert");
    expect(runLine(html).text).toContain("changed under the viewer");
    expect(runLine(html).text).toContain("no step status is shown");
    expect(html).not.toContain("run-9");
    // Nothing read from the file before it changed is shown any more: no Verified, no status.
    expectNoStatus(html);
  });

  it("round 1 repro: a file re-pointed to another run with milk refuted never keeps milk Verified", () => {
    const repointed = [
      ...lines.slice(0, 3).map((l) => edit(l, { runId: "run-9" })),
      edit(lines[3]!, { runId: "run-9", verdict: "refuted", accepted: false, unlocked: false }),
    ];
    const state = follow(sofar(4), { kind: "read", text: text(repointed) });
    expect(state.source).toBe("replaced");
    const html = render(state);
    expect(runLine(html).role).toBe("alert");
    expectNoStatus(html);
    expect(html).not.toContain("Verified");
  });

  it("a truncated file (a held-back half line, or whole lines, disappear) is refused the same way", () => {
    const half = lines[5]!.slice(0, 40);
    const lostHalf = follow({ kind: "read", text: text(lines.slice(0, 5)) + half }, sofar(5));
    const lostLines = follow(sofar(5), sofar(3));
    for (const state of [lostHalf, lostLines]) {
      expect(state.source).toBe("replaced");
      const html = render(state);
      expect(runLine(html).role).toBe("alert");
      expectNoStatus(html);
      expect(html).not.toContain("Last seen running");
    }
  });

  it("an alert carries an icon and text tokens, never a status word", () => {
    const html = render(follow(sofar(4), sofar(3)));
    expect(html).toMatch(
      /<p data-plan-detail="true" data-plan-live-alert="true"><svg[^>]*aria-hidden="true"/,
    );
  });

  it("an events file for another plan is refused", () => {
    const bad = [lines[0]!, edit(lines[1]!, { steps: ["root", "sink"] })];
    const html = render(follow({ kind: "read", text: text(bad) }));
    expect(runLine(html).text).toContain("does not match this plan");
    expect(html).not.toContain("data-plan-live-status");
  });
});

describe("#1311 B mutants: nothing is shown as verified unless an event says so", () => {
  it("no verdict before its event: step-started alone shows Running", () => {
    expect(statuses(render(follow(sofar(3)))).milk).toBe("Running");
  });

  it("a refuted step is never shown verified, and an unlocked refuted line is refused", () => {
    const refuted = edit(lines[3]!, { verdict: "refuted", accepted: false, unlocked: false });
    expect(
      statuses(render(follow({ kind: "read", text: text([...lines.slice(0, 3), refuted]) }))).milk,
    ).toBe("Refuted");
    const lying = edit(lines[3]!, { verdict: "refuted" });
    const html = render(follow({ kind: "read", text: text([...lines.slice(0, 3), lying]) }));
    expect(runLine(html).role).toBe("alert");
    expect(html).not.toContain('data-plan-live-status="Verified"');
  });

  it("verified but not accepted is shown Not accepted, never Verified", () => {
    const line = edit(lines[3]!, { accepted: false, unlocked: false });
    expect(
      statuses(render(follow({ kind: "read", text: text([...lines.slice(0, 3), line]) }))).milk,
    ).toBe("Not accepted");
  });

  it("a dropped event (a gap in seq) is not swallowed: the file is refused", () => {
    const html = render(
      follow({ kind: "read", text: text([...lines.slice(0, 3), ...lines.slice(4, 6)]) }),
    );
    expect(runLine(html).role).toBe("alert");
    expect(runLine(html).text).toContain("Event seq 3 is missing");
    expect(html).not.toContain("data-plan-live-status");
  });

  it("a malformed event is not swallowed: the file is refused", () => {
    const html = render(follow({ kind: "read", text: text([...lines.slice(0, 3), "{not json"]) }));
    expect(runLine(html).text).toContain("Event 4 is not valid JSON");
    expect(html).not.toContain("data-plan-live-status");
  });

  it("an unknown kind or field is refused", () => {
    for (const [bad, problem] of [
      [edit(lines[3]!, { kind: "step-guessed" }), "has an unknown kind"],
      [edit(lines[3]!, { extra: 1 }), "has unknown field(s): extra"],
    ] as const) {
      const html = render(follow({ kind: "read", text: text([...lines.slice(0, 3), bad]) }));
      expect(runLine(html)).toMatchObject({ source: "refused", role: "alert" });
      expect(runLine(html).text).toContain(problem);
      expectNoStatus(html);
    }
  });

  it("a run-ended that claims ALL_VERIFIED with a step never verified is refused", () => {
    const end = edit(lines[8]!, { seq: 5, verified: ["milk", "bread"] });
    const html = render(follow({ kind: "read", text: text([...lines.slice(0, 5), end]) }));
    expect(runLine(html).role).toBe("alert");
    expect(html).not.toContain("ended: exit 0");
  });

  it("anything after run-ended is refused", () => {
    const after = edit(lines[2]!, { seq: 9 });
    expect(runLine(render(follow({ kind: "read", text: text([...lines, after]) }))).role).toBe(
      "alert",
    );
  });
});

/**
 * Each fail-closed rule of the reader, isolated: every file below breaks exactly one rule and is
 * otherwise valid, so removing that rule alone makes the file read (and its test fail).
 */
describe("#1311 B guards: each rule alone refuses the file, and no step shows a status", () => {
  const refusedWith = (ls: readonly string[], problem: string) => {
    const html = render(follow({ kind: "read", text: text(ls) }));
    expect(runLine(html)).toMatchObject({ source: "refused", role: "alert" });
    expect(runLine(html).text).toContain(problem);
    expectNoStatus(html);
  };
  /** A run-ended line after `ls`, with these fields. */
  const ended = (ls: readonly string[], change: Record<string, unknown>) =>
    edit(lines[8]!, { seq: ls.length, ...change });

  it("a wrong schema on run-started", () =>
    refusedWith(
      [edit(lines[0]!, { schema: "myco.planner.run-events/2" }), lines[1]!],
      "schema must be myco.planner.run-events/1",
    ));

  it("a second run-started", () =>
    refusedWith([lines[0]!, edit(lines[0]!, { seq: 1 })], "starts the run a second time"));

  it("a second plan-approved", () =>
    refusedWith(
      [lines[0]!, lines[1]!, edit(lines[1]!, { seq: 2 })],
      "approves the plan a second time",
    ));

  it("a plan-approved that lists a step twice", () =>
    refusedWith(
      [lines[0]!, edit(lines[1]!, { steps: ["milk", "milk", "bread"] })],
      "does not match this plan",
    ));

  it("a plan-approved that omits a step of the plan", () =>
    refusedWith(
      [lines[0]!, edit(lines[1]!, { steps: ["milk", "bread"] })],
      "does not match this plan",
    ));

  it("a plan-approved that names a step the plan does not have", () =>
    refusedWith(
      [lines[0]!, edit(lines[1]!, { steps: ["milk", "bread", "zzz"] })],
      "does not match this plan",
    ));

  it("a step started before plan-approved", () =>
    refusedWith(
      [lines[0]!, edit(lines[2]!, { seq: 1 })],
      "starts a step before the plan was approved",
    ));

  it("a step started while another step is undecided", () =>
    refusedWith(
      [...lines.slice(0, 5), edit(lines[6]!, { seq: 5, round: 3 })],
      "starts a step while step bread is undecided",
    ));

  it("a step-started with the wrong round number", () =>
    refusedWith([lines[0]!, lines[1]!, edit(lines[2]!, { round: 2 })], "Event 3.round must be 1"));

  it("a step-started naming a step the plan does not have", () =>
    refusedWith(
      [lines[0]!, lines[1]!, edit(lines[2]!, { stepId: "zzz" })],
      "names a step the plan does not have",
    ));

  it("a step started before its dependencies were verified", () =>
    refusedWith(
      [lines[0]!, lines[1]!, edit(lines[4]!, { seq: 2, round: 1 })],
      "step bread started before milk was verified",
    ));

  it("a step decided before it was started", () =>
    refusedWith(
      [lines[0]!, lines[1]!, edit(lines[3]!, { seq: 2 })],
      "decides a step that was not started in that round",
    ));

  it("a step-decided with an unknown verdict", () =>
    refusedWith(
      [
        ...lines.slice(0, 3),
        edit(lines[3]!, { verdict: "guessed", accepted: false, unlocked: false }),
      ],
      "Event 4.verdict must be one of verified, refuted, uncertain",
    ));

  it("a step-decided whose accepted is not boolean", () =>
    refusedWith(
      [
        ...lines.slice(0, 3),
        edit(lines[3]!, { verdict: "refuted", accepted: "no", unlocked: false }),
      ],
      "Event 4.accepted must be true or false",
    ));

  it("a verified, not-accepted step-decided cannot unlock", () =>
    refusedWith(
      [
        ...lines.slice(0, 3),
        edit(lines[3]!, { verdict: "verified", accepted: false, unlocked: true }),
      ],
      "unlocked must be true exactly when the verdict is verified and accepted",
    ));

  it("a verified, accepted step-decided must unlock", () =>
    refusedWith(
      [
        ...lines.slice(0, 3),
        edit(lines[3]!, { verdict: "verified", accepted: true, unlocked: false }),
      ],
      "unlocked must be true exactly when the verdict is verified and accepted",
    ));

  it("a step started twice", () =>
    refusedWith(
      [...lines.slice(0, 4), edit(lines[2]!, { seq: 4, round: 2 })],
      "starts step milk a second time",
    ));

  it("a step started after the run stopped", () => {
    const refuted = edit(lines[5]!, { verdict: "refuted", accepted: false, unlocked: false });
    // eggs needs only milk, which is verified: only the stop forbids starting it.
    refusedWith(
      [...lines.slice(0, 5), refuted, lines[6]!],
      "starts a step after step bread stopped the run",
    );
  });

  it("an otherwise valid line after run-ended", () => {
    const head = lines.slice(0, 4);
    const end = ended(head, {
      exit: { code: 9, name: "FAILED" },
      outcome: null,
      verified: ["milk"],
    });
    // Starting bread is valid on its own (milk is verified, nothing stopped the run).
    refusedWith([...head, end, edit(lines[4]!, { seq: 5 })], "comes after the run ended");
  });

  it("ALL_VERIFIED with a step never verified, its verified list otherwise right", () => {
    const head = lines.slice(0, 6);
    refusedWith(
      [...head, ended(head, { verified: ["milk", "bread"] })],
      "says ALL_VERIFIED, but not every step of this plan was verified",
    );
  });

  it("a verified list that disagrees with the rounds, every step verified", () =>
    refusedWith(
      [...lines.slice(0, 8), edit(lines[8]!, { verified: ["milk", "bread"] })],
      "verified does not match the steps the run verified",
    ));

  it("an exit name myco plan run never ends with", () =>
    refusedWith(
      [
        ...lines.slice(0, 8),
        edit(lines[8]!, { exit: { code: 0, name: "ALL_VERIFIED_X" }, outcome: null }),
      ],
      "exit is not an exit myco plan run ends with",
    ));

  it("an exit code that is not its name's", () =>
    refusedWith(
      [...lines.slice(0, 8), edit(lines[8]!, { exit: { code: 1, name: "ALL_VERIFIED" } })],
      "exit is not an exit myco plan run ends with",
    ));

  it("an outcome of another kind than the exit", () =>
    refusedWith(
      [
        ...lines.slice(0, 8),
        edit(lines[8]!, { outcome: { kind: "STEP_REFUTED", stepId: "eggs" } }),
      ],
      "outcome is STEP_REFUTED, but the run exits ALL_VERIFIED",
    ));

  it("STEP_REFUTED at a step the rounds verified, and none stopped the run", () => {
    const head = lines.slice(0, 6);
    const end = ended(head, {
      exit: { code: 1, name: "STEP_REFUTED" },
      outcome: { kind: "STEP_REFUTED", stepId: "bread" },
      verified: ["milk", "bread"],
    });
    refusedWith(
      [...head, end],
      "says STEP_REFUTED at step bread, but the rounds stopped at no step",
    );
  });

  it("STEP_REFUTED with no outcome, and no step that stopped the run", () => {
    const head = lines.slice(0, 6);
    const end = ended(head, {
      exit: { code: 1, name: "STEP_REFUTED" },
      outcome: null,
      verified: ["milk", "bread"],
    });
    refusedWith([...head, end], "says STEP_REFUTED, but the rounds stopped at no step");
  });

  it("STEP_REFUTED naming another step than the one that stopped the run", () => {
    const head = [
      ...lines.slice(0, 7),
      edit(lines[7]!, { verdict: "refuted", accepted: false, unlocked: false }),
    ];
    const end = ended(head, {
      exit: { code: 1, name: "STEP_REFUTED" },
      outcome: { kind: "STEP_REFUTED", stepId: "milk" },
      verified: ["milk", "bread"],
    });
    refusedWith([...head, end], "says STEP_REFUTED at step milk, but the rounds stopped at eggs");
  });

  it("STEP_UNCERTAIN with no step that stopped the run", () => {
    const head = lines.slice(0, 6);
    const end = ended(head, {
      exit: { code: 2, name: "STEP_UNCERTAIN" },
      outcome: { kind: "STEP_UNCERTAIN", stepId: "bread" },
      verified: ["milk", "bread"],
    });
    refusedWith(
      [...head, end],
      "says STEP_UNCERTAIN at step bread, but the rounds stopped at no step",
    );
  });

  it("the viewer's exit table is myco plan run's own", () => {
    expect(PLAN_RUN_EXITS).toEqual(PLAN_RUN_EXIT);
  });
});

describe("#1311 B: one poll's read of the picked file", () => {
  const handle = (failures: string[]) => {
    let calls = 0;
    return {
      get calls() {
        return calls;
      },
      name: "events.jsonl",
      async getFile() {
        const failure = failures[calls++];
        if (failure !== undefined) throw new DOMException("no read", failure);
        return new File(["line\n"], "events.jsonl");
      },
    };
  };

  it("a read refused while the run appends is tried again before the file is called unreadable", async () => {
    const twice = handle(["NotReadableError", "NotReadableError"]);
    expect(await readSnapshot(twice)).toEqual({ kind: "read", text: "line\n" });
    expect(twice.calls).toBe(READ_ATTEMPTS);
    const always = handle(Array(READ_ATTEMPTS).fill("NotReadableError"));
    expect(await readSnapshot(always)).toEqual({ kind: "unreadable" });
    expect(always.calls).toBe(READ_ATTEMPTS);
  });

  it("a file that is gone is gone at once", async () => {
    const gone = handle(["NotFoundError"]);
    expect(await readSnapshot(gone)).toEqual({ kind: "gone" });
    expect(gone.calls).toBe(1);
  });

  it("an ended run is not shown running, and steps it never reached say so", () => {
    const decided = edit(lines[3]!, {
      verdict: "refuted",
      accepted: false,
      unlocked: false,
      reasonCodes: [],
    });
    const end = edit(lines[8]!, {
      seq: 4,
      exit: { code: 1, name: "STEP_REFUTED" },
      outcome: { kind: "STEP_REFUTED", stepId: "milk" },
      verified: [],
    });
    const html = render(follow({ kind: "read", text: text([...lines.slice(0, 3), decided, end]) }));
    expect(statuses(html)).toEqual({ milk: "Refuted", bread: "Not reached", eggs: "Not reached" });
    expect(runLine(html).text).toBe("Run example ended: exit 1 STEP_REFUTED at step milk.");
  });

  it("an ended run with a step still in flight (AGENT_FAILED, exit 8, and HARNESS_HALT, exit 11) shows Last seen running, never Running", () => {
    const agentFailed = [
      '{"seq":0,"runId":"example","kind":"run-started","schema":"myco.planner.run-events/1","source":"x","approval":"x"}',
      '{"seq":1,"runId":"example","kind":"plan-approved","steps":["milk","bread","eggs"]}',
      '{"seq":2,"runId":"example","kind":"step-started","round":1,"stepId":"milk"}',
      '{"seq":3,"runId":"example","kind":"run-ended","exit":{"code":8,"name":"AGENT_FAILED"},"outcome":{"kind":"AGENT_FAILED","stepId":"milk"},"refusal":null,"verified":[]}',
    ];
    const agentState = follow({ kind: "read", text: text(agentFailed) });
    expect(agentState.source).toBe("ended");
    const agentHtml = render(agentState);
    expect(runLine(agentHtml)).toEqual({
      source: "ended",
      role: "status",
      text: "Run example ended: exit 8 AGENT_FAILED at step milk.",
    });
    expect(statuses(agentHtml)).toEqual({
      milk: "Last seen running",
      bread: "Not reached",
      eggs: "Not reached",
    });
    expect(agentHtml).not.toContain('data-plan-live-status="Running"');

    const harnessHalt = [
      ...agentFailed.slice(0, 3),
      '{"seq":3,"runId":"example","kind":"run-ended","exit":{"code":11,"name":"HARNESS_HALT"},"outcome":null,"refusal":{"stage":"harness","code":"host-landing-io","stepId":"milk","detail":"the harness under the agent failed (see the code); not an agent outcome (CLAUDE.md section 6)"},"verified":[]}',
    ];
    const haltState = follow({ kind: "read", text: text(harnessHalt) });
    expect(haltState.source).toBe("ended");
    const haltHtml = render(haltState);
    expect(runLine(haltHtml)).toEqual({
      source: "ended",
      role: "status",
      text: "Run example ended: exit 11 HARNESS_HALT.",
    });
    expect(statuses(haltHtml)).toEqual({
      milk: "Last seen running",
      bread: "Not reached",
      eggs: "Not reached",
    });
    expect(haltHtml).not.toContain('data-plan-live-status="Running"');
  });

  it("a real run whose scripted agent throws (AGENT_FAILED, exit 8) writes a step in flight and ends showing Last seen running, never Running", async () => {
    const { moments, code, state } = await followRun({
      place: place(),
      eventsName: "agent-throws.jsonl",
      agent: THROWING_AGENT,
    });
    expect(code).toBe(8);
    expect(moments.map((m) => m.at)).toEqual(["agent:milk", "end"]);
    expect(statuses(moments[0]!.html)).toEqual({
      milk: "Running",
      bread: "Pending",
      eggs: "Pending",
    });
    const end = moments.at(-1)!;
    expect(state.source).toBe("ended");
    expect(state.text.trimEnd().split("\n")).toHaveLength(4);
    expect(runLine(end.html)).toEqual({
      source: "ended",
      role: "status",
      text: "Run example ended: exit 8 AGENT_FAILED at step milk.",
    });
    expect(statuses(end.html)).toEqual({
      milk: "Last seen running",
      bread: "Not reached",
      eggs: "Not reached",
    });
    expect(end.html).not.toContain('data-plan-live-status="Running"');
  }, 60_000);
});

describe("#1311 B: the follow control", () => {
  it("a browser that cannot re-read a file says so and offers no follow button", () => {
    const html = render(follow(sofar(2)), false);
    expect(html).toContain("This browser cannot re-read a file as it grows");
    expect(html).not.toContain("Follow a running run");
  });

  it("with no plan open, the follow button is disabled", () => {
    const html = renderToStaticMarkup(
      <PlanView planText={undefined} recordingText={undefined} goal="" opened={{}} />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Follow a running run/);
  });
});

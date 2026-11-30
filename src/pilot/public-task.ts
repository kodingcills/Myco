/**
 * #945 piece 1: the Windows path's plumbing check runs on ONE pinned public task, never on a
 * Myco-authored one (lead ruling, #945 brief: "the plumbing check runs on a public task only";
 * #675: live trial tokens go only to the public OSWorld and WindowsAgentArena subsets, never to
 * fc-v1, ms-long-v1, the capability packs or demo rows).
 *
 * A pin names the upstream repository, a full commit SHA and the upstream task id, exactly as
 * the upstream benchmark spells it:
 *
 *   microsoft/WindowsAgentArena@<40 lowercase hex>:<task id>
 *
 * Only WindowsAgentArena (WAA) is a Windows-path benchmark: OSWorld's tasks run on its Ubuntu
 * image (the Linux fleet path, #818 / #954), so an OSWorld pin is refused here. The task id
 * must have WAA's own shape (a UUID with the `-WOS` suffix, `INF-` for its infeasible task), so
 * no Myco task id (`fc-v1-001`, ...) can ever be pinned.
 *
 * A pinned public task still cannot run on the Windows path until the pieces below are built
 * (#945 pieces 2 to 4). Each is a refusal with a code, so the plumbing launch fails closed
 * before any VM, guest channel or model process is touched, and no tokens are spent on a trial
 * that could not show the three plumbing properties:
 *  - `PUBLIC_TASK_SETUP_UNAVAILABLE`: nothing applies the WAA task's own setup in the guest or
 *    captures its end state (piece 2; blocked on the #682 licence ruling for WAA assets, #945
 *    lead decision (a));
 *  - `PUBLIC_TASK_GATE_UNAVAILABLE`: `myco.gate/v1` has no family for a public Windows task
 *    (piece 3; #945 lead decision (b));
 *  - `PUBLIC_TASK_GRADER_UNAVAILABLE`: no upstream WAA evaluator is the independent grader on
 *    main (piece 4; #682 item 3).
 * A later PR that builds a piece removes its entry from `PUBLIC_TASK_GAPS` in the same change.
 *
 * Even with no gap left, the launch refuses (`PUBLIC_TASK_NOT_IN_PLAN`) unless the trial it
 * would run (the plan's first) IS the pinned task, so emptying the gap list alone can never
 * start a Myco-authored trial in plumbing mode.
 *
 * Pure: no file, network or environment access.
 */

/** The one Windows-path public benchmark and its upstream repository (owner/name). */
export const WINDOWS_PUBLIC_BENCHMARKS = {
  windowsagentarena: "microsoft/WindowsAgentArena",
} as const;

export type WindowsPublicBenchmark = keyof typeof WINDOWS_PUBLIC_BENCHMARKS;

export interface PublicTaskPin {
  readonly benchmark: WindowsPublicBenchmark;
  /** Upstream repository, `owner/name`. */
  readonly repo: string;
  /** Full upstream commit SHA (40 lowercase hex): a branch or tag never pins a task. */
  readonly commit: string;
  /** The upstream task id, verbatim. */
  readonly taskId: string;
}

const COMMIT = /^[0-9a-f]{40}$/;
/** WAA's task id shape: a UUID with the `-WOS` suffix; `INF-` marks its infeasible task. */
const WAA_TASK_ID =
  /^(?:INF-)?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}-WOS$/;
const SPEC = /^([^@:\s]+)@([^@:\s]+):([^@:\s]+)$/;

export const PUBLIC_TASK_SPEC_FORMAT = "microsoft/WindowsAgentArena@<40-hex commit>:<WAA task id>";

/** Parse a `--public-task` spec; throws naming every problem. */
export function parsePublicTaskPin(spec: string): PublicTaskPin {
  const m = SPEC.exec(spec);
  if (m === null)
    throw new Error(`PUBLIC_TASK_PIN_INVALID: a public task pin is ${PUBLIC_TASK_SPEC_FORMAT}`);
  const [, repo, commit, taskId] = m as unknown as [string, string, string, string];
  const benchmark = (Object.keys(WINDOWS_PUBLIC_BENCHMARKS) as WindowsPublicBenchmark[]).find(
    (b) => WINDOWS_PUBLIC_BENCHMARKS[b] === repo,
  );
  const problems: string[] = [];
  if (benchmark === undefined)
    problems.push(
      `repository ${JSON.stringify(repo)} is not a Windows-path public benchmark (only ${Object.values(WINDOWS_PUBLIC_BENCHMARKS).join(", ")})`,
    );
  if (!COMMIT.test(commit))
    problems.push("the commit must be a full 40-hex SHA (a branch or tag never pins a task)");
  if (!WAA_TASK_ID.test(taskId))
    problems.push(
      `task id ${JSON.stringify(taskId)} is not an upstream WindowsAgentArena task id (a Myco-authored task never runs live, #675)`,
    );
  if (problems.length > 0 || benchmark === undefined)
    throw new Error(`PUBLIC_TASK_PIN_INVALID: ${problems.join("; ")}`);
  return { benchmark, repo, commit, taskId };
}

export type PublicTaskGapCode =
  | "PUBLIC_TASK_SETUP_UNAVAILABLE"
  | "PUBLIC_TASK_GATE_UNAVAILABLE"
  | "PUBLIC_TASK_GRADER_UNAVAILABLE";

export interface PublicTaskGap {
  readonly code: PublicTaskGapCode;
  /** The #945 piece that closes the gap. */
  readonly piece: 2 | 3 | 4;
  readonly missing: string;
  readonly blockedOn: string;
}

/** What the Windows path still lacks to run, gate and grade a pinned public task (#945). */
export const PUBLIC_TASK_GAPS: readonly PublicTaskGap[] = [
  {
    code: "PUBLIC_TASK_SETUP_UNAVAILABLE",
    piece: 2,
    missing: "nothing applies the WAA task's own setup in the guest or captures its end state",
    blockedOn: "the #682 licence ruling for WAA task assets (#945 lead decision (a))",
  },
  {
    code: "PUBLIC_TASK_GATE_UNAVAILABLE",
    piece: 3,
    missing: "myco.gate/v1 has no family for a public Windows task",
    blockedOn: "the lead ruling on how the gate handles a public Windows task (#945 decision (b))",
  },
  {
    code: "PUBLIC_TASK_GRADER_UNAVAILABLE",
    piece: 4,
    missing: "no upstream WAA evaluator is the independent grader on main",
    blockedOn: "#682 item 3 (the upstream evaluator as independent ground truth)",
  },
];

/**
 * Why the Windows plumbing launch must not start for this pin (#945): [] only for a valid
 * Windows-path public task pin, with no gap left, whose task is the trial the plan would run.
 * `spec` undefined: the launch named no public task, so it would run the R1 plan's first trial,
 * a Myco-authored fc-v1 task: refused.
 */
export function publicTaskPlumbingRefusals(
  spec: string | undefined,
  planFirstTrial: string | undefined,
  gaps: readonly PublicTaskGap[] = PUBLIC_TASK_GAPS,
): string[] {
  if (spec === undefined || spec === "")
    return [
      `PUBLIC_TASK_REQUIRED: the Windows plumbing check runs on one pinned public task only (lead ruling, #945; #675), never on the R1 plan's Myco-authored trials; give --public-task ${PUBLIC_TASK_SPEC_FORMAT}`,
    ];
  let pin: PublicTaskPin;
  try {
    pin = parsePublicTaskPin(spec);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const out = gaps.map(
    (g) =>
      `${g.code}: ${g.missing}, so the Windows path cannot run, gate or grade ${pin.taskId} (#945 piece ${g.piece}; blocked on ${g.blockedOn})`,
  );
  if (planFirstTrial !== pin.taskId)
    out.push(
      `PUBLIC_TASK_NOT_IN_PLAN: the plumbing trial would be the plan's first trial ${JSON.stringify(planFirstTrial ?? null)}, not the pinned public task ${pin.taskId}`,
    );
  return out;
}

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repo = "kodingcills/Myco";
const buckets = [
  "CLOSE-ON-MAIN",
  "CLOSE-SUPERSEDED",
  "PORT",
  "SYNC-AND-MERGE",
  "REVIEW-PURPOSE",
] as const;
type Bucket = (typeof buckets)[number];

interface Listing {
  number: number;
  createdAt: string;
  updatedAt: string;
}

interface PullRequest extends Listing {
  title: string;
  body: string;
  headRefOid: string;
  labels: { name: string }[];
  statusCheckRollup: {
    name?: string;
    context?: string;
    status?: string;
    state?: string;
    conclusion?: string;
    startedAt?: string;
    completedAt?: string;
  }[];
  commits: { messageHeadline: string; messageBody: string }[];
  mergeable: string;
  closingIssuesReferences?: { id: string }[];
  onMain?: "files" | "merge-tree";
}

interface Snapshot {
  open: PullRequest[];
  merged: { number: number; body: string | null; mergedAt: string }[];
  issueClosures: { issueId: string; mergedBy: number }[];
}

// docs/product/m2-plan-draft.md section 7: product, trial, release and capability tracks A to V
// are all M2 scope, so a track tag ties a PR to M2 even when it predates the Purpose-line rule.
const purposeTerms =
  "a Purpose line naming M2, a track or a milestone; or Track A to Track V, track-* labels, M2 or milestone in the title, body or labels";
const purposeTerm = /\b(?:M2|tracks?|milestones?)\b/i;
const trackTag = /\bTrack\s+[A-V]\b|\btrack-[a-v]\b|\bM2\b|\bmilestones?\b/i;
const priorityTerm = /\b(?:integrity|gate|verifier|false[ -]+accept|trial|demo|R1|prereg\w*)\b/i;
const failedCheck = new Set([
  "FAILURE",
  "ERROR",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STALE",
  "STARTUP_FAILURE",
]);

function classify(pr: PullRequest, snapshot: Snapshot) {
  const tier = Number(/^Tier:[ \t]*([012])[ \t]*\r?$/im.exec(pr.body)?.[1] ?? NaN);
  // Only the latest run of each check counts; older reruns and retired job names are history.
  const latest = new Map<string, PullRequest["statusCheckRollup"][number]>();
  for (const check of pr.statusCheckRollup) {
    const name = check.name || check.context || "(unnamed check)";
    const at = (c: typeof check) => c.completedAt || c.startedAt || "";
    const seen = latest.get(name);
    if (!seen || at(check) >= at(seen)) latest.set(name, check);
  }
  const failingChecks = [...latest]
    .filter(([, check]) => failedCheck.has(check.conclusion || check.state || check.status || ""))
    .map(([name]) => name)
    .sort();
  const attribution =
    failingChecks.some((name) => /\battribution[ _-]+guard\b/i.test(name)) ||
    pr.commits.some(({ messageHeadline, messageBody }) =>
      /^(?:Co-authored-by|Generated[ -]with)[ \t]*:/im.test(`${messageHeadline}\n${messageBody}`),
    );
  const mergedBy = snapshot.merged
    .filter((merged) => Date.parse(merged.mergedAt) >= Date.parse(pr.createdAt))
    .filter((merged) =>
      new RegExp(`\\bsupersedes[ \\t]+#${pr.number}\\b`, "i").test(merged.body ?? ""),
    )
    .map((merged) => merged.number)
    .concat(
      snapshot.issueClosures
        .filter(
          (closure) =>
            closure.mergedBy !== pr.number &&
            pr.closingIssuesReferences?.some(({ id }) => id === closure.issueId),
        )
        .map((closure) => closure.mergedBy),
    )
    .sort((a, b) => a - b)[0];

  let bucket: Bucket;
  let reason: string;
  if (pr.onMain) {
    bucket = "CLOSE-ON-MAIN";
    reason =
      pr.onMain === "files"
        ? "All changed paths match main at the PR head."
        : "A clean trial merge leaves the main tree identical.";
  } else if (mergedBy !== undefined) {
    bucket = "CLOSE-SUPERSEDED";
    reason = `Merged PR #${mergedBy} explicitly supersedes this PR or closed its linked issue.`;
  } else if (
    !(/^Purpose\b/im.test(pr.body) && purposeTerm.test(pr.body)) &&
    !trackTag.test([pr.title, pr.body, ...pr.labels.map(({ name }) => name)].join("\n"))
  ) {
    // Never closed automatically: a missing tag is not proof of no M2 purpose.
    bucket = "REVIEW-PURPOSE";
    reason =
      "No Purpose line or track tag; read the linked issue, then close (no M2 purpose) or port.";
  } else if (
    attribution ||
    failingChecks.length ||
    pr.mergeable === "CONFLICTING" ||
    Number.isNaN(tier)
  ) {
    bucket = "PORT";
    reason = attribution
      ? "Port with clean commits and rerun verification for the tier."
      : failingChecks.length
        ? "Port onto current main and rerun verification after the failing checks are addressed."
        : pr.mergeable === "CONFLICTING"
          ? "Port onto current main and rerun verification after resolving conflicts."
          : "Port onto current main, establish the tier, and rerun verification.";
  } else {
    bucket = "SYNC-AND-MERGE";
    reason =
      tier === 0
        ? "Merge-sync main, rerun CI, and merge on green."
        : `Merge-sync main, rerun CI, and obtain fresh Tier ${tier} verification before merge.`;
  }

  const priorityText = [pr.title, pr.body, ...pr.labels.map(({ name }) => name)].join("\n");
  const priority = priorityTerm.test(priorityText)
    ? 0
    : /\btrack-[\w-]+/i.test(priorityText) || /\bTrack\s+[\w-]+/i.test(pr.title)
      ? 2
      : 1;
  return {
    number: pr.number,
    title: pr.title,
    head: pr.headRefOid.slice(0, 8),
    tier: Number.isNaN(tier) ? null : tier,
    failingChecks,
    attribution,
    bucket,
    reason,
    priority,
  };
}

function report(open: PullRequest[], snapshot: Snapshot) {
  const purpose = "Purpose: clear the stale PR queue so M2 work lands on a current main";
  const counts = Object.fromEntries(buckets.map((bucket) => [bucket, 0]));
  const rows = open
    .map((pr) => classify(pr, snapshot))
    .sort(
      (a, b) =>
        buckets.indexOf(a.bucket) - buckets.indexOf(b.bucket) ||
        (a.bucket.startsWith("CLOSE-") ? 0 : a.priority - b.priority) ||
        a.number - b.number,
    )
    .map(({ priority: _priority, ...row }) => {
      counts[row.bucket] = (counts[row.bucket] ?? 0) + 1;
      return { ...row, orderRank: row.bucket.startsWith("CLOSE-") ? null : counts[row.bucket] };
    });
  return { purpose, purposeTerms, counts, rows };
}

export type TriageReport = ReturnType<typeof report>;

function cell(value: string) {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/[&<>|\\`*_[\]@]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function markdown(data: TriageReport) {
  return [
    data.purpose,
    "",
    "Merge only after syncing with main and completing the required checks. Keep pushed branch history intact.",
    "Port onto a fresh branch from main with clean commits and re-verify per tier.",
    "",
    `Purpose terms (case-insensitive): ${data.purposeTerms}.`,
    "",
    ...buckets.map((bucket) => `- ${bucket}: ${data.counts[bucket]}`),
    "",
    "| PR | Title | Head | Tier | Failing checks | Attribution | Bucket | Reason | Order rank |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...data.rows
      .map((row) =>
        [
          `#${row.number}`,
          cell(row.title),
          row.head,
          row.tier ?? "Unknown",
          row.failingChecks.map(cell).join(", ") || "None",
          row.attribution ? "Yes" : "No",
          row.bucket,
          row.reason,
          row.orderRank ?? "—",
        ].join(" | "),
      )
      .map((row) => `| ${row} |`),
    "",
  ].join("\n");
}

function gh<T>(...args: string[]): T {
  const result = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (result.status !== 0)
    throw new Error(`gh ${args[0]} failed (exit ${result.status ?? "unavailable"}).`);
  return JSON.parse(result.stdout) as T;
}

function git(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", ...extraEnv },
  });
}

function onMain(main: string, head: string, objects: NodeJS.ProcessEnv): PullRequest["onMain"] {
  if (!/^[0-9a-f]{40}$/.test(head)) return undefined;
  const base = git(["merge-base", main, head]);
  if (base.status !== 0) return undefined;
  const changed = git([
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    base.stdout.trim(),
    head,
    "--",
  ]);
  if (changed.status === 0 && changed.stdout.length) {
    const paths = changed.stdout.split("\0").slice(0, -1);
    const comparison = git([
      "--literal-pathspecs",
      "diff",
      "--quiet",
      "--no-ext-diff",
      "--ignore-submodules=none",
      main,
      head,
      "--",
      ...paths,
    ]);
    if (comparison.status === 0) return "files";
  }
  const merge = git(
    ["-c", "merge.renames=true", "merge-tree", "--write-tree", main, head],
    objects,
  );
  const mainTree = git(["rev-parse", `${main}^{tree}`]);
  if (
    merge.status === 0 &&
    mainTree.status === 0 &&
    merge.stdout.trim() === mainTree.stdout.trim()
  ) {
    return "merge-tree";
  }
  return undefined;
}

interface ApiPull {
  number: number;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  body: string | null;
}

function pulls(state: "open" | "closed") {
  return gh<ApiPull[][]>(
    "api",
    "--paginate",
    "--slurp",
    `repos/${repo}/pulls?state=${state}&per_page=100`,
  ).flat();
}

function liveSnapshot(select: (pr: Listing) => boolean): Snapshot {
  const main = git(["rev-parse", "--verify", "origin/main^{commit}"]);
  const localObjects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  if (main.status !== 0 || localObjects.status !== 0)
    throw new Error("Live mode requires a local origin/main.");
  const candidates = pulls("open")
    .map((pr) => ({
      number: pr.number,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
    }))
    .filter(select)
    .sort((a, b) => a.number - b.number);
  const snapshot: Snapshot = { open: [], merged: [], issueClosures: [] };
  if (candidates.length === 0) return snapshot;

  const temp = mkdtempSync(join(tmpdir(), "myco-triage-"));
  try {
    const objectDir = join(temp, "objects");
    mkdirSync(objectDir);
    const objects = {
      GIT_OBJECT_DIRECTORY: objectDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: localObjects.stdout.trim(),
    };
    snapshot.open = candidates
      .map((candidate) => {
        const pr = gh<PullRequest & { state: string }>(
          "pr",
          "view",
          String(candidate.number),
          "--repo",
          repo,
          "--json",
          "number,title,body,headRefOid,labels,statusCheckRollup,commits,mergeable,closingIssuesReferences,state,updatedAt",
        );
        if (pr.state !== "OPEN" || !select(pr)) return undefined;
        const proof = onMain(main.stdout.trim(), pr.headRefOid, objects);
        if (!proof && git(["cat-file", "-e", `${pr.headRefOid}^{commit}`]).status !== 0) {
          process.stderr.write(
            `#${pr.number}: PR head unavailable locally. Main-content proof skipped.\n`,
          );
        }
        return { ...candidate, ...pr, onMain: proof };
      })
      .filter((pr) => pr !== undefined);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  for (const pr of pulls("closed")) {
    if (pr.merged_at)
      snapshot.merged.push({ number: pr.number, body: pr.body, mergedAt: pr.merged_at });
  }

  const ids = [
    ...new Set(
      snapshot.open.flatMap((pr) => pr.closingIssuesReferences?.map(({ id }) => id) ?? []),
    ),
  ].sort();
  for (const id of ids) {
    const result = gh<{
      data: {
        node: {
          closed: boolean;
          timelineItems: {
            nodes: {
              closer: {
                number?: number;
                merged?: boolean;
                repository?: { nameWithOwner: string };
              } | null;
            }[];
          };
        } | null;
      };
    }>(
      "api",
      "graphql",
      "-f",
      `id=${id}`,
      "-f",
      `query=query($id: ID!) {
      node(id: $id) { ... on Issue {
        closed
        timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
          nodes { ... on ClosedEvent { closer {
            ... on PullRequest { number merged repository { nameWithOwner } }
          } } }
        }
      } }
    }`,
    );
    const issue = result.data.node;
    const closer = issue?.timelineItems.nodes[0]?.closer;
    if (
      issue?.closed &&
      closer?.merged &&
      closer.repository?.nameWithOwner.toLowerCase() === repo.toLowerCase() &&
      closer.number !== undefined
    ) {
      snapshot.issueClosures.push({ issueId: id, mergedBy: closer.number });
    }
  }
  return snapshot;
}

function run() {
  const { values } = parseArgs({
    options: {
      live: { type: "boolean" },
      fixture: { type: "string" },
      prs: { type: "string" },
      before: { type: "string" },
      range: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (
    Boolean(values.live) === Boolean(values.fixture) ||
    Boolean(values.prs) === Boolean(values.before) ||
    (!values.out && !values.json)
  ) {
    throw new Error(
      "Usage: triage-stale-prs (--live | --fixture DIR) (--prs N,N | --before ISO [--range FIRST:LAST]) [--out FILE.md] [--json]",
    );
  }
  const numbers = values.prs?.split(",").map(Number);
  if (
    values.prs &&
    (!/^\d+(,\d+)*$/.test(values.prs) || numbers?.some((n) => !Number.isSafeInteger(n) || n < 1))
  ) {
    throw new Error("--prs requires comma-separated positive PR numbers.");
  }
  const cutoff = values.before ? Date.parse(values.before) : NaN;
  if (
    values.before &&
    (!/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/.test(values.before) ||
      !Number.isFinite(cutoff))
  ) {
    throw new Error("--before requires an ISO date or a timestamp with a time zone.");
  }
  const [first, last] = values.range?.split(":").map(Number) ?? [];
  if (
    values.range &&
    (!values.before ||
      !/^\d+:\d+$/.test(values.range) ||
      first === undefined ||
      last === undefined ||
      first < 1 ||
      first > last ||
      !Number.isSafeInteger(last))
  ) {
    throw new Error("--range requires --before and a positive inclusive FIRST:LAST range.");
  }
  const select = (pr: Listing) =>
    numbers
      ? numbers.includes(pr.number)
      : Date.parse(pr.updatedAt) < cutoff &&
        pr.number >= (first ?? 1) &&
        pr.number <= (last ?? Infinity);
  const snapshot = values.fixture
    ? (JSON.parse(readFileSync(join(values.fixture, "snapshot.json"), "utf8")) as Snapshot)
    : liveSnapshot(select);
  const data = report(snapshot.open.filter(select), snapshot);
  if (values.out) writeFileSync(values.out, markdown(data), { flag: "wx" });
  if (values.json) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Triage failed."}\n`);
    process.exitCode = 1;
  }
}

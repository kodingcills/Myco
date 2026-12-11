/**
 * Build the false-done demo from the completed measured-R1 root (M2 R8; see
 * docs/product/demo-false-done-r1.md): grade the root with `gradeMeasuredR1Root` under the frozen
 * v7 registration (its fleet and runner image digests, its three arms, and the 117 task ids in
 * benchmark/upstream/osworld-office-v1/tasks.jsonl), read the DONE hook's decision records, and
 * write the demo data and the storyboard page.
 *
 *   node_modules/.bin/tsx scripts/r1-false-done-demo.ts <results root> [--out <dir>]
 *
 * Writes `<out>/demo.json` and `<out>/storyboard.html` (default out:
 * docs/product/demo-false-done-r1). The root is only read.
 *
 *   node_modules/.bin/tsx scripts/r1-false-done-demo.ts --rerender [--out <dir>]
 *
 * Re-renders `<out>/storyboard.html` from the committed `<out>/demo.json` and the registration,
 * with no root: `demo.json` is only read, nothing is graded.
 *
 * Exit: 0 written; 2 usage or an unreadable registration or demo.json; 3 the root, a decision
 * record or the page's refused-then-verified list was refused (nothing written); 4 the computed
 * misses are not exactly the outer loop's accepted
 * three, or a miss has no root-cause verdict (nothing written: the discrepancy is reported, never
 * forced).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { R1_CURRENT_PREREG } from "../src/benchmark/upstream/prereg.ts";
import {
  buildFalseDoneDemo,
  type DemoTask,
  type FalseDoneDemo,
  missDiscrepancy,
} from "../src/benchmark/upstream/r1-false-done-demo.ts";
import {
  type DemoRegistration,
  renderFalseDoneStoryboard,
} from "../src/benchmark/upstream/r1-false-done-page.ts";
import { isEntryPoint } from "./entry-point.ts";

const HERE = resolve(import.meta.dirname, "..");
export const TASKS_FILE = "benchmark/upstream/osworld-office-v1/tasks.jsonl";
export const DEFAULT_OUT = "docs/product/demo-false-done-r1";

export interface V7Registration {
  readonly registeredImageDigest: string;
  readonly registeredRunnerImageDigest: unknown;
  readonly registered: { readonly taskIds: readonly string[]; readonly arms: readonly string[] };
  readonly tasks: ReadonlyMap<string, DemoTask>;
}

/** v7's digests and arms, and the registered task ids with their domain and instruction. */
export function loadV7Registration(repo: string = HERE): V7Registration {
  const prereg = JSON.parse(readFileSync(join(repo, R1_CURRENT_PREREG), "utf8")) as {
    version?: unknown;
    status?: unknown;
    subsetSize?: unknown;
    harness?: { provider?: { imageDigest?: unknown }; runner?: { runnerImageDigest?: unknown } };
    arms?: { id?: unknown }[];
  };
  if (prereg.version !== 7 || prereg.status !== "frozen") throw new Error("PREREG_NOT_FROZEN_V7");
  const image = prereg.harness?.provider?.imageDigest;
  if (typeof image !== "string") throw new Error("PREREG_IMAGE_DIGEST_MISSING");
  const arms = (prereg.arms ?? []).map((a) => a.id);
  if (arms.length !== 3 || !arms.every((a): a is string => typeof a === "string"))
    throw new Error("PREREG_ARMS_INVALID");
  const tasks = new Map<string, DemoTask>();
  for (const line of readFileSync(join(repo, TASKS_FILE), "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const t = JSON.parse(line) as { taskId?: unknown; domain?: unknown; instruction?: unknown };
    if (typeof t.taskId !== "string" || typeof t.domain !== "string")
      throw new Error("TASK_LINE_INVALID");
    tasks.set(t.taskId, {
      domain: t.domain,
      instruction: typeof t.instruction === "string" ? t.instruction : "",
    });
  }
  if (tasks.size !== prereg.subsetSize) throw new Error("TASK_COUNT_NOT_SUBSET_SIZE");
  return {
    registeredImageDigest: image,
    registeredRunnerImageDigest: prereg.harness?.runner?.runnerImageDigest ?? null,
    registered: { taskIds: [...tasks.keys()], arms },
    tasks,
  };
}

export type DemoRun =
  | { readonly exit: 0; readonly demo: FalseDoneDemo; readonly json: string; readonly html: string }
  | { readonly exit: 3 | 4; readonly lines: readonly string[] };

/** Render the page, or refuse (exit 3, no page) when the renderer fails closed. */
export function renderStoryboard(
  demo: FalseDoneDemo,
  reg: DemoRegistration,
): { readonly exit: 0; readonly html: string } | { readonly exit: 3; readonly lines: string[] } {
  try {
    return { exit: 0, html: renderFalseDoneStoryboard(demo, reg) };
  } catch (err) {
    return { exit: 3, lines: [`REFUSED ${(err as Error).message}`] };
  }
}

/** Build and check the demo; the caller writes it only on exit 0. */
export function runFalseDoneDemo(
  root: string,
  reg: V7Registration = loadV7Registration(),
): DemoRun {
  const r = buildFalseDoneDemo({
    root,
    expected: {
      registeredImageDigest: reg.registeredImageDigest,
      registeredRunnerImageDigest: reg.registeredRunnerImageDigest,
      registered: reg.registered,
    },
    tasks: reg.tasks,
  });
  if (!r.ok) return { exit: 3, lines: r.codes.map((c) => `REFUSED ${c}`) };
  const d = missDiscrepancy(r.demo);
  const noVerdict = r.demo.misses.filter((m) => m.rootCause === null).map((m) => m.runId);
  if (d.unexpected.length > 0 || d.absent.length > 0 || noVerdict.length > 0) {
    return {
      exit: 4,
      lines: [
        `MISS_DISCREPANCY computed ${r.demo.counts.misses} misses`,
        ...d.unexpected.map((x) => `UNEXPECTED_MISS ${x}`),
        ...d.absent.map((x) => `EXPECTED_MISS_ABSENT ${x}`),
        ...noVerdict.map((x) => `MISS_WITHOUT_ROOT_CAUSE ${x}`),
      ],
    };
  }
  const page = renderStoryboard(r.demo, reg);
  if (page.exit !== 0) return page;
  return {
    exit: 0,
    demo: r.demo,
    json: `${JSON.stringify(r.demo, null, 2)}\n`,
    html: page.html,
  };
}

/** `--rerender [--out <dir>]`: re-render `<dir>/storyboard.html` from `<dir>/demo.json` only. */
function rerender(args: readonly string[]): never {
  const outAt = args.indexOf("--out");
  const out = outAt >= 0 ? args[outAt + 1] : join(HERE, DEFAULT_OUT);
  if (out === undefined || args.length !== (outAt >= 0 ? 3 : 1)) {
    process.stderr.write("usage: scripts/r1-false-done-demo.ts --rerender [--out <dir>]\n");
    process.exit(2);
  }
  let reg: V7Registration;
  let demo: FalseDoneDemo;
  try {
    reg = loadV7Registration();
    demo = JSON.parse(readFileSync(join(out, "demo.json"), "utf8")) as FalseDoneDemo;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  const page = renderStoryboard(demo, reg);
  if (page.exit !== 0) {
    for (const l of page.lines) process.stdout.write(`${l}\n`);
    process.exit(page.exit);
  }
  writeFileSync(join(out, "storyboard.html"), page.html);
  process.stdout.write(`wrote ${join(out, "storyboard.html")} (demo.json only read)\n`);
  process.exit(0);
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--rerender") rerender(args);
  const outAt = args.indexOf("--out");
  const out = outAt >= 0 ? args[outAt + 1] : join(HERE, DEFAULT_OUT);
  const root = args.find((_, i) => outAt < 0 || (i !== outAt && i !== outAt + 1));
  if (root === undefined || out === undefined || args.length !== (outAt >= 0 ? 3 : 1)) {
    process.stderr.write("usage: scripts/r1-false-done-demo.ts <results root> [--out <dir>]\n");
    process.exit(2);
  }
  let reg: V7Registration;
  try {
    reg = loadV7Registration();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  const r = runFalseDoneDemo(resolve(root), reg);
  if (r.exit !== 0) {
    for (const l of r.lines) process.stdout.write(`${l}\n`);
    process.exit(r.exit);
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "demo.json"), r.json);
  writeFileSync(join(out, "storyboard.html"), r.html);
  const c = r.demo.counts;
  for (const [k, v] of Object.entries(c)) process.stdout.write(`${k}\t${v}\n`);
  for (const m of r.demo.misses) process.stdout.write(`miss\t${m.runId}\t${m.graderStatus}\n`);
  for (const u of r.demo.ungraded)
    process.stdout.write(`ungraded\t${u.taskId}\t${u.arm}\t${u.code}\n`);
  process.stdout.write(`wrote ${join(out, "demo.json")} and storyboard.html\n`);
}

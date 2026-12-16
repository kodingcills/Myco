import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * vitest sequencer that splits `--shard k/N` by measured file duration (#1238, #1268).
 *
 * vitest's own `--shard` sorts files by a hash of their path and cuts the list into
 * equal counts, so the slow files land wherever the hash puts them: on main the macOS
 * shard 2 ran 22-25 min and shard 1 13-16 min. This sequencer gives each file to one
 * shard as follows, and only `shard()` changes; the run order inside a shard is
 * vitest's own (`sort()` is inherited).
 *
 * - Files with a duration in the platform's timings file (`ubuntu-shard-timings.json` on
 *   Linux, `macos-shard-timings.json` otherwise; written by scripts/macos-shard-timings.py):
 *   longest first, each to the shard with the least measured time so far (ties: lower
 *   shard, then path order).
 * - Files with no duration (new since the timings were taken): vitest's own split
 *   among themselves (path hash order, equal counts per shard).
 * - No timings file, or one that does not parse: vitest's own split for every file.
 *
 * Every file gets exactly one shard index, so the shards are a partition of whatever
 * file list vitest hands over (test/ci-shard-partition.test.ts checks the real list).
 * The split depends only on the file list, the runner OS and its timings file, so every
 * shard runner on that OS computes the same assignment.
 */

export const TIMINGS_FILE = "test/setup/macos-shard-timings.json";
export const UBUNTU_TIMINGS_FILE = "test/setup/ubuntu-shard-timings.json";

export function timingsFileForPlatform(platform: NodeJS.Platform = process.platform): string {
  return platform === "linux" ? UBUNTU_TIMINGS_FILE : TIMINGS_FILE;
}

export type Timings = Readonly<Record<string, number>>;

/** Durations in ms by repo-relative path, or `null` when the file is missing or malformed. */
export function loadTimings(root: string, file = TIMINGS_FILE): Timings | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(root, file), "utf8"));
  } catch {
    return null;
  }
  const durations = (parsed as { durations?: unknown } | null)?.durations;
  if (typeof durations !== "object" || durations === null || Array.isArray(durations)) return null;
  const out: Record<string, number> = {};
  for (const [path, ms] of Object.entries(durations)) {
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) out[path] = ms;
  }
  return out;
}

/** vitest's `BaseSequencer.shard` key: sha1 of the path from the root, with its leading `/`. */
function vitestHash(path: string): string {
  return createHash("sha1").update(`/${path}`).digest("hex");
}

/**
 * Shard index (1..count) for each of `paths` (repo-relative, `/`-separated).
 * Pure and deterministic: the same paths and timings give the same map.
 */
export function assignShards(
  paths: readonly string[],
  timings: Timings | null,
  count: number,
): Map<string, number> {
  if (!Number.isInteger(count) || count < 1)
    throw new Error(`shard count must be a positive integer, got ${count}`);
  const unique = [...new Set(paths)].sort();
  const assigned = new Map<string, number>();
  const known = timings ? unique.filter((p) => Object.hasOwn(timings, p)) : [];
  const unknown = timings ? unique.filter((p) => !Object.hasOwn(timings, p)) : unique;

  const load = new Array<number>(count).fill(0);
  const byDuration = known
    .map((path) => ({ path, ms: (timings as Timings)[path] as number }))
    .sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const { path, ms } of byDuration) {
    let best = 0;
    for (let i = 1; i < count; i++) if ((load[i] as number) < (load[best] as number)) best = i;
    load[best] = (load[best] as number) + ms;
    assigned.set(path, best + 1);
  }

  const size = Math.ceil(unknown.length / count);
  unknown
    .map((path) => ({ path, hash: vitestHash(path) }))
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
    .forEach(({ path }, i) => {
      assigned.set(path, Math.floor(i / size) + 1);
    });
  return assigned;
}

export function specPath(root: string, spec: TestSpecification): string {
  return relative(root, spec.moduleId).split("\\").join("/");
}

export default class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const assigned = assignShards(
      files.map((spec) => specPath(root, spec)),
      loadTimings(root, timingsFileForPlatform()),
      shard.count,
    );
    return files.filter((spec) => assigned.get(specPath(root, spec)) === shard.index);
  }
}

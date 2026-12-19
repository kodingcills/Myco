/**
 * The ubuntu and macOS CI shards are a partition of the test files (#1238, #1268).
 *
 * `check-ubuntu-shard` and `check-macos-shard` run `vitest run --exclude
 * test/discovery/s0-live-launcher.test.ts --shard "$SHARD/$SHARDS"` with SHARDS=2. Which
 * files each shard runs is decided by the
 * sequencer vitest.config.ts configures (test/setup/duration-sequencer.ts). This test
 * asks vitest itself to glob the file list that command sees, runs the configured
 * sequencer's `shard()` once per shard index, and checks that the shards together are
 * exactly that list: no file dropped, none in two shards. It also checks the fallbacks
 * (a file with no timing, no timings file at all) and that the committed timings
 * actually balance the shards.
 *
 * It lists the whole suite, so scripts/ci-plan.py counts it among the directory-scanning
 * tests (the word "glob" above) and narrow modes run it too: a PR that adds a test file
 * runs this check in every mode.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BaseSequencer,
  createVitest,
  type TestSequencer,
  type TestSpecification,
  type Vitest,
} from "vitest/node";
import {
  assignShards,
  loadTimings,
  specPath,
  TIMINGS_FILE,
  timingsFileForPlatform,
  UBUNTU_TIMINGS_FILE,
} from "./setup/duration-sequencer.ts";

const REPO = resolve(import.meta.dirname, "..");
// The CI `Test` step's first command, and the shard count the job sets.
const CI_EXCLUDE = "test/discovery/s0-live-launcher.test.ts";
const SHARDS = 2;

type SequencerCtor = new (ctx: Vitest) => TestSequencer;

let vitest: Vitest;
let specs: TestSpecification[];
let paths: string[];

/** A sequencer built on a copy of the resolved config with `shard` set. */
function sequencerFor(Ctor: SequencerCtor, index: number, count: number): TestSequencer {
  const ctx = {
    ...vitest,
    config: { ...vitest.config, shard: { index, count } },
  } as unknown as Vitest;
  return new Ctor(ctx);
}

async function shardPaths(
  Ctor: SequencerCtor,
  files: TestSpecification[],
  count: number,
): Promise<string[][]> {
  const out: string[][] = [];
  for (let k = 1; k <= count; k++) {
    const picked = await sequencerFor(Ctor, k, count).shard(files);
    out.push(picked.map((s) => specPath(vitest.config.root, s)));
  }
  return out;
}

function expectPartition(shards: string[][], all: string[]): void {
  const flat = shards.flat();
  expect(new Set(flat).size, "a file is in more than one shard").toBe(flat.length);
  expect([...flat].sort()).toEqual([...all].sort());
  for (const s of shards) expect(s.length).toBeGreaterThan(0);
}

beforeAll(async () => {
  vitest = await createVitest(
    "test",
    // `cliExclude` is what vitest's CLI makes of `--exclude`: added to the config's
    // excludes (node_modules included), not in place of them.
    { root: REPO, watch: false, cliExclude: [CI_EXCLUDE], reporters: [] },
    { logLevel: "silent" },
  );
  specs = await vitest.globTestSpecifications();
  paths = specs.map((s) => specPath(vitest.config.root, s));
}, 60_000);

afterAll(async () => {
  await vitest?.close();
});

describe("CI shards: every test file runs in exactly one shard (#1238, #1268)", () => {
  it("vitest.config.ts configures the duration sequencer", () => {
    expect((vitest.config.sequence.sequencer as SequencerCtor).name).toBe("DurationSequencer");
  });

  it("picks ubuntu timings on Linux and macOS timings otherwise", () => {
    expect(timingsFileForPlatform("linux")).toBe(UBUNTU_TIMINGS_FILE);
    expect(timingsFileForPlatform("darwin")).toBe(TIMINGS_FILE);
    expect(timingsFileForPlatform("win32")).toBe(TIMINGS_FILE);
  });

  it("both shard jobs run the command this test models", () => {
    const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
    const cmd = `pnpm exec vitest run --exclude ${CI_EXCLUDE} --shard "$SHARD/$SHARDS"`;
    expect(ci.split(cmd).length - 1).toBe(2);
    expect(ci.match(new RegExp(`^ {6}SHARDS: ${SHARDS}$`, "gm"))).toHaveLength(2);
  });

  it("the CI command's file list is the real suite, without the forked launcher test", () => {
    expect(paths.length).toBeGreaterThan(400);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.filter((p) => !/^(test|viewer\/test)\//.test(p))).toEqual([]);
    expect(paths).not.toContain(CI_EXCLUDE);
    expect(paths).toContain("test/ci-shard-partition.test.ts");
  });

  it(`the configured sequencer's ${SHARDS} shards are exactly that list, with no overlap`, async () => {
    const Ctor = vitest.config.sequence.sequencer as SequencerCtor;
    expectPartition(await shardPaths(Ctor, specs, SHARDS), paths);
  });

  it("stays a partition for other shard counts", async () => {
    const Ctor = vitest.config.sequence.sequencer as SequencerCtor;
    for (const count of [1, 3, 4]) expectPartition(await shardPaths(Ctor, specs, count), paths);
  });

  for (const [label, file] of [
    ["macOS", TIMINGS_FILE],
    ["ubuntu", UBUNTU_TIMINGS_FILE],
  ] as const) {
    it(`the committed ${label} timings balance the two shards' measured time to within 5%`, () => {
      const timings = loadTimings(REPO, file);
      expect(timings, `${file} is missing or malformed`).not.toBeNull();
      const assigned = assignShards(paths, timings, SHARDS);
      expect([...assigned.keys()].sort()).toEqual([...paths].sort());
      let a = 0;
      let b = 0;
      for (const p of paths) {
        const ms = timings?.[p] ?? 0;
        if (assigned.get(p) === 1) a += ms;
        else b += ms;
      }
      expect(Math.abs(a - b) / Math.max(a, b)).toBeLessThan(0.05);
    });
  }
});

describe("duration split fallbacks (#1238)", () => {
  const fake = (p: string) => p.replace(/\.test\.(tsx?)$/, "-new-since-timings.test.$1");

  it("a file with no timing still lands in exactly one shard", () => {
    const timings = loadTimings(REPO);
    const extra = paths.slice(0, 25).map(fake);
    expect(extra.some((p) => timings && Object.hasOwn(timings, p))).toBe(false);
    const all = [...paths, ...extra];
    const assigned = assignShards(all, timings, SHARDS);
    expect([...assigned.keys()].sort()).toEqual([...all].sort());
    for (const p of extra) expect([1, 2]).toContain(assigned.get(p));
    // Files with no timing are split among themselves exactly as with no timings at all
    // (vitest's own split, pinned against BaseSequencer below).
    const unknown = all.filter((p) => !timings || !Object.hasOwn(timings, p));
    expect(unknown.length).toBeGreaterThanOrEqual(extra.length);
    const alone = assignShards(unknown, null, SHARDS);
    for (const p of unknown) expect(assigned.get(p)).toBe(alone.get(p));
  });

  it("with no timings it is vitest's own split, file for file", async () => {
    expect(loadTimings(REPO, "test/setup/no-such-timings.json")).toBeNull();
    const ours = assignShards(paths, null, SHARDS);
    const theirs = await shardPaths(BaseSequencer as SequencerCtor, specs, SHARDS);
    expectPartition(theirs, paths);
    theirs.forEach((files, i) => {
      for (const p of files) expect(ours.get(p)).toBe(i + 1);
    });
  });

  it("the split is deterministic and independent of input order", () => {
    const timings = loadTimings(REPO);
    const once = assignShards(paths, timings, SHARDS);
    const reversed = assignShards([...paths].reverse(), timings, SHARDS);
    expect([...reversed.entries()].sort()).toEqual([...once.entries()].sort());
  });

  it("refuses a shard count that is not a positive integer", () => {
    expect(() => assignShards(paths, null, 0)).toThrow(/positive integer/);
  });
});

/**
 * R2 draft open item 6: the parity plan's seeded sample, and the honest record of what item 6
 * still lacks.
 *
 * The sample re-derives from the seed and the task set alone: the primary set is derived from the
 * pinned OSWorld snapshot (open item 4's importer, not the draft's own list), and the sample is
 * drawn from the seed both by src/benchmark/upstream/r2-parity-sample.ts and by python3's own
 * `random`, the module the draft's sampleRule names. Both must equal the recorded ids, in order.
 *
 * Item 6 stays open: the sample scripts and their author record do not exist yet, and every
 * setup-check result is pending-live-run until the coordinator's live run on the R2 host. When
 * that run lands, the change that records it updates this test with the report's digest.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { gitSnapshotReader, parseGitSnapshot } from "../../src/benchmark/upstream/git-snapshot.ts";
import { OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import { R2_FLEET_IMAGE_DIGEST, R2_FLEET_IMAGE_REF } from "../../src/benchmark/upstream/prereg.ts";
import {
  PythonMt,
  pythonSorted,
  R2_PARITY_SEED,
  r2ParitySample,
} from "../../src/benchmark/upstream/r2-parity-sample.ts";
import { deriveR2TaskSet, R2_SNAPSHOT_PATH } from "../../src/benchmark/upstream/r2-taskset.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT_PATH = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";
const DRAFT_MD = "docs/benchmark/upstream/r2-public-prereg-draft-v1.md";
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
type Obj = Record<string, unknown>;
const draft = JSON.parse(read(DRAFT_PATH)) as Obj;
const parity = draft.parity as Obj;
const plan = parity.plan as Obj;
const sample = plan.sample as Obj;
const setupCheck = plan.setupCheck as Obj;
const tasks = (draft.taskSelection as Obj).tasks as { taskId: string; inPrimarySet: boolean }[];
const draftPrimary = tasks.filter((t) => t.inPrimarySet).map((t) => t.taskId);

/** The 10 ids as first recorded (parity.sampleIfPrimary, round 1 of the draft). */
const RECORDED = [
  "7f35355e-02a6-45b5-b140-f0be698bcf85",
  "d9b7c649-c975-4f53-88f5-940b29c47247",
  "f5c13cdd-205c-4719-a562-348ae5cd1d91",
  "5df7b33a-9f77-4101-823e-02f863e1c1ae",
  "869de13e-bef9-4b91-ba51-f6708c40b096",
  "1f18aa87-af6f-41ef-9853-cdb8f32ebdea",
  "51f5801c-18b3-4f25-b0c3-02f85507a078",
  "3a93cae4-ad3e-403e-8c12-65303b271818",
  "bb83cab4-e5c7-42c7-a67b-e46068032b86",
  "185f29bd-5da0-40a6-b69c-ba7f4e0324ef",
];

const tmp = mkdtempSync(join(tmpdir(), "r2-parity-plan-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type PyCase = { seed: number; ids: string[]; k?: number | null; bits?: number };
const python = (cases: PyCase[]): { sample: string[]; bits: number[] }[] => {
  const file = join(tmp, `cases-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(cases));
  const r = spawnSync(
    "python3",
    ["-I", "-B", resolve(ROOT, "test/benchmark/r2_parity_sample_check.py"), file],
    { encoding: "utf8", timeout: 20_000 },
  );
  expect(r.error).toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
};

const derivedPrimary = (): string[] => {
  const snap = parseGitSnapshot(
    JSON.parse(gunzipSync(readFileSync(join(ROOT, R2_SNAPSHOT_PATH))).toString("utf8")),
  );
  const set = deriveR2TaskSet(gitSnapshotReader(snap, OSWORLD_PIN), OSWORLD_PIN);
  return [...set.primary];
};

describe("R2 parity plan: the seeded sample re-derives from the seed and the task set", () => {
  it("draws the recorded sample from the primary set derived from the pinned snapshot", () => {
    const primary = derivedPrimary();
    expect(primary).toHaveLength(35);
    expect([...primary].sort()).toEqual([...draftPrimary].sort());
    expect(sample.seed).toBe(R2_PARITY_SEED);
    expect(sample.seed).toBe(20261210);
    expect(parity.sampleRule).toBe(
      "random.Random(20261210).sample(sorted(ids of the chosen set), min(10, len(ids)))",
    );
    expect(sample.size).toBe(10);
    const drawn = r2ParitySample(primary, sample.seed as number);
    expect(drawn).toEqual(sample.taskIds);
    expect(drawn).toEqual(parity.sampleIfPrimary);
    expect(drawn).toEqual(RECORDED);
    // The draft's own order of the primary set does not matter: the rule sorts first.
    expect(r2ParitySample([...primary].reverse())).toEqual(RECORDED);
    // python3's random, the module the rule names, gives the same draw.
    const [py] = python([{ seed: 20261210, ids: primary }]);
    expect(py?.sample).toEqual(RECORDED);
    // The fallback sample (kept for the record) follows the same rule.
    const fallback = tasks.filter((t) => (t as Obj).inFallbackSet === true).map((t) => t.taskId);
    expect(r2ParitySample(fallback)).toEqual(parity.sampleIfFallback);
  });

  it("fails on a different seed, a changed task set or a changed sample", () => {
    const primary = derivedPrimary();
    expect(r2ParitySample(primary, 20261211)).not.toEqual(RECORDED);
    expect(r2ParitySample(primary.slice(1))).not.toEqual(RECORDED);
    expect(r2ParitySample([...primary, "00000000-0000-0000-0000-000000000000"])).not.toEqual(
      RECORDED,
    );
    expect(() => r2ParitySample([...primary, primary[0] as string])).toThrow(
      /PARITY_SAMPLE_DUPLICATE_ID/,
    );
    const swapped = [...RECORDED];
    [swapped[0], swapped[1]] = [swapped[1] as string, swapped[0] as string];
    expect(r2ParitySample(primary)).not.toEqual(swapped);
  });

  it("is CPython's Mersenne Twister and sample(), checked against the reference and python3", () => {
    // mt19937ar.c's published check: init_by_array({0x123, 0x234, 0x345, 0x456}).
    const ref = new PythonMt();
    ref.initByArray([0x123, 0x234, 0x345, 0x456]);
    expect([ref.nextUint32(), ref.nextUint32(), ref.nextUint32()]).toEqual([
      1067595299, 955945823, 477289528,
    ]);
    const ids200 = Array.from({ length: 200 }, (_, i) => `t${String(i).padStart(3, "0")}`);
    const cases: PyCase[] = [
      { seed: 20261210, ids: [], bits: 8 },
      { seed: 0, ids: ids200.slice(0, 35), bits: 4 },
      { seed: 1, ids: ids200.slice(0, 3) },
      { seed: 2 ** 40 + 7, ids: ids200.slice(0, 35), bits: 4 },
      { seed: 7, ids: ids200 }, // n > setsize: the set branch
      { seed: 99, ids: ids200.slice(0, 50), k: 5 }, // k <= 5: setsize 21, set branch
      { seed: 99, ids: ids200.slice(0, 21), k: 5 }, // pool branch at the boundary
      // Set branch with a collision, so the re-draw (`while (selected.has(j))`) is exercised:
      // CPython's own _randbelow repeats an index for these seeds (verifier round 1, B4).
      { seed: 5, ids: ids200 },
      { seed: 2, ids: ids200.slice(0, 50), k: 5 },
      // Branch boundaries (verifier round 2, N4): k 10 gives setsize 21 + 4 ** ceil(log4(30))
      // = 85, so n 60 is the pool branch (floor would give 37: set); k 5 adds nothing, so n 30
      // is the set branch (k >= 5 would give 37: pool).
      { seed: 11, ids: ids200.slice(0, 60) },
      { seed: 11, ids: ids200.slice(0, 30), k: 5 },
    ];
    const py = python(cases);
    cases.forEach((c, i) => {
      const k = c.k ?? Math.min(10, c.ids.length);
      const ts = PythonMt.fromIntSeed(c.seed).sample(pythonSorted(c.ids), k);
      expect(ts, `case ${i}`).toEqual(py[i]?.sample);
      const rng = PythonMt.fromIntSeed(c.seed);
      const bits = Array.from({ length: c.bits ?? 0 }, () => rng.getrandbits(32));
      expect(bits, `bits ${i}`).toEqual(py[i]?.bits);
    });
    expect(pythonSorted(["b", "B", "a", "ab", "a"])).toEqual(["B", "a", "a", "ab", "b"]);
  });
});

describe("R2 parity plan: item 6 is recorded honestly, and stays open", () => {
  const items = draft.openItems as Obj[];
  const item6 = items.find((i) => i.item === 6) as Obj;

  it("keeps item 6 open, with its three parts stated", () => {
    expect(item6.status).toBe("open");
    expect(item6.text).toBe(
      "Parity plan pinned: a seeded sample, scripts by a non-spec author, and a setup check on every R2 task.",
    );
    const progress = item6.progress as Obj;
    expect(progress.seededSample).toMatch(/^Pinned: parity\.plan\.sample \(seed 20261210/);
    expect(progress.nonSpecAuthor).toMatch(/^Open: /);
    expect(progress.setupCheck).toMatch(/pending-live-run/);
    expect(progress.setupCheck).toMatch(
      /Open until that run records a pass for every primary task/,
    );
    expect(item6.pr).toMatch(/^#\d+$/);
    expect(plan.status).toMatch(/^OPEN \(open item 6\)/);
    expect(read(DRAFT_MD)).toMatch(/^6\. \*\*Open\.\*\* Parity plan pinned/m);
    expect(read(DRAFT_MD)).toContain("Item 6 stays **open**");
  });

  it("states the non-spec-author requirement and fakes no author", () => {
    const scripts = plan.sampleScripts as Obj;
    expect(scripts.status).toBe("open");
    expect(scripts.file).toBeNull();
    expect(scripts.sha256).toBeNull();
    expect(scripts.authors).toBeNull();
    for (const part of [
      "(a) the sample file names every author of its sequences",
      "(b) none of them authored any R2 gate spec (open item 5)",
      "(c) every R2 spec author records that they did not see the sample file",
      "(d) the sample file's canonical SHA-256 is pinned here",
      "It cannot be met by construction in the item-6 PR",
    ])
      expect(scripts.requirement, part).toContain(part);
    // No R2 gate spec exists yet, which is why the requirement cannot be checked now.
    expect((draft.gateSpecs as Obj).specsSha256).toBe("PENDING_SPECS");
    expect(parity.separation).toBe(
      "Parity scripts are written by someone who writes no R2 gate spec, and are not shown to spec authors.",
    );
    const tooling = plan.toolingAuthor as Obj;
    for (const f of tooling.files as string[]) expect(() => read(f), f).not.toThrow();
    expect(tooling.notASpecAuthor).toMatch(/writes no R2 spec/);
    expect(tooling.author).toContain(`in ${item6.pr as string}, the PR that added these files`);
  });

  it("records every primary task's setup check as pending-live-run, with the exact command", () => {
    expect(setupCheck.status).toBe("pending-live-run");
    expect(setupCheck.report).toBeNull();
    const results = setupCheck.results as Obj[];
    // Every primary task, once, in the draft's order; nothing else; no result made up.
    expect(results.map((r) => r.taskId)).toEqual(draftPrimary);
    expect(results.map((r) => r.taskId)).toEqual(pythonSorted(derivedPrimary()));
    for (const r of results) expect(r).toEqual({ taskId: r.taskId, status: "pending-live-run" });
    expect(setupCheck.script).toBe("scripts/r2-setup-check.py");
    const provider = (draft.harness as Obj).provider as Obj;
    expect(provider.imageDigest).toBe(R2_FLEET_IMAGE_DIGEST);
    expect(provider.imageRef).toBe(R2_FLEET_IMAGE_REF);
    const command = setupCheck.command as string;
    expect(command).toContain(`MYCO_FLEET_IMAGE=${provider.imageRef as string} `);
    expect(command).toContain(
      '"$OSWORLD_VENV/bin/python" -I -B "$MYCO/scripts/r2-setup-check.py" --osworld . --out ',
    );
    expect(Object.keys(setupCheck.commandVariables as Obj).sort()).toEqual([
      "MYCO",
      "OSWORLD",
      "OSWORLD_VENV",
    ]);
    expect(setupCheck.commandVariables).toMatchObject({
      OSWORLD: expect.stringContaining(OSWORLD_PIN.commit),
    });
    // The whole command, pinned (verifier round 2, N1): DOCKER_CONTEXT, the image, the paths.
    // By digest, because test sources may not name a run directory (probe-directory.test.ts).
    expect(command).toContain(" && DOCKER_CONTEXT=colima MYCO_FLEET_IMAGE=");
    expect(createHash("sha256").update(command).digest("hex")).toBe(
      "04b2caa7c3f648b0d9c960627d3254ceb410c6d661c473c5f84c275aa96bcf1d",
    );
    // The markdown carries the same command, verbatim.
    expect(read(DRAFT_MD)).toContain(`\n${command}\n`);
    // The kind rule (round 2 F1, coordinator ruling): derived from the config, stated exactly.
    for (const part of [
      "must be of the kind the config's own steps leave there, derived from the config before the desktop starts and never from the run",
      "a downloaded path must be a non-empty regular file (GNU stat %F 'regular file'; a 0-byte 'regular empty file', a directory or a symbolic link fails), unless a later step of the config removes it (rm of the path or of a directory above it), in which case it must be absent",
      "an opened path must be a directory when an earlier mkdir of the config, or an unzip -d or tar -C destination, made it, and otherwise a non-empty regular file",
      "(CONFIG_UNREADABLE)",
      "every such path is of its expected kind (else FILE_MISSING, or FILE_NOT_REMOVED",
    ])
      expect(setupCheck.procedure, part).toContain(part);
    expect(setupCheck.procedure).not.toContain("must be a regular file.");
    expect(setupCheck.reportSchema).toContain("files (path, expected, ok, kind, bytes)");
    expect(setupCheck.failureRule).toMatch(/never dropped after it/);
    expect(setupCheck.scope).toMatch(/issue 1330/);
    // The HF-revision blocker the fakes test found is stated, and its tasks are not dropped.
    for (const id of ["47f7c0ce", "881deb30"]) {
      expect(setupCheck.knownBlocker).toContain(id);
      expect(results.some((r) => (r.taskId as string).startsWith(id))).toBe(true);
    }
    expect(setupCheck.knownBlocker).toMatch(/they are not dropped/);
    expect(setupCheck.knownBlocker).toMatch(/a prediction from code, not a run/);
    // The revisions, whole (verifier round 2, N1).
    for (const rev of [
      "47f7c0ce-a5fb-4100-a5e6-65cd0e7429e5 fetches its Hugging Face assets at revision 0e9ac70ded1ffb24ffb9c72cb20c16bcdcb6a836",
      "881deb30-9549-4583-a841-8270c65f2a17 at 249d2aa77e3e3d0c0220405b251236c376044f2f",
      "not at OSWORLD_HF_ASSETS.revision (e28460ae734cb1b33901d232cef8747c20ccd677)",
    ])
      expect(setupCheck.knownBlocker).toContain(rev);
    // R2 item 6 (#1308, lead ruling outer-20261214T1220Z-881deb30): the per-task pins, citing
    // the measured evidence (anti-loop rule A), in the JSON and in the markdown.
    for (const part of [
      "Resolved in the setup layer by per-task pins (lead ruling outer-20261214T1220Z-881deb30; measured evidence #1308 issuecomment-7698068192)",
      "47f7c0ce is fetched at e28460ae734cb1b33901d232cef8747c20ccd677, where its files are byte-identical to its own revision",
      "881deb30 at its own revision 249d2aa77e3e3d0c0220405b251236c376044f2f",
      "each of their 24 files is pinned by SHA-256 and size (src/benchmark/upstream/hf_task_pins.py",
      "(HF_ASSET_SIZE_MISMATCH, HF_ASSET_SHA256_MISMATCH), never scored",
      "Every other task stays at OSWORLD_HF_ASSETS.revision.",
    ])
      expect(setupCheck.knownBlocker, part).toContain(part);
    expect(setupCheck.knownBlocker).not.toMatch(/outside open item 6's PR/);
    expect(read(DRAFT_MD).replace(/\s+/g, " ")).toContain(
      "Per-task pins in the setup layer resolve it (lead ruling `outer-20261214T1220Z-881deb30`; measured evidence #1308 issuecomment-7698068192)",
    );
  });

  it("names the item-6 PR and every tooling file exactly (verifier round 2, N1)", () => {
    const item6 = (draft.openItems as Obj[]).find((i) => i.item === 6) as Obj;
    expect(item6.pr).toBe("#1343");
    expect((plan.toolingAuthor as Obj).files).toEqual([
      "src/benchmark/upstream/r2-parity-sample.ts",
      "scripts/r2-setup-check.py",
      "test/benchmark/upstream-r2-parity-plan.test.ts",
      "test/benchmark/r2-setup-check.test.ts",
      "test/benchmark/r2_setup_check_check.py",
      "test/benchmark/r2_parity_sample_check.py",
    ]);
  });
});

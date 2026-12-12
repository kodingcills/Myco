/**
 * R2 draft open item 4: the task set is pinned. The R2 importer (src/benchmark/upstream/
 * r2-taskset.ts), run from the pin alone, re-derives the 56 candidates, their task-file hashes,
 * every exclusion with its reasons, and the 35-task primary set, and this test compares that
 * derived data with the draft's record (taskSelection), failing on any drift.
 *
 * Offline, from a pinned snapshot: benchmark/upstream/r2-taskset/*.json.gz holds only raw git
 * objects of OSWorld at the pin (the commit, the trees on each path, and the blobs of LICENSE,
 * test_all.json and the 101 listed multi_apps task files). Every object is verified by its git
 * object id as it is read, from the pinned commit id down (src/benchmark/upstream/
 * git-snapshot.ts), so its bytes are the pin's bytes whoever built it; the file's SHA-256 is also
 * pinned here. Rebuild or check it against a clone with scripts/r2-taskset-snapshot.ts.
 *
 * The comparison is on derived data, never on code text: any importer that derives the same set
 * by the draft's rules passes.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  type GitSnapshot,
  gitObjectId,
  gitSnapshotReader,
  parseGitSnapshot,
  SnapshotError,
} from "../../src/benchmark/upstream/git-snapshot.ts";
import { ImportError } from "../../src/benchmark/upstream/import.ts";
import { OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import {
  deriveR2TaskSet,
  R2_SNAPSHOT_PATH,
  r2DraftDrift,
} from "../../src/benchmark/upstream/r2-taskset.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT_PATH = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";
/** SHA-256 of the committed snapshot file. Change only with a rebuilt, re-checked snapshot. */
const SNAPSHOT_SHA256 = "541c14d9034c47ae9965f70dd728216c5388d38caabbab089d2bb8085490d553";

type Obj = Record<string, unknown>;
const snapshotBytes = readFileSync(join(ROOT, R2_SNAPSHOT_PATH));
const loadSnapshot = (): GitSnapshot =>
  parseGitSnapshot(JSON.parse(gunzipSync(snapshotBytes).toString("utf8")));
const draftText = readFileSync(join(ROOT, DRAFT_PATH), "utf8");
const freshDraft = () => JSON.parse(draftText) as Obj;
const derive = (s: GitSnapshot = loadSnapshot()) =>
  deriveR2TaskSet(gitSnapshotReader(s, OSWORLD_PIN), OSWORLD_PIN);
const derived = derive();

const sel = (d: Obj) => d.taskSelection as Obj;
const tasksOf = (d: Obj) => sel(d).tasks as Obj[];
const exclusionsOf = (d: Obj) => (sel(d).exclusionRule as Obj).exclusions as Obj[];

/** A copy of the snapshot with one object's body replaced (its id kept). */
const withObject = (s: GitSnapshot, oid: string, body: Uint8Array | undefined): GitSnapshot => {
  const objects: Record<string, string> = { ...s.objects };
  if (body === undefined) delete objects[oid];
  else objects[oid] = Buffer.from(body).toString("base64");
  return { ...s, objects };
};
const blobOf = (s: GitSnapshot, rel: string) => {
  // Find the blob id by re-reading through a reader and matching the bytes' id.
  const bytes = gitSnapshotReader(s, OSWORLD_PIN).readFile(rel);
  return { oid: gitObjectId("blob", bytes), bytes };
};

describe("R2 task set pinned (draft open item 4)", () => {
  it("reads only the pinned snapshot, whose file digest is pinned and whose every object verifies to the pin", () => {
    expect(createHash("sha256").update(snapshotBytes).digest("hex")).toBe(SNAPSHOT_SHA256);
    const s = loadSnapshot();
    expect(s.commit).toBe(OSWORLD_PIN.commit);
    expect(s.repo).toBe(OSWORLD_PIN.repo);
    const reader = gitSnapshotReader(s, OSWORLD_PIN);
    deriveR2TaskSet(reader, OSWORLD_PIN);
    // Every committed object is one the derivation read and verified: nothing else is kept.
    expect([...reader.used].sort()).toEqual(Object.keys(s.objects).sort());
    expect(Object.keys(s.objects)).toHaveLength(108);
  });

  it("re-derives exactly the draft's record: 56 candidates, their hashes, 21 exclusions with reasons, 35 primary", () => {
    expect(derived.candidates).toHaveLength(56);
    expect(derived.primary).toHaveLength(35);
    expect(r2DraftDrift(derived, freshDraft())).toEqual([]);
    // The draft's primary set is the derived one, id for id.
    const recordedPrimary = tasksOf(freshDraft())
      .filter((t) => t.inPrimarySet === true)
      .map((t) => t.taskId);
    expect(recordedPrimary).toEqual(derived.primary);
  });

  describe("fails on a deliberately drifted record", () => {
    it("one changed hash", () => {
      const d = freshDraft();
      const t = tasksOf(d)[7] as Obj;
      t.taskFileSha256 = `0${(t.taskFileSha256 as string).slice(1)}`;
      expect(r2DraftDrift(derived, d)).toEqual([`HASH_DIFFERS ${t.taskId}`]);
    });

    it("one extra task", () => {
      const d = freshDraft();
      const extra = { ...(tasksOf(d)[0] as Obj), taskId: "00000000-0000-0000-0000-000000000000" };
      tasksOf(d).push(extra);
      expect(r2DraftDrift(derived, d)).toEqual(
        expect.arrayContaining([
          "TASK_NOT_DERIVED 00000000-0000-0000-0000-000000000000",
          "TASK_ORDER_DIFFERS",
        ]),
      );
    });

    it("one dropped task", () => {
      const d = freshDraft();
      const [gone] = tasksOf(d).splice(3, 1) as [Obj];
      expect(r2DraftDrift(derived, d)).toEqual(
        expect.arrayContaining([`TASK_NOT_RECORDED ${gone.taskId}`, "TASK_ORDER_DIFFERS"]),
      );
    });

    it("one dropped exclusion", () => {
      const d = freshDraft();
      const [gone] = exclusionsOf(d).splice(5, 1) as [Obj];
      expect(r2DraftDrift(derived, d)).toEqual(
        expect.arrayContaining([`EXCLUSION_NOT_RECORDED ${gone.taskId}`]),
      );
    });

    it("one changed exclusion reason, first reason or reason text", () => {
      const d = freshDraft();
      const e = exclusionsOf(d).find(
        (x) => x.firstReason === "NEEDS_SOCAT" && !("NEEDS_PROXY" in (x.reasons as Obj)),
      ) as Obj;
      (e.reasons as Obj).NEEDS_PROXY = "proxy: true";
      expect(r2DraftDrift(derived, d)).toContain(`REASONS_DIFFER ${e.taskId}`);
      const d2 = freshDraft();
      const e2 = exclusionsOf(d2)[0] as Obj;
      e2.firstReason = "NEEDS_LIVE_SITE";
      expect(r2DraftDrift(derived, d2)).toEqual([`FIRST_REASON_DIFFERS ${e2.taskId}`]);
      const d3 = freshDraft();
      const e3 = exclusionsOf(d3).find(
        (x) => x.taskId === "3e3fc409-bff3-4905-bf16-c968eee3f807",
      ) as Obj;
      (e3.reasons as Obj).NEEDS_LIVE_SITE = "host www.example.org; chrome in related_apps";
      expect(r2DraftDrift(derived, d3)).toEqual([
        `REASON_TEXT_DIFFERS ${e3.taskId} NEEDS_LIVE_SITE: hosts`,
      ]);
    });

    it("a primary task marked excluded, or an excluded task marked primary", () => {
      const d = freshDraft();
      const t = tasksOf(d).find((x) => x.inPrimarySet === true) as Obj;
      t.inPrimarySet = false;
      expect(r2DraftDrift(derived, d)).toEqual([`PRIMARY_MEMBERSHIP_DIFFERS ${t.taskId}`]);
    });

    it("a changed pin or count", () => {
      const d = freshDraft();
      (sel(d).upstream as Obj).commit = "0".repeat(40);
      (sel(d).primaryRule as Obj).count = 36;
      expect(r2DraftDrift(derived, d)).toEqual([
        "UPSTREAM_PIN_DIFFERS",
        "COUNT_DIFFERS primaryRule.count",
      ]);
    });
  });

  describe("fails closed on missing, empty, malformed and array-wrapped inputs", () => {
    it("the draft record", () => {
      for (const bad of [undefined, null, {}, [], "x", 1, [freshDraft()]])
        expect(r2DraftDrift(derived, bad)).not.toEqual([]);
      const empty = freshDraft();
      sel(empty).tasks = [];
      expect(r2DraftDrift(derived, empty)).toContain("NO_TASKS");
      const wrapped = freshDraft();
      sel(wrapped).tasks = [tasksOf(wrapped)];
      expect(r2DraftDrift(derived, wrapped)).toContain("MALFORMED_TASK");
      const noExcl = freshDraft();
      delete (sel(noExcl).exclusionRule as Obj).exclusions;
      expect(r2DraftDrift(derived, noExcl)).toEqual(["NO_EXCLUSIONS"]);
    });

    it("the snapshot", () => {
      const raw = JSON.parse(gunzipSync(snapshotBytes).toString("utf8")) as Obj;
      for (const bad of [
        undefined,
        null,
        "",
        [],
        [raw],
        {},
        { ...raw, objects: {} },
        { ...raw, objects: [] },
      ])
        expect(() => parseGitSnapshot(bad)).toThrow(SnapshotError);
      expect(() => parseGitSnapshot({ ...raw, commit: "0ad41bee" })).toThrow(SnapshotError);
      expect(() => parseGitSnapshot({ ...raw, objects: { nothex: "" } })).toThrow(SnapshotError);
      const s = loadSnapshot();
      expect(() => gitSnapshotReader({ ...s, commit: "0".repeat(40) }, OSWORLD_PIN)).toThrow(
        /SNAPSHOT_WRONG_COMMIT/,
      );
      expect(() => gitSnapshotReader(s, { ...OSWORLD_PIN, repo: "https://example.org/x" })).toThrow(
        /SNAPSHOT_WRONG_REPO/,
      );
      expect(() => gitSnapshotReader(withObject(s, s.commit, undefined), OSWORLD_PIN)).toThrow(
        /OBJECT_MISSING/,
      );
    });

    it("a tampered, missing or truncated task file, or a tampered listing, never derives", () => {
      const s = loadSnapshot();
      const rel =
        "evaluation_examples/examples/multi_apps/2373b66a-092d-44cb-bfd7-82e86e7a3b4d.json";
      const { oid, bytes } = blobOf(s, rel);
      // Same id, changed bytes (e.g. the apt-get step removed, which would move it into primary).
      const edited = new TextEncoder().encode(
        new TextDecoder().decode(bytes).replace("apt-get install sysstat", "true"),
      );
      expect(() => derive(withObject(s, oid, edited))).toThrow(/OBJECT_HASH_MISMATCH/);
      expect(() => derive(withObject(s, oid, bytes.subarray(0, 10)))).toThrow(
        /OBJECT_HASH_MISMATCH/,
      );
      expect(() => derive(withObject(s, oid, undefined))).toThrow(/OBJECT_MISSING/);
      const listing = blobOf(s, "evaluation_examples/test_all.json");
      expect(() => derive(withObject(s, listing.oid, new TextEncoder().encode("{}")))).toThrow(
        SnapshotError,
      );
    });

    it("the importer's own inputs: listing, ids and task files", () => {
      const files = new Map<string, string>([
        ["LICENSE", ""],
        ["evaluation_examples/test_all.json", JSON.stringify({ multi_apps: ["a-1"] })],
      ]);
      const reader = {
        readFile: (rel: string) => {
          const f = files.get(rel);
          if (f === undefined) throw new Error(`missing ${rel}`);
          return new TextEncoder().encode(f);
        },
        listDir: () => [],
        exists: (rel: string) => files.has(rel),
      };
      const pin = {
        ...OSWORLD_PIN,
        licenseSha256: createHash("sha256").update("").digest("hex"),
      };
      expect(() => deriveR2TaskSet(reader, OSWORLD_PIN)).toThrow(/LICENSE_CHANGED/);
      expect(() => deriveR2TaskSet(reader, pin)).toThrow(/TASK_FILE_MISSING/);
      const task = "evaluation_examples/examples/multi_apps/a-1.json";
      for (const [listing, file, code] of [
        ["", "{}", /UNREADABLE_JSON/],
        ["[]", "{}", /TEST_ALL_NOT_AN_OBJECT/],
        [JSON.stringify([{ multi_apps: ["a-1"] }]), "{}", /TEST_ALL_NOT_AN_OBJECT/],
        ["{}", "{}", /DOMAIN_NOT_LISTED/],
        [JSON.stringify({ multi_apps: [] }), "{}", /DOMAIN_NOT_LISTED/],
        [JSON.stringify({ multi_apps: ["../x"] }), "{}", /BAD_TASK_ID/],
        [
          JSON.stringify({ multi_apps: ["a-1", "a-1"] }),
          JSON.stringify({ id: "a-1", related_apps: [] }),
          /DUPLICATE_TASK_ID/,
        ],
        [JSON.stringify({ multi_apps: ["a-1"] }), "", /UNREADABLE_JSON/],
        [JSON.stringify({ multi_apps: ["a-1"] }), "[]", /TASK_ID_MISMATCH/],
        [
          JSON.stringify({ multi_apps: ["a-1"] }),
          JSON.stringify([{ id: "a-1" }]),
          /TASK_ID_MISMATCH/,
        ],
        [
          JSON.stringify({ multi_apps: ["a-1"] }),
          JSON.stringify({ id: "a-2" }),
          /TASK_ID_MISMATCH/,
        ],
        [JSON.stringify({ multi_apps: ["a-1"] }), JSON.stringify({ id: "a-1" }), /NO_RELATED_APPS/],
      ] as [string, string, RegExp][]) {
        files.set("evaluation_examples/test_all.json", listing);
        files.set(task, file);
        expect(() => deriveR2TaskSet(reader, pin), `${listing} / ${file}`).toThrow(code);
      }
      // ImportError, not a crash, for every one of them.
      expect(() => deriveR2TaskSet(reader, pin)).toThrow(ImportError);
    });
  });
});

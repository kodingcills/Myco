/**
 * The R2 fleet image pin (#1316, outer-loop ruling outer-20261213T0442Z-r2-platform-disk): R2 runs
 * on the coordinator Mac's arm64 colima, like R1, on the local image that passed #1316's post-merge
 * steps 3 to 6. It is kept on the R2 host with a saved tarball and pushed to no registry. The pin
 * follows R1's mechanism: a constant in prereg.ts (`R2_FLEET_IMAGE_DIGEST`, beside
 * `R1_FLEET_IMAGE_DIGEST`), the draft's `harness.provider.imageDigest` registering it, the same
 * refusal codes as `preregProblems`, and the grader's existing stamp and ledger checks
 * (`harnessStampProblems`, `ledgerImageDigest`) holding every desktop to it.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MYCO_FLEET } from "../../src/benchmark/upstream/pins.ts";
import {
  R1_FLEET_IMAGE_DIGEST,
  R2_FLEET_IMAGE_DIGEST,
  R2_FLEET_IMAGE_REF,
  r2FleetImageProblems,
} from "../../src/benchmark/upstream/prereg.ts";
import {
  DESKTOP_LEDGER_SCHEMA,
  type HarnessStamp,
  harnessStampProblems,
  ledgerImageDigest,
} from "../../src/benchmark/upstream/r1-grade.ts";

type Obj = Record<string, unknown>;
const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const DRAFT_PATH = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";
const DRAFT_MD = "docs/benchmark/upstream/r2-public-prereg-draft-v1.md";
const draft = (): Obj => JSON.parse(read(DRAFT_PATH)) as Obj;
const provider = (d: Obj): Obj => (d.harness as Obj).provider as Obj;

/** The image ID `docker image inspect` reports on the R2 host, and its saved tarball. */
const IMAGE_ID = "sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157";
const TARBALL_SHA256 = "87662d882bbdac8ceacf79f6d9961cda6cefa046381bbf05550f0ae518a025dc";
const TARBALL_BYTES = 737783808;
const PHRASE = "linux/arm64, unpinned apt; rebuild is not byte-reproducible";
/** #1316's merge commit, and the git tree of the image's build context there. */
const BUILD_COMMIT = "7b2a861731c0f3f5c4fd68d3ec9eaa15015f7c68";
const FLEET_TREE = "5028c113a66e8e18c9b4cce899032849c760b5b8";

describe("R2 fleet image pin (#1316)", () => {
  it("pins the R2 fleet image by the local arm64 image ID that passed #1316's steps 3-6", () => {
    expect(R2_FLEET_IMAGE_DIGEST).toBe(IMAGE_ID);
    expect(R2_FLEET_IMAGE_REF).toBe(`myco-osworld-desktop@${IMAGE_ID}`);
    expect(R2_FLEET_IMAGE_DIGEST).not.toBe(R1_FLEET_IMAGE_DIGEST);
    const p = provider(draft());
    expect(p).toMatchObject({
      name: MYCO_FLEET.provider,
      adapter: MYCO_FLEET.adapter,
      image: MYCO_FLEET.image,
      imageDigest: IMAGE_ID,
      imageRef: `myco-osworld-desktop@${IMAGE_ID}`,
    });
    expect(r2FleetImageProblems(draft())).toEqual([]);
  });

  it("records the image ID, the tarball's SHA-256 and size, the build commit and the platform phrase", () => {
    const kept = provider(draft()).imageKept as Obj;
    expect(kept.imageId).toBe(IMAGE_ID);
    expect(kept.platform).toBe(PHRASE);
    expect(kept.registry).toBeNull();
    expect(kept.tarball).toMatchObject({ sha256: TARBALL_SHA256, bytes: TARBALL_BYTES });
    expect((kept.tarball as Obj).ociIndexManifest).toBe(IMAGE_ID);
    expect(kept.build).toMatchObject({ commit: BUILD_COMMIT, buildContextTree: FLEET_TREE });
    expect(kept.ruling).toMatch(/outer-20261213T0442Z-r2-platform-disk/);
    expect(kept.parityEvidence).toMatch(/7665647158/);
    const md = read(DRAFT_MD);
    for (const text of [IMAGE_ID, TARBALL_SHA256, String(TARBALL_BYTES), BUILD_COMMIT, PHRASE])
      expect(md, text).toContain(text);
  });

  describe("an unpinned or mismatched reference in the provider path fails", () => {
    const mutate = (f: (p: Obj) => void): string[] => {
      const d = draft();
      f(provider(d));
      return r2FleetImageProblems(d);
    };
    it.each([
      ["R1's image", R1_FLEET_IMAGE_DIGEST],
      ["a tag", "myco-osworld-desktop:local"],
      ["the tarball's hash", `sha256:${TARBALL_SHA256}`],
      ["upper-case hex", IMAGE_ID.toUpperCase()],
    ])("imageDigest set to %s", (_, digest) => {
      expect(mutate((p) => (p.imageDigest = digest))).toContain("IMAGE_DIGEST_NOT_PARITY_IMAGE");
    });
    it.each([
      ["a tag", "myco-osworld-desktop:local"],
      ["the bare digest", IMAGE_ID],
      ["R1's image", `myco-osworld-desktop@${R1_FLEET_IMAGE_DIGEST}`],
      ["another name", `other-desktop@${IMAGE_ID}`],
    ])("imageRef set to %s", (_, ref) => {
      expect(mutate((p) => (p.imageRef = ref))).toContain("IMAGE_REF_NOT_PARITY_IMAGE");
    });
    it("the provider missing, or not the fleet", () => {
      const d = draft();
      delete (d.harness as Obj).provider;
      expect(r2FleetImageProblems(d)).toContain("HARNESS_PROVIDER_NOT_FLEET");
      expect(mutate((p) => (p.name = "docker"))).toContain("HARNESS_PROVIDER_NOT_FLEET");
      expect(mutate((p) => delete p.imageDigest)).toContain("HARNESS_PROVIDER_NOT_FLEET");
    });
    it("the kept image ID disagreeing with the pin", () => {
      expect(mutate((p) => ((p.imageKept as Obj).imageId = R1_FLEET_IMAGE_DIGEST))).toContain(
        "IMAGE_KEPT_NOT_PARITY_IMAGE",
      );
    });
  });

  describe("an unpinned or mismatched reference in the ledger path fails", () => {
    /** The ledger path's reference: the draft's registered digest, read as the grader reads it. */
    const registered = () => provider(draft())?.imageDigest as string;
    const imageCodes = (imageDigest: string | null) =>
      harnessStampProblems(
        { provider: MYCO_FLEET.provider, imageDigest } as unknown as HarnessStamp,
        MYCO_FLEET.provider,
        registered(),
      ).filter((c) => c.startsWith("HARNESS_IMAGE_"));
    it("a stamp on the registered image passes; R1's image, a tag or no digest is refused", () => {
      expect(imageCodes(IMAGE_ID)).toEqual([]);
      expect(imageCodes(R1_FLEET_IMAGE_DIGEST)).toEqual(["HARNESS_IMAGE_NOT_REGISTERED"]);
      expect(imageCodes("myco-osworld-desktop:local")).toEqual(["HARNESS_IMAGE_NOT_PINNED"]);
      expect(imageCodes(null)).toEqual(["HARNESS_IMAGE_NOT_PINNED"]);
    });
    it("the desktop ledger yields the pinned ID only when every desktop ran it", () => {
      const line = (imageDigest: string) =>
        JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, imageDigest, runStamp: "s" });
      expect(ledgerImageDigest(`${line(IMAGE_ID)}\n${line(IMAGE_ID)}`, "s")).toEqual({
        digest: registered(),
        codes: [],
      });
      expect(
        ledgerImageDigest(`${line(IMAGE_ID)}\n${line(R1_FLEET_IMAGE_DIGEST)}`, "s").codes,
      ).toEqual(["IMAGE_DIGEST_MIXED"]);
      expect(ledgerImageDigest(line("myco-osworld-desktop:local"), "s").codes).toEqual([
        "IMAGE_DIGEST_MISSING",
      ]);
    });
  });
});

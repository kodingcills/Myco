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
/** The one wording for the build commit's standing, wherever the commit is stated. */
const HEDGE = "attributed from timing, inputs established";
/** The restore drill the coordinator ran on the R2 host and posted on #1332. */
const DRILL_COMMENT = "7669961112";
const DRILL_STORE = "io.containerd.snapshotter.v1";
/**
 * Every hex value the pin's record may name, each in full where git or the record has it: the
 * image ID, the tarball sha, the build commit and its tree, #1316's last four branch commits, the
 * pre-merge main (0a1eb7be) and its tree, the Dockerfile blob, OSWorld's pin, the Myco main the
 * parity run used, and the two R2 task ids the parity run set up. A short form must be a prefix of
 * one of these, so a one-character change to any short form fails.
 */
const KNOWN_HEX = [
  IMAGE_ID.slice("sha256:".length),
  TARBALL_SHA256,
  BUILD_COMMIT,
  FLEET_TREE,
  "318cb0758b7598e623ca8ae00c840d778d57173f",
  "e08e5baf764bc4a028557d7a97d4eb14d8106f8a",
  "3262f19e13a532ab28a68e0d81cbe97611501c48",
  "9723edb2dffede9245ff2108572b7982e9f5c5a8",
  "0a1eb7be7937323844f8785e679b7cb34eae2238",
  "85cceb4552cb9885ae30504753e9ec8d6f408ea8",
  "793ca16c447231a55446b4d6006b86ceb311bc49",
  "159fec7a74014fc0e407069d906149ab5f96736c",
  "0ad41bee",
  "d9b7c649",
  "415ef462",
];
/** Decimal runs that are hex-shaped: the tarball's size and the two comments the record cites. */
const KNOWN_DECIMAL = [String(TARBALL_BYTES), "7665647158", DRILL_COMMENT];

const item3 = (d: Obj): Obj => (d.openItems as Obj[]).find((i) => i.item === 3) as Obj;
/** The md's "## Fleet image" section, up to the next heading. */
const fleetSection = (): string => {
  const md = read(DRAFT_MD);
  const start = md.indexOf("\n## Fleet image\n");
  expect(start, "the md has a Fleet image section").toBeGreaterThan(0);
  const end = md.indexOf("\n## ", start + 1);
  return md.slice(start, end < 0 ? undefined : end);
};
/** The section's table, row label to cell, failing on a repeated label. */
const fleetTableRows = (): Record<string, string> => {
  const rows: Record<string, string> = {};
  for (const line of fleetSection().split("\n")) {
    const m = /^\| (.+?) \| (.+) \|$/.exec(line);
    if (!m || line.startsWith("|---")) continue;
    expect(rows, `row ${m[1]} once`).not.toHaveProperty([m[1] as string]);
    rows[m[1] as string] = m[2] as string;
  }
  return rows;
};

/**
 * Returns any duplicate object keys found at `harness`, `harness.provider`, or anywhere nested
 * inside `harness.provider` in raw JSON text, before `JSON.parse` collapses them.
 */
const duplicateProviderKeys = (raw: string): string[] => {
  let i = 0;
  const duplicates: string[] = [];
  const ws = () => {
    while (i < raw.length && /\s/.test(raw[i] as string)) i++;
  };
  const readString = (): string => {
    const start = i++;
    while (i < raw.length) {
      if (raw[i] === "\\") i += 2;
      else if (raw[i] === '"') {
        i++;
        return JSON.parse(raw.slice(start, i)) as string;
      } else i++;
    }
    throw new Error(`Unterminated string at ${start}`);
  };
  const walk = (path: string): void => {
    ws();
    const ch = raw[i];
    if (ch === '"') {
      readString();
    } else if (ch === "{") {
      i++;
      ws();
      const seen = new Set<string>();
      while (i < raw.length && raw[i] !== "}") {
        ws();
        const key = readString();
        const child = path ? `${path}.${key}` : key;
        const inScope =
          child === "harness" ||
          child === "harness.provider" ||
          child.startsWith("harness.provider.") ||
          child.startsWith("harness.provider[");
        if (inScope && seen.has(key)) duplicates.push(child);
        seen.add(key);
        ws();
        if (raw[i] !== ":") throw new Error(`Expected ':' at ${i}`);
        i++;
        walk(child);
        ws();
        if (raw[i] === ",") i++;
      }
      if (raw[i] !== "}") throw new Error(`Expected '}' at ${i}`);
      i++;
    } else if (ch === "[") {
      i++;
      ws();
      let idx = 0;
      while (i < raw.length && raw[i] !== "]") {
        walk(`${path}[${idx++}]`);
        ws();
        if (raw[i] === ",") i++;
      }
      if (raw[i] !== "]") throw new Error(`Expected ']' at ${i}`);
      i++;
    } else {
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.slice(i));
      if (!m) throw new Error(`Unexpected token at ${i}`);
      i += m[0].length;
    }
  };
  walk("");
  return duplicates;
};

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

  it("the md's Fleet image table states each fact in its own row", () => {
    expect(fleetTableRows()).toEqual({
      Field: "Value",
      "Image ID": `\`${IMAGE_ID}\``,
      "Reference (`MYCO_FLEET_IMAGE`)": `\`${R2_FLEET_IMAGE_REF}\``,
      Platform: PHRASE,
      Tarball: `\`myco-osworld-desktop-c9d4de84-linux-arm64.tar\`, ${TARBALL_BYTES} bytes, SHA-256 \`${TARBALL_SHA256}\`, kept on the R2 host`,
      "Build commit": `\`${BUILD_COMMIT}\` (#1316's merge), ${HEDGE}; build context tree \`5028c113\``,
      "Image store": `containerd (\`${DRILL_STORE}\`); the R2 host must keep it`,
      "Restore drill": `Passed on the R2 host, 2026-12-13 (#1332 comment ${DRILL_COMMENT}): the loaded ID equals the image ID, linux/arm64`,
    });
  });

  it("item 3's fleetImagePin restates the pinned image ID, tarball sha and size, and a hedged build commit", () => {
    const pin = item3(draft()).fleetImagePin as string;
    expect(pin).toContain(`image ID ${IMAGE_ID},`);
    expect(pin).toContain(`tarball sha256 ${TARBALL_SHA256} (${TARBALL_BYTES} bytes)`);
    expect(pin).toContain(
      `build commit ${BUILD_COMMIT} ${HEDGE} (see harness.provider.imageKept.build)`,
    );
    expect(pin).toContain(PHRASE);
    expect(pin).toContain("This item's status stays ruled");
    expect(pin).toContain("The pin does not meet item 6");
    expect(pin).not.toMatch(/(^|\. )The pin meets item 6/);
    expect(item3(draft()).status).toBe("ruled");
  });

  it("every 64- and 40-hex value in the pin's record is the image ID, the tarball sha, the build commit or its tree", () => {
    const d = draft();
    const texts = [JSON.stringify(provider(d)), item3(d).fleetImagePin as string, fleetSection()];
    for (const text of texts) {
      const hex64 = new Set(text.match(/(?<![0-9A-Za-z])[0-9a-fA-F]{64}(?![0-9A-Za-z])/g));
      expect([...hex64].sort()).toEqual([IMAGE_ID.slice(7), TARBALL_SHA256].sort());
      const hex40 = new Set(text.match(/(?<![0-9A-Za-z])[0-9a-fA-F]{40}(?![0-9A-Za-z])/g));
      for (const h of hex40) expect([BUILD_COMMIT, FLEET_TREE], h).toContain(h);
      expect(hex40.has(BUILD_COMMIT), "the build commit is stated").toBe(true);
    }
  });

  describe("the build commit is attributed, never stated as proven", () => {
    /** Every string in the draft that names the build commit, full or short. */
    const commitStrings = (): string[] => {
      const out: string[] = [];
      const walk = (v: unknown, key: string): void => {
        if (typeof v === "string") {
          if (v.includes(BUILD_COMMIT.slice(0, 8)) && key !== "commit") out.push(v);
        } else if (Array.isArray(v)) {
          for (const x of v) walk(x, key);
        } else if (v && typeof v === "object")
          for (const [k, x] of Object.entries(v as Obj)) walk(x, k);
      };
      walk(draft(), "");
      return out;
    };
    it("in the JSON: the commit field carries its status and every sentence naming it is hedged", () => {
      const build = (provider(draft()).imageKept as Obj).build as Obj;
      expect(build.commit).toBe(BUILD_COMMIT);
      expect(build.commitStatus).toBe(`${HEDGE}; not proven (see basis)`);
      expect(build.basis).toMatch(
        /^The image's inputs are established; .* is attributed, not proven\./,
      );
      expect(build.basis).toContain("cannot be ruled out");
      expect(build.basis).toContain(". Attributed: #1316 merged at 2026-12-12T05:34:23Z;");
      expect(build.basis).toContain(
        "The image records no commit itself, so a build from 9723edb2 with the same tree cannot be ruled out",
      );
      const strings = commitStrings();
      expect(strings.length).toBeGreaterThanOrEqual(2);
      for (const s of strings) expect(s, s.slice(0, 80)).toMatch(/attributed/);
      for (const s of strings) expect(s).not.toMatch(/built (at|from) 7b2a8617/);
      // Case-insensitive: "Proven:", "is proven" or "PROVEN" anywhere in a string naming the commit.
      for (const s of strings) expect(s, s.slice(0, 80)).not.toMatch(/(?<!not )proven/i);
    });
    it("in the md: the row and the paragraph hedge it", () => {
      const section = fleetSection().replace(/\s+/g, " ");
      expect(section).toContain("attributed from timing, not proven");
      expect(section).toContain("the image records no commit");
      expect(section).toContain("The build's inputs are established: the build context's git tree");
      expect(section).toContain(
        "Which of those commits the build ran at is attributed from timing, not proven",
      );
      expect(section).not.toMatch(/built (at|from) `?7b2a8617/);
      expect(section).not.toMatch(/(?<!not )proven/i);
    });
  });

  it("every hex run of 7 or more in the pin's record is a known value or a prefix of one", () => {
    const d = draft();
    const texts = [JSON.stringify(provider(d)), item3(d).fleetImagePin as string, fleetSection()];
    const seen = new Set<string>();
    for (const text of texts) {
      const runs = text.match(/(?<![0-9A-Za-z])[0-9A-Fa-f]{7,}(?![0-9A-Za-z])/g) ?? [];
      for (const run of runs) {
        seen.add(run);
        const known = KNOWN_DECIMAL.includes(run) || KNOWN_HEX.some((k) => k.startsWith(run));
        expect(known, `${run} is not a known value or a prefix of one`).toBe(true);
      }
    }
    // The short forms the prose states are all present, so the check above has something to hold.
    for (const short of ["7b2a8617", "5028c113", "318cb075", "e08e5baf", "3262f19e", "9723edb2"])
      expect(seen, short).toContain(short);
    for (const short of ["0a1eb7be", "85cceb45", "793ca16c", "0ad41bee", "159fec7a"])
      expect(seen, short).toContain(short);
  });

  describe("the restore drill (#1332) is recorded, and the host keeps the containerd store", () => {
    const kept = () => provider(draft()).imageKept as Obj;
    it("the JSON records the drill and its result: the loaded ID equals the pin", () => {
      const tarball = kept().tarball as Obj;
      const drill = tarball.restoreDrill as Obj;
      expect(drill.loadedImageId).toBe(R2_FLEET_IMAGE_DIGEST);
      expect(drill.loadedRepoDigest).toBe(R2_FLEET_IMAGE_REF);
      expect(drill.loadedPlatform).toBe("linux/arm64");
      expect(drill.source).toBe(`#1332 comment ${DRILL_COMMENT}`);
      expect(drill.result).toBe("Passed: the loaded image ID equals the imageId above");
      expect(drill.imageStore).toBe(
        `containerd: Storage Driver overlayfs, driver-type ${DRILL_STORE}`,
      );
      expect(drill.ran).toMatch(/^2026-12-13T09:42:34Z to 2026-12-13T09:43:08Z, /);
      expect(drill.tarball).toBe(
        `Re-hashed before the load to the sha256 above, ${TARBALL_BYTES} bytes; unchanged`,
      );
      expect(tarball.checked).toContain(
        "Loaded back once, in restoreDrill below, on a containerd image store: the loaded image ID equals the imageId above.",
      );
      expect(tarball.checked).toContain(
        "on the classic store the loaded ID would be the config digest",
      );
    });
    it("the JSON says the R2 host must keep the containerd image store", () => {
      expect(kept().imageStore).toMatch(/^The R2 host must keep the containerd image store\. /);
      expect(kept().imageStore).toContain(
        "on the classic store the loaded ID would be the config digest",
      );
      expect(kept().host).toContain("containerd image store");
    });
    it("the md states the drill, its result and the store requirement", () => {
      const section = fleetSection().replace(/\s+/g, " ");
      expect(section).toContain(
        `The tarball has been loaded back once, in a restore drill the coordinator ran on the R2 host (#1332 comment ${DRILL_COMMENT}, 2026-12-13T09:42:34Z to 2026-12-13T09:43:08Z).`,
      );
      expect(section).toContain(
        `on the containerd image store (\`${DRILL_STORE}\`) gave the loaded ID \`${IMAGE_ID}\`, equal to the pin, linux/arm64.`,
      );
      expect(section).toContain("The R2 host must keep the containerd image store.");
      expect(section).toContain("on the classic store the loaded ID would be the config digest");
    });
    it("no stale reload claim is left in the JSON record or the md section", () => {
      const texts = [JSON.stringify(provider(draft())), fleetSection().replace(/\s+/g, " ")];
      for (const text of texts) {
        expect(text).not.toMatch(/not (been )?loaded back/i);
        expect(text).not.toMatch(/no restore drill/i);
        expect(text).not.toMatch(/drill (failed|did not pass)/i);
      }
    });
  });

  it("the md keeps item 3 ruled and the harness text says only the fleet image is pinned now", () => {
    expect(read(DRAFT_MD)).toMatch(/^3\. \*\*Ruled: primary set\*\* /m);
    const md = read(DRAFT_MD).replace(/\s+/g, " ");
    expect(md).toContain(
      'The re-pinned image is now registered; see "Fleet image" below. The item stays ruled, and the pin does not meet item 6. 4. **Done (#1320).**',
    );
    expect(md).not.toMatch(/the pin meets item 6/i);
    const unchanged = (draft().harness as Obj).unchangedFromV7 as string;
    expect(unchanged).toContain(
      "Every other digest that v7 pins (runner image, route modules, DONE hook, reader modules) is re-pinned at freeze",
    );
    expect(unchanged).toContain("the fleet image is pinned now, in provider (#1316)");
    expect(unchanged).toContain("A run on any other bytes is ungradable.");
    expect(unchanged).not.toMatch(/\(fleet image, runner image/);
  });

  it("the md's Fallback row holds its image clause to R1's short ID, never R2's", () => {
    const r1Short = R1_FLEET_IMAGE_DIGEST.slice("sha256:".length, "sha256:".length + 8);
    const r2Short = R2_FLEET_IMAGE_DIGEST.slice("sha256:".length, "sha256:".length + 8);
    const rows = read(DRAFT_MD)
      .split("\n")
      .map((line) => /^\| Fallback \| (.+) \|$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null);
    expect(rows).toHaveLength(1);
    const cell = rows[0]?.[1] ?? "";
    expect(cell).toContain(
      `The 3 tasks R1's fleet image (\`${r1Short}…\`, the image \`fallbackRule\` calls "the current pinned fleet image") can really run:`,
    );
    expect(cell).not.toContain(r2Short);
  });

  it("harness.provider has no duplicate JSON keys in raw draft text", () => {
    expect(duplicateProviderKeys(read(DRAFT_PATH))).toEqual([]);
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
      ["the bare hex digest", IMAGE_ID.slice("sha256:".length)],
      ["name@digest", `myco-osworld-desktop@${IMAGE_ID}`],
      ["SHA256: with lower-case hex", `SHA256:${IMAGE_ID.slice("sha256:".length)}`],
      ["a trailing newline", `${IMAGE_ID}\n`],
      ["one hex off", `${IMAGE_ID.slice(0, -1)}8`],
    ])("imageDigest set to %s", (_, digest) => {
      expect(mutate((p) => (p.imageDigest = digest))).toEqual(["IMAGE_DIGEST_NOT_PARITY_IMAGE"]);
    });
    it.each([
      ["the bare hex digest", IMAGE_ID.slice("sha256:".length)],
      ["name@digest", `myco-osworld-desktop@${IMAGE_ID}`],
      ["SHA256: with lower-case hex", `SHA256:${IMAGE_ID.slice("sha256:".length)}`],
    ])("imageKept.imageId set to %s", (_, id) => {
      expect(mutate((p) => ((p.imageKept as Obj).imageId = id))).toEqual([
        "IMAGE_KEPT_NOT_PARITY_IMAGE",
      ]);
    });
    it.each([
      ["only the adapter is wrong", "adapter", "desktop_env/providers/docker/provider.py"],
      ["only the image is wrong", "image", "src/benchmark/upstream/fleet/Dockerfile.amd64"],
      ["only the name is wrong", "name", "docker"],
    ])("the provider is not the fleet when %s", (_, key, value) => {
      expect(mutate((p) => (p[key] = value))).toEqual(["HARNESS_PROVIDER_NOT_FLEET"]);
    });
    it.each([
      ["a tag", "myco-osworld-desktop:local"],
      ["the bare digest", IMAGE_ID],
      ["R1's image", `myco-osworld-desktop@${R1_FLEET_IMAGE_DIGEST}`],
      ["another name", `other-desktop@${IMAGE_ID}`],
      ["a registry-prefixed reference", `ghcr.io/x/${R2_FLEET_IMAGE_REF}`],
      ["upper case", R2_FLEET_IMAGE_REF.toUpperCase()],
      ["a trailing newline", `${R2_FLEET_IMAGE_REF}\n`],
    ])("imageRef set to %s", (_, ref) => {
      expect(mutate((p) => (p.imageRef = ref))).toEqual(["IMAGE_REF_NOT_PARITY_IMAGE"]);
    });
    it("the provider missing, or not the fleet", () => {
      const d = draft();
      delete (d.harness as Obj).provider;
      expect(r2FleetImageProblems(d)).toContain("HARNESS_PROVIDER_NOT_FLEET");
      expect(mutate((p) => (p.name = "docker"))).toContain("HARNESS_PROVIDER_NOT_FLEET");
      expect(mutate((p) => delete p.imageDigest)).toContain("HARNESS_PROVIDER_NOT_FLEET");
    });
    it("imageRef missing from harness.provider", () => {
      expect(mutate((p) => delete p.imageRef)).toEqual(["IMAGE_REF_NOT_PARITY_IMAGE"]);
    });
    it("the kept image ID disagreeing with the pin", () => {
      expect(mutate((p) => ((p.imageKept as Obj).imageId = R1_FLEET_IMAGE_DIGEST))).toContain(
        "IMAGE_KEPT_NOT_PARITY_IMAGE",
      );
    });
    it("imageKept missing from harness.provider", () => {
      expect(mutate((p) => delete p.imageKept)).toEqual(["IMAGE_KEPT_NOT_PARITY_IMAGE"]);
    });
  });

  /**
   * Every stated fact in the pin's record, word for word: the provider block, item 3's pointer and
   * the md section. The checks above say what each fact must mean; these say the record states
   * nothing else, so a change to any one fact (a time, a count, a short commit, a host detail, a
   * reason in the ruling) fails here and is reviewed as a change to the pre-registration.
   */
  describe("every stated fact in the pin's record is held word for word", () => {
    const RULING = "outer-20261213T0442Z-r2-platform-disk";
    it("harness.provider", () => {
      expect(provider(draft())).toEqual({
        name: "myco-fleet",
        adapter: "src/benchmark/upstream/fleet/myco_fleet_provider.py",
        image: "src/benchmark/upstream/fleet/Dockerfile",
        imageDigest: IMAGE_ID,
        imageRef: `myco-osworld-desktop@${IMAGE_ID}`,
        registration:
          "src/benchmark/upstream/fleet/desktop_env_providers.patch adds the name myco-fleet to desktop_env/providers/__init__.py and to DesktopEnv's clean-start provider set, nothing else; desktop_env.evaluate is untouched",
        reset: "A fresh container per task (no snapshots), as OSWorld's own docker provider resets",
        imageKept: {
          ruling: `Outer-loop ruling ${RULING}: R2 runs on the coordinator Mac's arm64 colima, as R1 did, so the two are comparable; the image stays on the R2 host with no registry (no new account or token); it is pinned by the local image ID of the #1316 build that passed steps 3 to 6; amd64 portability stays with #1329 and does not block R2.`,
          imageId: IMAGE_ID,
          platform: PHRASE,
          host: "The coordinator Mac (M4 Pro, 24 GiB), colima default context, containerd image store, tag myco-osworld-desktop:local. docker image inspect reports Id and RepoDigests as the imageId above, linux/arm64, created 2026-12-12T05:38:25Z (re-checked 2026-12-13).",
          registry: null,
          tarball: {
            file: "myco-osworld-desktop-c9d4de84-linux-arm64.tar, kept on the R2 host beside a .sha256 file (in the #1316 run directory r2-fleet-1316)",
            format: "OCI image layout from docker save",
            bytes: TARBALL_BYTES,
            sha256: TARBALL_SHA256,
            ociIndexManifest: IMAGE_ID,
            checked:
              "2026-12-13: re-hashed to the sha256 above; index.json names the imageId as its one manifest; all 19 blobs hash to their names, the manifest's config (arm64, linux) and all 17 layers are present. Loaded back once, in restoreDrill below, on a containerd image store: the loaded image ID equals the imageId above. The image ID is a manifest digest, so a load reproduces it only on a containerd image store; on the classic store the loaded ID would be the config digest.",
            restoreDrill: {
              result: "Passed: the loaded image ID equals the imageId above",
              ran: `2026-12-13T09:42:34Z to 2026-12-13T09:43:08Z, by the coordinator on the R2 host, as outer-loop rulings ${RULING} and outer-20261213T0601Z require`,
              source: `#1332 comment ${DRILL_COMMENT}`,
              tarball: `Re-hashed before the load to the sha256 above, ${TARBALL_BYTES} bytes; unchanged`,
              target:
                "A scratch colima profile r2-restore-drill (2 CPU, 4 GiB, docker runtime), created for the drill and deleted after; the default and myco-r1 profiles were not touched",
              imageStore: `containerd: Storage Driver overlayfs, driver-type ${DRILL_STORE}`,
              loaded: "docker load printed Loaded image: myco-osworld-desktop:local",
              loadedImageId: IMAGE_ID,
              loadedPlatform: "linux/arm64",
              loadedRepoDigest: `myco-osworld-desktop@${IMAGE_ID}`,
              log: "restore-drill.sh and restore-drill/drill.log, beside the tarball on the R2 host",
            },
          },
          imageStore:
            "The R2 host must keep the containerd image store. The image ID is a manifest digest, so a docker load reproduces it only there (restoreDrill); on the classic store the loaded ID would be the config digest, which is not the pin.",
          build: {
            commit: BUILD_COMMIT,
            commitStatus: `${HEDGE}; not proven (see basis)`,
            buildContextTree: FLEET_TREE,
            command:
              "docker build --build-arg TARGETARCH=arm64 -t myco-osworld-desktop:local src/benchmark/upstream/fleet (the classic builder; no buildx on the host)",
            basis: [
              "The image's inputs are established; which of the commits sharing them the build ran at is attributed, not proven.",
              "Established: the build context src/benchmark/upstream/fleet has git tree 5028c113 at #1316's merge commit 7b2a8617 and at its four last branch commits 318cb075, e08e5baf (a merge of main), 3262f19e (round 2's verified head) and 9723edb2 (the head when it merged), and at main up to this change; Dockerfile blob 793ca16c in all of them.",
              "The five copied files still in the image (start.sh, code-no-sandbox.sh, run-user-bus.conf, registrymodifications.xcu, vlcrc) hash equal to that tree's blobs, and the image has xz-utils, which round 2 added.",
              "Attributed: #1316 merged at 2026-12-12T05:34:23Z; the coordinator's coord-main worktree checked out 7b2a8617 at 2026-12-12T05:34:40Z and stayed there past 07:20Z; the image's first built layer completed at 2026-12-12T05:35:56Z and its last at 2026-12-12T05:38:25Z; the main checkout was at 0a1eb7be (tree 85cceb45, without the R2 apps) throughout.",
              "The image records no commit itself, so a build from 9723edb2 with the same tree cannot be ruled out; it would give the same inputs.",
            ].join(" "),
          },
          parityEvidence:
            "#1316 comment 7665647158 (2026-12-13): post-merge steps 3 to 6 on this image ID, with OSWorld at 0ad41bee and Myco main at 159fec7a: the setup probe passed (open_file 3/3, parity-sample setups 5/5, every desktop's runtime digest this ID); the parity fleet arm with R1 attempt 5's flags gave 10 records, all 5 known-good 1.0 and all 5 known-bad 0.0; the thunderbird task d9b7c649 and the 415ef462 projects.tar.xz setups ran ok (finding: a donation tab in front, issue 1330).",
          steps1And2:
            "Not recorded on #1316: no comment reports the post-merge step 1 (build) or step 2 (image and apps tests) for this image. The build facts above come from the image, the tarball and the reflog.",
        },
      });
    });
    it("item 3's fleetImagePin", () => {
      expect(item3(draft()).fleetImagePin).toBe(
        [
          `The re-pinned image is registered in harness.provider (#1316, outer-loop ruling ${RULING}): image ID ${IMAGE_ID}, kept on the R2 host with tarball sha256 ${TARBALL_SHA256} (${TARBALL_BYTES} bytes); build commit ${BUILD_COMMIT} ${HEDGE} (see harness.provider.imageKept.build); ${PHRASE}.`,
          "This item's status stays ruled: the ruling is the item.",
          "The pin does not meet item 6 (a setup check on every R2 task): #1316's steps 3 to 6 ran the R1 parity sample and two R2 tasks' setups.",
          "If issue 1330's fix changes the image, its ID changes, and this pin and steps 3 to 6 must be redone.",
        ].join(" "),
      );
    });
    it("the md's Fleet image section", () => {
      expect(fleetSection()).toBe(
        [
          "",
          "## Fleet image",
          "",
          "R2 runs on the image that passed #1316's post-merge steps 3 to 6 (#1316 comment 7665647158),",
          "pinned by its local image ID the way R1's image is pinned. Outer-loop ruling",
          `\`${RULING}\`: R2 runs on the coordinator Mac's arm64 colima, as R1 did;`,
          "the image stays on the R2 host, with no registry; amd64 portability stays with #1329 and does not",
          "block R2. The JSON record is `harness.provider`, and `src/benchmark/upstream/prereg.ts` holds the",
          "same value as `R2_FLEET_IMAGE_DIGEST`.",
          "",
          "| Field | Value |",
          "|---|---|",
          `| Image ID | \`${IMAGE_ID}\` |`,
          `| Reference (\`MYCO_FLEET_IMAGE\`) | \`myco-osworld-desktop@${IMAGE_ID}\` |`,
          `| Platform | ${PHRASE} |`,
          `| Tarball | \`myco-osworld-desktop-c9d4de84-linux-arm64.tar\`, ${TARBALL_BYTES} bytes, SHA-256 \`${TARBALL_SHA256}\`, kept on the R2 host |`,
          `| Build commit | \`${BUILD_COMMIT}\` (#1316's merge), ${HEDGE}; build context tree \`5028c113\` |`,
          `| Image store | containerd (\`${DRILL_STORE}\`); the R2 host must keep it |`,
          `| Restore drill | Passed on the R2 host, 2026-12-13 (#1332 comment ${DRILL_COMMENT}): the loaded ID equals the image ID, linux/arm64 |`,
          "",
          "The build's inputs are established: the build context's git tree is the same at 7b2a8617 and at",
          "#1316's last four branch commits (318cb075, the merge e08e5baf, 3262f19e and 9723edb2), and the",
          "files the image copied in match that tree. Which of those commits the build ran at is attributed",
          "from timing, not proven: the coordinator's worktree moved to 7b2a8617 at 2026-12-12T05:34:40Z,",
          "17 s after the merge, and the image's built layers completed between 2026-12-12T05:35:56Z and",
          "2026-12-12T05:38:25Z; the image records no commit. No comment on #1316 reports the build or the",
          "image tests (post-merge steps 1 and 2) for this image.",
          "",
          "The tarball has been loaded back once, in a restore drill the coordinator ran on the R2 host",
          `(#1332 comment ${DRILL_COMMENT}, 2026-12-13T09:42:34Z to 2026-12-13T09:43:08Z). \`docker load\` into a`,
          `scratch colima profile on the containerd image store (\`${DRILL_STORE}\`) gave the`,
          `loaded ID \`${IMAGE_ID}\`, equal to the`,
          "pin, linux/arm64. The image ID is a manifest digest, so a load reproduces it only on a containerd",
          "image store; on the classic store the loaded ID would be the config digest. The R2 host must keep",
          "the containerd image store. If issue 1330's fix changes the image, its ID changes, and this pin and",
          "steps 3 to 6 must be redone.",
          "",
        ].join("\n"),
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

/**
 * Planner-side fail-closed rules for done-checks whose gate decision rests on reference
 * evidence (capability track V, #1224, slice 4 round 2). The outer-loop ruling of 2026-12-10
 * allows a planner-side rule here, because without one a step the gate's own R1 set-up would
 * answer `uncertain` could end `verified`. Nothing in `src/gate/*` changes; these rules only
 * ever turn a `verified` into a refusal or an `uncertain`, never the other way.
 *
 * Two rules:
 *
 * 1. A done-check that may name a sealed seed must name one (`missingSeedProblem`). The
 *    `osworld-instruction` family compares a saved document with its seed only when the spec
 *    names `seed`; with checks on a document and no seed, the seed comparison and the deck
 *    audit's seed rules are skipped. Whether a seed could be named is asked of the gate's own
 *    `checkSpec` (the same spec with a seed added), so the planner keeps no reader list.
 *
 * 2. Reference evidence belongs to the task set-up, never to the worker. A reference file is a
 *    file a task registers under the seal folder (`osworld/seed/`), which the gate reads with no
 *    digest in the spec. The worker may not write one, nor a file registered for another step,
 *    nor a task's sealed fixture (`agentWriteProblem`). And because a write can come by routes no
 *    adapter sees (a symlink, another process, a caller without the guard), each reference
 *    file's digest is recorded at registration (`sealReferences`). After every gate call the
 *    digest of the bytes the gate itself decided on, from its own result, must match the seal
 *    (`gateReadProblem`), so a file forged for the gate's read and restored afterwards is
 *    caught; a fresh read must match too (`referenceProblem`). A change, a missing record, or a
 *    file that could not be read is `uncertain`.
 *
 * 3. The seal is the run directory's FIRST seal, not whatever is on disk when a later run
 *    starts (B2-R3, #1263; outer-loop ruling 2026-12-10 07:00Z: the evidence root at run start
 *    is not set-up trust). `sealReferences` keeps the first seal of `<evidenceRoot>/<runId>`
 *    (by its real path) in a seal store outside every evidence root, written once. Only a run
 *    the operator marks as the first (`SealOptions.firstRun`) writes it: nothing in the run
 *    directory can prove it was never used, so a first seal is asked for, never assumed
 *    (verifier round 1 of #1265, B1). A run whose reference files differ from the first seal,
 *    or whose first seal is missing, unreadable or cannot be kept, verifies nothing.
 */
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { type GateResult, isSafeId } from "../gate/api.ts";
import { FAMILIES } from "../gate/families.ts";
import type { EvidenceReader, GateTask, TaskRegistry } from "../gate/gate.ts";
import { SEED_PREFIX } from "../gate/osworld-instruction.ts";

/** A seed path the gate accepts, used only to ask whether a spec could name a seed. */
const PROBE_SEED = `${SEED_PREFIX}home/user/probe`;
/**
 * The state file passed with the probe. It differs from `PROBE_SEED`, so a `stateFiles` list
 * holds `PROBE_SEED` only when the family reads the probe seed itself (#1390 note 3, V15).
 */
const PROBE_STATE_FILE = "osworld/home/user/probe-state";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Family = NonNullable<ReturnType<typeof FAMILIES.get>>;

/**
 * Whether the family would accept `fields` with a seed in place of whatever `seed` it holds,
 * and then read that seed as evidence: the case the seed rule exists for.
 */
function wouldReadSeed(family: Family, fields: Record<string, unknown>): boolean {
  return readsProbeSeed(family, { ...fields, seed: PROBE_SEED });
}

/** Whether the family accepts `withSeed` (which holds `PROBE_SEED`) and then reads that seed. */
function readsProbeSeed(family: Family, withSeed: object): boolean {
  if (family.checkSpec(withSeed) !== undefined) return false;
  return (family.stateFiles?.(withSeed, PROBE_STATE_FILE) ?? []).includes(PROBE_SEED);
}

/**
 * The spec as the gate reads it, with `PROBE_SEED` in place of whatever `seed` it holds. The
 * gate lists unknown fields with `Object.keys` (here only `seed`) and reads every other field
 * with `spec[field]` or `field in spec`, so through the spec's own properties of any kind, its
 * getters, its prototype chain and any Proxy traps. Every such read here is made on the spec
 * itself, with the spec as the receiver (`this`): a getter or a `get` trap sees exactly what
 * the gate's own read of the spec gives it, not a wrapper with a seed of its own (#1423 round 1,
 * B1, P1 and P2).
 */
function gateView(spec: object): object {
  return new Proxy(Object.create(null) as object, {
    get: (_target, prop) => (prop === "seed" ? PROBE_SEED : Reflect.get(spec, prop, spec)),
    has: (_target, prop) => prop === "seed" || Reflect.has(spec, prop),
    ownKeys: () => ["seed"],
    getOwnPropertyDescriptor: (_target, prop) =>
      prop === "seed"
        ? { value: PROBE_SEED, enumerable: true, writable: false, configurable: true }
        : undefined,
  });
}

/** What the seed rule answers when reading the spec to judge it threw. */
const UNREADABLE_SPEC =
  "spec could not be read to judge its seed: a done-check that reads a sealed seed must hold its seed and fields as plain own enumerable data";

/**
 * Why a done-check must not be trusted for lack of a sealed seed, or undefined.
 *
 * - A spec with an inherited enumerable property is refused where the seed rule applies: where
 *   the family would accept, with a seed, either its own enumerable properties or its `for…in`
 *   view (own and inherited enumerable), and then read that seed. Such a spec could carry its
 *   seed, or the fields that make it need one, on its prototype (#1264 note 5a).
 * - A spec whose own enumerable properties name a `seed` (not `undefined`) and pass the gate's
 *   `checkSpec` as they are is judged on those properties alone, and passes.
 * - Otherwise a spec whose own enumerable properties omit `seed` (or set it to `undefined`)
 *   while the gate would accept the same properties with a seed and read it is refused.
 * - Otherwise the spec is judged as the gate reads it (`gateView`: unknown fields by
 *   `Object.keys`, every other field read on the spec itself with the spec as receiver, so
 *   through non-enumerable own properties, getters, the prototype chain and Proxy traps, each
 *   answering as it answers the gate), with a probe seed in place of its `seed`. If the gate
 *   would accept that and read the seed, it is refused: the gate would read a seed, or decide
 *   without one, on fields the two views above never saw (#1420: an all-inherited spec with an
 *   extra inherited key, inherited or own non-enumerable fields, prototype getters, including
 *   getters and traps that look at `this` or the receiver).
 * - A spec the rule cannot read (a getter, a Proxy trap or the gate's `checkSpec` throws while
 *   it judges) is refused. The rule never throws.
 *
 * A prototype is not refused as such: a class instance with own data fields, or a plain object
 * from another realm, is judged on its own enumerable properties. A family that lists no extra
 * state files (`stateFiles`), so never reads a seed, is never refused here, and its spec is not
 * read. A spec the gate would refuse in all three views, even with a seed, is left to
 * `buildRegistry` (it is undecidable either way).
 *
 * Outside the rule: the rule judges the spec as it reads at the moment of the call. A getter or
 * Proxy trap that answers differently on a later read can hand a later reader (a gate adapter
 * that reads the caller's own spec object) a spec the rule never saw. `approvePlan` closes this
 * on the approved path: it judges one `structuredClone` and builds the registry from that plain
 * copy, so `planGate` decides on exactly what was judged. `runPlan` cannot close it for a caller-built
 * `StepGate`, which is handed no spec (`check(stepId, claim)`) and reads whatever it was built
 * from, whenever it likes.
 */
export function missingSeedProblem(familyId: string, spec: unknown): string | undefined {
  const family = FAMILIES.get(familyId);
  // A family that lists no extra state files never reads a seed: the rule does not apply, and
  // the spec is not read at all (#1423 round 1, B2).
  if (family?.stateFiles === undefined) return undefined;
  try {
    return seedProblem(family, spec);
  } catch {
    // A getter, a Proxy trap or the gate's own `checkSpec` threw while the rule read the spec.
    // The rule never throws: a spec it cannot read is refused (#1423 round 1, B2).
    return UNREADABLE_SPEC;
  }
}

/** `missingSeedProblem` for a family that may read a seed; it may throw. */
function seedProblem(family: Family, spec: unknown): string | undefined {
  if (!isPlainObject(spec)) return undefined;
  // Copy own enumerable properties so a non-enumerable own `seed` on a hand-built plan cannot
  // satisfy `spec.seed` or fool `checkSpec` (#1264 note 5a).
  const own = { ...spec };
  // A null-prototype copy, so no key (`__proto__`, or one inherited read-only) can act on it.
  const view: Record<string, unknown> = Object.create(null);
  let inherited = false;
  for (const prop in spec) {
    view[prop] = spec[prop];
    if (!Object.hasOwn(spec, prop)) inherited = true;
  }
  if (inherited && (wouldReadSeed(family, own) || wouldReadSeed(family, view))) {
    return "spec must not inherit enumerable properties: a done-check that reads a sealed seed must hold its seed and fields as own properties";
  }
  const ownOk = family.checkSpec(own) === undefined;
  if (Object.hasOwn(own, "seed") && own.seed !== undefined) {
    if (ownOk) return undefined;
  } else if (ownOk && wouldReadSeed(family, own)) {
    // Only a family that would then read the seed as evidence needs one.
    return "spec.seed is required: a done-check with checks on a document must name its sealed seed, or the gate cannot compare the saved document with the untouched one";
  }
  // The gate's own view of the spec (#1420): fields the two views above never judged.
  if (readsProbeSeed(family, gateView(spec))) {
    return "spec must hold the fields the gate reads as own enumerable properties: a done-check that reads a sealed seed must not take its seed or fields from non-enumerable properties, getters or its prototype";
  }
  return undefined;
}

const key = (path: string) => path.toLowerCase();

/** Inside the seal folder, compared without letter case (a case-insensitive disk aliases). */
function isSealPath(path: string): boolean {
  return key(path).startsWith(key(SEED_PREFIX));
}

/** The task's reference files: what it registers under the seal folder, other than its state file. */
export function referenceFiles(task: GateTask): string[] {
  return (task.stateFiles ?? [task.stateFile]).filter(
    (file) => file !== task.stateFile && isSealPath(file),
  );
}

/**
 * Why the worker performing `stepId` may not write `to` (a path relative to the run), or
 * undefined. Refused: anything under the seal folder; a file registered for another step that
 * is not also registered as this step's own output; a task's sealed fixture. Compared without
 * letter case.
 */
export function agentWriteProblem(
  tasks: TaskRegistry,
  stepId: string,
  to: string,
): string | undefined {
  const own = tasks.get(stepId);
  if (own === undefined) return "the step has no registered done-check";
  const target = key(to);
  if (isSealPath(to)) return "the worker may not write sealed reference evidence";
  const ownOutput = new Set(
    (own.stateFiles ?? [own.stateFile]).filter((file) => !isSealPath(file)).map(key),
  );
  for (const task of tasks.values()) {
    const fixture = task.family.sealedFixture?.(task.spec)?.file;
    if (fixture !== undefined && key(fixture) === target)
      return "the worker may not write a sealed fixture";
    if (task.id === stepId || ownOutput.has(target)) continue;
    if ((task.stateFiles ?? [task.stateFile]).some((file) => key(file) === target))
      return "the worker may not write a file registered for another step";
  }
  return undefined;
}

/**
 * Each reference file's sha256 as the run's first seal holds it; null when it could not be
 * read then. Only a seal `sealReferences` returned counts: any other object is treated as no
 * seal at all.
 */
export interface ReferenceSeal {
  readonly runId: string;
  readonly digests: ReadonlyMap<string, string | null>;
  /**
   * Set when nothing in this run may end verified: the reference files differ from the run
   * directory's first seal, or that seal cannot be found, kept or trusted.
   */
  readonly refused?: ReferenceProblem;
}

/** The seals `sealReferences` returned; a hand-built `ReferenceSeal` is not one. */
const ISSUED = new WeakSet<ReferenceSeal>();

function issued(seal: ReferenceSeal | undefined): ReferenceSeal | undefined {
  return seal !== undefined && ISSUED.has(seal) ? seal : undefined;
}

/** Why nothing in this run may end verified (`ReferenceSeal.refused`), or undefined. */
export function sealRefusal(seal: ReferenceSeal | undefined): ReferenceProblem | undefined {
  const ours = issued(seal);
  if (seal !== undefined && ours === undefined)
    return {
      code: "FIXTURE_UNREADABLE",
      detail: "the reference seal was not made by sealReferences",
    };
  return ours?.refused;
}

// ---------------------------------------------------------------------------
// The first seal (B2-R3, #1263)
// ---------------------------------------------------------------------------

/** The environment variable that names the seal store; see `defaultSealStore`. */
export const SEAL_STORE_ENV = "MYCO_PLANNER_SEAL_STORE";

export const FIRST_SEAL_SCHEMA = "myco.planner.first-seal/1";

/**
 * The file every sealing run leaves in the run directory. Its presence says the run directory
 * was used before, so a run that asks for a first seal (`firstRun`) there is refused. It only
 * guards against an operator's mistake: the worker can delete it, so its absence proves
 * nothing, and no run is ever sealed because it is missing.
 */
export const SEALED_MARKER = ".myco-plan-sealed";

/**
 * Where first seals are kept: `$MYCO_PLANNER_SEAL_STORE` when set, else
 * `$XDG_STATE_HOME/myco/planner-seals`, else `~/.local/state/myco/planner-seals`. One store
 * per operator account, outside every evidence root, so every later run finds the first seal
 * whatever its trace path.
 */
export function defaultSealStore(env: NodeJS.ProcessEnv = process.env): string {
  const set = env[SEAL_STORE_ENV];
  if (set !== undefined && set !== "") return resolve(set);
  const state = env.XDG_STATE_HOME;
  const base =
    state !== undefined && isAbsolute(state) ? state : join(homedir(), ".local", "state");
  return join(base, "myco", "planner-seals");
}

export interface SealOptions {
  /** The evidence root on disk: the directory `reader` reads (`fileEvidenceReader(root)`). */
  readonly evidenceRoot: string;
  /** The seal store; defaults to `defaultSealStore()`. */
  readonly store?: string;
  /**
   * The operator's statement that this run directory is exactly as the task set-up left it and
   * has never been run (`myco plan run --first-run`). Only such a run writes the run
   * directory's first seal. Nothing kept in the run directory can prove it was never used (the
   * worker writes there), so a first seal is never assumed: a run without this flag whose
   * reference files have no first seal in the store is refused, and writes none. A run with it
   * is refused when the store already holds a first seal for the run directory, or the run
   * directory shows it was used before.
   */
  readonly firstRun?: boolean;
}

/** `inner` is `outer` or inside it (both real, absolute paths). */
function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

const HEX64 = /^[0-9a-f]{64}$/;

/** A first-seal file's digests when it is well formed and for `runDir`; else undefined. */
function parseFirstSeal(text: string, runDir: string): Map<string, string | null> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(raw) || Object.keys(raw).sort().join(",") !== "digests,runDir,schema")
    return undefined;
  if (raw.schema !== FIRST_SEAL_SCHEMA || raw.runDir !== runDir || !isPlainObject(raw.digests))
    return undefined;
  const digests = new Map<string, string | null>();
  for (const [file, digest] of Object.entries(raw.digests)) {
    if (digest !== null && !(typeof digest === "string" && HEX64.test(digest))) return undefined;
    digests.set(file, digest);
  }
  return digests;
}

class SealRefused extends Error {
  constructor(
    readonly problem: ReferenceProblem,
    /** The first seal's digests, when one was read: the refused seal carries those. */
    readonly first?: ReadonlyMap<string, string | null>,
  ) {
    super(problem.detail);
  }
}

const unreadable = (detail: string) => new SealRefused({ code: "FIXTURE_UNREADABLE", detail });

/**
 * Whether a symlink under `dir` (not followed) points at the store, inside it, or at a
 * directory that holds it, by its link text or by its real path. A worker writes only under
 * the run directory, so such a link is the one way its writes could reach the store.
 */
function linksIntoStore(dir: string, store: string): boolean {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      const targets = [resolve(dir, readlinkSync(path))];
      try {
        targets.push(realpathSync(path));
      } catch {
        // A dangling link: its text is still checked.
      }
      if (targets.some((target) => within(target, store) || within(store, target))) return true;
    } else if (stat.isDirectory() && linksIntoStore(path, store)) return true;
  }
  return false;
}

/**
 * Refuse a reference file that a write route outside this run directory can reach: one with
 * another hard link, or whose real path leaves the run directory. A missing file or one that
 * is not a regular file is left to the reader (its digest is then null).
 */
function checkReachable(runDir: string, realRunDir: string, file: string): void {
  const path = join(runDir, ...file.split("/"));
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (!stat.isFile()) return;
  if (stat.nlink !== 1)
    throw unreadable(`${file} has another hard link, so a write elsewhere reaches it`);
  if (!within(realpathSync(path), realRunDir))
    throw unreadable(`${file} resolves outside the run directory`);
}

/**
 * The run directory's first seal: written once, only by a run the operator marks as the
 * first (`firstRun`), never overwritten. Every other run's digests must match it file for
 * file. Throws `SealRefused` when they do not, when it is missing, or when it cannot be kept.
 */
function firstSeal(
  root: string,
  runId: string,
  store: string,
  now: ReadonlyMap<string, string | null>,
  firstRun: boolean,
): void {
  const runDir = join(root, runId);
  mkdirSync(runDir, { recursive: true });
  const realRunDir = realpathSync(runDir);
  // The marker goes first, before anything here can refuse, so a later `firstRun` on this run
  // directory is refused by mistake-proofing even when this run is refused.
  const marker = join(realRunDir, SEALED_MARKER);
  let markedBefore = true;
  try {
    lstatSync(marker);
  } catch {
    markedBefore = false;
  }
  if (!markedBefore)
    writeFileSync(marker, "used by myco plan run; see docs/planner/plan-run.md\n", {
      flag: "wx",
    });
  // A run that reads no reference evidence has nothing to tie to a first seal.
  if (!firstRun && now.size === 0) return;
  if (firstRun && markedBefore)
    throw unreadable("a first run was asked for on a run directory that was used before");

  mkdirSync(store, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(root);
  const realStore = realpathSync(store);
  for (const [a, b] of [
    [realStore, realRoot],
    [realRoot, realStore],
    [realStore, realRunDir],
    [realRunDir, realStore],
  ] as const)
    if (within(a, b)) throw unreadable("the seal store and the evidence root overlap");
  if (linksIntoStore(realRunDir, realStore))
    throw unreadable("a symlink in the run directory reaches the seal store");

  const record = join(realStore, `${createHash("sha256").update(realRunDir).digest("hex")}.json`);
  const compare = (text: string) => {
    const first = parseFirstSeal(text, realRunDir);
    if (first === undefined) throw unreadable("the run directory's first seal is not readable");
    for (const [file, digest] of now) {
      if (!first.has(file))
        throw unreadable(`${file} was not sealed by the run directory's first run`);
      if (first.get(file) !== digest)
        throw new SealRefused(
          {
            code: "FIXTURE_MISMATCH",
            detail: `${file} differs from the run directory's first seal`,
          },
          first,
        );
    }
  };
  let text: string | undefined;
  try {
    text = readFileSync(record, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT")
      throw unreadable("the run directory's first seal could not be read");
  }
  if (firstRun) {
    if (text !== undefined)
      throw unreadable("a first run was asked for and the run directory already has a first seal");
    writeOnce(record, realRunDir, now);
  } else {
    // Never sealed here: a first seal is asked for, never assumed.
    if (text === undefined)
      throw unreadable(
        "the run directory has no first seal in the seal store; only a run marked as the first run writes one",
      );
    compare(text);
  }
  // Last, so the first seal above is kept even for a run refused here.
  for (const file of now.keys()) checkReachable(runDir, realRunDir, file);
}

/** Write the first seal; if another run wrote it first, this run is refused. */
function writeOnce(
  record: string,
  realRunDir: string,
  now: ReadonlyMap<string, string | null>,
): void {
  const sealText = `${JSON.stringify({
    schema: FIRST_SEAL_SCHEMA,
    runDir: realRunDir,
    digests: Object.fromEntries([...now].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  })}\n`;
  try {
    writeFileSync(record, sealText, { flag: "wx", mode: 0o444 });
  } catch (error) {
    throw unreadable(
      (error as { code?: unknown }).code === "EEXIST"
        ? "another run wrote the run directory's first seal first"
        : "the run directory's first seal could not be written",
    );
  }
}

/**
 * Seal the run's reference files. Call it once the registry is built and before the worker
 * acts on any step. It reads every registered reference file's digest, then ties them to the
 * run directory's first seal in the seal store (`SealOptions.store`):
 *
 * - A run with `firstRun` writes the run directory's first seal (once, never overwritten). It
 *   is refused when the store already holds one for the run directory, or the run directory
 *   carries `SEALED_MARKER` from an earlier run.
 * - Every other run on the same run directory (the same real path of
 *   `<evidenceRoot>/<runId>`) must find every reference file in that first seal with the same
 *   digest. It never writes a first seal.
 *
 * Anything else makes the returned seal `refused`, and `planGate` then lets nothing in the
 * run end verified: a digest that differs from the first seal; a reference file the first
 * seal does not hold; a run without `firstRun` that finds no first seal (another or emptied
 * store, a renamed, copied or remounted root); a first seal that is not well formed or is for
 * another run directory; a reference file with another hard link, or whose real path leaves
 * the run directory; a store that overlaps the evidence root; a reader that does not read
 * `evidenceRoot`; or any failure to read or write the store. A run that registers no
 * reference file and is not a first run is not tied to a first seal.
 */
export async function sealReferences(
  tasks: TaskRegistry,
  reader: EvidenceReader,
  runId: string,
  options: SealOptions,
): Promise<ReferenceSeal> {
  const digests = new Map<string, string | null>();
  for (const task of tasks.values())
    for (const file of referenceFiles(task))
      if (!digests.has(file)) digests.set(file, await digestOf(reader, runId, file));
  let refused: ReferenceProblem | undefined;
  let sealed: ReadonlyMap<string, string | null> = digests;
  try {
    const root = resolve(options.evidenceRoot);
    if (!isSafeId(runId)) throw unreadable("the run id is not a safe id");
    if (reader.describe !== root) throw unreadable("the reader does not read the evidence root");
    firstSeal(
      root,
      runId,
      resolve(options.store ?? defaultSealStore()),
      digests,
      options.firstRun === true,
    );
  } catch (error) {
    refused =
      error instanceof SealRefused
        ? error.problem
        : {
            code: "FIXTURE_UNREADABLE",
            detail: "the run directory's first seal could not be kept",
          };
    if (error instanceof SealRefused && error.first !== undefined)
      sealed = new Map([...digests.keys()].map((file) => [file, error.first?.get(file) ?? null]));
  }
  const seal: ReferenceSeal =
    refused === undefined ? { runId, digests: sealed } : { runId, digests: sealed, refused };
  ISSUED.add(seal);
  return seal;
}

async function digestOf(
  reader: EvidenceReader,
  runId: string,
  file: string,
): Promise<string | null> {
  try {
    const got = await reader.read(runId, file);
    return got.ok ? createHash("sha256").update(got.bytes).digest("hex") : null;
  } catch {
    return null;
  }
}

export type ReferenceProblem = {
  /** `FIXTURE_MISMATCH`: the bytes changed. `FIXTURE_UNREADABLE`: no seal, or no bytes to compare. */
  readonly code: "FIXTURE_MISMATCH" | "FIXTURE_UNREADABLE";
  readonly detail: string;
};

/** Each of `task`'s reference files with its sealed digest, or why there is none to compare. */
function sealedDigests(
  task: GateTask,
  seal: ReferenceSeal | undefined,
  runId: string,
): ReferenceProblem | Array<readonly [file: string, digest: string]> {
  const files = referenceFiles(task);
  if (files.length === 0) return [];
  const ours = issued(seal);
  if (ours === undefined || ours.runId !== runId)
    return {
      code: "FIXTURE_UNREADABLE",
      detail: "the step reads reference evidence that was not sealed at registration",
    };
  const pairs: Array<readonly [string, string]> = [];
  for (const file of files) {
    const sealed = ours.digests.get(file);
    if (sealed === undefined || sealed === null)
      return { code: "FIXTURE_UNREADABLE", detail: `${file} could not be read when it was sealed` };
    pairs.push([file, sealed]);
  }
  return pairs;
}

/**
 * Whether the bytes the gate decided on are the sealed ones: for each of `task`'s reference
 * files, every `persisted-state` entry the gate's `result` records for it must carry the sealed
 * digest, and there must be one. This closes the gap between the gate's read and any later
 * check, so a file forged for the gate's read and restored afterwards is caught.
 */
export function gateReadProblem(
  task: GateTask,
  seal: ReferenceSeal | undefined,
  result: GateResult,
  runId: string,
): ReferenceProblem | undefined {
  const pairs = sealedDigests(task, seal, runId);
  if (!Array.isArray(pairs)) return pairs;
  for (const [file, sealed] of pairs) {
    const read = result.evidenceRefs.filter(
      (ref) => ref.kind === "persisted-state" && ref.runId === runId && ref.path === file,
    );
    if (read.length === 0)
      return {
        code: "FIXTURE_UNREADABLE",
        detail: `the gate's result does not show it read ${file}`,
      };
    if (read.some((ref) => ref.sha256 !== sealed))
      return {
        code: "FIXTURE_MISMATCH",
        detail: `${file} as the gate read it differs from the bytes sealed at registration`,
      };
  }
  return undefined;
}

/** Whether `task`'s reference files still hold the bytes sealed at registration (a fresh read). */
export async function referenceProblem(
  task: GateTask,
  seal: ReferenceSeal | undefined,
  reader: EvidenceReader,
  runId: string,
): Promise<ReferenceProblem | undefined> {
  const pairs = sealedDigests(task, seal, runId);
  if (!Array.isArray(pairs)) return pairs;
  for (const [file, sealed] of pairs) {
    const now = await digestOf(reader, runId, file);
    if (now !== sealed)
      return {
        code: now === null ? "FIXTURE_UNREADABLE" : "FIXTURE_MISMATCH",
        detail: `${file} changed after registration`,
      };
  }
  return undefined;
}

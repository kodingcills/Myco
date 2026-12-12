/**
 * An `UpstreamReader` over a committed snapshot of raw git objects, verified back to a pinned
 * commit id (R2 draft open item 4).
 *
 * The snapshot holds only git objects: the pinned commit, the trees on the path to each file it
 * serves, and those files' blobs, keyed by their SHA-1 object id. Every object is checked when it
 * is read: SHA-1 of `<type> <size>\0<bytes>` must equal the id the parent named, starting from the
 * pin's commit id itself. So a file served here has exactly the bytes it has at the pinned commit
 * upstream, without trusting whoever built the snapshot: a changed byte changes its blob id, which
 * then differs from the id its tree names, and so on up to the commit id, which is the pin.
 *
 * Fails closed (`SnapshotError`) on a malformed snapshot, a missing object, an object whose bytes
 * do not hash to its id, a path that is not in the tree, or a snapshot for a different commit.
 */
import { createHash } from "node:crypto";

export const GIT_SNAPSHOT_SCHEMA = "myco.upstream.git-snapshot/1";

export interface GitSnapshot {
  readonly schema: typeof GIT_SNAPSHOT_SCHEMA;
  readonly repo: string;
  readonly commit: string;
  /** Object id (40 hex) -> raw object content (no git header), base64. */
  readonly objects: Readonly<Record<string, string>>;
}

export class SnapshotError extends Error {}

type ObjectType = "commit" | "tree" | "blob";
const OID = /^[0-9a-f]{40}$/;

export const gitObjectId = (type: ObjectType, body: Uint8Array) =>
  createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");

interface TreeEntry {
  readonly mode: string;
  readonly name: string;
  readonly oid: string;
}

/** Parse a raw tree object: repeated `<mode> <name>\0<20-byte id>`. */
export function parseTree(body: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const text = new TextDecoder("utf-8", { fatal: true });
  let i = 0;
  while (i < body.length) {
    const sp = body.indexOf(0x20, i);
    const nul = body.indexOf(0x00, sp + 1);
    if (sp < 0 || nul < 0 || nul + 21 > body.length) throw new SnapshotError("MALFORMED_TREE");
    const mode = text.decode(body.subarray(i, sp));
    const name = text.decode(body.subarray(sp + 1, nul));
    const oid = Buffer.from(body.subarray(nul + 1, nul + 21)).toString("hex");
    entries.push({ mode, name, oid });
    i = nul + 21;
  }
  return entries;
}

/** Validate the snapshot's shape (not yet its hashes: those are checked on read). */
export function parseGitSnapshot(value: unknown): GitSnapshot {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new SnapshotError("SNAPSHOT_NOT_AN_OBJECT");
  const s = value as Record<string, unknown>;
  if (s.schema !== GIT_SNAPSHOT_SCHEMA) throw new SnapshotError("SNAPSHOT_SCHEMA");
  if (typeof s.repo !== "string" || s.repo === "") throw new SnapshotError("SNAPSHOT_REPO");
  if (typeof s.commit !== "string" || !OID.test(s.commit))
    throw new SnapshotError("SNAPSHOT_COMMIT");
  const objects = s.objects;
  if (objects === null || typeof objects !== "object" || Array.isArray(objects))
    throw new SnapshotError("SNAPSHOT_OBJECTS");
  const entries = Object.entries(objects as Record<string, unknown>);
  if (entries.length === 0) throw new SnapshotError("SNAPSHOT_EMPTY");
  for (const [oid, b64] of entries)
    if (!OID.test(oid) || typeof b64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64))
      throw new SnapshotError(`SNAPSHOT_OBJECT ${oid}`);
  return s as unknown as GitSnapshot;
}

export interface GitSnapshotReader {
  readFile(rel: string): Uint8Array;
  listDir(rel: string): string[];
  exists(rel: string): boolean;
  /** Ids of every object some read has verified so far. */
  readonly used: ReadonlySet<string>;
}

/**
 * A reader over `snapshot`, rooted at `pinCommit`. The snapshot must name the same commit and
 * repo; every object read is verified against the id its parent names.
 */
export function gitSnapshotReader(
  snapshot: GitSnapshot,
  pin: { readonly repo: string; readonly commit: string },
): GitSnapshotReader {
  if (snapshot.commit !== pin.commit) throw new SnapshotError("SNAPSHOT_WRONG_COMMIT");
  if (snapshot.repo !== pin.repo) throw new SnapshotError("SNAPSHOT_WRONG_REPO");
  const used = new Set<string>();
  const load = (oid: string, type: ObjectType): Uint8Array => {
    const b64 = snapshot.objects[oid];
    if (typeof b64 !== "string") throw new SnapshotError(`OBJECT_MISSING ${oid}`);
    const body = new Uint8Array(Buffer.from(b64, "base64"));
    if (gitObjectId(type, body) !== oid) throw new SnapshotError(`OBJECT_HASH_MISMATCH ${oid}`);
    used.add(oid);
    return body;
  };
  const commitBody = new TextDecoder("utf-8", { fatal: true }).decode(load(pin.commit, "commit"));
  const rootTree = /^tree ([0-9a-f]{40})\n/.exec(commitBody)?.[1];
  if (rootTree === undefined) throw new SnapshotError("MALFORMED_COMMIT");

  /** The tree entry at `rel` ("" is the root tree), or undefined if absent. */
  const resolve = (rel: string): TreeEntry | undefined => {
    let entry: TreeEntry = { mode: "40000", name: "", oid: rootTree };
    for (const part of rel.split("/").filter((p) => p !== "")) {
      if (entry.mode !== "40000") return undefined;
      const found = parseTree(load(entry.oid, "tree")).find((e) => e.name === part);
      if (found === undefined) return undefined;
      entry = found;
    }
    return entry;
  };
  const isFile = (e: TreeEntry | undefined) => e !== undefined && /^100(644|755)$/.test(e.mode);
  return {
    used,
    readFile(rel) {
      const e = resolve(rel);
      if (!isFile(e)) throw new SnapshotError(`NOT_A_FILE ${rel}`);
      return load((e as TreeEntry).oid, "blob");
    },
    listDir(rel) {
      const e = resolve(rel);
      if (e === undefined || e.mode !== "40000") throw new SnapshotError(`NOT_A_DIR ${rel}`);
      return parseTree(load(e.oid, "tree")).map((x) => x.name);
    },
    // Absence is proven too: the verified tree has no such entry. A tree object missing from the
    // snapshot throws (a broken snapshot), never reads as an absent file.
    exists: (rel) => isFile(resolve(rel)),
  };
}

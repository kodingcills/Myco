/**
 * Live watch view: a passive, incremental reader of the gate's decision log (the operator's
 * `--audit` JSONL file, one `GateResult` per line).
 *
 * Passive by construction: the file is opened read-only (`O_RDONLY | O_NOFOLLOW`, so a
 * symlink planted at the log path is refused), read from the last offset, and closed. This
 * module has no write, rename, truncate or chmod call, and never creates the file; a log that
 * does not exist yet simply has no records.
 *
 * The open is also `O_NONBLOCK` (verifier #715 round 1, N1): opening a FIFO planted at the log
 * path would otherwise block until a writer appeared, hanging `startWatchServer` (its first
 * poll is synchronous). It now opens at once, and anything that is not a regular file is
 * never read. `O_NONBLOCK` has no effect on reads of a regular file.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** One line longer than this is dropped as malformed (a GateResult is a few KB). */
export const MAX_LINE_BYTES = 1024 * 1024;
const CHUNK = 256 * 1024;

/** A streaming UTF-8 decoder (the global TextDecoder, so no new import); BOM kept as before. */
const newDecoder = () => new TextDecoder("utf-8", { ignoreBOM: true });

export class DecisionLogTail {
  private offset = 0;
  private pending = "";
  /** Carries a multi-byte UTF-8 character split across two chunks into the next one. */
  private decoder = newDecoder();
  private dropping = false;
  private readonly records: unknown[] = [];
  private malformed = 0;
  private present = false;
  /** Something opened at the path on the last poll, and it was a regular file (#824 nit 2). */
  private regular = false;

  constructor(private readonly path: string) {}

  /** Read whatever was appended since the last poll. Returns true when anything changed. */
  poll(): boolean {
    let fd: number;
    try {
      fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      const changed = this.present;
      this.present = false;
      this.regular = false;
      return changed;
    }
    let changed = !this.present;
    this.present = true;
    try {
      const stat = fstatSync(fd);
      if (this.regular !== stat.isFile()) changed = true;
      this.regular = stat.isFile();
      if (!stat.isFile()) return changed;
      if (stat.size < this.offset) {
        // Truncated or replaced: start over rather than show a mix of two logs.
        this.offset = 0;
        this.pending = "";
        this.decoder = newDecoder();
        this.dropping = false;
        this.records.length = 0;
        this.malformed = 0;
        changed = true;
      }
      const buffer = Buffer.alloc(CHUNK);
      while (this.offset < stat.size) {
        const want = Math.min(CHUNK, stat.size - this.offset);
        const got = readSync(fd, buffer, 0, want, this.offset);
        if (got <= 0) break;
        this.offset += got;
        if (this.take(this.decoder.decode(buffer.subarray(0, got), { stream: true })))
          changed = true;
      }
    } finally {
      closeSync(fd);
    }
    return changed;
  }

  private take(text: string): boolean {
    let changed = false;
    const parts = (this.pending + text).split("\n");
    this.pending = parts.pop() ?? "";
    for (const line of parts) {
      if (this.dropping) {
        // The tail of an over-long line.
        this.dropping = false;
        continue;
      }
      changed = true;
      this.accept(line);
    }
    if (Buffer.byteLength(this.pending) > MAX_LINE_BYTES) {
      this.pending = "";
      this.dropping = true;
      this.malformed += 1;
      changed = true;
    }
    return changed;
  }

  private accept(line: string): void {
    if (line.trim().length === 0) return;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      this.malformed += 1;
      return;
    }
    try {
      this.records.push(JSON.parse(line));
    } catch {
      this.malformed += 1;
    }
  }

  /**
   * Every complete record read so far, in log order (unvalidated: project before showing).
   * `present`: something opened at the path. `regular`: and it was a regular file, the only
   * kind ever read (a FIFO or a directory there is present but never a readable log).
   */
  snapshot(): {
    readonly present: boolean;
    readonly regular: boolean;
    readonly records: readonly unknown[];
    readonly malformed: number;
  } {
    return {
      present: this.present,
      regular: this.regular,
      records: [...this.records],
      malformed: this.malformed,
    };
  }
}

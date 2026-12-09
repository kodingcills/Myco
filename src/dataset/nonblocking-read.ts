/**
 * Track U: a container read that never blocks and reads only the file the caller's `lstat` saw
 * (#587 item 3).
 *
 * The same technique as `src/integrity/nonblocking-read.ts` (#541 R3-1), kept inside the dataset
 * module because the track U import boundary (`test/desktops/import-boundary.test.ts`) forbids
 * reaching `src/integrity/`; Track O did the same for the policy config (`src/policy/bounded-read.ts`).
 *
 * `validateContainer` lstats a container file and then reads it. Between the two, a path swapped
 * for a FIFO would make a plain `readFileSync` wait in `open()` for a writer forever, freezing the
 * whole process. So: open with `O_NONBLOCK | O_NOFOLLOW | O_NOCTTY` (a FIFO opens at once, a
 * symlink at the last component is refused, a tty never becomes the controlling terminal),
 * `fstat` the open fd (a regular file only, the same device and inode as the caller's `lstat`,
 * at most `maxBytes`), and read from that fd. Every refusal is immediate and carries a code. For
 * an unchanged regular file the bytes are exactly what `readFileSync` returns.
 */

import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from "node:fs";

/** Why a read was refused. `missing` covers every open or read error except a refused symlink. */
export type ContainerReadRefusal = "missing" | "not-regular" | "swapped" | "too-large";

export type ContainerRead =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly code: ContainerReadRefusal };

// O_NOFOLLOW, O_NONBLOCK and O_NOCTTY are undefined on Windows, where a FIFO cannot be planted at
// a path; the caller's `lstat` pre-check still refuses a symlink there.
const FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOCTTY ?? 0);

export function readContainerFile(path: string, maxBytes: number, expect: Stats): ContainerRead {
  let fd: number;
  try {
    fd = openSync(path, FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, code: code === "ELOOP" ? "not-regular" : "missing" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: "not-regular" };
    if (stat.ino !== expect.ino || stat.dev !== expect.dev) return { ok: false, code: "swapped" };
    if (stat.size > maxBytes) return { ok: false, code: "too-large" };
    const buf = Buffer.alloc(stat.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { ok: true, bytes: off === buf.length ? buf : buf.subarray(0, off) };
  } catch {
    return { ok: false, code: "missing" };
  } finally {
    closeSync(fd);
  }
}

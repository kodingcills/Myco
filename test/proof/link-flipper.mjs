/**
 * A real concurrent flipper for the #851 race tests (`safe-out-flipper.test.ts`,
 * `from-pilot.test.ts`): a separate process that changes the entry at `link` in a tight loop
 * while the test process runs the proof CLI. Local files only, no network.
 *
 *   node link-flipper.mjs <link> <mode> <a> <b> <stopFile> [dwellMs]
 *
 * Each state is held for a random time in [0, dwellMs] milliseconds (default 0: flip as fast as
 * possible). A dwell lets a slow reader see one state for a whole read, then another for the
 * write, which is the interleaving a path re-resolved at each check cannot see.
 *
 * Modes (`a` is always a symlink target; each change is one atomic rename onto `link`):
 *   absent    link -> a, then no entry;
 *   elsewhere link -> a, then link -> b;
 *   file      link -> a, then a plain file with the bytes of `b`;
 *   dir       link -> a, then the real directory `b` itself, renamed into place (so it keeps its
 *             device and inode) and renamed back to `b` before the next link (#1005 B6). A
 *             rename cannot replace a link with a directory, so each change passes through no
 *             entry for a moment.
 *
 * Prints `ready` once the first flip is done, and `flips <n>` when `stopFile` appears (checked
 * every 64 flips) or after 60 s, whichever is first; then exits 0.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";

const [link, mode, a, b, stopFile, dwellArg] = process.argv.slice(2);
if (stopFile === undefined || !["absent", "elsewhere", "file", "dir"].includes(mode)) {
  process.stderr.write("usage: link-flipper.mjs <link> absent|elsewhere|file|dir <a> <b> <stop>\n");
  process.exit(2);
}
const dwellMs = Number(dwellArg ?? "0");
const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Hold the current state for a random time in [0, dwellMs] ms. */
function dwell() {
  if (dwellMs > 0) Atomics.wait(sleeper, 0, 0, Math.random() * dwellMs);
}
const tmpLink = `${link}.flip-link`;
const tmpFile = `${link}.flip-file`;
const deadline = Date.now() + 60_000;

/** Whether the entry at `link` is a real directory (the `dir` mode's second state). */
function isDir() {
  try {
    return lstatSync(link).isDirectory();
  } catch {
    return false;
  }
}

/** Put a symlink to `target` at `link`, atomically (in `dir` mode, `b` is moved back first). */
function toLink(target) {
  if (mode === "dir" && isDir()) renameSync(link, b);
  rmSync(tmpLink, { force: true });
  symlinkSync(target, tmpLink);
  renameSync(tmpLink, link);
}

/** The second state of the mode. */
function toOther() {
  if (mode === "absent") {
    try {
      unlinkSync(link);
    } catch {
      // Already gone.
    }
  } else if (mode === "elsewhere") toLink(b);
  else if (mode === "dir") {
    unlinkSync(link);
    renameSync(b, link);
  } else {
    copyFileSync(b, tmpFile);
    renameSync(tmpFile, link);
  }
}

let flips = 0;
toLink(a);
toOther();
flips += 2;
process.stdout.write("ready\n");
for (;;) {
  toLink(a);
  dwell();
  toOther();
  dwell();
  flips += 2;
  if (flips % 64 === 0 && (existsSync(stopFile) || Date.now() > deadline)) break;
}
// Leave the link in place, pointing at `a`, so the test can inspect a settled state.
toLink(a);
process.stdout.write(`flips ${flips}\n`);

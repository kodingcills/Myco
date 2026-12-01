/**
 * Child process for the container FIFO tests (#559 round 3, V7; #587 items 2 and 3). Reading a
 * FIFO blocks synchronously, which no in-process test timeout can interrupt, so the tests run
 * `validateContainer` here and the parent kills this process if it does not answer in time
 * (the same pattern as test/gate/fifo-child.ts).
 *
 * The PARENT owns the work directory (#587 item 2): it creates it, passes it here, and removes it
 * after this process exits or is killed. A killed child never runs a `finally`, so a directory it
 * made itself would be left behind. This process creates nothing outside that directory.
 *
 *   tsx test/dataset/fifo-child.ts <work-dir> <mode> <records.jsonl|manifest.json>
 *
 * Modes:
 *  - `planted`: the file is replaced by a FIFO before validating (V7).
 *  - `swap-fifo`: the file is a regular file when `validateContainer` lstats it, and is swapped
 *    for a FIFO right after that lstat, before the read (#587 item 3, the lstat-to-read window).
 *  - `swap-file`: the same window, swapped for a regular file with the same bytes (another inode).
 *  - `swap-symlink`: the same window, swapped for a symlink to the moved-aside original, so the
 *    symlink's target is the very inode the lstat saw (#988 item 1): only `O_NOFOLLOW` refuses it.
 *  - `hold`: export, then block (bounded) without validating, so the parent's kill can be tested.
 */
import { execFileSync } from "node:child_process";
import fs, { copyFileSync, existsSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { candidate } from "./identity-fixture.ts";

const [dir0, mode, name] = process.argv.slice(2);
if (
  dir0 === undefined ||
  !existsSync(dir0) ||
  (mode !== "planted" &&
    mode !== "swap-fifo" &&
    mode !== "swap-file" &&
    mode !== "swap-symlink" &&
    mode !== "hold") ||
  (name !== "records.jsonl" && name !== "manifest.json")
) {
  process.stderr.write(
    "usage: fifo-child.ts <work-dir> <planted|swap-fifo|swap-file|swap-symlink|hold> <records.jsonl|manifest.json>\n",
  );
  process.exit(2);
}
const NOBODY = { identity: { user: "nobody-u", host: "nohost-u" } };
const dir = join(dir0, "ds");
const target = join(dir, name);
/** The swap fires only during validation, never while the container is being exported. */
let armed = false;

if (mode === "swap-fifo" || mode === "swap-file" || mode === "swap-symlink") {
  // Patch lstat BEFORE the exporter module is loaded, so its named import sees the patch: the
  // first lstat of the target returns the regular file's stat, then the path is swapped.
  const realLstat = fs.lstatSync;
  let swapped = false;
  const patched = ((p: fs.PathLike, ...rest: unknown[]) => {
    const st = (realLstat as (...a: unknown[]) => unknown)(p, ...rest);
    if (armed && !swapped && String(p) === target) {
      swapped = true;
      const aside = join(dir0, "moved-aside");
      renameSync(target, aside);
      // swap-fifo: a FIFO (a plain read would block forever). swap-file: a regular file with
      // the same bytes but another inode (a plain read would accept it). swap-symlink: a symlink
      // to the original, the same inode (an open that follows it passes the dev/ino check).
      if (mode === "swap-fifo") execFileSync("mkfifo", [target]);
      else if (mode === "swap-symlink") symlinkSync(aside, target);
      else copyFileSync(aside, target);
    }
    return st;
  }) as typeof fs.lstatSync;
  Object.assign(fs, { lstatSync: patched });
  syncBuiltinESMExports();
}

const { exportDataset, validateContainer } = await import("../../src/dataset/export.ts");
exportDataset([candidate()], { outDir: dir, hygiene: NOBODY });
if (mode === "hold") {
  process.stdout.write("exported\n");
  // Block this thread (bounded at 60 s), as a read stuck on a FIFO would.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  process.exit(3);
}
if (mode === "planted") {
  unlinkSync(target);
  execFileSync("mkfifo", [target]);
}
armed = true;
process.stdout.write(`${JSON.stringify(validateContainer(dir, NOBODY))}\n`);

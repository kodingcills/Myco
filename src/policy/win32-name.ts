/**
 * How a Windows guest names a file (#1224 slice 5b-1, round 2, B1).
 *
 * A live plan step acts on the C1 Windows guest, where a host path segment is not always the
 * file it says. Win32 path normalisation strips a segment's trailing dots and spaces, so
 * `fixture.csv.` and `data./fixture.csv` are the files `fixture.csv` and `data\fixture.csv`.
 * A reserved device name (`NUL`, `CON`, `COM1.csv`) is a device, not a file. Letter case does
 * not tell two files apart. Two helpers, one per use:
 *
 * - `win32SegmentProblem` says why a segment is not a plain guest file name: the guest folder
 *   refuses such a segment before the guest opens (`c1GuestPath`, and `myco plan run` before
 *   approval).
 * - `win32PathKey` folds a path to what the guest would open, for comparing two paths: the
 *   policy's working copy against the original document (`planDesktopFacts`), and one step's
 *   state file against another step's sealed fixture.
 */

/**
 * Reserved device names, matched on the part before the first dot with trailing spaces
 * stripped, in any letter case. `COM0`, `LPT0` and the superscript digits are included: some
 * Windows versions treat them as devices too, so refusing them fails closed.
 */
const DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i;

/** Characters Win32 does not keep in a file name, or reads as a stream or a path separator. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused.
const RESERVED_CHAR = /[<>:"/\\|?*\u0000-\u001f]/;

/** An 8.3 short-name alias (`FIXTUR~1.CSV`): it can name a file whose long name differs. */
const SHORT_NAME = /~[0-9]/;

/**
 * Why `segment` is not a plain Windows file name that names exactly itself, or undefined when
 * it is. Fails closed: anything that is not a string, is empty, is `.` or `..`, ends in a dot
 * or a space (Win32 strips them), holds a reserved character or a short-name alias, or names a
 * device (with or without an extension) is refused.
 */
export function win32SegmentProblem(segment: unknown): string | undefined {
  if (typeof segment !== "string" || segment.length === 0) return "an empty path segment";
  if (segment === "." || segment === "..") return "a relative path segment";
  if (/[. ]$/.test(segment)) return "a segment ending in a dot or a space, which Win32 strips";
  if (RESERVED_CHAR.test(segment)) return "a segment holding a character Win32 does not keep";
  if (SHORT_NAME.test(segment)) return "a segment that looks like an 8.3 short name";
  const base = (segment.split(".")[0] ?? "").replace(/ +$/, "");
  if (DEVICE.test(base)) return "a segment naming a Windows device";
  return undefined;
}

/**
 * `path` as the guest would open it, for comparison only: split on `/` and `\`, each segment
 * without its trailing dots and spaces, in lower case. Two paths with one key are one file on
 * the guest. It only ever makes more paths equal, so a comparison built on it refuses more,
 * never less.
 */
export function win32PathKey(path: string): string {
  return path
    .split(/[\\/]/)
    .map((segment) => segment.replace(/[. ]+$/, ""))
    .join("/")
    .toLowerCase();
}

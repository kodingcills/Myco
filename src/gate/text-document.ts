/**
 * The gate's own plain-text and CSV reader (R2 vocabulary, #1411): the persisted-state reader
 * for tasks whose output is a text file or a CSV file. The instruction specs judge what it
 * returns (`osworld-vocabulary.ts`: the `text` and `csv` readers).
 *
 * Fail closed. The reader refuses (a `TextError`, code only; the family answers `uncertain`
 * STATE_CORRUPT) anything it could read wrong:
 *  - a file over the gate's state-file cap (16 MiB, the cap of the Writer and Impress readers);
 *  - an empty file (nothing to judge, and a truncated save looks the same);
 *  - bytes that are not UTF-8 (a workbook, a zip, a Latin-1 file);
 *  - a control character other than tab, line feed and carriage return (binary content: a C0
 *    or C1 control, or DEL), a Unicode line or paragraph separator (U+2028, U+2029), and a
 *    carriage return not followed by a line feed (an old Mac line end): the line count would
 *    be ambiguous.
 * One leading UTF-8 byte-order mark is dropped; nothing else is changed. Whitespace, case and
 * line ends are kept exactly as saved.
 *
 * CSV is parsed per check, with the delimiter and the quoting the check states
 * (`parseCsv`). A record the stated dialect cannot read (a quote inside an unquoted field under
 * RFC 4180, text after a closing quote, a quoted field the file ends inside) is `malformed`,
 * never a guess.
 *
 * Independence: gate code only. It reads the persisted file and nothing else.
 */
import { OOXML_LIMITS } from "./ooxml-package.ts";

/** The largest text file the reader reads: the gate's state-file cap (the OOXML readers' file cap). */
export const TEXT_MAX_BYTES = OOXML_LIMITS.maxFileBytes;

export type TextErrorCode =
  | "TEXT_TOO_LARGE"
  | "TEXT_EMPTY"
  | "TEXT_NOT_UTF8"
  | "TEXT_CONTROL_CHARACTER"
  | "TEXT_BARE_CR";

export class TextError extends Error {
  override readonly name = "TextError";
  constructor(readonly code: TextErrorCode) {
    super(code);
  }
}

export interface TextDocument {
  /** The file's text, exactly as saved (a leading byte-order mark dropped). */
  readonly text: string;
}

// C0 controls other than tab (09), line feed (0A) and carriage return (0D), DEL, the C1
// controls (80-9F, NEL among them), and the Unicode line and paragraph separators (2028, 2029):
// some tools end a line at NEL, 2028 or 2029, `textLines` does not, so the line count would be
// ambiguous (#1415 round 1, note 3).
// biome-ignore lint/suspicious/noControlCharactersInRegex: the reader refuses exactly these.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

/** Read a saved text file. Throws `TextError` (a code only) on anything it refuses. */
export function readTextDocument(bytes: Uint8Array): TextDocument {
  if (bytes.length > TEXT_MAX_BYTES) throw new TextError("TEXT_TOO_LARGE");
  let text: string;
  try {
    // `ignoreBOM: false` drops one leading byte-order mark.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new TextError("TEXT_NOT_UTF8");
  }
  if (text.length === 0) throw new TextError("TEXT_EMPTY");
  if (CONTROL.test(text)) throw new TextError("TEXT_CONTROL_CHARACTER");
  if (/\r(?!\n)/.test(text)) throw new TextError("TEXT_BARE_CR");
  return { text };
}

/**
 * The file's lines: split at each `\n` or `\r\n`; a line end after the last line does not
 * start another (empty) line. Line ends are not part of a line.
 */
export function textLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export const CSV_DELIMITERS = [",", ";", "\t", "|"] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];
/**
 * `rfc4180`: a field may be quoted with `"`; inside quotes `""` is one quote, and the
 * delimiter and line ends are text. A quote anywhere else is malformed.
 * `none`: no quoting; a `"` is an ordinary character.
 */
export const CSV_QUOTINGS = ["rfc4180", "none"] as const;
export type CsvQuoting = (typeof CSV_QUOTINGS)[number];

export interface CsvDialect {
  readonly delimiter: CsvDelimiter;
  readonly quoting: CsvQuoting;
}

/**
 * Parse CSV text into records of fields under exactly the stated dialect. Records end at
 * `\n` or `\r\n`; a line end after the last record does not start another. Returns
 * `malformed` when the text is not CSV in that dialect.
 */
export function parseCsv(text: string, dialect: CsvDialect): string[][] | "malformed" {
  const { delimiter, quoting } = dialect;
  if (quoting === "none") return textLines(text).map((line) => line.split(delimiter));
  const records: string[][] = [];
  let record: string[] = [];
  let i = 0;
  const n = text.length;
  for (;;) {
    // One field, starting at i.
    let field = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        if (i >= n) return "malformed"; // the file ends inside a quoted field
        const ch = text[i] as string;
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        field += ch;
        i++;
      }
      // After the closing quote: a delimiter, a line end, or the end of the text.
      if (i < n && text[i] !== delimiter && text[i] !== "\n" && !text.startsWith("\r\n", i))
        return "malformed";
    } else {
      while (i < n && text[i] !== delimiter && text[i] !== "\n" && !text.startsWith("\r\n", i)) {
        if (text[i] === '"' || text[i] === "\r") return "malformed";
        field += text[i];
        i++;
      }
    }
    record.push(field);
    if (i >= n) {
      records.push(record);
      return records;
    }
    if (text[i] === delimiter) {
      i++;
      continue;
    }
    // A line end.
    i += text[i] === "\r" ? 2 : 1;
    records.push(record);
    record = [];
    if (i >= n) return records;
  }
}

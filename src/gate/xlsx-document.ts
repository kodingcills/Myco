/**
 * The gate's own `.xlsx` reader (TIF-274 prerequisite; outer-loop ruling 08:38Z, option (a)).
 *
 * Every fc-v1 task specifies `persistedFormat: "xlsx"`, so the gate must decide a trial from
 * the saved workbook itself, on the same whole-document rule and the SAME cell model as the
 * CSV path (`calc-document.ts`): non-empty cells by A1 ref, each as the fixture's own text.
 * This module turns workbook bytes into that model; `calc-document.ts` compares it.
 *
 * Independence: this is gate code. It imports nothing from `src/benchmark/grade/` (the
 * independent grader, which has its own zip and sheet readers), and the grader imports
 * nothing from here. Both directions are pinned by `test/gate/xlsx-independence.test.ts`.
 * The two readers differ on purpose in code (own zip walk, own XML tokenizer, own date
 * arithmetic) so a bug in one is not silently the other's.
 *
 * Hardening (all failures are an `XlsxError` carrying a CODE only, never a path or a value;
 * the family turns it into `uncertain` STATE_CORRUPT):
 *  - input size and zip entry count are checked before anything is inflated;
 *  - every entry's declared sizes are checked (per-entry cap, compression-ratio cap,
 *    total-uncompressed cap) for ALL entries before ANY entry is inflated; inflation is then
 *    bounded by the declared size (`maxOutputLength`) and checked against it and the CRC;
 *  - entry names are a strict allowlist: no absolute path, backslash, `.`/`..` segment,
 *    empty segment or non-ASCII; duplicates (case-insensitive) are refused; relationship
 *    targets that climb above the package root are refused;
 *  - encrypted entries, ZIP64, multi-disk archives, overlapping entries, an EOCD comment,
 *    and any byte no local header, entry data, data descriptor, central directory or EOCD
 *    covers (leading, trailing or between entries) are refused;
 *  - no external links (`xl/externalLinks/`, any `TargetMode="External"` relationship), no
 *    macros (`vbaProject.bin`, macro-enabled content types, macro sheets, ActiveX), no
 *    embedded objects; the workbook part's content type must be the plain SpreadsheetML
 *    workbook type;
 *  - XML: UTF-8 only, no DTD or entity declarations, no CDATA, no processing instructions,
 *    strict entity references, XML 1.0 characters only, well-formed nesting.
 *
 *  - the element tree of every pinned part is pinned to LibreOffice's (xlsx-tree.ts): every
 *    element at a path LibreOffice writes, singletons once, nothing inside a leaf; docProps
 *    and the theme hold no element name either reader reads;
 *
 *  - XML namespaces are resolved in scope (Namespaces in XML 1.0): a part's root and its
 *    elements are matched by namespace URI and local name, whatever prefix the writer chose
 *    and wherever it declared it (openpyxl declares `xmlns:r` on each `<sheet>`); an unbound
 *    prefix or a duplicate expanded attribute name is XLSX_XML_MALFORMED.
 *
 * Formulas are NEVER evaluated. A formula cell is a formula marker (the formula text and its
 * cached value), which equals no literal cell: a formula where the pristine fixture holds a
 * literal, in the target or in any other cell, is refuted, never verified on its cached
 * value (round 2, D2; the independent grader fails it too). A formula with no cached value
 * is `uncertain` (XLSX_FORMULA_UNCACHED).
 *
 * The cell model (parity with the CSV path). A cell becomes the text the fixture CSV holds
 * for the same content, and a number becomes that text only when the stored value is
 * EXACTLY the value the text denotes:
 *  - shared, inline and formula-string cells: their text, exactly (no trimming, no
 *    `_xHHHH_` unescaping); an empty string is an empty cell, as in CSV;
 *  - a number in a General (or text `@`) format: its shortest round-trip decimal ("451");
 *  - a number in a fixed format (`0`, `#,##0.00`, optionally `$`-prefixed): `$` if the
 *    format carries the dollar sign, then the value with the format's decimals ("$45678.90"),
 *    provided the value is exact at that many decimals; thousands grouping is display only
 *    and is not rendered (the fixture has none);
 *  - a number in a date format: the ISO day "YYYY-MM-DD" (1900 or 1904 date system). A
 *    serial past 9999-12-31 is the impossible-date marker, which equals no expected cell:
 *    refuted (R1's impossible-date rule, as an impossible date written as text is refuted
 *    on the CSV path). A serial with a time of day is not a date and is refuted the same
 *    way. A serial in an ambiguous range (every 1900 serial up to 60, the phantom
 *    1900-02-29 included; every negative 1904 serial: `isAmbiguousSerial`) is never
 *    converted to a day (lead ruling 2 on #961): it is the ambiguous-date marker with the
 *    date system and the raw serial, equal only to that serial in that system;
 *  - booleans, error values, numbers whose format the gate does not render (percent,
 *    scientific, fractions, times, literal text, another currency) and numbers not exact
 *    at their format's decimals become markers that equal no expected cell: refuted.
 *    (The independent grader never matches a boolean or an error either.)
 * Markers start with U+0000 followed by a line feed. Neither can occur in a cell the gate
 * expects: XML 1.0 cannot carry U+0000, and the CSV path splits rows on line feeds.
 *
 * Stored kind (verdict 7205644970, D3 VA-VD). Rendering a number to text loses that it was a
 * number, and the independent grader compares a stored number by its column's type: it
 * matches only an integer column (digits, not date-styled), a date column (an ISO day,
 * date-styled) or a currency column (`$` amount, not date-styled), never a text or key
 * column. So the reader also returns, for every literal number cell, the column types its
 * rendered text can stand for (`numberDomain`, `XlsxDocument.numbers`), and the comparison
 * is column-type-aware (#581: `judgeNumbers` in calc-document.ts): a number cell in a column
 * of any other type is a mismatch of that cell, refuted; one under a header the schema does
 * not know is refused (XLSX_NUMBER_DOMAIN). Re-derived here from the grader's documented
 * semantics, never imported.
 * A date-styled 1904 serial 0 is the real day 1904-01-01, which the grader denies: the
 * reader lists it (`isUngradedDate`, `XlsxDocument.ungradedDates`) and the family refuses
 * it (XLSX_DATE_DOMAIN), never refutes it as no day.
 *
 * Sheets: `readXlsxDocument` returns the first worksheet's cells and the number of sheets in
 * the workbook. The fixture is one sheet; the family refutes any other sheet set
 * (SHEET_SET_MISMATCH).
 *
 * Selecting a sheet (#1192 slice 1, opt-in): `readXlsxSheet` reads one named or indexed
 * worksheet instead, through the same package checks (every part, every worksheet included,
 * is parsed, pre-scanned and tree-pinned whichever sheet is read). No R1 spec calls it, and
 * `readXlsxDocument` is unchanged. It fails closed with a typed code (`SheetSelectCode`):
 *  - the workbook holds more than `MAX_SELECTABLE_SHEETS` sheets: XLSX_SHEET_COUNT_BOUND,
 *    checked before any name or index is resolved;
 *  - a malformed selector (an empty or over-long name, an index that is not a non-negative
 *    integer): XLSX_SHEET_SELECTOR;
 *  - an index past the last `<sheet>`: XLSX_SHEET_INDEX_RANGE. The index is the 0-based
 *    position in the workbook's `<sheets>` list (tab order), hidden sheets counted, as
 *    LibreOffice and Excel number them;
 *  - a name is matched exactly (code points as stored, after XML unescaping). Sheet names are
 *    case-insensitive in both Calc and Excel, so if more than one sheet's name folds (NFC,
 *    lower case) to the selector's: XLSX_SHEET_NAME_AMBIGUOUS, even when one of them matches
 *    exactly. No exact match: XLSX_SHEET_NOT_FOUND (a case-only match is not a match);
 *  - the selected sheet is `hidden` or `veryHidden`: XLSX_SHEET_HIDDEN. An instruction that
 *    names a sheet means one the user can see; a value stashed in a hidden sheet is never
 *    read as the result. A `state` other than `visible`, `hidden` or `veryHidden` on the
 *    selected sheet is the same refusal. (The default first-sheet read does not look at
 *    `state`, as before.)
 */
import { crc32, inflateRawSync } from "node:zlib";
import { cellRef } from "../core/filepersist.ts";
import {
  CUSTOM_XML_ITEM_PART,
  CUSTOM_XML_PROPS_PART,
  CUSTOM_XML_RELS_PART,
  checkPartNames,
  checkRelationships,
  DRAWING_PART,
  DRAWING_RELS_PART,
  type PartsCode,
  type RawRelationship,
  SHEET_PART,
  SHEET_RELS_PART,
} from "./xlsx-parts.ts";
import {
  type ContentPartKind,
  contentKindOf,
  type PrescanCode,
  prescanXmlPart,
} from "./xlsx-prescan.ts";
import { checkTree, checkUnpinnedTree, type TreeCode } from "./xlsx-tree.ts";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Caps, all checked before any entry is inflated. A LibreOffice-saved 200-row fixture is
 * about 10 KiB on disk, about a dozen entries, and well under 100 KiB inflated; each cap
 * leaves two to three orders of magnitude of headroom while bounding memory.
 */
export const XLSX_LIMITS = {
  /** Bytes of the workbook file itself (the evidence reader's own cap is 16 MiB). */
  maxFileBytes: 8 * 1024 * 1024,
  /** Zip entries (LibreOffice writes 9-12, Excel 10-15). */
  maxEntries: 64,
  /** Declared uncompressed bytes of one entry. */
  maxEntryBytes: 8 * 1024 * 1024,
  /** Declared uncompressed bytes of all entries together. */
  maxTotalBytes: 16 * 1024 * 1024,
  /**
   * Largest uncompressed:compressed ratio for an entry larger than `ratioGraceBytes`.
   * Office XML deflates 5-20x; 100x is Apache POI's default zip-bomb threshold.
   */
  maxRatio: 100,
  /** Entries up to this declared size skip the ratio check (they cannot amount to a bomb). */
  ratioGraceBytes: 256 * 1024,
  /** XML element nesting depth. SpreadsheetML needs fewer than 10. */
  maxXmlDepth: 64,
} as const;

/** The zip caps `readZipEntries` checks (the XML depth cap is the XML reader's). */
export type ZipLimits = Readonly<
  Record<
    | "maxFileBytes"
    | "maxEntries"
    | "maxEntryBytes"
    | "maxTotalBytes"
    | "maxRatio"
    | "ratioGraceBytes",
    number
  >
>;

/** Why a workbook was refused. Agent-facing: codes only. */
export type XlsxErrorCode =
  | "XLSX_TOO_LARGE"
  | "XLSX_NOT_ZIP"
  | "XLSX_ZIP_MALFORMED"
  | "XLSX_ZIP64"
  | "XLSX_TOO_MANY_ENTRIES"
  | "XLSX_ENTRY_TOO_LARGE"
  | "XLSX_TOTAL_TOO_LARGE"
  | "XLSX_RATIO_EXCEEDED"
  | "XLSX_UNSAFE_ENTRY_NAME"
  | "XLSX_DUPLICATE_ENTRY"
  | "XLSX_ENCRYPTED"
  | "XLSX_UNSUPPORTED_METHOD"
  | "XLSX_INFLATE_FAILED"
  | "XLSX_CRC_MISMATCH"
  | "XLSX_NOT_WORKBOOK"
  | "XLSX_CONTENT_TYPE"
  | "XLSX_MACROS"
  | "XLSX_EXTERNAL_LINK"
  | "XLSX_EMBEDDED_OBJECT"
  | "XLSX_UNSAFE_PART"
  | "XLSX_DTD"
  | "XLSX_XML_MALFORMED"
  | "XLSX_XML_UNSUPPORTED"
  | "XLSX_CELL_MALFORMED"
  | "XLSX_FORMULA_UNCACHED"
  | "XLSX_STYLE_MALFORMED"
  | "XLSX_NUMFMT_UNSUPPORTED"
  | SheetSelectCode
  | PrescanCode
  | PartsCode
  | TreeCode;

export class XlsxError extends Error {
  override readonly name = "XlsxError";
  constructor(readonly code: XlsxErrorCode) {
    super(code);
  }
}

function fail(code: XlsxErrorCode): never {
  throw new XlsxError(code);
}

// ---------------------------------------------------------------------------
// Zip container
// ---------------------------------------------------------------------------

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const DESCRIPTOR_SIG = 0x08074b50;

/** True when `bytes` start like a zip archive (local header, or an empty archive's EOCD). */
export function looksLikeZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

/** A path segment: ASCII letters, digits and `_ . - [ ]` (for `[Content_Types].xml`). */
const NAME_SEGMENT = /^[A-Za-z0-9_.[\]-]+$/;

/** Is `name` a safe zip entry / part name (relative, no traversal, strict alphabet)? */
export function isSafeEntryName(name: string): boolean {
  if (name === "" || name.length > 255) return false;
  const segments = name.split("/");
  return segments.every((s) => NAME_SEGMENT.test(s) && s !== "." && s !== "..");
}

interface CentralEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly dataStart: number;
  readonly spanStart: number;
  readonly spanEnd: number;
}

/**
 * Read every entry of the archive. All structural checks and all size caps run over the
 * whole central directory first; only then is anything inflated. `limits` defaults to the
 * workbook caps; the Writer and Impress readers (#1184) pass their own, with every check the
 * same.
 */
export function readZipEntries(
  bytes: Uint8Array,
  limits: ZipLimits = XLSX_LIMITS,
): Map<string, Uint8Array> {
  if (bytes.length > limits.maxFileBytes) fail("XLSX_TOO_LARGE");
  if (bytes.length < 22 || !looksLikeZip(bytes)) fail("XLSX_NOT_ZIP");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) =>
    at >= 0 && at + 2 <= bytes.length ? view.getUint16(at, true) : fail("XLSX_ZIP_MALFORMED");
  const u32 = (at: number) =>
    at >= 0 && at + 4 <= bytes.length ? view.getUint32(at, true) : fail("XLSX_ZIP_MALFORMED");

  // End of central directory: exactly the last 22 bytes, with NO comment (LibreOffice writes
  // none). A comment is where a second, decoy archive can hide: a reader that scans back for
  // the last `PK\x05\x06` (the independent grader does) would take the decoy's directory
  // (round 1 of the gate-integrity PR, V6). Trailing junk is refused the same way.
  const eocd = bytes.length - 22;
  if (u32(eocd) !== EOCD_SIG || u16(eocd + 20) !== 0) fail("XLSX_ZIP_MALFORMED");
  if (eocd >= 20 && u32(eocd - 20) === ZIP64_LOCATOR_SIG) fail("XLSX_ZIP64");
  const disk = u16(eocd + 4);
  const cdDisk = u16(eocd + 6);
  const onDisk = u16(eocd + 8);
  const total = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) fail("XLSX_ZIP64");
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) fail("XLSX_ZIP_MALFORMED");
  // Entry count, before any entry is parsed.
  if (total > limits.maxEntries) fail("XLSX_TOO_MANY_ENTRIES");
  if (cdOffset + cdSize !== eocd) fail("XLSX_ZIP_MALFORMED");

  const entries: CentralEntry[] = [];
  const seen = new Set<string>();
  let declaredTotal = 0;
  let at = cdOffset;
  for (let n = 0; n < total; n++) {
    if (u32(at) !== CENTRAL_SIG) fail("XLSX_ZIP_MALFORMED");
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const crc = u32(at + 16);
    const compressedSize = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const extraLength = u16(at + 30);
    const commentLength = u16(at + 32);
    const diskStart = u16(at + 34);
    const localOffset = u32(at + 42);
    if (at + 46 + nameLength > eocd) fail("XLSX_ZIP_MALFORMED");
    const nameBytes = bytes.subarray(at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (at > eocd) fail("XLSX_ZIP_MALFORMED");

    // Bit 0: encrypted; bit 6: strong encryption; bit 13: masked central directory.
    // Method 99 is WinZip AES.
    if (flags & 0x2041 || method === 99) fail("XLSX_ENCRYPTED");
    if (method !== 0 && method !== 8) fail("XLSX_UNSUPPORTED_METHOD");
    if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff)
      fail("XLSX_ZIP64");
    if (diskStart !== 0) fail("XLSX_ZIP_MALFORMED");
    let name = "";
    for (const b of nameBytes) {
      if (b < 0x21 || b > 0x7e) fail("XLSX_UNSAFE_ENTRY_NAME");
      name += String.fromCharCode(b);
    }
    if (!isSafeEntryName(name)) fail("XLSX_UNSAFE_ENTRY_NAME");
    const folded = name.toLowerCase();
    if (seen.has(folded)) fail("XLSX_DUPLICATE_ENTRY");
    seen.add(folded);

    // Size caps on the declared sizes, before inflating anything.
    if (size > limits.maxEntryBytes) fail("XLSX_ENTRY_TOO_LARGE");
    if (method === 0 && compressedSize !== size) fail("XLSX_ZIP_MALFORMED");
    if (size > limits.ratioGraceBytes && size > compressedSize * limits.maxRatio)
      fail("XLSX_RATIO_EXCEEDED");
    declaredTotal += size;
    if (declaredTotal > limits.maxTotalBytes) fail("XLSX_TOTAL_TOO_LARGE");

    // The local header must agree with the central one.
    if (u32(localOffset) !== LOCAL_SIG) fail("XLSX_ZIP_MALFORMED");
    const localFlags = u16(localOffset + 6);
    if (localFlags & 0x41) fail("XLSX_ENCRYPTED");
    if ((localFlags & 0x8) !== (flags & 0x8)) fail("XLSX_ZIP_MALFORMED");
    if (u16(localOffset + 8) !== method) fail("XLSX_ZIP_MALFORMED");
    const localNameLength = u16(localOffset + 26);
    const localExtraLength = u16(localOffset + 28);
    if (localNameLength !== nameLength) fail("XLSX_ZIP_MALFORMED");
    const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (localName.length !== nameBytes.length || localName.some((b, i) => b !== nameBytes[i]))
      fail("XLSX_ZIP_MALFORMED");
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    // Bit 3: sizes and CRC follow the data in a data descriptor (LibreOffice writes one,
    // with its optional signature). It must repeat the central directory's values exactly,
    // and it belongs to the entry's span, so the coverage check below accounts for it.
    let spanEnd = dataEnd;
    if (flags & 0x8) {
      const sig = dataEnd + 4 <= bytes.length && u32(dataEnd) === DESCRIPTOR_SIG ? 4 : 0;
      if (
        u32(dataEnd + sig) !== crc ||
        u32(dataEnd + sig + 4) !== compressedSize ||
        u32(dataEnd + sig + 8) !== size
      )
        fail("XLSX_ZIP_MALFORMED");
      spanEnd = dataEnd + sig + 12;
    }
    if (spanEnd > cdOffset) fail("XLSX_ZIP_MALFORMED");
    entries.push({
      name,
      method,
      crc,
      compressedSize,
      size,
      dataStart,
      spanStart: localOffset,
      spanEnd,
    });
  }
  if (at !== eocd) fail("XLSX_ZIP_MALFORMED");
  // Entries may not overlap (overlap is how quine-style bombs reuse data), and every byte of
  // the file is accounted for: the entries (local header, data, data descriptor) tile
  // [0, cdOffset) with no gap, the central directory is [cdOffset, eocd) (checked above),
  // and the EOCD is the last 22 bytes. No byte range is left where a decoy could sit.
  const spans = [...entries].sort((a, b) => a.spanStart - b.spanStart);
  let covered = 0;
  for (const span of spans) {
    if (span.spanStart !== covered) fail("XLSX_ZIP_MALFORMED");
    covered = span.spanEnd;
  }
  if (covered !== cdOffset) fail("XLSX_ZIP_MALFORMED");

  // Every check passed: inflate, bounded by the declared size, then verify size and CRC.
  const out = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const raw = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    let data: Uint8Array;
    if (entry.method === 0) data = raw;
    else {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
      } catch {
        fail("XLSX_INFLATE_FAILED");
      }
    }
    if (data.length !== entry.size) fail("XLSX_INFLATE_FAILED");
    if (crc32(data) >>> 0 !== entry.crc) fail("XLSX_CRC_MISMATCH");
    out.set(entry.name, data);
  }
  return out;
}

// ---------------------------------------------------------------------------
// XML (a small strict tokenizer: enough for SpreadsheetML, refuses everything else)
// ---------------------------------------------------------------------------

export interface XmlElement {
  /** The qualified name as written (`x:workbook`, `c`). */
  readonly name: string;
  /** The local name (the qualified name without its prefix). */
  readonly local: string;
  /** The namespace URI the element's prefix (or the default namespace) is bound to in scope. */
  readonly ns: string | undefined;
  /** Attributes by qualified name as written. */
  readonly attrs: ReadonlyMap<string, string>;
  /** Prefix -> namespace URI bindings in scope at this element ("" = the default namespace). */
  readonly scope: ReadonlyMap<string, string>;
  readonly children: readonly (XmlElement | string)[];
}

const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const BASE_SCOPE: ReadonlyMap<string, string> = new Map([["xml", XML_NS]]);

/** Split a qualified name into [prefix, local]; more than one colon is malformed. */
function splitQName(qname: string): [string | undefined, string] {
  const parts = qname.split(":");
  if (parts.length === 1) return [undefined, qname];
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") fail("XLSX_XML_MALFORMED");
  return [parts[0], parts[1] as string];
}

/**
 * The namespace scope of an element: its parent's bindings plus the element's own `xmlns`
 * and `xmlns:p` declarations (Namespaces in XML 1.0). Undeclaring a prefix, rebinding `xml`
 * or `xmlns`, or binding anything to their URIs is malformed. Every prefix used by the
 * element or its attributes must be bound, and no two attributes may share an expanded name.
 */
function elementScope(
  qname: string,
  attrs: ReadonlyMap<string, string>,
  parent: ReadonlyMap<string, string>,
): { scope: ReadonlyMap<string, string>; ns: string | undefined; local: string } {
  let scope: Map<string, string> | undefined;
  const own = () => {
    scope ??= new Map(parent);
    return scope;
  };
  for (const [key, value] of attrs) {
    if (key === "xmlns") {
      if (value === XML_NS || value === XMLNS_NS) fail("XLSX_XML_MALFORMED");
      if (value === "") own().delete("");
      else own().set("", value);
    } else if (key.startsWith("xmlns:")) {
      const [, prefix] = splitQName(key);
      if (prefix === "xmlns" || value === "" || value === XMLNS_NS) fail("XLSX_XML_MALFORMED");
      if ((prefix === "xml") !== (value === XML_NS)) fail("XLSX_XML_MALFORMED");
      own().set(prefix, value);
    }
  }
  const inScope: ReadonlyMap<string, string> = scope ?? parent;
  const [prefix, local] = splitQName(qname);
  if (prefix === "xmlns") fail("XLSX_XML_MALFORMED");
  const ns = prefix === undefined ? inScope.get("") : inScope.get(prefix);
  if (prefix !== undefined && ns === undefined) fail("XLSX_XML_MALFORMED");
  const expanded = new Set<string>();
  for (const key of attrs.keys()) {
    if (key === "xmlns" || key.startsWith("xmlns:")) continue;
    const [p, l] = splitQName(key);
    const uri = p === undefined ? "" : inScope.get(p);
    if (uri === undefined) fail("XLSX_XML_MALFORMED");
    const name = `{${uri}}${l}`;
    if (expanded.has(name)) fail("XLSX_XML_MALFORMED");
    expanded.add(name);
  }
  return { scope: inScope, ns, local };
}

/** The value of the attribute `{uri}local` on `element`, under whatever prefix is in scope. */
function nsAttr(element: XmlElement, uri: string, local: string): string | undefined {
  for (const [key, value] of element.attrs) {
    const colon = key.indexOf(":");
    if (colon < 0 || key.startsWith("xmlns:")) continue;
    if (key.slice(colon + 1) === local && element.scope.get(key.slice(0, colon)) === uri)
      return value;
  }
  return undefined;
}

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

const ENTITY = /&(?:#x([0-9A-Fa-f]{1,6})|#([0-9]{1,7})|(amp|lt|gt|quot|apos));/g;
const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decode character and the five predefined entity references; anything else is refused. */
function decodeText(raw: string): string {
  if (raw.replace(ENTITY, "").includes("&")) fail("XLSX_XML_MALFORMED");
  return raw.replace(ENTITY, (_m, hex?: string, dec?: string, named?: string) => {
    if (named !== undefined) return NAMED[named] as string;
    const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec as string, 10);
    if (!isXmlChar(cp)) fail("XLSX_XML_MALFORMED");
    return String.fromCodePoint(cp);
  });
}

const NAME = "[A-Za-z_][A-Za-z0-9_.:-]*";
const OPEN_TAG = new RegExp(
  `<(${NAME})((?:\\s+${NAME}\\s*=\\s*(?:"[^"<]*"|'[^'<]*'))*)\\s*(/?)>`,
  "y",
);
const CLOSE_TAG = new RegExp(`</(${NAME})\\s*>`, "y");
const ATTR = new RegExp(`(${NAME})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`, "g");
/**
 * The XML declaration, by its grammar: a version, then optionally `encoding` (UTF-8 only)
 * and `standalone`. Any other declaration (a non-UTF-8 encoding, unknown pseudo-attributes)
 * is refused.
 */
const XML_DECL =
  /^<\?xml\s+version\s*=\s*(["'])1\.[0-9]+\1(?:\s+encoding\s*=\s*(["'])utf-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>/i;

/** The two exact spellings of SharePoint's `customXml` item marker (#1199). */
const MSO_CONTENT_TYPE_PIS = ["<?mso-contentType ?>", "<?mso-contentType?>"] as const;

/** Parse one XML part. UTF-8 only; no DTD, CDATA or processing instructions. */
export function parseXml(
  bytes: Uint8Array,
  options?: { readonly allowMsoContentTypePi?: boolean },
): XmlElement {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    fail("XLSX_XML_MALFORMED");
  }
  for (const ch of text) {
    if (!isXmlChar(ch.codePointAt(0) as number)) fail("XLSX_XML_MALFORMED");
  }
  // A declaration outside the grammar is not consumed here, so the tokenizer meets it as a
  // processing instruction and refuses it (XLSX_XML_UNSUPPORTED) below.
  const decl = XML_DECL.exec(text);
  let i = decl ? decl[0].length : 0;
  // SharePoint's content-type marker (#1199), for `customXml/itemN.xml` only: one of the two
  // pinned strings, at most once, after the declaration (or at the start without one) with
  // only XML whitespace before it: before any comment, element or text. Any other processing
  // instruction, or this one anywhere else or a second time, is refused below.
  if (options?.allowMsoContentTypePi) {
    const at = i + (/^[ \t\r\n]*/.exec(text.slice(i))?.[0].length ?? 0);
    const pi = MSO_CONTENT_TYPE_PIS.find((p) => text.startsWith(p, at));
    if (pi !== undefined) i = at + pi.length;
  }

  interface Building {
    name: string;
    local: string;
    ns: string | undefined;
    attrs: Map<string, string>;
    scope: ReadonlyMap<string, string>;
    children: (XmlElement | string)[];
  }
  const stack: Building[] = [];
  let root: XmlElement | undefined;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const end = lt < 0 ? text.length : lt;
    if (end > i) {
      const chunk = text.slice(i, end);
      const top = stack[stack.length - 1];
      if (top) top.children.push(decodeText(chunk));
      else if (chunk.trim() !== "") fail("XLSX_XML_MALFORMED");
      i = end;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      if (close < 0) fail("XLSX_XML_MALFORMED");
      i = close + 3;
      continue;
    }
    if (text.startsWith("<!DOCTYPE", i) || text.startsWith("<!ENTITY", i)) fail("XLSX_DTD");
    if (text.startsWith("<!", i) || text.startsWith("<?", i)) fail("XLSX_XML_UNSUPPORTED");
    if (text.startsWith("</", i)) {
      CLOSE_TAG.lastIndex = i;
      const m = CLOSE_TAG.exec(text);
      const top = stack.pop();
      if (!m || !top || top.name !== m[1]) fail("XLSX_XML_MALFORMED");
      i = CLOSE_TAG.lastIndex;
      const done: XmlElement = top;
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(done);
      else if (root) fail("XLSX_XML_MALFORMED");
      else root = done;
      continue;
    }
    OPEN_TAG.lastIndex = i;
    let m: RegExpExecArray | null;
    try {
      m = OPEN_TAG.exec(text);
    } catch (error) {
      // A pathological tag (an unterminated one with ~1M attributes) can overflow the regex
      // engine's stack. That is malformed input, reported as a code like any other.
      if (error instanceof RangeError) fail("XLSX_XML_MALFORMED");
      throw error;
    }
    if (!m) fail("XLSX_XML_MALFORMED");
    i = OPEN_TAG.lastIndex;
    const attrs = new Map<string, string>();
    for (const a of (m[2] as string).matchAll(ATTR)) {
      const key = a[1] as string;
      if (attrs.has(key)) fail("XLSX_XML_MALFORMED");
      attrs.set(key, decodeText(a[2] ?? a[3] ?? ""));
    }
    const name = m[1] as string;
    const { scope, ns, local } = elementScope(
      name,
      attrs,
      stack[stack.length - 1]?.scope ?? BASE_SCOPE,
    );
    const element: Building = { name, local, ns, attrs, scope, children: [] };
    if (stack.length === 0 && root) fail("XLSX_XML_MALFORMED");
    if (m[3] === "/") {
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(element);
      else root = element;
    } else {
      if (stack.length >= XLSX_LIMITS.maxXmlDepth) fail("XLSX_XML_UNSUPPORTED");
      stack.push(element);
    }
  }
  if (stack.length > 0 || !root) fail("XLSX_XML_MALFORMED");
  return root;
}

/** Children of `parent` named `local` in `parent`'s own namespace (whatever the prefix). */
function elements(parent: XmlElement, local: string): XmlElement[] {
  return parent.children.filter(
    (c): c is XmlElement => typeof c !== "string" && c.local === local && c.ns === parent.ns,
  );
}

function child(parent: XmlElement, name: string): XmlElement | undefined {
  return elements(parent, name)[0];
}

/** Elements anywhere below `element` whose local name (prefix ignored) is `local`. */
function countNamed(element: XmlElement, local: string): number {
  let n = 0;
  for (const c of element.children) {
    if (typeof c === "string") continue;
    if (c.local === local) n++;
    n += countNamed(c, local);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Package (content types, relationships)
// ---------------------------------------------------------------------------

const NS = {
  main: "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  rel: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  pkgRel: "http://schemas.openxmlformats.org/package/2006/relationships",
  types: "http://schemas.openxmlformats.org/package/2006/content-types",
} as const;
const REL_TYPE = {
  officeDocument: `${NS.rel}/officeDocument`,
  worksheet: `${NS.rel}/worksheet`,
  sharedStrings: `${NS.rel}/sharedStrings`,
  styles: `${NS.rel}/styles`,
} as const;
const WORKBOOK_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const CUSTOM_PROPS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.custom-properties+xml";
const CUSTOM_PROPS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
const DRAWING_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.drawing+xml";
const DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
const CUSTOM_XML_PROPS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.customXmlProperties+xml";
const CUSTOM_XML_NS = "http://schemas.openxmlformats.org/officeDocument/2006/customXml";

/** The part's root must be `{ns}local`, under any prefix (or the default namespace). */
function rootIn(element: XmlElement, ns: string, local: string): XmlElement {
  if (element.local !== local || element.ns !== ns) fail("XLSX_NOT_WORKBOOK");
  return element;
}

interface Relationship {
  readonly type: string;
  readonly target: string;
}

/** Resolve a relationship target against the part that owns it; refuse escaping the root. */
function resolvePart(owner: string, target: string): string {
  const parts = target.startsWith("/") ? [] : owner.split("/").slice(0, -1);
  for (const seg of target.replace(/^\//, "").split("/")) {
    if (seg === "..") {
      if (parts.length === 0) fail("XLSX_UNSAFE_PART");
      parts.pop();
    } else if (seg !== "." && seg !== "") parts.push(seg);
  }
  const name = parts.join("/");
  if (!isSafeEntryName(name)) fail("XLSX_UNSAFE_PART");
  return name;
}

/** The relationships part of `owner` (`a/b.xml` → `a/_rels/b.xml.rels`), by id. */
function relationships(
  parts: ReadonlyMap<string, XmlElement>,
  owner: string,
): Map<string, Relationship> {
  const slash = owner.lastIndexOf("/");
  const relsName = `${owner.slice(0, slash + 1)}_rels/${owner.slice(slash + 1)}.rels`;
  const out = new Map<string, Relationship>();
  const part = parts.get(relsName);
  if (!part) return out;
  const root = rootIn(part, NS.pkgRel, "Relationships");
  for (const rel of elements(root, "Relationship")) {
    const id = rel.attrs.get("Id");
    const type = rel.attrs.get("Type");
    const target = rel.attrs.get("Target");
    if (id === undefined || type === undefined || target === undefined || out.has(id))
      fail("XLSX_NOT_WORKBOOK");
    if (rel.attrs.get("TargetMode") === "External") fail("XLSX_EXTERNAL_LINK");
    const resolved =
      owner === "" &&
      type === `${NS.rel}/customXml` &&
      /^(?:\.\.\/)?customXml\/item[1-9][0-9]*\.xml$/.test(target)
        ? target.replace(/^\.\.\//, "")
        : resolvePart(owner, target);
    out.set(id, { type, target: resolved });
  }
  return out;
}

/** Refuse active or linked content anywhere in the package, by entry name (no parsing). */
function refuseActiveNames(entries: ReadonlyMap<string, Uint8Array>): void {
  for (const name of entries.keys()) {
    const lower = name.toLowerCase();
    if (
      lower.endsWith("vbaproject.bin") ||
      lower.includes("/activex/") ||
      lower.includes("macrosheets/")
    )
      fail("XLSX_MACROS");
    if (lower.includes("/externallinks/")) fail("XLSX_EXTERNAL_LINK");
    if (lower.includes("/embeddings/")) fail("XLSX_EMBEDDED_OBJECT");
  }
}

/** Refuse an external relationship target in any relationships part (after the pre-scan). */
function refuseExternalTargets(parts: ReadonlyMap<string, XmlElement>): void {
  for (const [name, root] of parts) {
    if (!name.endsWith(".rels")) continue;
    // Every relationships part: an external target anywhere is refused.
    for (const rel of elements(rootIn(root, NS.pkgRel, "Relationships"), "Relationship")) {
      if (rel.attrs.get("TargetMode") === "External") fail("XLSX_EXTERNAL_LINK");
    }
  }
}

/** A relationships part's relationships as written (no resolution), for xlsx-parts.ts. */
function rawRelationships(part: XmlElement | undefined): RawRelationship[] {
  if (!part) return [];
  return elements(rootIn(part, NS.pkgRel, "Relationships"), "Relationship").map((rel) => ({
    id: rel.attrs.get("Id"),
    type: rel.attrs.get("Type"),
    target: rel.attrs.get("Target"),
    extraAttributes: [...rel.attrs.keys()].filter((k) => !["Id", "Type", "Target"].includes(k))
      .length,
  }));
}

/** The explicit Override content type the package declares for `part`, if any. */
function overrideContentTypeOf(types: XmlElement, part: string): string | undefined {
  for (const o of elements(types, "Override")) {
    if (o.attrs.get("PartName")?.toLowerCase() === `/${part}`.toLowerCase())
      return o.attrs.get("ContentType");
  }
  return undefined;
}

/** The content type the package declares for `part` (Override, else Default by extension). */
function contentTypeOf(types: XmlElement, part: string): string | undefined {
  const override = overrideContentTypeOf(types, part);
  if (override !== undefined) return override;
  const ext = part.slice(part.lastIndexOf(".") + 1).toLowerCase();
  for (const d of elements(types, "Default")) {
    if (d.attrs.get("Extension")?.toLowerCase() === ext) return d.attrs.get("ContentType");
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Number formats and the cell model
// ---------------------------------------------------------------------------

/** Marker prefix: U+0000 cannot occur in XML text, LF cannot occur in a CSV-path cell. */
const MARK = "\u0000\n";
export const MARKERS = {
  boolean: `${MARK}BOOLEAN`,
  error: `${MARK}ERROR`,
  impossibleDate: `${MARK}IMPOSSIBLE_DATE`,
  dateTime: `${MARK}DATE_WITH_TIME`,
  numberFormat: `${MARK}UNRENDERED_NUMBER_FORMAT`,
  inexact: `${MARK}INEXACT_AT_FORMAT_DECIMALS`,
  /** Prefix of a formula cell: the formula and its cached value follow (never evaluated). */
  formula: `${MARK}FORMULA\n`,
  /**
   * Prefix of a date-styled number in an ambiguous serial range (`isAmbiguousSerial`): the
   * workbook's date system and the raw serial follow, never a calendar day.
   */
  ambiguousDate: `${MARK}AMBIGUOUS_DATE_RANGE\n`,
} as const;

/** How the gate renders a number in a given format. */
export type NumberClass =
  | { readonly kind: "general" }
  | { readonly kind: "fixed"; readonly decimals: number; readonly currency: boolean }
  | { readonly kind: "date" }
  | { readonly kind: "unrendered" };

/** Built-in number formats (ECMA-376 Part 1, 18.8.30) the gate interprets. Others: uncertain. */
const BUILTIN_FORMATS: Readonly<Record<number, string>> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: '"$"#,##0_);("$"#,##0)',
  6: '"$"#,##0_);[Red]("$"#,##0)',
  7: '"$"#,##0.00_);("$"#,##0.00)',
  8: '"$"#,##0.00_);[Red]("$"#,##0.00)',
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  14: "mm-dd-yy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "m/d/yy h:mm",
  37: "#,##0 ;(#,##0)",
  38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mmss.0",
  48: "##0.0E+0",
  49: "@",
};

/** The first section of a format code (sections split on `;` outside quotes). */
function firstSection(code: string): string {
  let quoted = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "\\" && !quoted) i++;
    else if (ch === '"') quoted = !quoted;
    else if (ch === ";" && !quoted) return code.slice(0, i);
  }
  return code;
}

/** Classify a format code (the gate's own rules; see the module comment). */
export function classifyFormat(code: string): NumberClass {
  const section = firstSection(code).trim();
  if (section === "" || /^general$/i.test(section) || section === "@") return { kind: "general" };
  // Date and time tokens, outside quoted text, escapes and bracketed tags.
  const bare = section
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");
  if (/[yd]/i.test(bare)) return { kind: "date" };
  if (/[hs]/i.test(bare) || /\[[hms]+\]/i.test(section) || /AM\/PM|A\/P/i.test(section))
    return { kind: "unrendered" };
  // Fixed-point grammar after normalising the dollar sign, padding, fill and colours.
  let normal = section
    .replace(/\[(?:black|blue|cyan|green|magenta|red|white|yellow|color\d{1,2})\]/gi, "")
    .replace(/_./g, "")
    .replace(/\*./g, "");
  let foreign = false;
  normal = normal.replace(/\[\$([^\]-]*)(?:-[0-9A-Fa-f]+)?\]/g, (_m, symbol: string) => {
    if (symbol === "$") return "$";
    if (symbol !== "") foreign = true;
    return "";
  });
  normal = normal.replace(/"\$"|\\\$/g, "$");
  if (foreign) return { kind: "unrendered" };
  const m = /^(\$?)[#0?,]*0[#0?,]*(?:\.(0+))?$|^(\$?)[#?,]+(?:\.(0+))?$/.exec(normal);
  if (!m) return { kind: "unrendered" };
  const dollar = (m[1] ?? m[3] ?? "") === "$";
  const decimals = (m[2] ?? m[4] ?? "").length;
  return { kind: "fixed", decimals, currency: dollar };
}

/** Largest serial that is a real day: 9999-12-31 in each date system. */
const MAX_SERIAL = { 1900: 2_958_465, 1904: 2_957_003 } as const;

/**
 * The ISO day of a whole serial in a date system, or null when no real day has it. The
 * 1900 system counts 1900-02-29 (serial 60), a day that never existed; serials after it are
 * one day ahead of a plain count from 1899-12-31.
 */
export function serialDay(serial: number, system: 1900 | 1904): string | null {
  if (!Number.isInteger(serial) || serial > MAX_SERIAL[system]) return null;
  let epoch: number;
  if (system === 1904) {
    // Serial 0 is 1904-01-01 in Excel and LibreOffice, a real day, but the grader's bound
    // is serial >= 1 in both systems (verdict 7205644970, D3 VE): this function follows the
    // grader, and `renderNumber` / `isUngradedDate` render and refuse that day instead.
    if (serial < 1) return null;
    epoch = Date.UTC(1904, 0, 1);
  } else {
    if (serial < 1 || serial === 60) return null;
    epoch = serial < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  }
  const day = new Date(epoch + serial * 86_400_000);
  const y = day.getUTCFullYear();
  if (y < 1900 || y > 9999) return null;
  return `${String(y).padStart(4, "0")}-${String(day.getUTCMonth() + 1).padStart(2, "0")}-${String(day.getUTCDate()).padStart(2, "0")}`;
}

/** The day of serial 0 in the 1904 date system (Excel and LibreOffice). */
const EPOCH_1904 = "1904-01-01";

/**
 * True for a date-styled whole serial 0 in the 1904 system: a real day (1904-01-01) that
 * the grader's `serial >= 1` bound denies. The gate does not judge it: a document that
 * would otherwise verify with such a cell is refused (`XLSX_DATE_DOMAIN`), never verified
 * and never refuted as no day (lead ruling on #576; round-1 verdict 7206609374, D1).
 */
export function isUngradedDate(value: number, cls: NumberClass, system: 1900 | 1904): boolean {
  return cls.kind === "date" && system === 1904 && value === 0;
}

/**
 * True for a stored number whose day the apps do not agree on (lead ruling 2 on #961, which
 * also answers #925 item 2): in the 1900 system every serial up to 60 (LibreOffice counts
 * serial 1 as 1899-12-31 and serial 60 as 1900-02-28, Excel as 1900-01-01 and the phantom
 * 1900-02-29; serials below 1 are days in LibreOffice and none in Excel), and in the 1904
 * system every negative serial (a day in LibreOffice, none in Excel). A time of day counts by
 * its day (`Math.floor`). 1900 serial 61 and 1904 serial 0 are outside: both apps agree.
 */
export function isAmbiguousSerial(value: number, system: 1900 | 1904): boolean {
  const day = Math.floor(value);
  return system === 1900 ? day <= 60 : day < 0;
}

/**
 * The column types a date-styled number in an ambiguous range can stand for (round-1
 * verdict 7298671795, D1). Its text is the raw-serial marker, never an ISO day, so
 * `numberDomain` cannot read it. The grader accepts a date-styled number only in a date
 * column, and only where it has a day for the serial (`serialDay` follows it): in these
 * ranges that is a whole 1900 serial from 1 to 59. Serial 60, 1900 serials below 1, times
 * of day and every negative 1904 serial have no day there, so no column type accepts them.
 */
export function ambiguousDateDomain(
  value: number,
  system: 1900 | 1904,
): readonly NumberColumnType[] {
  return serialDay(value, system) === null ? [] : ["date"];
}

/** True for cell text that is an ambiguous-range date (`MARKERS.ambiguousDate`). */
export function isAmbiguousDateText(text: string | undefined): boolean {
  return text?.startsWith(MARKERS.ambiguousDate) === true;
}

/** Render a stored number as the CSV path's cell text (see the module comment). */
export function renderNumber(value: number, cls: NumberClass, system: 1900 | 1904): string {
  switch (cls.kind) {
    case "general":
      return Object.is(value, -0) ? "0" : String(value);
    case "fixed": {
      const text = value.toFixed(cls.decimals);
      if (Number(text) !== value || /e/i.test(text)) return MARKERS.inexact;
      return `${cls.currency ? "$" : ""}${text}`;
    }
    case "date": {
      // An ambiguous serial range (lead ruling 2 on #961) is never converted to a day: the
      // cell is the workbook's date system and the raw serial, so it equals only the same
      // serial in the same system (a sealed xlsx fixture's own cell), never an ISO day.
      if (isAmbiguousSerial(value, system))
        return `${MARKERS.ambiguousDate}${system}:${String(value)}`;
      // 1904 serial 0 (and its times of day) is the real day 1904-01-01, not an impossible
      // date: rendered as that day, then refused on the verify path (`isUngradedDate`,
      // round-1 verdict 7206609374, D1), never refuted as no day.
      if (system === 1904 && Math.floor(value) === 0)
        return Number.isInteger(value) ? EPOCH_1904 : MARKERS.dateTime;
      if (!Number.isInteger(value)) {
        return serialDay(Math.floor(value), system) === null
          ? MARKERS.impossibleDate
          : MARKERS.dateTime;
      }
      return serialDay(value, system) ?? MARKERS.impossibleDate;
    }
    case "unrendered":
      return MARKERS.numberFormat;
  }
}

/** The column types under which the independent grader can match a stored number. */
export type NumberColumnType = "integer" | "date" | "currency";

/**
 * The column types a stored number, rendered as `text` in a style of class `cls`, can stand
 * for, given that the gate verifies only when `text` equals the expected cell (so the
 * expected text IS `text`). Each rule is the grader's acceptance for that column type,
 * re-derived (never imported):
 *  - integer: not date-styled, `text` is an optional minus and digits, and the stored value
 *    is exactly that integer;
 *  - date: date-styled and `text` is an ISO day (the gate renders a date-styled number to an
 *    ISO day only from a whole serial that `serialDay` maps to that day);
 *  - currency: not date-styled, `text` is `$` then an optional minus and a decimal, and the
 *    stored value is exactly that amount.
 * A text or key column accepts no stored number, so it is never in the result.
 */
export function numberDomain(
  text: string,
  value: number,
  cls: NumberClass,
): readonly NumberColumnType[] {
  if (cls.kind === "date") return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text) ? ["date"] : [];
  const domain: NumberColumnType[] = [];
  if (/^-?[0-9]+$/.test(text) && Number(text) === value) domain.push("integer");
  const amount = /^\$(-?[0-9]+(?:\.[0-9]+)?)$/.exec(text);
  if (amount !== null && Number(amount[1]) === value) domain.push("currency");
  return domain;
}

/**
 * Built-in number formats that are dates in ECMA-376 Part 1, 18.8.30 (whatever the gate can
 * render: ids outside BUILTIN_FORMATS are refused before this matters).
 */
const BUILTIN_DATE_IDS: ReadonlySet<number> = new Set([
  14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58,
]);

/**
 * Does a format code carry a day or year token ANYWHERE (every section, not only the first)
 * outside quoted text, backslash escapes and bracketed tags? This is the reading under which
 * a reader that looks at the whole code (the independent grader does) calls a style a date
 * style. The gate renders by the first section; where the two readings disagree on whether a
 * style is a date, the gate refuses the style (round 2 verdict, D2 T2: `General;d`).
 */
export function codeHasDateToken(code: string): boolean {
  const bare = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");
  return /[yd]/i.test(bare);
}

function readStyles(xml: XmlElement | undefined): NumberClass[] {
  if (!xml) return [{ kind: "general" }];
  const custom = new Map<number, string>();
  const numFmts = child(xml, "numFmts");
  for (const f of numFmts ? elements(numFmts, "numFmt") : []) {
    const id = Number(f.attrs.get("numFmtId"));
    const code = f.attrs.get("formatCode");
    if (!Number.isInteger(id) || code === undefined) fail("XLSX_STYLE_MALFORMED");
    custom.set(id, code);
  }
  const cellXfs = child(xml, "cellXfs");
  if (!cellXfs) return [{ kind: "general" }];
  return elements(cellXfs, "xf").map((xf) => {
    const raw = xf.attrs.get("numFmtId") ?? "0";
    if (!/^\d{1,5}$/.test(raw)) fail("XLSX_STYLE_MALFORMED");
    const id = Number(raw);
    const own = custom.get(id);
    const code = own ?? BUILTIN_FORMATS[id];
    if (code === undefined) fail("XLSX_NUMFMT_UNSUPPORTED");
    const cls = classifyFormat(code);
    // A date style to a whole-code reader (a custom code with a day or year token in ANY
    // section; a built-in date id) must be a date style to the gate, and the other way
    // round. Otherwise refused: e.g. `General;d` or `0;[Red]yyyy`, which the gate renders as
    // a number by their first section and a whole-code reader reads as dates.
    const wholeDate = own !== undefined ? codeHasDateToken(own) : BUILTIN_DATE_IDS.has(id);
    if ((cls.kind === "date") !== wholeDate) fail("XLSX_NUMFMT_UNSUPPORTED");
    return cls;
  });
}

// ---------------------------------------------------------------------------
// Cell and string structure: an allowlist of the shapes real writers produce (round 3, D6).
// Anything else is refused with a code; the reader never guesses how an app would read it.
// ---------------------------------------------------------------------------

/** SpreadsheetML elements the cell reader knows; a known one out of place is malformed. */
const KNOWN_CELL_ELEMENTS: ReadonlySet<string> = new Set([
  "row",
  "c",
  "f",
  "v",
  "is",
  "t",
  "r",
  "rPr",
]);
/** Run-property children (formatting only; no content). */
const RUN_PROPERTIES: ReadonlySet<string> = new Set([
  "b",
  "i",
  "u",
  "sz",
  "color",
  "rFont",
  "family",
  "scheme",
  "strike",
  "vertAlign",
  "charset",
  "outline",
  "shadow",
  "condense",
  "extend",
]);
const NO_ATTRS: ReadonlySet<string> = new Set();
/** The attributes LibreOffice and openpyxl write on `<c>` (no `cm`, `vm`, `ph`). */
const CELL_ATTRS: ReadonlySet<string> = new Set(["r", "s", "t"]);
const TEXT_ATTRS: ReadonlySet<string> = new Set(["xml:space"]);

/** An element where the allowlist has no place for it: unknown, or known but misplaced. */
function misplaced(element: XmlElement): never {
  fail(KNOWN_CELL_ELEMENTS.has(element.local) ? "XLSX_CELL_MALFORMED" : "XLSX_XML_UNSUPPORTED");
}

/** Only namespace declarations and the `allowed` attributes may appear on `element`. */
function onlyAttrs(element: XmlElement, allowed: ReadonlySet<string>): void {
  for (const key of element.attrs.keys()) {
    if (key === "xmlns" || key.startsWith("xmlns:")) continue;
    if (!allowed.has(key)) fail("XLSX_CELL_MALFORMED");
  }
}

/**
 * The element children of a structural element (one that holds elements, not text). Text
 * between them must be whitespace; an element in another namespace is unsupported.
 */
function structuralChildren(element: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of element.children) {
    if (typeof c === "string") {
      if (!/^[ \t\r\n]*$/.test(c)) fail("XLSX_CELL_MALFORMED");
      continue;
    }
    if (c.ns !== NS.main) fail("XLSX_XML_UNSUPPORTED");
    out.push(c);
  }
  return out;
}

/** The text of a text-only element (`<v>`, `<t>`, `<f>`): any element child is malformed. */
function textOnly(element: XmlElement): string {
  let out = "";
  for (const c of element.children) {
    if (typeof c !== "string") fail("XLSX_CELL_MALFORMED");
    out += c;
  }
  return out;
}

/** `<t>`: text only, with at most `xml:space`. */
function textElement(t: XmlElement): string {
  onlyAttrs(t, TEXT_ATTRS);
  const space = t.attrs.get("xml:space");
  if (space !== undefined && space !== "preserve" && space !== "default")
    fail("XLSX_CELL_MALFORMED");
  return textOnly(t);
}

/** `<rPr>`: run-property elements only, each empty (formatting attributes, no content). */
function checkRunProperties(rPr: XmlElement): void {
  onlyAttrs(rPr, NO_ATTRS);
  for (const p of structuralChildren(rPr)) {
    if (!RUN_PROPERTIES.has(p.local)) fail("XLSX_XML_UNSUPPORTED");
    if (structuralChildren(p).length > 0) fail("XLSX_CELL_MALFORMED");
  }
}

/**
 * Text of a shared-string item (`<si>`) or inline string (`<is>`). Exactly two shapes are
 * accepted: one `<t>`, or one or more runs `<r>` each holding an optional `<rPr>` then
 * exactly one `<t>` (concatenated). Anything else (an empty item, several `<t>`, a mix of
 * `<t>` and `<r>`, phonetic runs, an unknown element) is refused.
 */
function stringItem(item: XmlElement): string {
  onlyAttrs(item, NO_ATTRS);
  const kids = structuralChildren(item);
  if (kids.length === 0) fail("XLSX_CELL_MALFORMED");
  const first = kids[0] as XmlElement;
  if (first.local === "t") {
    if (kids.length !== 1) misplaced(kids[1] as XmlElement);
    return textElement(first);
  }
  let out = "";
  for (const run of kids) {
    if (run.local !== "r") misplaced(run);
    onlyAttrs(run, NO_ATTRS);
    const parts = structuralChildren(run);
    let at = 0;
    if (parts[at]?.local === "rPr") checkRunProperties(parts[at++] as XmlElement);
    const t = parts[at++];
    if (t === undefined) fail("XLSX_CELL_MALFORMED");
    if (t.local !== "t") misplaced(t);
    if (at !== parts.length) misplaced(parts[at] as XmlElement);
    out += textElement(t);
  }
  return out;
}

/** The shared-string table: `<sst>` holds `<si>` items only, each checked like `<is>`. */
function sharedStrings(sst: XmlElement): string[] {
  return structuralChildren(sst).map((si) => (si.local === "si" ? stringItem(si) : misplaced(si)));
}

/** A cell's parts, after its shape has been checked. */
interface CellParts {
  readonly t: string;
  readonly f: XmlElement | undefined;
  readonly v: string | undefined;
  readonly is: XmlElement | undefined;
}

/**
 * `<c>`: attributes `r`, `s`, `t` only; children `<f>?`, `<v>?`, `<is>?`, in that order, at
 * most one each. `<is>` only on an `inlineStr` cell with no `<f>` or `<v>`, and no `<v>` on
 * an `inlineStr` cell. A `<v>` is never empty or whitespace-only.
 */
function cellParts(c: XmlElement): CellParts {
  onlyAttrs(c, CELL_ATTRS);
  const t = c.attrs.get("t") ?? "n";
  let f: XmlElement | undefined;
  let v: string | undefined;
  let is: XmlElement | undefined;
  let stage = 0;
  for (const k of structuralChildren(c)) {
    const order = k.local === "f" ? 1 : k.local === "v" ? 2 : k.local === "is" ? 3 : 0;
    if (order === 0) misplaced(k);
    if (order <= stage) fail("XLSX_CELL_MALFORMED");
    stage = order;
    if (order === 1) {
      textOnly(k);
      f = k;
    } else if (order === 2) {
      onlyAttrs(k, NO_ATTRS);
      v = textOnly(k);
      // An empty or whitespace-only <v> (LibreOffice never writes one; the pre-scan refuses
      // only a self-closing <v/>). A whole-text reader takes Number("") or Number(" ") as 0
      // where the gate would read an empty cell (round 2 verdict, D2 T1): refused in every
      // cell type, so no reading of it is ever needed.
      if (/^[ \t\r\n]*$/.test(v)) fail("XLSX_CELL_MALFORMED");
    } else is = k;
  }
  if (is !== undefined && (t !== "inlineStr" || f !== undefined || v !== undefined))
    fail("XLSX_CELL_MALFORMED");
  if (t === "inlineStr" && v !== undefined) fail("XLSX_CELL_MALFORMED");
  return { t, f, v, is };
}

const MAX_COL = 16_384;
const MAX_ROW = 1_048_576;

/** "B3" -> [row, col], 0-based; refuses anything outside the sheet grid. */
function parseCellRef(ref: string): [number, number] {
  const m = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(ref);
  if (!m) fail("XLSX_CELL_MALFORMED");
  let col = 0;
  for (const ch of m[1] as string) col = col * 26 + ch.charCodeAt(0) - 64;
  const row = Number(m[2]);
  if (col > MAX_COL || row > MAX_ROW) fail("XLSX_CELL_MALFORMED");
  return [row - 1, col - 1];
}

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
function readSheetCells(
  sheet: XmlElement,
  shared: readonly string[],
  styles: readonly NumberClass[],
  system: 1900 | 1904,
): {
  cells: Record<string, string>;
  numbers: Record<string, readonly NumberColumnType[]>;
  ungradedDates: string[];
} {
  const sheetDataList = elements(sheet, "sheetData");
  if (sheetDataList.length !== 1) fail("XLSX_NOT_WORKBOOK");
  const sheetData = sheetDataList[0] as XmlElement;
  const cells: Record<string, string> = {};
  const numbers: Record<string, readonly NumberColumnType[]> = {};
  const ungradedDates: string[] = [];
  const seen = new Set<string>();
  let [minR, minC, maxR, maxC] = [Infinity, Infinity, -1, -1];
  // sheetData -> row* -> c*: every element below sheetData is checked against the cell
  // allowlist here. This covers only what is INSIDE this sheetData: a decoy <sheetData>,
  // <row> or <c> elsewhere in the part (inside <sheetPr>, say: round 1, V1) is refused by
  // the element-tree pin (xlsx-tree.ts, `pinTrees`), which runs over every part before
  // readXlsxDocument returns.
  for (const row of structuralChildren(sheetData)) {
    if (row.local !== "row") misplaced(row);
    const rowAttr = row.attrs.get("r");
    for (const c of structuralChildren(row)) {
      if (c.local !== "c") misplaced(c);
      const ref = c.attrs.get("r");
      if (ref === undefined) fail("XLSX_CELL_MALFORMED");
      const [r, col] = parseCellRef(ref);
      if (rowAttr !== undefined && String(r + 1) !== rowAttr) fail("XLSX_CELL_MALFORMED");
      const key = cellRef(r, col);
      if (seen.has(key)) fail("XLSX_CELL_MALFORMED");
      seen.add(key);
      [minR, minC, maxR, maxC] = [
        Math.min(minR, r),
        Math.min(minC, col),
        Math.max(maxR, r),
        Math.max(maxC, col),
      ];
      const sink: NumberSink = {};
      const value = cellValue(c, shared, styles, system, sink);
      if (value !== "") cells[key] = value;
      if (sink.domain !== undefined) numbers[key] = sink.domain;
      if (sink.ungradedDate === true) ungradedDates.push(key);
    }
  }
  // <dimension> must be the range LibreOffice writes for these cells ("A1" when there are
  // none): a huge or stale dimension is not its output.
  const dims = elements(sheet, "dimension");
  if (dims.length > 1) fail("XLSX_CELL_MALFORMED");
  if (dims.length === 1) {
    const want =
      maxR < 0
        ? "A1"
        : minR === maxR && minC === maxC
          ? cellRef(minR, minC)
          : `${cellRef(minR, minC)}:${cellRef(maxR, maxC)}`;
    if ((dims[0] as XmlElement).attrs.get("ref") !== want) fail("XLSX_CELL_MALFORMED");
  }
  return { cells, numbers, ungradedDates };
}

/** Set by `literalValue` for a literal (not formula) number cell: see `numberDomain`. */
interface NumberSink {
  domain?: readonly NumberColumnType[];
  /** Set for a date the gate does not judge: see `isUngradedDate`. */
  ungradedDate?: true;
}

/**
 * One cell in the gate's cell model ("" = empty). A formula cell is a formula marker that
 * carries the formula and its cached value: it never equals a literal expected cell, so a
 * formula the pristine fixture does not hold (in the target or anywhere else) is refuted,
 * as the independent grader fails it (round 2, D2). Formulas are never evaluated.
 */
function cellValue(
  c: XmlElement,
  shared: readonly string[],
  styles: readonly NumberClass[],
  system: 1900 | 1904,
  sink: NumberSink,
): string {
  const parts = cellParts(c);
  // A formula's cached number is no literal (the grader never matches a formula cell), so
  // only a formula-free cell reports its stored kind.
  const value = literalValue(c, parts, shared, styles, system, parts.f === undefined ? sink : {});
  if (parts.f === undefined) return value;
  const fAttrs = [...parts.f.attrs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${MARKERS.formula}${JSON.stringify([fAttrs, textOnly(parts.f), parts.t, value])}`;
}

/** A shared-string index: a canonical decimal (no sign, no leading zero, no space). */
const SHARED_INDEX = /^(?:0|[1-9][0-9]{0,8})$/;

/** A cell's value as a literal: its stored (for a formula, cached) value, rendered. */
function literalValue(
  c: XmlElement,
  { t, f, v, is }: CellParts,
  shared: readonly string[],
  styles: readonly NumberClass[],
  system: 1900 | 1904,
  sink: NumberSink,
): string {
  // A formula with no cached value: the gate cannot know what the document holds without
  // evaluating it, which it never does.
  if (f !== undefined && v === undefined) fail("XLSX_FORMULA_UNCACHED");
  const sRaw = c.attrs.get("s") ?? "0";
  // A canonical index, as LibreOffice writes it (no leading zero: s="00" is refused).
  if (!/^(?:0|[1-9]\d{0,5})$/.test(sRaw)) fail("XLSX_STYLE_MALFORMED");
  const style = styles[Number(sRaw)];
  if (style === undefined && sRaw !== "0") fail("XLSX_STYLE_MALFORMED");
  switch (t) {
    case "s": {
      if (v === undefined) return "";
      if (!SHARED_INDEX.test(v)) fail("XLSX_CELL_MALFORMED");
      const text = shared[Number(v)];
      if (text === undefined) fail("XLSX_CELL_MALFORMED");
      return text;
    }
    case "inlineStr":
      return is === undefined ? "" : stringItem(is);
    case "str":
      // A formula's string result: LibreOffice never writes t="str" without the formula.
      if (f === undefined) fail("XLSX_CELL_MALFORMED");
      return v ?? "";
    case "b":
      if (v === undefined) return "";
      if (v !== "0" && v !== "1") fail("XLSX_CELL_MALFORMED");
      return MARKERS.boolean;
    case "e":
      return MARKERS.error;
    case "d":
      // LibreOffice never writes t="d" (it stores a date as a styled number). #503 read an ISO
      // day here and verified it while the grader called the cell ungradable: refused.
      return fail("XLSX_CELL_MALFORMED");
    case "n": {
      if (v === undefined) return "";
      if (!NUMBER.test(v)) fail("XLSX_CELL_MALFORMED");
      const value = Number(v);
      if (!Number.isFinite(value)) fail("XLSX_CELL_MALFORMED");
      // The canonical spelling only (LibreOffice writes `4242`, never `04242` or `4.242E3`).
      if (String(value) !== v) fail("XLSX_CELL_MALFORMED");
      const cls = style ?? { kind: "general" };
      const text = renderNumber(value, cls, system);
      if (isUngradedDate(value, cls, system)) {
        sink.ungradedDate = true;
        sink.domain = [];
      } else if (cls.kind === "date" && isAmbiguousSerial(value, system))
        sink.domain = ambiguousDateDomain(value, system);
      else sink.domain = numberDomain(text, value, cls);
      return text;
    }
    default:
      fail("XLSX_CELL_MALFORMED");
  }
}

// ---------------------------------------------------------------------------
// The workbook
// ---------------------------------------------------------------------------

/** A saved workbook in the gate's cell model. */
export interface XlsxDocument {
  /** Non-empty cells of the first worksheet, by A1 ref, in the CSV path's cell model. */
  readonly cells: Readonly<Record<string, string>>;
  /**
   * Every literal number cell of the first worksheet, by A1 ref: the column types its
   * rendered text can stand for (`numberDomain`; empty: none, so no column type accepts it).
   */
  readonly numbers: Readonly<Record<string, readonly NumberColumnType[]>>;
  /** Literal number cells of the first worksheet the gate does not judge (`isUngradedDate`). */
  readonly ungradedDates: readonly string[];
  /** Sheets in the workbook (worksheets, chart sheets, dialog sheets). */
  readonly sheetCount: number;
}

/** The root each pinned part must have (namespace URI, local name). */
const PINNED_ROOTS: Readonly<Record<ContentPartKind, readonly [string, string]>> = {
  types: [NS.types, "Types"],
  rels: [NS.pkgRel, "Relationships"],
  workbook: [NS.main, "workbook"],
  worksheet: [NS.main, "worksheet"],
  sst: [NS.main, "sst"],
  styles: [NS.main, "styleSheet"],
};

/**
 * Check every part's root and pin every part's element tree to LibreOffice's (`checkTree`);
 * docProps and the theme may hold no element a reader reads structurally
 * (`checkUnpinnedTree`). Runs over ALL parts, the ones the reader never opened included.
 */
function pinTrees(parts: ReadonlyMap<string, XmlElement>): void {
  for (const [name, root] of parts) {
    const kind = contentKindOf(name);
    if (kind === undefined) {
      const refusal = checkUnpinnedTree(root);
      if (refusal) fail(refusal);
      continue;
    }
    const [ns, local] = PINNED_ROOTS[kind];
    rootIn(root, ns, local);
    const refusal = checkTree(root, kind);
    if (refusal) fail(refusal);
  }
}

/**
 * Which worksheet `readXlsxSheet` reads: by exact name, or by 0-based position in the
 * workbook's `<sheets>` list. Exactly one of the two.
 */
export type SheetSelector = { readonly name: string } | { readonly index: number };

/** Why a sheet selection was refused (`readXlsxSheet`). Agent-facing: codes only. */
export type SheetSelectCode =
  | "XLSX_SHEET_SELECTOR"
  | "XLSX_SHEET_COUNT_BOUND"
  | "XLSX_SHEET_INDEX_RANGE"
  | "XLSX_SHEET_NOT_FOUND"
  | "XLSX_SHEET_NAME_AMBIGUOUS"
  | "XLSX_SHEET_HIDDEN";

export const SHEET_SELECT_CODES: ReadonlySet<SheetSelectCode> = new Set<SheetSelectCode>([
  "XLSX_SHEET_SELECTOR",
  "XLSX_SHEET_COUNT_BOUND",
  "XLSX_SHEET_INDEX_RANGE",
  "XLSX_SHEET_NOT_FOUND",
  "XLSX_SHEET_NAME_AMBIGUOUS",
  "XLSX_SHEET_HIDDEN",
]);

/**
 * The most sheets a workbook may hold for `readXlsxSheet` to select from. The OSWorld Calc
 * tasks that need another sheet use two or three; 32 leaves an order of magnitude of
 * headroom while keeping name resolution trivially bounded.
 */
export const MAX_SELECTABLE_SHEETS = 32;

/** Excel's and Calc's longest sheet name is 31 characters; a longer selector names no sheet. */
const MAX_SHEET_NAME = 31;

/** A selected worksheet in the gate's cell model, and which sheet it was. */
export interface XlsxSheetDocument extends XlsxDocument {
  readonly sheet: { readonly index: number; readonly name: string };
}

const foldName = (name: string) => name.normalize("NFC").toLowerCase();

/** Validate a selector's shape; a refusal code, or undefined. */
function selectorProblem(selector: unknown): SheetSelectCode | undefined {
  if (typeof selector !== "object" || selector === null) return "XLSX_SHEET_SELECTOR";
  const keys = Object.keys(selector);
  if (keys.length !== 1) return "XLSX_SHEET_SELECTOR";
  const s = selector as Record<string, unknown>;
  if (keys[0] === "name") {
    const name = s.name;
    if (typeof name !== "string" || name === "" || [...name].length > MAX_SHEET_NAME)
      return "XLSX_SHEET_SELECTOR";
    return undefined;
  }
  if (keys[0] === "index") {
    const index = s.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
      return "XLSX_SHEET_SELECTOR";
    return undefined;
  }
  return "XLSX_SHEET_SELECTOR";
}

/**
 * Resolve a selector against the workbook's `<sheet>` elements (in order); the selected
 * position, or a thrown `XlsxError` with a `SheetSelectCode`.
 */
function resolveSheet(sheets: readonly XmlElement[], selector: SheetSelector): number {
  if (sheets.length > MAX_SELECTABLE_SHEETS) fail("XLSX_SHEET_COUNT_BOUND");
  let index: number;
  if ("index" in selector) {
    if (selector.index >= sheets.length) fail("XLSX_SHEET_INDEX_RANGE");
    index = selector.index;
  } else {
    const want = foldName(selector.name);
    const folded = sheets.flatMap((s, i) => {
      const name = s.attrs.get("name");
      return name !== undefined && foldName(name) === want ? [i] : [];
    });
    if (folded.length > 1) fail("XLSX_SHEET_NAME_AMBIGUOUS");
    const hit = folded[0];
    if (hit === undefined || sheets[hit]?.attrs.get("name") !== selector.name)
      fail("XLSX_SHEET_NOT_FOUND");
    index = hit;
  }
  const state = sheets[index]?.attrs.get("state");
  if (state !== undefined && state !== "visible") fail("XLSX_SHEET_HIDDEN");
  return index;
}

/**
 * Read a workbook's bytes into the gate's cell model. Throws `XlsxError` (a code only) on
 * anything malformed, truncated, encrypted, oversized, active or of an unexpected type.
 * Reads the FIRST worksheet; `readXlsxSheet` reads another one.
 */
export function readXlsxDocument(bytes: Uint8Array): XlsxDocument {
  return readWorkbook(bytes, undefined);
}

/**
 * Read one named or indexed worksheet of a workbook (#1192 slice 1; opt-in, unused by the R1
 * specs). Every check `readXlsxDocument` makes still runs over the whole package; on top, the
 * selection fails closed with a `SheetSelectCode` (see the module comment).
 */
export function readXlsxSheet(bytes: Uint8Array, selector: SheetSelector): XlsxSheetDocument {
  checkSheetSelector(selector);
  return readWorkbook(bytes, selector) as XlsxSheetDocument;
}

/** Throw `XlsxError` XLSX_SHEET_SELECTOR unless `selector` is a well-formed `SheetSelector`. */
export function checkSheetSelector(selector: unknown): asserts selector is SheetSelector {
  const problem = selectorProblem(selector);
  if (problem) fail(problem);
}

function readWorkbook(
  bytes: Uint8Array,
  selector: SheetSelector | undefined,
): XlsxDocument | XlsxSheetDocument {
  const entries = readZipEntries(bytes);
  if (!entries.has("[Content_Types].xml")) fail("XLSX_NOT_WORKBOOK");
  refuseActiveNames(entries);
  // LibreOffice's fixed part names only (see xlsx-parts.ts); no other entry is looked at.
  const partsRefusal = checkPartNames(entries.keys());
  if (partsRefusal) fail(partsRefusal);
  // Raw-byte pre-scan of EVERY part, before any XML parsing (see xlsx-prescan.ts). Every
  // entry the part-name check lets through is an XML part.
  for (const [name, data] of entries) {
    const refusal = prescanXmlPart(data, contentKindOf(name));
    if (refusal) fail(refusal);
  }
  // Parse every part exactly once; every reader below reads these trees, and `pinTrees`
  // checks the same trees (all of them) before anything is returned.
  const parts = new Map<string, XmlElement>();
  for (const [name, data] of entries) parts.set(name, parseXml(data));
  refuseExternalTargets(parts);
  const types = rootIn(parts.get("[Content_Types].xml") as XmlElement, NS.types, "Types");
  for (const node of [...elements(types, "Override"), ...elements(types, "Default")]) {
    const ct = node.attrs.get("ContentType")?.toLowerCase() ?? "";
    if (ct.includes("macroenabled") || ct.includes("vbaproject")) fail("XLSX_MACROS");
  }

  const office = [...relationships(parts, "").values()].filter(
    (r) => r.type === REL_TYPE.officeDocument,
  );
  if (office.length !== 1) fail("XLSX_NOT_WORKBOOK");
  const workbookName = (office[0] as Relationship).target;
  if (contentTypeOf(types, workbookName) !== WORKBOOK_CONTENT_TYPE) fail("XLSX_CONTENT_TYPE");
  const workbookRoot = parts.get(workbookName);
  if (!workbookRoot) fail("XLSX_NOT_WORKBOOK");
  const workbook = rootIn(workbookRoot, NS.main, "workbook");
  const rels = relationships(parts, workbookName);

  const pr = child(workbook, "workbookPr")?.attrs.get("date1904");
  let system: 1900 | 1904;
  if (pr === undefined || pr === "0" || pr === "false") system = 1900;
  else if (pr === "1" || pr === "true") system = 1904;
  else fail("XLSX_NOT_WORKBOOK");

  const sheetsEls = elements(workbook, "sheets");
  if (sheetsEls.length !== 1) fail("XLSX_NOT_WORKBOOK");
  const sheets = elements(sheetsEls[0] as XmlElement, "sheet");
  if (sheets.length === 0) fail("XLSX_NOT_WORKBOOK");
  // No sheet may hide elsewhere (for example inside an mc:AlternateContent branch).
  if (countNamed(workbook, "sheet") !== sheets.length) fail("XLSX_XML_UNSUPPORTED");
  const sheetRels = sheets.map((s) => {
    // r:id is in the relationships namespace, under whatever prefix is in scope at the
    // <sheet> (declared on the root, on <sheets>, or on the <sheet> itself, as openpyxl does).
    const id = nsAttr(s, NS.rel, "id");
    const rel = id === undefined ? undefined : rels.get(id);
    if (!rel) fail("XLSX_NOT_WORKBOOK");
    if (rel.type.endsWith("/macrosheet") || rel.type.endsWith("/xlMacrosheet")) fail("XLSX_MACROS");
    return rel;
  });
  const sheetRelsMap = new Map<string, RawRelationship[]>();
  const sheetDrawingIds = new Map<string, (string | undefined)[]>();
  const drawingRelsMap = new Map<string, RawRelationship[]>();
  const customXmlRelsMap = new Map<string, RawRelationship[]>();
  for (const [name, root] of parts) {
    if (SHEET_RELS_PART.test(name)) {
      const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
      sheetRelsMap.set(owner, rawRelationships(root));
    } else if (SHEET_PART.test(name)) {
      const drawings = elements(root, "drawing");
      if (drawings.length > 0)
        sheetDrawingIds.set(
          name,
          drawings.map((d) => d.attrs.get("r:id")),
        );
    } else if (DRAWING_RELS_PART.test(name)) {
      const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
      drawingRelsMap.set(owner, rawRelationships(root));
    } else if (CUSTOM_XML_RELS_PART.test(name)) {
      const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
      customXmlRelsMap.set(owner, rawRelationships(root));
    }
  }
  const relsRefusal = checkRelationships({
    names: entries.keys(),
    rootRels: rawRelationships(parts.get("_rels/.rels")),
    workbookRels: rawRelationships(parts.get("xl/_rels/workbook.xml.rels")),
    sheetIds: sheets.map((s) => s.attrs.get("r:id")),
    overrides: elements(types, "Override").map((o) => o.attrs.get("PartName")),
    sheetRels: sheetRelsMap,
    sheetDrawingIds,
    drawingRels: drawingRelsMap,
    customXmlRels: customXmlRelsMap,
  });
  if (relsRefusal) fail(relsRefusal);
  // Narrow content-type and root-element checks for every optional benign part (#1199).
  for (const [name, root] of parts) {
    if (name === "docProps/custom.xml") {
      if (
        overrideContentTypeOf(types, name) !== CUSTOM_PROPS_CONTENT_TYPE ||
        root.local !== "Properties" ||
        root.ns !== CUSTOM_PROPS_NS
      )
        fail("XLSX_CONTENT_TYPE");
    } else if (DRAWING_PART.test(name)) {
      if (
        overrideContentTypeOf(types, name) !== DRAWING_CONTENT_TYPE ||
        root.local !== "wsDr" ||
        root.ns !== DRAWING_NS
      )
        fail("XLSX_CONTENT_TYPE");
    } else if (CUSTOM_XML_ITEM_PART.test(name)) {
      if (contentTypeOf(types, name) !== "application/xml") fail("XLSX_CONTENT_TYPE");
    } else if (CUSTOM_XML_PROPS_PART.test(name)) {
      if (
        overrideContentTypeOf(types, name) !== CUSTOM_XML_PROPS_CONTENT_TYPE ||
        root.local !== "datastoreItem" ||
        root.ns !== CUSTOM_XML_NS
      )
        fail("XLSX_CONTENT_TYPE");
    }
  }
  // The default read is the first sheet, exactly as before; a selector picks another one.
  const selected = selector === undefined ? 0 : resolveSheet(sheets, selector);
  const first = sheetRels[selected] as Relationship;
  if (first.type !== REL_TYPE.worksheet) fail("XLSX_NOT_WORKBOOK");

  const sharedRel = [...rels.values()].filter((r) => r.type === REL_TYPE.sharedStrings);
  const stylesRel = [...rels.values()].filter((r) => r.type === REL_TYPE.styles);
  if (sharedRel.length > 1 || stylesRel.length > 1) fail("XLSX_NOT_WORKBOOK");
  const part = (rel: Relationship | undefined, local: string) => {
    if (!rel) return undefined;
    const root = parts.get(rel.target);
    if (!root) fail("XLSX_NOT_WORKBOOK");
    return rootIn(root, NS.main, local);
  };
  const sstXml = part(sharedRel[0], "sst");
  const shared = sstXml ? sharedStrings(sstXml) : [];
  const styles = readStyles(part(stylesRel[0], "styleSheet"));

  const sheetXml = part(first, "worksheet") as XmlElement;
  const { cells, numbers, ungradedDates } = readSheetCells(sheetXml, shared, styles, system);
  // The element tree of every part, pinned (see xlsx-tree.ts). The readers above walk down
  // from each root and see only the paths they read; the independent grader regex-scans the
  // whole text of a part. Without this pin, a decoy nested inside an element the readers
  // skip would be read by the grader and never by the gate (round 1, D1 V1-V5). It runs
  // last so the readers' own, more specific codes win where both refuse.
  pinTrees(parts);
  if (selector === undefined) return { cells, numbers, ungradedDates, sheetCount: sheets.length };
  const name = (sheets[selected] as XmlElement).attrs.get("name") ?? "";
  return {
    cells,
    numbers,
    ungradedDates,
    sheetCount: sheets.length,
    sheet: { index: selected, name },
  };
}

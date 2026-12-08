/**
 * Fixed part names and relationships (TIF-274 prerequisite, replaces #503's D8 gap).
 *
 * #503 found parts by following relationships wherever they pointed, and never looked at
 * entries no relationship referenced. The independent grader reads FIXED names
 * (`xl/workbook.xml`, `xl/sharedStrings.xml`, `xl/styles.xml`). So a relationship moved to a
 * copy, with a decoy left at the canonical name, made the two read different parts (P14,
 * P15). Here the package must be exactly the parts LibreOffice Calc writes, at the names it
 * writes them, each referenced by exactly the relationship LibreOffice writes for it:
 *
 *   [Content_Types].xml            required (missing: the reader's XLSX_NOT_WORKBOOK)
 *   _rels/.rels                    required: officeDocument -> xl/workbook.xml (exactly one),
 *                                  core-properties -> docProps/core.xml,
 *                                  extended-properties -> docProps/app.xml
 *   xl/workbook.xml                required
 *   xl/_rels/workbook.xml.rels     required: worksheet -> worksheets/sheetN.xml (one or more),
 *                                  styles -> styles.xml, sharedStrings -> sharedStrings.xml,
 *                                  theme -> theme/theme1.xml (each at most once)
 *   xl/worksheets/sheetN.xml       N >= 1, each referenced by a <sheet> of the workbook
 *   xl/worksheets/_rels/sheetN.xml.rels   optional, only drawing -> ../drawings/drawingM.xml
 *   xl/drawings/drawingN.xml       optional, referenced by a worksheet's <drawing r:id> and rels
 *   xl/drawings/_rels/drawingN.xml.rels   optional, empty rels for a referenced drawing
 *   xl/styles.xml, xl/sharedStrings.xml, xl/theme/theme1.xml,
 *   docProps/core.xml, docProps/app.xml, docProps/custom.xml    optional
 *   customXml/itemN.xml, customXml/itemPropsN.xml,
 *   customXml/_rels/itemN.xml.rels optional, package-level customXml -> (../)?customXml/itemN.xml
 *
 * Any other entry (XLSX_PART_UNEXPECTED), any relationship of another type or with another
 * target string, a duplicate id or a second relationship to one part (XLSX_REL_TARGET), and
 * any part, content-type override or worksheet relationship nothing references (a decoy;
 * XLSX_PART_UNREFERENCED) is refused. Codes only.
 *
 * Pure functions over names and plain relationship records: no XML here. The records are the
 * caller's view of each relationships part's DIRECT children only; a <Relationship> nested
 * inside another (round 1, V5) is not in them, and is refused by the element-tree pin
 * (xlsx-tree.ts: nothing may sit inside a <Relationship>, <Override> or <Default>).
 */

export type PartsCode = "XLSX_PART_UNEXPECTED" | "XLSX_REL_TARGET" | "XLSX_PART_UNREFERENCED";

export const SHEET_PART = /^xl\/worksheets\/sheet[1-9][0-9]*\.xml$/;
export const SHEET_RELS_PART = /^xl\/worksheets\/_rels\/sheet[1-9][0-9]*\.xml\.rels$/;
export const DRAWING_PART = /^xl\/drawings\/drawing[1-9][0-9]*\.xml$/;
export const DRAWING_RELS_PART = /^xl\/drawings\/_rels\/drawing[1-9][0-9]*\.xml\.rels$/;
export const CUSTOM_XML_ITEM_PART = /^customXml\/item[1-9][0-9]*\.xml$/;
export const CUSTOM_XML_PROPS_PART = /^customXml\/itemProps[1-9][0-9]*\.xml$/;
export const CUSTOM_XML_RELS_PART = /^customXml\/_rels\/item[1-9][0-9]*\.xml\.rels$/;

/** The base entries a LibreOffice workbook holds, besides its worksheets and optional benign parts. */
export const FIXED_PARTS: ReadonlySet<string> = new Set([
  "[Content_Types].xml",
  "_rels/.rels",
  "xl/workbook.xml",
  "xl/_rels/workbook.xml.rels",
  "xl/styles.xml",
  "xl/sharedStrings.xml",
  "xl/theme/theme1.xml",
  "docProps/core.xml",
  "docProps/app.xml",
]);

/** Optional benign fixed parts allowed beyond LibreOffice's base set (#1199). */
export const OPTIONAL_FIXED_PARTS: ReadonlySet<string> = new Set(["docProps/custom.xml"]);

const OD = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/**
 * Relationship types, by owner, and the exact Target string each must carry (a regex where
 * the number varies). LibreOffice writes core-properties under the lowercase `officedocument`
 * URI; the package URI is the standard one: both are accepted. LibreOffice's package-level
 * customXml relationships may carry a single leading `../` (`../customXml/itemN.xml`).
 */
const ROOT_RELS: ReadonlyMap<string, string | RegExp> = new Map<string, string | RegExp>([
  [`${OD}/officeDocument`, "xl/workbook.xml"],
  [`${OD}/extended-properties`, "docProps/app.xml"],
  [`${OD}/custom-properties`, "docProps/custom.xml"],
  [`${OD}/customXml`, /^(?:\.\.\/)?customXml\/item[1-9][0-9]*\.xml$/],
  [
    "http://schemas.openxmlformats.org/officedocument/2006/relationships/metadata/core-properties",
    "docProps/core.xml",
  ],
  [
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
    "docProps/core.xml",
  ],
]);
const WORKBOOK_RELS: ReadonlyMap<string, string | RegExp> = new Map<string, string | RegExp>([
  [`${OD}/worksheet`, /^worksheets\/sheet[1-9][0-9]*\.xml$/],
  [`${OD}/styles`, "styles.xml"],
  [`${OD}/sharedStrings`, "sharedStrings.xml"],
  [`${OD}/theme`, "theme/theme1.xml"],
]);
const WORKSHEET_RELS: ReadonlyMap<string, string | RegExp> = new Map<string, string | RegExp>([
  [`${OD}/drawing`, /^\.\.\/drawings\/drawing[1-9][0-9]*\.xml$/],
]);
const DRAWING_ALLOWED_RELS: ReadonlyMap<string, string | RegExp> = new Map();
const CUSTOM_XML_ALLOWED_RELS: ReadonlyMap<string, string | RegExp> = new Map<
  string,
  string | RegExp
>([[`${OD}/customXmlProps`, /^itemProps[1-9][0-9]*\.xml$/]]);

/** A relationship as written: its raw attributes, no resolution. */
export interface RawRelationship {
  readonly id: string | undefined;
  readonly type: string | undefined;
  readonly target: string | undefined;
  /** Any attribute besides Id, Type and Target (TargetMode included). */
  readonly extraAttributes: number;
}

/**
 * Every entry must be a fixed part, a worksheet, or a narrowly allowed benign part
 * (`docProps/custom.xml`, `xl/drawings/drawingN.xml` + rels, `customXml/itemN.xml` + props/rels).
 * (A required part that is missing is the reader's XLSX_NOT_WORKBOOK.)
 */
export function checkPartNames(names: Iterable<string>): PartsCode | undefined {
  for (const name of names) {
    if (
      !FIXED_PARTS.has(name) &&
      !OPTIONAL_FIXED_PARTS.has(name) &&
      !SHEET_PART.test(name) &&
      !SHEET_RELS_PART.test(name) &&
      !DRAWING_PART.test(name) &&
      !DRAWING_RELS_PART.test(name) &&
      !CUSTOM_XML_ITEM_PART.test(name) &&
      !CUSTOM_XML_PROPS_PART.test(name) &&
      !CUSTOM_XML_RELS_PART.test(name)
    )
      return "XLSX_PART_UNEXPECTED";
  }
  return undefined;
}

/**
 * Check all relationship parts against LibreOffice's, and that every part is referenced.
 *
 * `rootRels` and `workbookRels` are the raw relationships of `_rels/.rels` and
 * `xl/_rels/workbook.xml.rels`; `sheetIds` the `r:id` of every `<sheet>` in the workbook, in
 * order; `overrides` every content-type Override PartName; `names` every entry. Optional maps
 * carry worksheet rels/drawing ids, drawing rels, and customXml item rels.
 */
export function checkRelationships(input: {
  readonly names: Iterable<string>;
  readonly rootRels: readonly RawRelationship[];
  readonly workbookRels: readonly RawRelationship[];
  readonly sheetIds: readonly (string | undefined)[];
  readonly overrides: readonly (string | undefined)[];
  readonly sheetRels?: ReadonlyMap<string, readonly RawRelationship[]>;
  readonly sheetDrawingIds?: ReadonlyMap<string, readonly (string | undefined)[]>;
  readonly drawingRels?: ReadonlyMap<string, readonly RawRelationship[]>;
  readonly customXmlRels?: ReadonlyMap<string, readonly RawRelationship[]>;
}): PartsCode | undefined {
  const names = new Set(input.names);
  // The package's own parts are referenced by the package; everything else by a relationship.
  const referenced = new Set<string>([
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/_rels/workbook.xml.rels",
  ]);

  const walk = (
    rels: readonly RawRelationship[],
    allowed: ReadonlyMap<string, string | RegExp>,
    resolve: (type: string, target: string) => string,
  ): Map<string, string> | PartsCode => {
    const ids = new Map<string, string>();
    for (const rel of rels) {
      const { id, type, target } = rel;
      if (id === undefined || type === undefined || target === undefined) return "XLSX_REL_TARGET";
      if (rel.extraAttributes > 0) return "XLSX_REL_TARGET";
      const want = allowed.get(type);
      if (want === undefined) return "XLSX_REL_TARGET";
      if (typeof want === "string" ? target !== want : !want.test(target)) return "XLSX_REL_TARGET";
      const part = resolve(type, target);
      if (ids.has(id) || referenced.has(part)) return "XLSX_REL_TARGET";
      ids.set(id, part);
      referenced.add(part);
    }
    return ids;
  };

  const root = walk(input.rootRels, ROOT_RELS, (type, target) =>
    type === `${OD}/customXml` && target.startsWith("../") ? target.slice(3) : target,
  );
  if (typeof root === "string") return root;
  // (A second officeDocument relationship is a second relationship to xl/workbook.xml,
  // refused above; none at all is the reader's XLSX_NOT_WORKBOOK.)
  const workbook = walk(input.workbookRels, WORKBOOK_RELS, (_type, target) => `xl/${target}`);
  if (typeof workbook === "string") return workbook;

  // Every worksheet relationship is a <sheet> of the workbook, and every <sheet> names one.
  const sheetParts = new Set<string>();
  for (const id of input.sheetIds) {
    const part = id === undefined ? undefined : workbook.get(id);
    if (part === undefined || !SHEET_PART.test(part) || sheetParts.has(part))
      return "XLSX_REL_TARGET";
    sheetParts.add(part);
  }
  for (const part of workbook.values())
    if (SHEET_PART.test(part) && !sheetParts.has(part)) return "XLSX_PART_UNREFERENCED";

  // Worksheet relationships (`xl/worksheets/_rels/sheetN.xml.rels`) -> drawings only, each
  // referenced by `<drawing r:id="..."/>` in that worksheet.
  const drawingParts = new Set<string>();
  const sheetDrawingRels = new Map<string, Map<string, string>>();
  for (const name of names) {
    if (!SHEET_RELS_PART.test(name)) continue;
    const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
    if (!sheetParts.has(owner)) return "XLSX_PART_UNREFERENCED";
    referenced.add(name);
    const walked = walk(
      input.sheetRels?.get(owner) ?? [],
      WORKSHEET_RELS,
      (_type, target) => `xl/${target.slice(3)}`,
    );
    if (typeof walked === "string") return walked;
    sheetDrawingRels.set(owner, walked);
    for (const part of walked.values()) drawingParts.add(part);
  }
  const usedDrawings = new Set<string>();
  for (const [owner, ids] of input.sheetDrawingIds ?? []) {
    if (!sheetParts.has(owner)) return "XLSX_REL_TARGET";
    const ownerRels = sheetDrawingRels.get(owner);
    for (const id of ids) {
      const part = id === undefined ? undefined : ownerRels?.get(id);
      if (part === undefined || !DRAWING_PART.test(part) || usedDrawings.has(part))
        return "XLSX_REL_TARGET";
      usedDrawings.add(part);
    }
  }
  for (const part of drawingParts) if (!usedDrawings.has(part)) return "XLSX_PART_UNREFERENCED";

  // Drawing relationships (`xl/drawings/_rels/drawingN.xml.rels`): only for referenced drawings,
  // with no unexpected or external relationships.
  for (const name of names) {
    if (!DRAWING_RELS_PART.test(name)) continue;
    const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
    if (!usedDrawings.has(owner)) return "XLSX_PART_UNREFERENCED";
    referenced.add(name);
    const walked = walk(
      input.drawingRels?.get(owner) ?? [],
      DRAWING_ALLOWED_RELS,
      (_t, target) => `xl/drawings/${target}`,
    );
    if (typeof walked === "string") return walked;
  }

  // CustomXml item relationships (`customXml/_rels/itemN.xml.rels`): only for referenced items,
  // targeting sibling `itemPropsM.xml` via `customXmlProps`.
  for (const name of names) {
    if (!CUSTOM_XML_RELS_PART.test(name)) continue;
    const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
    if (!referenced.has(owner) || !CUSTOM_XML_ITEM_PART.test(owner))
      return "XLSX_PART_UNREFERENCED";
    referenced.add(name);
    const walked = walk(
      input.customXmlRels?.get(owner) ?? [],
      CUSTOM_XML_ALLOWED_RELS,
      (_t, target) => `customXml/${target}`,
    );
    if (typeof walked === "string") return walked;
  }

  // Every entry is referenced: no decoy left at a canonical or any other name. (A referenced
  // part that is missing is the reader's XLSX_NOT_WORKBOOK when it would read it.)
  for (const name of names) if (!referenced.has(name)) return "XLSX_PART_UNREFERENCED";
  // Every content-type override names an entry that is there.
  for (const o of input.overrides) {
    if (o === undefined || !o.startsWith("/") || !names.has(o.slice(1)))
      return "XLSX_PART_UNREFERENCED";
  }
  return undefined;
}

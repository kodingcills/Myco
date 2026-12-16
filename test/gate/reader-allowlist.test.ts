/**
 * #1199: Narrow allowlist for benign parts in real LibreOffice/Excel OOXML files, plus
 * root-cause regressions and one-or-more mutants per allowance proving that disguised fakes
 * under every allowed name are still refused.
 */
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readDocxDocument } from "../../src/gate/docx-document.ts";
import { OoxmlError } from "../../src/gate/ooxml-package.ts";
import { xlsxSeedDiff } from "../../src/gate/osworld-seed-diff.ts";
import { readPptxDocument } from "../../src/gate/pptx-document.ts";
import {
  readXlsxDocument,
  readZipEntries,
  XLSX_LIMITS,
  XlsxError,
} from "../../src/gate/xlsx-document.ts";
import { prescanXmlPart } from "../../src/gate/xlsx-prescan.ts";
import { readXlsxStructure } from "../../src/gate/xlsx-structure.ts";
import { cellKey, type XlsxCell, xlsxEntries } from "../../src/tasks/calc-xlsxgen.ts";
import { writeZip } from "../../src/tasks/writer-docgen.ts";
import { ap, docx, para, pptx, rPr, run, SLIDE_H, SLIDE_W, sp } from "./ooxml-fixtures.ts";
import {
  editOnce,
  gateOn,
  graderOn,
  loEdit,
  loText,
  loWith,
  ROOT_RELS,
  SHEET1,
  STYLES,
  TYPES,
  WB_RELS,
  WORKBOOK,
} from "./xlsx-lo-mutate.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

const OD = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CUSTOM_PROPS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
const CUSTOM_PROPS_CT = "application/vnd.openxmlformats-officedocument.custom-properties+xml";
const CUSTOM_XML_NS = "http://schemas.openxmlformats.org/officeDocument/2006/customXml";
const CUSTOM_XML_PROPS_CT = "application/vnd.openxmlformats-officedocument.customXmlProperties+xml";
const DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const DRAWING_CT = "application/vnd.openxmlformats-officedocument.drawing+xml";

const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const DECL_PKG = '<?xml version="1.0" encoding="UTF-8"?>\n';

const VALID_CUSTOM_PROPS = `${DECL}<Properties xmlns="${CUSTOM_PROPS_NS}" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"></Properties>`;
const VALID_DRAWING_EMPTY = `${DECL}<xdr:wsDr xmlns:xdr="${DRAWING_NS}" xmlns:a="${A_NS}"/>`;
const VALID_DRAWING_PIC = `${DECL}<xdr:wsDr xmlns:xdr="${DRAWING_NS}" xmlns:a="${A_NS}"><xdr:twoCellAnchor><xdr:pic><xdr:blipFill><a:blip/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>`;
const VALID_DRAWING_SHAPE = `${DECL}<xdr:wsDr xmlns:xdr="${DRAWING_NS}" xmlns:a="${A_NS}"><xdr:twoCellAnchor><xdr:sp/></xdr:twoCellAnchor></xdr:wsDr>`;
const VALID_CUSTOM_XML_ITEM = `${DECL_PKG}<FormTemplates xmlns="http://schemas.microsoft.com/sharepoint/v3/contenttype/forms"><Display>Form</Display></FormTemplates>`;
const VALID_CUSTOM_XML_ITEM_PI = `${DECL_PKG}<?mso-contentType ?><FormTemplates xmlns="http://schemas.microsoft.com/sharepoint/v3/contenttype/forms"><Display>Form</Display></FormTemplates>`;
const VALID_CUSTOM_XML_ITEM_PI_NOSPACE = `<?mso-contentType?><FormTemplates xmlns="http://schemas.microsoft.com/sharepoint/v3/contenttype/forms"><Display>Form</Display></FormTemplates>`;
const VALID_CUSTOM_XML_PROPS = `${DECL_PKG}<ds:datastoreItem xmlns:ds="${CUSTOM_XML_NS}" ds:itemID="{10F6F3FF-A170-4132-9A3A-417413122759}"/>`;
const VALID_CUSTOM_XML_RELS = `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/customXmlProps" Target="itemProps1.xml"/>\n</Relationships>`;

function xlsxCode(bytes: Uint8Array): string {
  try {
    readXlsxDocument(bytes);
    return "read";
  } catch (err) {
    if (err instanceof XlsxError) return err.code;
    throw err;
  }
}

function structCode(bytes: Uint8Array): string {
  try {
    readXlsxStructure(bytes);
    return "read";
  } catch (err) {
    if (err instanceof OoxmlError) return err.code;
    throw err;
  }
}

function pptxCode(bytes: Uint8Array): string {
  try {
    readPptxDocument(bytes);
    return "read";
  } catch (err) {
    if (err instanceof OoxmlError) return err.code;
    throw err;
  }
}

function docxCode(bytes: Uint8Array): string {
  try {
    readDocxDocument(bytes);
    return "read";
  } catch (err) {
    if (err instanceof OoxmlError) return err.code;
    throw err;
  }
}

/** Patch entries of an existing zip archive (preserving all other entries). */
function patchZip(
  base: Uint8Array,
  patches: Readonly<Record<string, Uint8Array | string | null>>,
  deflateEntries?: ReadonlySet<string>,
): Uint8Array {
  const map = readZipEntries(base);
  for (const [k, v] of Object.entries(patches)) {
    if (v === null) map.delete(k);
    else map.set(k, typeof v === "string" ? enc(v) : v);
  }
  return writeZip(
    [...map.entries()].map(([name, data]) => ({
      name,
      data,
      ...(deflateEntries?.has(name) ? { compress: true } : {}),
    })),
  );
}

/** Build a zip with one raw deflated entry (for zip-bomb ratio mutants without writing 20MB uncompressed). */
function zipWithBombEntry(base: Uint8Array, entryName: string, sizeBytes: number): Uint8Array {
  const payload = new Uint8Array(sizeBytes).fill(0x20); // highly compressible spaces
  // Confirm the deflated ratio exceeds maxRatio (100x) and size > ratioGraceBytes (256 KiB).
  const deflated = deflateRawSync(payload);
  expect(payload.length).toBeGreaterThan(XLSX_LIMITS.ratioGraceBytes);
  expect(payload.length).toBeGreaterThan(deflated.length * XLSX_LIMITS.maxRatio);
  const map = readZipEntries(base);
  map.set(entryName, payload);
  return writeZip(
    [...map.entries()].map(([name, data]) => ({
      name,
      data,
      compress: name === entryName,
    })),
  );
}

function withDocPropsCustom(opts?: {
  content?: string;
  contentType?: string;
  skipRel?: boolean;
  skipOverride?: boolean;
  extraRelAttr?: string;
}): Uint8Array {
  const rel = `<Relationship Id="rId4" Type="${OD}/custom-properties" Target="docProps/custom.xml"${opts?.extraRelAttr ?? ""}/>`;
  const override = `<Override PartName="/docProps/custom.xml" ContentType="${opts?.contentType ?? CUSTOM_PROPS_CT}"/>`;
  return loWith({
    ...(opts?.skipRel
      ? {}
      : {
          [ROOT_RELS]: editOnce(
            loText(ROOT_RELS),
            "\n</Relationships>",
            `${rel}\n</Relationships>`,
          ),
        }),
    ...(opts?.skipOverride
      ? {}
      : { [TYPES]: editOnce(loText(TYPES), "\n</Types>", `${override}\n</Types>`) }),
    "docProps/custom.xml": opts?.content ?? VALID_CUSTOM_PROPS,
  });
}

function withXlsxDrawing(opts?: {
  drawingXml?: string;
  contentType?: string;
  skipOverride?: boolean;
  skipSheetTag?: boolean;
  sheetRelsXml?: string;
  drawingRelsXml?: string;
}): Uint8Array {
  const sheetRels =
    opts?.sheetRelsXml ??
    `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="../drawings/drawing1.xml"/>\n</Relationships>`;
  const override = `<Override PartName="/xl/drawings/drawing1.xml" ContentType="${opts?.contentType ?? DRAWING_CT}"/>`;
  const relsOverride = `<Override PartName="/xl/worksheets/_rels/sheet1.xml.rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`;
  return loWith({
    ...(opts?.skipSheetTag
      ? {}
      : {
          [SHEET1]: editOnce(loText(SHEET1), "</worksheet>", '<drawing r:id="rId1"/></worksheet>'),
        }),
    "xl/worksheets/_rels/sheet1.xml.rels": sheetRels,
    "xl/drawings/drawing1.xml": opts?.drawingXml ?? VALID_DRAWING_EMPTY,
    ...(opts?.drawingRelsXml !== undefined
      ? { "xl/drawings/_rels/drawing1.xml.rels": opts.drawingRelsXml }
      : {}),
    [TYPES]: editOnce(
      loText(TYPES),
      "\n</Types>",
      `${relsOverride}${opts?.skipOverride ? "" : override}\n</Types>`,
    ),
  });
}

function withXlsxCustomXml(opts?: {
  target?: string;
  itemXml?: string;
  propsXml?: string;
  itemRelsXml?: string;
  itemCt?: string;
  propsCt?: string;
  rootRelExtra?: string;
}): Uint8Array {
  const rel = `<Relationship Id="rId4" Type="${OD}/customXml" Target="${opts?.target ?? "../customXml/item1.xml"}"${opts?.rootRelExtra ?? ""}/>`;
  const overrides = [
    opts?.itemCt !== undefined
      ? `<Override PartName="/customXml/item1.xml" ContentType="${opts.itemCt}"/>`
      : "",
    `<Override PartName="/customXml/itemProps1.xml" ContentType="${opts?.propsCt ?? CUSTOM_XML_PROPS_CT}"/>`,
  ].join("");
  return loWith({
    [ROOT_RELS]: editOnce(loText(ROOT_RELS), "\n</Relationships>", `${rel}\n</Relationships>`),
    [TYPES]: editOnce(loText(TYPES), "\n</Types>", `${overrides}\n</Types>`),
    "customXml/item1.xml": opts?.itemXml ?? VALID_CUSTOM_XML_ITEM,
    "customXml/itemProps1.xml": opts?.propsXml ?? VALID_CUSTOM_XML_PROPS,
    "customXml/_rels/item1.xml.rels": opts?.itemRelsXml ?? VALID_CUSTOM_XML_RELS,
  });
}

const baseDeck = () =>
  pptx([{ tree: sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([["Hello", rPr("")]])) }]);

function pptxWithCustomXml(opts?: {
  rootTarget?: string;
  rootType?: string;
  rootExtra?: string;
  itemXml?: string;
  propsXml?: string;
  itemRelsXml?: string;
  itemCt?: string;
  propsCt?: string;
  extraEntry?: [string, string];
}): Uint8Array {
  const base = baseDeck();
  const entries = readZipEntries(base);
  const rootRels = dec(entries.get("_rels/.rels") as Uint8Array).replace(
    "</Relationships>",
    `<Relationship Id="rId9" Type="${opts?.rootType ?? `${OD}/customXml`}" Target="${opts?.rootTarget ?? "../customXml/item1.xml"}"${opts?.rootExtra ?? ""}/></Relationships>`,
  );
  const types = dec(entries.get("[Content_Types].xml") as Uint8Array).replace(
    "</Types>",
    `${opts?.itemCt ? `<Override PartName="/customXml/item1.xml" ContentType="${opts.itemCt}"/>` : ""}<Override PartName="/customXml/itemProps1.xml" ContentType="${opts?.propsCt ?? CUSTOM_XML_PROPS_CT}"/></Types>`,
  );
  return patchZip(base, {
    "_rels/.rels": rootRels,
    "[Content_Types].xml": types,
    "customXml/item1.xml": opts?.itemXml ?? VALID_CUSTOM_XML_ITEM_PI,
    "customXml/itemProps1.xml": opts?.propsXml ?? VALID_CUSTOM_XML_PROPS,
    "customXml/_rels/item1.xml.rels": opts?.itemRelsXml ?? VALID_CUSTOM_XML_RELS,
    ...(opts?.extraEntry ? { [opts.extraEntry[0]]: opts.extraEntry[1] } : {}),
  });
}

// ---------------------------------------------------------------------------
// 1. docProps/custom.xml
// ---------------------------------------------------------------------------

describe("#1199 allowance 1: docProps/custom.xml", () => {
  it("accepts a real LibreOffice workbook carrying docProps/custom.xml, and the grader agrees", async () => {
    const bytes = withDocPropsCustom();
    expect(xlsxCode(bytes)).toBe("read");
    expect((await gateOn(bytes)).verdict).toBe("verified");
    expect(graderOn(bytes)).toBe("pass");
  });

  it("mutants (xlsx): disguised fakes under docProps/custom.xml are refused", () => {
    // Non-XML bytes
    expect(xlsxCode(withDocPropsCustom({ content: "NOT XML AT ALL" }))).toBe("XLSX_PRESCAN_DECL");
    // Wrong content type override
    expect(xlsxCode(withDocPropsCustom({ contentType: "application/xml" }))).toBe(
      "XLSX_CONTENT_TYPE",
    );
    // Missing content type override
    expect(xlsxCode(withDocPropsCustom({ skipOverride: true }))).toBe("XLSX_CONTENT_TYPE");
    // Wrong root element (decoy workbook/worksheet)
    expect(
      xlsxCode(
        withDocPropsCustom({
          content: `${DECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
        }),
      ),
    ).toBe("XLSX_CONTENT_TYPE");
    // Decoy structural element nested inside valid Properties root
    expect(
      xlsxCode(
        withDocPropsCustom({
          content: `${DECL}<Properties xmlns="${CUSTOM_PROPS_NS}"><sheetData/></Properties>`,
        }),
      ),
    ).toBe("XLSX_TREE_ELEMENT");
    // Unreferenced docProps/custom.xml (no package relationship)
    expect(xlsxCode(withDocPropsCustom({ skipRel: true }))).toBe("XLSX_PART_UNREFERENCED");
    // External relationship on docProps/custom.xml
    expect(xlsxCode(withDocPropsCustom({ extraRelAttr: ' TargetMode="External"' }))).toBe(
      "XLSX_EXTERNAL_LINK",
    );
    // Unexpected docProps/_rels/custom.xml.rels
    expect(
      xlsxCode(
        patchZip(withDocPropsCustom(), {
          "docProps/_rels/custom.xml.rels": `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`,
        }),
      ),
    ).toBe("XLSX_PART_UNEXPECTED");
    // Oversized / zip bomb under docProps/custom.xml
    expect(
      xlsxCode(zipWithBombEntry(withDocPropsCustom(), "docProps/custom.xml", 512 * 1024)),
    ).toBe("XLSX_RATIO_EXCEEDED");
  });

  it("mutants (docx/pptx via ooxml-package): valid docProps/custom.xml accepted, disguised fakes refused", () => {
    const base = docx({ body: para(run("Hello")) });
    const entries = readZipEntries(base);
    const valid = patchZip(base, {
      "_rels/.rels": dec(entries.get("_rels/.rels") as Uint8Array).replace(
        "</Relationships>",
        `<Relationship Id="rId9" Type="${OD}/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
      ),
      "[Content_Types].xml": dec(entries.get("[Content_Types].xml") as Uint8Array).replace(
        "</Types>",
        `<Override PartName="/docProps/custom.xml" ContentType="${CUSTOM_PROPS_CT}"/></Types>`,
      ),
      "docProps/custom.xml": VALID_CUSTOM_PROPS,
    });
    expect(docxCode(valid)).toBe("read");
    // Not XML
    expect(docxCode(patchZip(valid, { "docProps/custom.xml": "plain text not xml" }))).toBe(
      "OOXML_XML_MALFORMED",
    );
    // Wrong content type
    expect(
      docxCode(
        patchZip(valid, {
          "[Content_Types].xml": dec(
            readZipEntries(valid).get("[Content_Types].xml") as Uint8Array,
          ).replace(CUSTOM_PROPS_CT, "application/xml"),
        }),
      ),
    ).toBe("OOXML_CONTENT_TYPE");
    // External relationship carried by docProps/_rels/custom.xml.rels
    expect(
      docxCode(
        patchZip(valid, {
          "docProps/_rels/custom.xml.rels": `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_EXTERNAL_LINK");
    // Zip bomb
    expect(docxCode(zipWithBombEntry(valid, "docProps/custom.xml", 512 * 1024))).toBe(
      "OOXML_RATIO_EXCEEDED",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. customXml/item*.xml, customXml/itemProps*.xml, and their _rels
// ---------------------------------------------------------------------------

describe("#1199 allowance 2: customXml/item*, itemProps*, and _rels", () => {
  it("accepts package-level ../customXml/item*.xml in pptx (with SharePoint mso-contentType PI) and xlsx", async () => {
    expect(pptxCode(pptxWithCustomXml())).toBe("read");
    expect(pptxCode(pptxWithCustomXml({ itemXml: VALID_CUSTOM_XML_ITEM_PI_NOSPACE }))).toBe("read");
    expect(pptxCode(pptxWithCustomXml({ rootTarget: "customXml/item1.xml" }))).toBe("read");

    const x = withXlsxCustomXml();
    expect(xlsxCode(x)).toBe("read");
    expect((await gateOn(x)).verdict).toBe("verified");
    expect(graderOn(x)).toBe("pass");
  });

  it("mutants (pptx/ooxml): disguised fakes and external targets under customXml are refused", () => {
    // External target in _rels/.rels
    expect(
      pptxCode(
        pptxWithCustomXml({
          rootTarget: "https://evil.example/item1.xml",
          rootExtra: ' TargetMode="External"',
        }),
      ),
    ).toBe("OOXML_EXTERNAL_LINK");
    // External target inside customXml/_rels/item1.xml.rels (even with hyperlink type!)
    expect(
      pptxCode(
        pptxWithCustomXml({
          itemRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_EXTERNAL_LINK");
    // Path traversal climbing above root for non-customXml or non-item target
    expect(pptxCode(pptxWithCustomXml({ rootTarget: "../ppt/presentation.xml" }))).toBe(
      "OOXML_REL_TARGET",
    );
    expect(pptxCode(pptxWithCustomXml({ rootTarget: "../../customXml/item1.xml" }))).toBe(
      "OOXML_REL_TARGET",
    );
    expect(pptxCode(pptxWithCustomXml({ rootTarget: "../customXml/item0.xml" }))).toBe(
      "OOXML_REL_TARGET",
    );
    expect(
      pptxCode(
        pptxWithCustomXml({
          rootType: `${OD}/extended-properties`,
          rootTarget: "../customXml/item1.xml",
        }),
      ),
    ).toBe("OOXML_REL_TARGET");
    // Disallowed PI / DTD / non-XML inside customXml/item1.xml
    expect(pptxCode(pptxWithCustomXml({ itemXml: `${DECL_PKG}<?evil payload?><a/>` }))).toBe(
      "OOXML_XML_UNSUPPORTED",
    );
    expect(
      pptxCode(pptxWithCustomXml({ itemXml: `${DECL_PKG}<!DOCTYPE a [<!ENTITY x "y">]><a/>` })),
    ).toBe("OOXML_DTD");
    expect(pptxCode(pptxWithCustomXml({ itemXml: "not xml" }))).toBe("OOXML_XML_MALFORMED");
    // Wrong content type on item or itemProps
    expect(pptxCode(pptxWithCustomXml({ itemCt: "application/octet-stream" }))).toBe(
      "OOXML_CONTENT_TYPE",
    );
    expect(pptxCode(pptxWithCustomXml({ propsCt: "application/xml" }))).toBe("OOXML_CONTENT_TYPE");
    // Unexpected file under customXml/
    expect(pptxCode(pptxWithCustomXml({ extraEntry: ["customXml/evil.xml", "<a/>"] }))).toBe(
      "OOXML_PART_UNEXPECTED",
    );
    // Zip bomb under customXml/item1.xml
    expect(pptxCode(zipWithBombEntry(pptxWithCustomXml(), "customXml/item1.xml", 512 * 1024))).toBe(
      "OOXML_RATIO_EXCEEDED",
    );
    // V3: internal relationship in customXml/_rels/item1.xml.rels with wrong type or non-itemProps target
    expect(
      pptxCode(
        pptxWithCustomXml({
          itemRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/officeDocument" Target="itemProps1.xml"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_REL_TARGET");
    expect(
      pptxCode(
        pptxWithCustomXml({
          itemRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/customXmlProps" Target="../ppt/presentation.xml"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_REL_TARGET");
    expect(
      pptxCode(
        pptxWithCustomXml({
          itemRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="../ppt/presentation.xml"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_REL_TARGET");
    // B2: exact-case customXml/_rels/item1.xml.rels holding non-XML bytes is refused (pptx & xlsx-structure)
    expect(pptxCode(pptxWithCustomXml({ itemRelsXml: "NOT XML BYTES" }))).toBe(
      "OOXML_XML_MALFORMED",
    );
    expect(structCode(withXlsxCustomXml({ itemRelsXml: "NOT XML BYTES" }))).toBe(
      "OOXML_XML_MALFORMED",
    );
    expect(
      structCode(
        withXlsxCustomXml({
          itemRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_EXTERNAL_LINK");
    // B2: wrong-case customXml entry names and root targets are refused (never accepted unparsed)
    const extRels = `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`;
    for (const relsPayload of [extRels, "NOT XML BYTES"]) {
      expect(
        pptxCode(
          patchZip(pptxWithCustomXml(), {
            "customXml/_rels/item1.xml.rels": null,
            "customXml/_rels/Item1.xml.rels": relsPayload,
          }),
        ),
      ).toBe("OOXML_PART_UNEXPECTED");
      expect(
        structCode(
          patchZip(withXlsxCustomXml(), {
            "customXml/_rels/item1.xml.rels": null,
            "customXml/_rels/Item1.xml.rels": relsPayload,
          }),
        ),
      ).toBe("OOXML_PART_UNEXPECTED");
    }
    for (const badName of [
      "CUSTOMXML/item1.xml",
      "customxml/item1.xml",
      "CustomXml/item1.xml",
      "customXMl/item1.xml",
      "customXML/Item1.xml",
      "customXml/Item1.xml",
      "customXml/item1.XML",
      "customXml/ItemProps1.xml",
    ]) {
      expect(pptxCode(patchZip(baseDeck(), { [badName]: VALID_CUSTOM_XML_ITEM })), badName).toBe(
        "OOXML_PART_UNEXPECTED",
      );
    }
    for (const badTarget of [
      "../CUSTOMXML/ITEM1.XML",
      "../customXml/Item1.xml",
      "customXml/Item1.xml",
    ]) {
      expect(pptxCode(pptxWithCustomXml({ rootTarget: badTarget })), badTarget).toBe(
        "OOXML_REL_TARGET",
      );
    }
    // V14: SharePoint <?mso-contentType ?> PI is refused in every other part read via ooxml-package
    const piDeck = pptxWithCustomXml();
    const piDeckEntries = readZipEntries(piDeck);
    const injectPi = (xmlStr: string) =>
      xmlStr.replace(/<\?xml[^?]*\?>\s*/, (m) => `${m}<?mso-contentType ?>`);
    expect(
      pptxCode(
        patchZip(piDeck, {
          "ppt/presentation.xml": injectPi(
            dec(piDeckEntries.get("ppt/presentation.xml") as Uint8Array),
          ),
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    expect(
      pptxCode(
        patchZip(piDeck, {
          "_rels/.rels": injectPi(dec(piDeckEntries.get("_rels/.rels") as Uint8Array)),
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    expect(
      pptxCode(
        pptxWithCustomXml({
          propsXml: `${DECL_PKG}<?mso-contentType ?><ds:datastoreItem xmlns:ds="${CUSTOM_XML_NS}" ds:itemID="{10F6F3FF-A170-4132-9A3A-417413122759}"/>`,
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    expect(
      pptxCode(
        pptxWithCustomXml({
          itemRelsXml: `${DECL_PKG}<?mso-contentType ?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/customXmlProps" Target="itemProps1.xml"/></Relationships>`,
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    const piDoc = docx({ body: para(run("Hello")) });
    const piDocEntries = readZipEntries(piDoc);
    expect(
      docxCode(
        patchZip(piDoc, {
          "word/document.xml": injectPi(dec(piDocEntries.get("word/document.xml") as Uint8Array)),
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    expect(
      docxCode(
        patchZip(piDoc, {
          "_rels/.rels": dec(piDocEntries.get("_rels/.rels") as Uint8Array).replace(
            "</Relationships>",
            `<Relationship Id="rId9" Type="${OD}/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
          ),
          "[Content_Types].xml": dec(piDocEntries.get("[Content_Types].xml") as Uint8Array).replace(
            "</Types>",
            `<Override PartName="/docProps/custom.xml" ContentType="${CUSTOM_PROPS_CT}"/></Types>`,
          ),
          "docProps/custom.xml": `${DECL}<?mso-contentType ?><Properties xmlns="${CUSTOM_PROPS_NS}"/>`,
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
  });

  it("mutants (xlsx): disguised fakes under customXml are refused", () => {
    // External target in customXml/_rels/item1.xml.rels
    expect(
      xlsxCode(
        withXlsxCustomXml({
          itemRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/customXmlProps" Target="https://evil.example/" TargetMode="External"/></Relationships>`,
        }),
      ),
    ).toBe("XLSX_EXTERNAL_LINK");
    // V2: customXml root relationship targeting an unexpected internal part (kills ROOT_RELS mutant)
    const badCustomXmlRootTarget = loWith({
      [ROOT_RELS]: editOnce(
        loText(ROOT_RELS),
        "\n</Relationships>",
        `<Relationship Id="rId4" Type="${OD}/customXml" Target="customXml/itemProps1.xml"/>\n</Relationships>`,
      ),
      [TYPES]: editOnce(
        loText(TYPES),
        "\n</Types>",
        `<Override PartName="/customXml/itemProps1.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/>\n</Types>`,
      ),
      "customXml/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
    });
    expect(xlsxCode(badCustomXmlRootTarget)).toBe("XLSX_REL_TARGET");
    // Wrong content type on itemProps1.xml
    expect(xlsxCode(withXlsxCustomXml({ propsCt: "application/xml" }))).toBe("XLSX_CONTENT_TYPE");
    // Decoy element inside customXml/item1.xml
    expect(
      xlsxCode(
        withXlsxCustomXml({ itemXml: `${DECL_PKG}<FormTemplates><sheetData/></FormTemplates>` }),
      ),
    ).toBe("XLSX_TREE_ELEMENT");
    // Zip bomb
    expect(xlsxCode(zipWithBombEntry(withXlsxCustomXml(), "customXml/item1.xml", 512 * 1024))).toBe(
      "XLSX_RATIO_EXCEEDED",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. xlsx drawing parts + #1195 collateral and picture diff
// ---------------------------------------------------------------------------

describe("#1199 allowance 3: xlsx drawing parts and #1195 collateral/picture diff", () => {
  it("accepts a valid drawing part (empty or with empty drawing rels), and the grader agrees", async () => {
    const empty = withXlsxDrawing();
    expect(xlsxCode(empty)).toBe("read");
    expect(structCode(empty)).toBe("read");
    expect((await gateOn(empty)).verdict).toBe("verified");
    expect(graderOn(empty)).toBe("pass");

    const withEmptyDrawingRels = withXlsxDrawing({
      drawingRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}">\n</Relationships>`,
    });
    expect(xlsxCode(withEmptyDrawingRels)).toBe("read");
    expect(structCode(withEmptyDrawingRels)).toBe("read");
  });

  it("mutants: disguised fakes under xl/drawings/drawing*.xml are refused", () => {
    // Zip bomb in drawing1.xml
    expect(
      xlsxCode(zipWithBombEntry(withXlsxDrawing(), "xl/drawings/drawing1.xml", 512 * 1024)),
    ).toBe("XLSX_RATIO_EXCEEDED");
    expect(
      structCode(zipWithBombEntry(withXlsxDrawing(), "xl/drawings/drawing1.xml", 512 * 1024)),
    ).toBe("OOXML_RATIO_EXCEEDED");
    // Not a drawing content type
    expect(xlsxCode(withXlsxDrawing({ contentType: "application/xml" }))).toBe("XLSX_CONTENT_TYPE");
    expect(structCode(withXlsxDrawing({ contentType: "application/xml" }))).toBe(
      "OOXML_CONTENT_TYPE",
    );
    expect(xlsxCode(withXlsxDrawing({ skipOverride: true }))).toBe("XLSX_CONTENT_TYPE");
    // Non-XML bytes
    expect(xlsxCode(withXlsxDrawing({ drawingXml: "not xml" }))).toBe("XLSX_PRESCAN_DECL");
    // Wrong root element
    expect(
      xlsxCode(
        withXlsxDrawing({
          drawingXml: `${DECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
        }),
      ),
    ).toBe("XLSX_CONTENT_TYPE");
    // Decoy element inside wsDr
    expect(
      xlsxCode(
        withXlsxDrawing({
          drawingXml: `${DECL}<xdr:wsDr xmlns:xdr="${DRAWING_NS}"><sheetData/></xdr:wsDr>`,
        }),
      ),
    ).toBe("XLSX_TREE_ELEMENT");
    // Missing <drawing r:id="..."/> in sheet1.xml (unreferenced drawing)
    expect(xlsxCode(withXlsxDrawing({ skipSheetTag: true }))).toBe("XLSX_PART_UNREFERENCED");
    // External target inside xl/drawings/_rels/drawing1.xml.rels
    const extDrawingRels = withXlsxDrawing({
      drawingRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/image" Target="https://evil.example/x.png" TargetMode="External"/></Relationships>`,
    });
    expect(xlsxCode(extDrawingRels)).toBe("XLSX_EXTERNAL_LINK");
    expect(structCode(extDrawingRels)).toBe("OOXML_EXTERNAL_LINK");
    // V12: internal image relationship inside xl/drawings/_rels/drawing1.xml.rels is refused
    const internalImageDrawingRels = withXlsxDrawing({
      drawingRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/image" Target="../media/image1.png"/></Relationships>`,
    });
    expect(xlsxCode(internalImageDrawingRels)).toBe("XLSX_REL_TARGET");
    // V13: comments relationship inside xl/worksheets/_rels/sheet1.xml.rels is refused
    const commentsSheetRels = withXlsxDrawing({
      sheetRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="../drawings/drawing1.xml"/><Relationship Id="rId2" Type="${OD}/comments" Target="../comments1.xml"/></Relationships>`,
    });
    expect(xlsxCode(commentsSheetRels)).toBe("XLSX_REL_TARGET");
  });

  it("drawings on a non-first sheet (Sheet2): collateral/picture diff gives changed (V7) and strict reader refuses fakes", () => {
    const makeTwoSheetBook = (opts?: { sheet1Drawing?: string; sheet2Drawing?: string }) => {
      const cells1 = new Map<string, XlsxCell>([
        [cellKey(0, 0), { kind: "text", text: "Name" }],
        [cellKey(1, 0), { kind: "text", text: "Ada" }],
      ]);
      const cells2 = new Map<string, XlsxCell>([
        [cellKey(0, 0), { kind: "text", text: "Note" }],
        [cellKey(1, 0), { kind: "number", value: 7 }],
      ]);
      const base = xlsxEntries([
        { name: "Sheet1", cells: cells1 },
        { name: "Sheet2", cells: cells2 },
      ]);
      const extraOverrides: string[] = [];
      const extraEntries: { name: string; data: Uint8Array }[] = [];
      const patched = base.map((e) => {
        if (e.name === "xl/worksheets/sheet1.xml" && opts?.sheet1Drawing !== undefined) {
          extraOverrides.push(
            `<Override PartName="/xl/drawings/drawing1.xml" ContentType="${DRAWING_CT}"/>`,
          );
          extraEntries.push(
            {
              name: "xl/worksheets/_rels/sheet1.xml.rels",
              data: enc(
                `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
              ),
            },
            { name: "xl/drawings/drawing1.xml", data: enc(opts.sheet1Drawing) },
          );
          return {
            name: e.name,
            data: enc(dec(e.data).replace("</worksheet>", '<drawing r:id="rId1"/></worksheet>')),
          };
        }
        if (e.name === "xl/worksheets/sheet2.xml" && opts?.sheet2Drawing !== undefined) {
          extraOverrides.push(
            `<Override PartName="/xl/drawings/drawing2.xml" ContentType="${DRAWING_CT}"/>`,
          );
          extraEntries.push(
            {
              name: "xl/worksheets/_rels/sheet2.xml.rels",
              data: enc(
                `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="../drawings/drawing2.xml"/></Relationships>`,
              ),
            },
            { name: "xl/drawings/drawing2.xml", data: enc(opts.sheet2Drawing) },
          );
          return {
            name: e.name,
            data: enc(dec(e.data).replace("</worksheet>", '<drawing r:id="rId1"/></worksheet>')),
          };
        }
        return e;
      });
      const finalEntries = patched.map((e) =>
        e.name === "[Content_Types].xml" && extraOverrides.length > 0
          ? {
              name: e.name,
              data: enc(dec(e.data).replace("</Types>", `${extraOverrides.join("")}</Types>`)),
            }
          : e,
      );
      return writeZip([...finalEntries, ...extraEntries]);
    };

    const s2None = readXlsxStructure(makeTwoSheetBook());
    const s2Empty = readXlsxStructure(makeTwoSheetBook({ sheet2Drawing: VALID_DRAWING_EMPTY }));
    const s2Pic = readXlsxStructure(makeTwoSheetBook({ sheet2Drawing: VALID_DRAWING_PIC }));
    const s2Shape = readXlsxStructure(makeTwoSheetBook({ sheet2Drawing: VALID_DRAWING_SHAPE }));
    const s1Pic = readXlsxStructure(makeTwoSheetBook({ sheet1Drawing: VALID_DRAWING_PIC }));

    expect(s2Pic[0]).toMatchObject({ drawings: 0, pictures: 0 });
    expect(s2Pic[1]).toMatchObject({ drawings: 1, pictures: 1 });
    expect(s2Shape[1]).toMatchObject({ drawings: 1, pictures: 0 });

    // Empty drawing dropped on Sheet2 -> same; picture kept -> same
    expect(xlsxSeedDiff(s2Empty, s2None, []).outcome).toBe("same");
    expect(xlsxSeedDiff(s2Pic, s2Pic, []).outcome).toBe("same");
    // Delete, add, replace, or move drawing on Sheet2 -> changed (kills V7)
    expect(xlsxSeedDiff(s2Pic, s2None, [])).toMatchObject({
      outcome: "changed",
      why: expect.stringMatching(/drawings or pictures/),
    });
    expect(xlsxSeedDiff(s2None, s2Pic, []).outcome).toBe("changed");
    expect(xlsxSeedDiff(s2Pic, s2Shape, []).outcome).toBe("changed");
    expect(xlsxSeedDiff(s2Pic, s1Pic, []).outcome).toBe("changed");

    // Strict reader (readXlsxDocument) accepts a valid Sheet2 drawing and refuses disguised fakes on Sheet2
    const loWithSheet2Drawing = (opts?: {
      drawingXml?: string;
      contentType?: string;
      skipSheetTag?: boolean;
      sheetRelsXml?: string;
    }) => {
      const sheet2Xml = opts?.skipSheetTag
        ? loText(SHEET1)
        : editOnce(loText(SHEET1), "</worksheet>", '<drawing r:id="rId1"/></worksheet>');
      const sheet2Rels =
        opts?.sheetRelsXml ??
        `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="../drawings/drawing1.xml"/>\n</Relationships>`;
      return loWith({
        [WORKBOOK]: editOnce(
          loText(WORKBOOK),
          "</sheets>",
          '<sheet name="Extra" sheetId="2" state="visible" r:id="rId9"/></sheets>',
        ),
        [WB_RELS]: editOnce(
          loText(WB_RELS),
          "\n</Relationships>",
          `<Relationship Id="rId9" Type="${OD}/worksheet" Target="worksheets/sheet2.xml"/>\n</Relationships>`,
        ),
        [TYPES]: editOnce(
          loText(TYPES),
          "\n</Types>",
          `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/_rels/sheet2.xml.rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/drawings/drawing1.xml" ContentType="${opts?.contentType ?? DRAWING_CT}"/>\n</Types>`,
        ),
        "xl/worksheets/sheet2.xml": sheet2Xml,
        "xl/worksheets/_rels/sheet2.xml.rels": sheet2Rels,
        "xl/drawings/drawing1.xml": opts?.drawingXml ?? VALID_DRAWING_EMPTY,
      });
    };

    expect(xlsxCode(loWithSheet2Drawing())).toBe("read");
    expect(xlsxCode(loWithSheet2Drawing({ contentType: "application/xml" }))).toBe(
      "XLSX_CONTENT_TYPE",
    );
    expect(
      xlsxCode(
        loWithSheet2Drawing({
          drawingXml: `${DECL}<xdr:wsDr xmlns:xdr="${DRAWING_NS}"><sheetData/></xdr:wsDr>`,
        }),
      ),
    ).toBe("XLSX_TREE_ELEMENT");
    expect(xlsxCode(loWithSheet2Drawing({ skipSheetTag: true }))).toBe("XLSX_PART_UNREFERENCED");
    expect(
      xlsxCode(
        loWithSheet2Drawing({
          sheetRelsXml: `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="https://evil.example/d.xml" TargetMode="External"/></Relationships>`,
        }),
      ),
    ).toBe("XLSX_EXTERNAL_LINK");
    expect(
      xlsxCode(zipWithBombEntry(loWithSheet2Drawing(), "xl/drawings/drawing1.xml", 512 * 1024)),
    ).toBe("XLSX_RATIO_EXCEEDED");
  });

  it("#1195 collateral and picture diff counts drawing objects and pictures", () => {
    const makeBook = (drawingXml?: string) => {
      const cells = new Map<string, XlsxCell>([
        [cellKey(0, 0), { kind: "text", text: "Name" }],
        [cellKey(0, 1), { kind: "text", text: "Val" }],
        [cellKey(1, 0), { kind: "text", text: "Ada" }],
        [cellKey(1, 1), { kind: "number", value: 42 }],
      ]);
      const base = xlsxEntries([{ name: "Sheet1", cells }]);
      if (drawingXml === undefined) return writeZip(base);
      const patched = base.map((e) => {
        if (e.name === "xl/worksheets/sheet1.xml") {
          return {
            name: e.name,
            data: enc(dec(e.data).replace("</worksheet>", '<drawing r:id="rId1"/></worksheet>')),
          };
        }
        if (e.name === "[Content_Types].xml") {
          return {
            name: e.name,
            data: enc(
              dec(e.data).replace(
                "</Types>",
                `<Override PartName="/xl/drawings/drawing1.xml" ContentType="${DRAWING_CT}"/></Types>`,
              ),
            ),
          };
        }
        return e;
      });
      patched.push(
        {
          name: "xl/worksheets/_rels/sheet1.xml.rels",
          data: enc(
            `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
          ),
        },
        { name: "xl/drawings/drawing1.xml", data: enc(drawingXml) },
      );
      return writeZip(patched);
    };

    const noDrawing = readXlsxStructure(makeBook());
    const emptyDrawing = readXlsxStructure(makeBook(VALID_DRAWING_EMPTY));
    const onePic = readXlsxStructure(makeBook(VALID_DRAWING_PIC));
    const oneShape = readXlsxStructure(makeBook(VALID_DRAWING_SHAPE));

    expect(noDrawing[0]).toMatchObject({ drawings: 0, pictures: 0 });
    expect(emptyDrawing[0]).toMatchObject({ drawings: 0, pictures: 0 });
    expect(onePic[0]).toMatchObject({ drawings: 1, pictures: 1 });
    expect(oneShape[0]).toMatchObject({ drawings: 1, pictures: 0 });

    // Empty <xdr:wsDr/> (as in Google Sheets seeds) dropped on LO save: 0 === 0 -> same
    expect(xlsxSeedDiff(emptyDrawing, noDrawing, []).outcome).toBe("same");
    // Picture kept: 1 === 1 -> same
    expect(xlsxSeedDiff(onePic, onePic, []).outcome).toBe("same");
    // Picture deleted: 1 -> 0 -> changed (refuted)
    expect(xlsxSeedDiff(onePic, noDrawing, [])).toMatchObject({
      outcome: "changed",
      why: expect.stringMatching(/drawings or pictures/),
    });
    // Picture added: 0 -> 1 -> changed (refuted)
    expect(xlsxSeedDiff(noDrawing, onePic, []).outcome).toBe("changed");
    // Picture replaced by non-picture shape: (1,1) -> (1,0) -> changed (refuted)
    expect(xlsxSeedDiff(onePic, oneShape, []).outcome).toBe("changed");
  });
});

// ---------------------------------------------------------------------------
// 4. LibreOffice 7.3 (R1 fleet) worksheet 5-xmlns root & styles <colors>
// ---------------------------------------------------------------------------

describe("#1199 LibreOffice 7.3 fleet save compatibility", () => {
  it("accepts LO 7.3 worksheet root (without xmlns:xr2) and styles <colors><indexedColors><rgbColor>", async () => {
    const lo73Sheet = loEdit(
      SHEET1,
      ' xmlns:xr2="http://schemas.microsoft.com/office/spreadsheetml/2015/revision2"',
      "",
    );
    expect(xlsxCode(lo73Sheet)).toBe("read");
    expect((await gateOn(lo73Sheet)).verdict).toBe("verified");
    expect(graderOn(lo73Sheet)).toBe("pass");

    const withColors = loEdit(
      STYLES,
      "</styleSheet>",
      '<colors><indexedColors><rgbColor rgb="FF000000"/><rgbColor rgb="FF374151"/></indexedColors></colors></styleSheet>',
    );
    expect(xlsxCode(withColors)).toBe("read");
    expect((await gateOn(withColors)).verdict).toBe("verified");
    expect(graderOn(withColors)).toBe("pass");
  });

  it("mutants: missing another xmlns or decoy inside <colors> is still refused", () => {
    const missingMc = loEdit(
      SHEET1,
      ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"',
      "",
    );
    expect(xlsxCode(missingMc)).toBe("XLSX_PRESCAN_NAMESPACE");

    const decoyInColors = loEdit(
      STYLES,
      "</styleSheet>",
      '<colors><indexedColors><numFmt numFmtId="165" formatCode="0"/></indexedColors></colors></styleSheet>',
    );
    expect(xlsxCode(decoyInColors)).toBe("XLSX_TREE_ELEMENT");

    const badColorAttr = loEdit(
      STYLES,
      "</styleSheet>",
      '<colors><indexedColors><rgbColor rgb="FF000000" extra="1"/></indexedColors></colors></styleSheet>',
    );
    expect(xlsxCode(badColorAttr)).toBe("XLSX_TREE_ATTRIBUTE");
  });
});

// ---------------------------------------------------------------------------
// 5. Root-cause regressions: DOCX_PROPERTY & XLSX_PRESCAN_SYNTAX
// ---------------------------------------------------------------------------

describe("#1199 root causes: DOCX_PROPERTY (w:spacing/@w:line), B1 main Override case, and XLSX_PRESCAN_SYNTAX", () => {
  it("B1: main part content-type Override is matched exact-case (upper-cased PartName refused as OOXML_CONTENT_TYPE)", () => {
    const baseDoc = docx({ body: para(run("Hello")) });
    const docTypes = dec(readZipEntries(baseDoc).get("[Content_Types].xml") as Uint8Array);
    expect(
      docxCode(
        patchZip(baseDoc, {
          "[Content_Types].xml": editOnce(docTypes, "/word/document.xml", "/WORD/DOCUMENT.XML"),
        }),
      ),
    ).toBe("OOXML_CONTENT_TYPE");

    const deck = baseDeck();
    const pptTypes = dec(readZipEntries(deck).get("[Content_Types].xml") as Uint8Array);
    expect(
      pptxCode(
        patchZip(deck, {
          "[Content_Types].xml": editOnce(
            pptTypes,
            "/ppt/presentation.xml",
            "/PPT/PRESENTATION.XML",
          ),
        }),
      ),
    ).toBe("OOXML_CONTENT_TYPE");

    const upperWorkbook = loEdit(TYPES, "/xl/workbook.xml", "/XL/WORKBOOK.XML");
    expect(structCode(upperWorkbook)).toBe("OOXML_CONTENT_TYPE");
    expect(xlsxCode(upperWorkbook)).toBe("XLSX_PART_UNREFERENCED");
  });

  it("accepts non-negative decimal and integer negative w:spacing/@w:line, refuses negative fractional values", () => {
    const bytes = docx({
      body: para(run("Hello"), '<w:spacing w:line="406.9565217391305" w:lineRule="auto"/>'),
    });
    const doc = readDocxDocument(bytes);
    expect(doc.paragraphs[0]?.line).toBeCloseTo(406.9565217391305, 10);

    // Integer negatives remain accepted as on origin/main
    const negInt = readDocxDocument(
      docx({ body: para(run("Hello"), '<w:spacing w:line="-240" w:lineRule="auto"/>') }),
    );
    expect(negInt.paragraphs[0]?.line).toBe(-240);

    // Negative fractional values are refused
    for (const badNeg of ["-240.5", "-0.5", "-1.0"]) {
      expect(
        docxCode(docx({ body: para(run("Hello"), `<w:spacing w:line="${badNeg}"/>`) })),
        badNeg,
      ).toBe("DOCX_PROPERTY");
    }
  });

  it("mutants: malformed w:spacing/@w:line or decimal on w:sz / w:tab/@w:pos is still DOCX_PROPERTY", () => {
    for (const bad of [
      "abc",
      "12pt",
      "1e3",
      "NaN",
      "Infinity",
      "12.",
      ".5",
      "1.00000000000000001",
    ]) {
      expect(
        docxCode(docx({ body: para(run("Hello"), `<w:spacing w:line="${bad}"/>`) })),
        bad,
      ).toBe("DOCX_PROPERTY");
    }
    // w:sz and w:tab/@w:pos remain strict integers
    expect(docxCode(docx({ body: para(run("Hello", '<w:sz w:val="24.5"/>')) }))).toBe(
      "DOCX_PROPERTY",
    );
    expect(
      docxCode(
        docx({ body: para(run("Hello"), '<w:tabs><w:tab w:val="left" w:pos="720.5"/></w:tabs>') }),
      ),
    ).toBe("DOCX_PROPERTY");
  });

  it("XLSX_PRESCAN_SYNTAX: CRLF and bare CR after XML declaration stay refused", () => {
    const crlf =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>';
    const cr =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>';
    expect(prescanXmlPart(enc(crlf), "sst")).toBe("XLSX_PRESCAN_SYNTAX");
    expect(prescanXmlPart(enc(cr), "sst")).toBe("XLSX_PRESCAN_SYNTAX");
  });
});

// ---------------------------------------------------------------------------
// 6. Round 3 (verifier round 2 @ bd159534): palette value, PI placement, extra namespace,
//    and the three test-gap survivors (R4, R6, R11).
// ---------------------------------------------------------------------------

const FORMS_ROOT_OPEN =
  '<FormTemplates xmlns="http://schemas.microsoft.com/sharepoint/v3/contenttype/forms">';
const FORMS_BODY = `${FORMS_ROOT_OPEN}<Display>Form</Display><Edit>Form</Edit></FormTemplates>`;
const PI = "<?mso-contentType ?>";
const PI_NOSPACE = "<?mso-contentType?>";

/** A docx carrying the same customXml item, itemProps and item rels as `pptxWithCustomXml`. */
function docxWithCustomXml(itemXml: string): Uint8Array {
  const base = docx({ body: para(run("Hello")) });
  const entries = readZipEntries(base);
  return patchZip(base, {
    "_rels/.rels": dec(entries.get("_rels/.rels") as Uint8Array).replace(
      "</Relationships>",
      `<Relationship Id="rId9" Type="${OD}/customXml" Target="../customXml/item1.xml"/></Relationships>`,
    ),
    "[Content_Types].xml": dec(entries.get("[Content_Types].xml") as Uint8Array).replace(
      "</Types>",
      `<Override PartName="/customXml/itemProps1.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/></Types>`,
    ),
    "customXml/item1.xml": itemXml,
    "customXml/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
    "customXml/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
  });
}

/** The code each `openPackage` reader gives for a customXml item with this text. */
function itemCodes(itemXml: string): { docx: string; pptx: string; struct: string } {
  return {
    docx: docxCode(docxWithCustomXml(itemXml)),
    pptx: pptxCode(pptxWithCustomXml({ itemXml })),
    struct: structCode(withXlsxCustomXml({ itemXml })),
  };
}

const ALL_READ = { docx: "read", pptx: "read", struct: "read" };
const ALL_UNSUPPORTED = {
  docx: "OOXML_XML_UNSUPPORTED",
  pptx: "OOXML_XML_UNSUPPORTED",
  struct: "OOXML_XML_UNSUPPORTED",
};

describe("#1199 round 3: <?mso-contentType ?> only once, only at the start of customXml/itemN.xml", () => {
  it("reads the pinned PI once at the start: after the declaration, at byte 0, either spelling", () => {
    expect(itemCodes(`${DECL_PKG}${PI}${FORMS_BODY}`)).toEqual(ALL_READ);
    expect(itemCodes(`${DECL_PKG.trimEnd()}${PI_NOSPACE}${FORMS_BODY}`)).toEqual(ALL_READ);
    expect(itemCodes(`${PI}${FORMS_BODY}`)).toEqual(ALL_READ);
    expect(itemCodes(`${PI_NOSPACE}\r\n${FORMS_BODY}`)).toEqual(ALL_READ);
    // No PI at all stays accepted.
    expect(itemCodes(`${DECL_PKG}${FORMS_BODY}`)).toEqual(ALL_READ);
  });

  it("refuses a second PI before the root (same spelling, mixed spellings, many)", () => {
    expect(itemCodes(`${DECL_PKG}${PI}${PI}${FORMS_BODY}`)).toEqual(ALL_UNSUPPORTED);
    expect(itemCodes(`${DECL_PKG}${PI}\n${PI_NOSPACE}${FORMS_BODY}`)).toEqual(ALL_UNSUPPORTED);
    expect(itemCodes(`${PI_NOSPACE}${PI}${FORMS_BODY}`)).toEqual(ALL_UNSUPPORTED);
    expect(itemCodes(`${DECL_PKG}${PI.repeat(50)}${FORMS_BODY}`)).toEqual(ALL_UNSUPPORTED);
  });

  it("refuses the PI after the root's closing tag", () => {
    expect(itemCodes(`${DECL_PKG}${FORMS_BODY}${PI}`)).toEqual(ALL_UNSUPPORTED);
    expect(itemCodes(`${DECL_PKG}${PI}${FORMS_BODY}\n${PI}`)).toEqual(ALL_UNSUPPORTED);
  });

  it("refuses the PI inside the root, between elements", () => {
    expect(
      itemCodes(`${DECL_PKG}${FORMS_ROOT_OPEN}${PI}<Display>Form</Display></FormTemplates>`),
    ).toEqual(ALL_UNSUPPORTED);
    expect(
      itemCodes(`${DECL_PKG}${FORMS_ROOT_OPEN}<Display>Form</Display>${PI}</FormTemplates>`),
    ).toEqual(ALL_UNSUPPORTED);
  });

  it("refuses the PI inside a leaf's text", () => {
    expect(
      itemCodes(`${DECL_PKG}${FORMS_ROOT_OPEN}<Display>Fo${PI}rm</Display></FormTemplates>`),
    ).toEqual(ALL_UNSUPPORTED);
  });

  it("refuses the PI after a comment, and before the XML declaration", () => {
    expect(itemCodes(`${DECL_PKG}<!-- c -->${PI}${FORMS_BODY}`)).toEqual(ALL_UNSUPPORTED);
    expect(itemCodes(`${PI}${DECL_PKG}${FORMS_BODY}`)).toEqual(ALL_UNSUPPORTED);
  });

  it("refuses any other content or target: payload, spacing, case, longer name, other PI", () => {
    for (const other of [
      "<?mso-contentType x?>",
      "<?mso-contentType  ?>",
      "<?mso-contentType\t?>",
      "<?mso-contenttype ?>",
      "<?MSO-CONTENTTYPE ?>",
      "<?mso-contentTypeX ?>",
      "<?mso-contentType ?x>",
      '<?mso-application progid="Word.Document"?>',
      "<?evil ?>",
    ]) {
      expect(itemCodes(`${DECL_PKG}${other}${FORMS_BODY}`), other).toEqual(ALL_UNSUPPORTED);
    }
  });

  it("refuses the PI in a main part (docx document, pptx presentation, xlsx workbook)", () => {
    const atStart = (xmlStr: string) => xmlStr.replace(/^<\?xml[^?]*\?>\s*/, (m) => `${m}${PI}`);
    const doc = docxWithCustomXml(VALID_CUSTOM_XML_ITEM_PI);
    expect(
      docxCode(
        patchZip(doc, {
          "word/document.xml": atStart(
            dec(readZipEntries(doc).get("word/document.xml") as Uint8Array),
          ),
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    const deck = pptxWithCustomXml();
    expect(
      pptxCode(
        patchZip(deck, {
          "ppt/presentation.xml": atStart(
            dec(readZipEntries(deck).get("ppt/presentation.xml") as Uint8Array),
          ),
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    const book = withXlsxCustomXml();
    expect(
      structCode(
        patchZip(book, {
          [WORKBOOK]: atStart(dec(readZipEntries(book).get(WORKBOOK) as Uint8Array)),
        }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
  });

  it("refuses the PI in docProps/custom.xml (docx, pptx, xlsx-structure)", () => {
    const custom = `${DECL}${PI}<Properties xmlns="${CUSTOM_PROPS_NS}"/>`;
    const addCustom = (base: Uint8Array) => {
      const entries = readZipEntries(base);
      return patchZip(base, {
        "_rels/.rels": dec(entries.get("_rels/.rels") as Uint8Array).replace(
          "</Relationships>",
          `<Relationship Id="rId8" Type="${OD}/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
        ),
        "[Content_Types].xml": dec(entries.get("[Content_Types].xml") as Uint8Array).replace(
          "</Types>",
          `<Override PartName="/docProps/custom.xml" ContentType="${CUSTOM_PROPS_CT}"/></Types>`,
        ),
        "docProps/custom.xml": custom,
      });
    };
    expect(docxCode(addCustom(docx({ body: para(run("Hello")) })))).toBe("OOXML_XML_UNSUPPORTED");
    expect(pptxCode(addCustom(baseDeck()))).toBe("OOXML_XML_UNSUPPORTED");
    expect(structCode(withDocPropsCustom({ content: custom }))).toBe("OOXML_XML_UNSUPPORTED");
  });

  it("the strict xlsx reader refuses the PI even at the start of customXml/item1.xml", () => {
    expect(xlsxCode(withXlsxCustomXml({ itemXml: `${DECL_PKG}${PI}${FORMS_BODY}` }))).toBe(
      "XLSX_PRESCAN_PI",
    );
  });
});

describe("#1199 round 3: styles palette rgbColor/@rgb is required and exactly 8 hex digits", () => {
  const palette = (entry: string) =>
    loEdit(
      STYLES,
      "</styleSheet>",
      `<colors><indexedColors>${entry}</indexedColors></colors></styleSheet>`,
    );

  it("reads real LibreOffice 7.3 palette values", () => {
    expect(
      xlsxCode(
        palette('<rgbColor rgb="FF000000"/><rgbColor rgb="FFFFFFFF"/><rgbColor rgb="FF3366FF"/>'),
      ),
    ).toBe("read");
  });

  it("refuses a non-hex value (ZZZZZZZZ, FF00000G)", () => {
    expect(xlsxCode(palette('<rgbColor rgb="ZZZZZZZZ"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
    expect(xlsxCode(palette('<rgbColor rgb="FF00000G"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("refuses 6 hex digits", () => {
    expect(xlsxCode(palette('<rgbColor rgb="FF0000"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("refuses 7 and 9 hex digits", () => {
    expect(xlsxCode(palette('<rgbColor rgb="FF00000"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
    expect(xlsxCode(palette('<rgbColor rgb="FF0000000"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("refuses 10 hex digits", () => {
    expect(xlsxCode(palette('<rgbColor rgb="FF00000000"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("refuses an empty value", () => {
    expect(xlsxCode(palette('<rgbColor rgb=""/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("refuses a missing rgb attribute", () => {
    expect(xlsxCode(palette("<rgbColor/>"))).toBe("XLSX_TREE_ATTRIBUTE");
    expect(xlsxCode(palette('<rgbColor rgb="FF000000"/><rgbColor/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("refuses padded, prefixed or formula-like values", () => {
    for (const v of [" FF000000", "FF000000 ", "0xFF0000", "=SUM(A1:A9)", "F".repeat(4000)]) {
      expect(xlsxCode(palette(`<rgbColor rgb="${v}"/>`)), v.slice(0, 20)).toBe(
        "XLSX_TREE_ATTRIBUTE",
      );
    }
  });

  it("R11: refuses mruColors under colors", () => {
    expect(
      xlsxCode(
        loEdit(
          STYLES,
          "</styleSheet>",
          '<colors><mruColors><color rgb="FF000000"/></mruColors></colors></styleSheet>',
        ),
      ),
    ).toBe("XLSX_TREE_ELEMENT");
    expect(
      xlsxCode(
        loEdit(
          STYLES,
          "</styleSheet>",
          '<colors><indexedColors><rgbColor rgb="FF000000"/></indexedColors><mruColors/></colors></styleSheet>',
        ),
      ),
    ).toBe("XLSX_TREE_ELEMENT");
  });
});

describe("#1199 round 3: LibreOffice 7.3 worksheet root is the exact 5-namespace list", () => {
  const XR2 = ' xmlns:xr2="http://schemas.microsoft.com/office/spreadsheetml/2015/revision2"';
  const MC = ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
  const lo73Root = loText(SHEET1).replace(XR2, "");

  it("refuses the 7.3 root with xmlns:xr2 appended after xmlns:mc", () => {
    const sheet = editOnce(lo73Root, MC, `${MC}${XR2}`);
    expect(xlsxCode(loWith({ [SHEET1]: sheet }))).toBe("XLSX_PRESCAN_NAMESPACE");
    expect(prescanXmlPart(enc(sheet), "worksheet")).toBe("XLSX_PRESCAN_NAMESPACE");
  });

  it("refuses the 7.3 root with any other trailing namespace", () => {
    for (const extra of [
      ' xmlns:xr3="http://schemas.microsoft.com/office/spreadsheetml/2016/revision3"',
      ' xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac"',
      ' xmlns:evil="urn:evil"',
    ]) {
      const sheet = editOnce(lo73Root, MC, `${MC}${extra}`);
      expect(xlsxCode(loWith({ [SHEET1]: sheet })), extra).toBe("XLSX_PRESCAN_NAMESPACE");
    }
  });

  it("still refuses the 7.3 root without xmlns:mc", () => {
    const sheet = editOnce(lo73Root, MC, "");
    expect(xlsxCode(loWith({ [SHEET1]: sheet }))).toBe("XLSX_PRESCAN_NAMESPACE");
  });
});

/**
 * A docx in the shape of the 9 real Google Docs seeds: `customXML/` (upper-case XML), the item
 * referenced from `word/_rels/document.xml.rels` by `../customXML/item1.xml`, and exact-case
 * Overrides for both parts.
 */
function googleDocx(opts?: {
  entries?: Readonly<Record<string, string | null>>;
  itemCt?: string;
  propsCt?: string;
}): Uint8Array {
  const base = docx({ body: para(run("Hello")) });
  const entries = readZipEntries(base);
  return patchZip(base, {
    "word/_rels/document.xml.rels": dec(
      entries.get("word/_rels/document.xml.rels") as Uint8Array,
    ).replace(
      "</Relationships>",
      `<Relationship Id="rId6" Type="${OD}/customXml" Target="../customXML/item1.xml"/></Relationships>`,
    ),
    "[Content_Types].xml": dec(entries.get("[Content_Types].xml") as Uint8Array).replace(
      "</Types>",
      `<Override ContentType="${opts?.itemCt ?? "application/xml"}" PartName="/customXML/item1.xml"/><Override ContentType="${opts?.propsCt ?? CUSTOM_XML_PROPS_CT}" PartName="/customXML/itemProps1.xml"/></Types>`,
    ),
    "customXML/item1.xml": `${DECL}<go:gDocsCustomXmlDataStorage xmlns:go="http://customooxmlschemas.google.com/" uri="GoogleDocsCustomDataVersion2"><go:docsCustomData/></go:gDocsCustomXmlDataStorage>`,
    "customXML/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
    "customXML/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
    ...opts?.entries,
  });
}

describe("#1199 round 3: customXML/ (Google Docs) is the one second exact-case spelling", () => {
  const extRels = `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`;

  it("reads the real Google Docs shape, and customXML/ through the package relationship", () => {
    expect(docxCode(googleDocx())).toBe("read");
    expect(
      pptxCode(
        patchZip(pptxWithCustomXml({ rootTarget: "../customXML/item1.xml" }), {
          "customXml/item1.xml": null,
          "customXml/itemProps1.xml": null,
          "customXml/_rels/item1.xml.rels": null,
          "customXML/item1.xml": VALID_CUSTOM_XML_ITEM_PI,
          "customXML/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
          "customXML/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
          "[Content_Types].xml": dec(
            readZipEntries(pptxWithCustomXml()).get("[Content_Types].xml") as Uint8Array,
          ).replace("/customXml/itemProps1.xml", "/customXML/itemProps1.xml"),
        }),
      ),
    ).toBe("read");
  });

  it("applies the same checks under customXML/: XML, PI, content types, rels, unexpected names", () => {
    expect(docxCode(googleDocx({ entries: { "customXML/item1.xml": "NOT XML" } }))).toBe(
      "OOXML_XML_MALFORMED",
    );
    expect(
      docxCode(
        googleDocx({ entries: { "customXML/item1.xml": `${DECL_PKG}${PI}${PI}${FORMS_BODY}` } }),
      ),
    ).toBe("OOXML_XML_UNSUPPORTED");
    expect(
      docxCode(googleDocx({ entries: { "customXML/item1.xml": `${DECL_PKG}${FORMS_BODY}${PI}` } })),
    ).toBe("OOXML_XML_UNSUPPORTED");
    expect(docxCode(googleDocx({ itemCt: "text/plain" }))).toBe("OOXML_CONTENT_TYPE");
    expect(docxCode(googleDocx({ propsCt: "application/xml" }))).toBe("OOXML_CONTENT_TYPE");
    expect(
      docxCode(
        googleDocx({
          entries: { "customXML/itemProps1.xml": `${DECL_PKG}<Other xmlns="urn:x"/>` },
        }),
      ),
    ).toBe("OOXML_CONTENT_TYPE");
    expect(docxCode(googleDocx({ entries: { "customXML/_rels/item1.xml.rels": extRels } }))).toBe(
      "OOXML_EXTERNAL_LINK",
    );
    expect(
      docxCode(
        googleDocx({
          entries: {
            "customXML/_rels/item1.xml.rels": `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/customXmlProps" Target="../word/document.xml"/></Relationships>`,
          },
        }),
      ),
    ).toBe("OOXML_REL_TARGET");
    expect(docxCode(googleDocx({ entries: { "customXML/evil.xml": FORMS_BODY } }))).toBe(
      "OOXML_PART_UNEXPECTED",
    );
    // The item's rels without the item (relationship from document.xml.rels dropped too).
    const plain = docx({ body: para(run("Hello")) });
    expect(
      docxCode(
        googleDocx({
          entries: {
            "customXML/item1.xml": null,
            "word/_rels/document.xml.rels": dec(
              readZipEntries(plain).get("word/_rels/document.xml.rels") as Uint8Array,
            ),
          },
        }),
      ),
    ).toBe("OOXML_RELS");
    // Same file name under both spellings collides by case in the zip reader (distinct file
    // names can coexist when each family has its own valid targets and Overrides).
    expect(
      docxCode(
        googleDocx({ entries: { "customXml/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS } }),
      ),
    ).toBe("OOXML_DUPLICATE_ENTRY");
    expect(docxCode(zipWithBombEntry(googleDocx(), "customXML/item1.xml", 512 * 1024))).toBe(
      "OOXML_RATIO_EXCEEDED",
    );
    expect(
      structCode(patchZip(loWith({}), { "customXML/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS })),
    ).toBe("OOXML_RELS");
  });

  it("refuses every other casing of the directory, as an entry and as a package target", () => {
    for (const dir of [
      "CUSTOMXML",
      "customxml",
      "CustomXml",
      "CustomXML",
      "customXMl",
      "cUSTOMxML",
    ]) {
      const plain = docx({ body: para(run("Hello")) });
      expect(docxCode(patchZip(plain, { [`${dir}/item1.xml`]: VALID_CUSTOM_XML_ITEM })), dir).toBe(
        "OOXML_PART_UNEXPECTED",
      );
      expect(docxCode(patchZip(plain, { [`${dir}/_rels/item1.xml.rels`]: extRels })), dir).toBe(
        "OOXML_PART_UNEXPECTED",
      );
      expect(structCode(patchZip(loWith({}), { [`${dir}/item1.xml`]: FORMS_BODY })), dir).toBe(
        "OOXML_PART_UNEXPECTED",
      );
      expect(pptxCode(pptxWithCustomXml({ rootTarget: `../${dir}/item1.xml` })), dir).toBe(
        "OOXML_REL_TARGET",
      );
    }
  });
});

describe("#1199 round 3: test-gap survivors R4 and R6", () => {
  it("R4: refuses wrong-case docProps/custom.xml and its rels name in docx and pptx", () => {
    const doc = docx({ body: para(run("Hello")) });
    for (const name of [
      "docProps/Custom.xml",
      "DocProps/custom.xml",
      "docprops/custom.xml",
      "docProps/custom.XML",
      "docProps/_rels/Custom.xml.rels",
      "docProps/_Rels/custom.xml.rels",
    ]) {
      expect(docxCode(patchZip(doc, { [name]: VALID_CUSTOM_PROPS })), name).toBe(
        "OOXML_PART_UNEXPECTED",
      );
      expect(pptxCode(patchZip(baseDeck(), { [name]: VALID_CUSTOM_PROPS })), name).toBe(
        "OOXML_PART_UNEXPECTED",
      );
    }
  });

  it("R6: refuses customXml/_rels/item1.xml.rels with no customXml/item1.xml", () => {
    const orphan = (base: Uint8Array) => {
      const entries = readZipEntries(base);
      return patchZip(base, {
        "[Content_Types].xml": dec(entries.get("[Content_Types].xml") as Uint8Array).replace(
          "</Types>",
          `<Override PartName="/customXml/itemProps1.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/></Types>`,
        ),
        "customXml/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
        "customXml/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
      });
    };
    expect(pptxCode(orphan(baseDeck()))).toBe("OOXML_RELS");
    expect(docxCode(orphan(docx({ body: para(run("Hello")) })))).toBe("OOXML_RELS");
    expect(structCode(orphan(loWith({})))).toBe("OOXML_RELS");
    // The item rels alone, without itemProps either.
    expect(
      pptxCode(patchZip(baseDeck(), { "customXml/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS })),
    ).toBe("OOXML_RELS");
  });
});

describe("#1207: round-3 test-gap mutants (M1-M4), Override casing, and customXml/customXML coexistence", () => {
  const palette = (entry: string) =>
    loEdit(
      STYLES,
      "</styleSheet>",
      `<colors><indexedColors>${entry}</indexedColors></colors></styleSheet>`,
    );
  const extRels = `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/hyperlink" Target="https://evil.example/" TargetMode="External"/></Relationships>`;

  it("M1: refuses NBSP, U+2028, and U+FEFF between XML declaration and <?mso-contentType ?>", () => {
    for (const ch of ["\u00a0", "\u2028", "\ufeff"]) {
      expect(itemCodes(`${DECL_PKG}${ch}${PI}${FORMS_BODY}`), ch).toEqual(ALL_UNSUPPORTED);
      expect(
        docxCode(
          googleDocx({ entries: { "customXML/item1.xml": `${DECL_PKG}${ch}${PI}${FORMS_BODY}` } }),
        ),
        ch,
      ).toBe("OOXML_XML_UNSUPPORTED");
    }
  });

  it("M2: refuses rgbColor/@rgb holding 8 hex digits, a raw newline, and trailing text", () => {
    expect(xlsxCode(palette('<rgbColor rgb="FF000000\nextra"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
    expect(xlsxCode(palette('<rgbColor rgb="FF000000\n"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
    expect(xlsxCode(palette('<rgbColor rgb="extra\nFF000000"/>'))).toBe("XLSX_TREE_ATTRIBUTE");
  });

  it("M3: refuses customXML/_rels/item1.xml.rels when item is in customXml/ (and converse) as OOXML_RELS", () => {
    const docLower = docxWithCustomXml(FORMS_BODY);
    expect(
      docxCode(
        patchZip(docLower, {
          "customXml/_rels/item1.xml.rels": null,
          "customXML/_rels/item1.xml.rels": extRels,
        }),
      ),
    ).toBe("OOXML_RELS");
    expect(
      pptxCode(
        patchZip(pptxWithCustomXml(), {
          "customXml/_rels/item1.xml.rels": null,
          "customXML/_rels/item1.xml.rels": extRels,
        }),
      ),
    ).toBe("OOXML_RELS");
    expect(
      structCode(
        patchZip(withXlsxCustomXml(), {
          "customXml/_rels/item1.xml.rels": null,
          "customXML/_rels/item1.xml.rels": extRels,
        }),
      ),
    ).toBe("OOXML_RELS");
    expect(
      docxCode(
        googleDocx({
          entries: {
            "customXML/_rels/item1.xml.rels": null,
            "customXml/_rels/item1.xml.rels": extRels,
          },
        }),
      ),
    ).toBe("OOXML_RELS");
  });

  it("M4: readXlsxDocument refuses the customXML/ family as XLSX_PART_UNEXPECTED", () => {
    const rel = `<Relationship Id="rId4" Type="${OD}/customXml" Target="../customXML/item1.xml"/>`;
    const override = `<Override PartName="/customXML/itemProps1.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/>`;
    const wbWithUpperCustomXml = loWith({
      [ROOT_RELS]: editOnce(loText(ROOT_RELS), "\n</Relationships>", `${rel}\n</Relationships>`),
      [TYPES]: editOnce(loText(TYPES), "\n</Types>", `${override}\n</Types>`),
      "customXML/item1.xml": VALID_CUSTOM_XML_ITEM,
      "customXML/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
      "customXML/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
    });
    expect(xlsxCode(wbWithUpperCustomXml)).toBe("XLSX_PART_UNEXPECTED");
    expect(structCode(wbWithUpperCustomXml)).toBe("read");
  });

  it("Override casing: refuses any Override PartName differing from an entry only by case (OOXML_CONTENT_TYPE)", () => {
    // Item is customXML/item1.xml, Override names /customXml/item1.xml (image/png or application/xml)
    for (const ct of ["image/png", "application/xml"]) {
      const upperDoc = patchZip(googleDocx(), {
        "[Content_Types].xml": dec(
          readZipEntries(googleDocx()).get("[Content_Types].xml") as Uint8Array,
        )
          .replace('PartName="/customXML/item1.xml"', 'PartName="/customXml/item1.xml"')
          .replace(
            'ContentType="application/xml" PartName="/customXml/item1.xml"',
            `ContentType="${ct}" PartName="/customXml/item1.xml"`,
          ),
      });
      expect(docxCode(upperDoc), ct).toBe("OOXML_CONTENT_TYPE");

      const upperPptx = patchZip(pptxWithCustomXml({ rootTarget: "../customXML/item1.xml" }), {
        "customXml/item1.xml": null,
        "customXml/itemProps1.xml": null,
        "customXml/_rels/item1.xml.rels": null,
        "customXML/item1.xml": VALID_CUSTOM_XML_ITEM_PI,
        "customXML/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
        "customXML/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
        "[Content_Types].xml": dec(
          readZipEntries(pptxWithCustomXml()).get("[Content_Types].xml") as Uint8Array,
        )
          .replace("/customXml/itemProps1.xml", "/customXML/itemProps1.xml")
          .replace(
            "</Types>",
            `<Override PartName="/customXml/item1.xml" ContentType="${ct}"/></Types>`,
          ),
      });
      expect(pptxCode(upperPptx), ct).toBe("OOXML_CONTENT_TYPE");

      const upperStruct = loWith({
        [ROOT_RELS]: editOnce(
          loText(ROOT_RELS),
          "\n</Relationships>",
          `<Relationship Id="rId4" Type="${OD}/customXml" Target="../customXML/item1.xml"/>\n</Relationships>`,
        ),
        [TYPES]: editOnce(
          loText(TYPES),
          "\n</Types>",
          `<Override PartName="/customXml/item1.xml" ContentType="${ct}"/><Override PartName="/customXML/itemProps1.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/>\n</Types>`,
        ),
        "customXML/item1.xml": VALID_CUSTOM_XML_ITEM,
        "customXML/itemProps1.xml": VALID_CUSTOM_XML_PROPS,
        "customXML/_rels/item1.xml.rels": VALID_CUSTOM_XML_RELS,
      });
      expect(structCode(upperStruct), ct).toBe("OOXML_CONTENT_TYPE");
    }

    // Converse: item is customXml/item1.xml, Override names /customXML/item1.xml
    for (const ct of ["image/png", "application/xml"]) {
      const lowerDoc = patchZip(docxWithCustomXml(FORMS_BODY), {
        "[Content_Types].xml": dec(
          readZipEntries(docxWithCustomXml(FORMS_BODY)).get("[Content_Types].xml") as Uint8Array,
        ).replace(
          "</Types>",
          `<Override PartName="/customXML/item1.xml" ContentType="${ct}"/></Types>`,
        ),
      });
      expect(docxCode(lowerDoc), ct).toBe("OOXML_CONTENT_TYPE");
      expect(
        pptxCode(
          patchZip(pptxWithCustomXml(), {
            "[Content_Types].xml": dec(
              readZipEntries(pptxWithCustomXml()).get("[Content_Types].xml") as Uint8Array,
            ).replace(
              "</Types>",
              `<Override PartName="/customXML/item1.xml" ContentType="${ct}"/></Types>`,
            ),
          }),
        ),
        ct,
      ).toBe("OOXML_CONTENT_TYPE");
      expect(
        structCode(
          patchZip(withXlsxCustomXml(), {
            "[Content_Types].xml": dec(
              readZipEntries(withXlsxCustomXml()).get("[Content_Types].xml") as Uint8Array,
            ).replace(
              "</Types>",
              `<Override PartName="/customXML/item1.xml" ContentType="${ct}"/></Types>`,
            ),
          }),
        ),
        ct,
      ).toBe("OOXML_CONTENT_TYPE");
    }

    // Case-colliding duplicate Overrides on the same entry (exact + variant)
    const dupOverrideDoc = patchZip(googleDocx(), {
      "[Content_Types].xml": dec(
        readZipEntries(googleDocx()).get("[Content_Types].xml") as Uint8Array,
      ).replace(
        "</Types>",
        '<Override PartName="/customXml/item1.xml" ContentType="image/png"/></Types>',
      ),
    });
    expect(docxCode(dupOverrideDoc)).toBe("OOXML_CONTENT_TYPE");

    // Non-item part Override casing mismatch (e.g. /WORD/STYLES.XML)
    const baseDoc = docx({ body: para(run("Hello")) });
    expect(
      docxCode(
        patchZip(baseDoc, {
          "[Content_Types].xml": editOnce(
            dec(readZipEntries(baseDoc).get("[Content_Types].xml") as Uint8Array),
            "/word/styles.xml",
            "/WORD/STYLES.XML",
          ),
        }),
      ),
    ).toBe("OOXML_CONTENT_TYPE");

    // readXlsxDocument refuses wrong-case Override PartName too
    expect(xlsxCode(withXlsxCustomXml({ itemCt: "application/xml" }))).toBe("read");
    expect(
      xlsxCode(
        patchZip(withXlsxCustomXml({ itemCt: "application/xml" }), {
          "[Content_Types].xml": editOnce(
            dec(
              readZipEntries(withXlsxCustomXml({ itemCt: "application/xml" })).get(
                "[Content_Types].xml",
              ) as Uint8Array,
            ),
            "/customXml/item1.xml",
            "/customXml/ITEM1.XML",
          ),
        }),
      ),
    ).toBe("XLSX_PART_UNREFERENCED");

    // Positive controls: exact-case Overrides read in all readers
    expect(docxCode(googleDocx())).toBe("read");
    expect(pptxCode(pptxWithCustomXml({ itemCt: "application/xml" }))).toBe("read");
    expect(structCode(withXlsxCustomXml({ itemCt: "application/xml" }))).toBe("read");
  });

  it("customXml/ and customXML/ coexist when file names differ and each family has valid targets and Overrides", () => {
    const rels2 = `${DECL_PKG}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OD}/customXmlProps" Target="itemProps2.xml"/></Relationships>`;
    const baseDoc = googleDocx();
    const mixedDoc = patchZip(baseDoc, {
      "_rels/.rels": dec(readZipEntries(baseDoc).get("_rels/.rels") as Uint8Array).replace(
        "</Relationships>",
        `<Relationship Id="rId9" Type="${OD}/customXml" Target="../customXml/item2.xml"/></Relationships>`,
      ),
      "[Content_Types].xml": dec(
        readZipEntries(baseDoc).get("[Content_Types].xml") as Uint8Array,
      ).replace(
        "</Types>",
        `<Override PartName="/customXml/item2.xml" ContentType="application/xml"/><Override PartName="/customXml/itemProps2.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/></Types>`,
      ),
      "customXml/item2.xml": VALID_CUSTOM_XML_ITEM_PI,
      "customXml/itemProps2.xml": VALID_CUSTOM_XML_PROPS,
      "customXml/_rels/item2.xml.rels": rels2,
    });
    expect(docxCode(mixedDoc)).toBe("read");

    const baseDeck2 = pptxWithCustomXml();
    const mixedDeck = patchZip(baseDeck2, {
      "_rels/.rels": dec(readZipEntries(baseDeck2).get("_rels/.rels") as Uint8Array).replace(
        "</Relationships>",
        `<Relationship Id="rId10" Type="${OD}/customXml" Target="../customXML/item2.xml"/></Relationships>`,
      ),
      "[Content_Types].xml": dec(
        readZipEntries(baseDeck2).get("[Content_Types].xml") as Uint8Array,
      ).replace(
        "</Types>",
        `<Override PartName="/customXML/item2.xml" ContentType="application/xml"/><Override PartName="/customXML/itemProps2.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/></Types>`,
      ),
      "customXML/item2.xml": VALID_CUSTOM_XML_ITEM_PI,
      "customXML/itemProps2.xml": VALID_CUSTOM_XML_PROPS,
      "customXML/_rels/item2.xml.rels": rels2,
    });
    expect(pptxCode(mixedDeck)).toBe("read");

    const baseStruct = withXlsxCustomXml();
    const mixedStruct = patchZip(baseStruct, {
      "_rels/.rels": dec(readZipEntries(baseStruct).get("_rels/.rels") as Uint8Array).replace(
        "</Relationships>",
        `<Relationship Id="rId10" Type="${OD}/customXml" Target="../customXML/item2.xml"/></Relationships>`,
      ),
      "[Content_Types].xml": dec(
        readZipEntries(baseStruct).get("[Content_Types].xml") as Uint8Array,
      ).replace(
        "</Types>",
        `<Override PartName="/customXML/item2.xml" ContentType="application/xml"/><Override PartName="/customXML/itemProps2.xml" ContentType="${CUSTOM_XML_PROPS_CT}"/></Types>`,
      ),
      "customXML/item2.xml": VALID_CUSTOM_XML_ITEM_PI,
      "customXML/itemProps2.xml": VALID_CUSTOM_XML_PROPS,
      "customXML/_rels/item2.xml.rels": rels2,
    });
    expect(structCode(mixedStruct)).toBe("read");
  });
});

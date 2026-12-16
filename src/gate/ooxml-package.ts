/**
 * An Office Open XML package, read for the gate's Writer (`docx-document.ts`) and Impress
 * (`pptx-document.ts`) readers (#1184). It reuses the workbook reader's hardened zip walk and
 * strict XML reader (`xlsx-document.ts`): every size cap is checked before anything is
 * inflated, entry names are a strict allowlist, and XML is UTF-8 with no DTD, entity
 * declaration, CDATA or processing instruction.
 *
 * On top of that, a package is refused (an `OoxmlError` carrying a code only, never a path or
 * a value; the family turns it into `uncertain` STATE_CORRUPT) when it holds macros or an
 * embedded object, when a relationship other than a hyperlink points outside the package, or
 * when a relationship target climbs above the package root.
 *
 * Independence: gate code only. It reads the persisted document and nothing else.
 */
import {
  parseXml,
  readZipEntries,
  XlsxError,
  type XmlElement,
  type ZipLimits,
} from "./xlsx-document.ts";

/** Caps for a Writer or Impress package: more entries (a deck has a part per slide). */
export const OOXML_LIMITS: ZipLimits = {
  maxFileBytes: 16 * 1024 * 1024,
  maxEntries: 512,
  maxEntryBytes: 12 * 1024 * 1024,
  maxTotalBytes: 48 * 1024 * 1024,
  maxRatio: 100,
  ratioGraceBytes: 256 * 1024,
};

export class OoxmlError extends Error {
  override readonly name = "OoxmlError";
  constructor(readonly code: string) {
    super(code);
  }
}

export function ooxmlFail(code: string): never {
  throw new OoxmlError(code);
}

export const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const HYPERLINK_TYPE = `${REL_NS}/hyperlink`;
const CUSTOM_PROPS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
const CUSTOM_PROPS_TYPE = "application/vnd.openxmlformats-officedocument.custom-properties+xml";
const CUSTOM_XML_NS = "http://schemas.openxmlformats.org/officeDocument/2006/customXml";
const CUSTOM_XML_REL = `${REL_NS}/customXml`;
const CUSTOM_XML_PROPS_REL = `${REL_NS}/customXmlProps`;
const CUSTOM_XML_PROPS_TYPE =
  "application/vnd.openxmlformats-officedocument.customXmlProperties+xml";
// The customXml directory has exactly two spellings, each exact-case: `customXml/` (Office,
// LibreOffice) and `customXML/` (Google Docs `.docx` export, 9 of the 14 real docx seeds).
// Any other casing is refused (OOXML_PART_UNEXPECTED / OOXML_REL_TARGET). Both spellings cannot
// share a package when file names collide (OOXML_DUPLICATE_ENTRY), or if an Override or
// relationship crosses spellings inconsistently, while distinct valid families can coexist when
// each has its own valid targets and Overrides.
const CUSTOM_XML_ITEM_RE = /^(?:customXml|customXML)\/item[1-9][0-9]*\.xml$/;
const CUSTOM_XML_PROPS_RE = /^(?:customXml|customXML)\/itemProps[1-9][0-9]*\.xml$/;
const CUSTOM_XML_RELS_RE = /^(?:customXml|customXML)\/_rels\/item[1-9][0-9]*\.xml\.rels$/;
const ROOT_CUSTOM_XML_TARGET_RE = /^(?:\.\.\/)?(?:customXml|customXML)\/item[1-9][0-9]*\.xml$/;

export interface Relationship {
  readonly id: string;
  readonly type: string;
  /** The part name the target resolves to (package-relative), or the raw URI when external. */
  readonly target: string;
  readonly external: boolean;
}

export interface OoxmlPackage {
  readonly entries: ReadonlyMap<string, Uint8Array>;
  /** The XML root of a part, parsed once on first use. Undefined when the part is absent. */
  xml(name: string): XmlElement | undefined;
  /** The relationships of a part ("" for the package's own), by id. */
  rels(name: string): ReadonlyMap<string, Relationship>;
  /** The explicit content-type Override for a part, if any. */
  overrideType(name: string): string | undefined;
  /** The part the package's `officeDocument` relationship names. */
  readonly main: string;
}

/** Child elements of `el` with the given local name and namespace. */
export function kids(el: XmlElement | undefined, local: string, ns?: string): XmlElement[] {
  if (!el) return [];
  return el.children.filter(
    (c): c is XmlElement =>
      typeof c !== "string" && c.local === local && (ns === undefined || c.ns === ns),
  );
}

/** The first child element with the given local name (and namespace, when given). */
export function kid(
  el: XmlElement | undefined,
  local: string,
  ns?: string,
): XmlElement | undefined {
  return kids(el, local, ns)[0];
}

/** Every child element of `el`. */
export function childElements(el: XmlElement): XmlElement[] {
  return el.children.filter((c): c is XmlElement => typeof c !== "string");
}

/** Every descendant element of `el` (depth first, document order), `el` excluded. */
export function descendants(el: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (node: XmlElement) => {
    for (const c of childElements(node)) {
      out.push(c);
      walk(c);
    }
  };
  walk(el);
  return out;
}

/** The value of attribute `{uri}local` on `el`, under whatever prefix is in scope. */
export function nsAttr(el: XmlElement, uri: string, local: string): string | undefined {
  for (const [key, value] of el.attrs) {
    const colon = key.indexOf(":");
    if (colon < 0 || key.startsWith("xmlns:")) continue;
    if (key.slice(colon + 1) === local && el.scope.get(key.slice(0, colon)) === uri) return value;
  }
  return undefined;
}

/** Resolve a relationship target against the part that owns it; refuse climbing out. */
function resolveTarget(owner: string, target: string): string {
  const base = target.startsWith("/")
    ? []
    : owner
        .split("/")
        .slice(0, -1)
        .filter((s) => s !== "");
  const parts = [...base];
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) ooxmlFail("OOXML_REL_TARGET");
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

function relsName(part: string): string {
  if (part === "") return "_rels/.rels";
  const slash = part.lastIndexOf("/");
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

/**
 * Open a package. `mainTypes` are the content types the main part may have (for example the
 * WordprocessingML document types); anything else is refused (OOXML_CONTENT_TYPE).
 */
export function openPackage(bytes: Uint8Array, mainTypes: ReadonlySet<string>): OoxmlPackage {
  let entries: Map<string, Uint8Array>;
  try {
    entries = readZipEntries(bytes, OOXML_LIMITS);
  } catch (error) {
    if (error instanceof XlsxError) ooxmlFail(error.code.replace(/^XLSX_/, "OOXML_"));
    throw error;
  }
  for (const name of entries.keys()) {
    const lower = name.toLowerCase();
    if (lower.endsWith("vbaproject.bin") || lower.includes("/activex/")) ooxmlFail("OOXML_MACROS");
    if (lower.includes("/embeddings/")) ooxmlFail("OOXML_EMBEDDED_OBJECT");
  }
  const parsed = new Map<string, XmlElement>();
  const xml = (name: string): XmlElement | undefined => {
    const hit = parsed.get(name);
    if (hit) return hit;
    const data = entries.get(name);
    if (!data) return undefined;
    let root: XmlElement;
    try {
      root = parseXml(data);
    } catch (error) {
      if (error instanceof XlsxError) ooxmlFail(error.code.replace(/^XLSX_/, "OOXML_"));
      throw error;
    }
    parsed.set(name, root);
    return root;
  };
  const relCache = new Map<string, ReadonlyMap<string, Relationship>>();
  const rels = (part: string): ReadonlyMap<string, Relationship> => {
    const hit = relCache.get(part);
    if (hit) return hit;
    const out = new Map<string, Relationship>();
    const root = xml(relsName(part));
    if (root) {
      if (root.local !== "Relationships" || root.ns !== PKG_REL_NS) ooxmlFail("OOXML_RELS");
      for (const r of childElements(root)) {
        if (r.local !== "Relationship" || r.ns !== PKG_REL_NS) ooxmlFail("OOXML_RELS");
        const id = r.attrs.get("Id");
        const type = r.attrs.get("Type");
        const target = r.attrs.get("Target");
        if (id === undefined || type === undefined || target === undefined || out.has(id))
          ooxmlFail("OOXML_RELS");
        const mode = r.attrs.get("TargetMode");
        if (mode !== undefined && mode !== "External" && mode !== "Internal")
          ooxmlFail("OOXML_RELS");
        const external = mode === "External";
        if (external && type !== HYPERLINK_TYPE) ooxmlFail("OOXML_EXTERNAL_LINK");
        const resolved = external
          ? target
          : part === "" && type === CUSTOM_XML_REL && ROOT_CUSTOM_XML_TARGET_RE.test(target)
            ? target.replace(/^\.\.\//, "")
            : resolveTarget(part, target);
        out.set(id, {
          id,
          type,
          target: resolved,
          external,
        });
      }
    }
    relCache.set(part, out);
    return out;
  };
  const types = xml("[Content_Types].xml");
  if (!types || types.local !== "Types" || types.ns !== TYPES_NS) ooxmlFail("OOXML_NOT_PACKAGE");
  for (const node of childElements(types)) {
    const ct = node.attrs.get("ContentType")?.toLowerCase() ?? "";
    if (ct.includes("macroenabled") || ct.includes("vbaproject")) ooxmlFail("OOXML_MACROS");
  }
  const overrides = kids(types, "Override", TYPES_NS);
  const defaults = kids(types, "Default", TYPES_NS);
  // Refuse any Override whose PartName collides case-insensitively with another Override or
  // differs from a package entry only by case, so a wrong-case Override never silently falls
  // back to the Default for its extension.
  const entryByLower = new Map<string, string>();
  for (const name of entries.keys()) entryByLower.set(name.toLowerCase(), name);
  const seenOverrides = new Set<string>();
  for (const o of overrides) {
    const partName = o.attrs.get("PartName");
    if (partName === undefined || !partName.startsWith("/")) ooxmlFail("OOXML_CONTENT_TYPE");
    const entryName = partName.slice(1);
    const lower = entryName.toLowerCase();
    if (seenOverrides.has(lower)) ooxmlFail("OOXML_CONTENT_TYPE");
    seenOverrides.add(lower);
    const exactEntry = entryByLower.get(lower);
    if (exactEntry !== undefined && exactEntry !== entryName) ooxmlFail("OOXML_CONTENT_TYPE");
  }
  const overrideType = (name: string): string | undefined =>
    overrides.find((o) => o.attrs.get("PartName") === `/${name}`)?.attrs.get("ContentType");
  const contentType = (name: string): string | undefined => {
    const ov = overrideType(name);
    if (ov !== undefined) return ov;
    const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    return defaults
      .find((d) => d.attrs.get("Extension")?.toLowerCase() === ext)
      ?.attrs.get("ContentType");
  };
  const rootRels = rels("");
  const office = [...rootRels.values()].filter((r) => r.type === `${REL_NS}/officeDocument`);
  if (office.length !== 1) ooxmlFail("OOXML_NOT_PACKAGE");
  const main = (office[0] as Relationship).target;
  const mainType = overrideType(main);
  if (mainType === undefined || !mainTypes.has(mainType)) ooxmlFail("OOXML_CONTENT_TYPE");
  if (!entries.has(main)) ooxmlFail("OOXML_NOT_PACKAGE");

  // Narrow validation for benign optional parts (#1199): `docProps/custom.xml` and `customXml/*`.
  // Never read as task state; size-capped and zip-bomb checked by readZipEntries above.
  for (const name of entries.keys()) {
    const lower = name.toLowerCase();
    if (lower === "docprops/custom.xml" && name !== "docProps/custom.xml")
      ooxmlFail("OOXML_PART_UNEXPECTED");
    if (lower === "docprops/_rels/custom.xml.rels" && name !== "docProps/_rels/custom.xml.rels")
      ooxmlFail("OOXML_PART_UNEXPECTED");
  }
  if (entries.has("docProps/custom.xml")) {
    if (overrideType("docProps/custom.xml") !== CUSTOM_PROPS_TYPE) ooxmlFail("OOXML_CONTENT_TYPE");
    const customRoot = xml("docProps/custom.xml");
    if (customRoot?.local !== "Properties" || customRoot.ns !== CUSTOM_PROPS_NS)
      ooxmlFail("OOXML_CONTENT_TYPE");
    const customRels = rels("docProps/custom.xml");
    for (const r of customRels.values()) {
      if (r.external) ooxmlFail("OOXML_EXTERNAL_LINK");
      ooxmlFail("OOXML_REL_TARGET");
    }
  }
  for (const r of rootRels.values()) {
    if (r.type !== CUSTOM_XML_REL) continue;
    if (!CUSTOM_XML_ITEM_RE.test(r.target)) ooxmlFail("OOXML_REL_TARGET");
    if (!entries.has(r.target)) ooxmlFail("OOXML_PART_MISSING");
  }
  for (const [name, data] of entries) {
    if (!name.toLowerCase().startsWith("customxml/")) continue;
    if (CUSTOM_XML_ITEM_RE.test(name)) {
      if (contentType(name) !== "application/xml") ooxmlFail("OOXML_CONTENT_TYPE");
      try {
        parseXml(data, { allowMsoContentTypePi: true });
      } catch (error) {
        if (error instanceof XlsxError) ooxmlFail(error.code.replace(/^XLSX_/, "OOXML_"));
        throw error;
      }
      for (const r of rels(name).values()) {
        if (r.external) ooxmlFail("OOXML_EXTERNAL_LINK");
        if (r.type !== CUSTOM_XML_PROPS_REL || !CUSTOM_XML_PROPS_RE.test(r.target))
          ooxmlFail("OOXML_REL_TARGET");
        if (!entries.has(r.target)) ooxmlFail("OOXML_PART_MISSING");
      }
    } else if (CUSTOM_XML_PROPS_RE.test(name)) {
      if (overrideType(name) !== CUSTOM_XML_PROPS_TYPE) ooxmlFail("OOXML_CONTENT_TYPE");
      const propRoot = xml(name);
      if (propRoot?.local !== "datastoreItem" || propRoot.ns !== CUSTOM_XML_NS)
        ooxmlFail("OOXML_CONTENT_TYPE");
    } else if (CUSTOM_XML_RELS_RE.test(name)) {
      const owner = name.replace("/_rels/", "/").replace(/\.rels$/, "");
      if (!entries.has(owner)) ooxmlFail("OOXML_RELS");
    } else {
      ooxmlFail("OOXML_PART_UNEXPECTED");
    }
  }

  return { entries, xml, rels, overrideType, main };
}

/** The root of a part that must exist and have the given root element. */
export function requirePart(
  pkg: OoxmlPackage,
  name: string,
  ns: string,
  local: string,
): XmlElement {
  const root = pkg.xml(name);
  if (!root || root.local !== local || root.ns !== ns) ooxmlFail("OOXML_PART_MISSING");
  return root;
}

/** Text content of an element's direct string children. */
export function ownText(el: XmlElement): string {
  return el.children.filter((c): c is string => typeof c === "string").join("");
}

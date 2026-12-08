/**
 * The gate's own `.pptx` reader (#1184): the persisted-state reader for Impress tasks of the
 * R1 public path. It turns a saved PresentationML package into slides, in presentation
 * order, each with its background, its shapes (placeholder kind, position and size, text
 * with run properties, table cells) and its speaker notes. The instruction specs
 * (`osworld-instruction.ts`) judge that model.
 *
 * Only what is written ON THE SLIDE is a value. A property the slide inherits from its
 * layout or master (an unset run size, a position with no `a:xfrm`, a background the slide
 * does not set) is `undefined`, and a check that needs it is unknown (`uncertain`), never a
 * guess. A colour given through the theme (`a:schemeClr`) is `scheme`, which matches no
 * colour a spec names.
 *
 * Fail closed: anything the reader would otherwise misread is refused (an `OoxmlError`,
 * code only; the family answers `uncertain` STATE_CORRUPT): a slide part that is missing or
 * of another kind, a shape group (`p:grpSp`: its children's positions are relative to it), or
 * any `a:t` in a slide that the walk did not read.
 *
 * Independence: gate code only. It reads the persisted document and nothing else.
 */
import {
  childElements,
  descendants,
  kid,
  kids,
  nsAttr,
  type OoxmlPackage,
  ooxmlFail,
  openPackage,
  ownText,
  REL_NS,
} from "./ooxml-package.ts";
import type { XmlElement } from "./xlsx-document.ts";

export const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
export const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";

const PPTX_MAIN_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml",
  "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml",
]);

export interface PptxRun {
  readonly text: string;
  /** Hundredths of a point (`sz`). */
  readonly size: number | undefined;
  readonly bold: boolean | undefined;
  readonly underline: boolean | undefined;
  readonly latin: string | undefined;
  readonly eastAsian: string | undefined;
  /** Upper-case hex, `scheme` (a theme or other non-RGB colour), or undefined (inherited). */
  readonly color: string | undefined;
}

export interface PptxParagraph {
  readonly runs: readonly PptxRun[];
  readonly text: string;
  /** `l`, `ctr`, `r`, `just`... as written; undefined when inherited. */
  readonly align: string | undefined;
  /** `char`, `auto`, `blip`, `none`, or undefined when inherited. */
  readonly bullet: string | undefined;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
}

export type ShapeKind = "text" | "picture" | "table" | "media" | "other";

export interface PptxShape {
  readonly kind: ShapeKind;
  /** The placeholder type (`title`, `ctrTitle`, `body`, `sldNum`...); `obj` for a typeless one. */
  readonly placeholder: string | undefined;
  readonly box: Box | undefined;
  readonly paragraphs: readonly PptxParagraph[];
  /** Table cell texts by row, for a table. */
  readonly table: readonly (readonly string[])[] | undefined;
  readonly text: string;
}

export interface PptxSlide {
  readonly shapes: readonly PptxShape[];
  /** Upper-case hex of a solid slide background, `scheme`, `other` (gradient, picture...), or undefined (inherited). */
  readonly background: string | undefined;
  readonly notes: string | undefined;
  /** Local names of every element under the slide's transition (in any `mc:AlternateContent` branch). */
  readonly transition: readonly string[] | undefined;
  /** Targets of internal audio or media relationships of the slide. */
  readonly media: readonly string[];
}

export interface PptxDocument {
  readonly width: number;
  readonly height: number;
  readonly slides: readonly PptxSlide[];
}

function intAttr(el: XmlElement | undefined, name: string): number | undefined {
  const v = el?.attrs.get(name);
  if (v === undefined) return undefined;
  if (!/^-?\d{1,12}$/.test(v)) ooxmlFail("PPTX_ATTRIBUTE");
  return Number(v);
}

function boolAttr(el: XmlElement | undefined, name: string): boolean | undefined {
  const v = el?.attrs.get(name);
  if (v === undefined) return undefined;
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  ooxmlFail("PPTX_ATTRIBUTE");
}

/** The colour of a fill-holding element: its `a:solidFill`, if any. */
function solidColor(holder: XmlElement | undefined): string | undefined {
  const fill = kid(holder, "solidFill", A_NS);
  if (!fill) return undefined;
  const srgb = kid(fill, "srgbClr", A_NS);
  if (srgb && childElements(srgb).length === 0) {
    const v = srgb.attrs.get("val");
    if (v !== undefined && /^[0-9A-Fa-f]{6}$/.test(v)) return v.toUpperCase();
  }
  return "scheme";
}

function readRun(r: XmlElement, counter: { t: number }): PptxRun {
  const rPr = kid(r, "rPr", A_NS);
  const t = kid(r, "t", A_NS);
  if (t) counter.t++;
  const u = rPr?.attrs.get("u");
  return {
    text: t ? ownText(t) : "",
    size: intAttr(rPr, "sz"),
    bold: boolAttr(rPr, "b"),
    underline: u === undefined ? undefined : u !== "none",
    latin: kid(rPr, "latin", A_NS)?.attrs.get("typeface"),
    eastAsian: kid(rPr, "ea", A_NS)?.attrs.get("typeface"),
    color: solidColor(rPr),
  };
}

function readParagraphs(txBody: XmlElement | undefined, counter: { t: number }): PptxParagraph[] {
  return kids(txBody, "p", A_NS).map((p) => {
    const pPr = kid(p, "pPr", A_NS);
    const runs: PptxRun[] = [];
    let text = "";
    for (const c of childElements(p)) {
      if (c.ns !== A_NS) continue;
      if (c.local === "r" || c.local === "fld") {
        const run = readRun(c, counter);
        runs.push(run);
        text += run.text;
      } else if (c.local === "br") text += "\n";
    }
    let bullet: string | undefined;
    if (kid(pPr, "buNone", A_NS)) bullet = "none";
    else if (kid(pPr, "buChar", A_NS)) bullet = "char";
    else if (kid(pPr, "buAutoNum", A_NS)) bullet = "auto";
    else if (kid(pPr, "buBlip", A_NS)) bullet = "blip";
    return { runs, text, align: pPr?.attrs.get("algn"), bullet };
  });
}

function readBox(xfrm: XmlElement | undefined): Box | undefined {
  const off = kid(xfrm, "off", A_NS);
  const ext = kid(xfrm, "ext", A_NS);
  const x = intAttr(off, "x");
  const y = intAttr(off, "y");
  const cx = intAttr(ext, "cx");
  const cy = intAttr(ext, "cy");
  if (x === undefined || y === undefined || cx === undefined || cy === undefined) return undefined;
  return { x, y, cx, cy };
}

function placeholderOf(nvPr: XmlElement | undefined): string | undefined {
  const ph = kid(nvPr, "ph", P_NS);
  if (!ph) return undefined;
  return ph.attrs.get("type") ?? "obj";
}

function readShape(el: XmlElement, counter: { t: number }): PptxShape | undefined {
  if (el.ns !== P_NS) return undefined;
  switch (el.local) {
    case "sp": {
      const nvPr = kid(kid(el, "nvSpPr", P_NS), "nvPr", P_NS);
      const paragraphs = readParagraphs(kid(el, "txBody", P_NS), counter);
      return {
        kind: "text",
        placeholder: placeholderOf(nvPr),
        box: readBox(kid(kid(el, "spPr", P_NS), "xfrm", A_NS)),
        paragraphs,
        table: undefined,
        text: paragraphs.map((p) => p.text).join("\n"),
      };
    }
    case "pic": {
      const nvPr = kid(kid(el, "nvPicPr", P_NS), "nvPr", P_NS);
      const isMedia = descendants(nvPr ?? el).some(
        (d) => d.local === "audioFile" || d.local === "videoFile" || d.local === "media",
      );
      return {
        kind: isMedia ? "media" : "picture",
        placeholder: placeholderOf(nvPr),
        box: readBox(kid(kid(el, "spPr", P_NS), "xfrm", A_NS)),
        paragraphs: [],
        table: undefined,
        text: "",
      };
    }
    case "graphicFrame": {
      const nvPr = kid(kid(el, "nvGraphicFramePr", P_NS), "nvPr", P_NS);
      const data = kid(kid(el, "graphic", A_NS), "graphicData", A_NS);
      const tbl = kid(data, "tbl", A_NS);
      const table = tbl
        ? kids(tbl, "tr", A_NS).map((tr) =>
            kids(tr, "tc", A_NS).map((tc) =>
              readParagraphs(kid(tc, "txBody", A_NS), counter)
                .map((p) => p.text)
                .join("\n"),
            ),
          )
        : undefined;
      return {
        kind: tbl ? "table" : "other",
        placeholder: placeholderOf(nvPr),
        box: readBox(kid(el, "xfrm", P_NS)),
        paragraphs: [],
        table,
        text: "",
      };
    }
    case "grpSp":
      ooxmlFail("PPTX_GROUP_SHAPE");
      break;
    case "cxnSp":
      return {
        kind: "other",
        placeholder: undefined,
        box: undefined,
        paragraphs: [],
        table: undefined,
        text: "",
      };
    default:
      return undefined;
  }
}

function countText(root: XmlElement): number {
  return descendants(root).filter((d) => d.local === "t" && d.ns === A_NS).length;
}

function readSlidePart(pkg: OoxmlPackage, name: string): { root: XmlElement; shapes: PptxShape[] } {
  const root = pkg.xml(name);
  if (!root || root.ns !== P_NS) ooxmlFail("PPTX_SLIDE");
  const tree = kid(kid(root, "cSld", P_NS), "spTree", P_NS);
  if (!tree) ooxmlFail("PPTX_SLIDE");
  const counter = { t: 0 };
  const shapes: PptxShape[] = [];
  for (const c of childElements(tree)) {
    if (c.ns !== P_NS) {
      if (c.local === "AlternateContent") ooxmlFail("PPTX_ALTERNATE_CONTENT");
      continue;
    }
    const shape = readShape(c, counter);
    if (shape) shapes.push(shape);
  }
  if (counter.t !== countText(tree)) ooxmlFail("PPTX_TEXT_UNREAD");
  return { root, shapes };
}

function readBackground(root: XmlElement): string | undefined {
  const bg = kid(kid(root, "cSld", P_NS), "bg", P_NS);
  if (!bg) return undefined;
  const bgPr = kid(bg, "bgPr", P_NS);
  if (!bgPr) return "scheme"; // a `p:bgRef` into the theme
  return solidColor(bgPr) ?? "other";
}

function readTransition(root: XmlElement): string[] | undefined {
  const found: XmlElement[] = [];
  for (const c of childElements(root)) {
    if (c.local === "transition" && c.ns === P_NS) found.push(c);
    else if (c.local === "AlternateContent")
      for (const d of descendants(c)) if (d.local === "transition") found.push(d);
  }
  if (found.length === 0) return undefined;
  return found.flatMap((t) => descendants(t).map((d) => d.local));
}

const MEDIA_TYPES = new Set([
  `${REL_NS}/audio`,
  `${REL_NS}/video`,
  "http://schemas.microsoft.com/office/2007/relationships/media",
]);

/** Read a saved Impress presentation. Throws `OoxmlError` (a code only) on anything it refuses. */
export function readPptxDocument(bytes: Uint8Array): PptxDocument {
  const pkg = openPackage(bytes, PPTX_MAIN_TYPES);
  const pres = pkg.xml(pkg.main);
  if (!pres || pres.ns !== P_NS || pres.local !== "presentation") ooxmlFail("PPTX_PRESENTATION");
  const sz = kid(pres, "sldSz", P_NS);
  const width = intAttr(sz, "cx");
  const height = intAttr(sz, "cy");
  if (width === undefined || height === undefined || width <= 0 || height <= 0)
    ooxmlFail("PPTX_PRESENTATION");
  const rels = pkg.rels(pkg.main);
  const listed = new Set<string>();
  const slides: PptxSlide[] = kids(kid(pres, "sldIdLst", P_NS), "sldId", P_NS).map((sldId) => {
    const id = nsAttr(sldId, REL_NS, "id");
    const rel = id === undefined ? undefined : rels.get(id);
    if (!rel || rel.external || rel.type !== `${REL_NS}/slide`) ooxmlFail("PPTX_SLIDE");
    // One slide part listed twice would make two "slides" that are one part (a duplicate
    // nobody made): refused.
    if (listed.has(rel.target)) ooxmlFail("PPTX_SLIDE_REPEATED");
    listed.add(rel.target);
    const { root, shapes } = readSlidePart(pkg, rel.target);
    if (root.local !== "sld") ooxmlFail("PPTX_SLIDE");
    const slideRels = [...pkg.rels(rel.target).values()];
    const notesRel = slideRels.find((r) => r.type === `${REL_NS}/notesSlide`);
    let notes: string | undefined;
    if (notesRel) {
      const n = readSlidePart(pkg, notesRel.target);
      if (n.root.local !== "notes") ooxmlFail("PPTX_NOTES");
      notes = n.shapes
        .filter((s) => s.placeholder === "body")
        .map((s) => s.text)
        .join("\n");
    }
    const media = slideRels
      .filter((r) => MEDIA_TYPES.has(r.type) && !r.external && pkg.entries.has(r.target))
      .map((r) => r.target);
    return {
      shapes,
      background: readBackground(root),
      notes,
      transition: readTransition(root),
      media,
    };
  });
  return { width, height, slides };
}

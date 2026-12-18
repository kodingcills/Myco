/**
 * Minimal Writer and Impress packages for the #1184 instruction-spec tests: the persisted
 * states the specs judge, built by hand (no LibreOffice, no VM). Each builder writes only the
 * parts the format needs; a test passes the XML that matters to it.
 */
import { cellKey, writeXlsx, type XlsxCell } from "../../src/tasks/calc-xlsxgen.ts";
import { writeZip } from "../../src/tasks/writer-docgen.ts";

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const enc = (s: string) => new TextEncoder().encode(s);

function rels(list: readonly [string, string, string, boolean?][]): string {
  return `${HEAD}<Relationships xmlns="${PKG_REL}">${list
    .map(
      ([id, type, target, external]) =>
        `<Relationship Id="${id}" Type="${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`,
    )
    .join("")}</Relationships>`;
}

// ---------------------------------------------------------------------------
// docx
// ---------------------------------------------------------------------------

/** A run: text and optional `w:rPr` children. */
export const run = (text: string, rPr = "") =>
  `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
/** A paragraph: runs and optional `w:pPr` children. */
export const para = (runs: string, pPr = "") =>
  `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${runs}</w:p>`;
export const font = (name: string) => `<w:rFonts w:ascii="${name}" w:hAnsi="${name}"/>`;

export interface DocxParts {
  /** Inner XML of `w:body` (before the final `w:sectPr`). */
  readonly body: string;
  /** Inner XML of the final `w:sectPr` (footer references, `w:titlePg`). */
  readonly sectPr?: string;
  /** Inner XML of `w:styles`; default: a Normal style in Liberation Serif 12 pt. */
  readonly styles?: string;
  /** Footer parts by relationship id: inner XML of `w:ftr`. */
  readonly footers?: Readonly<Record<string, string>>;
  /** Header parts by relationship id: inner XML of `w:hdr` (#1191). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Inner XML of `w:footnotes`, `w:endnotes`, `w:comments` parts, when given (#1191 round 3). */
  readonly notes?: Readonly<Partial<Record<"footnotes" | "endnotes" | "comments", string>>>;
  /** Embedded images by relationship id: media filename and raw bytes (#1197). */
  readonly images?: Readonly<
    Record<string, { readonly target: string; readonly bytes: Uint8Array }>
  >;
  /** Embedded images for header/footer parts, keyed by part rel id (e.g. `rIdH1`) (#1197). */
  readonly partImages?: Readonly<
    Record<
      string,
      Readonly<Record<string, { readonly target: string; readonly bytes: Uint8Array }>>
    >
  >;
  /**
   * A header or footer relationship's type by its id, in place of the usual one (#1415 round 2
   * B3: a part a section's reference names by `r:id` whatever its relationship type).
   */
  readonly relTypes?: Readonly<Record<string, string>>;
  /** Inner XML of a `w:settings` part (`word/settings.xml`), when given (#1421 G4). */
  readonly settings?: string;
  /** Inner XML of a `w:numbering` part (`word/numbering.xml`), when given (#1421 O1). */
  readonly numbering?: string;
  /** External hyperlink targets by relationship id (#1421 O1). */
  readonly hyperlinks?: Readonly<Record<string, string>>;
}

/** An inline drawing holding one embedded picture blip (`r:embed`) (#1197). */
export const docxPic = (rId: string) =>
  `<w:r><w:drawing><a:blip xmlns:a="${A}" r:embed="${rId}"/></w:drawing></w:r>`;

const NOTE_PARTS = [
  ["footnotes", "footnotes"],
  ["endnotes", "endnotes"],
  ["comments", "comments"],
] as const;

export function docx(parts: DocxParts): Uint8Array {
  const footers = Object.entries(parts.footers ?? {});
  const headers = Object.entries(parts.headers ?? {});
  const images = Object.entries(parts.images ?? {});
  const notes = NOTE_PARTS.filter(([kind]) => parts.notes?.[kind] !== undefined);
  const extra = (["settings", "numbering"] as const).flatMap((kind) => {
    const xml = parts[kind];
    return xml === undefined ? [] : [[kind, xml] as const];
  });
  const styles =
    parts.styles ??
    `<w:docDefaults><w:rPrDefault><w:rPr>${font("Liberation Serif")}<w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`;
  const files: [string, string | Uint8Array][] = [
    [
      "[Content_Types].xml",
      `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${footers
        .map(
          ([id]) =>
            `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`,
        )
        .join("")}${headers
        .map(
          ([id]) =>
            `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`,
        )
        .join("")}${notes
        .map(
          ([kind]) =>
            `<Override PartName="/word/${kind}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/>`,
        )
        .join("")}${extra
        .map(
          ([kind]) =>
            `<Override PartName="/word/${kind}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/>`,
        )
        .join("")}</Types>`,
    ],
    ["_rels/.rels", rels([["rId1", `${REL}/officeDocument`, "word/document.xml"]])],
    [
      "word/_rels/document.xml.rels",
      rels([
        ["rIdStyles", `${REL}/styles`, "styles.xml"],
        ...footers.map(([id]): [string, string, string] => [
          id,
          parts.relTypes?.[id] ?? `${REL}/footer`,
          `${id}.xml`,
        ]),
        ...headers.map(([id]): [string, string, string] => [
          id,
          parts.relTypes?.[id] ?? `${REL}/header`,
          `${id}.xml`,
        ]),
        ...images.map(([id, img]): [string, string, string] => [
          id,
          `${REL}/image`,
          `media/${img.target}`,
        ]),
        ...notes.map(([kind]): [string, string, string] => [
          `rId${kind}`,
          `${REL}/${kind}`,
          `${kind}.xml`,
        ]),
        ...extra.map(([kind]): [string, string, string] => [
          `rId${kind}`,
          `${REL}/${kind}`,
          `${kind}.xml`,
        ]),
        ...Object.entries(parts.hyperlinks ?? {}).map(
          ([id, url]): [string, string, string, boolean] => [id, `${REL}/hyperlink`, url, true],
        ),
      ]),
    ],
    ["word/styles.xml", `${HEAD}<w:styles xmlns:w="${W}">${styles}</w:styles>`],
    [
      "word/document.xml",
      `${HEAD}<w:document xmlns:w="${W}" xmlns:r="${REL}"><w:body>${parts.body}<w:sectPr>${parts.sectPr ?? ""}</w:sectPr></w:body></w:document>`,
    ],
    ...footers.map(([id, xml]): [string, string] => [
      `word/${id}.xml`,
      `${HEAD}<w:ftr xmlns:w="${W}" xmlns:r="${REL}">${xml}</w:ftr>`,
    ]),
    ...headers.map(([id, xml]): [string, string] => [
      `word/${id}.xml`,
      `${HEAD}<w:hdr xmlns:w="${W}" xmlns:r="${REL}">${xml}</w:hdr>`,
    ]),
    ...notes.map(([kind, root]): [string, string] => [
      `word/${kind}.xml`,
      `${HEAD}<w:${root} xmlns:w="${W}">${parts.notes?.[kind] ?? ""}</w:${root}>`,
    ]),
    ...images.map(([, img]): [string, Uint8Array] => [`word/media/${img.target}`, img.bytes]),
    ...extra.map(([kind, xml]): [string, string] => [
      `word/${kind}.xml`,
      `${HEAD}<w:${kind} xmlns:w="${W}">${xml}</w:${kind}>`,
    ]),
  ];
  for (const [partId, imgMap] of Object.entries(parts.partImages ?? {})) {
    const entries = Object.entries(imgMap);
    files.push([
      `word/_rels/${partId}.xml.rels`,
      rels(
        entries.map(([id, img]): [string, string, string] => [
          id,
          `${REL}/image`,
          `media/${img.target}`,
        ]),
      ),
    ]);
    for (const [, img] of entries) {
      const mediaPath = `word/media/${img.target}`;
      if (!files.some(([name]) => name === mediaPath)) files.push([mediaPath, img.bytes]);
    }
  }
  return writeZip(
    files.map(([name, data]) => ({ name, data: typeof data === "string" ? enc(data) : data })),
  );
}

// ---------------------------------------------------------------------------
// pptx
// ---------------------------------------------------------------------------

export interface SlideParts {
  /** Inner XML of `p:spTree`. */
  readonly tree: string;
  /** `p:bg` element, if the slide sets a background. */
  readonly bg?: string;
  /** Inner XML of the notes slide's body placeholder text, if the slide has notes. */
  readonly notes?: string;
  /** Extra XML after `p:clrMapOvr` (a `p:transition`). */
  readonly tail?: string;
  /** Extra relationships and package entries (audio). */
  readonly media?: { readonly target: string; readonly type: string; readonly bytes: Uint8Array };
  /** Embedded images by relationship id: media filename and raw bytes (#1197). */
  readonly images?: Readonly<
    Record<string, { readonly target: string; readonly bytes: Uint8Array }>
  >;
}

export const rPr = (attrs: string, inner = "") =>
  `<a:rPr lang="en-US"${attrs ? ` ${attrs}` : ""}>${inner}</a:rPr>`;
export const solid = (hex: string) => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;
/** A shape: placeholder type ("" for none), box in EMU, paragraphs XML. */
export function sp(
  ph: string,
  box: readonly [number, number, number, number] | undefined,
  paragraphs: string,
): string {
  const nv = `<p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${ph ? `<p:ph type="${ph}"/>` : ""}</p:nvPr></p:nvSpPr>`;
  const xfrm = box
    ? `<a:xfrm><a:off x="${box[0]}" y="${box[1]}"/><a:ext cx="${box[2]}" cy="${box[3]}"/></a:xfrm>`
    : "";
  return `<p:sp>${nv}<p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/>${paragraphs}</p:txBody></p:sp>`;
}
/** A paragraph of runs: each [text, rPr XML]. */
export const ap = (runs: readonly [string, string][], pPr = "") =>
  `<a:p>${pPr}${runs.map(([t, r]) => `<a:r>${r}<a:t>${t}</a:t></a:r>`).join("")}</a:p>`;
export function pic(box: readonly [number, number, number, number], rId?: string): string {
  const fill = rId ? `<p:blipFill><a:blip r:embed="${rId}"/></p:blipFill>` : "<p:blipFill/>";
  return `<p:pic><p:nvPicPr><p:cNvPr id="3" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>${fill}<p:spPr><a:xfrm><a:off x="${box[0]}" y="${box[1]}"/><a:ext cx="${box[2]}" cy="${box[3]}"/></a:xfrm></p:spPr></p:pic>`;
}
export const bgSolid = (hex: string) => `<p:bg><p:bgPr>${solid(hex)}<a:effectLst/></p:bgPr></p:bg>`;

/** 4:3 slides, 25.4 cm x 19.05 cm. */
export const SLIDE_W = 9144000;
export const SLIDE_H = 6858000;

export function pptx(
  slides: readonly SlideParts[],
  size: readonly [number, number] = [SLIDE_W, SLIDE_H],
  /** Fault test: list slide 1's part a second time at the end of the slide list. */
  repeatFirst = false,
): Uint8Array {
  const files: [string, string | Uint8Array][] = [];
  const overrides: string[] = [
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
  ];
  slides.forEach((s, i) => {
    const n = i + 1;
    overrides.push(
      `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    );
    const slideRels: [string, string, string][] = [];
    if (s.notes !== undefined) {
      slideRels.push(["rIdN", `${REL}/notesSlide`, `../notesSlides/notesSlide${n}.xml`]);
      files.push([
        `ppt/notesSlides/notesSlide${n}.xml`,
        `${HEAD}<p:notes xmlns:p="${P}" xmlns:a="${A}"><p:cSld><p:spTree>${sp("body", undefined, s.notes)}</p:spTree></p:cSld></p:notes>`,
      ]);
    }
    if (s.media) {
      slideRels.push(["rIdM", s.media.type, `../media/${s.media.target}`]);
      if (!files.some(([name]) => name === `ppt/media/${s.media?.target}`))
        files.push([`ppt/media/${s.media.target}`, s.media.bytes]);
    }
    for (const [id, img] of Object.entries(s.images ?? {})) {
      slideRels.push([id, `${REL}/image`, `../media/${img.target}`]);
      if (!files.some(([name]) => name === `ppt/media/${img.target}`))
        files.push([`ppt/media/${img.target}`, img.bytes]);
    }
    files.push([`ppt/slides/_rels/slide${n}.xml.rels`, rels(slideRels)]);
    files.push([
      `ppt/slides/slide${n}.xml`,
      `${HEAD}<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${REL}"><p:cSld>${s.bg ?? ""}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${s.tree}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>${s.tail ?? ""}</p:sld>`,
    ]);
  });
  files.unshift(
    [
      "[Content_Types].xml",
      `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="mp3" ContentType="audio/mpeg"/><Default Extension="wav" ContentType="audio/wav"/><Default Extension="png" ContentType="image/png"/>${overrides.join("")}</Types>`,
    ],
    ["_rels/.rels", rels([["rId1", `${REL}/officeDocument`, "ppt/presentation.xml"]])],
    [
      "ppt/_rels/presentation.xml.rels",
      rels(
        slides.map((_, i): [string, string, string] => [
          `rId${i + 10}`,
          `${REL}/slide`,
          `slides/slide${i + 1}.xml`,
        ]),
      ),
    ],
    [
      "ppt/presentation.xml",
      `${HEAD}<p:presentation xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${REL}"><p:sldIdLst>${slides
        .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 10}"/>`)
        .concat(repeatFirst ? ['<p:sldId id="999" r:id="rId10"/>'] : [])
        .join(
          "",
        )}</p:sldIdLst><p:sldSz cx="${size[0]}" cy="${size[1]}"/><p:notesSz cx="${size[1]}" cy="${size[0]}"/></p:presentation>`,
    ],
  );
  return writeZip(
    files.map(([name, data]) => ({ name, data: typeof data === "string" ? enc(data) : data })),
  );
}

// ---------------------------------------------------------------------------
// xlsx
// ---------------------------------------------------------------------------

/** A one-sheet workbook from rows of cells (strings are text, numbers are General numbers). */
export function xlsx(
  rows: readonly (readonly (string | number | XlsxCell | null)[])[],
): Uint8Array {
  const cells = new Map<string, XlsxCell>();
  for (const [r, row] of rows.entries())
    for (const [col, v] of row.entries()) {
      if (v === null) continue;
      const cell: XlsxCell =
        typeof v === "string"
          ? { kind: "text", text: v }
          : typeof v === "number"
            ? { kind: "number", value: v }
            : v;
      cells.set(cellKey(r, col), cell);
    }
  return writeXlsx([{ name: "Sheet1", cells }]);
}

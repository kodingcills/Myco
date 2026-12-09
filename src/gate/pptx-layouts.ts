/**
 * Slide layouts of a saved Impress presentation (post-R1 fail-closed rule, #1186): for each
 * slide, in presentation order, the layout it uses, as the layout part's `type` attribute and
 * its `p:cSld` name. The R1 reader (`pptx-document.ts`, pinned by digest in pre-registration v7)
 * does not read layouts, so this small reader sits beside it and reads only the layout identity.
 *
 * Fail closed: anything unexpected (no presentation part, a slide with more than one layout
 * relationship or an external one, a layout part that is missing or of another kind) throws an
 * `OoxmlError`; the caller answers uncertain, never a verdict. A slide with no layout
 * relationship is `undefined`, compared as such.
 *
 * Independence: gate code only. It reads the persisted document and nothing else.
 */
import { kid, kids, nsAttr, ooxmlFail, openPackage, REL_NS } from "./ooxml-package.ts";
import { P_NS } from "./pptx-document.ts";

const PPTX_MAIN_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml",
  "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml",
]);

/** One slide's layout: the layout part's `type` (undefined when unset) and its name. */
export interface SlideLayout {
  readonly type: string | undefined;
  readonly name: string;
}

/**
 * The layout of every slide, in presentation order; `undefined` for a slide with no layout
 * relationship. Throws `OoxmlError` on anything odd.
 */
export function readSlideLayouts(bytes: Uint8Array): (SlideLayout | undefined)[] {
  const pkg = openPackage(bytes, PPTX_MAIN_TYPES);
  const pres = pkg.xml(pkg.main);
  if (!pres || pres.ns !== P_NS || pres.local !== "presentation") ooxmlFail("PPTX_PRESENTATION");
  const rels = pkg.rels(pkg.main);
  return kids(kid(pres, "sldIdLst", P_NS), "sldId", P_NS).map((sldId) => {
    const id = nsAttr(sldId, REL_NS, "id");
    const rel = id === undefined ? undefined : rels.get(id);
    if (!rel || rel.external || rel.type !== `${REL_NS}/slide`) ooxmlFail("PPTX_SLIDE");
    const layoutRels = [...pkg.rels(rel.target).values()].filter(
      (r) => r.type === `${REL_NS}/slideLayout`,
    );
    // No layout relationship at all: the slide names no layout (compared as such).
    if (layoutRels.length === 0) return undefined;
    const only = layoutRels[0];
    if (layoutRels.length !== 1 || only === undefined || only.external)
      ooxmlFail("PPTX_SLIDE_LAYOUT");
    const layout = pkg.xml(only.target);
    if (!layout || layout.ns !== P_NS || layout.local !== "sldLayout")
      ooxmlFail("PPTX_SLIDE_LAYOUT");
    return {
      type: layout.attrs.get("type"),
      name: kid(layout, "cSld", P_NS)?.attrs.get("name") ?? "",
    };
  });
}

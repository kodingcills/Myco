import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BrowserContext, Page } from "@playwright/test";

/**
 * Screenshot runs only (lead ruling on issue 1111 round 2, B3): when MYCO_GENERAL_SANS_DIR names
 * a folder holding Fontshare's General Sans stylesheet (`general-sans.css`) and its woff2 files,
 * fetched outside the repo, the browser is put online and every request to fontshare.com is
 * answered from that folder. Any other network request is aborted and recorded. No font file is
 * ever committed, and font loading in the product is unchanged: the canvas still links Fontshare's
 * stylesheet itself when it is online.
 */
export const generalSansDir = process.env.MYCO_GENERAL_SANS_DIR;

export interface GeneralSansRoute {
  enabled: boolean;
  /** Requests that tried to leave the machine (should stay empty). */
  unexpected: string[];
  /** Fontshare requests answered from the local folder. */
  served: string[];
}

export async function routeGeneralSans(
  context: BrowserContext,
  loopbackOrigin?: string,
): Promise<GeneralSansRoute> {
  const result: GeneralSansRoute = { enabled: Boolean(generalSansDir), unexpected: [], served: [] };
  if (!generalSansDir) return result;
  const dir = generalSansDir;
  await context.route(/^https?:\/\//, async (route) => {
    const url = route.request().url();
    if (loopbackOrigin && new URL(url).origin === loopbackOrigin) {
      await route.continue();
      return;
    }
    if (/^https:\/\/api\.fontshare\.com\/v2\/css/.test(url)) {
      result.served.push(url);
      await route.fulfill({
        status: 200,
        contentType: "text/css",
        body: await readFile(join(dir, "general-sans.css"), "utf8"),
      });
      return;
    }
    if (/^https:\/\/cdn\.fontshare\.com\/wf\/.+\.woff2$/.test(url)) {
      result.served.push(url);
      await route.fulfill({
        status: 200,
        contentType: "font/woff2",
        headers: { "access-control-allow-origin": "*" },
        body: await readFile(join(dir, basename(new URL(url).pathname))),
      });
      return;
    }
    result.unexpected.push(url);
    await route.abort();
  });
  return result;
}

/** Proof that General Sans really rendered: the face is loaded and the check passes. */
export async function generalSansProof(page: Page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await document.fonts.load('400 13px "General Sans"');
    await document.fonts.load('600 13px "General Sans"');
    const faces = [...document.fonts]
      .filter((f) => f.family.replace(/["']/g, "") === "General Sans")
      .map((f) => `${f.weight} ${f.status}`);
    const sample = document.querySelector("[data-canvas-header] h1");
    return {
      check: document.fonts.check('13px "General Sans"'),
      faces,
      linked: Boolean(document.querySelector("link[data-general-sans]")),
      computedFamily: sample ? getComputedStyle(sample).fontFamily : "",
    };
  });
}

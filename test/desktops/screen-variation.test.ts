/**
 * #903 screen variation: the axes and levels, the covering design, the Linux harness
 * parameters, and the guarantees on the desktop backend and fleet rows: every desktop states
 * its screen, a backend that cannot apply a variant refuses any non-default one before a
 * desktop starts, and every row records the variant and whether it was applied. Also pins
 * that the grader cannot see the screen. No VM, no display, no network.
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CapturedBytes,
  checkSpec,
  type DesktopBackend,
  type DesktopError,
  type DesktopHandle,
  type DesktopSpec,
  type RunResult,
} from "../../src/desktops/backend.ts";
import { type FleetTrial, runFleet } from "../../src/desktops/fleet.ts";
import { LocalProcessBackend } from "../../src/desktops/local-process.ts";
import {
  AXIS_NAMES,
  COVERING_DESIGN_ID,
  checkScreenVariant,
  coveringDesign,
  DEFAULT_SCREEN_VARIANT,
  isDefaultScreenVariant,
  linuxScreenParams,
  SCREEN_AXES,
  type ScreenVariant,
  screenVariantId,
  uncoveredPairs,
} from "../../src/desktops/screen-variation.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const NON_DEFAULT: ScreenVariant = coveringDesign()[11]!; // 1920x1080, 200%, dark, ar-SA

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return (e as DesktopError).code ?? `not coded: ${String(e)}`;
  }
  return "no error";
}

describe("axes and levels", () => {
  it("has the four axes the issue names, with the issue's DPI levels", () => {
    expect(AXIS_NAMES).toEqual(["resolution", "dpiScale", "theme", "language"]);
    expect(SCREEN_AXES.dpiScale).toEqual([100, 125, 150, 200]);
    expect(SCREEN_AXES.theme).toEqual(["light", "dark", "high-contrast"]);
    expect(SCREEN_AXES.resolution).toHaveLength(4);
    expect(SCREEN_AXES.language).toHaveLength(4);
  });

  it("the default is level 0 of every axis and is the Linux fleet's Xvfb screen today", () => {
    expect(DEFAULT_SCREEN_VARIANT).toEqual({
      resolution: "1280x800",
      dpiScale: 100,
      theme: "light",
      language: "en-US",
    });
    const params = linuxScreenParams(DEFAULT_SCREEN_VARIANT);
    expect(params.xvfbScreen).toBe("1280x800x24");
    expect(params.dpi).toBe(96);
    // The fleet's Xvfb screen (track L backend) is the default's.
    expect(readFileSync(join(ROOT, "src/parallel/linux-backend.ts"), "utf8")).toContain(
      `"${params.xvfbScreen}"`,
    );
  });
});

describe("checkScreenVariant", () => {
  it("accepts every design variant and returns a frozen copy", () => {
    for (const v of coveringDesign()) {
      const checked = checkScreenVariant({ ...v });
      expect(checked).toEqual(v);
      expect(Object.isFrozen(checked)).toBe(true);
    }
  });

  it.each([
    ["null", null],
    ["a string", "r1280x800-s100-light-en-US"],
    ["an array", [1280, 100, "light", "en-US"]],
    ["a missing axis", { resolution: "1280x800", dpiScale: 100, theme: "light" }],
    ["an extra key", { ...DEFAULT_SCREEN_VARIANT, contrast: "high" }],
    ["an unknown resolution", { ...DEFAULT_SCREEN_VARIANT, resolution: "800x600" }],
    ["an unknown scale", { ...DEFAULT_SCREEN_VARIANT, dpiScale: 175 }],
    ["a scale as a string", { ...DEFAULT_SCREEN_VARIANT, dpiScale: "100" }],
    ["an unknown theme", { ...DEFAULT_SCREEN_VARIANT, theme: "sepia" }],
    ["an unknown language", { ...DEFAULT_SCREEN_VARIANT, language: "xx-SECRET" }],
  ])("refuses %s with a code only, never echoing the value", (_name, value) => {
    let message = "no error";
    let code = "";
    try {
      checkScreenVariant(value);
    } catch (e) {
      message = (e as Error).message;
      code = (e as { code: string }).code;
    }
    expect(code).toBe("SCREEN_VARIANT_INVALID");
    expect(message).toBe("SCREEN_VARIANT_INVALID");
  });

  it("ids are stable and readable; only the default is the default", () => {
    expect(screenVariantId(DEFAULT_SCREEN_VARIANT)).toBe("r1280x800-s100-light-en-US");
    expect(isDefaultScreenVariant({ ...DEFAULT_SCREEN_VARIANT })).toBe(true);
    for (const axis of AXIS_NAMES) {
      const other = SCREEN_AXES[axis][1];
      expect(isDefaultScreenVariant({ ...DEFAULT_SCREEN_VARIANT, [axis]: other })).toBe(false);
    }
  });
});

describe("covering design", () => {
  const design = coveringDesign();

  it("is 16 distinct valid variants out of 192, row 0 the default", () => {
    const full = AXIS_NAMES.reduce((n, a) => n * SCREEN_AXES[a].length, 1);
    expect(full).toBe(192);
    expect(design).toHaveLength(16);
    expect(new Set(design.map(screenVariantId)).size).toBe(16);
    expect(design[0]).toEqual(DEFAULT_SCREEN_VARIANT);
    expect(COVERING_DESIGN_ID).toBe("pairwise-oa16-gf4");
  });

  it("covers every pair of levels of every two axes", () => {
    expect(uncoveredPairs(design)).toEqual([]);
  });

  it("is minimal: dropping any one row leaves a pair uncovered", () => {
    for (let i = 0; i < design.length; i += 1) {
      const without = design.filter((_, j) => j !== i);
      expect(uncoveredPairs(without).length).toBeGreaterThan(0);
    }
  });

  it("the default alone covers almost nothing (the pair check is not vacuous)", () => {
    // 6 axis pairs: 4x4 + 4x3 + 4x4 + 4x3 + 4x4 + 3x4 = 84 level pairs, 6 covered.
    expect(uncoveredPairs([DEFAULT_SCREEN_VARIANT])).toHaveLength(78);
  });

  it("the spec's table is the design, row for row", () => {
    const doc = readFileSync(join(ROOT, "docs/product/screen-variation.md"), "utf8");
    design.forEach((v, i) => {
      const row = `| ${i} | \`${screenVariantId(v)}\` | ${v.resolution} | ${v.dpiScale} | ${v.theme} | ${v.language} |`;
      expect(doc).toContain(row);
    });
  });
});

describe("Linux harness parameters", () => {
  it("realise every axis of a non-default variant", () => {
    expect(linuxScreenParams(NON_DEFAULT)).toEqual({
      xvfbScreen: "1920x1080x24",
      dpi: 192,
      xvfbArgs: ["-screen", "0", "1920x1080x24", "-dpi", "192"],
      xresources: ["Xft.dpi: 192"],
      env: {
        GTK_THEME: "Adwaita:dark",
        LANG: "ar_SA.UTF-8",
        LC_ALL: "ar_SA.UTF-8",
        LANGUAGE: "ar_SA",
      },
    });
  });

  it("differ for every two design variants", () => {
    const seen = new Set(coveringDesign().map((v) => JSON.stringify(linuxScreenParams(v))));
    expect(seen.size).toBe(16);
  });

  it("map DPI scaling to 96 x scale / 100 and theme to the GTK theme", () => {
    expect(
      SCREEN_AXES.dpiScale.map(
        (s) => linuxScreenParams({ ...DEFAULT_SCREEN_VARIANT, dpiScale: s }).dpi,
      ),
    ).toEqual([96, 120, 144, 192]);
    expect(
      SCREEN_AXES.theme.map(
        (t) => linuxScreenParams({ ...DEFAULT_SCREEN_VARIANT, theme: t }).env.GTK_THEME,
      ),
    ).toEqual(["Adwaita", "Adwaita:dark", "HighContrast"]);
  });

  it("refuse an invalid variant", () => {
    expect(() => linuxScreenParams({ ...DEFAULT_SCREEN_VARIANT, theme: "x" } as never)).toThrow(
      "SCREEN_VARIANT_INVALID",
    );
  });
});

/** A backend that applies screens: records the spec it was handed, writes a fixed doc. */
class FakeScreenBackend implements DesktopBackend {
  readonly kind = "fake-screen/1";
  readonly isolation = "process" as const;
  readonly enforcesNetworkOff = false;
  readonly appliesScreen = true;
  readonly specs: DesktopSpec[] = [];
  async create(spec: DesktopSpec): Promise<DesktopHandle> {
    checkSpec(spec);
    this.specs.push(spec);
    return {
      id: spec.trialKey,
      trialKey: spec.trialKey,
      backend: this.kind,
      isolation: this.isolation,
    };
  }
  async run(): Promise<RunResult> {
    return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
  }
  async capture(_h: DesktopHandle, path: string): Promise<CapturedBytes | null> {
    const bytes = Buffer.from("id,qty\nEMP-0001,42\n");
    return { path, bytes, sha256: "x", size: bytes.length };
  }
  async destroy(): Promise<void> {}
}

const trial = (k: number, screen: unknown = DEFAULT_SCREEN_VARIANT): FleetTrial =>
  ({
    trialKey: `t-${k}/r-${k}`,
    taskId: `t-${k}`,
    runId: `r-${k}`,
    image: "myco-linux-desktop/1",
    seed: [],
    argv: [process.execPath, "-e", "require('fs').writeFileSync('doc.csv', 'x')"],
    capturePath: "doc.csv",
    canary: `canary-${k}-abcdefghijklmnop`,
    timeoutMs: 10_000,
    screen,
  }) as FleetTrial;

describe("desktop spec and local-process backend", () => {
  let base: string;
  let backend: LocalProcessBackend;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "myco-screen-"));
    backend = new LocalProcessBackend({ baseDir: base });
  });
  const desktops = () => readdirSync(base).filter((n) => n.startsWith("d-"));
  const spec = (screen: unknown): DesktopSpec =>
    ({
      trialKey: "t-1/r-1",
      image: "myco-linux-desktop/1",
      network: "off",
      seed: [],
      screen,
    }) as DesktopSpec;

  it("a spec without a valid screen is refused (BAD_SPEC)", async () => {
    expect(await codeOf(() => checkSpec(spec(undefined)))).toBe("BAD_SPEC");
    expect(await codeOf(() => checkSpec(spec({ ...DEFAULT_SCREEN_VARIANT, theme: "x" })))).toBe(
      "BAD_SPEC",
    );
    expect(await codeOf(backend.create(spec(undefined)))).toBe("BAD_SPEC");
    expect(desktops()).toEqual([]);
  });

  it("local-process cannot apply a screen, says so, and refuses a non-default variant", async () => {
    expect(backend.appliesScreen).toBe(false);
    expect(await codeOf(backend.create(spec(NON_DEFAULT)))).toBe("SCREEN_UNSUPPORTED");
    expect(desktops()).toEqual([]);
  });

  it.each(AXIS_NAMES.map((a) => [a]))(
    "refuses a variant that differs from the default only in %s",
    async (axis) => {
      const one = { ...DEFAULT_SCREEN_VARIANT, [axis]: SCREEN_AXES[axis][1] };
      expect(await codeOf(backend.create(spec(one)))).toBe("SCREEN_UNSUPPORTED");
    },
  );

  it("local-process accepts the default", async () => {
    const h = await backend.create(spec({ ...DEFAULT_SCREEN_VARIANT }));
    expect(desktops()).toHaveLength(1);
    await backend.destroy(h);
  });
});

describe("fleet: screen on every row", () => {
  let base: string;
  let backend: LocalProcessBackend;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "myco-screen-fleet-"));
    backend = new LocalProcessBackend({ baseDir: base });
  });
  const desktops = () => readdirSync(base).filter((n) => n.startsWith("d-"));

  it("refuses a batch holding a non-default variant on a backend that cannot apply it, before any desktop starts", async () => {
    expect(
      await codeOf(runFleet(backend, [trial(1), trial(2, NON_DEFAULT)], { concurrency: 1 })),
    ).toBe("SCREEN_UNSUPPORTED");
    expect(desktops()).toEqual([]);
  });

  const noScreen = (): FleetTrial => {
    const { screen: _dropped, ...rest } = trial(2);
    return rest as FleetTrial;
  };
  it.each([
    ["no screen", noScreen],
    ["a null screen", () => trial(2, null)],
    ["an invalid screen", () => trial(2, { ...DEFAULT_SCREEN_VARIANT, language: "xx-XX" })],
  ])(
    "refuses a batch with a trial that has %s (BAD_SPEC), before any desktop starts",
    async (_n, second) => {
      const fake = new FakeScreenBackend();
      expect(await codeOf(runFleet(fake, [trial(1), second()], { concurrency: 1 }))).toBe(
        "BAD_SPEC",
      );
      expect(fake.specs).toEqual([]);
      expect(await codeOf(runFleet(backend, [trial(1), second()], { concurrency: 1 }))).toBe(
        "BAD_SPEC",
      );
      expect(desktops()).toEqual([]);
    },
  );

  it("records the default and screenApplied false on local-process rows", async () => {
    const r = await runFleet(backend, [trial(1), trial(2)], { concurrency: 2 });
    for (const o of r.outcomes) {
      expect(o.error).toBeNull();
      expect(o.screen).toEqual(DEFAULT_SCREEN_VARIANT);
      expect(o.screenApplied).toBe(false);
    }
  });

  it("hands each trial's variant to create explicitly and records it, applied, on a backend that applies screens", async () => {
    const fake = new FakeScreenBackend();
    const design = coveringDesign();
    const trials = design.map((v, i) => trial(i, v));
    const r = await runFleet(fake, trials, { concurrency: 3 });
    expect(fake.specs.map((s) => screenVariantId(s.screen)).sort()).toEqual(
      design.map(screenVariantId).sort(),
    );
    r.outcomes.forEach((o, i) => {
      expect(o.screen).toEqual(design[i]);
      expect(o.screenApplied).toBe(true);
      expect(o.error).toBeNull();
    });
  });

  it("a row that ended in a harness error still records its screen, and the error is a code", async () => {
    const fake = new FakeScreenBackend();
    fake.run = async () => {
      throw new Error("boom /host/path");
    };
    const r = await runFleet(fake, [trial(1, NON_DEFAULT)], { concurrency: 1 });
    expect(r.outcomes[0]?.error).toBe("ERROR");
    expect(r.outcomes[0]?.screen).toEqual(NON_DEFAULT);
    expect(r.outcomes[0]?.screenApplied).toBe(true);
  });
});

describe("grader independence: the grader reads the document, never the screen", () => {
  const IMPORT = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g;
  const files = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(ROOT, dir, f));

  it.each(["src/benchmark", "src/gate", "src/verify"])(
    "no module under %s imports the desktops or variation code",
    (dir) => {
      const found = files(dir);
      expect(found.length).toBeGreaterThan(0);
      const bad = found.filter((f) =>
        [...readFileSync(f, "utf8").matchAll(IMPORT)].some((m) =>
          /desktops\/|screen-(variation|plan|power)/.test(m[1] as string),
        ),
      );
      expect(bad.map((f) => relative(ROOT, f))).toEqual([]);
    },
  );

  it("the variation modules import only node built-ins and each other", () => {
    for (const name of ["screen-variation.ts", "screen-plan.ts", "screen-power.ts"]) {
      const text = readFileSync(join(ROOT, "src/desktops", name), "utf8");
      const specs = [...text.matchAll(IMPORT)].map((m) => m[1] as string);
      for (const s of specs)
        expect(s.startsWith("node:") || /^\.\/screen-[a-z]+\.ts$/.test(s)).toBe(true);
    }
  });
});

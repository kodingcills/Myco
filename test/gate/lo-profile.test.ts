/**
 * The arm (b) gate oracle for public OSWorld tasks (#956): family `libreoffice-profile`,
 * over LibreOffice's persisted user profile, on the two zero-download Impress tasks.
 *
 * Fakes only: profiles are written to a temporary evidence root. No VM, container, download
 * or model. The base profile is the Myco fleet desktop's own (what the guest starts with).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import { EXIT_REFUTED, EXIT_UNCERTAIN, EXIT_VERIFIED, main } from "../../src/gate/cli.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import {
  buildRegistry,
  type EvidenceReader,
  fileEvidenceReader,
  type TaskRegistry,
} from "../../src/gate/gate.ts";
import { decideProfile, type LoProfileSpec, loProfileFamily } from "../../src/gate/lo-profile.ts";
import { agentReasons } from "../../src/gate/reasons.ts";
import { StateCorruptError } from "../../src/gate/state-corrupt.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { expectAgentProjection, operatorGate, tempRoot, writeState } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TASKS_FILE = join(ROOT, "src", "gate", "osworld-tasks.json");
const FLEET_PROFILE = readFileSync(
  join(ROOT, "src", "benchmark", "upstream", "fleet", "registrymodifications.xcu"),
  "utf8",
);
const SLIDE_PANE = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
const AUTOSAVE = "2cd43775-7085-45d8-89fa-9e35c0a915cf";
const STATE = "osworld/libreoffice/registrymodifications.xcu";

const PANE_PATH = "/org.openoffice.Office.Impress/MultiPaneGUI/SlideSorterBar/Visible";
const SAVE_PATH = "/org.openoffice.Office.Recovery/AutoSave";

/** One item the way LibreOffice writes it: `<item oor:path=…><prop oor:name=… oor:op="fuse">`. */
function item(path: string, prop: string, value: string, extra = ""): string {
  return `<item oor:path="${path}"><prop oor:name="${prop}" oor:op="fuse"${extra}><value>${value}</value></prop></item>`;
}

/** The fleet's base profile with `items` added before the closing tag. */
function profile(...items: string[]): string {
  const close = FLEET_PROFILE.lastIndexOf("</oor:items>");
  return `${FLEET_PROFILE.slice(0, close)}${items.join("\n")}${items.length ? "\n" : ""}</oor:items>\n`;
}

const pane = (v: string) => item(PANE_PATH, "ImpressView", v);
const interval = (v: string) => item(SAVE_PATH, "TimeIntervall", v);
const enabled = (v: string) => item(SAVE_PATH, "Enabled", v);

function registry(): TaskRegistry {
  return buildRegistry(loadTasksFile(TASKS_FILE));
}

function specOf(taskId: string): LoProfileSpec {
  return registry().get(taskId)?.spec as LoProfileSpec;
}

async function check(
  taskId: string,
  content: string | Uint8Array | undefined,
  options: { reader?: (root: string) => EvidenceReader; claim?: string; extra?: object } = {},
): Promise<GateResult> {
  const root = tempRoot();
  const runId = "r1";
  if (content !== undefined) writeState(root, runId, STATE, content);
  // The operator's copy (oracle reasons); the agent's is checked to be its projection (H-16).
  const gate = operatorGate({
    tasks: registry(),
    reader: (options.reader ?? fileEvidenceReader)(root),
    assignment: { taskId, runId },
  });
  return gate.check({
    taskId,
    runId,
    ...(options.claim === undefined ? {} : { claim: options.claim }),
    ...options.extra,
  });
}

describe("the committed operator tasks (#956)", () => {
  it("register both Impress tasks under libreoffice-profile, reading the persisted profile", () => {
    const tasks = registry();
    // The file's other entries are the #1184 instruction specs (osworld-instruction family).
    const profileTasks = [...tasks.values()].filter((t) => t.family.id === "libreoffice-profile");
    expect(profileTasks.map((t) => t.id)).toEqual([SLIDE_PANE, AUTOSAVE]);
    expect([...tasks.keys()].slice(0, 2)).toEqual([SLIDE_PANE, AUTOSAVE]);
    for (const task of profileTasks) {
      expect(task.family).toBe(loProfileFamily);
      expect(task.stateFile).toBe(STATE);
    }
    expect(FAMILIES.get("libreoffice-profile")).toBe(loProfileFamily);
  });

  it("the slide-pane task has no default: a profile without the entry is never a verdict", () => {
    expect(specOf(SLIDE_PANE).settings).toEqual([
      { path: PANE_PATH, prop: "ImpressView", type: "boolean", value: true },
    ]);
  });
});

describe("ef9d12bd: restore the slide pane", () => {
  it("verified when the profile records the slide pane shown in the normal view", async () => {
    const result = await check(SLIDE_PANE, profile(pane("true")));
    expect(result).toMatchObject({ verdict: "verified", accepted: true });
    expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
    expect(result.oracle).toMatchObject({ family: "libreoffice-profile", version: "1" });
    expect(result.evidenceRefs).toEqual([
      expect.objectContaining({ kind: "persisted-state", runId: "r1", path: STATE }),
    ]);
  });

  it("refuted when the profile records it hidden", async () => {
    const result = await check(SLIDE_PANE, profile(pane("false")));
    expect(result).toMatchObject({ verdict: "refuted", accepted: false });
    expect(result.reasonCodes).toEqual(["ORACLE_FAIL"]);
  });

  it("uncertain on the fleet's untouched profile (no entry, no default)", async () => {
    const result = await check(SLIDE_PANE, profile());
    expect(result).toMatchObject({ verdict: "uncertain", accepted: false });
    expect(result.reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
  });

  it("the other views' entries do not stand in for the normal view", async () => {
    const other = item(PANE_PATH, "OutlineView", "true");
    expect((await check(SLIDE_PANE, profile(other))).verdict).toBe("uncertain");
    expect((await check(SLIDE_PANE, profile(other, pane("false")))).verdict).toBe("refuted");
  });
});

describe("2cd43775: auto-save every 3 minutes", () => {
  it("verified when the interval is 3 and AutoRecovery is on (explicit or the schema default)", async () => {
    expect((await check(AUTOSAVE, profile(interval("3")))).verdict).toBe("verified");
    expect((await check(AUTOSAVE, profile(enabled("true"), interval("3")))).verdict).toBe(
      "verified",
    );
  });

  it("refuted when the interval is another value, or AutoRecovery is off", async () => {
    for (const v of ["10", "30", "2", "0"])
      expect((await check(AUTOSAVE, profile(interval(v)))).verdict).toBe("refuted");
    expect((await check(AUTOSAVE, profile(enabled("false"), interval("3")))).verdict).toBe(
      "refuted",
    );
  });

  it("refuted on the fleet's untouched profile (the default interval is not 3)", async () => {
    const result = await check(AUTOSAVE, profile());
    expect(result).toMatchObject({ verdict: "refuted", accepted: false });
  });

  it("a refutation wins over an unjudgeable setting; otherwise unjudgeable is uncertain", async () => {
    expect((await check(AUTOSAVE, profile(enabled("yes"), interval("10")))).verdict).toBe(
      "refuted",
    );
    expect((await check(AUTOSAVE, profile(enabled("yes"), interval("3")))).verdict).toBe(
      "uncertain",
    );
  });

  it("the setting must be in the AutoSave group: the same name elsewhere does not count", async () => {
    const elsewhere = item("/org.openoffice.Office.Common/Save/Document", "TimeIntervall", "3");
    expect((await check(AUTOSAVE, profile(elsewhere))).verdict).toBe("refuted");
  });
});

describe("fail closed: anything the oracle cannot read or judge is uncertain, never verified", () => {
  const unjudgeable: Array<[string, string]> = [
    ["two entries for the setting", profile(interval("3"), interval("3"))],
    [
      "the group set through a parent's node",
      profile(
        interval("3"),
        `<item oor:path="/org.openoffice.Office.Recovery"><node oor:name="AutoSave" oor:op="fuse"><prop oor:name="TimeIntervall" oor:op="fuse"><value>10</value></prop></node></item>`,
      ),
    ],
    [
      "a quoted segment in the component",
      profile(
        interval("3"),
        item("/org.openoffice.Office.Recovery/['AutoSave']", "TimeIntervall", "10"),
      ),
    ],
    [
      "oor:op remove",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="remove"><value>3</value></prop></item>`,
      ),
    ],
    ["a nil value", profile(item(SAVE_PATH, "TimeIntervall", "3", ' xsi:nil="true"'))],
    [
      "a localized value",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><value xml:lang="en-US">3</value></prop></item>`,
      ),
    ],
    [
      "two values",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value><value>3</value></prop></item>`,
      ),
    ],
    [
      "no value",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"/></item>`,
      ),
    ],
    ["padded text", profile(interval(" 3"))],
    ["a leading zero", profile(interval("03"))],
    ["a fraction", profile(interval("3.0"))],
    ["a value with markup", profile(interval("<b>3</b>"))],
    [
      "an attribute LibreOffice does not write there",
      profile(item(SAVE_PATH, "TimeIntervall", "3", ' oor:x="1"')),
    ],
    // #990 B1: a path into the component in any form but its plain one is never skipped.
    [
      "the group again under a trailing slash, AutoRecovery off there",
      profile(interval("3"), item(`${SAVE_PATH}/`, "Enabled", "false")),
    ],
    [
      "the group again under a trailing slash, another interval there",
      profile(interval("3"), item(`${SAVE_PATH}/`, "TimeIntervall", "10")),
    ],
    [
      "the group again under a doubled slash",
      profile(
        interval("3"),
        item("/org.openoffice.Office.Recovery//AutoSave", "TimeIntervall", "10"),
      ),
    ],
    [
      "the group again with a trailing space",
      profile(interval("3"), item(`${SAVE_PATH} `, "TimeIntervall", "10")),
    ],
    [
      "the component again with a leading space",
      profile(interval("3"), item(` ${SAVE_PATH}`, "TimeIntervall", "10")),
    ],
    [
      "the component again in another letter case",
      profile(
        interval("3"),
        item("/org.openoffice.office.recovery/AutoSave", "TimeIntervall", "10"),
      ),
    ],
    // #990 N3: LibreOffice writes only oor:path on an item in the component.
    [
      "an attribute LibreOffice does not write on the item",
      profile(
        `<item oor:path="${SAVE_PATH}" oor:finalized="true"><prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value></prop></item>`,
      ),
    ],
    // #990 B2: each fail-closed guard below has a case that verifies without it.
    [
      "text beside the value inside prop",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse">10<value>3</value></prop></item>`,
      ),
    ],
    [
      "the setting named again under an oor:name hidden behind a foreign name attribute",
      profile(
        interval("3"),
        `<item oor:path="${SAVE_PATH}"><prop xmlns:x="urn:x" x:name="Other" oor:name="TimeIntervall" oor:op="fuse"><value>10</value></prop></item>`,
      ),
    ],
    [
      "the group again under an oor:path hidden behind a foreign path attribute",
      profile(
        interval("3"),
        `<item xmlns:x="urn:x" x:path="/org.openoffice.Office.Common/Misc" oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><value>10</value></prop></item>`,
      ),
    ],
    [
      "a value element in a foreign namespace",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><x:value xmlns:x="urn:x">3</x:value></prop></item>`,
      ),
    ],
    ["a value with text, then markup", profile(interval("3<it/>"))],
    // #990 round-2 B1 (verifier's forms): the component named without its leading slash.
    [
      "the group again with no leading slash, AutoRecovery off there",
      profile(interval("3"), item(SAVE_PATH.slice(1), "Enabled", "false")),
    ],
    [
      "the group again with no leading slash, before the right entry",
      profile(item(SAVE_PATH.slice(1), "Enabled", "false"), interval("3")),
    ],
    [
      "the group again with no leading slash, another interval there",
      profile(interval("3"), item(SAVE_PATH.slice(1), "TimeIntervall", "10")),
    ],
    // #990 round-2 B1 (verifier's forms): the root item, with node children down to the group.
    [
      "the root item with node children down to the group, AutoRecovery off there",
      profile(
        interval("3"),
        `<item oor:path="/"><node oor:name="org.openoffice.Office.Recovery" oor:op="fuse"><node oor:name="AutoSave" oor:op="fuse"><prop oor:name="Enabled" oor:op="fuse"><value>false</value></prop></node></node></item>`,
      ),
    ],
    // #990 round-3 default refuse: a path the gate does not positively resolve, whatever it
    // names, is never read past.
    ["an empty item path", profile(interval("3"), item("", "TimeIntervall", "10"))],
    [
      "an item path that names no component",
      profile(interval("3"), item("AutoSave", "TimeIntervall", "10")),
    ],
    [
      "another component with no leading slash",
      profile(
        interval("3"),
        item("org.openoffice.Office.Common/Misc", "UseSystemFileDialog", "false"),
      ),
    ],
    [
      "a doubled leading slash",
      profile(interval("3"), item(`/${SAVE_PATH}`, "TimeIntervall", "10")),
    ],
    [
      "a first segment that is not a component name",
      profile(interval("3"), item("/Recovery/AutoSave", "TimeIntervall", "10")),
    ],
    [
      "a quoted first segment",
      profile(
        interval("3"),
        item("/['org.openoffice.Office.Recovery']/AutoSave", "TimeIntervall", "10"),
      ),
    ],
    // #990 round-2 W2: the item attribute check covers every item in the component.
    [
      "an attribute LibreOffice does not write, on another item in the component",
      profile(
        interval("3"),
        `<item oor:path="/org.openoffice.Office.Recovery/RecoveryList" oor:finalized="true"><node oor:name="recovery_item_1" oor:op="replace"><prop oor:name="DocumentState" oor:op="fuse"><value>0</value></prop></node></item>`,
      ),
    ],
    // #990 round-2 N1: an oor:type that disagrees with the declared type.
    [
      "an oor:type that is not an integer type",
      profile(item(SAVE_PATH, "TimeIntervall", "3", ' oor:type="xs:string"')),
    ],
    [
      "an oor:type of boolean on the integer",
      profile(item(SAVE_PATH, "TimeIntervall", "3", ' oor:type="xs:boolean"')),
    ],
    // #1014 (#990 round-3 B1, X5): every matching prop of one item counts, not only the first.
    [
      "two entries for the setting in one item",
      profile(
        `<item oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value></prop><prop oor:name="TimeIntervall" oor:op="fuse"><value>10</value></prop></item>`,
      ),
    ],
    // #1014 (#990 round-3 B1, X6): boolean takes only xs:boolean.
    [
      "an oor:type that is not a boolean type on the boolean",
      profile(item(SAVE_PATH, "Enabled", "true", ' oor:type="xs:string"'), interval("3")),
    ],
  ];
  for (const [name, content] of unjudgeable)
    it(`${name}: uncertain ORACLE_UNCERTAIN`, async () => {
      const result = await check(AUTOSAVE, content);
      expect(result).toMatchObject({ verdict: "uncertain", accepted: false });
      expect(result.reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
    });

  const corrupt: Array<[string, string | Uint8Array]> = [
    ["an empty file", ""],
    ["not XML", "TimeIntervall=3\n"],
    ["not UTF-8", new Uint8Array([0x3c, 0xff, 0xfe, 0x3e])],
    [
      "a DTD",
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE x [<!ENTITY v "3">]>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry">${interval("&v;")}</oor:items>`,
    ],
    [
      "another root element",
      `<?xml version="1.0" encoding="UTF-8"?>\n<items>${interval("3")}</items>`,
    ],
    [
      "a root in LibreOffice's namespace that is not items",
      `<?xml version="1.0" encoding="UTF-8"?>\n<oor:component-data xmlns:oor="http://openoffice.org/2001/registry">${interval("3")}</oor:component-data>`,
    ],
    ["an element LibreOffice does not write", profile(`<extra/>`, interval("3"))],
    [
      "a setting under an element that is not item",
      profile(
        `<entry oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value></prop></entry>`,
      ),
    ],
    [
      "an item without a path",
      profile(`<item><prop oor:name="TimeIntervall"><value>3</value></prop></item>`),
    ],
    ["text between items", profile(`stray`, interval("3"))],
    [
      "text inside an item",
      profile(
        `<item oor:path="${SAVE_PATH}">stray<prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value></prop></item>`,
      ),
    ],
    ["unterminated", profile(interval("3")).replace("</oor:items>", "")],
    // #1014 (#990 round-3 B1, X13, X14): an element LibreOffice does not write, by its
    // namespace as well as its local name.
    [
      "a prop in a foreign namespace",
      profile(
        `<item oor:path="${SAVE_PATH}"><x:prop xmlns:x="urn:x" oor:name="TimeIntervall"><value>3</value></x:prop></item>`,
      ),
    ],
    [
      "an item in a foreign namespace",
      profile(
        `<x:item xmlns:x="urn:x" oor:path="${SAVE_PATH}"><prop oor:name="TimeIntervall" oor:op="fuse"><value>3</value></prop></x:item>`,
      ),
    ],
  ];
  for (const [name, content] of corrupt)
    it(`${name}: uncertain STATE_CORRUPT`, async () => {
      const result = await check(AUTOSAVE, content);
      expect(result).toMatchObject({ verdict: "uncertain", accepted: false });
      expect(result.reasonCodes).toEqual(["STATE_CORRUPT"]);
    });

  it("#990 B1: the slide pane hidden under a trailing slash is uncertain, never verified", async () => {
    const hidden = item(`${PANE_PATH}/`, "ImpressView", "false");
    const result = await check(SLIDE_PANE, profile(pane("true"), hidden));
    expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["ORACLE_UNCERTAIN"] });
  });

  // #990 round-2 B1 on the slide-pane task: no leading slash, and the root item.
  it("#990 round-2 B1: the slide pane hidden with no leading slash is uncertain, never verified", async () => {
    const hidden = item(PANE_PATH.slice(1), "ImpressView", "false");
    for (const content of [profile(pane("true"), hidden), profile(hidden, pane("true"))]) {
      const result = await check(SLIDE_PANE, content);
      expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["ORACLE_UNCERTAIN"] });
    }
  });

  it("#990 round-2 B1: the slide pane hidden through the root item is uncertain, never verified", async () => {
    const root = `<item oor:path="/"><node oor:name="org.openoffice.Office.Impress" oor:op="fuse"><node oor:name="MultiPaneGUI" oor:op="fuse"><node oor:name="SlideSorterBar" oor:op="fuse"><node oor:name="Visible" oor:op="fuse"><prop oor:name="ImpressView" oor:op="fuse"><value>false</value></prop></node></node></node></node></item>`;
    const result = await check(SLIDE_PANE, profile(pane("true"), root));
    expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["ORACLE_UNCERTAIN"] });
  });

  // #990 round-2 W3, W4: guards above the group's parent, on the four-deep slide-pane path.
  it("#990 round-2 W3: a parent between the component and the group, with node children, is uncertain", async () => {
    const parent = `<item oor:path="/org.openoffice.Office.Impress/MultiPaneGUI"><node oor:name="SlideSorterBar" oor:op="fuse"><node oor:name="Visible" oor:op="fuse"><prop oor:name="ImpressView" oor:op="fuse"><value>false</value></prop></node></node></item>`;
    const result = await check(SLIDE_PANE, profile(pane("true"), parent));
    expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["ORACLE_UNCERTAIN"] });
  });

  it("#990 round-2 W4: a non-plain form above the group's parent is uncertain", async () => {
    for (const path of [
      "/org.openoffice.Office.Impress//MultiPaneGUI/SlideSorterBar/Visible",
      "/org.openoffice.Office.Impress/['MultiPaneGUI']/SlideSorterBar/Visible",
    ]) {
      const result = await check(
        SLIDE_PANE,
        profile(pane("true"), item(path, "ImpressView", "false")),
      );
      expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["ORACLE_UNCERTAIN"] });
    }
  });

  it("a default-refused path elsewhere makes the slide-pane task uncertain too", async () => {
    const stray = item("org.openoffice.Office.Common/Misc", "UseSystemFileDialog", "false");
    const result = await check(SLIDE_PANE, profile(pane("true"), stray));
    expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["ORACLE_UNCERTAIN"] });
  });

  it("positively resolved paths stay live: other components, quoted paths there, matching oor:type", async () => {
    const others = [
      item("/org.openoffice.Office.Common/Misc", "UseSystemFileDialog", "false"),
      item(
        "/org.openoffice.Office.Histories/Histories/org.openoffice.Office.Histories:HistoryInfo['PickList']/OrderList/org.openoffice.Office.Histories:HistoryOrder['0']",
        "HistoryItemRef",
        "x",
      ),
      item("/org.openoffice.VCL/Settings", "Theme", "x"),
    ];
    const typedInterval = item(SAVE_PATH, "TimeIntervall", "3", ' oor:type="xs:int"');
    const typedEnabled = item(SAVE_PATH, "Enabled", "true", ' oor:type="xs:boolean"');
    expect((await check(AUTOSAVE, profile(...others, typedEnabled, typedInterval))).verdict).toBe(
      "verified",
    );
    expect((await check(SLIDE_PANE, profile(...others, pane("true")))).verdict).toBe("verified");
  });

  it("a component whose name only starts the same is another component, and is not read", async () => {
    const other = item("/org.openoffice.Office.RecoveryX/AutoSave", "TimeIntervall", "10");
    const dotted = item("/org.openoffice.Office.Recovery.X/AutoSave", "TimeIntervall", "10");
    expect((await check(AUTOSAVE, profile(interval("3"), other, dotted))).verdict).toBe("verified");
  });

  it("a quoted recovery entry in the component makes 2cd43775 uncertain (#990 N2, a liveness limit)", async () => {
    const entry = item(
      "/org.openoffice.Office.Recovery/RecoveryList/org.openoffice.Office.Recovery:RecoveryEntry['recovery_item_1']",
      "DocumentState",
      "0",
    );
    expect((await check(AUTOSAVE, profile(interval("3"), entry))).verdict).toBe("uncertain");
    // A new entry written as a node under the plain RecoveryList path is read past.
    const node = `<item oor:path="/org.openoffice.Office.Recovery/RecoveryList"><node oor:name="recovery_item_1" oor:op="replace"><prop oor:name="DocumentState" oor:op="fuse"><value>0</value></prop></node></item>`;
    expect((await check(AUTOSAVE, profile(interval("3"), node))).verdict).toBe("verified");
  });

  it("no persisted profile: uncertain STATE_MISSING", async () => {
    for (const task of [SLIDE_PANE, AUTOSAVE]) {
      const result = await check(task, undefined);
      expect(result).toMatchObject({ verdict: "uncertain", reasonCodes: ["STATE_MISSING"] });
    }
  });

  it("reasons name settings by number only, never a value or a path", async () => {
    for (const content of [profile(interval("10")), profile(enabled("x"), interval("3"))]) {
      const result = await check(AUTOSAVE, content);
      for (const reason of result.reasons) {
        expect(reason).not.toMatch(/\b(10|3)\b(?! of)|TimeIntervall|Enabled|org\.openoffice/);
      }
    }
  });
});

describe("#1120: the item shapes a real Impress profile holds", () => {
  // The structure of the profile captured by the R1 plumbing rerun (cc187887, ef9d12bd):
  // toolbar UIName items whose direct child is an item-level value, window-state nodes, a nil
  // value elsewhere, and the slide-pane setting. Structure only, no personal data.
  const CAPTURED = readFileSync(
    join(ROOT, "test", "fixtures", "lo-profile", "impress-captured-shape.xcu"),
    "utf8",
  );
  const PANE_TRUE = `<item oor:path="${PANE_PATH}"><prop oor:name="ImpressView" oor:op="fuse"><value>true</value></prop></item>`;
  const UI = "/org.openoffice.Office.UI.ImpressWindowState/UIElements/States";
  const captured = (...items: string[]) =>
    CAPTURED.replace("</oor:items>", `${items.map((i) => `${i}\n`).join("")}</oor:items>`);
  /** An item-level value, as LibreOffice writes one for a localized property. */
  const itemValue = (path: string, value: string, attrs = "", itemAttrs = "") =>
    `<item oor:path="${path}"${itemAttrs}><value${attrs}>${value}</value></item>`;
  /** The slide-pane property's path under another spelling of the component part. */
  const PANE_TAIL = "MultiPaneGUI/SlideSorterBar/Visible/ImpressView";
  const utf8 = (text: string) => new TextEncoder().encode(text);

  /** The internal code a refused profile names (the agent gets STATE_CORRUPT only). */
  function corruptCode(text: string): string | undefined {
    try {
      decideProfile(utf8(text), specOf(SLIDE_PANE));
    } catch (error) {
      if (!(error instanceof StateCorruptError)) throw error;
      return /\(([A-Z_]+)\)$/.exec(error.message)?.[1];
    }
    return undefined;
  }

  it("the fixture has the shape the reader refused: item-level values under the toolbars' UIName", () => {
    expect(CAPTURED).toContain(PANE_TRUE);
    expect(CAPTURED).toContain(
      `<item oor:path="${UI}/org.openoffice.Office.UI.WindowState:WindowStateType['private:resource/toolbar/standardbar']/UIName"><value>Standard</value></item>`,
    );
    expect(CAPTURED).toContain(
      `WindowStateType['private:resource/toolbar/toolbar']/UIName"><value xml:lang="en-US">`,
    );
    expect(CAPTURED).not.toMatch(/\/home\/|file:\/\/|@/);
  });

  it("ef9d12bd decides on the captured shape: verified with the pane shown, never STATE_CORRUPT", async () => {
    const result = await check(SLIDE_PANE, CAPTURED);
    expect(result).toMatchObject({ verdict: "verified", accepted: true });
    expect(result.reasonCodes).toEqual(["ORACLE_PASS"]);
  });

  it("ef9d12bd decides on the captured shape: refuted with the pane hidden", async () => {
    const hidden = CAPTURED.replace(PANE_TRUE, PANE_TRUE.replace(">true<", ">false<"));
    expect(hidden).not.toBe(CAPTURED);
    const result = await check(SLIDE_PANE, hidden);
    expect(result).toMatchObject({ verdict: "refuted", accepted: false });
    expect(result.reasonCodes).toEqual(["ORACLE_FAIL"]);
  });

  it("without the slide-pane entry the captured shape is unjudged (no default), not corrupt", async () => {
    const result = await check(SLIDE_PANE, CAPTURED.replace(`${PANE_TRUE}\n`, ""));
    expect(result.reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
  });

  it("2cd43775 decides on the captured shape too", async () => {
    expect((await check(AUTOSAVE, CAPTURED)).verdict).toBe("refuted");
    expect((await check(AUTOSAVE, captured(interval("3")))).verdict).toBe("verified");
  });

  it("an item-level value in the setting's component but at another property is read past", async () => {
    const other = itemValue(`${PANE_PATH}/OutlineView`, "false");
    expect((await check(SLIDE_PANE, captured(other))).verdict).toBe("verified");
    const sibling = itemValue(`${SAVE_PATH}/UserAutoSave`, "true");
    expect((await check(AUTOSAVE, captured(sibling, interval("3")))).verdict).toBe("verified");
  });

  it("an item-level value in the form LibreOffice writes is accepted: a language, a nil value, empty text", async () => {
    // #1120 round 2 N1: the form allowlist admits what LibreOffice writes on an item-level
    // value, and only that (the refused forms are in the STATE_CORRUPT rows below).
    const written = [
      itemValue(`${UI}/a/UIName`, "Standard", ' xml:lang="en-US"'),
      itemValue(`${UI}/b/UIName`, "", ' xml:lang="de" xsi:nil="true"'),
      itemValue(`${UI}/c/UIName`, "", ' xsi:nil="true"'),
      `<item oor:path="${UI}/d/UIName"><value xml:lang="fr" xsi:nil="true"/></item>`,
      itemValue(`${UI}/e/UIName`, ""),
      itemValue(`${UI}/f/UIName`, "Standard &amp; more"),
    ];
    for (const value of written) {
      const result = await check(SLIDE_PANE, captured(value));
      expect(result).toMatchObject({ verdict: "verified", accepted: true });
    }
  });

  it("an item-level removal in the form LibreOffice writes is accepted away from a setting", async () => {
    // #1120 round 3 B1: LibreOffice core `configmgr/source/writemodfile.cxx`,
    // `writeModifications`, writes a removed language value of a localized property as
    // `<value xml:lang="…" oor:op="remove"/>`, without `xml:lang` for the default language.
    const removed = [
      `<item oor:path="${UI}/a/UIName"><value xml:lang="de" oor:op="remove"/></item>`,
      `<item oor:path="${UI}/b/UIName"><value oor:op="remove"/></item>`,
    ];
    for (const value of removed) {
      const pane = await check(SLIDE_PANE, captured(value));
      expect(pane).toMatchObject({ verdict: "verified", accepted: true });
      const save = await check(AUTOSAVE, captured(value, interval("3")));
      expect(save).toMatchObject({ verdict: "verified", accepted: true });
    }
  });

  // The setting written as an item-level value, at its own path, a group above it or a path
  // below it: the gate does not judge that form, so it never reads past it.
  const unjudged: Array<[string, string, string]> = [
    [
      "the slide-pane property itself, hidden",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/ImpressView`, "false")),
    ],
    [
      "the slide-pane property itself, localized",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/ImpressView`, "false", ' xml:lang="en-US"')),
    ],
    ["the slide-pane group", SLIDE_PANE, captured(itemValue(PANE_PATH, "false"))],
    [
      "a group above the slide-pane group",
      SLIDE_PANE,
      captured(itemValue("/org.openoffice.Office.Impress/MultiPaneGUI", "false")),
    ],
    [
      "a path below the slide-pane property",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/ImpressView/Value`, "false")),
    ],
    [
      "the interval itself, before the right entry",
      AUTOSAVE,
      captured(itemValue(`${SAVE_PATH}/TimeIntervall`, "10"), interval("3")),
    ],
    [
      "AutoRecovery itself, off",
      AUTOSAVE,
      captured(interval("3"), itemValue(`${SAVE_PATH}/Enabled`, "false")),
    ],
    // #1120 round 3 B1: the removal form LibreOffice writes is accepted by the reader, but at
    // a setting it is unjudged like any other item-level value.
    [
      "the slide-pane property itself, removed",
      SLIDE_PANE,
      captured(`<item oor:path="${PANE_PATH}/ImpressView"><value oor:op="remove"/></item>`),
    ],
    [
      "the slide-pane property itself, a language removed",
      SLIDE_PANE,
      captured(
        `<item oor:path="${PANE_PATH}/ImpressView"><value xml:lang="de" oor:op="remove"/></item>`,
      ),
    ],
    [
      "AutoRecovery itself, removed",
      AUTOSAVE,
      captured(
        interval("3"),
        `<item oor:path="${SAVE_PATH}/Enabled"><value oor:op="remove"/></item>`,
      ),
    ],
    // Another spelling of the property's path: the plain-form check applies to an item-level
    // value too, so it is never read past.
    [
      "the slide-pane property, spelled with a doubled slash",
      SLIDE_PANE,
      captured(
        itemValue(
          "/org.openoffice.Office.Impress//MultiPaneGUI/SlideSorterBar/Visible/ImpressView",
          "false",
        ),
      ),
    ],
    [
      "the slide-pane property, spelled as a quoted segment",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/['ImpressView']`, "false")),
    ],
    // #1120 round 2 N2: a trailing slash is another spelling too (`.../Visible/` would read as
    // the group above the property).
    [
      "the slide-pane group, spelled with a trailing slash",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/`, "false")),
    ],
    [
      "the slide-pane property, spelled with a trailing slash",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/ImpressView/`, "false")),
    ],
    // #1120 round 2 B1: the item attribute check applies to an item-level value item, even
    // at a property no setting reads (LibreOffice writes only `oor:path` on an item).
    [
      "another property in the component, with an unknown attribute on the item",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/OutlineView`, "false", "", ' bogus="1"')),
    ],
    [
      "another property in the component, with oor:op on the item",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/OutlineView`, "false", "", ' oor:op="fuse"')),
    ],
    [
      "another AutoSave property, with an unknown attribute on the item",
      AUTOSAVE,
      captured(interval("3"), itemValue(`${SAVE_PATH}/UserAutoSave`, "true", "", ' bogus="1"')),
    ],
    [
      "the slide-pane property, with an unknown attribute on the item",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/ImpressView`, "false", "", ' bogus="1"')),
    ],
    [
      "the slide-pane property, with oor:op on the item",
      SLIDE_PANE,
      captured(itemValue(`${PANE_PATH}/ImpressView`, "false", "", ' oor:op="fuse"')),
    ],
    // #1120 round 2 B2: default refuse applies to an item-level value item. A path the gate
    // does not resolve to a component can name the setting, so it is never read past.
    [
      "the slide-pane property, with no leading slash",
      SLIDE_PANE,
      captured(itemValue(`org.openoffice.Office.Impress/${PANE_TAIL}`, "false")),
    ],
    [
      "the slide-pane property, with a doubled leading slash",
      SLIDE_PANE,
      captured(itemValue(`//org.openoffice.Office.Impress/${PANE_TAIL}`, "false")),
    ],
    [
      "the slide-pane property, with a leading space",
      SLIDE_PANE,
      captured(itemValue(` /org.openoffice.Office.Impress/${PANE_TAIL}`, "false")),
    ],
    [
      "the slide-pane property, with the component in another letter case",
      SLIDE_PANE,
      captured(itemValue(`/org.openoffice.office.impress/${PANE_TAIL}`, "false")),
    ],
    ["the root path", SLIDE_PANE, captured(itemValue("/", "false"))],
    ["an empty path", SLIDE_PANE, captured(itemValue("", "false"))],
    [
      "AutoRecovery, off, with the component in another letter case",
      AUTOSAVE,
      captured(
        interval("3"),
        itemValue("/org.openoffice.office.recovery/AutoSave/Enabled", "false"),
      ),
    ],
  ];
  for (const [name, task, content] of unjudged)
    it(`an item-level value at ${name}: uncertain ORACLE_UNCERTAIN`, async () => {
      const result = await check(task, content);
      expect(result).toMatchObject({ verdict: "uncertain", accepted: false });
      expect(result.reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
    });

  it("a nil value on the setting stays refused, on the captured shape", async () => {
    for (const nil of ['<value xsi:nil="true">true</value>', '<value xsi:nil="true"/>']) {
      const content = CAPTURED.replace(PANE_TRUE, PANE_TRUE.replace("<value>true</value>", nil));
      expect(content).not.toBe(CAPTURED);
      expect((await check(SLIDE_PANE, content)).reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
    }
    const onProp = CAPTURED.replace(
      PANE_TRUE,
      PANE_TRUE.replace('op="fuse"', 'op="fuse" xsi:nil="true"'),
    );
    expect(onProp).not.toBe(CAPTURED);
    expect((await check(SLIDE_PANE, onProp)).reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
  });

  // Only one value, alone, in no namespace, is a shape LibreOffice writes at item level.
  const malformed: Array<[string, string, string]> = [
    [
      "an unknown element under an item",
      captured(`<item oor:path="${UI}/x/UIName"><extra>Standard</extra></item>`),
      "PROFILE_ELEMENT",
    ],
    [
      "an unknown element beside a prop",
      captured(
        `<item oor:path="${PANE_PATH}"><prop oor:name="OutlineView" oor:op="fuse"><value>true</value></prop><extra/></item>`,
      ),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value beside a prop",
      captured(
        `<item oor:path="${PANE_PATH}"><value>false</value><prop oor:name="OutlineView" oor:op="fuse"><value>true</value></prop></item>`,
      ),
      "PROFILE_ELEMENT",
    ],
    [
      "a prop beside an item-level value",
      captured(
        `<item oor:path="${PANE_PATH}"><prop oor:name="OutlineView" oor:op="fuse"><value>true</value></prop><value>false</value></item>`,
      ),
      "PROFILE_ELEMENT",
    ],
    [
      "two item-level values",
      captured(`<item oor:path="${UI}/x/UIName"><value>A</value><value>B</value></item>`),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value in a foreign namespace",
      captured(`<item oor:path="${UI}/x/UIName"><x:value xmlns:x="urn:x">A</x:value></item>`),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value in LibreOffice's namespace",
      captured(`<item oor:path="${UI}/x/UIName"><oor:value>A</oor:value></item>`),
      "PROFILE_ELEMENT",
    ],
    [
      "text beside an item-level value",
      captured(`<item oor:path="${UI}/x/UIName">stray<value>A</value></item>`),
      "PROFILE_TEXT",
    ],
    [
      "an item-level value with no item path",
      captured(`<item><value>A</value></item>`),
      "PROFILE_ITEM_PATH",
    ],
    [
      "an item-level value directly under the root",
      captured(`<value>A</value>`),
      "PROFILE_ELEMENT",
    ],
    // #1120 round 2 N1: an item-level value has the form LibreOffice writes, or the file is
    // not a profile. Each away from any setting, where it would otherwise be read past.
    [
      "an item-level value with an unknown attribute",
      captured(itemValue(`${UI}/x/UIName`, "A", ' bogus="1"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with oor:op",
      captured(itemValue(`${UI}/x/UIName`, "A", ' oor:op="fuse"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with oor:separator",
      captured(itemValue(`${UI}/x/UIName`, "A", ' oor:separator=";"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with oor:type",
      captured(itemValue(`${UI}/x/UIName`, "A", ' oor:type="xs:string"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with a foreign-namespace attribute",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xmlns:x="urn:x" x:lang="en-US"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with an unprefixed lang attribute",
      captured(itemValue(`${UI}/x/UIName`, "A", ' lang="en-US"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with xsi:nil other than true",
      captured(itemValue(`${UI}/x/UIName`, "", ' xsi:nil="false"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level nil value with content",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xsi:nil="true"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value holding an element",
      captured(itemValue(`${UI}/x/UIName`, "<it>A</it>")),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value holding a value",
      captured(itemValue(`${UI}/x/UIName`, "<value>A</value>")),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value holding text, then an element",
      captured(itemValue(`${UI}/x/UIName`, "A<it/>")),
      "PROFILE_ELEMENT",
    ],
    // #1120 round 3 B1: `oor:op` is accepted only as LibreOffice's removal form, empty and not
    // nil (`writemodfile.cxx`, `writeModifications`).
    [
      "an item-level removal with content",
      captured(itemValue(`${UI}/x/UIName`, "A", ' oor:op="remove"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level removal with a language and content",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xml:lang="de" oor:op="remove"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level removal holding one space",
      captured(itemValue(`${UI}/x/UIName`, " ", ' oor:op="remove"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level removal that is also nil",
      captured(`<item oor:path="${UI}/x/UIName"><value oor:op="remove" xsi:nil="true"/></item>`),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level removal of a language that is also nil",
      captured(
        `<item oor:path="${UI}/x/UIName"><value xml:lang="de" xsi:nil="true" oor:op="remove"/></item>`,
      ),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with oor:op replace, empty",
      captured(`<item oor:path="${UI}/x/UIName"><value oor:op="replace"/></item>`),
      "PROFILE_ELEMENT",
    ],
    // #1120 round 3 N1: a refused part beside `xml:lang` (the attribute every localized value
    // has), a refused row in the setting's own component, and other `xml:`/`xsi:` attributes.
    [
      "an item-level value with a language and an unknown attribute",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xml:lang="en-US" bogus="1"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with a language, holding an element",
      captured(itemValue(`${UI}/x/UIName`, "<it>A</it>", ' xml:lang="en-US"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value in the slide pane's component, with an unknown attribute",
      captured(itemValue(`${PANE_PATH}/OutlineView`, "false", ' bogus="1"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value in the slide pane's component, with a language, holding an element",
      captured(itemValue(`${PANE_PATH}/OutlineView`, "<it>false</it>", ' xml:lang="en-US"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with xml:space",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xml:space="preserve"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with xsi:type",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xsi:type="xs:string"')),
      "PROFILE_ELEMENT",
    ],
    // #1120 round 3 N2: nil is `true` and the value empty, in every spelling.
    [
      "an item-level value with xsi:nil 1",
      captured(itemValue(`${UI}/x/UIName`, "", ' xsi:nil="1"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level value with xsi:nil empty",
      captured(itemValue(`${UI}/x/UIName`, "", ' xsi:nil=""')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level nil value holding one space",
      captured(itemValue(`${UI}/x/UIName`, " ", ' xsi:nil="true"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level nil value with a language and content",
      captured(itemValue(`${UI}/x/UIName`, "A", ' xml:lang="en-US" xsi:nil="true"')),
      "PROFILE_ELEMENT",
    ],
    [
      "an item-level nil value under another prefix bound to the XSI namespace, with content",
      captured(
        itemValue(
          `${UI}/x/UIName`,
          "A",
          ' xmlns:i="http://www.w3.org/2001/XMLSchema-instance" i:nil="true"',
        ),
      ),
      "PROFILE_ELEMENT",
    ],
  ];
  for (const [name, content, code] of malformed)
    it(`${name}: uncertain STATE_CORRUPT (${code})`, async () => {
      expect(corruptCode(content)).toBe(code);
      const result = await check(SLIDE_PANE, content);
      expect(result).toMatchObject({ verdict: "uncertain", accepted: false });
      expect(result.reasonCodes).toEqual(["STATE_CORRUPT"]);
    });

  it("on the captured shape the reasons name no value or path, and the agent gets codes only", async () => {
    const contents = [
      CAPTURED,
      captured(itemValue(`${PANE_PATH}/ImpressView`, "false")),
      captured(`<item oor:path="${UI}/x/UIName"><extra/></item>`),
    ];
    for (const content of contents) {
      // `check` asserts the agent's copy is the operator's, with code-keyed reasons (H-16);
      // the operator's copy may name the internal profile code, never a value or a path.
      const result = await check(SLIDE_PANE, content);
      for (const reason of result.reasons)
        expect(reason).not.toMatch(/org\.openoffice|UIName|Standard|ImpressView|false/);
    }
  });
});

describe("the spec is checked at registry load", () => {
  const ok = { path: SAVE_PATH, prop: "TimeIntervall", type: "int", value: 3 };
  const bad: Array<[string, unknown]> = [
    ["not an object", []],
    ["an unknown top-level field", { settings: [ok], expected: 3 }],
    ["no settings", { settings: [] }],
    [
      "too many settings",
      { settings: Array.from({ length: 17 }, (_, i) => ({ ...ok, prop: `P${i}` })) },
    ],
    ["an unknown setting field", { settings: [{ ...ok, op: "fuse" }] }],
    ["a path outside LibreOffice", { settings: [{ ...ok, path: "/etc/passwd" }] }],
    [
      "a component without a group",
      { settings: [{ ...ok, path: "/org.openoffice.Office.Recovery" }] },
    ],
    [
      "a quoted path",
      { settings: [{ ...ok, path: "/org.openoffice.Office.Recovery/['AutoSave']" }] },
    ],
    ["a bad prop", { settings: [{ ...ok, prop: "a b" }] }],
    ["an unknown type", { settings: [{ ...ok, type: "string" }] }],
    ["a value of another type", { settings: [{ ...ok, value: "3" }] }],
    ["a fractional int", { settings: [{ ...ok, value: 3.5 }] }],
    ["a default of another type", { settings: [{ ...ok, default: true }] }],
    ["the same setting twice", { settings: [ok, { ...ok, value: 4 }] }],
  ];
  for (const [name, spec] of bad)
    it(`refuses ${name}`, () => {
      expect(loProfileFamily.checkSpec(spec)).toEqual(expect.any(String));
    });

  it("accepts the committed specs and refuses a state file that is not the profile", () => {
    for (const id of [SLIDE_PANE, AUTOSAVE])
      expect(loProfileFamily.checkSpec(specOf(id))).toBeUndefined();
    expect(loProfileFamily.checkStateFile?.("osworld/result.txt", specOf(AUTOSAVE))).toEqual(
      expect.any(String),
    );
    expect(() =>
      buildRegistry([
        {
          id: "t",
          family: "libreoffice-profile",
          stateFile: "a/profile.xml",
          spec: specOf(AUTOSAVE),
        },
      ]),
    ).toThrow(/registrymodifications\.xcu/);
  });
});

describe("independence: the oracle cannot read OSWorld's evaluator inputs or the grader's result (#956)", () => {
  /**
   * A run directory that holds, beside the captured profile, everything the grader side
   * has: upstream's score file, the task configuration with its evaluator and expected
   * values, the cache directory, and an accessibility-tree dump (the slide-pane task's
   * graded input). Each says the opposite of the profile.
   */
  function graderSide(root: string, runId: string, taskId: string, score: string) {
    writeState(root, runId, "result.txt", `${score}\n`);
    writeState(
      root,
      runId,
      `evaluation_examples/examples/libreoffice_impress/${taskId}.json`,
      JSON.stringify({
        id: taskId,
        evaluator: { func: "x", expected: { type: "rule", rules: { minutes: 3 } } },
      }),
    );
    writeState(
      root,
      runId,
      `cache/${taskId}/${"registrymodifications.xcu"}`,
      profile(pane("true"), interval("3")),
    );
    writeState(
      root,
      runId,
      "accessibility_tree.xml",
      "<desktop-frame><panel name='Slide Pane' showing='true'/></desktop-frame>",
    );
  }

  function spied(root: string, reads: string[]): EvidenceReader {
    const base = fileEvidenceReader(root);
    return {
      describe: base.describe,
      read(runId, file) {
        reads.push(`${runId}/${file}`);
        return base.read(runId, file);
      },
      readFixture(runId, file) {
        reads.push(`fixture:${runId}/${file}`);
        return base.read(runId, file);
      },
    };
  }

  async function graded(
    taskId: string,
    persisted: string | undefined,
    score: string,
    extra?: object,
  ) {
    const root = tempRoot();
    const reads: string[] = [];
    graderSide(root, "r1", taskId, score);
    if (persisted !== undefined) writeState(root, "r1", STATE, persisted);
    // The operator's copy (oracle reasons); the agent's is checked to be its projection (H-16).
    const gate = operatorGate({
      tasks: registry(),
      reader: spied(root, reads),
      assignment: { taskId, runId: "r1" },
    });
    const result = await gate.check({
      taskId,
      runId: "r1",
      claim: "result.txt says 1.0",
      ...extra,
    });
    return { result, reads };
  }

  it("a passing score file and a passing task configuration do not make a refuting profile pass", async () => {
    for (const [task, refuting] of [
      [SLIDE_PANE, profile(pane("false"))],
      [AUTOSAVE, profile(interval("10"))],
    ] as const) {
      const { result, reads } = await graded(task, refuting, "1.0");
      expect(result.verdict).toBe("refuted");
      expect(reads).toEqual([`r1/${STATE}`]);
    }
  });

  it("a failing score file does not make a passing profile fail", async () => {
    const { result, reads } = await graded(AUTOSAVE, profile(interval("3")), "0.0");
    expect(result.verdict).toBe("verified");
    expect(reads).toEqual([`r1/${STATE}`]);
  });

  it("with no captured profile, the grader's files are never a fallback: uncertain STATE_MISSING", async () => {
    for (const task of [SLIDE_PANE, AUTOSAVE]) {
      const { result, reads } = await graded(task, undefined, "1.0");
      expect(result).toMatchObject({
        verdict: "uncertain",
        reasonCodes: ["STATE_MISSING", "CLAIM_RECORDED"],
      });
      expect(reads).toEqual([`r1/${STATE}`]);
    }
  });

  it("the request cannot point the oracle at another file or supply the expected value", async () => {
    for (const extra of [
      { stateFile: "result.txt" },
      { expected: { minutes: 3 } },
      { path: "cache" },
    ]) {
      const { result, reads } = await graded(AUTOSAVE, profile(interval("10")), "1.0", extra);
      expect(result).toMatchObject({
        verdict: "uncertain",
        reasonCodes: ["ORACLE_INPUT_REJECTED", "CLAIM_RECORDED"],
      });
      expect(reads).toEqual([]);
    }
    // A claim carrying a passing profile is recorded, never read.
    const { result } = await graded(AUTOSAVE, profile(interval("10")), "1.0", {
      claim: profile(interval("3")),
    });
    expect(result.verdict).toBe("refuted");
  });

  it("decides from the persisted bytes and the operator spec alone (no I/O in the oracle)", () => {
    const spec = specOf(AUTOSAVE);
    const bytes = new TextEncoder().encode(profile(interval("3")));
    expect(decideProfile(bytes, spec).status).toBe("verified");
    expect(loProfileFamily.decide(bytes, spec, `r1/${STATE}`).status).toBe("verified");
  });

  /**
   * Every module specifier a file names: `from "x"`, a side-effect `import "x"`, a dynamic
   * `import("x")` and `require("x")`.
   */
  const specifiers = (code: string): string[] =>
    [...code.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]([^"'`]+)["'`]/g)].map(
      (m) => m[1] as string,
    );

  /** Relative imports of a TS module, resolved, transitively; node builtins listed by name. */
  function importClosure(entry: string): { files: string[]; builtins: string[] } {
    const files = new Set<string>();
    const builtins = new Set<string>();
    const walk = (file: string) => {
      if (files.has(file)) return;
      files.add(file);
      const code = readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
      for (const spec of specifiers(code)) {
        if (spec.startsWith(".")) walk(resolve(dirname(file), spec));
        else builtins.add(spec);
      }
    };
    walk(entry);
    return { files: [...files].map((f) => relative(ROOT, f)), builtins: [...builtins] };
  }

  it("statically: the family imports only gate code, and nothing it reaches is grader, upstream or hook code", () => {
    const entry = join(ROOT, "src", "gate", "lo-profile.ts");
    const own = specifiers(readFileSync(entry, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, ""));
    expect(own.sort()).toEqual(["./families.ts", "./state-corrupt.ts", "./xlsx-document.ts"]);
    const { files } = importClosure(entry);
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      expect(file).not.toMatch(/^src\/benchmark\/|^src\/gate-hooks\/|^src\/verify\//);
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }
    const code = readFileSync(entry, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
    expect(code).not.toMatch(
      /node:fs|node:net|node:child_process|readFile|result\.txt|evaluation_examples|cache/,
    );
  });

  it("the static check bites: a planted grader import is reported", () => {
    const dir = tempRoot();
    const planted = join(dir, "planted.ts");
    mkdirSync(join(dir, "src", "benchmark", "grade"), { recursive: true });
    writeFileSync(join(dir, "src", "benchmark", "grade", "x.ts"), "export const x = 1;\n");
    writeFileSync(planted, 'import { x } from "./src/benchmark/grade/x.ts";\nexport { x };\n');
    const { files } = importClosure(planted);
    expect(files.some((f) => f.includes("src/benchmark/grade/x.ts"))).toBe(true);
    // Side-effect and dynamic imports are seen too.
    expect(
      specifiers('import "../benchmark/grade/grade.ts";\nawait import("node:fs");\nrequire("x");'),
    ).toEqual(["../benchmark/grade/grade.ts", "node:fs", "x"]);
  });
});

describe("the decision is persisted in the run directory (#956, as #954 item 2)", () => {
  async function run(argv: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    stdout.on("data", (d) => {
      out += String(d);
    });
    const code = await main(argv, { stdin: new PassThrough(), stdout, stderr });
    return { code, out };
  }

  it("each check appends its full GateResult to the run directory's decision log, bound to the trial", async () => {
    const evidence = tempRoot();
    const runDir = tempRoot();
    const cases = [
      [SLIDE_PANE, "pane-ok", profile(pane("true")), EXIT_VERIFIED, "verified"],
      [SLIDE_PANE, "pane-hidden", profile(pane("false")), EXIT_REFUTED, "refuted"],
      [AUTOSAVE, "save-none", undefined, EXIT_UNCERTAIN, "uncertain"],
    ] as const;
    for (const [task, runId, content, exit, verdict] of cases) {
      if (content !== undefined) writeState(evidence, runId, STATE, content);
      const log = join(runDir, `gate-decisions-${runId}.jsonl`);
      const { code, out } = await run([
        "check",
        "--no-builtin",
        "--tasks",
        TASKS_FILE,
        "--evidence-root",
        evidence,
        "--task",
        task,
        "--run",
        runId,
        "--audit",
        log,
        "--json",
      ]);
      expect(code).toBe(exit);
      const result = JSON.parse(out);
      const lines = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      // One line per decision: the same decision, with the oracle's English in the audit log
      // and code-keyed reasons on stdout (H-16, #1045).
      expect(lines).toHaveLength(1);
      expectAgentProjection(result, lines[0]);
      expect(result.reasons).toEqual(agentReasons(result.reasonCodes));
      const detail = content === undefined ? "does not exist" : "LibreOffice profile";
      expect(lines[0].reasons.join("\n")).toContain(detail);
      expect(out).not.toContain(detail);
      expect(lines[0]).toMatchObject({
        apiVersion: "myco.gate/v1",
        verdict,
        accepted: verdict === "verified",
        request: { taskId: task, runId },
      });
      if (content !== undefined)
        expect(lines[0].oracle).toMatchObject({ family: "libreoffice-profile", version: "1" });
    }
  });

  it("a decision log that cannot be written fails closed: uncertain AUDIT_FAILED, even on a passing profile", async () => {
    const evidence = tempRoot();
    writeState(evidence, "r1", STATE, profile(interval("3")));
    const { code, out } = await run([
      "check",
      "--no-builtin",
      "--tasks",
      TASKS_FILE,
      "--evidence-root",
      evidence,
      "--task",
      AUTOSAVE,
      "--run",
      "r1",
      "--audit",
      join(tempRoot(), "missing-dir", "gate-decisions-r1.jsonl"),
      "--json",
    ]);
    expect(code).toBe(EXIT_UNCERTAIN);
    expect(JSON.parse(out)).toMatchObject({
      verdict: "uncertain",
      accepted: false,
      reasonCodes: ["ORACLE_PASS", "AUDIT_FAILED"],
    });
  });
});

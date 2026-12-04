/**
 * Oracle family `libreoffice-profile` (#956): the arm (b) gate oracle for public OSWorld
 * tasks whose end state is a LibreOffice setting, decided from the app's persisted user
 * profile (`registrymodifications.xcu`, the file LibreOffice's configuration manager writes
 * every changed setting to).
 *
 * First targets: the two zero-download Impress tasks of the R1 public path (lead ruling (c)
 * on #954): restore the slide pane (`ef9d12bd-...`) and auto-save every 3 minutes
 * (`2cd43775-...`). Their operator specs are in `src/gate/osworld-tasks.json`. Any task whose
 * end state is a set of LibreOffice settings is one more entry there; a task graded from a
 * document needs another family.
 *
 * Independence (#956, the #954 and #818 rulings): this module is the gate's, never the
 * grader's. It imports only gate code (the gate's own strict XML reader) and shares nothing
 * with `src/benchmark/grade`, Myco's upstream modules or OSWorld's evaluator. Its rule comes
 * from the task instruction and LibreOffice's own configuration schema, not from the
 * evaluator. Its input is the persisted profile in the run's evidence location, read by the
 * gate's evidence reader; it never sees the request, the evaluator's inputs or output, the
 * task configuration or any gold file (test/gate/lo-profile.test.ts).
 *
 * Spec (operator-owned; the agent never sees or sends it):
 *   { "settings": [ { "path", "prop", "type", "value", "default"? } ] }
 *  - `path`: the configuration group, as LibreOffice writes it in `oor:path`
 *    (`/org.openoffice.Office.Recovery/AutoSave`);
 *  - `prop`: the property in that group (`TimeIntervall`);
 *  - `type`: `boolean` or `int`; `value`: what the task needs;
 *  - `default`: the schema default LibreOffice applies when the profile holds no entry
 *    (LibreOffice writes only settings that changed). Absent: a missing entry is
 *    `uncertain`, never a verdict.
 *
 * Decision, per setting, then for the task:
 *  - exactly one entry, canonical form, one plain value of the declared type: it holds or
 *    it does not;
 *  - no entry: the declared default decides; with no default the setting is unknown;
 *  - anything the gate cannot judge (two entries, the group written through a parent's
 *    `node`, a path into the component in any form but its plain one (a quoted segment, a
 *    trailing or doubled slash, spaces), an `oor:op` other than fuse or replace, an `oor:type`
 *    that disagrees with the declared type, a nil or localized value, a value not of the
 *    declared type, an attribute LibreOffice does not write there, an item-level `value` at
 *    the setting's property, a group above it or a path below it): unknown;
 *  - an item-level `value` anywhere else (LibreOffice writes one for a localized property,
 *    such as a toolbar's `UIName`, #1120) is read past; its accepted forms are those of
 *    LibreOffice's writer (`configmgr/source/writemodfile.cxx`): text, with or without
 *    `xml:lang`; `xsi:nil="true"` and empty; `oor:op="remove"`, empty and not nil. One with
 *    any other attribute or `oor:op`, markup inside it, or a nil or removed value with content
 *    is not a profile;
 *  - default refuse (#990 B1): any item whose path the gate does not positively resolve to
 *    the setting's component or to another component (no leading slash, the root `/`, a
 *    malformed first segment, the component's name in another letter case) makes every
 *    setting unknown. Only the component name is compared without regard to case; group
 *    and property names are LibreOffice's, case-sensitive.
 *  The task is `refuted` when any setting provably differs, else `uncertain` when any is
 *  unknown, else `verified`. Bytes that are not a well-formed profile (not UTF-8, not XML, a
 *  DTD, another root, an element LibreOffice does not write) are `uncertain` STATE_CORRUPT.
 *  Reasons name settings by number only, never a value.
 */

import type { OracleFamily, OracleOutput } from "./families.ts";
import { StateCorruptError } from "./state-corrupt.ts";
import { parseXml, XlsxError, type XmlElement } from "./xlsx-document.ts";

/** The namespace of LibreOffice's configuration files (`oor:`). */
export const OOR_NS = "http://openoffice.org/2001/registry";
/** The file name every task of this family reads (inside the run's evidence location). */
export const PROFILE_FILE = "registrymodifications.xcu";
export const MAX_SETTINGS = 16;

export const SETTING_TYPES = ["boolean", "int"] as const;
export type SettingType = (typeof SETTING_TYPES)[number];

export interface ProfileSetting {
  readonly path: string;
  readonly prop: string;
  readonly type: SettingType;
  readonly value: boolean | number;
  readonly default?: boolean | number;
}

export interface LoProfileSpec {
  readonly settings: readonly ProfileSetting[];
}

const SETTING_KEYS = new Set(["path", "prop", "type", "value", "default"]);
/** One plain path segment: a group or property name, no quoting. */
const SEGMENT = "[A-Za-z][A-Za-z0-9_-]*";
/** A group path: a LibreOffice component, then at least one group, plain segments only. */
const GROUP_PATH = new RegExp(`^/org\\.openoffice\\.[A-Za-z0-9.]+(/${SEGMENT})+$`);
const PROP_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const INT_TEXT = /^-?(0|[1-9][0-9]{0,9})$/;
/** The `oor:op` values that set a property's value. */
const SETTING_OPS = new Set(["fuse", "replace"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ofType(type: SettingType, value: unknown): boolean {
  return type === "boolean" ? typeof value === "boolean" : Number.isSafeInteger(value);
}

function settingProblem(raw: unknown, index: number): string | undefined {
  const where = `spec.settings[${index}]`;
  if (!isObject(raw)) return `${where} must be an object`;
  for (const key of Object.keys(raw))
    if (!SETTING_KEYS.has(key)) return `${where} has an unknown field ${JSON.stringify(key)}`;
  const { path, prop, type, value } = raw;
  if (typeof path !== "string" || !GROUP_PATH.test(path))
    return `${where}.path must be a LibreOffice group path (/org.openoffice.<Component>/<Group>...)`;
  if (typeof prop !== "string" || !PROP_NAME.test(prop))
    return `${where}.prop must be a property name`;
  if (!(SETTING_TYPES as readonly unknown[]).includes(type))
    return `${where}.type must be one of ${SETTING_TYPES.join(", ")}`;
  if (!ofType(type as SettingType, value)) return `${where}.value must be a ${String(type)}`;
  if ("default" in raw && !ofType(type as SettingType, raw.default))
    return `${where}.default must be a ${String(type)}`;
  return undefined;
}

/** The value of attribute `{uri}local` on `el`, under whatever prefix is in scope. */
function nsAttr(el: XmlElement, uri: string, local: string): string | undefined {
  for (const [key, value] of el.attrs) {
    const colon = key.indexOf(":");
    if (colon < 0 || key.startsWith("xmlns:")) continue;
    if (key.slice(colon + 1) === local && el.scope.get(key.slice(0, colon)) === uri) return value;
  }
  return undefined;
}

/** The attributes of `el` other than namespace declarations, as `{uri}local` names. */
function expandedAttrs(el: XmlElement): string[] {
  const out: string[] = [];
  for (const key of el.attrs.keys()) {
    if (key === "xmlns" || key.startsWith("xmlns:")) continue;
    const colon = key.indexOf(":");
    out.push(
      colon < 0 ? `{}${key}` : `{${el.scope.get(key.slice(0, colon))}}${key.slice(colon + 1)}`,
    );
  }
  return out;
}

function elements(el: XmlElement): XmlElement[] {
  return el.children.filter((c): c is XmlElement => typeof c !== "string");
}

/** Text between elements must be whitespace only (LibreOffice writes none, or newlines). */
function onlyWhitespaceText(el: XmlElement): boolean {
  return el.children.every((c) => typeof c !== "string" || c.trim() === "");
}

function corrupt(code: string): never {
  throw new StateCorruptError(`persisted profile is not a readable LibreOffice profile (${code})`);
}

/**
 * Whether `el` is an item-level `value`: LibreOffice writes one as the only child of an item
 * whose path names a localized property (a toolbar's `UIName`, for example), one item per
 * language (#1120).
 */
function isValue(el: XmlElement): boolean {
  return el.local === "value" && el.ns === undefined;
}

const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XSI_NS = "http://www.w3.org/2001/XMLSchema-instance";
/**
 * The attributes the gate accepts on an item-level value, from LibreOffice's writer
 * (`configmgr/source/writemodfile.cxx`): its language (`xml:lang`), nil (`xsi:nil`, in
 * `writeNode`) and removal (`oor:op="remove"`, in `writeModifications`). The writer's
 * `oor:type` (a localized property of type `any`) stays refused: a liveness limit, never a
 * verdict.
 */
const ITEM_VALUE_ATTRS = new Set([`{${XML_NS}}lang`, `{${XSI_NS}}nil`, `{${OOR_NS}}op`]);

/**
 * Whether an item-level value has a form LibreOffice's writer produces (#1120 rounds 2 and 3,
 * `writemodfile.cxx` `writeNode` and `writeModifications`): only `xml:lang`, `xsi:nil` and
 * `oor:op` attributes, and text content only. A nil value is `xsi:nil="true"` and empty; a
 * removed value is `oor:op="remove"`, empty and not nil. Anything else (another `oor:op`,
 * `<it>` or `<unicode>` markup) is not accepted there.
 */
function isWrittenItemValue(value: XmlElement): boolean {
  if (!expandedAttrs(value).every((name) => ITEM_VALUE_ATTRS.has(name))) return false;
  if (!value.children.every((c) => typeof c === "string")) return false;
  const empty = value.children.join("") === "";
  const nil = nsAttr(value, XSI_NS, "nil");
  const op = nsAttr(value, OOR_NS, "op");
  if (op !== undefined) return op === "remove" && nil === undefined && empty;
  return nil === undefined || (nil === "true" && empty);
}

/**
 * The profile's `item` elements, checked against the shape LibreOffice writes: each holds
 * `prop` and `node` children, or one `value` and nothing else, in a form LibreOffice's writer
 * produces (#1120). Any other element, or a value in another form, is refused.
 */
function readItems(bytes: Uint8Array): XmlElement[] {
  let root: XmlElement;
  try {
    root = parseXml(bytes);
  } catch (error) {
    if (error instanceof XlsxError) corrupt(error.code);
    throw error;
  }
  if (root.local !== "items" || root.ns !== OOR_NS) corrupt("PROFILE_ROOT");
  if (!onlyWhitespaceText(root)) corrupt("PROFILE_TEXT");
  const items = elements(root);
  for (const item of items) {
    if (item.local !== "item" || item.ns !== undefined) corrupt("PROFILE_ELEMENT");
    if (nsAttr(item, OOR_NS, "path") === undefined) corrupt("PROFILE_ITEM_PATH");
    if (!onlyWhitespaceText(item)) corrupt("PROFILE_TEXT");
    const children = elements(item);
    const only = children.length === 1 ? (children[0] as XmlElement) : undefined;
    if (only !== undefined && isValue(only)) {
      if (!isWrittenItemValue(only)) corrupt("PROFILE_ELEMENT");
      continue;
    }
    for (const child of children)
      if ((child.local !== "prop" && child.local !== "node") || child.ns !== undefined)
        corrupt("PROFILE_ELEMENT");
  }
  return items;
}

type Outcome = "holds" | "differs" | "unknown";

const PROP_ATTRS = new Set([`{${OOR_NS}}name`, `{${OOR_NS}}op`, `{${OOR_NS}}type`]);
/** The `oor:type` values that agree with each declared setting type (#990 round-2 N1). */
const XS_TYPES: Record<SettingType, ReadonlySet<string>> = {
  boolean: new Set(["xs:boolean"]),
  int: new Set(["xs:short", "xs:int", "xs:long"]),
};

/**
 * One `prop` entry's value, or undefined when the gate cannot judge it. The attribute
 * allowlist also refuses `xsi:nil` (a nil value) and any attribute LibreOffice does not write.
 */
function entryValue(prop: XmlElement, type: SettingType): boolean | number | undefined {
  if (!expandedAttrs(prop).every((name) => PROP_ATTRS.has(name))) return undefined;
  const op = nsAttr(prop, OOR_NS, "op");
  if (op !== undefined && !SETTING_OPS.has(op)) return undefined;
  const declared = nsAttr(prop, OOR_NS, "type");
  if (declared !== undefined && !XS_TYPES[type].has(declared)) return undefined;
  if (!onlyWhitespaceText(prop)) return undefined;
  const values = elements(prop);
  if (values.length !== 1) return undefined;
  const value = values[0] as XmlElement;
  if (value.local !== "value" || value.ns !== undefined || expandedAttrs(value).length > 0)
    return undefined;
  if (!value.children.every((c) => typeof c === "string")) return undefined;
  const text = value.children.join("");
  if (type === "boolean") return text === "true" ? true : text === "false" ? false : undefined;
  return INT_TEXT.test(text) ? Number(text) : undefined;
}

/** The component part of a group path (`/org.openoffice.Office.Recovery`). */
function component(path: string): string {
  return path.slice(0, path.indexOf("/", 1));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A component name as LibreOffice writes it: dot-separated plain names. */
const COMPONENT_NAME = new RegExp(`^${SEGMENT}(\\.${SEGMENT})+$`);

/**
 * Where an item's path points, relative to the setting's component `home` (#990 B1). The
 * only paths the gate resolves are absolute and start with one well-formed component name:
 * that component is `home`, or it is provably another one. Every other form (no leading
 * slash, the root `/`, an empty or doubled first segment, spaces, a quoted or otherwise
 * malformed component, `home` in another letter case) is unresolved, and an unresolved
 * path can name any setting, so it is never read past.
 */
function placeOf(path: string, home: string): "home" | "other" | "unresolved" {
  if (!path.startsWith("/")) return "unresolved";
  const end = path.indexOf("/", 1);
  const first = end < 0 ? path : path.slice(0, end);
  if (!COMPONENT_NAME.test(first.slice(1))) return "unresolved";
  if (first === home) return "home";
  // LibreOffice's names are case-sensitive, but the gate does not rely on that for the
  // component it judges: the setting's component in another letter case is not resolved.
  if (first.toLowerCase() === home.toLowerCase()) return "unresolved";
  return "other";
}

const ITEM_ATTRS = new Set([`{${OOR_NS}}path`]);

/** Decide one setting against every item of the profile. */
function decideSetting(items: readonly XmlElement[], setting: ProfileSetting): Outcome {
  const home = component(setting.path);
  // The component's own path, or it followed by plain segments: the one form the gate reads.
  const plain = new RegExp(`^${escapeRegExp(home)}(/${SEGMENT})*$`);
  const entries: XmlElement[] = [];
  for (const item of items) {
    const path = nsAttr(item, OOR_NS, "path") as string;
    // Default refuse: only a path positively resolved to another component is skipped.
    const place = placeOf(path, home);
    if (place === "unresolved") return "unknown";
    if (place === "other") continue;
    // Another spelling of a path into the component (a trailing or doubled slash, a quoted
    // segment, spaces) can name the same group: the gate does not resolve it, so the
    // setting cannot be judged.
    if (!plain.test(path)) return "unknown";
    // An attribute LibreOffice does not write on an item (it writes only `oor:path`).
    if (!expandedAttrs(item).every((name) => ITEM_ATTRS.has(name))) return "unknown";
    const children = elements(item);
    // An item-level value (#1120) sets the property its path names. It is read past unless
    // that path is the setting's property, a group above it, or anything below it: the gate
    // does not judge a setting written in that form.
    if (children.some(isValue)) {
      const target = `${setting.path}/${setting.prop}`;
      if (path === target || target.startsWith(`${path}/`) || path.startsWith(`${target}/`))
        return "unknown";
      continue;
    }
    if (path === setting.path) {
      for (const child of children)
        if (child.local === "prop" && nsAttr(child, OOR_NS, "name") === setting.prop)
          entries.push(child);
      continue;
    }
    // A parent group written with `node` children can set the property through them.
    if (setting.path.startsWith(`${path}/`) && children.some((c) => c.local === "node"))
      return "unknown";
  }
  if (entries.length > 1) return "unknown";
  if (entries.length === 0) {
    if (setting.default === undefined) return "unknown";
    return setting.default === setting.value ? "holds" : "differs";
  }
  const value = entryValue(entries[0] as XmlElement, setting.type);
  if (value === undefined) return "unknown";
  return value === setting.value ? "holds" : "differs";
}

function numbered(indices: readonly number[]): string {
  return indices.map((i) => String(i + 1)).join(", ");
}

/** Decide a task from its persisted profile. Exported for the family's tests. */
export function decideProfile(bytes: Uint8Array, spec: LoProfileSpec): OracleOutput {
  const items = readItems(bytes);
  const outcomes = spec.settings.map((setting) => decideSetting(items, setting));
  const total = outcomes.length;
  const differs = outcomes.flatMap((o, i) => (o === "differs" ? [i] : []));
  const unknown = outcomes.flatMap((o, i) => (o === "unknown" ? [i] : []));
  if (differs.length > 0)
    return {
      status: "refuted",
      reasons: [
        `setting(s) ${numbered(differs)} of ${total} do not hold the value the task needs in the persisted LibreOffice profile`,
      ],
    };
  if (unknown.length > 0)
    return {
      status: "uncertain",
      reasons: [
        `setting(s) ${numbered(unknown)} of ${total} cannot be judged from the persisted LibreOffice profile`,
      ],
    };
  return {
    status: "verified",
    reasons: [`all ${total} setting(s) hold in the persisted LibreOffice profile`],
  };
}

export const loProfileFamily: OracleFamily = {
  id: "libreoffice-profile",
  version: "1",
  checkSpec(spec) {
    if (!isObject(spec)) return "spec must be an object";
    for (const key of Object.keys(spec))
      if (key !== "settings") return `spec has an unknown field ${JSON.stringify(key)}`;
    const { settings } = spec;
    if (!Array.isArray(settings) || settings.length === 0 || settings.length > MAX_SETTINGS)
      return `spec.settings must be an array of 1-${MAX_SETTINGS} settings`;
    const seen = new Set<string>();
    for (const [index, raw] of settings.entries()) {
      const problem = settingProblem(raw, index);
      if (problem !== undefined) return problem;
      const { path, prop } = raw as ProfileSetting;
      const key = `${path}\u0000${prop}`;
      if (seen.has(key)) return `spec.settings[${index}] names the same setting again`;
      seen.add(key);
    }
    return undefined;
  },
  checkStateFile(stateFile) {
    const name = stateFile.slice(stateFile.lastIndexOf("/") + 1);
    if (name !== PROFILE_FILE) return `stateFile must be a ${PROFILE_FILE} file`;
    return undefined;
  },
  decide(bytes, spec) {
    return decideProfile(bytes, spec as LoProfileSpec);
  },
};

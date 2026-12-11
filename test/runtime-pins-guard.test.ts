/**
 * docs/architecture/runtime.md (ADR-0014): xa11y is pre-1.0 with one maintainer, so the guest
 * agent pins it with an exact `=` requirement, and the lockfile holds that one version.
 *
 * Every `Cargo.toml` under runtime/ is parsed (smol-toml) and every dependency table is read:
 * `[dependencies]`, `[dev-dependencies]`, `[build-dependencies]`, their
 * `[target.'cfg(...)'.*]` forms and `[workspace.dependencies]`. Each dependency whose package
 * name starts with `xa11y` (a renamed `package = "xa11y"` included) must have a version that is
 * exactly `=X.Y.Z`; `workspace = true` defers to `[workspace.dependencies]`, which is checked
 * too; a git or path source, or a missing version, fails. Any `[patch.<source>]` or
 * `[replace]` entry for an xa11y package fails, whatever it points at. runtime/Cargo.lock must
 * hold exactly one `xa11y` package, at that version, from the crates.io registry. Runs in the
 * required `check` job (its name puts it in the safety set, so every PR runs it).
 *
 * Not covered: xa11y-core and xa11y-linux, which xa11y itself requires (their versions are
 * fixed by the lockfile only), Cargo.toml files outside runtime/, and a `.cargo/config.toml`
 * (`[patch]`, `[source]` replacement, `paths`) or a `--config` flag given at build time.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const RUNTIME = join(ROOT, "runtime");
const EXACT = /^=\d+\.\d+\.\d+$/;
const DEP_TABLES = ["dependencies", "dev-dependencies", "build-dependencies"];

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function manifests(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    if (e === "target" || e.startsWith(".")) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...manifests(p));
    else if (e === "Cargo.toml") out.push(p);
  }
  return out;
}

interface Dep {
  where: string;
  name: string;
  spec: unknown;
}

/** Every dependency entry of a parsed manifest, with where it sits. */
function dependencies(doc: Table, file: string): Dep[] {
  const out: Dep[] = [];
  const take = (table: unknown, where: string) => {
    if (table === undefined) return;
    if (!isTable(table)) {
      out.push({ where: `${file} [${where}]`, name: "<not a table>", spec: table });
      return;
    }
    for (const [name, spec] of Object.entries(table))
      out.push({ where: `${file} [${where}]`, name, spec });
  };
  for (const t of DEP_TABLES) take(doc[t], t);
  if (isTable(doc.target))
    for (const [cfg, body] of Object.entries(doc.target))
      if (isTable(body)) for (const t of DEP_TABLES) take(body[t], `target.${cfg}.${t}`);
  if (isTable(doc.workspace)) take(doc.workspace.dependencies, "workspace.dependencies");
  return out;
}

/** Every `[patch.<source>]` and `[replace]` entry of a parsed manifest, by package name
 * (a `[replace]` key is `name:version`). Either one swaps the source of a dependency. */
function overrides(doc: Table, file: string): Dep[] {
  const out: Dep[] = [];
  const take = (table: unknown, where: string, nameOf: (key: string) => string) => {
    if (table === undefined) return;
    if (!isTable(table)) {
      out.push({ where: `${file} [${where}]`, name: "<not a table>", spec: table });
      return;
    }
    for (const [key, spec] of Object.entries(table))
      out.push({ where: `${file} [${where}]`, name: nameOf(key), spec });
  };
  if (isTable(doc.patch))
    for (const [source, body] of Object.entries(doc.patch)) take(body, `patch.${source}`, (k) => k);
  else take(doc.patch, "patch", (k) => k);
  take(doc.replace, "replace", (k) => k.split(":")[0] as string);
  return out;
}

/** The package a dependency entry names (its `package` key, or its key). */
const packageOf = (d: Dep) =>
  isTable(d.spec) && typeof d.spec.package === "string" ? d.spec.package : d.name;

/** Why this xa11y entry is not an exact pin, or null when it is. */
function pinProblem(d: Dep): string | null {
  if (typeof d.spec === "string")
    return EXACT.test(d.spec) ? null : `version "${d.spec}" is not exact (=X.Y.Z)`;
  if (!isTable(d.spec)) return "not a version string or table";
  if (d.spec.workspace === true) return null; // checked where [workspace.dependencies] declares it
  if ("git" in d.spec || "path" in d.spec)
    return "a git or path source, not a pinned registry version";
  const v = d.spec.version;
  if (typeof v !== "string") return "no version";
  return EXACT.test(v) ? null : `version "${v}" is not exact (=X.Y.Z)`;
}

function scan(files: [string, string][]): { problems: string[]; pins: string[] } {
  const problems: string[] = [];
  const pins: string[] = [];
  for (const [file, text] of files) {
    let doc: Table;
    try {
      doc = parse(text) as Table;
    } catch (error) {
      problems.push(`${file}: does not parse: ${String(error)}`);
      continue;
    }
    for (const d of dependencies(doc, file)) {
      if (d.name === "<not a table>") {
        problems.push(`${d.where}: not a table`);
        continue;
      }
      if (!packageOf(d).startsWith("xa11y")) continue;
      const p = pinProblem(d);
      if (p) problems.push(`${d.where} ${d.name}: ${p}`);
      else if (!(isTable(d.spec) && d.spec.workspace === true))
        pins.push(String(isTable(d.spec) ? d.spec.version : d.spec));
    }
    for (const o of overrides(doc, file)) {
      if (o.name === "<not a table>") problems.push(`${o.where}: not a table`);
      else if (packageOf(o).startsWith("xa11y"))
        problems.push(`${o.where} ${o.name}: a [patch] or [replace] override of xa11y`);
    }
  }
  return { problems, pins };
}

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/** Each locked `name` package as `version from source`. Anything but crates.io (a git, path
 * or other registry source, or none) shows in the source part and fails the comparison. */
function lockedVersions(lock: string, name: string): string[] {
  const doc = parse(lock) as {
    package?: { name?: unknown; version?: unknown; source?: unknown }[];
  };
  return (doc.package ?? [])
    .filter((p) => p.name === name)
    .map((p) => `${String(p.version)} from ${String(p.source)}`);
}

describe("xa11y is pinned with an exact = requirement (required check)", () => {
  const files = manifests(RUNTIME).map(
    (f) => [relative(ROOT, f), readFileSync(f, "utf8")] as [string, string],
  );
  const result = scan(files);

  it("every runtime manifest declares xa11y with an exact version", () => {
    expect(result.problems).toEqual([]);
    expect(
      result.pins.length,
      "no xa11y dependency found: nothing was checked",
    ).toBeGreaterThanOrEqual(1);
  });

  it("the lockfile holds exactly the pinned version", () => {
    const pinned = [...new Set(result.pins.map((p) => p.slice(1)))];
    expect(pinned).toHaveLength(1);
    const lock = readFileSync(join(RUNTIME, "Cargo.lock"), "utf8");
    expect(lockedVersions(lock, "xa11y")).toEqual(pinned.map((v) => `${v} from ${CRATES_IO}`));
  });
});

describe("the pin check bites (probes)", () => {
  const probe = (text: string) => scan([["probe/Cargo.toml", text]]).problems;
  const dep = (line: string) => probe(`[dependencies]\n${line}\n`);

  it("control: an exact pin passes, as a string and as a table", () => {
    expect(dep('xa11y = "=0.16.1"')).toEqual([]);
    expect(dep('xa11y = { version = "=0.16.1", features = [] }')).toEqual([]);
  });

  for (const spec of ["0.16.1", "^0.16.1", "~0.16.1", ">=0.16.1", "=0.16", "*", "=0.16.1, <1"])
    it(`a caret or range requirement fails: "${spec}"`, () => {
      expect(dep(`xa11y = "${spec}"`)).toHaveLength(1);
    });

  it("every dependency table is read", () => {
    for (const table of [
      "dev-dependencies",
      "build-dependencies",
      "target.'cfg(target_os = \"linux\")'.dependencies",
      "workspace.dependencies",
    ])
      expect(probe(`[${table}]\nxa11y = "0.16.1"\n`), table).toHaveLength(1);
  });

  it("a renamed package, a git or path source, a missing version and xa11y-* crates fail", () => {
    expect(dep('ax = { package = "xa11y", version = "0.16.1" }')).toHaveLength(1);
    expect(dep('xa11y = { git = "https://example.invalid/x" }')).toHaveLength(1);
    expect(dep('xa11y = { path = "../xa11y" }')).toHaveLength(1);
    expect(dep("xa11y = { features = [] }")).toHaveLength(1);
    expect(dep('xa11y-linux = "0.16.1"')).toHaveLength(1);
  });

  it("a [patch] or [replace] override of xa11y fails, whatever its source", () => {
    expect(
      probe('[patch.crates-io]\nxa11y = { git = "https://example.invalid/x" }\n'),
    ).toHaveLength(1);
    expect(probe('[patch.crates-io]\nxa11y = { version = "=0.16.1" }\n')).toHaveLength(1);
    expect(
      probe('[patch."https://example.invalid/r"]\nax = { package = "xa11y", path = "x" }\n'),
    ).toHaveLength(1);
    expect(
      probe('[replace]\n"xa11y:0.16.1" = { git = "https://example.invalid/x" }\n'),
    ).toHaveLength(1);
    expect(probe('[patch.crates-io]\nserde = { path = "x" }\n')).toEqual([]);
    expect(probe("patch = 1\n")).toHaveLength(1);
    expect(probe("[patch]\ncrates-io = [1]\n")).toHaveLength(1);
    expect(probe("replace = [1]\n")).toHaveLength(1);
  });

  it("the lockfile entry must come from crates.io", () => {
    const lock = (source: string) =>
      lockedVersions(`[[package]]\nname = "xa11y"\nversion = "0.16.1"\n${source}`, "xa11y");
    expect(lock(`source = "${CRATES_IO}"\n`)).toEqual([`0.16.1 from ${CRATES_IO}`]);
    expect(lock('source = "git+https://example.invalid/x#abc"\n')).not.toEqual([
      `0.16.1 from ${CRATES_IO}`,
    ]);
    expect(lock("")).not.toEqual([`0.16.1 from ${CRATES_IO}`]);
  });

  it("malformed input fails closed: unparseable, a table that is not one, array-wrapped", () => {
    expect(probe("[dependencies\nxa11y = 1")).toHaveLength(1);
    expect(probe("dependencies = [1]\n")).toHaveLength(1);
    expect(dep('xa11y = ["=0.16.1"]')).toHaveLength(1);
  });
});

/**
 * Records, for every OSWorld task in the gate's tasks file, WHERE its setup puts and opens
 * its document (#1191 part A): the guest path of each file the setup downloads, the guest path
 * it opens, and the command it launches. Output: `src/gate/osworld-setup-paths.json`, which the
 * spec builder (`scripts/build-osworld-instruction-specs.ts`) reads to place each spec's
 * `stateFile` and `seed`.
 *
 * Independence (lead ruling 1 on #1188, 2026-12-08): from each task's upstream configuration
 * this script reads ONLY the setup fields that say which file is opened and where: the setup
 * step's `type`, a download step's `files[].path`, an open step's `path` and a launch step's
 * `command`. Everything is read in `setupFields` below and nowhere else; it never touches the
 * evaluator, its getters, `expected` values, gold files, download URLs or any other field
 * (test/benchmark/independence.test.ts, "#1191: the setup-path reader").
 *
 * The OSWorld checkout must be at the pinned commit (`OSWORLD_COMMIT`); each task file's
 * SHA-256 is recorded, and a CI test checks it against the imported task set's own digests.
 *
 * Run: `pnpm exec tsx scripts/build-osworld-setup-paths.ts --osworld <checkout>` (writes);
 *      `... --check` exits 1 when the JSON differs.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isEntryPoint } from "./entry-point.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const TASKS_JSON = join(ROOT, "src", "gate", "osworld-tasks.json");
export const SETUP_PATHS_JSON = join(ROOT, "src", "gate", "osworld-setup-paths.json");
export const OSWORLD_COMMIT = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
/** The OSWorld domains the R1 office tasks come from. */
const DOMAINS = ["libreoffice_calc", "libreoffice_writer", "libreoffice_impress"] as const;
/**
 * The desktop's controller server runs from the guest user's home
 * (src/benchmark/upstream/fleet/start.sh: `cd /home/user`), and it saves an upload to the path
 * as given after `~` expansion; so a relative setup path lands under `/home/user`.
 */
export const SERVER_CWD = "/home/user";

export interface SetupPaths {
  /** Guest paths of the files the setup downloads, in order. */
  readonly downloads: readonly string[];
  /** The guest path the setup opens, or null when it opens none. */
  readonly open: string | null;
  /** The command the setup launches (the opening app), or null. */
  readonly launch: readonly string[] | null;
}

/** A setup path as the guest sees it: `~` expanded, a relative path under the server's cwd. */
export function guestPath(raw: string): string {
  if (raw.startsWith("~/")) return `${SERVER_CWD}/${raw.slice(2)}`;
  if (raw.startsWith("/")) return raw;
  return `${SERVER_CWD}/${raw}`;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The ONLY reader of a task configuration: the allowed setup fields, nothing else. Throws on a
 * shape it does not expect, so a malformed step is never silently skipped.
 */
export function setupFields(task: unknown): SetupPaths {
  if (!isObj(task) || !Array.isArray(task.config)) throw new Error("SETUP_CONFIG_MISSING");
  const downloads: string[] = [];
  const opened: string[] = [];
  const launched: string[][] = [];
  for (const step of task.config) {
    if (!isObj(step) || typeof step.type !== "string") throw new Error("SETUP_STEP_INVALID");
    const params = step.parameters;
    if (step.type === "download") {
      if (!isObj(params) || !Array.isArray(params.files)) throw new Error("SETUP_STEP_INVALID");
      for (const file of params.files) {
        if (!isObj(file) || typeof file.path !== "string") throw new Error("SETUP_STEP_INVALID");
        downloads.push(guestPath(file.path));
      }
    } else if (step.type === "open") {
      if (!isObj(params) || typeof params.path !== "string") throw new Error("SETUP_STEP_INVALID");
      opened.push(guestPath(params.path));
    } else if (step.type === "launch") {
      const command = isObj(params) ? params.command : undefined;
      if (!Array.isArray(command) || !command.every((c) => typeof c === "string"))
        throw new Error("SETUP_STEP_INVALID");
      launched.push(command as string[]);
    }
  }
  if (opened.length > 1 || launched.length > 1) throw new Error("SETUP_AMBIGUOUS");
  return { downloads, open: opened[0] ?? null, launch: launched[0] ?? null };
}

/** The task ids of the gate's OSWorld entries, in the tasks file's order. */
export function gateTaskIds(tasksJson: string): string[] {
  const tasks = (JSON.parse(tasksJson) as { tasks: { id: string; stateFile: string }[] }).tasks;
  return tasks.filter((t) => t.stateFile.startsWith("osworld/")).map((t) => t.id);
}

export function buildSetupPaths(osworld: string, ids: readonly string[]): string {
  const tasks: Record<string, SetupPaths & { readonly taskFileSha256: string }> = {};
  for (const id of ids) {
    const found = DOMAINS.map((d) =>
      join(osworld, "evaluation_examples", "examples", d, `${id}.json`),
    ).filter((f) => existsSync(f));
    if (found.length !== 1) throw new Error(`TASK_FILE_NOT_FOUND ${id}`);
    const raw = readFileSync(found[0] as string);
    tasks[id] = {
      ...setupFields(JSON.parse(raw.toString("utf8"))),
      taskFileSha256: createHash("sha256").update(raw).digest("hex"),
    };
  }
  const out = { osworldCommit: OSWORLD_COMMIT, serverCwd: SERVER_CWD, tasks };
  return `${formatJson(out)}\n`;
}

/**
 * JSON in the repository's formatter style (as the spec builder writes it): two-space indent,
 * objects expanded, an array of plain values on one line when it fits in 100 columns.
 */
function formatJson(value: unknown, indent = "", lead = 0): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((v) => v === null || typeof v !== "object")) {
      const flat = `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
      if (lead + flat.length <= 100) return flat;
    }
    const inner = `${indent}  `;
    return `[\n${value.map((v) => inner + formatJson(v, inner, inner.length)).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.entries(value as Record<string, unknown>);
    if (keys.length === 0) return "{}";
    const inner = `${indent}  `;
    const body = keys.map(([k, v]) => {
      const head = `${inner}${JSON.stringify(k)}: `;
      return head + formatJson(v, inner, head.length);
    });
    return `{\n${body.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

if (isEntryPoint(import.meta.url)) {
  const at = process.argv.indexOf("--osworld");
  const dir = at > 0 ? process.argv[at + 1] : undefined;
  if (!dir) {
    process.stderr.write("usage: build-osworld-setup-paths.ts --osworld <checkout> [--check]\n");
    process.exit(2);
  }
  const built = buildSetupPaths(resolve(dir), gateTaskIds(readFileSync(TASKS_JSON, "utf8")));
  if (process.argv.includes("--check")) {
    if (!existsSync(SETUP_PATHS_JSON) || readFileSync(SETUP_PATHS_JSON, "utf8") !== built) {
      process.stderr.write("src/gate/osworld-setup-paths.json is stale: run the builder\n");
      process.exit(1);
    }
  } else writeFileSync(SETUP_PATHS_JSON, built);
}

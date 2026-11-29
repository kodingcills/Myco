/**
 * Build the `myco-gate` npm package (#740): the gate as one self-contained file that installs
 * and starts on a machine with no Myco checkout.
 *
 *   pnpm pack:myco-gate [--out <dir>]      # writes <dir>/myco-gate-<version>.tgz (default dist/packages)
 *
 * The package is `packages/myco-gate/`: its package.json, its Claude Code plugin manifest
 * (`.claude-plugin/plugin.json`), its README and the repo LICENSE, plus `dist/myco-gate.mjs`,
 * which is `scripts/myco-gate.ts` (the same entry `pnpm myco-gate` runs) bundled with
 * esbuild. Everything the gate imports is inlined, so the package has no dependencies and
 * installs offline (test/packaging/myco-gate-package.test.ts installs it and checks that the
 * bundle imports only `node:` builtins). The bundle may not contain any grader code
 * (`src/benchmark/grade`), so the packaged gate stays independent of the grader (CLAUDE.md §6);
 * a bundle that does fails the pack. Nothing is published: `private: true` keeps `npm publish` refused until a human
 * decides to publish (packages/myco-gate/README.md, "Publishing").
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { SERVER_VERSION } from "../src/gate/mcp-server.ts";
import { isEntryPoint } from "./entry-point.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGE_DIR = join(REPO_ROOT, "packages", "myco-gate");
export const GATE_ENTRY = join(REPO_ROOT, "scripts", "myco-gate.ts");
/** The bundle's path inside the package: the `bin` and the plugin's server both run it. */
export const BUNDLE_PATH = "dist/myco-gate.mjs";
/** Grader code the packaged gate must never contain (gate and grader independence). */
export const GRADER_DIR = "src/benchmark/grade/";

export interface PackOptions {
  /** Where the tarball is written. */
  readonly outDir: string;
  /** The package source directory (tests point this at a copy). */
  readonly packageDir?: string;
  /** The bundle entry (tests point this at fixtures that break a rule). */
  readonly entry?: string;
}

export interface PackResult {
  /** Absolute path of the written tarball. */
  readonly tarball: string;
  /** Paths inside the tarball, sorted. */
  readonly files: readonly string[];
  /** Repo-relative source files bundled into `dist/myco-gate.mjs`, sorted. */
  readonly inputs: readonly string[];
  /** Modules the bundle leaves to Node at run time, sorted. */
  readonly imports: readonly string[];
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

export async function packMycoGate(options: PackOptions): Promise<PackResult> {
  const packageDir = options.packageDir ?? PACKAGE_DIR;
  const pkg = readJson(join(packageDir, "package.json"));
  const plugin = readJson(join(packageDir, ".claude-plugin", "plugin.json"));
  // One version everywhere: what npm installs, what the plugin says, what `initialize` answers.
  if (pkg.version !== SERVER_VERSION || plugin.version !== SERVER_VERSION) {
    throw new Error(
      `myco-gate package version ${String(pkg.version)} and plugin version ${String(plugin.version)} must both equal the server's ${SERVER_VERSION}`,
    );
  }
  const stage = mkdtempSync(join(tmpdir(), "myco-gate-pack-"));
  try {
    mkdirSync(join(stage, ".claude-plugin"));
    copyFileSync(join(packageDir, "package.json"), join(stage, "package.json"));
    copyFileSync(join(packageDir, "README.md"), join(stage, "README.md"));
    copyFileSync(
      join(packageDir, ".claude-plugin", "plugin.json"),
      join(stage, ".claude-plugin", "plugin.json"),
    );
    copyFileSync(join(REPO_ROOT, "LICENSE"), join(stage, "LICENSE"));

    const built = await build({
      absWorkingDir: REPO_ROOT,
      entryPoints: [options.entry ?? GATE_ENTRY],
      outfile: join(stage, BUNDLE_PATH),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      banner: { js: "#!/usr/bin/env node" },
      legalComments: "none",
      metafile: true,
      logLevel: "silent",
    });
    const inputs = Object.keys(built.metafile.inputs).sort();
    const imports = [
      ...new Set(
        Object.values(built.metafile.outputs).flatMap((output) =>
          output.imports.filter((i) => i.external).map((i) => i.path),
        ),
      ),
    ].sort();
    const grader = inputs.filter((input) => input.startsWith(GRADER_DIR));
    if (grader.length > 0) {
      throw new Error(`the gate bundle may not contain grader code: ${grader.join(", ")}`);
    }

    const outDir = resolve(options.outDir);
    mkdirSync(outDir, { recursive: true });
    const packed = JSON.parse(
      execFileSync("npm", ["pack", "--json", "--pack-destination", outDir], {
        cwd: stage,
        encoding: "utf8",
        env: { ...process.env, npm_config_ignore_scripts: "true", npm_config_fund: "false" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ) as { filename: string; files: { path: string }[] }[];
    const [entry] = packed;
    if (entry === undefined) throw new Error("npm pack reported no tarball");
    return {
      tarball: join(outDir, entry.filename),
      files: entry.files.map((f) => f.path).sort(),
      inputs,
      imports,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function cli(argv: readonly string[]): Promise<number> {
  let outDir = join(REPO_ROOT, "dist", "packages");
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--out" && value !== undefined && !value.startsWith("--")) {
      outDir = value;
      index += 1;
    } else {
      process.stderr.write("usage: pnpm pack:myco-gate [--out <dir>]\n");
      return 3;
    }
  }
  try {
    const result = await packMycoGate({ outDir });
    process.stdout.write(`${result.tarball}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(
      `pack-myco-gate: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

// Real paths on both sides (#801); an undecidable entry runs nothing and exits 1.
if (isEntryPoint(import.meta.url)) {
  process.exitCode = await cli(process.argv.slice(2));
}

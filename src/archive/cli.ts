/**
 * `scripts/archive-to-drive.sh` argument handling (#1076). See docs/env/archive-to-drive.md.
 *
 * Exit codes: 0 done (or dry run), 1 usage, 2 run refused before anything moved, 3 some files
 * pending or failed (their local copies stay), 10 VM lock held (the same code as vm-lock.sh).
 */

import { homedir } from "node:os";
import {
  type ArchiveOptions,
  type ArchiveProbes,
  ArchiveRefused,
  formatReport,
  runArchive,
} from "./drive-archive.ts";

export const USAGE = `usage: archive-to-drive.sh [--apply] [--dest <dir>] [--in-use-file <file>]
         [--manifest <file>] [--headroom-gb <n>] [--upload-timeout-s <n>] [--vm-dir <dir>]...
         <source>...
Dry run by default: lists what would move and every refusal. --apply moves files.
`;

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

function positiveNumber(flag: string, raw: string | undefined): number {
  if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw)) throw new Error(`${flag} needs a number`);
  return Number(raw);
}

/** Parses argv into options; throws on any unknown or malformed flag. */
export function parseArgs(
  argv: readonly string[],
  probes: ArchiveProbes,
  home = homedir(),
): ArchiveOptions {
  const options: ArchiveOptions = { home, sources: [], probes, vmDirs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === "--apply") options.apply = true;
    else if (arg === "--dest") options.dest = next();
    else if (arg === "--in-use-file") options.inUseFile = next();
    else if (arg === "--manifest") options.manifestPath = next();
    else if (arg === "--headroom-gb")
      options.headroomBytes = positiveNumber(arg, next()) * 1024 ** 3;
    else if (arg === "--upload-timeout-s")
      options.uploadTimeoutMs = positiveNumber(arg, next()) * 1000;
    else if (arg === "--vm-dir") options.vmDirs!.push(next());
    else if (arg.startsWith("-")) throw new Error(`unknown flag ${arg}`);
    else options.sources.push(arg);
  }
  if (options.sources.length === 0) throw new Error("name at least one source path");
  return options;
}

export async function main(
  argv: readonly string[],
  probes: ArchiveProbes,
  io: CliIo,
  home = homedir(),
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(USAGE);
    return 0;
  }
  let options: ArchiveOptions;
  try {
    options = parseArgs(argv, probes, home);
  } catch (error) {
    io.err(`archive-to-drive: ${(error as Error).message}\n${USAGE}`);
    return 1;
  }
  try {
    const report = await runArchive(options);
    io.out(formatReport(report));
    return report.pending.length > 0 || report.failed.length > 0 ? 3 : 0;
  } catch (error) {
    if (error instanceof ArchiveRefused) {
      io.err(`archive-to-drive: ${error.message}\n`);
      return error.code === "REFUSED_VM_LOCKED" ? 10 : 2;
    }
    throw error;
  }
}

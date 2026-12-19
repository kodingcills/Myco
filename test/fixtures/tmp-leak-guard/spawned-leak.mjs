import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "myco-replace-env-leak-"));
process.stdout.write(`${dir}\n`);
if (process.argv[2] !== "leak") {
  rmSync(dir, { recursive: true, force: true });
}

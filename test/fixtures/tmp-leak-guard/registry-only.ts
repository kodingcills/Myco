import { afterAll } from "vitest";
import { removeTempDirs } from "../../helpers/tmp.ts";

// The helper's afterAll cleanup without the per-file sandbox, so a deliberate
// leak reaches the run-level guard.
afterAll(removeTempDirs);

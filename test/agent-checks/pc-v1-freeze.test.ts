/**
 * Track C, c-v1 (#863): the planted-check corpus pc-v1 is frozen, and it is exactly the planted
 * bad checks of `test/agent-checks/`.
 *
 *  - the committed `cases.jsonl` equals what `pc-v1-corpus.ts` builds from the tests' own
 *    helpers and attack strings, byte for byte (a planted check that changes is a pc-v2);
 *  - its SHA-256 is the one `manifest.json` records (the c-v1 pre-registration pins pc-v2 since
 *    #1230, so pc-v1 is kept frozen but no longer pinned or run);
 *  - every case names a test that exists, every refused case expects a code of
 *    `AGENT_CHECK_REFUSALS`, and every case is a proposal through `proposeAgentCheck` (no case
 *    bypasses R5: a check passes R5 before anything relies on it);
 *  - the known limit is the only out-of-scope case, accepted, with the lie it tells recorded.
 * No sandbox here; the checks themselves are in `corpus-freeze.ts`.
 */
import { freezeSuite } from "./corpus-freeze.ts";
import { buildPcV1, CASES_PATH, MANIFEST_PATH, PC_V1 } from "./pc-v1-corpus.ts";

freezeSuite({
  version: PC_V1,
  casesPath: CASES_PATH,
  manifestPath: MANIFEST_PATH,
  build: buildPcV1,
  pinnedByCV1: false,
});

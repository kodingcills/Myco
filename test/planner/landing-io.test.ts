/**
 * Round 2, B3 (#1327, CLAUDE.md section 6): a host filesystem error while the real-agent
 * adapter lands an action's read-back is a harness fault (`host-landing-io`), never an agent
 * outcome. A landing-guard refusal stays the agent's. At 87aa964a each fault case below ended
 * `AGENT_FAILED`.
 *
 * The verifier's probe (a landing temp already present, EEXIST) needs no mock. The other
 * errnos are injected into `node:fs` for landing temporaries only (`.myco-landing-*`), so the
 * landing code runs unchanged up to the failing call.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({
  call: undefined as undefined | "lstatSync" | "mkdirSync" | "writeFileSync" | "renameSync",
  /** The injected error's `code`; null throws an error with no `code` at all (#1333, R3-1). */
  errno: "EIO" as string | null,
  /** Landing calls of `call` that pass before the injected one fails. */
  pass: 0,
  /** `lstatSync` fails only on a path with this base name (the write's target). */
  lstatName: "s1.json",
  /** When set, `rmSync` of a landing temporary fails with this errno (round 3, R2-2). */
  rmErrno: undefined as undefined | string,
  /** Landing temporaries `rmSync` was asked to remove. */
  removals: 0,
  /** How many removals fail when `rmErrno` is set; the ones after succeed (#1333, R3-2). */
  rmFails: Number.POSITIVE_INFINITY,
  /** The landing temporaries `rmSync` was asked to remove, in order (#1333, R3-2). */
  removed: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const fail = (call: string, path: unknown) => {
    if (inject.call !== call) return;
    if (call === "lstatSync") {
      if (basename(String(path)) !== inject.lstatName) return;
    } else if (call !== "mkdirSync" && !basename(String(path)).startsWith(".myco-landing-")) return;
    if (inject.pass > 0) {
      inject.pass -= 1;
      return;
    }
    if (inject.errno === null) throw new Error("injected at /home/operator/secret-path");
    throw Object.assign(new Error(`${inject.errno}: injected at /home/operator/secret-path`), {
      code: inject.errno,
    });
  };
  const mkdir = ((path: unknown, ...rest: unknown[]) => {
    fail("mkdirSync", path);
    return (real.mkdirSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.mkdirSync;
  const write = ((path: unknown, ...rest: unknown[]) => {
    fail("writeFileSync", path);
    return (real.writeFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.writeFileSync;
  const rename = ((from: unknown, ...rest: unknown[]) => {
    fail("renameSync", from);
    return (real.renameSync as (...a: unknown[]) => unknown)(from, ...rest);
  }) as typeof real.renameSync;
  const lstat = ((path: unknown, ...rest: unknown[]) => {
    fail("lstatSync", path);
    return (real.lstatSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.lstatSync;
  const rm = ((path: unknown, ...rest: unknown[]) => {
    if (basename(String(path)).startsWith(".myco-landing-")) {
      inject.removals += 1;
      inject.removed.push(String(path));
      if (inject.rmErrno !== undefined && inject.rmFails-- > 0)
        throw Object.assign(
          new Error(`${inject.rmErrno}: injected at /home/operator/secret-path`),
          {
            code: inject.rmErrno,
          },
        );
    }
    return (real.rmSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.rmSync;
  const patched = {
    mkdirSync: mkdir,
    writeFileSync: write,
    renameSync: rename,
    lstatSync: lstat,
    rmSync: rm,
  };
  return { ...real, ...patched, default: { ...real, ...patched } };
});

const { HOST_LANDING_IO, RealAgentRefused, realAgent } = await import(
  "../../src/planner/real-agent.ts"
);
const { AgentScriptRefused, scriptedAgent } = await import("../../src/planner/agents.ts");
const { PlanHarnessFault, runPlan } = await import("../../src/planner/run.ts");
const { parsePlan } = await import("../../src/planner/plan.ts");

type Backend = Parameters<typeof realAgent>[0];

const RUN_ID = "run-1";
const STATE = "s1.json";
const SAVED = Buffer.from(JSON.stringify({ items: ["saved"] }));

const roots: string[] = [];
afterEach(() => {
  inject.call = undefined;
  inject.pass = 0;
  inject.lstatName = STATE;
  inject.rmErrno = undefined;
  inject.removals = 0;
  inject.rmFails = Number.POSITIVE_INFINITY;
  inject.removed = [];
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function evidenceRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "myco-landing-io-"));
  roots.push(root);
  mkdirSync(join(root, RUN_ID), { recursive: true });
  writeFileSync(join(root, RUN_ID, STATE), JSON.stringify({ items: [] }));
  return root;
}

/** One click whose delivery saves `to` (and each of `more`), then a `done` claim. */
function backend(to: string = STATE, more: readonly string[] = []): Backend {
  return {
    kind: "computer-use",
    model: "fake-model",
    open() {
      let turn = 0;
      return {
        model: {
          async act() {
            turn += 1;
            return turn === 1
              ? { calls: [], decision: { tool: "click", arguments: { x: 1, y: 1 } } as never }
              : { calls: [], decision: "done" as const };
          },
        },
        desktop: {
          async screenshot() {
            return { mimeType: "image/png", data: "iVBORw0KGgo=" };
          },
          async execute() {
            return {
              outcome: "delivered" as const,
              writes: [to, ...more].map((path) => ({ to: path, bytes: SAVED })),
            };
          },
        },
      };
    },
  };
}

function plan() {
  const parsed = parsePlan(
    JSON.stringify({
      schema: "myco.planner.plan/1",
      steps: [
        {
          id: "s1",
          instruction: "save it",
          dependsOn: [],
          doneCheck: { family: "todo-items", stateFile: STATE, spec: { items: ["saved"] } },
        },
      ],
    }),
  );
  if (!parsed.ok) throw new Error(`plan does not parse: ${parsed.code}`);
  return parsed.plan;
}

async function run(root: string, options: Parameters<typeof realAgent>[3] = {}) {
  const checked: string[] = [];
  const agent = realAgent(backend(), root, RUN_ID, options);
  const result = await runPlan(plan(), {
    agent,
    gate: {
      check: async (id) => {
        checked.push(id);
        throw new Error("the gate is never reached in these cases");
      },
    },
    maxRounds: 5,
  });
  return { result, checked };
}

/** What one `performStep` of `agent` threw (or undefined). */
async function thrownBy(agent: ReturnType<typeof realAgent>): Promise<unknown> {
  try {
    await agent.performStep({ id: "s1", instruction: "save it" });
    return undefined;
  } catch (error) {
    return error;
  }
}

const landingLeft = (root: string) =>
  readdirSync(join(root, RUN_ID)).filter((n) => n.startsWith(".myco-landing-"));

describe("a host filesystem error while landing a read-back halts HARNESS_HALT (host-landing-io)", () => {
  it("the verifier's probe: the landing temporary already exists (EEXIST)", async () => {
    const root = evidenceRoot();
    // The landing counter is module-wide: plant every name it can reach in this file.
    for (let n = 1; n <= 256; n++)
      writeFileSync(join(root, RUN_ID, `.myco-landing-${process.pid}-${n}`), "planted");
    const { result, checked } = await run(root);
    expect(result.outcome).toEqual({ kind: "HARNESS_HALT", stepId: "s1", code: "host-landing-io" });
    expect(HOST_LANDING_IO).toBe("host-landing-io");
    expect(checked).toEqual([]);
    expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
  });

  it.each([
    ["writeFileSync", "ENOSPC"],
    ["writeFileSync", "EIO"],
    ["renameSync", "EIO"],
    ["renameSync", "EACCES"],
    ["mkdirSync", "EACCES"],
  ] as const)("%s fails with %s", async (call, errno) => {
    const root = evidenceRoot();
    inject.call = call;
    inject.errno = errno;
    const { result, checked } = await run(root);
    inject.call = undefined;
    expect(result.outcome).toEqual({ kind: "HARNESS_HALT", stepId: "s1", code: "host-landing-io" });
    expect(checked).toEqual([]);
    // Only the code is kept: the error's text (a path here) is dropped.
    expect(JSON.stringify(result)).not.toContain("secret-path");
    expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
    // A failed write removes its temporaries (`landWrites`); since round 3 a failed rename
    // removes the ones not yet renamed too (was: checked only when `call` was not a rename).
    expect(landingLeft(root)).toEqual([]);
  });

  it("the second write of an action fails (ENOSPC): the first write's temporary is removed, nothing lands", async () => {
    const root = evidenceRoot();
    inject.call = "writeFileSync";
    inject.errno = "ENOSPC";
    inject.pass = 1;
    const agent = realAgent(backend(STATE, ["other.json"]), root, RUN_ID);
    const thrown = await thrownBy(agent);
    expect(thrown).toBeInstanceOf(PlanHarnessFault);
    expect((thrown as InstanceType<typeof PlanHarnessFault>).code).toBe("host-landing-io");
    expect(inject.pass).toBe(0);
    expect(landingLeft(root)).toEqual([]);
    expect(existsSync(join(root, RUN_ID, "other.json"))).toBe(false);
    expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
  });

  it("performStep throws a PlanHarnessFault, never the raw error", async () => {
    const root = evidenceRoot();
    inject.call = "writeFileSync";
    inject.errno = "ENOSPC";
    const agent = realAgent(backend(), root, RUN_ID);
    const thrown = await thrownBy(agent);
    expect(thrown).toBeInstanceOf(PlanHarnessFault);
    expect((thrown as InstanceType<typeof PlanHarnessFault>).code).toBe("host-landing-io");
    expect((thrown as Error).message).toBe("host-landing-io");
  });
});

describe("a landing-guard refusal stays the agent's (AGENT_FAILED)", () => {
  it("a write the approved registry's guard refuses", async () => {
    const root = evidenceRoot();
    const { result, checked } = await run(root, {
      guard: () => "the worker for this step may not write that file",
    });
    expect(result.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "s1" });
    expect(checked).toEqual([]);
    expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
    expect(existsSync(join(root, RUN_ID, STATE))).toBe(true);
  });

  it("a write through a symbolic link in the run directory (runPathProblem)", async () => {
    const root = evidenceRoot();
    const agent = realAgent(backend("notes/s1.json"), root, RUN_ID);
    const { symlinkSync } = await import("node:fs");
    symlinkSync(tmpdir(), join(root, RUN_ID, "notes"));
    const thrown = await thrownBy(agent);
    expect(thrown).toBeInstanceOf(RealAgentRefused);
    expect(thrown).not.toBeInstanceOf(PlanHarnessFault);
  });
});

// ---------------------------------------------------------------------------
// Round 3 (#1327): the landing classifies a filesystem error by its errno, on both adapters.
// R2-3 (coordinator ruling: fix (a) and (b)): at the disk check (`lstatSync`) and in the
// staging and rename catches, ENOTDIR and ENAMETOOLONG are the worker's path (AGENT_FAILED);
// ENOENT is fine at the check; anything else is the host's (`host-landing-io`). At fc3f7fc0
// a non-ENOENT check error ended AGENT_FAILED and every staging/rename error halted.
// R2-2: a failed removal of staged temporaries never replaces that classification.
// ---------------------------------------------------------------------------

type Adapter = "live" | "scripted";

/** The adapter under test, saving `to` (and each of `more`) in one action / scripted step. */
function adapterAgent(adapter: Adapter, root: string, to: string, more: readonly string[] = []) {
  if (adapter === "live") return realAgent(backend(to, more), root, RUN_ID);
  const writes = [to, ...more].map((path) => ({ to: path, bytes: SAVED }));
  return scriptedAgent(new Map([["s1", { claim: "done", writes }]]), root, RUN_ID);
}

/** The worker's refusal class of each adapter. */
const refusalOf = { live: RealAgentRefused, scripted: AgentScriptRefused } as const;

/** `runPlan` with `agent`; the gate passes the step, so a landed save reaches it. */
async function runWithAgent(agent: Parameters<typeof runPlan>[1]["agent"]) {
  const checked: string[] = [];
  const result = await runPlan(plan(), {
    agent,
    gate: {
      check: async (id) => {
        checked.push(id);
        return { stepId: id, verdict: "verified", accepted: true, reasonCodes: [] } as never;
      },
    },
    maxRounds: 5,
  });
  return { result, checked };
}

const HALT = { kind: "HARNESS_HALT", stepId: "s1", code: "host-landing-io" } as const;
const FAILED = { kind: "AGENT_FAILED", stepId: "s1" } as const;

describe.each(["live", "scripted"] as const)(
  "the %s adapter classifies a landing's filesystem error by errno (R2-3)",
  (adapter) => {
    it.each([
      // The disk check (`runPathProblem`, `lstatSync`): R2-3 (b).
      ["lstatSync", "ENOTDIR", "worker"],
      ["lstatSync", "ENAMETOOLONG", "worker"],
      ["lstatSync", "EIO", "host"],
      ["lstatSync", "EACCES", "host"],
      ["lstatSync", "ELOOP", "host"],
      // Staging (`mkdirSync`, `writeFileSync`): R2-3 (a).
      ["mkdirSync", "ENOTDIR", "worker"],
      ["mkdirSync", "ENAMETOOLONG", "worker"],
      ["mkdirSync", "EROFS", "host"],
      ["writeFileSync", "ENAMETOOLONG", "worker"],
      ["writeFileSync", "EIO", "host"],
      // The rename.
      ["renameSync", "ENOTDIR", "worker"],
      ["renameSync", "ENAMETOOLONG", "worker"],
      ["renameSync", "EXDEV", "host"],
      // #1333, R3-1: the table's default. An errno in neither list (EBUSY), an error with no
      // `code` (null), and ENOENT while staging or renaming (the run directory gone under the
      // landing) are the host's. Kills w10 (default-agent table), w09 (no code is the worker's),
      // w08 (EBUSY added to the worker's errnos) and w01 (ENOENT added to them).
      ["lstatSync", "EBUSY", "host"],
      ["lstatSync", null, "host"],
      ["mkdirSync", "EBUSY", "host"],
      ["mkdirSync", null, "host"],
      ["mkdirSync", "ENOENT", "host"],
      ["writeFileSync", "EBUSY", "host"],
      ["writeFileSync", null, "host"],
      ["writeFileSync", "ENOENT", "host"],
      ["renameSync", "EBUSY", "host"],
      ["renameSync", null, "host"],
      ["renameSync", "ENOENT", "host"],
    ] as const)("%s fails %s: the %s's", async (call, errno, whose) => {
      const root = evidenceRoot();
      inject.call = call;
      inject.errno = errno;
      const agent = adapterAgent(adapter, root, STATE);
      const thrown = await thrownBy(agent as ReturnType<typeof realAgent>);
      const { result, checked } = await runWithAgent(adapterAgent(adapter, root, STATE));
      inject.call = undefined;
      if (whose === "worker") {
        expect(thrown).toBeInstanceOf(refusalOf[adapter]);
        expect(thrown).not.toBeInstanceOf(PlanHarnessFault);
        expect(result.outcome).toEqual(FAILED);
      } else {
        expect(thrown).toBeInstanceOf(PlanHarnessFault);
        expect((thrown as InstanceType<typeof PlanHarnessFault>).code).toBe("host-landing-io");
        expect(result.outcome).toEqual(HALT);
      }
      // Either way the raw error never leaves the landing, and nothing lands or stays staged.
      expect(String((thrown as Error).message)).not.toContain("secret-path");
      expect(JSON.stringify(result)).not.toContain("secret-path");
      expect(checked).toEqual([]);
      expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
      expect(landingLeft(root)).toEqual([]);
    });

    it("ENOENT at the disk check is fine: the save lands and the gate is reached", async () => {
      const root = evidenceRoot();
      inject.call = "lstatSync";
      inject.errno = "ENOENT";
      const { result, checked } = await runWithAgent(adapterAgent(adapter, root, STATE));
      inject.call = undefined;
      expect(result.outcome.kind).not.toBe("HARNESS_HALT");
      expect(result.outcome.kind).not.toBe("AGENT_FAILED");
      expect(checked).toEqual(["s1"]);
      expect(readFileSync(join(root, RUN_ID, STATE))).toEqual(SAVED);
    });

    it("no mock: a target under a missing folder whose path is too long for the host is the worker's (R2-3 (a), the verifier's probe)", async () => {
      const root = evidenceRoot();
      const tooLong = [...Array.from({ length: 2400 }, () => "d"), "s1.json"].join("/");
      const thrown = await thrownBy(
        adapterAgent(adapter, root, tooLong) as ReturnType<typeof realAgent>,
      );
      expect(thrown).toBeInstanceOf(refusalOf[adapter]);
      expect(thrown).not.toBeInstanceOf(PlanHarnessFault);
      const { result } = await runWithAgent(adapterAgent(adapter, root, tooLong));
      expect(result.outcome).toEqual(FAILED);
      expect(existsSync(join(root, RUN_ID, "d"))).toBe(false);
    });

    it.each(["EROFS", "EIO", "EACCES"])(
      "R2-2: the second write fails %s and removing the first temporary fails too: still HARNESS_HALT (host-landing-io), never the raw error",
      async (errno) => {
        const root = evidenceRoot();
        inject.call = "writeFileSync";
        inject.errno = errno;
        inject.pass = 1;
        inject.rmErrno = errno;
        const thrown = await thrownBy(
          adapterAgent(adapter, root, STATE, ["other.json"]) as ReturnType<typeof realAgent>,
        );
        expect(thrown).toBeInstanceOf(PlanHarnessFault);
        expect((thrown as InstanceType<typeof PlanHarnessFault>).code).toBe("host-landing-io");
        expect(String((thrown as Error).message)).not.toContain("secret-path");
        // The removal was tried, and failed, before the fault was thrown.
        expect(inject.removals).toBe(1);
        inject.pass = 1;
        const { result, checked } = await runWithAgent(
          adapterAgent(adapter, root, STATE, ["other.json"]),
        );
        inject.call = undefined;
        inject.rmErrno = undefined;
        expect(result.outcome).toEqual(HALT);
        expect(checked).toEqual([]);
        expect(existsSync(join(root, RUN_ID, "other.json"))).toBe(false);
        expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
      },
    );

    it("R2-2: a worker-path failure whose temporary cannot be removed stays the worker's", async () => {
      const root = evidenceRoot();
      inject.call = "writeFileSync";
      inject.errno = "ENAMETOOLONG";
      inject.pass = 1;
      inject.rmErrno = "EIO";
      const thrown = await thrownBy(
        adapterAgent(adapter, root, STATE, ["other.json"]) as ReturnType<typeof realAgent>,
      );
      inject.call = undefined;
      inject.rmErrno = undefined;
      expect(thrown).toBeInstanceOf(refusalOf[adapter]);
      expect(inject.removals).toBe(1);
    });

    it("a failed second rename removes the temporaries not yet renamed (the first save has landed)", async () => {
      const root = evidenceRoot();
      inject.call = "renameSync";
      inject.errno = "EIO";
      inject.pass = 1;
      const thrown = await thrownBy(
        adapterAgent(adapter, root, STATE, ["other.json"]) as ReturnType<typeof realAgent>,
      );
      inject.call = undefined;
      expect(thrown).toBeInstanceOf(PlanHarnessFault);
      expect(landingLeft(root)).toEqual([]);
      expect(readFileSync(join(root, RUN_ID, STATE))).toEqual(SAVED);
      expect(existsSync(join(root, RUN_ID, "other.json"))).toBe(false);
    });

    // #1333, R3-2: R2-2 (best-effort removal) in the rename branch. The rename fails and the
    // removal of its temporary fails too: the rename's errno still decides the class, and the
    // removal's raw error never escapes. Kills w40 (the rename catch removes with a bare
    // `rmSync` loop, so the removal's raw error is thrown).
    it.each([
      ["EIO", "host"],
      ["ENOTDIR", "worker"],
    ] as const)(
      "R3-2: a rename fails %s and removing its temporary fails too: the %s's, never the raw error",
      async (errno, whose) => {
        const root = evidenceRoot();
        inject.call = "renameSync";
        inject.errno = errno;
        inject.rmErrno = "EIO";
        const thrown = await thrownBy(
          adapterAgent(adapter, root, STATE) as ReturnType<typeof realAgent>,
        );
        // The removal was tried, and failed, before the landing threw.
        expect(inject.removals).toBe(1);
        const { result, checked } = await runWithAgent(adapterAgent(adapter, root, STATE));
        inject.call = undefined;
        inject.rmErrno = undefined;
        if (whose === "worker") {
          expect(thrown).toBeInstanceOf(refusalOf[adapter]);
          expect(thrown).not.toBeInstanceOf(PlanHarnessFault);
          expect(result.outcome).toEqual(FAILED);
        } else {
          expect(thrown).toBeInstanceOf(PlanHarnessFault);
          expect((thrown as InstanceType<typeof PlanHarnessFault>).code).toBe("host-landing-io");
          expect(result.outcome).toEqual(HALT);
        }
        expect(String((thrown as Error).message)).not.toContain("secret-path");
        expect(JSON.stringify(result)).not.toContain("secret-path");
        expect(checked).toEqual([]);
        expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
      },
    );

    // #1333, R3-2: removal goes on past a removal that fails. Three writes; the landing fails
    // (at the first rename, or at the third write) and removing the first temporary fails: every
    // later temporary is still removed, so only the first is left. Kills w15 (one `try` around
    // the whole removal loop, which stops at the first removal that fails).
    it.each([
      ["renameSync", 0, 3],
      ["writeFileSync", 2, 2],
    ] as const)(
      "R3-2: %s fails on a three-write landing and removing the first temporary fails: the later ones are still removed",
      async (call, pass, removals) => {
        const root = evidenceRoot();
        inject.call = call;
        inject.errno = "EIO";
        inject.pass = pass;
        inject.rmErrno = "EIO";
        inject.rmFails = 1;
        const thrown = await thrownBy(
          adapterAgent(adapter, root, STATE, ["other.json", "third.json"]) as ReturnType<
            typeof realAgent
          >,
        );
        inject.call = undefined;
        inject.rmErrno = undefined;
        expect(thrown).toBeInstanceOf(PlanHarnessFault);
        expect((thrown as InstanceType<typeof PlanHarnessFault>).code).toBe("host-landing-io");
        expect(inject.removed).toHaveLength(removals);
        expect(new Set(inject.removed).size).toBe(removals);
        // Only the temporary whose removal failed is left; nothing landed.
        expect(landingLeft(root)).toEqual([basename(inject.removed[0] ?? "")]);
        expect(readFileSync(join(root, RUN_ID, STATE), "utf8")).toBe(JSON.stringify({ items: [] }));
        expect(existsSync(join(root, RUN_ID, "other.json"))).toBe(false);
        expect(existsSync(join(root, RUN_ID, "third.json"))).toBe(false);
      },
    );

    // #1333, N1: documents the CURRENT classification; open for a ruling, not a ruled behaviour.
    // The run directory itself (`<evidenceRoot>/<runId>`) is a regular file, so the write fails
    // ENOTDIR at the first component. The worker's path did not cause it, yet the landing
    // records it as the worker's (AGENT_FAILED), by the letter of the errno table. If a ruling
    // makes a first-component worker errno the host's, this test changes with that ruling.
    it("N1 (current behaviour, open for a ruling): the run directory replaced by a file gives ENOTDIR at the first component and ends AGENT_FAILED", async () => {
      const root = evidenceRoot();
      rmSync(join(root, RUN_ID), { recursive: true, force: true });
      writeFileSync(join(root, RUN_ID), "not a directory");
      const thrown = await thrownBy(
        adapterAgent(adapter, root, STATE) as ReturnType<typeof realAgent>,
      );
      expect(thrown).toBeInstanceOf(refusalOf[adapter]);
      expect(thrown).not.toBeInstanceOf(PlanHarnessFault);
      const { result, checked } = await runWithAgent(adapterAgent(adapter, root, STATE));
      expect(result.outcome).toEqual(FAILED);
      expect(checked).toEqual([]);
      expect(readFileSync(join(root, RUN_ID), "utf8")).toBe("not a directory");
    });
  },
);

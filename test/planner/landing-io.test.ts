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
  call: undefined as undefined | "mkdirSync" | "writeFileSync" | "renameSync",
  errno: "EIO",
  /** Landing calls of `call` that pass before the injected one fails. */
  pass: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const fail = (call: string, path: unknown) => {
    if (inject.call !== call) return;
    if (call !== "mkdirSync" && !basename(String(path)).startsWith(".myco-landing-")) return;
    if (inject.pass > 0) {
      inject.pass -= 1;
      return;
    }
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
  const patched = { mkdirSync: mkdir, writeFileSync: write, renameSync: rename };
  return { ...real, ...patched, default: { ...real, ...patched } };
});

const { HOST_LANDING_IO, RealAgentRefused, realAgent } = await import(
  "../../src/planner/real-agent.ts"
);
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
    // A failed write removes its temporaries (`landWrites`); a failed rename leaves its own.
    if (call !== "renameSync") expect(landingLeft(root)).toEqual([]);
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

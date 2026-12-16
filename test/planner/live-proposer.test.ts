/**
 * Track V slice 6 (#1224): `myco plan propose`, the live prompt-to-DAG proposer.
 *
 * The live model is `LiveProposer` over the text-only Messages client
 * (`src/baseline/plan-text-model.ts`), its key read from `--secrets-file`. Here the client's
 * transport is a scripted stand-in for count_tokens and messages, handed in through the
 * command's test seam. No live call and no network: the global `fetch` is stubbed to throw and
 * is checked never to have been called. `ANTHROPIC_API_KEY` is set in the environment to a
 * second dummy, so any read of it shows up in the requests.
 *
 * Assertions are about exit codes, the bytes of `--out` and stdout, the requests made, what
 * is absent (the key, the secrets path), and filesystem state.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPlanTextModel,
  PLAN_TEXT_MAX_CALL_MICROS,
  PLAN_TEXT_MAX_INPUT,
  PLAN_TEXT_MAX_OUTPUT,
} from "../../src/baseline/plan-text-model.ts";
import { SONNET } from "../../src/baseline/planner.ts";
import { readSecretFromFile } from "../../src/baseline/secret-file.ts";
import { createGate } from "../../src/gate/gate.ts";
import {
  PLAN_PROPOSE_USAGE,
  PLAN_RUN_EXIT,
  PROPOSE_RESULT_SCHEMA,
  planRunMain,
} from "../../src/planner/cli.ts";
import { parsePlan, validatePlan } from "../../src/planner/plan.ts";
import { RECORDING_SCHEMA, RecordedProposer } from "../../src/planner/propose.ts";
import { sealReferences } from "../../src/planner/seal.ts";
import { tempDir } from "../helpers/tmp.ts";

// Every key read, gate build and seal goes through these spies; each wraps the real function.
vi.mock("../../src/baseline/secret-file.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/baseline/secret-file.ts")>();
  return { ...real, readSecretFromFile: vi.fn(real.readSecretFromFile) };
});
vi.mock("../../src/gate/gate.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/gate/gate.ts")>();
  return { ...real, createGate: vi.fn(real.createGate) };
});
vi.mock("../../src/planner/seal.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/planner/seal.ts")>();
  return { ...real, sealReferences: vi.fn(real.sealReferences) };
});

const network = vi.fn(() => {
  throw new Error("network access in a live-proposer test");
});
vi.stubGlobal("fetch", network);
const savedEnvKey = process.env.ANTHROPIC_API_KEY;
process.env.ANTHROPIC_API_KEY = "dummy-env-key";
process.env.MYCO_PLANNER_SEAL_STORE = tempDir("myco-propose-seals-");

afterAll(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  if (savedEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedEnvKey;
});

const REPO = join(import.meta.dirname, "..", "..");
const EXAMPLES = join(REPO, "examples", "planner");
const FILE_KEY = "dummy-file-key";
const GOAL = "Put milk, eggs and bread on the shopping list, milk first.";
const PLAN_TEXT = readFileSync(join(EXAMPLES, "plan.json"), "utf8");
/** One canned messages call: 1500 input and 300 output tokens at 2 and 10 µ$. */
const CALL_MICROS = 1500 * 2 + 300 * 10;

const readKey = vi.mocked(readSecretFromFile);
const gateBuilt = vi.mocked(createGate);
const sealed = vi.mocked(sealReferences);
beforeEach(() => {
  readKey.mockClear();
  gateBuilt.mockClear();
  sealed.mockClear();
});

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly redirect: RequestInit["redirect"];
}

interface TransportOptions {
  /** The count_tokens answer body; default `{ input_tokens: 1500 }`. */
  readonly counted?: Record<string, unknown>;
  /** The text of the error a `"throw"` answer raises. */
  readonly thrown?: string;
}

type Answer = Response | (() => Response) | "throw";

/** A messages answer with the given text, stop reason and usage. */
function reply(
  text: string,
  options: { stop?: string; usage?: Record<string, unknown> } = {},
): Response {
  return Response.json({
    content: [{ type: "text", text }],
    stop_reason: options.stop ?? "end_turn",
    usage: options.usage ?? { input_tokens: 1500, output_tokens: 300 },
  });
}

/** A scripted transport: count_tokens answers 1500, each messages call the next answer. */
function transport(answers: Answer[], options: TransportOptions = {}) {
  const sent: Sent[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    sent.push({
      url: target,
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
      redirect: init?.redirect,
    });
    if (target.endsWith("/count_tokens"))
      return Response.json(options.counted ?? { input_tokens: 1500 });
    const next = answers.shift();
    if (next === undefined) throw new Error("no scripted answer left");
    if (next === "throw") throw new Error(options.thrown ?? `socket closed for ${FILE_KEY}`);
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  const messages = () => sent.filter((s) => !s.url.endsWith("/count_tokens"));
  return { request, sent, messages };
}

function secretsFile(text = `ANTHROPIC_API_KEY=${FILE_KEY}\n`): string {
  const path = join(tempDir("myco-propose-secrets-"), "anthropic.env");
  writeFileSync(path, text);
  return path;
}

function outPath(): string {
  return join(tempDir("myco-propose-out-"), "recording.json");
}

interface ProposeArgs {
  goal?: string;
  out?: string;
  secrets?: string;
  cap?: string;
}

function argv(a: ProposeArgs = {}): string[] {
  return [
    "propose",
    "--goal",
    a.goal ?? GOAL,
    "--out",
    a.out ?? outPath(),
    "--model",
    SONNET,
    "--secrets-file",
    a.secrets ?? secretsFile(),
    "--spend-cap-usd",
    a.cap ?? "1",
  ];
}

async function propose(args: string[], answers: Answer[] = [], options: TransportOptions = {}) {
  const t = transport(answers, options);
  let out = "";
  let err = "";
  const code = await planRunMain(
    args,
    { out: (s) => (out += s), err: (s) => (err += s) },
    {},
    undefined,
    { client: (key) => createPlanTextModel(key, t.request) },
  );
  const doc = out === "" ? null : (JSON.parse(out) as Record<string, unknown>);
  return { code, out, err, doc, ...t };
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1] as string;

describe("myco plan propose: a reply becomes a recording", () => {
  it("a valid reply is written raw and runs ALL_VERIFIED through plan run --recorded", async () => {
    const args = argv();
    const out = flag(args, "--out");
    const r = await propose(args, [reply(PLAN_TEXT)]);
    expect(r.code).toBe(0);
    expect(r.doc).toEqual({
      schema: PROPOSE_RESULT_SCHEMA,
      exit: { code: 0, name: "PROPOSED" },
      refusal: null,
      steps: 3,
      spend: { capMicros: 1_000_000, spentMicros: CALL_MICROS },
    });
    const text = readFileSync(out, "utf8");
    const recording = JSON.parse(text);
    expect(Object.keys(recording)).toEqual(["schema", "goal", "response"]);
    expect(recording).toEqual({ schema: RECORDING_SCHEMA, goal: GOAL, response: PLAN_TEXT });
    expect(recording.response).toBe(PLAN_TEXT); // byte for byte, its own whitespace kept
    expect(() => RecordedProposer.fromFile(out)).not.toThrow();

    let runOut = "";
    const trace = join(tempDir("myco-propose-trace-"), "trace.json");
    const code = await planRunMain(
      [
        "run",
        "--recorded",
        out,
        "--goal",
        GOAL,
        "--agent",
        `scripted:${join(EXAMPLES, "agent.json")}`,
        "--approve-all",
        "--evidence-root",
        tempDir("myco-propose-evidence-"),
        "--run",
        "example",
        "--trace",
        trace,
      ],
      { out: (s) => (runOut += s), err: () => {} },
    );
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(JSON.parse(runOut)).toMatchObject({
      source: "recorded-proposer",
      outcome: { kind: "ALL_VERIFIED" },
      verified: ["milk", "bread", "eggs"],
    });
    // The spies are wired: the run built the gate and sealed; propose (above) did neither.
    expect(gateBuilt).toHaveBeenCalled();
    expect(sealed).toHaveBeenCalled();
  });

  it("a cyclic plan is refused PLAN_INVALID-class with its typed code (exit 7), recording kept", async () => {
    const plan = JSON.parse(PLAN_TEXT);
    plan.steps[0].dependsOn = ["eggs"];
    const text = JSON.stringify(plan);
    const parsed = parsePlan(text);
    if (!parsed.ok) throw new Error("the cyclic fixture must parse");
    const valid = validatePlan(parsed.plan);
    if (valid.ok) throw new Error("the cyclic fixture must not validate");
    const args = argv();
    const r = await propose(args, [reply(text)]);
    expect(r.code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
    expect(r.doc).toMatchObject({
      exit: { code: 7, name: "PLAN_INVALID" },
      refusal: { stage: "validate", code: valid.code },
      steps: null,
    });
    expect(valid.code).toBe("DEPENDENCY_CYCLE");
    expect(JSON.parse(readFileSync(flag(args, "--out"), "utf8")).response).toBe(text);
  });

  it("a reply that is not JSON, or has an unknown field, is refused at parse (exit 7)", async () => {
    const plan = JSON.parse(PLAN_TEXT);
    plan.steps[1].note = "extra";
    for (const text of [`Sure! ${PLAN_TEXT}`, JSON.stringify(plan)]) {
      const parsed = parsePlan(text);
      if (parsed.ok) throw new Error("the fixture must not parse");
      const args = argv();
      const r = await propose(args, [reply(text)]);
      expect(r.code, text).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
      expect(r.doc, text).toMatchObject({ refusal: { stage: "parse", code: parsed.code } });
      expect(JSON.parse(readFileSync(flag(args, "--out"), "utf8")).response).toBe(text);
    }
  });

  it("the goal reaches the model verbatim", async () => {
    const goal = "Do {{SCHEMA}} then X";
    const r = await propose(argv({ goal }), [reply(PLAN_TEXT)]);
    expect(r.code).toBe(0);
    for (const sent of r.sent) {
      const content = (sent.body.messages as { content: { text: string }[] }[])[0]?.content;
      expect(content?.[0]?.text).toContain(goal);
    }
    expect(r.sent).toHaveLength(2);
  });
});

describe("myco plan propose: the key", () => {
  it("the key comes only from --secrets-file", async () => {
    const r = await propose(argv(), [reply(PLAN_TEXT)]);
    expect(r.code).toBe(0);
    expect(r.sent.map((s) => s.url)).toEqual([
      "https://api.anthropic.com/v1/messages/count_tokens",
      "https://api.anthropic.com/v1/messages",
    ]);
    for (const sent of r.sent) {
      expect(sent.headers["x-api-key"]).toBe(FILE_KEY);
      expect(JSON.stringify(sent)).not.toContain("dummy-env-key");
    }
    const [, messages] = r.sent;
    expect(messages?.body).toMatchObject({ model: SONNET, max_tokens: PLAN_TEXT_MAX_OUTPUT });
    expect(readKey).toHaveBeenCalledTimes(1);
  });

  it("an unreadable secrets file exits 3 with zero requests, even with a key in env", async () => {
    const dir = tempDir("myco-propose-badsecrets-");
    const cases = [
      join(dir, "missing.env"),
      dir,
      secretsFile("OTHER_KEY=dummy-other\nANTHROPIC_API_KEY=\n"),
    ];
    for (const secrets of cases) {
      const args = argv({ secrets });
      const r = await propose(args, [reply(PLAN_TEXT)]);
      expect(r.code, secrets).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toBe(
        `myco plan propose: the secrets file could not be read, or holds no ANTHROPIC_API_KEY\n${PLAN_PROPOSE_USAGE}`,
      );
      expect(r.err).not.toContain(secrets);
      expect(r.err).not.toContain("dummy");
      expect(r.out).toBe("");
      expect(r.sent).toEqual([]);
      expect(existsSync(flag(args, "--out"))).toBe(false);
    }
  });

  it("the key never leaks", async () => {
    const secrets = secretsFile();
    const echo = `bad request: x-api-key: ${FILE_KEY}\nkey was ${FILE_KEY}`;
    const leaking = [
      () =>
        Response.json({ error: { type: "invalid_request_error", message: echo } }, { status: 400 }),
      () => reply(`{"schema":"myco.planner.plan/1","steps":[],"k":"${FILE_KEY}"}`),
    ];
    const errs: string[] = [];
    for (const answer of leaking) {
      const args = argv({ secrets });
      const r = await propose(args, [answer]);
      expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc).toMatchObject({ refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" } });
      for (const text of [r.out, r.err]) {
        expect(text).not.toContain(FILE_KEY);
        expect(text).not.toContain(secrets);
      }
      expect(existsSync(flag(args, "--out"))).toBe(false);
      errs.push(r.err);
    }
    // The 400's scrubbed diagnosis is still reported: its type, with the key redacted.
    expect(errs[0]).toContain(
      "PROPOSAL_MODEL_FAILED: HTTP 400 (invalid_request_error): bad request",
    );
    expect(errs[0]).toContain("[redacted");
    expect(errs[1]).toContain("the reply quotes the key; it is dropped");
  });

  it("a transport error quoting the key and the secrets path reports neither", async () => {
    const secrets = secretsFile();
    const thrown = `socket closed for ${FILE_KEY} (read from ${secrets})`;
    const args = argv({ secrets });
    const r = await propose(args, ["throw"], { thrown });
    expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
    expect(r.doc).toMatchObject({
      refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" },
      spend: { spentMicros: PLAN_TEXT_MAX_CALL_MICROS },
    });
    expect(r.messages()).toHaveLength(1);
    for (const text of [r.out, r.err]) {
      expect(text).not.toContain(FILE_KEY);
      expect(text).not.toContain(secrets);
      expect(text).not.toContain("socket closed");
    }
    expect(r.err).toContain("myco plan propose: PROPOSAL_MODEL_FAILED: transport failure\n");
    expect(existsSync(flag(args, "--out"))).toBe(false);
  });

  it("a provider error type off the allowlist is reported as unknown, never raw", async () => {
    const secrets = secretsFile();
    const rawType = `leaked_${FILE_KEY}_error`;
    for (const status of [400, 429, 500, 529]) {
      const args = argv({ secrets });
      const answer = Response.json(
        { error: { type: rawType, message: `type ${rawType} for key ${FILE_KEY}` } },
        { status },
      );
      const r = await propose(args, [answer]);
      expect(r.code, String(status)).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc, String(status)).toMatchObject({
        refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" },
        spend: { spentMicros: PLAN_TEXT_MAX_CALL_MICROS },
      });
      for (const text of [r.out, r.err]) {
        expect(text, String(status)).not.toContain(rawType);
        expect(text, String(status)).not.toContain(FILE_KEY);
        expect(text, String(status)).not.toContain(secrets);
      }
      expect(r.err, String(status)).toContain(
        `myco plan propose: PROPOSAL_MODEL_FAILED: HTTP ${status} (unknown error type)`,
      );
      expect(r.messages()).toHaveLength(1);
      expect(existsSync(flag(args, "--out"))).toBe(false);
    }
  });

  it("every request is made with redirect: error", async () => {
    const ok = await propose(argv(), [reply(PLAN_TEXT)]);
    expect(ok.code).toBe(0);
    const failed = await propose(argv(), [
      Response.json({ error: { type: "api_error", message: "boom" } }, { status: 500 }),
    ]);
    expect(failed.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
    for (const r of [ok, failed]) {
      expect(r.sent.map((s) => s.url)).toEqual([
        "https://api.anthropic.com/v1/messages/count_tokens",
        "https://api.anthropic.com/v1/messages",
      ]);
      for (const sent of r.sent) expect(sent.redirect, sent.url).toBe("error");
    }
  });
});

describe("myco plan propose: spend and model failures", () => {
  it("a cap below one reservation makes no call", async () => {
    expect(PLAN_TEXT_MAX_CALL_MICROS).toBe(30_480);
    for (const cap of ["0.000001", "0.030479"]) {
      const args = argv({ cap });
      const r = await propose(args, [reply(PLAN_TEXT)]);
      expect(r.code, cap).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc, cap).toEqual({
        schema: PROPOSE_RESULT_SCHEMA,
        exit: { code: 10, name: "PROPOSAL_REFUSED" },
        refusal: { stage: "propose", code: "PROPOSAL_SPEND_CAP" },
        steps: null,
        spend: { capMicros: Math.round(Number(cap) * 1_000_000), spentMicros: 0 },
      });
      expect(r.sent).toEqual([]);
      expect(existsSync(flag(args, "--out"))).toBe(false);
    }
    // Exactly one reservation is enough.
    const r = await propose(argv({ cap: "0.03048" }), [reply(PLAN_TEXT)]);
    expect(r.code).toBe(0);
  });

  it("a count_tokens answer over the input cap makes no messages call", async () => {
    const over = [PLAN_TEXT_MAX_INPUT - 1_000 + 1, PLAN_TEXT_MAX_INPUT, 1_000_000];
    for (const input_tokens of over) {
      const args = argv();
      const r = await propose(args, [reply(PLAN_TEXT)], { counted: { input_tokens } });
      expect(r.code, String(input_tokens)).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc, String(input_tokens)).toMatchObject({
        exit: { code: 10, name: "PROPOSAL_REFUSED" },
        refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" },
        steps: null,
      });
      expect(r.err).toContain(
        "myco plan propose: PROPOSAL_MODEL_FAILED: the prompt's token count is missing or over the cap\n",
      );
      expect(r.sent.map((s) => s.url)).toEqual([
        "https://api.anthropic.com/v1/messages/count_tokens",
      ]);
      expect(r.messages()).toHaveLength(0);
      expect(existsSync(flag(args, "--out"))).toBe(false);
    }
    // The cap itself is allowed: the bound is the check, not a refusal of every count.
    const atCap = await propose(argv(), [reply(PLAN_TEXT)], {
      counted: { input_tokens: PLAN_TEXT_MAX_INPUT - 1_000 },
    });
    expect(atCap.code).toBe(0);
    expect(atCap.messages()).toHaveLength(1);
  });

  it("a count_tokens answer of 0, or with no count, makes no messages call", async () => {
    const counts: Record<string, unknown>[] = [
      { input_tokens: 0 },
      {},
      { input_tokens: null },
      { input_tokens: "1500" },
    ];
    for (const counted of counts) {
      const label = JSON.stringify(counted);
      const args = argv();
      const r = await propose(args, [reply(PLAN_TEXT)], { counted });
      expect(r.code, label).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc, label).toMatchObject({
        exit: { code: 10, name: "PROPOSAL_REFUSED" },
        refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" },
        steps: null,
      });
      expect(r.err, label).toContain(
        "myco plan propose: PROPOSAL_MODEL_FAILED: the prompt's token count is missing or over the cap\n",
      );
      expect(r.sent, label).toHaveLength(1);
      expect(r.messages(), label).toHaveLength(0);
      expect(existsSync(flag(args, "--out"))).toBe(false);
    }
  });

  it("a provider failure is not retried and never falls back", async () => {
    const answers: Answer[] = [
      Response.json({ error: { type: "api_error", message: "boom" } }, { status: 500 }),
      "throw",
    ];
    for (const answer of answers) {
      const args = argv();
      const r = await propose(args, [answer, reply(PLAN_TEXT), reply(PLAN_TEXT)]);
      expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc).toMatchObject({
        refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" },
        spend: { spentMicros: PLAN_TEXT_MAX_CALL_MICROS },
      });
      expect(r.messages()).toHaveLength(1);
      expect(existsSync(flag(args, "--out"))).toBe(false);
    }
    expect(network).not.toHaveBeenCalled();
  });

  it("a reply cut at max_tokens is refused, not parsed", async () => {
    const args = argv();
    const usage = { input_tokens: 1500, output_tokens: PLAN_TEXT_MAX_OUTPUT };
    const r = await propose(args, [reply(PLAN_TEXT, { stop: "max_tokens", usage })]);
    expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
    expect(r.doc).toMatchObject({
      refusal: { stage: "propose", code: "PROPOSAL_MODEL_FAILED" },
      spend: { spentMicros: 1500 * 2 + PLAN_TEXT_MAX_OUTPUT * 10 },
    });
    expect(r.err).toContain(
      `PROPOSAL_MODEL_FAILED: the reply was truncated at max_tokens=${PLAN_TEXT_MAX_OUTPUT}`,
    );
    expect(existsSync(flag(args, "--out"))).toBe(false);
  });

  it("a usage without a cost books the full reservation", async () => {
    for (const usage of [{}, { input_tokens: 1500 }, { input_tokens: 1500, output_tokens: -1 }]) {
      const r = await propose(argv(), [reply(PLAN_TEXT, { usage })]);
      expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
      expect(r.doc).toMatchObject({
        refusal: { code: "PROPOSAL_MODEL_FAILED" },
        spend: { spentMicros: PLAN_TEXT_MAX_CALL_MICROS },
      });
      expect(r.messages()).toHaveLength(1);
    }
  });
});

describe("myco plan propose: --out and side effects", () => {
  it("--out is never overwritten", async () => {
    const dir = tempDir("myco-propose-existing-");
    const file = join(dir, "file.json");
    writeFileSync(file, "keep me");
    const folder = join(dir, "folder");
    mkdirSync(folder);
    const link = join(dir, "link.json");
    symlinkSync(file, link);
    const dangling = join(dir, "dangling.json");
    symlinkSync(join(dir, "nowhere.json"), dangling);
    for (const out of [file, folder, link, dangling]) {
      const r = await propose(argv({ out }), [reply(PLAN_TEXT)]);
      expect(r.code, out).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toContain("--out already exists; it is never overwritten");
      expect(r.sent).toEqual([]);
    }
    expect(readFileSync(file, "utf8")).toBe("keep me");
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(readdirSync(folder)).toEqual([]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(file);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "nowhere.json"))).toBe(false);

    // A file that appears at --out while the call is in flight is not overwritten either.
    const racy = join(dir, "racy.json");
    const r = await propose(argv({ out: racy }), [
      () => {
        writeFileSync(racy, "written by someone else");
        return reply(PLAN_TEXT);
      },
    ]);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain("--out could not be created (it is never overwritten)");
    expect(r.out).toBe("");
    expect(readFileSync(racy, "utf8")).toBe("written by someone else");
  });

  it("propose registers, approves, seals and runs nothing", async () => {
    const emptyStore = tempDir("myco-propose-seals-empty-");
    const prevStore = process.env.MYCO_PLANNER_SEAL_STORE;
    process.env.MYCO_PLANNER_SEAL_STORE = emptyStore;
    try {
      const root = tmpdir();
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const p = join(dir, e.name);
          return e.isDirectory() ? [relative(root, p), ...walk(p)] : [relative(root, p)];
        });
      const args = argv();
      const before = new Set(walk(root));
      const r = await propose(args, [reply(PLAN_TEXT)]);
      expect(r.code).toBe(0);
      const added = walk(root).filter((p) => !before.has(p));
      expect(added).toEqual([relative(root, flag(args, "--out"))]);
      expect(gateBuilt).not.toHaveBeenCalled();
      expect(sealed).not.toHaveBeenCalled();
      expect(readdirSync(emptyStore)).toEqual([]);
    } finally {
      process.env.MYCO_PLANNER_SEAL_STORE = prevStore;
    }
  });

  it("flag errors exit 3 before the key is read", async () => {
    const base = argv();
    const without = (name: string) => {
      const i = base.indexOf(name);
      return [...base.slice(0, i), ...base.slice(i + 2)];
    };
    const swap = (name: string, value: string) =>
      base.map((a, i) => (base[i - 1] === name ? value : a));
    const cases: [string[], string][] = [
      [without("--goal"), "--goal is required"],
      [swap("--goal", ""), "--goal needs a value"],
      [swap("--goal", "   "), "--goal must not be blank"],
      [without("--out"), "--out is required"],
      [without("--secrets-file"), "--secrets-file is required"],
      [without("--spend-cap-usd"), "--spend-cap-usd is required"],
      [swap("--model", "claude-opus-5-5"), "propose calls only the baseline planner's model"],
      [swap("--spend-cap-usd", "0"), "--spend-cap-usd must be a positive dollar amount"],
      [swap("--spend-cap-usd", "1e2"), "--spend-cap-usd must be a positive dollar amount"],
      [swap("--spend-cap-usd", "[1]"), "--spend-cap-usd must be a positive dollar amount"],
      [[...base, "--goal", "again"], "--goal given twice"],
      [[...base, "--approve-all"], "--approve-all goes only with myco plan run"],
      [[...base, "--live"], "--live goes only with myco plan run"],
      [[...base, "--plan", join(EXAMPLES, "plan.json")], "--plan goes only with myco plan run"],
      [[...base, "--evidence-root", tmpdir()], "--evidence-root goes only with myco plan run"],
      [[...base, "--bogus"], "an unknown option or argument was given"],
    ];
    for (const [args, message] of cases) {
      const r = await propose(args, [reply(PLAN_TEXT)]);
      expect(r.code, args.join(" ")).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err, args.join(" ")).toContain(`myco plan propose: ${message}`);
      expect(r.err).toContain(PLAN_PROPOSE_USAGE);
      expect(r.out).toBe("");
      expect(r.sent).toEqual([]);
    }
    expect(readKey).not.toHaveBeenCalled();
    expect(existsSync(flag(base, "--out"))).toBe(false);
  });

  it("the real entry: propose with a missing secrets file exits 3 and writes nothing", () => {
    const home = tempDir("myco-propose-home-");
    const out = join(home, "recording.json");
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(REPO, "scripts", "myco-plan.ts"),
        "propose",
        "--goal",
        GOAL,
        "--out",
        out,
        "--model",
        SONNET,
        "--secrets-file",
        join(home, "no-secrets", "anthropic.env"),
        // Below one reservation: an entry that took the env key would stop here (exit 10)
        // without a request, so no mutant of this test can reach the network.
        "--spend-cap-usd",
        "0.000001",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env.PATH ?? "", HOME: home, ANTHROPIC_API_KEY: "dummy-env-key" },
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(PLAN_RUN_EXIT.USAGE);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe(
      `myco plan propose: the secrets file could not be read, or holds no ANTHROPIC_API_KEY\n${PLAN_PROPOSE_USAGE}`,
    );
    expect(existsSync(out)).toBe(false);
  }, 30_000);
});

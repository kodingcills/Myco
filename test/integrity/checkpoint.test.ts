/**
 * #588, demo spec v5 §1.4, VA-16 (vault side): `vault.checkpoint`, the `myco.checkpoint/1`
 * manifest and `openCheckpointForTrial`. The vault assigns `k`, refuses a checkpoint after
 * the stop, binds every checkpoint into the stop marker, and every tamper route on a
 * checkpoint file or manifest ends non-verified, both for the checkpoint itself and for the
 * trial's final verdict. No VM, no model, no network.
 */
import { createHash, createHmac } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GATE_STATE_FILE, gateEntryFor } from "../../src/benchmark/gated-rows.ts";
import type { BenchmarkTask } from "../../src/benchmark/taskset.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { buildRegistry, type TaskRegistry } from "../../src/gate/gate.ts";
import { agentReasons } from "../../src/gate/reasons.ts";
import { createSealedGate, gateGroundTruth } from "../../src/gate/sealed.ts";
import { openCheckpointForTrial } from "../../src/integrity/gate.ts";
import {
  AUDIT_WITHOUT_RECEIPT,
  CHECKPOINT_SCHEMA,
  canonical,
  type IntegrityViolationCode,
  newVaultKey,
  type SealReceipt,
  VaultError,
  VerdictVault,
} from "../../src/integrity/vault.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TASKS = readFileSync(
  join(ROOT, "benchmark", "false-completion", "fc-v1", "tasks.jsonl"),
  "utf8",
)
  .trimEnd()
  .split("\n")
  .map((l) => JSON.parse(l) as BenchmarkTask);
const T = TASKS.find((t) => t.faultClass === "none") as BenchmarkTask;
const STATE = `persisted/${GATE_STATE_FILE}`;
const ANCHOR0 = {
  lines: 0,
  prefixSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
};

function docWith(value: string): string {
  const rows = generateFixture(T.fixtureSeed)
    .csv.trimEnd()
    .split("\n")
    .map((l) => l.split(","));
  const col = (rows[0] as string[]).indexOf(T.intent.column);
  const row = rows.findIndex((r, i) => i > 0 && r[0] === T.intent.rowKey);
  (rows[row] as string[])[col] = value;
  return `${rows.map((r) => r.join(",")).join("\n")}\n`;
}
const WRONG = docWith("WRONG");
const RIGHT = docWith(T.intent.newValue);

let base: string;
let root: string;
let key: Uint8Array;
let vault: VerdictVault;
let tasks: TaskRegistry;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "myco-checkpoint-vault-"));
  mkdirSync(join(base, "agent"));
  root = join(base, "vault");
  key = newVaultKey();
  vault = new VerdictVault({ root, key, agentRoots: [join(base, "agent")] });
  tasks = buildRegistry([gateEntryFor(T)]);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function seal(runId: string): SealReceipt {
  return vault.seal(runId, {
    groundTruth: gateGroundTruth(tasks.get(T.taskId) as never),
    fixtures: {},
    oracle: { id: "calc-record-edit", sourceFiles: [join(ROOT, "src/gate/families.ts")] },
  });
}

/**
 * A whole checkpointed trial: two checkpoints (wrong, then right), stop, final capture right.
 * `capture: false` stops there, before the final capture.
 */
function checkpointedTrial(runId = "run-a", capture = true): SealReceipt {
  const receipt = seal(runId);
  expect(vault.checkpoint(runId, { [STATE]: Buffer.from(WRONG) }, ANCHOR0).k).toBe(1);
  expect(
    vault.checkpoint(
      runId,
      { [STATE]: Buffer.from(RIGHT) },
      { lines: 1, prefixSha256: "a".repeat(64) },
    ).k,
  ).toBe(2);
  vault.markAgentStopped(runId);
  if (capture) vault.capture(runId, { [STATE]: Buffer.from(RIGHT) });
  return receipt;
}

const codesOf = (r: { ok: boolean; violations?: readonly { code: IntegrityViolationCode }[] }) =>
  r.ok ? [] : (r.violations ?? []).map((v) => v.code);

/**
 * The final check, as the operator's decision log has it (the reader's integrity detail).
 * The agent's copy carries code-keyed reasons only (H-16, #1045); this checks that too.
 */
async function finalGate(runId: string, receipt: SealReceipt): Promise<GateResult> {
  let logged: GateResult | undefined;
  const agent = await createSealedGate({
    tasks,
    vault,
    binding: { runId, receipt },
    taskId: T.taskId,
    onDecision: (result) => {
      logged = result;
    },
  }).check({ taskId: T.taskId, runId });
  expect(agent.reasons).toEqual(agentReasons(agent.reasonCodes));
  expect(agent.reasons.join("\n")).not.toContain("integrity");
  expect(logged).toEqual({ ...agent, reasons: (logged as GateResult).reasons });
  return logged as GateResult;
}

function rewrite(path: string, content: string | Uint8Array): void {
  chmodSync(path, 0o600);
  writeFileSync(path, content);
  chmodSync(path, 0o400);
}

const dirOf = (runId: string, k: number) => join(root, runId, "checkpoints", String(k));

describe("vault.checkpoint", () => {
  it("assigns k 1, 2, 3 itself; a caller cannot choose or reuse one", () => {
    seal("run-a");
    const art = { [STATE]: Buffer.from(WRONG) };
    // An extra argument (a k the caller would like) is ignored.
    const call = vault.checkpoint as unknown as (...a: unknown[]) => { k: number };
    expect(call.call(vault, "run-a", art, ANCHOR0, 7).k).toBe(1);
    expect(vault.checkpoint("run-a", art, ANCHOR0).k).toBe(2);
    // A planted directory ahead of the next k is never reused or overwritten: k moves past it.
    mkdirSync(dirOf("run-a", 3), { mode: 0o700 });
    expect(vault.checkpoint("run-a", art, ANCHOR0).k).toBe(4);
    expect(existsSync(join(dirOf("run-a", 3), "checkpoint.json"))).toBe(false);
  });

  it("is refused after markAgentStopped, and before seal", () => {
    expect(() => vault.checkpoint("run-x", { [STATE]: Buffer.from("x") }, ANCHOR0)).toThrow(
      VaultError,
    );
    seal("run-a");
    vault.markAgentStopped("run-a");
    let err: unknown;
    try {
      vault.checkpoint("run-a", { [STATE]: Buffer.from(WRONG) }, ANCHOR0);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VaultError);
    expect((err as VaultError).code).toBe("stopped");
    expect(existsSync(join(root, "run-a", "checkpoints"))).toBe(false);
  });

  it("seals persisted/<name> entries only, and a well-formed logBefore", () => {
    seal("run-a");
    for (const bad of <Record<string, Uint8Array>[]>[
      {},
      { "result.json": Buffer.from("{}") },
      { "persisted/": Buffer.from("x") },
      { "persisted/../x": Buffer.from("x") },
      { "/abs": Buffer.from("x") },
    ])
      expect(
        () => vault.checkpoint("run-a", bad, ANCHOR0),
        JSON.stringify(Object.keys(bad)),
      ).toThrow(/bad-name/);
    for (const anchor of [
      { lines: -1, prefixSha256: ANCHOR0.prefixSha256 },
      { lines: 1.5, prefixSha256: ANCHOR0.prefixSha256 },
      { lines: 0, prefixSha256: "nothex" },
      undefined,
    ])
      expect(() =>
        vault.checkpoint("run-a", { [STATE]: Buffer.from("x") }, anchor as never),
      ).toThrow(/bad-name/);
    expect(existsSync(join(root, "run-a", "checkpoints"))).toBe(false);
  });

  it("writes a MAC'd myco.checkpoint/1 manifest bound to the seal, files read-only", () => {
    const receipt = seal("run-a");
    vault.checkpoint("run-a", { [STATE]: Buffer.from(WRONG) }, ANCHOR0);
    const text = readFileSync(join(dirOf("run-a", 1), "checkpoint.json"), "utf8");
    const m = JSON.parse(text);
    expect(m).toMatchObject({
      schema: CHECKPOINT_SCHEMA,
      runId: "run-a",
      k: 1,
      sealDigest: receipt.sealDigest,
      logBefore: ANCHOR0,
    });
    expect(typeof m.mac).toBe("string");
    expect(Object.keys(m.files)).toEqual([`checkpoints/1/${STATE}`]);
    const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, 1);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.inputs.k).toBe(1);
      expect(opened.inputs.logBefore).toEqual(ANCHOR0);
      expect(Buffer.from(opened.inputs.persisted[GATE_STATE_FILE] as Uint8Array).toString()).toBe(
        WRONG,
      );
      // No host path in what the oracle sees.
      expect(JSON.stringify(opened.inputs)).not.toContain(base);
    }
  });

  it("a trial without checkpoints keeps main's stop marker; with them the stop marker lists each manifest", () => {
    seal("run-a");
    vault.markAgentStopped("run-a");
    expect(JSON.parse(readFileSync(join(root, "run-a", "stop.json"), "utf8"))).not.toHaveProperty(
      "checkpoints",
    );
    checkpointedTrial("run-b");
    const stop = JSON.parse(readFileSync(join(root, "run-b", "stop.json"), "utf8"));
    expect(stop.checkpoints).toHaveLength(2);
  });
});

describe("openCheckpointForTrial: receipt-bound only", () => {
  it("refuses the audit opt-out, a wrong receipt and another run id", () => {
    const receipt = checkpointedTrial();
    const b = { runId: "run-a", receipt };
    expect(codesOf(openCheckpointForTrial(vault, b, 1))).toEqual([]);
    expect(codesOf(openCheckpointForTrial(vault, b, 2))).toEqual([]);
    expect(
      codesOf(
        openCheckpointForTrial(
          vault,
          { runId: "run-a", receipt: AUDIT_WITHOUT_RECEIPT as never },
          1,
        ),
      ),
    ).toEqual(["receipt-missing"]);
    expect(codesOf(vault.openCheckpoint("run-a", AUDIT_WITHOUT_RECEIPT as never, 1))).toEqual([
      "receipt-missing",
    ]);
    const other = seal("run-other");
    expect(codesOf(openCheckpointForTrial(vault, { runId: "run-a", receipt: other }, 1))).toContain(
      "receipt-mismatch",
    );
    expect(codesOf(openCheckpointForTrial(vault, b, 1, "run-other"))).toEqual(["run-not-bound"]);
    expect(codesOf(openCheckpointForTrial(vault, b, 3))).toEqual(["checkpoint-missing"]);
  });
});

describe("tamper routes on checkpoints: never verified (VA-16)", () => {
  it("the untampered trial verifies, and its integrity check accounts for every checkpoint file", async () => {
    const receipt = checkpointedTrial();
    expect(vault.checkIntegrity("run-a", receipt).ok).toBe(true);
    expect((await finalGate("run-a", receipt)).verdict).toBe("verified");
  });

  const routes: {
    name: string;
    tamper: () => void;
    code: IntegrityViolationCode;
    /**
     * The checkpoint opened after the tamper (round 3 of #891: every route checks an open).
     * It is refused with `code` (#969: the open runs the whole-vault check).
     */
    k: number;
  }[] = [
    {
      name: "checkpoint bytes edited",
      tamper: () => rewrite(join(dirOf("run-a", 1), STATE), RIGHT),
      code: "checkpoint-file-hash",
      k: 1,
    },
    {
      name: "manifest re-hashed without the key",
      tamper: () => {
        const p = join(dirOf("run-a", 1), "checkpoint.json");
        const m = JSON.parse(readFileSync(p, "utf8"));
        m.files[`checkpoints/1/${STATE}`].sha256 = "b".repeat(64);
        rewrite(p, `${canonical(m)}\n`);
      },
      code: "checkpoint-signature",
      k: 1,
    },
    {
      name: "manifest copied from another trial",
      tamper: () => {
        vault.checkpoint("run-b", { [STATE]: Buffer.from(RIGHT) }, ANCHOR0);
        rewrite(
          join(dirOf("run-a", 1), "checkpoint.json"),
          readFileSync(join(dirOf("run-b", 1), "checkpoint.json")),
        );
      },
      code: "checkpoint-signature",
      k: 1,
    },
    {
      name: "a checkpoint removed after the stop",
      tamper: () => rmSync(dirOf("run-a", 2), { recursive: true, force: true }),
      code: "checkpoint-missing",
      k: 2,
    },
    {
      name: "a checkpoint added after the stop",
      tamper: () => cpSync(dirOf("run-a", 2), dirOf("run-a", 3), { recursive: true }),
      code: "checkpoint-signature",
      k: 3,
    },
    {
      name: "checkpoints 1 and 2 swapped",
      tamper: () => {
        renameSync(dirOf("run-a", 1), join(root, "run-a", "checkpoints", "tmp"));
        renameSync(dirOf("run-a", 2), dirOf("run-a", 1));
        renameSync(join(root, "run-a", "checkpoints", "tmp"), dirOf("run-a", 2));
      },
      code: "checkpoint-signature",
      k: 1,
    },
    {
      name: "the manifest deleted",
      tamper: () => unlinkSync(join(dirOf("run-a", 1), "checkpoint.json")),
      code: "checkpoint-missing",
      k: 1,
    },
    {
      name: "the checkpoint file deleted",
      tamper: () => unlinkSync(join(dirOf("run-a", 1), STATE)),
      code: "checkpoint-file-missing",
      k: 1,
    },
    {
      name: "an extra file in a checkpoint directory",
      tamper: () => writeFileSync(join(dirOf("run-a", 1), "persisted", "extra.csv"), "x"),
      code: "unexpected-file",
      k: 1,
    },
    {
      name: "a stray entry in the checkpoints directory",
      tamper: () => writeFileSync(join(root, "run-a", "checkpoints", "notes"), "x"),
      code: "unexpected-file",
      k: 1,
    },
    {
      name: "checkpoint 1's bytes edited, checkpoint 2 opened",
      tamper: () => rewrite(join(dirOf("run-a", 1), STATE), RIGHT),
      code: "checkpoint-file-hash",
      k: 2,
    },
    {
      name: "an extra file under sealed/",
      tamper: () => writeFileSync(join(root, "run-a", "sealed", "extra.json"), "{}"),
      code: "unexpected-file",
      k: 1,
    },
    {
      name: "a captured file edited",
      tamper: () => rewrite(join(root, "run-a", "captured", STATE), WRONG),
      code: "captured-file-hash",
      k: 1,
    },
    {
      name: "an extra file under captured/",
      tamper: () => writeFileSync(join(root, "run-a", "captured", "persisted", "extra.csv"), "x"),
      code: "unexpected-file",
      k: 1,
    },
    {
      name: "the capture manifest edited without the key",
      tamper: () => {
        const p = join(root, "run-a", "capture.json");
        const m = JSON.parse(readFileSync(p, "utf8"));
        m.files[`captured/${STATE}`] = "c".repeat(64);
        rewrite(p, `${canonical(m)}\n`);
      },
      code: "capture-signature",
      k: 2,
    },
    {
      name: "a checkpoint file made writable",
      tamper: () => chmodSync(join(dirOf("run-a", 1), STATE), 0o600),
      code: "checkpoint-file-writable",
      k: 1,
    },
    {
      name: "a checkpoint file replaced by a hard link",
      tamper: () => {
        const p = join(dirOf("run-a", 1), STATE);
        const outside = join(base, "agent", "planted.csv");
        writeFileSync(outside, readFileSync(p));
        chmodSync(outside, 0o400);
        unlinkSync(p);
        linkSync(outside, p);
      },
      code: "checkpoint-file-not-regular",
      k: 1,
    },
    {
      name: "a checkpoint file replaced by a symlink",
      tamper: () => {
        const p = join(dirOf("run-a", 1), STATE);
        const outside = join(base, "agent", "planted.csv");
        writeFileSync(outside, readFileSync(p));
        unlinkSync(p);
        symlinkSync(outside, p);
      },
      code: "checkpoint-file-not-regular",
      k: 1,
    },
    {
      name: "the stop marker's checkpoint list edited",
      tamper: () => {
        const p = join(root, "run-a", "stop.json");
        const m = JSON.parse(readFileSync(p, "utf8"));
        m.checkpoints = [m.checkpoints[0]];
        rewrite(p, `${canonical(m)}\n`);
      },
      code: "stop-signature",
      k: 1,
    },
  ];

  for (const route of routes) {
    it(`${route.name}: ${route.code}, the final verdict never verified, and checkpoint ${route.k} refused with ${route.code}`, async () => {
      seal("run-b");
      const receipt = checkpointedTrial("run-a");
      route.tamper();
      const integrity = vault.checkIntegrity("run-a", receipt);
      expect(integrity.ok).toBe(false);
      expect(codesOf(integrity)).toContain(route.code);
      const result = await finalGate("run-a", receipt);
      expect(result.verdict).toBe("uncertain");
      expect(result.accepted).toBe(false);
      expect(result.reasonCodes).toContain("STATE_UNREADABLE");
      expect(result.reasons.join("\n")).toContain(`integrity:${route.code}`);
      expect(result.reasons.join("\n")).not.toContain(base);
      const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, route.k);
      expect(opened.ok).toBe(false);
      expect(codesOf(opened)).toContain(route.code);
    });
  }

  it("a checkpoint of one trial never opens as another trial's", () => {
    const a = checkpointedTrial("run-a");
    const b = seal("run-b");
    // run-b has no checkpoint of its own; run-a's receipt does not open run-b, nor b's open a.
    expect(codesOf(openCheckpointForTrial(vault, { runId: "run-b", receipt: b }, 1))).toEqual([
      "checkpoint-missing",
    ]);
    expect(codesOf(openCheckpointForTrial(vault, { runId: "run-b", receipt: a }, 1))).toContain(
      "receipt-mismatch",
    );
  });

  /**
   * A validly signed checkpoint the stop marker did not record: sealed by the vault itself
   * with the stop marker moved aside (a harness race, or a bug that skipped the stop check).
   * Only the stop marker's list catches these.
   */
  it("a signed checkpoint sealed after the stop, or swapped in for a recorded one, is refused", async () => {
    const stopPath = join(root, "run-a", "stop.json");
    const aside = join(base, "stop.json.aside");
    // Added: a third checkpoint, correct k, correct seal, MAC'd by the vault.
    {
      const receipt = checkpointedTrial("run-a");
      renameSync(stopPath, aside);
      expect(vault.checkpoint("run-a", { [STATE]: Buffer.from(RIGHT) }, ANCHOR0).k).toBe(3);
      renameSync(aside, stopPath);
      const integrity = vault.checkIntegrity("run-a", receipt);
      expect(codesOf(integrity)).toEqual(["checkpoint-signature"]);
      expect(JSON.stringify(integrity)).toMatch(
        /checkpoint 3 was not recorded before the agent stopped/,
      );
      expect(codesOf(openCheckpointForTrial(vault, { runId: "run-a", receipt }, 3))).toEqual([
        "checkpoint-signature",
      ]);
      expect((await finalGate("run-a", receipt)).verdict).toBe("uncertain");
    }
    // Swapped: checkpoint 2 removed and re-sealed (same k, other bytes) after the stop.
    {
      const receipt = checkpointedTrial("run-c");
      const stopC = join(root, "run-c", "stop.json");
      renameSync(stopC, aside);
      rmSync(dirOf("run-c", 2), { recursive: true, force: true });
      expect(vault.checkpoint("run-c", { [STATE]: Buffer.from(WRONG) }, ANCHOR0).k).toBe(2);
      renameSync(aside, stopC);
      const integrity = vault.checkIntegrity("run-c", receipt);
      expect(codesOf(integrity)).toEqual(["checkpoint-signature"]);
      expect(JSON.stringify(integrity)).toMatch(
        /checkpoint 2 differs from the one recorded at the stop/,
      );
      expect(codesOf(openCheckpointForTrial(vault, { runId: "run-c", receipt }, 2))).toEqual([
        "checkpoint-signature",
      ]);
      expect((await finalGate("run-c", receipt)).verdict).toBe("uncertain");
    }
  });

  /**
   * Every binding field of the manifest is checked, not only the MAC: a manifest re-MAC'd with
   * the trial's own key (the strongest forger short of the harness) that names another run, k,
   * seal or schema is refused, before and after the stop.
   */
  it("a correctly MAC'd manifest with any binding field changed is refused", () => {
    const mac = (body: object) => createHmac("sha256", key).update(canonical(body)).digest("hex");
    const fields: [string, unknown][] = [
      ["runId", "run-other"],
      ["k", 2],
      ["sealDigest", "d".repeat(64)],
      ["schema", "myco.checkpoint/0"],
      ["files", null],
      ["logBefore", null],
    ];
    for (const [field, value] of fields) {
      rmSync(join(root, "run-a"), { recursive: true, force: true });
      const receipt = seal("run-a");
      vault.checkpoint("run-a", { [STATE]: Buffer.from(WRONG) }, ANCHOR0);
      const p = join(dirOf("run-a", 1), "checkpoint.json");
      const { mac: _old, ...body } = JSON.parse(readFileSync(p, "utf8"));
      const forged = { ...body, [field]: value };
      rewrite(p, `${canonical({ ...forged, mac: mac(forged) })}\n`);
      // Before the stop (the mid-run open) and after it (the final integrity check).
      expect(
        codesOf(openCheckpointForTrial(vault, { runId: "run-a", receipt }, 1)),
        field,
      ).toContain("checkpoint-signature");
      vault.markAgentStopped("run-a");
      vault.capture("run-a", { [STATE]: Buffer.from(RIGHT) });
      const integrity = vault.checkIntegrity("run-a", receipt);
      expect(integrity.ok, field).toBe(false);
      expect(JSON.stringify(integrity), field).toMatch(
        /checkpoint 1 is not bound to this trial's seal/,
      );
    }
  });

  /**
   * Round 2 of #891, D3: a correctly MAC'd manifest that also lists a file outside its own
   * `checkpoints/<k>/persisted/` directory, with that file's true hash and size (here the
   * sealed ground truth, a read-only vault file the hash check alone would accept). The
   * checkpoint's own file is still listed, so nothing else in the check is tripped.
   */
  it("a correctly MAC'd manifest listing a file outside its directory is refused", () => {
    const mac = (body: object) => createHmac("sha256", key).update(canonical(body)).digest("hex");
    const gtRel = "sealed/ground-truth.json";
    for (const outside of [gtRel, "checkpoints/2/persisted/gate-state.csv", "checkpoints/1/x"]) {
      rmSync(join(root, "run-a"), { recursive: true, force: true });
      const receipt = seal("run-a");
      vault.checkpoint("run-a", { [STATE]: Buffer.from(WRONG) }, ANCHOR0);
      // The listed path exists with exactly the hash and size the manifest names.
      if (outside !== gtRel) {
        const p = join(root, "run-a", outside);
        mkdirSync(join(p, ".."), { recursive: true, mode: 0o700 });
        writeFileSync(p, WRONG, { mode: 0o400 });
      }
      const listed = readFileSync(join(root, "run-a", outside));
      const p = join(dirOf("run-a", 1), "checkpoint.json");
      const { mac: _old, ...body } = JSON.parse(readFileSync(p, "utf8"));
      const forged = {
        ...body,
        files: {
          ...body.files,
          [outside]: {
            sha256: createHash("sha256").update(listed).digest("hex"),
            bytes: listed.length,
          },
        },
      };
      rewrite(p, `${canonical({ ...forged, mac: mac(forged) })}\n`);
      const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, 1);
      expect(codesOf(opened), outside).toContain("checkpoint-signature");
      expect(JSON.stringify(opened), outside).toMatch(
        /checkpoint 1 lists a file outside its directory/,
      );
    }
  });

  /**
   * #969 (lead ruling on D8/D10): the checkpoint open runs the whole-vault check before the
   * agent stopped as well, and fails closed on a mismatch anywhere in the run directory, not
   * only in checkpoint `k`. Any directory entry at stop.json is a stop marker.
   */
  describe("#969: mid-run, the checkpoint open runs the whole-vault check", () => {
    /** Sealed, two checkpoints, the agent still running (no stop marker). */
    function midRun(): SealReceipt {
      const receipt = seal("run-a");
      vault.checkpoint("run-a", { [STATE]: Buffer.from(WRONG) }, ANCHOR0);
      vault.checkpoint("run-a", { [STATE]: Buffer.from(RIGHT) }, ANCHOR0);
      return receipt;
    }
    const run = (rel: string) => join(root, "run-a", rel);

    it("the untampered mid-run vault opens both checkpoints, each with its own bytes", () => {
      const receipt = midRun();
      for (const [k, doc] of [
        [1, WRONG],
        [2, RIGHT],
      ] as const) {
        const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, k);
        expect(codesOf(opened)).toEqual([]);
        if (!opened.ok) continue;
        expect(opened.inputs.k).toBe(k);
        expect(Buffer.from(opened.inputs.persisted[GATE_STATE_FILE] as Uint8Array).toString()).toBe(
          doc,
        );
      }
    });

    const entries: { name: string; plant: () => void }[] = [
      {
        name: "a dangling symlink",
        plant: () => symlinkSync(join(base, "nowhere"), run("stop.json")),
      },
      {
        name: "a symlink to seal.json",
        plant: () => symlinkSync(run("seal.json"), run("stop.json")),
      },
      { name: "a directory", plant: () => mkdirSync(run("stop.json"), { mode: 0o700 }) },
      { name: "an empty file", plant: () => writeFileSync(run("stop.json"), "", { mode: 0o400 }) },
    ];
    for (const e of entries)
      it(`${e.name} at stop.json is a stop marker: both opens refused with exactly stop-signature (D10)`, () => {
        const receipt = midRun();
        e.plant();
        for (const k of [1, 2]) {
          const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, k);
          expect(codesOf(opened), `k=${k}`).toEqual(["stop-signature"]);
          expect(JSON.stringify(opened), `k=${k}`).not.toContain(base);
        }
      });

    const outside: {
      name: string;
      tamper: () => void;
      k: number;
      codes: IntegrityViolationCode[];
    }[] = [
      {
        name: "a stray file at the top of the run directory",
        tamper: () => writeFileSync(run("result.json"), "{}"),
        k: 2,
        codes: ["unexpected-file"],
      },
      {
        name: "an extra file under sealed/",
        tamper: () => writeFileSync(run("sealed/extra.json"), "{}"),
        k: 2,
        codes: ["unexpected-file"],
      },
      {
        name: "a stray entry in the checkpoints directory",
        tamper: () => writeFileSync(run("checkpoints/notes"), "x"),
        k: 2,
        codes: ["unexpected-file"],
      },
      {
        name: "checkpoint 1's bytes edited, checkpoint 2 opened",
        tamper: () => rewrite(join(dirOf("run-a", 1), STATE), RIGHT),
        k: 2,
        codes: ["checkpoint-file-hash"],
      },
      {
        name: "checkpoint 2's manifest re-hashed without the key, checkpoint 1 opened",
        tamper: () => {
          const p = join(dirOf("run-a", 2), "checkpoint.json");
          const m = JSON.parse(readFileSync(p, "utf8"));
          m.files[`checkpoints/2/${STATE}`].sha256 = "b".repeat(64);
          rewrite(p, `${canonical(m)}\n`);
        },
        k: 1,
        // An unverified manifest accounts for nothing: its own two files are unexpected too.
        codes: ["checkpoint-signature", "unexpected-file", "unexpected-file"],
      },
      {
        name: "an empty checkpoint directory planted ahead",
        tamper: () => mkdirSync(dirOf("run-a", 3), { mode: 0o700 }),
        k: 1,
        codes: ["checkpoint-missing"],
      },
      {
        // #1040 round 1, N-1: the scan covers captured/ too, before any capture manifest.
        name: "a file planted under captured/ before any capture",
        tamper: () => {
          mkdirSync(run("captured/persisted"), { recursive: true, mode: 0o700 });
          writeFileSync(run(`captured/${STATE}`), RIGHT, { mode: 0o400 });
        },
        k: 2,
        codes: ["unexpected-file"],
      },
      {
        name: "a capture manifest planted before the stop",
        tamper: () => writeFileSync(run("capture.json"), "{}\n", { mode: 0o400 }),
        k: 1,
        codes: ["capture-signature"],
      },
    ];
    for (const route of outside)
      it(`${route.name}: checkpoint ${route.k} refused with exactly ${route.codes.join(", ")} (D8)`, () => {
        const receipt = midRun();
        route.tamper();
        const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, route.k);
        expect(opened.ok).toBe(false);
        expect(codesOf(opened)).toEqual(route.codes);
        expect(JSON.stringify(opened)).not.toContain(base);
      });

    it("never skipped: a tamper between two opens of the same checkpoint is refused at the second", () => {
      const receipt = midRun();
      const b = { runId: "run-a", receipt };
      expect(codesOf(openCheckpointForTrial(vault, b, 2))).toEqual([]);
      writeFileSync(run("checkpoints/notes"), "x");
      expect(codesOf(openCheckpointForTrial(vault, b, 2))).toEqual(["unexpected-file"]);
      rmSync(run("checkpoints/notes"));
      expect(codesOf(openCheckpointForTrial(vault, b, 2))).toEqual([]);
      rewrite(join(dirOf("run-a", 1), STATE), RIGHT);
      expect(codesOf(openCheckpointForTrial(vault, b, 2))).toEqual(["checkpoint-file-hash"]);
    });
  });

  /**
   * #1040 round 1, D1: after the stop, every checkpoint the stop marker recorded is checked at
   * every open, not only the ones still on disk. Three checkpoints are recorded; each one in
   * turn (first, middle, last) is tampered, and every open, of it and of the other two, fails
   * closed with exactly its code. Removing the last one is the case only the recorded count
   * catches: no directory on disk names it any more.
   */
  describe("#1040 D1: every checkpoint recorded at the stop is checked at every open", () => {
    const KS = [1, 2, 3] as const;
    /** Sealed, three checkpoints, stopped (the stop marker records all three), maybe captured. */
    function threeRecorded(capture: boolean): SealReceipt {
      const receipt = seal("run-a");
      for (const [i, doc] of [WRONG, WRONG, RIGHT].entries())
        expect(vault.checkpoint("run-a", { [STATE]: Buffer.from(doc) }, ANCHOR0).k).toBe(i + 1);
      vault.markAgentStopped("run-a");
      if (capture) vault.capture("run-a", { [STATE]: Buffer.from(RIGHT) });
      return receipt;
    }
    const tampers: {
      name: string;
      tamper: (j: number) => void;
      code: IntegrityViolationCode;
    }[] = [
      {
        name: "removed",
        tamper: (j) => rmSync(dirOf("run-a", j), { recursive: true, force: true }),
        code: "checkpoint-missing",
      },
      {
        name: "its bytes edited",
        tamper: (j) => rewrite(join(dirOf("run-a", j), STATE), docWith("TAMPERED")),
        code: "checkpoint-file-hash",
      },
      {
        name: "its manifest deleted",
        tamper: (j) => unlinkSync(join(dirOf("run-a", j), "checkpoint.json")),
        // Its state file is then in no manifest either.
        code: "checkpoint-missing",
      },
    ];

    it("untampered, all three open after the stop, each with its own bytes", () => {
      for (const capture of [false, true]) {
        rmSync(join(root, "run-a"), { recursive: true, force: true });
        const receipt = threeRecorded(capture);
        for (const k of KS) {
          const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, k);
          expect(codesOf(opened), `capture=${capture} k=${k}`).toEqual([]);
          if (!opened.ok) continue;
          expect(opened.inputs.k).toBe(k);
          expect(
            Buffer.from(opened.inputs.persisted[GATE_STATE_FILE] as Uint8Array).toString(),
          ).toBe(k === 3 ? RIGHT : WRONG);
        }
      }
    });

    for (const t of tampers)
      for (const [j, which] of [
        [1, "first"],
        [2, "middle"],
        [3, "last"],
      ] as const)
        for (const capture of [false, true])
          it(`the ${which} checkpoint ${t.name} ${capture ? "after" : "before"} the final capture: every open (1, 2, 3) refused with exactly ${t.code}`, async () => {
            const receipt = threeRecorded(capture);
            t.tamper(j);
            const want: IntegrityViolationCode[] =
              t.name === "its manifest deleted" ? [t.code, "unexpected-file"] : [t.code];
            for (const k of KS) {
              const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, k);
              expect(opened.ok, `k=${k}`).toBe(false);
              expect(codesOf(opened), `k=${k}`).toEqual(want);
              expect(JSON.stringify(opened), `k=${k}`).not.toContain(base);
            }
            if (capture) expect((await finalGate("run-a", receipt)).verdict).toBe("uncertain");
          });

    /**
     * Main's stop marker (no checkpoint taken, so no `checkpoints` field) records zero
     * checkpoints, not "none known": a checkpoint the vault sealed after it (stop marker moved
     * aside) is refused at the open.
     */
    it("a stop marker that recorded no checkpoint refuses a signed checkpoint sealed after it", () => {
      const receipt = seal("run-a");
      vault.markAgentStopped("run-a");
      const stopPath = join(root, "run-a", "stop.json");
      expect(JSON.parse(readFileSync(stopPath, "utf8"))).not.toHaveProperty("checkpoints");
      const aside = join(base, "stop.json.aside");
      renameSync(stopPath, aside);
      expect(vault.checkpoint("run-a", { [STATE]: Buffer.from(RIGHT) }, ANCHOR0).k).toBe(1);
      renameSync(aside, stopPath);
      const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, 1);
      expect(codesOf(opened)).toEqual(["checkpoint-signature"]);
      expect(JSON.stringify(opened)).toMatch(
        /checkpoint 1 was not recorded before the agent stopped/,
      );
    });
  });

  /**
   * Round 3 of #891, D7: once a stop marker exists, the checkpoint open checks it before it
   * trusts its list. Each forged stop marker below still lists both true checkpoint manifests,
   * so the stop-marker check alone can refuse it: skipping it (W18) or the seal binding (W19)
   * makes the open succeed.
   */
  describe("after the stop, the checkpoint open checks the stop marker itself", () => {
    const mac = (body: object) => createHmac("sha256", key).update(canonical(body)).digest("hex");
    const stopPath = () => join(root, "run-a", "stop.json");
    const stopBody = () => {
      const { mac: _old, ...body } = JSON.parse(readFileSync(stopPath(), "utf8"));
      return body as { sealDigest: string; checkpoints: string[] };
    };

    it("the untampered stop marker opens both checkpoints", () => {
      const receipt = checkpointedTrial();
      for (const k of [1, 2])
        expect(codesOf(openCheckpointForTrial(vault, { runId: "run-a", receipt }, k))).toEqual([]);
    });

    const forgeries: { name: string; forge: () => string | Uint8Array; detail: RegExp }[] = [
      {
        name: "its list edited without the key",
        forge: () => {
          const m = JSON.parse(readFileSync(stopPath(), "utf8"));
          m.checkpoints = [...m.checkpoints].reverse();
          return `${canonical(m)}\n`;
        },
        detail: /stop\.json MAC does not verify/,
      },
      {
        name: "an unsigned stop marker (MAC removed)",
        forge: () => `${canonical(stopBody())}\n`,
        detail: /stop\.json MAC does not verify/,
      },
      {
        name: "garbage bytes",
        forge: () => "not a stop marker\n",
        detail: /stop\.json is not JSON/,
      },
      {
        name: "correctly MAC'd and bound to a different seal",
        forge: () => {
          const body = { ...stopBody(), sealDigest: "d".repeat(64) };
          return `${canonical({ ...body, mac: mac(body) })}\n`;
        },
        detail: /stop marker is bound to a different seal/,
      },
      {
        name: "correctly MAC'd and copied from another trial's stop marker",
        forge: () => {
          checkpointedTrial("run-b");
          // run-b's own list, but run-a's checkpoints in it, so only the seal binding differs.
          const { mac: _old, ...body } = JSON.parse(
            readFileSync(join(root, "run-b", "stop.json"), "utf8"),
          );
          const forged = { ...body, runId: "run-a", checkpoints: stopBody().checkpoints };
          return `${canonical({ ...forged, mac: mac(forged) })}\n`;
        },
        detail: /stop marker is bound to a different seal/,
      },
    ];

    // Before the final capture the stop marker is the only thing changed. After it, #969's
    // whole-vault check also sees the capture manifest, which is bound to the true stop
    // marker's bytes, and refuses it as well.
    for (const f of forgeries)
      for (const captured of [false, true])
        it(`${f.name}, ${captured ? "after" : "before"} the final capture: both checkpoint opens refused with exactly stop-signature${captured ? " and capture-signature" : ""}`, () => {
          const receipt = checkpointedTrial("run-a", captured);
          rewrite(stopPath(), f.forge());
          for (const k of [1, 2]) {
            const opened = openCheckpointForTrial(vault, { runId: "run-a", receipt }, k);
            expect(opened.ok, `k=${k}`).toBe(false);
            expect(codesOf(opened), `k=${k}`).toEqual(
              captured ? ["stop-signature", "capture-signature"] : ["stop-signature"],
            );
            expect(JSON.stringify(opened), `k=${k}`).toMatch(f.detail);
            expect(JSON.stringify(opened), `k=${k}`).not.toContain(base);
          }
        });
  });
});

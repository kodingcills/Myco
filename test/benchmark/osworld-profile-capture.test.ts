/**
 * #1092: R1 arm (b) on the public path captures the desktop's LibreOffice profile on each DONE,
 * bound to the trial, and the gate's `libreoffice-profile` oracle decides from that copy.
 * PLUMBING, NOT EVIDENCE: fakes only. Fake desktops (a guest directory per container behind a
 * fake `docker cp`), the REAL fleet provider read, the REAL capture built by the runner patch's
 * own expression, the REAL DONE gate hook and the REAL `myco-gate mcp` with the operator's
 * OSWorld task file. No container, VM, model, network or paid API.
 * test/benchmark/osworld_profile_capture_check.py records; every assertion is here.
 *
 * Claims proved:
 *  - on both zero-download Impress tasks the gate decides `verified` and `refuted` from the
 *    captured state; the copy it read is byte-identical to the desktop's profile at that DONE;
 *  - fail closed: a missing profile, a link or a directory in its place leaves no copy and the
 *    gate's own STATE_MISSING, never `verified`; a copy from an earlier DONE or a planted one is
 *    removed before each read, so the gate judges the state at this DONE only;
 *  - bound to the trial: two interleaved trials on one evidence root each get a decision from
 *    their own desktop only;
 *  - a capture fault is a harness fault: the hook raises StateNotCaptured, the gate is never
 *    asked, no decision is recorded, nothing reaches env.step, nothing is evaluated;
 *  - the agent gets codes only; what the patch hands the hook process reaches nothing of the
 *    environment; the capture shares no code with the gate or the grader.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ROUTE = join(ROOT, "src/osworld-route");
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const work = mkdtempSync(join(tmpdir(), "myco-profile-capture-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const SLIDES = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
const AUTOSAVE = "2cd43775-7085-45d8-89fa-9e35c0a915cf";
const GUEST = "/home/user/.config/libreoffice/4/user/registrymodifications.xcu";
const STATE_FILE = "osworld/libreoffice/registrymodifications.xcu";

type Gate = { verdict: string | null; accepted: boolean | null; reasonCodes: string[] | null };
type Done = {
  raised: string | null;
  message?: string;
  cause?: [string, string] | null;
  rootCause?: [string, string] | null;
  actions?: string[];
  decision: { verdict: string; accepted: boolean; reasonCodes: string[] } | null;
  gateCalls: number;
  gate: Gate;
  gateRefs: { path: string; sha256: string; runId: string }[];
  copy: string | null;
  entries: string[] | null;
  copiedFrom: string[];
  recorded: number;
  envActions: string[];
  evaluations: number;
};

function runCheck(): Record<string, unknown> {
  const done = spawnSync(
    "python3",
    [
      "-I",
      join(ROOT, "test/benchmark/osworld_profile_capture_check.py"),
      join(ROOT, "src/gate-hooks/osworld"),
      ROUTE,
      join(ROOT, "src/benchmark/upstream/fleet"),
      work,
      join(ROOT, "node_modules/.bin/tsx"),
      join(ROOT, "scripts/myco-gate.ts"),
      join(ROOT, "src/gate/osworld-tasks.json"),
      join(ROOT, "src/benchmark/upstream/fleet/registrymodifications.xcu"),
    ],
    { encoding: "utf8", timeout: 240_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  if (done.status !== 0) throw new Error(`check script failed: ${done.stderr}`);
  return JSON.parse(readFileSync(join(work, "report.json"), "utf8"));
}

const VERIFIED: Gate = {
  verdict: "verified",
  accepted: true,
  reasonCodes: ["ORACLE_PASS", "CLAIM_RECORDED"],
};
const REFUTED: Gate = {
  verdict: "refuted",
  accepted: false,
  reasonCodes: ["ORACLE_FAIL", "CLAIM_RECORDED"],
};
const MISSING: Gate = {
  verdict: "uncertain",
  accepted: false,
  reasonCodes: ["STATE_MISSING", "CLAIM_RECORDED"],
};

describe.runIf(hasPython)(
  "#1092: arm (b) captures the LibreOffice profile on each DONE (fakes)",
  () => {
    const report = runCheck();
    const shas = report.shas as Record<string, Record<"verified" | "refuted", string>>;
    const decide = report.decide as Record<string, Done>;
    const fromDesktop = (run: string) => `myco-fleet-${run}:${GUEST}`;

    it("captures through the runner patch's own profile= expression: the provider's host-side read and the image reference", () => {
      const c = report.constants as Record<string, unknown>;
      expect(c.patchProfileExpr).toBe(
        "MycoGuestProfile(env.provider.read_guest_file, env.path_to_vm)",
      );
      expect(c.guestProfile).toBe(GUEST);
      // The gate's own state-file limit (src/gate/gate.ts STATE_FILE_LIMIT).
      expect(c.profileLimit).toBe(16 * 1024 * 1024);
    });

    it("the gate decides verified and refuted from the captured state on both Impress tasks; the copy it read is the desktop's profile at that DONE, bound to the trial", () => {
      for (const [task, short] of [
        [SLIDES, "ef9d12bd"],
        [AUTOSAVE, "2cd43775"],
      ] as const) {
        for (const want of ["verified", "refuted"] as const) {
          const d = decide[`${short}:${want}`] as Done;
          const run = `${want}-${short}`;
          expect(d.raised, run).toBeNull();
          expect(d.gate, run).toEqual(want === "verified" ? VERIFIED : REFUTED);
          expect(d.decision, run).toEqual(d.gate);
          expect(d.actions, run).toEqual([want === "verified" ? "DONE" : "WAIT"]);
          expect(d.copy, run).toBe(shas[task]?.[want]);
          expect(d.gateRefs, run).toEqual([
            { path: STATE_FILE, runId: run, sha256: shas[task]?.[want] },
          ]);
          expect(d.copiedFrom, run).toEqual([fromDesktop(run)]);
          expect(d.gateCalls, run).toBe(1);
        }
      }
      // The four profiles differ, so a verdict cannot come from the wrong one by accident.
      expect(new Set(Object.values(shas).flatMap((s) => Object.values(s))).size).toBe(4);
    });

    it("fails closed: a missing profile, a link in its place or a directory leaves no copy and gives the gate's own STATE_MISSING, never verified", () => {
      const r = report.refusals as Record<"missing" | "link" | "directory", Done>;
      for (const [name, d] of Object.entries(r)) {
        expect(d.raised, name).toBeNull();
        expect(d.gate, name).toEqual(MISSING);
        expect(d.actions, name).toEqual(["WAIT"]);
        expect(d.copy, name).toBeNull();
        expect(d.gateRefs, name).toEqual([]);
        expect(d.copiedFrom, name).toEqual([fromDesktop(`refuse-${name}`)]);
      }
    });

    it("captures the state at EACH DONE: no profile, then a wrong one, then none again (the earlier copy is gone), then the fix", () => {
      const seq = report.perDone as Done[];
      expect(seq.map((d) => d.gate)).toEqual([MISSING, REFUTED, MISSING, VERIFIED]);
      expect(seq.map((d) => d.copy)).toEqual([
        null,
        shas[SLIDES]?.refuted,
        null,
        shas[SLIDES]?.verified,
      ]);
      expect(seq.map((d) => d.gateCalls)).toEqual([1, 2, 3, 4]);
      expect(seq.map((d) => d.copiedFrom)).toEqual(Array(4).fill([fromDesktop("per-done")]));
      expect(seq[3]?.envActions).toEqual(["WAIT", "WAIT", "WAIT", "DONE"]);
    });

    it("a copy already at the run's evidence path (an earlier episode, or planted) is never judged", () => {
      const s = report.stale as { before: string; done: Done };
      expect(s.before).toBe(shas[SLIDES]?.verified);
      expect(s.done.gate).toEqual(MISSING);
      expect(s.done.copy).toBeNull();
    });

    it("two interleaved trials on one evidence root: each gate decides from its own desktop only", () => {
      const t = report.twoTrials as {
        a1: Done;
        b1: Done;
        b2: Done;
        copies: Record<string, string>;
      };
      expect(t.b1.gate).toEqual(REFUTED);
      expect(t.a1.gate).toEqual(VERIFIED);
      expect(t.b2.gate).toEqual(REFUTED);
      expect(t.copies).toEqual({
        "trial-a": shas[SLIDES]?.verified,
        "trial-b": shas[SLIDES]?.refuted,
      });
      expect(t.a1.copiedFrom).toEqual([fromDesktop("trial-a")]);
      expect(t.b1.copiedFrom).toEqual([fromDesktop("trial-b")]);
      expect(t.b2.copiedFrom).toEqual([fromDesktop("trial-b")]);
      expect(t.a1.gateRefs.map((r) => r.runId)).toEqual(["trial-a"]);
      expect(t.b2.gateRefs.map((r) => r.runId)).toEqual(["trial-b"]);
    });

    it("a capture fault is a harness fault: StateNotCaptured, the gate is never asked, no decision, nothing reaches env.step, nothing is evaluated", () => {
      const f = report.faults as Record<string, Done>;
      const want: Record<string, [string, string | null]> = {
        dockerError: ["GUEST_READ_FAILED", "GUEST_COPY_FAILED"],
        missingButNotRunning: ["GUEST_READ_FAILED", "GUEST_COPY_FAILED"],
        archiveGarbage: ["GUEST_READ_FAILED", "GUEST_ARCHIVE_INVALID"],
        archiveOtherName: ["GUEST_READ_FAILED", "GUEST_ARCHIVE_INVALID"],
        notStarted: ["GUEST_READ_FAILED", "NOT_STARTED"],
        runDirLink: ["EVIDENCE_DIR_INVALID", null],
        fileInPath: ["EVIDENCE_DIR_INVALID", null],
        copyIsDirectory: ["STALE_COPY_NOT_REMOVED", null],
        writeFails: ["CAPTURE_WRITE_FAILED", null],
        // B1: the write fails after the temporary file's O_EXCL open (os.replace, EISDIR).
        writeFailsAfterOpen: ["CAPTURE_WRITE_FAILED", null],
        // B2: docker cp says missing and docker inspect fails: a fault, never STATE_MISSING.
        inspectFails: ["GUEST_READ_FAILED", "DOCKER_FAILED"],
      };
      expect(Object.keys(f).sort()).toEqual(Object.keys(want).sort());
      for (const [name, [code, provider]] of Object.entries(want)) {
        const d = f[name] as Done;
        expect(d.raised, name).toBe("StateNotCaptured");
        expect(d.message, name).toBe("STATE_NOT_CAPTURED");
        expect(d.cause, name).toEqual(["CaptureFault", code]);
        if (provider !== null) expect(d.rootCause, name).toEqual(["FleetError", provider]);
        expect(d.gateCalls, name).toBe(0);
        expect(d.decision, name).toBeNull();
        expect(d.recorded, name).toBe(0);
        expect(d.envActions, name).toEqual([]);
        expect(d.evaluations, name).toBe(0);
        expect(d.copy === null || d.copy === "not-a-regular-file", name).toBe(true);
      }
      // A run directory planted as a link to another run's directory is never written through.
      expect(report.faultsOtherRunUntouched).toEqual([]);
      // B1: the failed write leaves no temporary file behind: only what was planted.
      expect(f.writeFailsAfterOpen?.entries).toEqual(["registrymodifications.xcu"]);
      expect(f.writeFailsAfterOpen?.copiedFrom).toEqual([fromDesktop("fault-replace-fails")]);
      // B2: the provider did ask docker cp, which said missing; the inspect failure decides.
      expect(f.inspectFails?.copiedFrom).toEqual([fromDesktop("fault-inspect-fails")]);
      expect(f.inspectFails?.entries).toEqual([]);
    });

    it("N4: a crashed earlier episode's temporary files never block the capture; only the capture's own regular files are removed, never a link, a directory or another name", () => {
      const s = report.staleTmp as { before: string[]; done: Done; linkTarget: string };
      const kept = [
        ".registrymodifications.xcu.3.tmp",
        ".registrymodifications.xcu.4.tmp",
        ".registrymodifications.xcu.5.tmp.keep",
        "notes.txt",
        "registrymodifications.xcu.6.tmp",
        // N-b: the capture's own name plus a trailing newline is another name: kept.
        ".registrymodifications.xcu.7.tmp\n",
      ];
      expect(s.before).toEqual(
        [...kept, ".registrymodifications.xcu.1.tmp", ".registrymodifications.xcu.2.tmp"].sort(),
      );
      expect(s.done.raised).toBeNull();
      expect(s.done.gate).toEqual(VERIFIED);
      expect(s.done.copy).toBe(shas[SLIDES]?.verified);
      expect(s.done.entries).toEqual([...kept, "registrymodifications.xcu"].sort());
      // The link was neither followed nor removed.
      expect(s.linkTarget).toBe("keep");
    });

    it("the agent gets codes only after a refused DONE: no path, digest or profile text", () => {
      const fb = report.perDoneFeedback as string[];
      expect(fb).toHaveLength(3);
      for (const text of fb) {
        expect(text).toMatch(
          /^Myco completion gate: your DONE was not accepted \(verdict (uncertain|refuted); codes [A-Z_]+(, [A-Z_]+)*\)\. /,
        );
        expect(text).not.toMatch(
          /\/|registrymodifications|xcu|[0-9a-f]{16}|ImpressView|SlideSorter/,
        );
      }
      expect(fb[0]).toContain("codes STATE_MISSING, CLAIM_RECORDED");
      expect(fb[1]).toContain("codes ORACLE_FAIL, CLAIM_RECORDED");
    });

    it("the capture refuses an answer outside the provider's closed shape, a call for another trial, and a bad binding", () => {
      expect(report.answers).toEqual({
        presentNotBytes: { fault: "GUEST_ANSWER_INVALID" },
        unknownStatus: { fault: "GUEST_ANSWER_INVALID" },
        missingWithBytes: { fault: "GUEST_ANSWER_INVALID" },
        notATuple: { fault: "GUEST_ANSWER_INVALID" },
        overLimit: { fault: "GUEST_ANSWER_INVALID" },
        providerRaises: { fault: "GUEST_READ_FAILED" },
        present: { returned: "present" },
        missing: { returned: "missing" },
        unreadable: { returned: "unreadable" },
      });
      expect(report.trialBinding).toEqual({
        otherRun: { fault: "TRIAL_MISMATCH" },
        otherTask: { fault: "TRIAL_MISMATCH" },
        noSeq: { fault: "SEQ_INVALID" },
        notADict: { fault: "TRIAL_MISMATCH" },
      });
      expect(report.bindRefusals).toEqual({
        relativeRoot: "a capture needs an existing absolute evidence root",
        missingRoot: "a capture needs an existing absolute evidence root",
        dotRun: "a capture needs plain task and run ids",
        // N1: a "." or ".." segment could resolve differently in the gate and here.
        dotDotInRoot: "a capture needs an existing absolute evidence root",
        dotInRoot: "a capture needs an existing absolute evidence root",
        slashRun: "a capture needs plain task and run ids",
        // N-b: an id with a trailing newline is not plain.
        newlineRun: "a capture needs plain task and run ids",
        newlineTask: "a capture needs plain task and run ids",
        noReader: "a guest profile needs the provider's guest file reader",
      });
    });

    it("the provider reads host side with docker cp on its own container; a link, a directory, another type or an oversized file is unreadable; anything else not as asked is a fault", () => {
      const p = report.provider as Record<string, unknown>;
      expect(p.argv).toEqual(["cp", `direct-desktop:${GUEST}`, "-"]);
      expect(p.regular).toEqual({ status: "present", sha256: shas[SLIDES]?.verified });
      expect(p.missing).toEqual({ status: "missing", sha256: null });
      expect(p.overLimit).toEqual({ status: "unreadable", sha256: null });
      expect(p.copyCutOff).toEqual({ status: "unreadable", sha256: null });
      for (const name of ["relativePath", "dotDot", "space"])
        expect(p[name], name).toEqual({ fault: "GUEST_PATH_INVALID" });
      expect(p.unpinnedImage).toEqual({ fault: "IMAGE_NOT_DIGEST_PINNED" });
      expect(p.zeroLimit).toEqual({ fault: "GUEST_LIMIT_INVALID" });
      expect(report.archive).toEqual({
        one: { status: "present", body: "<x/>" },
        symlink: { status: "unreadable", body: null },
        fifo: { status: "unreadable", body: null },
        dir: { status: "unreadable", body: null },
        overLimit: { status: "unreadable", body: null },
        empty: { fault: "GUEST_ARCHIVE_INVALID" },
        twoFiles: { fault: "GUEST_ARCHIVE_INVALID" },
        wrongName: { fault: "GUEST_ARCHIVE_INVALID" },
        garbage: { fault: "GUEST_ARCHIVE_INVALID" },
        truncated: { fault: "GUEST_ARCHIVE_INVALID" },
      });
    });

    it("the default docker runner is bounded: an oversized copy is cut off at once (never buffered, never waited on), a missing docker is a fault", () => {
      const r = report.runner as Record<string, Record<string, unknown> | string>;
      const big = r.big as Record<string, unknown>;
      expect(big.data).toBeNull();
      expect(big.code).not.toBe(0);
      expect(big.seconds as number).toBeLessThan(10);
      expect(r.small).toMatchObject({ code: 0, data: "archive-bytes" });
      expect(r.err).toMatchObject({ code: 1, data: "", stderrMissing: true });
      expect(r.noDocker).toBe("DOCKER_UNAVAILABLE");
    });

    it("B5: the cut-off kills docker's whole process group: a child the fake left in the group (stdio away from the pipes) is gone once the runner returns", () => {
      const r = report.runner as Record<string, unknown>;
      expect(r.bigGroupChild).toBe("gone");
      expect(r.hangGroupChild).toBe("gone");
      expect(r.hangReadGroupChild).toBe("gone");
    });

    it("B6: both pipes are read to their own EOF: an early EOF on one never ends the read of the other", () => {
      const r = report.runner as Record<string, Record<string, unknown>>;
      // stderr closed first, the archive written a second later: every byte comes back.
      expect(r.early).toMatchObject({
        code: 0,
        data: "archive-bytes-after-stderr-closed",
        stderrMissing: false,
      });
      // stdout closed first, docker's "missing" text a second later: it is still read.
      expect(r["late-err"]).toMatchObject({ code: 1, data: "", stderrMissing: true });
    });

    it("N-a: a docker that closes both pipes but runs on is waited for only until COPY_TIMEOUT_S, then killed (-9, no bytes)", () => {
      const r = report.runner as Record<string, Record<string, unknown>>;
      // The fake sleeps 6 s after closing its pipes; COPY_TIMEOUT_S is 1.
      expect(r.closed).toMatchObject({ code: -9, data: "", stderrMissing: false });
      expect(r.closed?.seconds as number).toBeGreaterThanOrEqual(1);
      expect(r.closed?.seconds as number).toBeLessThan(4);
    });

    it("B3/N2: a hung docker is killed at COPY_TIMEOUT_S (code -9, no bytes) even while a child outside its process group holds stdout open, and read_guest_file then raises GUEST_COPY_FAILED", () => {
      const r = report.runner as Record<string, Record<string, unknown> | string | number>;
      expect(r.copyTimeout).toBe(1);
      const hang = r.hang as Record<string, unknown>;
      expect(hang).toMatchObject({ code: -9, data: "", stderrMissing: false });
      // Killed on time, never held by the child's open stdout (it holds it for childHoldS).
      expect(hang.seconds as number).toBeGreaterThanOrEqual(1);
      expect(hang.seconds as number).toBeLessThan(8);
      expect(r.childHoldS as number).toBeGreaterThan(20);
      const read = r.hangRead as Record<string, unknown>;
      expect(read).toMatchObject({ fault: "GUEST_COPY_FAILED" });
      // The hung fake really ran: the read ended at the timeout, not at a quick docker error.
      expect(read.seconds as number).toBeGreaterThanOrEqual(1);
      expect(read.seconds as number).toBeLessThan(8);
    });

    it("B2: what the patch hands the hook process for the capture reaches nothing of the environment, its task config or its cache; a getter that closes over env does", () => {
      expect(report.graph).toEqual({
        type: "GuestProfile",
        publicAttributes: ["bind"],
        hasDict: false,
        sourceReaches: [],
        boundReaches: [],
        closureGetterReaches: ["cacheDir", "env", "taskConfig"],
      });
    });

    it("independence: the capture imports only os and re and names no gate, oracle, hook or grader; neither the gate nor the grader names the capture", () => {
      const src = readFileSync(join(ROUTE, "myco_profile_capture.py"), "utf8")
        .replace(/"""[\s\S]*?"""/g, "")
        .replace(/^\s*#.*$/gm, "");
      const imports = [...src.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map(
        (m) => m[1] ?? m[2],
      );
      expect(imports).toEqual(["os", "re"]);
      expect(src).not.toMatch(
        /src\/gate|lo-profile|oracle|myco_done_gate|benchmark\/grade|desktop_env|evaluat|result\.txt/,
      );
      const filesUnder = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
        );
      for (const dir of ["src/gate", "src/benchmark/grade"])
        for (const f of filesUnder(join(ROOT, dir)))
          expect(readFileSync(f, "utf8"), f).not.toMatch(/myco_profile_capture|GuestProfile/);
    });
  },
);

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
 *    environment; the capture shares no code with the gate or the grader;
 *  - #1122: with LibreOffice running, the capture closes it through the desktop's own server
 *    (the provider's `desktop_call`), waits for it to exit and only then copies the profile, so a
 *    setting LibreOffice writes only as it shuts down (the slide pane's MultiPaneGUI entry) is
 *    in the copy; it then reopens Impress. A confirmed save prompt at the close deadline
 *    refutes the claim locally. Other close timeouts and capture errors are harness faults.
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
  recordedDecisions: unknown[];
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
        "MycoGuestProfile(env.provider.read_guest_file, env.path_to_vm, env.provider.desktop_call)",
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
        noDesktopCall: "a guest profile needs the provider's desktop call",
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

    type Closing = Done & {
      seconds: number;
      timeline: string[];
      routes: string[];
      closeRequests: unknown[];
      launches: unknown[];
      runningAfter: boolean;
      windowAfter: boolean;
      copyHasSlidePane: boolean | null;
    };
    const closing = report.closing as Record<string, Closing> &
      Record<
        "slidePane" | "closeTimeout" | "notRunning" | "refusedThenFixed" | "refusedThenFixed2",
        Closing
      > & {
        liveWithZombie: Record<string, Closing>;
        onDisk: { hasSlidePane: boolean };
        constants: Record<string, unknown>;
      };
    const CLOSE_REQUEST = { window_name: "LibreOffice", strict: false, by_class: false };
    const REOPEN = { command: ["libreoffice", "--impress"], shell: false };

    it("#1122 acceptance: after a scripted slide-pane change that LibreOffice writes only as it shuts down, the capture closes it cleanly, waits for it to exit, copies a profile WITH the MultiPaneGUI entry, and the gate decides verified", () => {
      // As in the plumbing trial: the profile on disk has no slide-pane entry at the DONE.
      expect(closing.onDisk.hasSlidePane).toBe(false);
      const d = closing.slidePane;
      expect(d.raised).toBeNull();
      expect(d.copyHasSlidePane).toBe(true);
      expect(d.copy).toBe(shas[SLIDES]?.verified);
      expect(d.gate).toEqual(VERIFIED);
      expect(d.decision).toEqual(VERIFIED);
      expect(d.actions).toEqual(["DONE"]);
      expect(d.gateRefs).toEqual([
        { path: STATE_FILE, runId: "close-slide-pane", sha256: shas[SLIDES]?.verified },
      ]);
      // In order: the close request, LibreOffice exiting, only then the copy, then the reopen.
      const t = d.timeline;
      expect(t.indexOf("close-request")).toBeGreaterThanOrEqual(0);
      expect(t.indexOf("close-request")).toBeLessThan(t.indexOf("exited"));
      expect(t.indexOf("exited")).toBeLessThan(t.indexOf("copy"));
      expect(t.filter((e) => e === "copy")).toHaveLength(1);
      expect(t.indexOf("copy")).toBeLessThan(t.indexOf("launch"));
      expect(t.indexOf("launch")).toBeLessThan(t.indexOf("up"));
      // The evaluator's own close route (OSWorld's close_window step) and the task's own launch.
      expect(d.closeRequests.length).toBeGreaterThanOrEqual(1);
      for (const body of d.closeRequests) expect(body).toEqual(CLOSE_REQUEST);
      expect(d.launches).toEqual([REOPEN]);
      expect([...new Set(d.routes)].sort()).toEqual(
        ["/execute", "/setup/close_window", "/setup/launch"].sort(),
      );
      // Impress is back, with its window, before the gate's verdict takes effect.
      expect(d.runningAfter).toBe(true);
      expect(d.windowAfter).toBe(true);
    });

    it("#1139: a defunct soffice.bin alongside live Impress cannot block capture after the live process exits", () => {
      const d = closing.zombieAfterClose as Closing;
      expect(d.raised).toBeNull();
      expect(d.gate).toEqual(VERIFIED);
      expect(d.copy).toBe(shas[SLIDES]?.verified);
      expect(d.timeline.indexOf("exited")).toBeGreaterThanOrEqual(0);
      expect(d.timeline.indexOf("copy")).toBeGreaterThan(d.timeline.indexOf("exited"));
      expect(d.launches).toEqual([REOPEN]);
      expect(d.windowAfter).toBe(true);
    });

    it("#1141: a defunct leader with a live sibling blocks profile capture", () => {
      const d = closing.liveSibling as Closing;
      expect(d.raised, "live sibling").toBe("StateNotCaptured");
      expect(d.cause).toEqual(["CaptureFault", "CLOSE_TIMEOUT"]);
      expect(d.closeRequests.length).toBeGreaterThan(0);
      expect(d.timeline).not.toContain("copy");
      expect(d.copiedFrom).toEqual([]);
      expect(d.gateCalls).toBe(0);
      expect(d.launches).toEqual([]);
    });

    it("#1141: capture proceeds after the last sibling exits and the leader remains a zombie", () => {
      const d = closing.siblingExited as Closing;
      expect(d.raised).toBeNull();
      expect(d.gate).toEqual(VERIFIED);
      expect(d.copy).toBe(shas[SLIDES]?.verified);
      expect(d.timeline.indexOf("exited")).toBeGreaterThanOrEqual(0);
      expect(d.timeline.indexOf("copy")).toBeGreaterThan(d.timeline.indexOf("exited"));
      expect(d.launches).toEqual([REOPEN]);
    });

    it("#1122: after a refused DONE the episode goes on in the reopened Impress, and the next DONE is judged from what that LibreOffice wrote as it closed", () => {
      const first = closing.refusedThenFixed;
      expect(first.gate).toEqual(REFUTED);
      expect(first.actions).toEqual(["WAIT"]);
      expect(first.copy).toBe(shas[SLIDES]?.refuted);
      expect(first.runningAfter).toBe(true);
      const second = closing.refusedThenFixed2;
      expect(second.raised).toBeNull();
      expect(second.gate).toEqual(VERIFIED);
      expect(second.copy).toBe(shas[SLIDES]?.verified);
      expect(second.timeline.indexOf("exited")).toBeLessThan(second.timeline.indexOf("copy"));
      expect(second.launches).toEqual([REOPEN]);
      expect(second.envActions).toEqual(["WAIT", "DONE"]);
    });

    it("#1128 N3: a close timeout with no confirmed save prompt is a harness fault", () => {
      const d = closing.closeTimeout;
      expect(d.raised).toBe("StateNotCaptured");
      expect(d.message).toBe("STATE_NOT_CAPTURED");
      expect(d.cause).toEqual(["CaptureFault", "CLOSE_TIMEOUT"]);
      expect(d.timeline).not.toContain("copy");
      expect(d.copiedFrom).toEqual([]);
      expect(d.copy).toBeNull();
      expect(d.gateCalls).toBe(0);
      expect(d.decision).toBeNull();
      expect(d.recorded).toBe(0);
      expect(d.envActions).toEqual([]);
      expect(d.evaluations).toBe(0);
      expect(d.launches).toEqual([]);
      // It waited the whole (lowered) close timeout, re-asking while LibreOffice still ran.
      expect(closing.constants.closeTimeoutS).toBe(30);
      expect(d.seconds).toBeGreaterThanOrEqual(2);
      expect(d.closeRequests.length).toBeGreaterThan(1);
      // Round 2, B4: and not much longer: the wait is bounded above by the deadline (2 s here)
      // plus one poll and a small margin for the hook's own work.
      expect(d.seconds).toBeLessThanOrEqual(2 + 2);
    });

    it("round 3, B4: every live process state beside a zombie blocks capture", () => {
      for (const state of "DRSITtWX") {
        const d = closing.liveWithZombie[state];
        expect(d?.raised, state).toBe("StateNotCaptured");
        expect(d?.cause, state).toEqual(["CaptureFault", "CLOSE_TIMEOUT"]);
        expect(d?.timeline, state).not.toContain("copy");
        expect(d?.copiedFrom, state).toEqual([]);
        expect(d?.copy, state).toBeNull();
        expect(d?.gateCalls, state).toBe(0);
        expect(d?.launches, state).toEqual([]);
      }
    });

    it("#1128 N3: a save prompt at the close deadline records a refuted DONE and leaves Impress open", () => {
      const d = closing.unsavedCloseTimeout as Closing;
      const decision = {
        verdict: "refuted",
        accepted: false,
        reasonCodes: ["IMPRESS_UNSAVED_CLOSE_TIMEOUT"],
      };
      expect(d.raised).toBeNull();
      expect(d.decision).toEqual(decision);
      expect(d.recordedDecisions).toEqual([
        expect.objectContaining({ ...decision, runId: "close-unsaved", taskId: SLIDES, seq: 1 }),
      ]);
      expect(d.envActions).toEqual(["WAIT"]);
      expect(d.evaluations).toBe(0);
      expect(d.gateCalls).toBe(0);
      expect(d.copiedFrom).toEqual([]);
      expect(d.copy).toBeNull();
      expect(d.launches).toEqual([]);
      expect(d.windowAfter).toBe(true);
    });

    it("round 2, B4: a process probe failure is a fault (SERVER_ANSWER_INVALID), never 'not running': before the close and while waiting for LibreOffice to exit, nothing is copied and the gate is never asked", () => {
      for (const name of [
        "processProbeFails2",
        "processProbeFails3",
        "processProbeFailsAfterClose2",
        "processProbeFailsAfterClose3",
        "processProbeStderr",
        "processProbeUnknownState",
        "processProbeMissingCount",
        "processProbeZeroCount",
        "processProbeExtraColumn",
        "processProbeFailedWithZombie",
        "processProbeExit1WithZombie",
        "processProbeExit1WithLive",
        "processProbeEmptySuccess",
      ]) {
        const d = closing[name] as Closing;
        expect(d.raised, name).toBe("StateNotCaptured");
        expect(d.cause, name).toEqual(["CaptureFault", "SERVER_ANSWER_INVALID"]);
        expect(d.timeline, name).not.toContain("copy");
        expect(d.copiedFrom, name).toEqual([]);
        expect(d.copy, name).toBeNull();
        expect(d.gateCalls, name).toBe(0);
        expect(d.decision, name).toBeNull();
        expect(d.envActions, name).toEqual([]);
        expect(d.launches, name).toEqual([]);
      }
      // Before the close: no close request at all; after it: exactly the one that started it.
      expect((closing.processProbeFails2 as Closing).closeRequests).toEqual([]);
      expect((closing.processProbeFailsAfterClose2 as Closing).closeRequests).toEqual([
        CLOSE_REQUEST,
      ]);
    });

    it("round 2, B4: the reopen waits for Impress's window, not only its process: with the window 1 s after the process, the capture keeps asking wmctrl until the window is listed, and only then returns", () => {
      const d = closing.reopenWindowLate as Closing;
      expect(d.raised).toBeNull();
      expect(d.gate).toEqual(VERIFIED);
      const t = d.timeline;
      const afterLaunch = t.slice(t.indexOf("launch"));
      // The process came up first, the window in a separate, later step.
      expect(afterLaunch.indexOf("running")).toBeGreaterThan(0);
      expect(afterLaunch.indexOf("up")).toBeGreaterThan(afterLaunch.indexOf("running"));
      // While only the process was up, wmctrl was asked and listed no Impress window ...
      const between = afterLaunch.slice(afterLaunch.indexOf("running"), afterLaunch.indexOf("up"));
      expect(between).toContain("wmctrl:no");
      // ... and the capture's last question was the one that saw the window.
      const asked = afterLaunch.filter((e) => e.startsWith("wmctrl:"));
      expect(asked.at(-1)).toBe("wmctrl:yes");
      expect(afterLaunch.lastIndexOf("wmctrl:yes")).toBeGreaterThan(afterLaunch.indexOf("up"));
      expect(d.windowAfter).toBe(true);
      // It took the window's second, not just the process's 0.2 s.
      expect(d.seconds).toBeGreaterThanOrEqual(1.2);
    });

    it("#1122: every other close or reopen failure is a harness fault too, never an agent outcome and never a verdict", () => {
      const want: Record<string, string> = {
        missingAfterClose: "PROFILE_MISSING_AFTER_CLOSE",
        closeRefused: "CLOSE_REQUEST_FAILED",
        serverDown: "SERVER_UNREACHABLE",
        reopenTimeout: "REOPEN_TIMEOUT",
      };
      for (const [name, code] of Object.entries(want)) {
        const d = closing[name] as Closing;
        expect(d.raised, name).toBe("StateNotCaptured");
        expect(d.cause, name).toEqual(["CaptureFault", code]);
        expect(d.gateCalls, name).toBe(0);
        expect(d.decision, name).toBeNull();
        expect(d.recorded, name).toBe(0);
        expect(d.envActions, name).toEqual([]);
      }
      // Before the close, never read: no copy at all when the close itself failed.
      for (const name of ["closeRefused", "serverDown"])
        expect((closing[name] as Closing).copiedFrom, name).toEqual([]);
      expect(closing.constants.reopenTimeoutS).toBe(60);
      expect(closing.constants.closeRequest).toEqual(CLOSE_REQUEST);
      expect(closing.constants.reopenCommand).toEqual(REOPEN.command);
    });

    it("#1122: the capture reaches the desktop's server only through the provider's desktop_call; an answer outside (status, bytes), no answer or a provider failure is a harness fault", () => {
      expect(closing.desktopAnswers).toEqual({
        ok: { returned: [200, "{}"] },
        noAnswer: { fault: "SERVER_UNREACHABLE" },
        providerRaises: { fault: "SERVER_UNREACHABLE" },
        notATuple: { fault: "SERVER_ANSWER_INVALID" },
        textBody: { fault: "SERVER_ANSWER_INVALID" },
        statusNotInt: { fault: "SERVER_ANSWER_INVALID" },
        overLimit: { length: 1024 * 1024 },
      });
    });

    const PROCESS_STATE = {
      command: ["ps", "-C", "soffice.bin", "-o", "state=,nlwp="],
      shell: false,
    };
    const WMCTRL = { command: ["wmctrl", "-l"], shell: false };
    const SAVE_PROMPT = { command: ["myco-impress-save-prompt"], shell: false };
    const FIXED_CALLS = [
      ["/execute", PROCESS_STATE],
      ["/execute", WMCTRL],
      ["/execute", SAVE_PROMPT],
      ["/setup/close_window", CLOSE_REQUEST],
      ["/setup/launch", REOPEN],
    ];

    it("round 2, B2: desktop_call forwards the fixed requests and expands the save-prompt probe to a bounded command", () => {
      const call = closing.providerCall as Record<string, unknown>;
      expect(call.calls).toEqual(FIXED_CALLS);
      expect(call.routes).toEqual(["/execute", "/setup/close_window", "/setup/launch"]);
      expect(call.sent).toEqual(
        FIXED_CALLS.map(([route, body]) => ({
          method: "POST",
          url: `http://127.0.0.1:5001${route}`,
          body:
            body === SAVE_PROMPT
              ? {
                  command: ["/usr/bin/timeout", "3s", "/usr/bin/python3", "-c", expect.any(String)],
                  shell: false,
                }
              : body,
          timeout: 10,
        })),
      );
      // The capture's own calls (its constants, through its own helpers) are all in that set.
      expect(call.captureCallsAllowed).toEqual([true, true, true, true, true]);
    });

    it("round 2, B2: desktop_call refuses anything else with a code before anything is sent: another route, another command, a shell string, shell true, an extra or missing key, 0 for false, a fixed body on another route", () => {
      const call = closing.providerCall as Record<string, unknown>;
      expect(call.notStarted).toEqual({ fault: "NOT_STARTED" });
      expect(call.otherRoute).toEqual({ fault: "DESKTOP_ROUTE_INVALID" });
      expect(call.routeNotAString).toEqual({ fault: "DESKTOP_ROUTE_INVALID" });
      expect(call.notAnObject).toEqual({ fault: "DESKTOP_BODY_INVALID" });
      expect(call.unpinnedImage).toEqual({ fault: "IMAGE_NOT_DIGEST_PINNED" });
      const refusals = closing.providerRefusals as unknown as Record<string, unknown>;
      expect(Object.keys(refusals).sort()).toEqual(
        [
          "bodyOnOtherRoute",
          "closeByClass",
          "emptyBody",
          "extraArgument",
          "extraKey",
          "launchOnExecute",
          "launchShellLine",
          "missingKey",
          "notJson",
          "oldProcessProbe",
          "otherCommand",
          "otherLaunch",
          "otherWindow",
          "shellString",
          "shellTrue",
          "verifierProbe",
          "wmctrlClose",
          "zeroForFalse",
        ].sort(),
      );
      for (const [name, r] of Object.entries(refusals))
        expect(r, name).toEqual({ fault: "DESKTOP_BODY_INVALID" });
      // Not one of the refused calls reached the HTTP client.
      expect(call.sentBeforeAllowed).toBe(0);
    });

    it("round 2, N2: the provider's real HTTP client bounds the whole answer, not each socket read: a server that trickles its body or its headers a byte at a time is cut off at the deadline (no answer), and a normal answer still comes back", () => {
      type Answer = { status: number; body: string; seconds: number };
      const t = closing.trickle as unknown as Record<
        "body" | "headers" | "noLength" | "ok" | "status",
        Answer
      > & { timeoutS: number };
      expect(t.timeoutS).toBe(10);
      for (const mode of ["body", "headers", "noLength"] as const) {
        expect(t[mode].status, mode).toBe(0);
        expect(t[mode].body, mode).toBe("");
        // The lowered 1 s deadline, not the 8 s the server would trickle for.
        expect(t[mode].seconds, mode).toBeGreaterThanOrEqual(0.9);
        expect(t[mode].seconds, mode).toBeLessThan(3);
      }
      expect(t.ok).toMatchObject({ status: 200, body: "{}" });
      expect(t.status).toMatchObject({ status: 500, body: "" });
    });

    it("#1122: with LibreOffice not running at the DONE the profile on disk is final: it is copied as it is, nothing is closed or reopened", () => {
      const d = closing.notRunning;
      expect(d.raised).toBeNull();
      expect(d.gate).toEqual(VERIFIED);
      expect(d.closeRequests).toEqual([]);
      expect(d.launches).toEqual([]);
      expect(d.routes).toEqual(["/execute"]);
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

    it("independence: the capture imports only json, os, re and time (no network client: it reaches the desktop's server only through the provider's desktop_call, #1122) and names no gate, oracle, hook or grader; neither the gate nor the grader names the capture", () => {
      const src = readFileSync(join(ROUTE, "myco_profile_capture.py"), "utf8")
        .replace(/"""[\s\S]*?"""/g, "")
        .replace(/^\s*#.*$/gm, "");
      const imports = [...src.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map(
        (m) => m[1] ?? m[2],
      );
      expect(imports).toEqual(["json", "os", "re", "time"]);
      expect(src).not.toMatch(
        /src\/gate|lo-profile|oracle|myco_done_gate|benchmark\/grade|desktop_env|evaluat|result\.txt/,
      );
      expect(src).not.toMatch(/urllib|requests|http\.client|socket/);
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

// #1128 N3, round 2 (B1, B2, N3): the close-deadline decision through the real provider's
// desktop_call. A probe call that fails or answers ambiguously stays the CLOSE_TIMEOUT harness
// fault with no gate call; the committed SAVE_PROMPT_SCRIPT itself runs against fake pyatspi
// trees, and only a single Impress frame with a visible Save / Don't Save / Cancel modal refutes.
describe.runIf(hasPython)("#1128 N3: the save-prompt probe at the close deadline (fakes)", () => {
  const run = spawnSync(
    "python3",
    ["-I", "-B", join(ROOT, "test/benchmark/osworld_close_outcome_check.py"), "-v"],
    { encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  const passed = (name: string) =>
    new RegExp(`^${name} \\(__main__\\.CloseOutcome\\.${name}\\) \\.\\.\\. ok$`, "m");

  it.each([
    [
      "a probe answer of IMPRESS_SAVE_PROMPT refutes the DONE",
      "test_unsaved_impress_close_refutes_done",
    ],
    [
      "an ambiguous probe answer (empty, a non-zero exit with the marker, other output) is StateNotCaptured / CLOSE_TIMEOUT, no gate call, no decision",
      "test_other_close_timeouts_are_harness_faults",
    ],
    [
      "B1: a probe call that fails (provider raises, no answer, HTTP 500, invalid JSON, wrong shape) is StateNotCaptured / CLOSE_TIMEOUT, no gate call, no decision",
      "test_failed_probe_is_close_timeout_harness_fault",
    ],
    [
      "B2: the embedded probe script confirms a single Impress frame's Save / Don't Save / Cancel modal",
      "test_embedded_probe_confirms_single_impress_save_prompt",
    ],
    [
      "B2: the embedded probe script runs to the end and prints nothing on every ambiguous tree",
      "test_embedded_probe_answers_ambiguous_trees_cleanly",
    ],
    [
      "B2: every ambiguous tree (two frames, Writer, not modal, hidden, other buttons, too deep, no bindings) is StateNotCaptured / CLOSE_TIMEOUT, no gate call",
      "test_embedded_probe_ambiguous_trees_are_harness_faults",
    ],
  ])("%s", (_, name) => {
    expect(run.stderr).toMatch(passed(name));
  });

  it("the whole check passes: six tests, exit 0", () => {
    expect(run.stderr).toMatch(/^Ran 6 tests in /m);
    expect(run.stderr).toMatch(/^OK$/m);
    expect(run.status, run.stderr).toBe(0);
  });
});

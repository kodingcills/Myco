/**
 * Purpose: pin how the C1 Windows guest names a file (#1224 slice 5b-1, round 2, B1), so a host
 * name that Win32 would rewrite or read as a device is refused, and two names that are one file
 * on the guest compare equal.
 */
import { describe, expect, it } from "vitest";
import { win32PathKey, win32SegmentProblem } from "../../src/policy/win32-name.ts";

describe("win32SegmentProblem: a segment must name exactly itself on Windows", () => {
  it.each([
    "fixture.csv",
    "qty.csv",
    "sheets",
    "c1-run",
    "CONSOLE.csv",
    "NULL",
    "COM10",
    "LPT.csv",
    "auxiliary.csv",
    ".hidden",
    "a.b.c",
  ])("%j is a plain name", (segment) => {
    expect(win32SegmentProblem(segment)).toBeUndefined();
  });

  it.each([
    ["fixture.csv.", "a trailing dot"],
    ["fixture.csv..", "two trailing dots"],
    ["data.", "a folder name with a trailing dot"],
    ["fixture.csv ", "a trailing space"],
    ["fixture.csv. ", "a trailing dot and space"],
    ["NUL", "a device"],
    ["nul", "a device in lower case"],
    ["CON", "a device"],
    ["PRN.txt", "a device with an extension"],
    ["AUX.tar.gz", "a device with two extensions"],
    ["COM1", "a serial port"],
    ["COM1.csv", "a serial port with an extension"],
    ["com9.csv", "a serial port in lower case"],
    ["COM0", "COM0, refused to fail closed"],
    ["LPT1", "a printer port"],
    ["LPT9.xlsx", "a printer port with an extension"],
    ["NUL .csv", "a device with a space before the extension"],
    ["CONIN$", "the console input"],
    ["FIXTUR~1.CSV", "an 8.3 short name"],
    ["fixture.csv:x", "an alternate data stream"],
    ["fixture.csv::$DATA", "the default data stream"],
    ["a\\b", "a backslash"],
    ["a/b", "a slash"],
    ["a*b", "a wildcard"],
    ["a\u0001b", "a control character"],
    [".", "the current folder"],
    ["..", "the parent folder"],
    ["", "an empty segment"],
  ])("%j is refused (%s)", (segment) => {
    expect(win32SegmentProblem(segment)).toBeTypeOf("string");
  });

  // #1286 round 1, B1: these names are refused by the safe-id rule before `win32SegmentProblem`
  // is asked on the plan path, so only a direct row pins the superscript digits and the console
  // names in `DEVICE`. Each is a plain name to every other check here: no reserved character,
  // no short name, no trailing dot or space.
  it.each([
    ["COM¹", "a serial port with a superscript digit"],
    ["COM².csv", "a superscript serial port with an extension"],
    ["com³", "a superscript serial port in lower case"],
    ["LPT³", "a printer port with a superscript digit"],
    ["LPT¹.txt", "a superscript printer port with an extension"],
    ["CONOUT$", "the console output"],
    ["conout$.log", "the console output in lower case with an extension"],
    ["CONIN$.csv", "the console input with an extension"],
  ])("%j names a Windows device (%s)", (segment) => {
    expect(win32SegmentProblem(segment)).toBe("a segment naming a Windows device");
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a number", 7],
    ["array-wrapped", ["fixture.csv"]],
    ["an object", { name: "fixture.csv" }],
  ])("a malformed segment (%s) fails closed", (_name, segment) => {
    expect(win32SegmentProblem(segment)).toBeTypeOf("string");
  });
});

describe("win32PathKey: two names that are one file on the guest share a key", () => {
  it.each([
    ["/run/fixture.csv", "/run/fixture.csv."],
    ["/run/fixture.csv", "/run/fixture.csv "],
    ["/run/fixture.csv", "/run/FIXTURE.CSV. . "],
    ["/run/data/fixture.csv", "/run/data./fixture.csv"],
    ["/run/data/fixture.csv", "/run/DATA . /Fixture.Csv"],
    ["C:\\myco\\run\\fixture.csv", "C:/myco/run/fixture.csv."],
  ])("%j and %j are one file", (a, b) => {
    expect(win32PathKey(a)).toBe(win32PathKey(b));
  });

  it.each([
    ["/run/fixture.csv", "/run/fixture.csv.csv"],
    ["/run/fixture.csv", "/run/fixture"],
    ["/run/data/fixture.csv", "/run/data2/fixture.csv"],
    ["/run/fixture.csv", "/run/.fixture.csv"],
  ])("%j and %j are different files", (a, b) => {
    expect(win32PathKey(a)).not.toBe(win32PathKey(b));
  });
});

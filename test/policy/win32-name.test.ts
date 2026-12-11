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

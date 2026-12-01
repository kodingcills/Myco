/**
 * #910 item 2: the grader's independence comment names which gate each line is about.
 *
 * The old comment said "the gate reads the live document over UNO". That is M1's oracle
 * (`src/verify/uno-verifier.ts`). The R1 `myco.gate/v1` gate decides from the captured
 * document's bytes. This pins the corrected header and checks the facts it cites.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

function header(src: string): string {
  const end = src.indexOf("*/");
  expect(end).toBeGreaterThan(0);
  return src
    .slice(0, end)
    .replace(/\n \* ?/g, " ")
    .replace(/\s+/g, " ");
}

describe("grade.ts independence comment (#910)", () => {
  const h = header(read("src/benchmark/grade/grade.ts"));

  it("attributes the live-UNO observation to M1's oracle, not to the R1 gate", () => {
    expect(h).not.toContain("the gating oracle is `src/verify/uno-verifier.ts`");
    expect(h).toMatch(
      /different observation, M1's oracle only \(`src\/verify\/uno-verifier\.ts`\): it reads the live document over UNO/,
    );
  });

  it("says the R1 myco.gate/v1 gate decides from the captured document's bytes", () => {
    expect(h).toMatch(
      /The R1 gate \(`myco\.gate\/v1`\) does NOT differ here: it too decides from the captured document's bytes/,
    );
    expect(h).toContain("`src/gate/families.ts`");
    expect(h).toContain("`src/gate/xlsx-document.ts`");
  });

  it("the facts it cites hold: the R1 gate reads bytes with its own parsers and task intent", () => {
    const families = read("src/gate/families.ts");
    expect(families).toContain("an oracle over the persisted bytes");
    const calc = read("src/gate/calc-document.ts");
    expect(calc).toContain('from "./xlsx-document.ts"');
    expect(calc).toContain('from "../tasks/intent.ts"');
    expect(calc).toContain('from "../tasks/fixture.ts"');
    expect(calc).not.toContain("verify/uno-verifier");
    expect(read("src/verify/uno-verifier.ts")).toMatch(/UNO|uno/);
  });
});

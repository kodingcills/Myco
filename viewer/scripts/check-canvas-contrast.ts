// Prints the canvas palette's WCAG contrast table and exits 1 if any pair is below its floor.
// Run: node viewer/scripts/check-canvas-contrast.ts  (the same check runs in test/canvas-contrast.test.ts)
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import { checkCanvasContrast } from "../src/canvas/canvas-contrast.ts";

const c = tokens.color.canvas;
const rows = checkCanvasContrast({
  bg: c.bg,
  surface1: c.surface1,
  surface2: c.surface2,
  surface3: c.surface3,
  control: c.control,
  borderStrong: c.border.strong,
  accent: c.accent,
  text: c.text,
  verdict: c.verdict,
});
process.stdout.write("| fg | bg | kind | ratio | floor | pass |\n|---|---|---|---|---|---|\n");
for (const r of rows) {
  process.stdout.write(
    `| ${r.fgName} ${r.fg} | ${r.bgName} ${r.bg} | ${r.kind} | ${r.ratio.toFixed(2)} | ${r.floor} | ${r.pass ? "yes" : "NO"} |\n`,
  );
}
process.exitCode = rows.every((r) => r.pass) ? 0 : 1;

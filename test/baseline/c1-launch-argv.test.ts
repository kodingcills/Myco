/**
 * #1224 run c1-live-001-r2: the plan run's Calc launch (`launchCalc`, shared with the C1 sweep)
 * opened a `.csv` working copy with no input filter, so Calc stopped at its "Text Import"
 * dialog and UNO never answered. A `.csv` document now opens with the R1 capture path's CSV
 * filter (`calcOpenArgv`, src/pilot/vm-capture.ts); the sweep's `.xlsx` argv is unchanged, and
 * the UNO port stays the plan run's 2002.
 */
import { describe, expect, it } from "vitest";
import {
  C1_CSV_INFILTER,
  C1_UNO_SOCKET,
  calcLaunchArgv,
  launchCalc,
} from "../../src/baseline/c1-guest.ts";
import { calcOpenArgv } from "../../src/pilot/vm-capture.ts";

const SOFFICE = "C:\\Program Files\\LibreOffice\\program\\soffice.exe";
const CSV = "C:\\myco\\plan-runs\\c1-live-001-r2\\name-edit.csv";
const XLSX = "C:\\Users\\myco\\Desktop\\trial-3\\fixture.xlsx";

async function launched(document: string, socket?: string): Promise<string[]> {
  const seen: string[][] = [];
  await launchCalc(
    {
      launch: async (argv: string[]) => {
        seen.push(argv);
        return 0;
      },
    },
    document,
    socket,
  );
  expect(seen).toHaveLength(1);
  return seen[0] as string[];
}

describe("launchCalc opens a .csv without the Text Import dialog", () => {
  it("a .csv working copy gets the CSV infilter right before the document, on port 2002", async () => {
    expect(await launched(CSV)).toEqual([
      SOFFICE,
      "--accept=socket,host=127.0.0.1,port=2002;urp;",
      "--norestore",
      "--nologo",
      "--infilter=CSV:44,34,76,1",
      CSV,
    ]);
    expect(C1_UNO_SOCKET).toBe("2002");
  });

  it.each(["NAME-EDIT.CSV", "a.Csv"])("the extension is matched in any case (%s)", async (name) => {
    expect(await launched(`C:\\myco\\plan-runs\\r\\${name}`)).toContain(C1_CSV_INFILTER);
  });

  it.each([XLSX, "C:\\x\\notes.csv.xlsx", "C:\\x\\csv", "C:\\x\\data.tsv"])(
    "a document that is not a .csv gets no filter: the sweep's argv is unchanged (%s)",
    async (doc) => {
      expect(await launched(doc)).toEqual([
        SOFFICE,
        "--accept=socket,host=127.0.0.1,port=2002;urp;",
        "--norestore",
        "--nologo",
        doc,
      ]);
    },
  );

  it("an explicit socket is kept with the filter (the sweep passes its own)", async () => {
    const argv = await launched(CSV, "2017");
    expect(argv).toContain("--accept=socket,host=127.0.0.1,port=2017;urp;");
    expect(argv).toContain(C1_CSV_INFILTER);
  });

  it("the filter is the R1 capture path's, byte for byte, in the same place", () => {
    const r1 = calcOpenArgv(CSV);
    const plan = calcLaunchArgv(CSV);
    const r1Filter = r1.find((a) => a.startsWith("--infilter="));
    expect(r1Filter).toBe(C1_CSV_INFILTER);
    expect(plan.indexOf(C1_CSV_INFILTER)).toBe(plan.length - 2);
    expect(r1.indexOf(C1_CSV_INFILTER)).toBe(r1.length - 2);
    // Same argv apart from the UNO port each path uses (both are 2002 today).
    expect(plan).toEqual([...r1]);
  });
});

// #1224 run c1-live-001-r5: the plan run launches Calc on its own user profile (format warning
// off). Only the plan run passes one; the C1 sweep (the API arm) and the R1 capture path don't.
describe("a Calc user profile goes on the argv only when the caller names one", () => {
  const PROFILE = "C:\\myco\\plan-profiles\\c1-live-001-r6";

  it("with a profile: -env:UserInstallation as a file:/// URL, after --nologo and before the filter", async () => {
    const seen: string[][] = [];
    await launchCalc(
      {
        launch: async (argv: string[]) => {
          seen.push(argv);
          return 0;
        },
      },
      CSV,
      C1_UNO_SOCKET,
      { userInstallation: PROFILE },
    );
    const expected = [
      SOFFICE,
      "--accept=socket,host=127.0.0.1,port=2002;urp;",
      "--norestore",
      "--nologo",
      "-env:UserInstallation=file:///C:/myco/plan-profiles/c1-live-001-r6",
      "--infilter=CSV:44,34,76,1",
      CSV,
    ];
    expect(seen).toEqual([expected]);
    expect(calcLaunchArgv(XLSX, C1_UNO_SOCKET, { userInstallation: PROFILE })).toEqual([
      ...expected.slice(0, 5),
      XLSX,
    ]);
  });

  it("the sweep's argv (no profile) and the R1 capture argv carry no profile, unchanged", async () => {
    for (const doc of [CSV, XLSX]) {
      expect((await launched(doc)).some((a) => a.includes("UserInstallation"))).toBe(false);
      expect(calcOpenArgv(doc).some((a) => a.includes("UserInstallation"))).toBe(false);
    }
    expect(calcOpenArgv(CSV)).toEqual([
      SOFFICE,
      "--accept=socket,host=127.0.0.1,port=2002;urp;",
      "--norestore",
      "--nologo",
      "--infilter=CSV:44,34,76,1",
      CSV,
    ]);
  });
});

/**
 * #1224 run c1-live-001-r2: the plan run's Calc launch (`launchCalc`, shared with the C1 sweep)
 * opened a `.csv` working copy with no input filter, so Calc stopped at its "Text Import"
 * dialog and UNO never answered. A `.csv` document now opens with a CSV filter that starts
 * with the R1 capture path's (`calcOpenArgv`, src/pilot/vm-capture.ts) and, since #1425, adds
 * Text column types and export options; the sweep's `.xlsx` argv is unchanged, and the UNO
 * port stays the plan run's 2002.
 */
import { describe, expect, it } from "vitest";
import {
  C1_CSV_INFILTER,
  C1_UNO_SOCKET,
  calcLaunchArgv,
  launchCalc,
} from "../../src/baseline/c1-guest.ts";
import { calcOpenArgv } from "../../src/pilot/vm-capture.ts";
import { COLUMN_COUNT, FIXTURE_COLUMNS } from "../../src/tasks/fixture.ts";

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
      "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true",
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

  // #1425: C1's filter starts with the R1 capture path's four tokens and adds the column
  // types and export options; the R1 capture argv itself is unchanged. Everything else in the
  // two argvs is the same, in the same place.
  it("the filter extends the R1 capture path's, in the same place; the R1 argv is unchanged", () => {
    const r1 = calcOpenArgv(CSV);
    const plan = calcLaunchArgv(CSV);
    const r1Filter = r1.find((a) => a.startsWith("--infilter="));
    expect(r1Filter).toBe("--infilter=CSV:44,34,76,1");
    expect(C1_CSV_INFILTER.startsWith(`${r1Filter},`)).toBe(true);
    expect(plan.indexOf(C1_CSV_INFILTER)).toBe(plan.length - 2);
    expect(r1.indexOf(r1Filter as string)).toBe(r1.length - 2);
    // Same argv apart from the filter (and the UNO port each path uses; both are 2002 today).
    expect(plan.map((a) => (a === C1_CSV_INFILTER ? r1Filter : a))).toEqual([...r1]);
  });
});

// #1425 (C1 run r15): under `CSV:44,34,76,1` Calc read the salary column as currency and a
// Save quoted every text cell and wrote `$47632.76` as `"$47,632.76"`, so the gate refuted a
// correct edit. Each token that keeps the saved text the seed's text is pinned here.
describe("the C1 CSV filter keeps a Calc re-save in the seed's text format", () => {
  const tokens = C1_CSV_INFILTER.replace("--infilter=CSV:", "").split(",");

  it("is exactly the pinned option string", () => {
    expect(C1_CSV_INFILTER).toBe(
      "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true",
    );
    expect(tokens).toHaveLength(9);
  });

  it("tokens 1-4: comma, double quote, UTF-8, from row 1", () => {
    expect(tokens.slice(0, 4)).toEqual(["44", "34", "76", "1"]);
  });

  it("token 5: every fixture column, 1 to COLUMN_COUNT, imported as Text (2)", () => {
    const pairs = (tokens[4] as string).split("/");
    expect(pairs).toHaveLength(2 * COLUMN_COUNT);
    for (let c = 0; c < COLUMN_COUNT; c++) {
      expect(pairs[2 * c]).toBe(String(c + 1));
      expect(pairs[2 * c + 1]).toBe("2");
    }
    expect(FIXTURE_COLUMNS.map((c) => c.name)).toEqual(["id", "name", "qty", "joined", "salary"]);
  });

  it("token 6: a fixed language (1033), never the guest's locale", () => {
    expect(tokens[5]).toBe("1033");
  });

  it("token 7: export does not quote every text cell; token 9: content as shown", () => {
    expect(tokens[6]).toBe("false");
    expect(tokens[7]).toBe("false");
    expect(tokens[8]).toBe("true");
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
      "--infilter=CSV:44,34,76,1,1/2/2/2/3/2/4/2/5/2,1033,false,false,true",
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

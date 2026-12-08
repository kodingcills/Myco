/**
 * Builds the gate's operator specs for the 115 Hugging Face-dependent OSWorld office tasks
 * of the R1 public path (#1184) and writes them into `src/gate/osworld-tasks.json`, after the
 * entries that file already holds for other families.
 *
 * Independence: every spec below was written from its task's instruction text ALONE (the
 * `instructionSha256` names the text). This script reads no task file: not OSWorld's task
 * configuration, not its evaluator, getters, gold files or output
 * (test/benchmark/independence.test.ts pins that). Each `stateFile` is the guest path of the
 * document the instruction asks to be changed or written, under the run's evidence location
 * (`osworld/home/user/...`). Where the seed document sits comes from
 * `src/gate/osworld-setup-paths.json` (#1191: the setup's download, open and launch paths only,
 * recorded by `scripts/build-osworld-setup-paths.ts`); with the instruction, it is the only task
 * data used. A spec with checks names its `seed`: the sealed copy of the document the setup
 * opened (`osworld/seed/<guest path>`), which the gate compares the saved document with.
 *
 * It also writes `src/osworld-route/myco_document_targets.py`, the runner-side table of what the
 * arm (b) capture copies out of the guest for each task (the `stateFile`'s guest path at DONE,
 * the seed's at the episode's first turn).
 *
 * Run: `pnpm exec tsx scripts/build-osworld-instruction-specs.ts` (writes the JSON);
 *      `... --check` exits 1 when the JSON differs from what this script builds.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  Check,
  InstructionSpec,
  ReaderId,
  UncertainReason,
} from "../src/gate/osworld-instruction.ts";
import { isEntryPoint } from "./entry-point.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const TASKS_JSON = join(ROOT, "src", "gate", "osworld-tasks.json");
/**
 * Where each task's setup puts and opens its document (#1191), recorded from the allowed setup
 * fields only by `scripts/build-osworld-setup-paths.ts`. The only other file this script reads.
 */
export const SETUP_PATHS_JSON = join(ROOT, "src", "gate", "osworld-setup-paths.json");
/** The DONE capture's target table for the runner (#1191), written beside the tasks file. */
export const TARGETS_PY = join(ROOT, "src", "osworld-route", "myco_document_targets.py");
export const FAMILY = "osworld-instruction";

interface SetupPaths {
  readonly downloads: readonly string[];
  readonly open: string | null;
}
const SETUP = (
  JSON.parse(readFileSync(SETUP_PATHS_JSON, "utf8")) as {
    tasks: Record<string, SetupPaths>;
  }
).tasks;

/** What no spec establishes; carried by every spec with checks. */
const UNNAMED =
  "formatting outside the checked targets is not compared with the sealed seed; text, sheets, slides, tables and pictures are (#1191)";

export interface SpecEntry {
  readonly id: string;
  readonly title: string;
  readonly family: string;
  readonly stateFile: string;
  readonly spec: InstructionSpec;
}

type Body = readonly Check[] | { readonly reason: UncertainReason; readonly detail: string };

const unc = (reason: UncertainReason, detail: string) => ({ reason, detail });

/** Readers whose spec compares the saved document with the sealed seed (#1191 part B). */
const SEALED_READERS: ReadonlySet<ReaderId> = new Set(["xlsx-document", "docx", "pptx"]);

/**
 * The guest path the instruction's document is saved at (#1191 part A). `name` is what the
 * instruction table says: the seed's own file name (an edit in place: the path setup opens),
 * another bare file name (an output the instruction names, saved beside the seed, LibreOffice's
 * default folder), or a path with a folder (under the guest user's home, as the instruction
 * says).
 */
export function documentPath(name: string, open: string | null): string {
  if (name.includes("/")) return `/home/user/${name}`;
  if (open === null) throw new Error(`no setup open step for ${name}`);
  const slash = open.lastIndexOf("/");
  return open.slice(slash + 1) === name ? open : `${open.slice(0, slash)}/${name}`;
}

function entry(
  id: string,
  sha: string,
  guestPath: string,
  title: string,
  reader: ReaderId,
  body: Body,
  limits: readonly string[] = [],
): SpecEntry {
  const setup = SETUP[id];
  if (!setup) throw new Error(`no setup paths for ${id}: run build-osworld-setup-paths.ts`);
  const stateFile =
    guestPath === "PROFILE"
      ? "osworld/libreoffice/registrymodifications.xcu"
      : `osworld${documentPath(guestPath, setup.open)}`;
  const sealed = Array.isArray(body) && SEALED_READERS.has(reader);
  if (sealed && setup.open === null) throw new Error(`no seed to seal for ${id}`);
  const spec: InstructionSpec = Array.isArray(body)
    ? {
        reader,
        instructionSha256: sha,
        checks: body as Check[],
        ...(sealed ? { seed: `osworld/seed${setup.open}` } : {}),
        limits: [UNNAMED, ...limits],
      }
    : { reader, instructionSha256: sha, uncertain: body as InstructionSpec["uncertain"] & object };
  return { id, title, family: FAMILY, stateFile, spec };
}

const c = (check: string, params: Record<string, unknown> = {}): Check => ({ check, ...params });

// Reusable reasons.
const SHEET2 = (what: string) =>
  unc(
    "READER_FIRST_SHEET_ONLY",
    `${what}: the result is on a second sheet; the xlsx-document reader reads the first worksheet only`,
  );
const CHART = (what: string) =>
  unc(
    "READER_NO_CHART_OR_PIVOT",
    `${what}: the xlsx-document reader does not read chart, pivot-table or sparkline parts (a workbook holding them is refused)`,
  );
const FORMAT = (what: string) =>
  unc(
    "READER_NO_FORMATTING",
    `${what}: the xlsx-document reader exposes cell values only, not this formatting or sheet property`,
  );

// ---------------------------------------------------------------------------
// Calc (47)
// ---------------------------------------------------------------------------

// One row per task, kept as written so each spec reads next to its task id.
// biome-ignore format: spec table
const CALC: SpecEntry[] = [
  entry("357ef137-7eeb-4c80-a3bb-0951f26a8aff", "1d51483d85d30aa1fd277926ab8f322e2116fbc5a1ef983f58cbc18c5e324c42", "Multiply_Time_Number.xlsx", "OSWorld Calc: total hours times hourly rate", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction does not name the cell to fill or where the two inputs are")),
  entry("42e0a640-4f19-4b28-973d-729602b5a4a7", "28b081761cc1b951be0d31272e93768ea86e45d165e30a43b32f8c24f3f65f17", "NetIncome.xlsx", "OSWorld Calc: revenue and expense totals in Sheet2", "xlsx-document",
    SHEET2("the totals table")),
  entry("51719eea-10bc-4246-a428-ac7c433dd4b3", "329adedf812efbeb197cad572468260d34a4c9f693e138aff2e9179a8db027f8", "BoomerangSales.xlsx", "OSWorld Calc: revenue column and revenue pivot table", "xlsx-document",
    CHART("a pivot table in Sheet2")),
  entry("1954cced-e748-45c4-9c26-9855b97fbc5e", "5ded791026d5653c5f444638a73344f0500da34591ebd420b30da467597a0889", "Invoices.xlsx", "OSWorld Calc: pivot table counting invoice numbers", "xlsx-document",
    CHART("a pivot table in Sheet2")),
  entry("2bd59342-0664-4ccb-ba87-79379096cc08", "7ac065a81fd5cbb2c5fa42c33d926953c863ac461fd1c7a52547402edaf45a1f", "OrderId_Month_Chart.xlsx", "OSWorld Calc: sparklines per order id", "xlsx-document",
    CHART("sparklines in the Chart column")),
  entry("3aaa4e37-dc91-482e-99af-132a612d40f3", "c6cf1a9cd8b1ed43e443569b985c9a3d9d2c8d67cdd500b21576baf156fc8a90", "Export_Calc_to_CSV.csv", "OSWorld Calc: export the sheet to CSV", "none",
    unc("SEED_RELATIVE", "the CSV must hold the sheet's contents as displayed; the gate has no copy of the seed sheet to compare with")),
  entry("1273e544-688f-496b-8d89-3e0f40aa0606", "8c51246d57e693cefa9d56c51a0ea8056a0aa7db98fbb6db150f242b31723f03", "NetIncome.xlsx", "OSWorld Calc: copy the Revenue column to Sheet2", "xlsx-document",
    SHEET2("the copied column")),
  entry("12382c62-0cd1-4bf2-bdc8-1d20bf9b2371", "4a24865cf53703db946e3640502706c1df1f61720716bd5ca43f54448941c00b", "WeeklySales.xlsx", "OSWorld Calc: clustered column chart in Sheet2", "xlsx-document",
    CHART("a chart in Sheet2")),
  entry("f9584479-3d0d-4c79-affa-9ad7afdd8850", "ad5b755aa0730761261e5a4c5b4ce63787a843c90f0ddd21456ad6484580c901", "Quarterly_Product_Sales_by_Zone.xlsx", "OSWorld Calc: fill the missing total rows and columns", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction does not say which rows and columns are the missing totals or what they total")),
  entry("535364ea-05bd-46ea-9937-9f55c68507e8", "5ecd62ddb08db54ce0a5c6ddc5f45409005738e845d2d927f07150bc9d3fc081", "SummerSales.xlsx", "OSWorld Calc: two pivot tables in Sheet2", "xlsx-document",
    CHART("pivot tables in Sheet2")),
  entry("7e429b8d-a3f0-4ed0-9b58-08957d00b127", "f1aeb5fd4984d93f087f5199cd009a417e20d2dd4eb2df160dd0c5e85b2731b3", "VLOOKUP_Fill_the_form.xlsx", "OSWorld Calc: fill officer names from the lookup table", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction names neither the lookup table's nor the form's headers or ranges")),
  entry("4f07fbe9-70de-4927-a4d5-bb28bc12c52c", "130b0a862a645c41f4e6e8be403613635c08ff2c26080a150b52138eec9211d0", "Padding_Decimals_In_Formular.xlsx", "OSWorld Calc: two decimals for a number inside text", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction does not name the value cell or the text cell")),
  entry("04d9aeaf-7bed-4024-bedb-e10e6f00eb7f", "6172283c8f5114b7368decce365992860710480cc5e443804fcb526a39ffe2dd", "SmallBalanceSheet.xlsx", "OSWorld Calc: annual percentage changes in Sheet2", "xlsx-document",
    SHEET2("the changes table")),
  entry("0bf05a7d-b28b-44d2-955a-50b41e24012a", "48214dbae42aa4e420c9cb2e1fdaf7beec7e5cfda1cf87e80bfcc35b40f496df", "Customers_New_7digit_Id.xlsx", "OSWorld Calc: zero-pad Old ID into New 7 Digit Id", "xlsx-document",
    [c("xlsx.columnTransform", { target: "New 7 Digit Id", source: "Old ID", transform: "zeroPad7" })]),
  entry("6054afcb-5bab-4702-90a0-b259b5d3217c", "3cf5c58fd651e8ed7fa3d56dcfd50083a0ab37ec008acca4686b5b6f162ec9eb", "Date_Budget_Variance_HideNA.xlsx", "OSWorld Calc: hide the N/A rows", "xlsx-document",
    FORMAT("hidden rows")),
  entry("abed40dc-063f-4598-8ba5-9fe749c0615d", "de15f905f215992b0100903b2d2cd973e393cfa30bd152a913117996c7b355f7", "Names_Duplicate_Unique.xlsx", "OSWorld Calc: unique names in first-occurrence order", "xlsx-document",
    [c("xlsx.uniqueInOrder", { target: "Unique Names", source: "Names with duplicates" })]),
  entry("37608790-6147-45d0-9f20-1137bb35703d", "20851323999c9a3748862dfec5606ed89b1bda3ee34893ac0d8a18617805865a", "Employee_Roles_and_Ranks.xlsx", "OSWorld Calc: split the mixed field into name and rank", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction names neither the mixed field's header nor how its parts are separated")),
  entry("26a8440e-c166-4c50-aef4-bfb77314b46b", "09ae7acca2b8d90ad9de3ebfa73e8c0e54768cc8ef806534fcf7651d93d381f3", "SalesRep.xlsx", "OSWorld Calc: monthly totals table in Sheet2", "xlsx-document",
    SHEET2("the totals table")),
  entry("d681960f-7bc3-4286-9913-a8812ba3261a", "b952d2d1224537db49532f9f7b3886edf6b56dacecdd5fe6abd2004104d4c8d1", "Student_Grades_and_Remarks.xlsx", "OSWorld Calc: grade each student from the scale table", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction names neither the scale table's layout nor the grade column")),
  entry("035f41ba-6653-43ab-aa63-c86d449d62e5", "1316687389d73d3755c42b1386a1106cd7b21bb13fff5a19e278dec78e8fc70a", "IncomeStatement2.xlsx", "OSWorld Calc: gross profit and Year_Profit in Sheet2", "xlsx-document",
    SHEET2("the Year_Profit column")),
  entry("7efeb4b1-3d19-4762-b163-63328d66303b", "eb3930aecfb4d9e87bb1050993132c9cdf552c1a01bb38b40b77e64547868865", "Order_Sales_Serial#.xlsx", "OSWorld Calc: fill Seq No. as \"No. #\"", "xlsx-document",
    [c("xlsx.sequence", { target: "Seq No.", prefix: "No. " })],
    ["a data row is any row below the header with a value in another column"]),
  entry("1de60575-bb6e-4c3d-9e6a-2fa699f9f197", "bdc40382ec56b050c5da86915a3d060e1951591619f341939f5edc4b91ae5832", "EntireSummerSales.xlsx", "OSWorld Calc: revenue per promotion pivot table in Sheet2", "xlsx-document",
    CHART("a pivot table in Sheet2")),
  entry("aa3a8974-2e85-438b-b29e-a64df44deb4b", "06a8b61a469fb20e6f51eb85b3daca1a05dc7f06c67c5fc98d68edcfc4cf336f", "Resize_Cells_Fit_Page.pdf", "OSWorld Calc: fit to one page and export to PDF", "none",
    unc("NO_READER_FOR_OUTPUT", "the output is a PDF; the gate has no PDF reader")),
  entry("51b11269-2ca8-4b2a-9163-f21758420e78", "58db216f5eb9c76384110d56912711715fd9a41fa09cb7e2e3112f0fae4b017c", "Arrang_Value_min_to_max.xlsx", "OSWorld Calc: sort the records by amount", "xlsx-document",
    unc("SEED_RELATIVE", "a sorted amount column is checkable, but whether every record kept its row (records sorted, not one column) needs the seed records")),
  entry("1e8df695-bd1b-45b3-b557-e7d599cf7597", "197a4e07dfb9154f1661ff46c6417795bec35097f052cdbe866b159b3193631d", "WeeklySales.xlsx", "OSWorld Calc: Profit column right of COGS", "xlsx-document",
    [c("xlsx.difference", { target: "Profit", rightOf: ["COGS", "CGOS"], minuend: "Sales", subtrahend: ["COGS", "CGOS"] })],
    ["the instruction spells the column both COGS and CGOS; either header is accepted"]),
  entry("ecb0df7a-4e8d-4a03-b162-053391d3afaf", "7b4a86b90ace39627b47398aaa1076db49d8f5c1b873c7bf68d20d01376b8616", "Order_Id_Mark_Pass_Fail.xlsx", "OSWorld Calc: drop-down validation Pass/Fail/Held", "xlsx-document",
    FORMAT("data validation")),
  entry("8b1ce5f2-59d2-4dcc-b0b0-666a714b9a14", "3e9e12e28462c31497612ad784674dd220779fb54fa47a609b7ddd7d2eaef0b8", "Calendar_Highlight_Weekend_Days.xlsx", "OSWorld Calc: red background on weekend days", "xlsx-document",
    FORMAT("cell background colour")),
  entry("a01fbce3-2793-461f-ab86-43680ccbae25", "bd45e1fd98b03f69f0c975abe2a6738083fb6a086a288d53b33bba38217f0265", "Set_Decimal_Separator_Dot.xlsx", "OSWorld Calc: comma as decimal separator", "xlsx-document",
    unc("TARGET_UNDETERMINED", "a comma separator can be a locale setting, a number format or text; the instruction does not say which, and the numbers must stay as-is")),
  entry("0326d92d-d218-48a8-9ca1-981cd6d064c7", "f2049bc83b35184a69678314a141321298d7f92d3e46eb83e750866baedd7fc1", "SalesRep.xlsx", "OSWorld Calc: Total and Growth rows with two charts", "xlsx-document",
    CHART("a bar chart and a line chart")),
  entry("0a2e43bf-b26c-4631-a966-af9dfa12c9e5", "16caeb31d4d6e427356e32abd2c0471edfbf9a6f80a66d875d82453ecf53630c", "SalesRep.xlsx", "OSWorld Calc: Total row and line chart", "xlsx-document",
    CHART("a line chart")),
  entry("4188d3a4-077d-46b7-9c86-23e1a036f6c1", "bfce940a96a6403c0547215f89b2fb390b43bfb7e37f435d47b52955dfe4a8c0", "Freeze_row_column.xlsx", "OSWorld Calc: freeze A1:B1", "xlsx-document",
    FORMAT("frozen panes")),
  entry("347ef137-7eeb-4c80-a3bb-0951f26a8aff", "b764ac3c39c9cabb15ff2f52d51580c85eee340035bb67b17d995fa6992cf3b2", "Create_column_charts_using_statistics.xlsx", "OSWorld Calc: two column charts of yearly costs", "xlsx-document",
    CHART("two column charts")),
  entry("eb03d19a-b88d-4de4-8a64-ca0ac66f426b", "6e17a23d60ea942a286924e9373d807e9a7266620e7f298102df5fa8cecd4bfa", "Students_Class_Subject_Marks.xlsx", "OSWorld Calc: transpose B2:F5 to B8", "xlsx-document",
    [c("xlsx.transpose", { from: "B2:F5", to: "B8" })]),
  entry("0cecd4f3-74de-457b-ba94-29ad6b5dafb6", "61ae44b69bb5b0ee6e8b312a7b9c18b0655ced42b061e3e74405d8ffeb07ac11", "copy_sheet_insert.xlsx", "OSWorld Calc: rename and copy sheets", "xlsx-document",
    FORMAT("sheet names and order")),
  entry("1d17d234-e39d-4ed7-b46f-4417922a4e7c", "0de28f39d06df1430129a738ad92f9ef08aaaf575e37fd329b66618cad8d7250", "FutureValue.xlsx", "OSWorld Calc: merged headers in Sheet2", "xlsx-document",
    SHEET2("the merged headers")),
  entry("4e6fcf72-daf3-439f-a232-c434ce416af6", "8d079ce60ca0f01034d00ed88b483601ab2205cefba210371eea4015801b4717", "Employee_Age_By_Birthday.xlsx", "OSWorld Calc: ages as of the reference date", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the reference date is in another guest file the gate does not read, and the instruction names no age column")),
  entry("01b269ae-2111-4a07-81fd-3fcd711993b0", "1116ae29b98e46fef2e49b4b6545152d698a21aada21dec9a304763e24fc3174", "Student_Level_Fill_Blank.xlsx", "OSWorld Calc: fill blanks in B1:E30 from above", "xlsx-document",
    unc("SEED_RELATIVE", "which cells were blank (and so must copy the cell above) is known only from the seed")),
  entry("21df9241-f8d7-4509-b7f1-37e501a823f7", "c1f779d4e5c642c8f2e24964ea7d974ba9fccece82874b63f30680fdba703993", "Represent_in_millions_billions.xlsx", "OSWorld Calc: show Parameter in M and B", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction allows text or a number format, and does not fix how a whole number shows (\"2 M\" or \"2.0 M\")")),
  entry("a9f325aa-8c05-4e4f-8341-9e4358565f4f", "525ced9e9cf3f4c51e80054d0e3391ab2a0a2fd18cdaf534068a2ce35f9bba42", "Movie_title_garbage_clean.xlsx", "OSWorld Calc: clean movie titles", "xlsx-document",
    [c("xlsx.columnTransform", { target: "Clean Movie Titles", source: "Garbage Movie Titles", transform: "titleCaseCollapse" })],
    ["a word is a run of non-space characters; its first character is upper-cased, the rest lower-cased"]),
  entry("6e99a1ad-07d2-4b66-a1ce-ece6d99c20a5", "c6d3d85a0748e22e6f8312bdc988222f99738fe4769b259182e5d85e83c8caa1", "Keep_Two_decimal_points.xlsx", "OSWorld Calc: two decimals in column spent", "xlsx-document",
    [c("xlsx.fixedDecimals", { column: "spent", places: 2 })],
    ["a value the reader does not render at its format's decimals is unknown, not refused"]),
  entry("7a4e4bc8-922c-4c84-865c-25ba34136be1", "7c595b9d5492eae24cc606eda5a07e92aa79d921ffc258e29790c8b933a24d74", "Name_Order_Id_move_column.xlsx", "OSWorld Calc: reorder the columns", "xlsx-document",
    unc("SEED_RELATIVE", "the header order is checkable, but whether each column's data moved with its header needs the seed")),
  entry("4de54231-e4b5-49e3-b2ba-61a0bec721c0", "b61180dfe37c46204d6af94392982f0229f735cfb8ad90a819d197e062dff96b", "RampUpAndDown.xlsx", "OSWorld Calc: fill columns B and D and Combined Data", "xlsx-document",
    unc("TARGET_UNDETERMINED", "how rows 3 onward of columns B and D follow from row 2 is not stated in the instruction")),
  entry("30e3e107-1cfb-46ee-a755-2cd080d7ba6a", "d05e6d73489eacacc983011f84412e28914850f09165f7afbc5dfe20bd1c5d3f", "DemographicProfile.xlsx", "OSWorld Calc: Sheet2 header and three pivot tables", "xlsx-document",
    CHART("pivot tables in Sheet2")),
  entry("4172ea6e-6b77-4edb-a9cc-c0014bd1603b", "b6fe8000c8421d593560ffb95c2e06ed31a754b885a7432c851721ff264e6e25", "MaturityDate.xlsx", "OSWorld Calc: Maturity Date column", "xlsx-document",
    unc("TARGET_UNDETERMINED", "the instruction does not say which columns give the start date and term")),
  entry("1334ca3e-f9e3-4db8-9ca7-b4c653be7d17", "9c0abd705095c1826ebb71914cfefd6609e749421d1d2449cf5377d7e74d48cf", "Zoom_Out_Oversized_Cells.xlsx", "OSWorld Calc: zoom out", "xlsx-document",
    FORMAT("the sheet zoom")),
  entry("3a7c8185-25c1-4941-bd7b-96e823c9f21f", "effb5757d6440691db51a3fd3a0dd87b7d94167b7ede2afffd00518b2a5718b1", "BoomerangSales.xlsx", "OSWorld Calc: sort by column A and line chart", "xlsx-document",
    CHART("a line chart")),
  entry("21ab7b40-77c2-4ae6-8321-e00d3a086c73", "d7267aa37ea7a355b91c94e3aefe07ff12453b0bde04a225d8b1dbfa3507b8b7", "PeriodRate.xlsx", "OSWorld Calc: Period Rate (%) column with green maximum", "xlsx-document",
    FORMAT("font colour of the highest value (and the period-rate formula is not stated)")),
];

// ---------------------------------------------------------------------------
// Writer (23)
// ---------------------------------------------------------------------------

// biome-ignore format: spec table
const WRITER: SpecEntry[] = [
  entry("0810415c-bde4-4443-9047-d5f70165a697", "a4d058ca98dd26bb12dac6f49e5c9023a7a9fa3522024e873bca5baf96ae9156", "Novels_Intro_Packet.docx", "OSWorld Writer: double spacing for the first two paragraphs", "docx",
    [c("docx.lineSpacing", { paragraphs: { first: 2 }, line: 480, lineRule: "auto" })],
    ["a paragraph is a body paragraph with visible text"]),
  entry("0a0faba3-5580-44df-965d-f562a99b291c", "c9a8594c88488b6e814e0a40252e54cb5c0aa0936030f19b861f5a0c1c7e4f11", "04 CHIN9505 EBook Purchasing info 2021 Jan.docx", "OSWorld Writer: first three words left, rest right, with tab stops", "docx",
    [c("docx.tabSplit", { words: 3 })],
    ["each body paragraph with text is taken as one sentence"]),
  entry("0b17a146-2934-46c7-8727-73ff6b6483e8", "c7e7d61091a9b547101bd528b733eed69a2d6bc90d1e85824d8b7febeefd33fe", "H2O_Factsheet_WA.docx", "OSWorld Writer: subscript 2 in H2O", "docx",
    [c("docx.subscriptIn", { text: "H2O", index: 1 })]),
  entry("0e47de2a-32e0-456c-a366-8c607ef7a9d2", "613ae588f626e3b922c103786039d623728e4d4b7c388ce4f763646709f9afd5", "LibreOffice_Open_Source_Word_Processing.docx", "OSWorld Writer: page numbers bottom left", "docx",
    [c("docx.footerPageNumber", { align: "left" })],
    ["every page's footer (default, first-page, even-page) holds a PAGE field in a left-aligned paragraph with no tab before it; a page number tabbed along the line is refused"]),
  entry("0e763496-b6bb-4508-a427-fad0b6c3e195", "3b9d3fd07ff990cbaf2718ed8455168b0351840ae113995f664ab723368817b8", "Dublin_Zoo_Intro.docx", "OSWorld Writer: Times New Roman throughout", "docx",
    [c("docx.runs", { paragraphs: "all", font: "Times New Roman" })]),
  entry("3ef2b351-8a84-4ff2-8724-d86eae9b842e", "b4653de10432444f9e2feaca18addc8ba0659af9c607043f2c6fda6b8563f8b8", "Constitution_Template_With_Guidelines.docx", "OSWorld Writer: center the heading", "docx",
    [c("docx.align", { paragraphs: { first: 1 }, align: "center" })],
    ["the heading is taken to be the first body paragraph with text"]),
  entry("4bcb1253-a636-4df4-8cb0-a35c04dfef31", "4c0d878c10676a6f5628d39b655eb9d97dbf041ff61c1e68d7a9bc79d91dfa4c", "View_Person_Organizational_Summary.pdf", "OSWorld Writer: export to PDF", "none",
    unc("NO_READER_FOR_OUTPUT", "the output is a PDF; the gate has no PDF reader")),
  entry("66399b0d-8fda-4618-95c4-bfc6191617e9", "8665501178eb7e3bd7e1990c632c6aa83c5342a2b01f791636d761cb8512b5fe", "Table_Of_Work_Effort_Instructions.docx", "OSWorld Writer: insert an empty 7x5 table", "docx",
    [c("docx.emptyTable", { rows: 5, cols: 7 })],
    ["the cursor position is not persisted, so where the table sits is not checked"]),
  entry("6a33f9b9-0a56-4844-9c3f-96ec3ffb3ba2", "e9832c2747cadd795c85a8350d9d10cf9c4d10473d54aa9a0b03de7790e511e0", "sample-recruitment-phone-script.odt", "OSWorld Writer: remove all highlighting", "none",
    unc("NO_READER_FOR_OUTPUT", "the document is ODF (.odt); the gate has no ODF reader")),
  entry("6ada715d-3aae-4a32-a6a7-429b2e43fb93", "efba229aa52ae0aade6ea9bbc6c5d4e35c8a7fd8a5d19a156674cb63676abc1e", "Viewing_Your_Class_Schedule_and_Textbooks.docx", "OSWorld Writer: insert 1.png at the cursor", "docx",
    unc("INPUT_IDENTITY", "that the inserted image is 1.png, and where the cursor was, cannot be told from the saved document alone")),
  entry("6f81754e-285d-4ce0-b59e-af7edb02d108", "501c013be27f46e1f3b75e3fb353345622e34a172b7f6325375a095218003583", "HK_train_record.docx", "OSWorld Writer: remove duplicated train ids", "docx",
    unc("SEED_RELATIVE", "unique train ids are checkable, but which lines were kept (one per train, none lost) needs the seed lines")),
  entry("72b810ef-4156-4d09-8f08-a0cf57e7cefe", "4d472cfae36210da4c88e91cef25981b3f6604867d80063b62e94ae2b76e6c2a", "GEOG2169_Course_Outline_2022-23.docx", "OSWorld Writer: strike through the last paragraph", "docx",
    [c("docx.runs", { paragraphs: { last: 1 }, strike: true })],
    ["the last paragraph is the last body paragraph with text"]),
  entry("8472fece-c7dd-4241-8d65-9b3cd1a0b568", "47899b0fc8de0607f67be41f4c79d74174bcc6a3f0b8a7884820e6e483ec538b", "Dolch_Sight_Words_Primer.docx", "OSWorld Writer: red vowel words, blue others", "docx",
    [c("docx.wordColors", { vowel: "red", consonant: "blue" })],
    ["vowels are a, e, i, o, u; red and blue are hue classes (osworld-instruction.ts COLOR_CLASSES)"]),
  entry("88fe4b2d-3040-4c70-9a70-546a47764b48", "6738d34d2e2a89dcabeb9462783b428cb04fa40d766425c32c4324935b6069fa", "CCCH9003_Tutorial_guidelines.docx", "OSWorld Writer: empty line after each sentence of paragraph one", "docx",
    unc("SEED_RELATIVE", "the sentences of the original first paragraph, and so where each empty line belongs, are known only from the seed")),
  entry("936321ce-5236-426a-9a20-e0e3c5dc536f", "7030107998a19cc33a706a2bc4537b65fb0fe41de9859f73e2a1b19998f454cc", "Graphemes_Sound_Letter_Patterns.docx", "OSWorld Writer: comma-separated text to a table", "docx",
    unc("SEED_RELATIVE", "the table must hold the text that was comma-separated, which is known only from the seed")),
  entry("adf5e2c3-64c7-4644-b7b6-d2f0167927e7", "63f638bc6dc770285f29400040f3e1eb30dccc55c377a6ecbaafcebcbb21c445", "Essay_Writing_English_for_uni.docx", "OSWorld Writer: add a reference and a cross reference", "docx",
    [
      c("docx.containsText", { text: "Steinberg, F. M., Bearden, M. M., & Keen, C. L. (2003). Cocoa and chocolate flavonoids: Implications for cardiovascular health. Journal of the American Dietetic Association, 103(2), 215-223. doi: 10.1053/jada.2003.50028" }),
      c("docx.absentText", { text: "<add here>" }),
      c("docx.field", { paragraphs: { nth: 4 }, instr: "REF" }),
    ],
    ["the cross reference is a REF field in the fourth body paragraph (a REF elsewhere, or plain text such as \"[5]\", does not count) and the marker is gone; that it names the new entry's number is not checked"]),
  entry("b21acd93-60fd-4127-8a43-2f5178f4a830", "435d385be3c76bfad7d46bc22434325f8898d3093ccca8bd5b4df84500908225", "CCHU9045_Course_Outline_2019-20.docx", "OSWorld Writer: single, double and 1.5 spacing by paragraph", "docx",
    unc("TARGET_UNDETERMINED", "the instruction does not say which paragraphs of the document are the introduction, body and conclusion")),
  entry("d53ff5ee-3b1a-431e-b2be-30ed2673079b", "11d562a2b0dd9a8131f30a13a0661816530ef54fb279ea2b600b650f9686960d", "presentation_instruction_2023_Feb.docx", "OSWorld Writer: all uppercase to lowercase", "docx",
    [c("docx.case", { rule: "noUppercase" })],
    ["no upper-case letter and no all-caps formatting anywhere in the body text"]),
  entry("e246f6d8-78d7-44ac-b668-fcf47946cb50", "c3dba3bf6f4812f002656059a687242c581b23fb30b4a2e2c101cf5f3382825e", "Y22-2119-assign4.docx", "OSWorld Writer: italic words at 14 pt", "docx",
    [
      c("docx.runs", { paragraphs: "all", where: { italic: true }, sizePt: 14 }),
      c("docx.runs", { paragraphs: "all", where: { italic: false }, sizePt: 12 }),
    ]),
  entry("e528b65e-1107-4b8c-8988-490e4fece599", "41c040e05d76e377ccc0818b05a76344299f1577130846cc472ea538d326b039", "Geography_And_Magical_Realism.docx", "OSWorld Writer: capitalize each word", "docx",
    [c("docx.case", { rule: "wordInitialUpper" })],
    ["a word starts after whitespace; its first letter must be upper case (or all-caps formatted)"]),
  entry("ecc2413d-8a48-416e-a3a2-d30106ca36cb", "1ce44ae8deeda96de2ee0cd0650d70aa92a55e15d029bb476febb2095afff118", "Sample_Statutory_Declaration.docx", "OSWorld Writer: blank page after this one", "docx",
    [c("docx.blankPageAtEnd")],
    ["a page break after the last content, with nothing but blank paragraphs after it"]),
  entry("f178a4a9-d090-4b56-bc4c-4b72a61a035d", "21e7ceabafd677b436ab6990c3b82b6772417bc95a6b448820a43fa2bf718dbb", "loa-one-time-submission-sealand.docx", "OSWorld Writer: Times New Roman as the default font", "docx",
    unc("TARGET_UNDETERMINED", "\"the default font\" can be the document's default style or LibreOffice's basic-fonts option; the instruction does not say which")),
  entry("bb8ccc78-479f-4a2f-a71e-d565e439436b", "c55b3ecefbb9bf41fd536b50f83ffc2cc8aae5deddce5866f2c5b26ff6d60a24", "The Wonders of Our Solar System.docx", "OSWorld Writer: share for real-time editing", "docx",
    unc("NOT_PERSISTED", "sharing with a team is not persisted in the document or the LibreOffice profile")),
];

// ---------------------------------------------------------------------------
// Impress (45)
// ---------------------------------------------------------------------------

// biome-ignore format: spec table
const IMPRESS: SpecEntry[] = [
  entry("5d901039-a89c-4bfb-967b-bf66f4df075e", "6b8480d7306faf3123e50b5a122a7177caac46ae99f6e234227dc9736e4cdcd8", "CPD_Background_Investigation_Process.pptx", "OSWorld Impress: stretch the image to a cover page", "pptx",
    unc("TARGET_UNDETERMINED", "filling the whole page and keeping the image's proportion conflict unless the image is cropped or overflows; the instruction does not say which")),
  entry("550ce7e7-747b-495f-b122-acdc4d0b8e54", "01c49f62291e9c04911990fc082d57c12f47389efcaba5f882164f8d87288346", "New_Club_Spring_2018_Training.pptx", "OSWorld Impress: strike through the first two lines", "none",
    unc("NO_READER_FOR_OUTPUT", "the spec was written when the document's name read as .data; the setup opens a .pptx (#1191), and checks for it are left to the readers follow-up")),
  entry("455d3c66-7dc6-4537-a39a-36d3e9119df7", "196799c04972879e376fd0a7b49a8d5c5dbcf7abd959382bdf88aed7091d8b30", "Desktop/res.png", "OSWorld Impress: export to res.png", "none",
    unc("NO_READER_FOR_OUTPUT", "the output is a PNG image of a slide; the gate has no image reader")),
  entry("af23762e-2bfd-4a1d-aada-20fa8de9ce07", "d52754cf2ffb0a54aa14558b3cc22120d23e9a16ed429b5c287872d83262df4b", "Forests.pptx", "OSWorld Impress: Summary Slide", "pptx",
    unc("TARGET_UNDETERMINED", "Impress's Summary Slide lists the titles of the slides after the selected one; which slide was selected is not persisted")),
  entry("c59742c0-4323-4b9d-8a02-723c251deaa0", "68c4735fc9bd6fce7bc3cb72db93b5b89bd4077a6b4937d1d8e3d9a363c87790", "Mady_and_Mia_Baseball.pptx", "OSWorld Impress: add Baseball.mp3", "pptx",
    [c("pptx.media", { extension: ".mp3" })],
    ["that the embedded audio is the Desktop's Baseball.mp3 is not checked (its bytes are not in the evidence)"]),
  entry("9ec204e4-f0a3-42f8-8458-b772a6797cab", "849348939c6c539b2243cc165e4ff214a2c43f4fab832e590e827b0bb288e98e", "MLA_Workshop_061X_Works_Cited.pptx", "OSWorld Impress: duplicate the last two slides, alternating", "pptx",
    [c("pptx.duplicatedTail", { count: 2 })],
    ["slides are compared by their shapes' kinds and texts"]),
  entry("0f84bef9-9790-432e-92b7-eece357603fb", "325b16edfdd2ae4c81a4769ec2bdc21aaae2abb344becc4bb1429cea94142396", "PROFILE", "OSWorld Impress: no presenter console on the second screen", "libreoffice-profile",
    [c("profile.settings", { settings: [{ path: "/org.openoffice.Office.Impress/Misc/Start", prop: "EnablePresenterScreen", type: "boolean", value: false }] })],
    ["the setting is Impress's Enable Presenter Console option; no schema default is assumed, so a profile with no entry is unknown"]),
  entry("ce88f674-ab7a-43da-9201-468d38539e4a", "483b87b7dcbd07c299f785effa3a87e22dd5883cdba306bb39113c868f80fc91", "AM_Last_Page_Template.pptx", "OSWorld Impress: portrait slides", "pptx",
    [c("pptx.slideSize", { orientation: "portrait" })]),
  entry("3b27600c-3668-4abd-8f84-7bcdebbccbdb", "908fb98fe46674965bcdde1895f98019a7608064ac3f4f0440fea5301c101ee0", "lec17-gui-events.pptx", "OSWorld Impress: blue background on all slides", "pptx",
    [c("pptx.background", { slides: "all", color: "blue" })],
    ["a background set on the master or layout only, not on each slide, is unknown"]),
  entry("a097acff-6266-4291-9fbd-137af7ecd439", "4dac547cbadc12b08326d8723dcd23412919d6df0dae15c43195adcb379afd75", "Desktop/pre.pptx", "OSWorld Impress: save as pre.pptx on the Desktop", "pptx",
    [c("pptx.readable", { minSlides: 1 })]),
  entry("bf4e9888-f10f-47af-8dba-76413038b73c", "f7fd780e76fdbaa7a76127e9d935235e6d45d6f9573889af7a20dd553b699b23", "Desktop/4.3-Template_4.29.2016.pptx", "OSWorld Impress: six slides with pic1-pic6", "pptx",
    unc("INPUT_IDENTITY", "that slide k holds pic<k>.png cannot be told from the saved deck alone (the Desktop images are not in the evidence)")),
  entry("21760ecb-8f62-40d2-8d85-0cee5725cb72", "fe49b28a6b74f8d70ec88b13015869e65613077397e451909d051cc1cf24e6de", "Ch4 Video Effect.pptx", "OSWorld Impress: dissolve transition on slide 1", "pptx",
    [c("pptx.transition", { slides: 1, effect: "dissolve" })]),
  entry("ac9bb6cb-1888-43ab-81e4-a98a547918cd", "1b71f20ae87a769bf258a8db8f15f20f657dc3bd755b6b034aa350d7833149e6", "saa-format-guide.pptx", "OSWorld Impress: red slide number", "pptx",
    unc("TARGET_UNDETERMINED", "the slide number can be coloured on the master, a layout or each slide; the pptx reader judges only what each slide sets")),
  entry("358aa0a7-6677-453f-ae35-e440f004c31e", "742257e9e2832c688ca97a4b892cbcdc31b42787f4ad83934d549a9c6fd50c50", "note-taking-strategies.pptx", "OSWorld Impress: Liberation Sans Narrow in all text boxes", "none",
    unc("NO_READER_FOR_OUTPUT", "the spec was written when the document's name read as .file; the setup opens a .pptx (#1191), and checks for it are left to the readers follow-up")),
  entry("a669ef01-ded5-4099-9ea9-25e99b569840", "fb75bb8e51cede219168ef0c8437e916f34c6a140abf78e7f60c6d802b900bb1", "Writing-Outlines.pptx", "OSWorld Impress: unbulleted, aligned continuation on page 3", "pptx",
    unc("SEED_RELATIVE", "the indentation to match is that of the seed's \"main idea\" and \"sub topics\" lines, which the slide inherits from its layout (the pptx reader judges only what the slide sets)")),
  entry("73c99fb9-f828-43ce-b87a-01dc07faa224", "083c84842c33af08b471ebcbaf672c18ef7018734421c1d37ee462a291b4db67", "109_4.pptx", "OSWorld Impress: \"Page 1\" in slide 2's content box", "pptx",
    [c("pptx.text", { slides: 2, shape: "body", contains: "Page 1" })]),
  entry("15aece23-a215-4579-91b4-69eec72e18da", "06a3265d7efd518e3aa36609f1f901dbe50eaec252f2a554686ce68bf856b890", "134_2.pptx", "OSWorld Impress: slide 2's title at the bottom", "pptx",
    [c("pptx.position", { slides: 2, shape: "title", where: "bottom" })],
    ["at the bottom: the title wholly on the slide, its lower edge in the lowest tenth"]),
  entry("986fc832-6af2-417c-8845-9272b3a1528b", "92329ac451b199eb2c65cde02af25c9cc34a1bd10e5f99e6f766a0d80ce786d9", "154_3.pptx", "OSWorld Impress: underline body, Dark Red 2 text", "pptx",
    unc("PALETTE_UNPINNED", "\"Dark Red 2\" is a value in LibreOffice's palette file, which is not pinned in this repository")),
  entry("a434992a-89df-4577-925c-0c58b747f0f4", "688532649614deea7182d7790fc7918d22219c560e8ab98919c0edb49136ce3c", "16_2.pptx", "OSWorld Impress: content 12 pt orange, red background", "pptx",
    [
      c("pptx.runs", { slides: "only", shape: "body", sizePt: 12, color: "orange" }),
      c("pptx.background", { slides: "only", color: "red" }),
    ],
    ["\"the slide\": a deck with more than one slide is unknown"]),
  entry("7dbc52a6-11e0-4c9a-a2cb-1e36cfda80d8", "ec0b9e84cfbb5a70b12fbdf518016a12e570693afb283a9de878849518ed9abe", "164_3.pptx", "OSWorld Impress: note equal to the title on page 2, bold title", "pptx",
    [
      c("pptx.notes", { slides: 2, equalsTitle: true }),
      c("pptx.runs", { slides: 2, shape: "title", bold: true }),
    ]),
  entry("841b50aa-df53-47bd-a73a-22d3a9f73160", "9db09c63dfdb434e88d73d36e871558b1a785b2dd086f56576c6e97828f308b9", "181_2.pptx", "OSWorld Impress: note \"APP\", purple background", "pptx",
    [
      c("pptx.notes", { slides: "only", equals: "APP" }),
      c("pptx.background", { slides: "only", color: "purple" }),
    ],
    ["\"the slide\": a deck with more than one slide is unknown"]),
  entry("8979838c-54a5-4454-a2b8-3d135a1a5c8f", "6c65c35e488664cb7609ade06021265fa90397ee72430775ee71e2b8797cfbfd", "186_3.pptx", "OSWorld Impress: purple background, title to note", "pptx",
    [
      c("pptx.background", { slides: "only", color: "purple" }),
      c("pptx.notes", { slides: "only", equalsTitle: true }),
    ],
    ["\"the slide\": a deck with more than one slide is unknown"]),
  entry("b8adbc24-cef2-4b15-99d5-ecbe7ff445eb", "e651b28cd158a7e299851b766fa295722a6a263f460f5ec53f5f01f01477b272", "189_4.pptx", "OSWorld Impress: slide 2 title \"Online Shopping\" styled like slide 1's", "pptx",
    [
      c("pptx.text", { slides: 2, shape: "title", equals: "Online Shopping" }),
      c("pptx.sameAs", { slides: 2, like: 1, shape: "title" }),
    ],
    ["the previous title is slide 1's; position, font size and colour must be set on both slides to be compared"]),
  entry("2b94c692-6abb-48ae-ab0b-b3e8a19cb340", "891d5dd05818f8ab8541e54ef98e3bbd1318b411498fb093017113f8cf398d50", "201_6.pptx", "OSWorld Impress: image to the right on slide 2", "pptx",
    [c("pptx.position", { slides: 2, shape: "picture", where: "right" })],
    ["on the right side: the image wholly on the slide and wholly in its right half (left edge at or past the midline)"]),
  entry("9cf05d24-6bd9-4dae-8967-f67d88f5d38a", "d9d8cfac68cbfb35bd766746ba2bce24b8e3f070c20c5d78619b38ade1e40d75", "214_9.pptx", "OSWorld Impress: green background on slide 1", "pptx",
    [c("pptx.background", { slides: 1, color: "green" })]),
  entry("08aced46-45a2-48d7-993b-ed3fb5b32302", "f54a023788bc69b95c520ed16085fdbb0eebb9e9790743b21c2eb389cf77aa05", "22_6.pptx", "OSWorld Impress: right-aligned title \"Note\" on slide 2", "pptx",
    [
      c("pptx.text", { slides: 2, shape: "title", equals: "Note" }),
      c("pptx.align", { slides: 2, shape: "title", align: "r" }),
    ]),
  entry("edb61b14-a854-4bf5-a075-c8075c11293a", "6ab1b39917027a01835147355a5e093fd3bf425cff982dec531b179449a636fd", "24_8.pptx", "OSWorld Impress: Times New Roman on the last slide", "pptx",
    [c("pptx.runs", { slides: "last", shape: "text", font: "Times New Roman" })]),
  entry("c82632a4-56b6-4db4-9dd1-3820ee3388e4", "34f180bf65f42fc8589707b0cda092fbccda728952945521bc8096cb15f2de97", "31_2.pptx", "OSWorld Impress: 1 cm x 1 cm none.png on slide 2", "pptx",
    [c("pptx.pictureSize", { slides: 2, which: "any", heightCm: 1, widthCm: 1 })],
    ["that the image is the Desktop's none.png is not checked; sizes within 1%"]),
  entry("39be0d19-634d-4475-8768-09c130f5425d", "86438df84a4c038774f77a6cd2f4cb940c17e9a0a91098b2ab98af65fb12fa01", "41_3.pptx", "OSWorld Impress: 5x2 table on the Features slide", "pptx",
    [c("pptx.table", { slideTitled: "Features", rows: 5, cols: 2 })]),
  entry("ac1b39ff-ee4d-4483-abce-c117e98942f0", "322ee58fc7d23368b559e20096207e6ade4713cd7645a63cc058d0654f91f327", "55_10.pptx", "OSWorld Impress: table on page 3 to the bottom", "pptx",
    [c("pptx.position", { slides: 3, shape: "table", where: "bottom" })],
    ["at the bottom: the table wholly on the slide, its lower edge in the lowest tenth"]),
  entry("f23acfd2-c485-4b7c-a1e7-d4303ddfe864", "42bc95a01b653be8eb3d06844ae15f8e8ac6213944afd7f1b90b0474f01678fa", "69_4.pptx", "OSWorld Impress: bullets on the content", "pptx",
    [c("pptx.bullets", { slides: "only", shape: "body" })],
    ["\"this slide\": a deck with more than one slide is unknown; a bullet the slide inherits is unknown"]),
  entry("70bca0cc-c117-427e-b0be-4df7299ebeb6", "0c1077ec5660b9e22ce95f580d3beb2b02e472fbc70f9d57b6347f0441097983", "71_6.pptx", "OSWorld Impress: slide 2 background in its title's colour", "pptx",
    [c("pptx.backgroundMatchesTitle", { slides: 2 })]),
  entry("af2d657a-e6b3-4c6a-9f67-9e3ed015974c", "a93ad9653478265d3f0f194ac5396f386993c7a9c4216f257488c4cd684b4ac6", "9_1.pptx", "OSWorld Impress: title \"Happy Family\" in Microsoft JhengHei", "pptx",
    [
      c("pptx.text", { slides: 1, shape: "title", equals: "Happy Family" }),
      c("pptx.runs", { slides: 1, shape: "title", font: "Microsoft JhengHei" }),
    ],
    ["the font is the run's Latin typeface (the title text is Latin)"]),
  entry("57667013-ea97-417c-9dce-2713091e6e2a", "f0ca440caf3a7a526e22596cbea1a7ce5ccac40f15ffd50e886c501a15696f3e", "1_2.pptx", "OSWorld Impress: exactly yellow text on slide 5", "pptx",
    [c("pptx.runs", { slides: 5, shape: "text", color: "FFFF00" })],
    ["\"exactly yellow\" is FFFF00"]),
  entry("0a211154-fda0-48d0-9274-eaac4ce5486d", "77cc4edbebcd682897ad19af895f6557f08009f65c27b608d167492f05b4a159", "13_0.pptx", "OSWorld Impress: yellow background where real people appear", "pptx",
    unc("VISUAL_JUDGEMENT", "which slides show real people is a judgement about image content")),
  entry("a53f80cd-4a90-4490-8310-097b011433f6", "99532f85026b7c9af41c298e22839f2d73bcb095ab22d1e33c65f1dfc5c5cd44", "21_0.pptx", "OSWorld Impress: black bold titles, delete personal information", "pptx",
    unc("SEED_RELATIVE", "what personal information and icons slide 4 held is known only from the seed")),
  entry("7ae48c60-f143-4119-b659-15b8f485eb9a", "d1dfba77f45d3ad271adfe378c7ad417a4684547fd165c9bb28cfbb5946ddc93", "30_1.pptx", "OSWorld Impress: picture heights 20, 30, 25 cm", "pptx",
    [
      c("pptx.pictureSize", { slides: 3, which: "only", heightCm: 20 }),
      c("pptx.pictureSize", { slides: 4, which: "only", heightCm: 30 }),
      c("pptx.pictureSize", { slides: 6, which: "only", heightCm: 25 }),
    ],
    ["heights within 1%; a slide with more than one picture is unknown"]),
  entry("5cfb9197-e72b-454b-900e-c06b0c802b40", "2b459916844d72748b4bbc5e18ec5f71b0af9c8f181cdff5b8c0d4bc888f9f24", "33_1.pptx", "OSWorld Impress: table first row T1-T4 on slide 4", "pptx",
    [c("pptx.table", { slides: 4, firstRow: ["T1", "T2", "T3", "T4"] })]),
  entry("05dd4c1d-c489-4c85-8389-a7836c4f0567", "00958ad8e730a88a543920655d0818669a5aa8193b31198ce6720e2d269d493b", "38_1.pptx", "OSWorld Impress: first text box right, center, left on slides 3-5", "pptx",
    [
      c("pptx.align", { slides: 3, shape: { text: 1 }, align: "r" }),
      c("pptx.align", { slides: 4, shape: { text: 1 }, align: "ctr" }),
      c("pptx.align", { slides: 5, shape: { text: 1 }, align: "l" }),
    ],
    ["the first text box is the first shape with text in the slide's drawing order; an alignment the slide inherits is unknown"]),
  entry("5c1a6c3d-c1b3-47cb-9b01-8d1b7544ffa1", "befe0fb121240226d0efb5ec57e8416afe36e2a805670d6f910758944bd17367", "39_2.pptx", "OSWorld Impress: bold slide 1, 44 pt underlined title", "pptx",
    [
      c("pptx.runs", { slides: 1, shape: "text", bold: true }),
      c("pptx.runs", { slides: 1, shape: "title", sizePt: 44, underline: true }),
    ]),
  entry("4ed5abd0-8b5d-47bd-839f-cacfa15ca37a", "d95bb0f90ff77da65f8eebbc4740a1d7f0935f130ce2328847396d41dd6e1c2a", "4_1.pptx", "OSWorld Impress: black underlined titles on slides 2, 3, 5", "pptx",
    [c("pptx.runs", { slides: [2, 3, 5], shape: "title", color: "black", underline: true })]),
  entry("e4ef0baf-4b52-4590-a47e-d4d464cca2d7", "4d15b7a67cf25aba16a97153b76bbd33ff50f73d523771c76a3996168ae881cd", "42_2.pptx", "OSWorld Impress: 20 cm picture on slide 3, 40 pt text on slide 6", "pptx",
    [
      c("pptx.pictureSize", { slides: 3, which: "only", heightCm: 20 }),
      c("pptx.runs", { slides: 6, shape: "text", sizePt: 40 }),
    ],
    ["height within 1%"]),
  entry("ed43c15f-00cb-4054-9c95-62c880865d68", "5cc817b379457a858198a281d518c0248f757232ffff45df83bf036631d76d4e", "43_1.pptx", "OSWorld Impress: picture to the top on page 2, underline slides 1-2", "pptx",
    [
      c("pptx.position", { slides: 2, shape: "picture", where: "top" }),
      c("pptx.runs", { slides: [1, 2], shape: "text", underline: true }),
    ],
    ["at the top: the picture wholly on the slide, its upper edge in the highest tenth"]),
  entry("3161d64e-3120-47b4-aaad-6a764a92493b", "97563b3abdeebceea8ef3281635bf314e191c8f894b5390c279f1a5e0eb34ab8", "45_1.pptx", "OSWorld Impress: 60 pt and 28 pt text boxes on slide 14", "pptx",
    [
      c("pptx.runs", { slides: 14, shape: { text: 1 }, sizePt: 60 }),
      c("pptx.runs", { slides: 14, shape: { text: 2 }, sizePt: 28 }),
    ],
    ["first and second text box in the slide's drawing order"]),
  entry("04578141-1d42-4146-b9cf-6fab4ce5fd74", "f9f02789a8977938460f6b92ba8e32f7fa7ccf3ccdcf09dd83b4565db5a202b4", "45_2.pptx", "OSWorld Impress: yellow, red, green text boxes top to bottom", "pptx",
    [c("pptx.colorsTopToBottom", { slides: 1, colors: ["FFFF00", "FF0000", "00FF00|00A933"] })],
    ["\"exactly\" yellow and red are FFFF00 and FF0000 (pure, and LibreOffice's palette Yellow and Red); \"exactly\" green is pure 00FF00 or LibreOffice's palette Green 00A933, the two exact readings of the name; a shade (dark, light) is refused; slide 1 must have exactly three text boxes"]),
];

export const INSTRUCTION_SPECS: readonly SpecEntry[] = [...CALC, ...WRITER, ...IMPRESS];

/**
 * JSON in the repository's formatter style: two-space indent, objects expanded, an array of
 * plain values on one line when it fits in 100 columns.
 */
function formatJson(value: unknown, indent = "", lead = 0): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((v) => v === null || typeof v !== "object")) {
      const flat = `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
      if (lead + flat.length <= 100) return flat;
    }
    const inner = `${indent}  `;
    return `[\n${value.map((v) => inner + formatJson(v, inner, inner.length)).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.entries(value as Record<string, unknown>);
    if (keys.length === 0) return "{}";
    const inner = `${indent}  `;
    const body = keys.map(([k, v]) => {
      const head = `${inner}${JSON.stringify(k)}: `;
      return head + formatJson(v, inner, head.length);
    });
    return `{\n${body.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** The tasks file with the other families' entries first, then every instruction spec. */
export function buildTasksJson(current: string): string {
  const parsed = JSON.parse(current) as { tasks: { family: string }[] };
  const others = parsed.tasks.filter((t) => t.family !== FAMILY);
  return `${formatJson({ tasks: [...others, ...INSTRUCTION_SPECS] })}\n`;
}

const PROFILE_STATE = "osworld/libreoffice/registrymodifications.xcu";

/**
 * The runner's capture table (#1191): for each OSWorld task in the tasks file, the guest path
 * the arm (b) capture copies at DONE (`"PROFILE"` for a profile task, captured by
 * myco_profile_capture.py instead) and the guest path of the seed it seals at the episode's
 * first turn (`None` when the spec compares no seed).
 */
export function buildTargetsPy(tasksJson: string): string {
  const tasks = (
    JSON.parse(tasksJson) as {
      tasks: { id: string; stateFile: string; spec: { seed?: string } }[];
    }
  ).tasks.filter((t) => t.stateFile.startsWith("osworld/"));
  const rows = tasks.map((t) => {
    const state = t.stateFile === PROFILE_STATE ? "PROFILE" : t.stateFile.slice("osworld".length);
    const seed =
      t.spec.seed === undefined ? "None" : JSON.stringify(t.spec.seed.slice("osworld/seed".length));
    return `    ${JSON.stringify(t.id)}: (${JSON.stringify(state)}, ${seed}),`;
  });
  return [
    '"""What the arm (b) capture copies out of the guest, per OSWorld task (#1191). GENERATED.',
    "",
    "Written by scripts/build-osworld-instruction-specs.ts from src/gate/osworld-tasks.json; do not",
    "edit (its --check fails on a difference). ``TARGETS[task id]`` is ``(document, seed)``: the guest",
    "path of the document the gate reads at DONE (its ``stateFile`` under ``osworld/``), or",
    '``"PROFILE"`` for a LibreOffice profile task (myco_profile_capture.py captures those); and the',
    "guest path of the seed sealed at the episode's first turn (the spec's ``seed``), or ``None``.",
    '"""',
    "",
    "TARGETS = {",
    ...rows,
    "}",
    "",
  ].join("\n");
}

if (isEntryPoint(import.meta.url)) {
  const current = readFileSync(TASKS_JSON, "utf8");
  const built = buildTasksJson(current);
  const targets = buildTargetsPy(built);
  if (process.argv.includes("--check")) {
    if (built !== current) {
      process.stderr.write("src/gate/osworld-tasks.json is stale: run the builder\n");
      process.exit(1);
    }
    if (readFileSync(TARGETS_PY, "utf8") !== targets) {
      process.stderr.write(
        "src/osworld-route/myco_document_targets.py is stale: run the builder\n",
      );
      process.exit(1);
    }
  } else {
    writeFileSync(TASKS_JSON, built);
    writeFileSync(TARGETS_PY, targets);
  }
}

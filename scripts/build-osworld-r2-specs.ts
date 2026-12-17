/**
 * Builds the gate's operator specs for the 35 OSWorld tasks of R2, the head-to-head (#1411), and
 * writes them to `src/gate/osworld-r2-tasks.json` (family `osworld-instruction`, the entry shape
 * R1's `scripts/build-osworld-instruction-specs.ts` writes).
 *
 * Independence: every spec below was written by the R2 spec author from its task's instruction
 * text ALONE. The only file this script reads is `src/gate/osworld-r2-spec-inputs.jsonl`: per
 * task, `taskId`, `instruction`, `instructionSha256` and the setup fields (step `type`, a
 * download's `downloads`, an open's `path`, a launch's `command`). Each spec's `stateFile` comes
 * from those setup paths or from a file the instruction itself names, and the builder proves it
 * (`resolveState`). No spec is written from an evaluator, getter, gold file or agent output.
 *
 * Authoring rules (lead ruling outer-20261217T0943Z-r2-gate-spec-path): every attribute the
 * instruction states or implies for a target is named; text is pinned exactly (case and
 * whitespace), with its placement; every table cell asked for is named; a media item's identity
 * is pinned where the input gives the file; thresholds come from the instruction alone; each
 * structural property stated is pinned. A task whose target the gate's check vocabulary cannot
 * pin in full, or whose saved output no gate reader reads, gets a spec with NO checks and an
 * `UncertainReason`: never a partial spec that could verify with a stated attribute left open.
 *
 * Each row also records the instruction phrases (verbatim, case-sensitive) that each check, or
 * the uncertain reason, rests on; test/gate/osworld-r2-specs.test.ts proves every phrase is in
 * its instruction.
 *
 * Run: `pnpm exec tsx scripts/build-osworld-r2-specs.ts` (writes the JSON);
 *      `... --check` exits 1 when the JSON differs from what this script builds.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  type Check,
  type InstructionSpec,
  instructionSpecProblem,
  osworldInstructionFamily,
  type ReaderId,
  type UncertainReason,
} from "../src/gate/osworld-instruction.ts";
import { isEntryPoint } from "./entry-point.ts";

const ROOT = resolve(import.meta.dirname, "..");
/** The only file this script reads. */
export const INPUTS_JSONL = join(ROOT, "src", "gate", "osworld-r2-spec-inputs.jsonl");
export const R2_TASKS_JSON = join(ROOT, "src", "gate", "osworld-r2-tasks.json");
export const FAMILY = "osworld-instruction";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface SetupStep {
  readonly type: string;
  readonly downloads?: readonly string[];
  readonly path?: string;
  readonly command?: readonly string[] | string;
}

export interface R2Input {
  readonly taskId: string;
  readonly instruction: string;
  readonly instructionSha256: string;
  readonly setup: readonly SetupStep[];
}

export function parseInputs(text: string): R2Input[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as R2Input);
}

export function readInputs(): R2Input[] {
  return parseInputs(readFileSync(INPUTS_JSONL, "utf8"));
}

export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Guest paths the setup downloads or opens, in order. */
export function setupPaths(input: R2Input): string[] {
  const out: string[] = [];
  for (const step of input.setup) {
    if (step.type === "download") out.push(...(step.downloads ?? []));
    if (step.type === "open" && step.path !== undefined) out.push(step.path);
  }
  return out;
}

/** The single path the setup opens, or undefined. */
export function setupOpen(input: R2Input): string | undefined {
  const opened = input.setup.filter((s) => s.type === "open").map((s) => s.path);
  return opened.length === 1 ? opened[0] : undefined;
}

// ---------------------------------------------------------------------------
// Where the saved state is (stateFile provenance)
// ---------------------------------------------------------------------------

/**
 * Where a spec's state file comes from. Every kind is checked against the task's own inputs by
 * `resolveState`; nothing else places a state file.
 *  - `setup`: a path the setup downloads or opens (an edit in place, or the task's document);
 *  - `setupFolder`: a file the phrase names, in a folder a setup path sits in (an output with a
 *    bare name lands beside the document, LibreOffice's default folder), or that folder itself
 *    when the instruction names no single output;
 *  - `setupStem`: the setup-opened file's name with the extension the phrase names ("with the
 *    same file name");
 *  - `instruction`: a path the phrase states (`~/x`, "x on the Desktop");
 *  - `none`: the task's setup has no paths and the instruction names no file: a placeholder,
 *    allowed only on an uncertain spec.
 */
export type StateFrom =
  | { readonly from: "setup"; readonly path: string }
  | { readonly from: "setupFolder"; readonly path: string; readonly phrase?: string }
  | { readonly from: "setupStem"; readonly path: string; readonly phrase: string }
  | { readonly from: "instruction"; readonly path: string; readonly phrase: string }
  | { readonly from: "none"; readonly path: string };

const stem = (p: string) => basename(p, extname(p));

/** Why a state placement is not grounded in the task's inputs, or undefined when it is. */
export function stateProblem(input: R2Input, state: StateFrom): string | undefined {
  const paths = setupPaths(input);
  const folders = new Set(paths.map((p) => dirname(p)));
  const p = state.path;
  if (!p.startsWith("/home/user/")) return "state path must be under /home/user/";
  const phraseOk = (phrase: string) => input.instruction.includes(phrase);
  switch (state.from) {
    case "setup":
      return paths.includes(p) ? undefined : "state path is not a setup download or open path";
    case "setupFolder":
      if (folders.has(p) && state.phrase === undefined) return undefined;
      if (state.phrase === undefined) return "a file in a setup folder needs the phrase naming it";
      if (!phraseOk(state.phrase)) return "phrase is not in the instruction";
      if (!state.phrase.includes(basename(p))) return "phrase does not name the file";
      return folders.has(dirname(p)) ? undefined : "the file's folder is not a setup folder";
    case "setupStem": {
      const open = setupOpen(input);
      if (open === undefined) return "no single setup open path to take the name from";
      if (!phraseOk(state.phrase)) return "phrase is not in the instruction";
      if (dirname(p) !== dirname(open) || stem(p) !== stem(open))
        return "state path is not the opened file's name in its folder";
      return state.phrase.includes(extname(p).slice(1))
        ? undefined
        : "phrase does not name the extension";
    }
    case "instruction": {
      if (!phraseOk(state.phrase)) return "phrase is not in the instruction";
      if (!state.phrase.includes(stem(p)) || !state.phrase.includes(extname(p)))
        return "phrase does not name the file";
      const dir = dirname(p);
      if (dir === "/home/user/Desktop")
        return /desktop/i.test(state.phrase) ? undefined : "phrase does not name the Desktop";
      if (dir === "/home/user")
        return state.phrase.includes(`~/${basename(p)}`)
          ? undefined
          : "phrase does not name the home folder";
      return "the instruction places files only on the Desktop or in the home folder";
    }
    case "none":
      return paths.length === 0
        ? undefined
        : "a placeholder is allowed only when setup has no paths";
  }
}

export function resolveState(input: R2Input, state: StateFrom): string {
  const problem = stateProblem(input, state);
  if (problem) throw new Error(`${input.taskId}: ${problem}`);
  return `osworld${state.path}`;
}

// ---------------------------------------------------------------------------
// The spec table
// ---------------------------------------------------------------------------

/** A check with the instruction phrases it covers. */
export interface CheckRow {
  readonly check: Check;
  readonly phrases: readonly string[];
}

export interface R2Row {
  readonly id: string;
  readonly sha: string;
  readonly title: string;
  readonly reader: ReaderId;
  readonly state: StateFrom;
  /** Checks (each with its phrases), or the reason the task has none. */
  readonly body:
    | { readonly checks: readonly CheckRow[]; readonly limits?: readonly string[] }
    | {
        readonly reason: UncertainReason;
        readonly detail: string;
        /** The instruction phrases the reason rests on. */
        readonly phrases: readonly string[];
      };
}

const unc = (reason: UncertainReason, detail: string, ...phrases: string[]) => ({
  reason,
  detail,
  phrases,
});

const D = "/home/user/Desktop";

// One row per task, kept as written so each spec reads next to its task id.
// biome-ignore format: spec table
export const R2_ROWS: readonly R2Row[] = [
  { id: "00fa164e-2612-4439-992e-157d019a8436", sha: "bb0d091266d417071798efc033826b1a5def321cbbde7f968813c6f65e3d80a5",
    title: "OSWorld R2: GPT-4 results table in the report's Main Results section", reader: "docx",
    state: { from: "setup", path: "/home/user/Documents/awesome-desktop/awe_desk_env.docx" },
    body: unc("INPUT_IDENTITY", "the table's cells are GPT-4's results as displayed in expe-results.xlsx; the instruction states neither the values nor the table's rows and columns, so no cell can be pinned, and no docx check kind names a table's cells",
      "extract the results of GPT-4 and insert a table into the \"Main Results\" section of my report",
      "Copy the cell values exactly as they are displayed in the spreadsheet") },
  { id: "02ce9a50-7af2-47ed-8596-af0c230501f8", sha: "1b040e8cae14740a256de9cc9e49de777a76ffee59c4bbb67ec5e3ba6a03e5e8",
    title: "OSWorld R2: screenshot of ls in /home/user as ls.png", reader: "none",
    state: { from: "setupFolder", path: `${D}/ls.png`, phrase: "save the screenshot of the terminal as 'ls.png' on the Desktop" },
    body: unc("NO_READER_FOR_OUTPUT", "the output is a PNG screenshot; the gate has no image reader, and what the screenshot shows is a visual judgement",
      "save the screenshot of the terminal as 'ls.png' on the Desktop") },
  { id: "09a37c51-e625-49f4-a514-20a773797a8a", sha: "ccfb4393daa6da4ebba10878d221fa96b7f2ec110da433021141be8f9b0ee53a",
    title: "OSWorld R2: person on a white background as pic.jpg", reader: "none",
    state: { from: "setupFolder", path: `${D}/pic.jpg`, phrase: "save the edited picture as \"pic.jpg\" on the Desktop" },
    body: unc("NO_READER_FOR_OUTPUT", "the output is a JPEG image; the gate has no image reader, and removing the background while keeping the person is a visual judgement",
      "remove the original scenic background from the picture, keep the person, place the person on a clean white background",
      "save the edited picture as \"pic.jpg\" on the Desktop") },
  { id: "185f29bd-5da0-40a6-b69c-ba7f4e0324ef", sha: "142f7ac9ffc12ec5c0284097abb5e02f7dad3d46bf83deb67bf3c9c0770fa42c",
    title: "OSWorld R2: one filled PDF evaluation form per employee", reader: "none",
    state: { from: "setup", path: `${D}/review_template.pdf` },
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are filled PDF forms, one per employee, named from the workbook; the gate has no PDF reader, and the names and field values come from the workbook, not the instruction",
      "Transfer the data from our 'Employee Performance Evaluation Summary' Excel sheet into our standardized PDF evaluation forms",
      "each PDF file is named according to the employee's name as it appears in the Excel document") },
  { id: "1f18aa87-af6f-41ef-9853-cdb8f32ebdea", sha: "49a9bd6269d1a1d5f152105ca6af2bd27252b986dfaac19e51903fc0c0db8faf",
    title: "OSWorld R2: answers to grammar tests 2 and 3 in the answer doc", reader: "docx",
    state: { from: "setup", path: `${D}/Answer.docx` },
    body: unc("INPUT_IDENTITY", "the answers come from the second and third grammar test documents and their format from Test 1's answers in the answer doc; the instruction states neither, so no text can be pinned",
      "write out the answers for the remaining two tests in the doc file",
      "follow the same format") },
  { id: "20236825-b5df-46e7-89bf-62e1d640a897", sha: "6a65d92f66bf36312b9141e483e60b20dc4ba9b08a6423ca2d2fc52a4bec1cb0",
    title: "OSWorld R2: complete bubbleSort and save the output as res.txt", reader: "none",
    state: { from: "setupFolder", path: `${D}/res.txt`, phrase: "save the output as 'res.txt' on the Desktop" },
    body: unc("NO_READER_FOR_OUTPUT", "the output is a plain-text file; no gate reader reads it, and the expected output depends on bubbleSort.py's input, which the instruction does not state",
      "completing the 'bubbleSort' function within the 'bubbleSort.py' file on the Desktop",
      "save the output as 'res.txt' on the Desktop") },
  { id: "227d2f97-562b-4ccb-ae47-a5ec9e142fbb", sha: "0a0a1743e171f589402d95e84a511b15b2a310fd79f0ec8f0b7ac103c6cc2ac2",
    title: "OSWorld R2: the .xcf image pasted into image.docx", reader: "docx",
    state: { from: "setupFolder", path: `${D}/image.docx`, phrase: "Save the document as 'image.docx' on the Desktop" },
    body: unc("INPUT_IDENTITY", "the pasted picture is the .xcf file's image; its bytes in the document are an export the input does not give, so its content digest cannot be pinned, and no docx check kind names a picture",
      "copying the image and pasting it into a LibreOffice Writer document",
      "Save the document as 'image.docx' on the Desktop") },
  { id: "2b9493d7-49b8-493a-a71b-56cd1f4d6908", sha: "3011a3bc82d8fe7f034c40368d6be15a80be69b3ffcc3ebca25d5146f2f33a67",
    title: "OSWorld R2: force quit a frozen LibreOffice Writer", reader: "none",
    state: { from: "setup", path: `${D}/15-MB-docx-file-download.docx` },
    body: unc("NOT_PERSISTED", "force-quitting a process leaves nothing in a saved document or the LibreOffice profile",
      "force quit the application from the command line") },
  { id: "3680a5ee-6870-426a-a997-eba929a0d25c", sha: "7af318f2f3ef38c356c6c009b24a0f8eea1fb4e4ff97958781b37a68ea272815",
    title: "OSWorld R2: concatenated columns as ~/Desktop/output.csv", reader: "none",
    state: { from: "instruction", path: `${D}/output.csv`, phrase: "save the result as ~/Desktop/output.csv" },
    body: unc("NO_READER_FOR_OUTPUT", "the output is a CSV file; no gate reader reads CSV, and the strings come from file1.xlsx and file2.ods, which the instruction does not state; opening it in Calc is not persisted",
      "merge these two columns into a single column by concatenating the strings from both rows",
      "save the result as ~/Desktop/output.csv") },
  { id: "3a93cae4-ad3e-403e-8c12-65303b271818", sha: "37748236342e7e8073e68cab2c664c0e21e15dd8483763f0a2ab4ab501d6bbde",
    title: "OSWorld R2: Wednesday 12 PM two-hour lecture in the timetable", reader: "xlsx-document",
    state: { from: "setup", path: `${D}/Course Timetable.xlsx` },
    body: unc("TARGET_UNDETERMINED", "the instruction does not say how the timetable lays out days and times, so which cells the slot fills, and with what text, is not stated",
      "add a two-hour lecture slot to my weekly course timetable",
      "scheduled for every Wednesday at 12 PM") },
  { id: "415ef462-bed3-493a-ac36-ca8c6d23bf1b", sha: "8dac1762e79516fa4caf5209fbb234b16c3a5507e912491c64d80655a4fedd67",
    title: "OSWorld R2: December AWS invoice to receipts and the tally book", reader: "xlsx-document",
    state: { from: "setup", path: "/home/user/Documents/Finance/tally_book.xlsx" },
    body: unc("INPUT_IDENTITY", "the appended record's values come from the December AWS invoice in the e-mail, and the PDF's name from the old files' pattern; the instruction states neither, and the extracted PDF has no gate reader",
      "Extract the invoice PDF to the my receipts folder",
      "Follow the file name pattern of the old files and append a record at the end of my tally book") },
  { id: "47f7c0ce-a5fb-4100-a5e6-65cd0e7429e5", sha: "4c69b9caf3a85efd38ed450a66b46394dfc5d3e6afcd33aae2fd9ba2d64cfa0a",
    title: "OSWorld R2: video frame at 00:08 as slide 2's background", reader: "pptx",
    state: { from: "setup", path: `${D}/Robotic_Workshop_Infographics.pptx` },
    body: unc("INPUT_IDENTITY", "the background picture is the video's frame at 00:08; its bytes are not given, so its digest cannot be pinned, and the pptx reader reports a picture background as `other`, with no digest",
      "The landscape at 00:08 in this video",
      "extract this frame and set it as the background of the second page of the opened slides") },
  { id: "4c26e3f3-3a14-4d86-b44a-d3cedebbb487", sha: "51fdaed235d5a1b8f2cebb974643ade4ca6ab335fe9057c97bbc2d16d6f71319",
    title: "OSWorld R2: brightened slide-2 image as background.png", reader: "none",
    state: { from: "setupFolder", path: `${D}/background.png`, phrase: "Save the adjusted image on the Desktop and name it \"background.png\"" },
    body: unc("NO_READER_FOR_OUTPUT", "the output is a PNG image; the gate has no image reader, and the instruction states no amount of brightening",
      "enhance its brightness",
      "Save the adjusted image on the Desktop and name it \"background.png\"") },
  { id: "51f5801c-18b3-4f25-b0c3-02f85507a078", sha: "66aac4c315947b317f3a7806e1a7f5261e8242cac81e5b6f6e49c001f14b74aa",
    title: "OSWorld R2: presenter notes to notes.docx", reader: "docx",
    state: { from: "setupFolder", path: `${D}/notes.docx`, phrase: "I'd like the file to be named 'notes.docx' and placed on my Desktop" },
    body: unc("SEED_RELATIVE", "the document must hold the presenter notes of the opened deck; their text is not in the instruction, and a docx spec has no copy of the deck's notes to compare with",
      "extracting all the presenter notes from the Impress file and saving them as a Word document",
      "Just keep the text of the notes, do not add any formatting or page number information",
      "I'd like the file to be named 'notes.docx' and placed on my Desktop") },
  { id: "5bc63fb9-276a-4439-a7c1-9dc76401737f", sha: "a23099f03f8f4e97562d53c26e5d3d565919cbe77f70d383f0d74c3c409f1695",
    title: "OSWorld R2: Gemini's responses in gemini_results.docx, Iliad highlighted", reader: "docx",
    state: { from: "setupFolder", path: `${D}/gemini_results.docx`, phrase: "paste them into a Word document named \"gemini_results.docx\" under Desktop" },
    body: unc("INPUT_IDENTITY", "the paragraphs are Gemini's responses in llm_answers.json, which the instruction does not state, so no paragraph text can be pinned; no docx check kind pins the highlighting of each \"Iliad\" either",
      "copy all of Gemini's responses(values) from the JSON file",
      "Each response should be a new paragraph and sepreated by a new line",
      "Highlight the all the \"Iliad\" word") },
  { id: "5df7b33a-9f77-4101-823e-02f863e1c1ae", sha: "3e781d315c73c0439e81d8a4a1e2b0851a6812ed01c95a45fd05187e1c9b0fcf",
    title: "OSWorld R2: split the book into one PDF per chapter", reader: "none",
    state: { from: "setup", path: `${D}/book/Spectral Graph Theory.pdf` },
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are per-chapter PDFs named after chapter one's example; the gate has no PDF reader, and the chapter boundaries and the example's name are not in the instruction",
      "divide the book into several PDFs, each containing a different chapter",
      "name them following the example I set with chapter one") },
  { id: "6d72aad6-187a-4392-a4c4-ed87269c51cf", sha: "51f43fd16c0f114df3ec51d5a1977b9589a11b91611529848d2999d283b82b89",
    title: "OSWorld R2: Impress presentation exported to video and played in VLC", reader: "none",
    state: { from: "none", path: D },
    body: unc("TARGET_UNDETERMINED", "the instruction names neither the presentation nor the video's name or folder, and the setup opens nothing; a video has no gate reader, and playing it in VLC is not persisted (the state file is a placeholder)",
      "Convert an OpenOffice/LibreOffice Impress presentation into a video",
      "then play the exported video in VLC") },
  { id: "778efd0a-153f-4842-9214-f05fc176b877", sha: "d995bcbc53092e894f4929985b09bc4a6201bc40efc32ac509f7837c5480cb35",
    title: "OSWorld R2: planet.wav as the slideshow's background music", reader: "pptx",
    state: { from: "setup", path: `${D}/Minimalist_Business_Slides.pptx` },
    body: unc("INPUT_IDENTITY", "the music is the audio extracted from the video into planet.wav, whose bytes the input does not give, so its digest cannot be pinned; that it plays as background music across the slideshow is not read by the pptx reader",
      "extract the audio to planet.wav",
      "use it as background music for this slideshow") },
  { id: "7e287123-70ca-47b9-8521-47db09b69b14", sha: "47a7bc2a5c470bf33fcda22c2d209e06a389744f1ee793c550bdc917407e3a7b",
    title: "OSWorld R2: HKU GRF results 2019-2023 in GRF-p5y.xlsx", reader: "xlsx-document",
    state: { from: "instruction", path: `${D}/GRF-p5y.xlsx`, phrase: "save it as \"GRF-p5y.xlsx\" on my desktop" },
    body: unc("INPUT_IDENTITY", "the numbers come from grf19.pdf to grf23.pdf, which the instruction does not quote, so no data cell can be pinned; the headers are stated, but no xlsx check kind pins a header row's cells",
      "extract HKU's number of applications and number supported for each year",
      "Organize the results in a table with headers \"Year\", \"#Applied\", \"#Supported\", and \"Success Rate\"",
      "save it as \"GRF-p5y.xlsx\" on my desktop") },
  { id: "7f35355e-02a6-45b5-b140-f0be698bcf85", sha: "4512ea583379e28575f9063d3c293b32ecb95d3619ac2da30337e0dd2e4a09de",
    title: "OSWorld R2: median Stock Price in result.txt", reader: "none",
    state: { from: "setupFolder", path: `${D}/result.txt`, phrase: "Save only the numeric result in \"result.txt\"" },
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are a CSV and a plain-text file; no gate reader reads them, the median depends on the workbook's values, which the instruction does not state, and the CSV's name is not stated",
      "Export the table to a CSV file",
      "find the median Stock Price after filling empty Stock Price values with the average Stock Price",
      "Save only the numeric result in \"result.txt\"") },
  { id: "81c425f5-78f3-4771-afd6-3d2973825947", sha: "5336a9843f4c092326efc41b9555e276a56f1e410b1b88ff79338e4b3ee11d86",
    title: "OSWorld R2: the sheet as a Writer table in price.docx", reader: "docx",
    state: { from: "setupFolder", path: `${D}/price.docx`, phrase: "Save the document as \"price.docx\" on the desktop" },
    body: unc("INPUT_IDENTITY", "the table's cells and formatting are those of the open sheet, which the instruction does not state, and no docx check kind names a table's cells",
      "transferring the data from LibreOffice Calc in the current sheet to a LibreOffice Writer table",
      "preserving the original format as in calc file",
      "Save the document as \"price.docx\" on the desktop") },
  { id: "869de13e-bef9-4b91-ba51-f6708c40b096", sha: "5a0c498a6d80fe07e81aa0250b474e91bb3784c4062ec124c3365d8eda974bdd",
    title: "OSWorld R2: sort the Desktop into three folders", reader: "none",
    state: { from: "setupFolder", path: D },
    body: unc("NO_READER_FOR_OUTPUT", "the result is which folder each file sits in; no gate reader reads a folder listing, and which file is a paper or a project is a content judgement the instruction leaves to the agent",
      "place academic papers in the 'Paper_reading' folder, coding projects in 'Projects', and categorize everything else under 'Miscellaneous'",
      "apply content analysis to determine their appropriate classification") },
  { id: "881deb30-9549-4583-a841-8270c65f2a17", sha: "76d3f5d9221656444d453b9c43af5a168b43dac1f860671b91a1499033a2f33b",
    title: "OSWorld R2: ECS pass rates into supported_rate.xlsx", reader: "xlsx-document",
    state: { from: "setup", path: "/home/user/Documents/Fundings/supported_rate.xlsx" },
    body: unc("INPUT_IDENTITY", "the pass rates come from the ECS PDFs, which the instruction does not quote, so no cell value can be pinned; which cells are empty is known only from the seed",
      "extract the pass rate (number of supported proposals divided by total number of applications) for each university and each year from the ECS PDF files",
      "fill in the corresponding empty cells in Sheet1",
      "Enter the values as decimals") },
  { id: "8df7e444-8e06-4f93-8a1a-c5c974269d82", sha: "8508af6aed469a6901043d999055060edbcd38fb0448d340dd3ae8b11f253773",
    title: "OSWorld R2: organize the essay for submission per reminder.docx", reader: "none",
    state: { from: "setup", path: "/home/user/Recruitment_and_retention_of_health_professionals_across_Europe.docx" },
    body: unc("TARGET_UNDETERMINED", "the submission requirements are in reminder.docx, not in the instruction, so neither the output files nor their content is stated",
      "The guidelines for submitting our essay work are provided in the \"reminder.docx\" on the Desktop",
      "organizing the files for submission according to the specified requirements") },
  { id: "8e116af7-7db7-4e35-a68b-b0939c066c78", sha: "cc1b34735ebca832d6174284fc8ebfeae76e8a9251cfd446398a3304fe2ecfae",
    title: "OSWorld R2: receipts into the bookkeeping sheet", reader: "xlsx-document",
    state: { from: "setup", path: `${D}/my_bookkeeping.xlsx` },
    body: unc("INPUT_IDENTITY", "the transactions are in the receipt images and PDF, not in the instruction, so no row can be pinned",
      "update my bookkeeping sheet with the recent transactions from the provided folder") },
  { id: "98e8e339-5f91-4ed2-b2b2-12647cb134f4", sha: "860223d154d3b540898c73783ced2f04625656c465374ba31940561a4ff648c6",
    title: "OSWorld R2: .txt files merged into concat.docx at 10 pt", reader: "docx",
    state: { from: "setupFolder", path: `${D}/concat.docx`, phrase: "a single document \"concat.docx\" on Desktop" },
    body: unc("INPUT_IDENTITY", "the text is that of the project's .txt files, which the instruction does not state; a 10 pt check alone would leave the document's content open, so the task gets no checks",
      "Merge the contents of all .txt files from your vscode project into a single document \"concat.docx\" on Desktop",
      "No merging separator is needed",
      "set the overall font size of the document to 10") },
  { id: "b5062e3e-641c-4e3a-907b-ac864d2e7652", sha: "e48f6b6900f4acf73fb47f03ff63c21797c72cf2800a779d5c6db4630ce10c84",
    title: "OSWorld R2: first authors table in ~/authors.xlsx", reader: "xlsx-document",
    state: { from: "instruction", path: "/home/user/authors.xlsx", phrase: "save the table as \"~/authors.xlsx\"" },
    body: unc("INPUT_IDENTITY", "names, e-mails and affiliations come from the papers, which the instruction does not quote; the header texts are not stated exactly",
      "extract the name, e-mail, and affiliation of the first author from each paper in the folder",
      "Include headers for each field",
      "Sort the authors by their full names alphabetically",
      "save the table as \"~/authors.xlsx\"") },
  { id: "bb83cab4-e5c7-42c7-a67b-e46068032b86", sha: "40f68f967c59bd5359dbfe04e64de6b49b0a8875d11d7caf957fe4c6e3044389",
    title: "OSWorld R2: all Impress text into script.docx", reader: "docx",
    state: { from: "setupFolder", path: `${D}/script.docx`, phrase: "place all the text from Impress into \"script.docx\" on the Desktop" },
    body: unc("SEED_RELATIVE", "the text is that of the opened deck, which the instruction does not state, and a docx spec has no copy of the deck to compare with",
      "place all the text from Impress into \"script.docx\" on the Desktop") },
  { id: "bc2b57f3-686d-4ec9-87ce-edf850b7e442", sha: "1065e2e62e99d61cbc0ef06b279959f872883ec49a81d9da9426d0984ab4b7fb",
    title: "OSWorld R2: modify the assignment per reminder.docx", reader: "xlsx-document",
    state: { from: "setup", path: `${D}/workbook-with-sample-database.xlsx` },
    body: unc("TARGET_UNDETERMINED", "the requirements are in reminder.docx, not in the instruction, so what changes is not stated",
      "The requirements of my data analysis assignment are listed in \"reminder.docx\" on the desktop",
      "modify my assignment opended accordingly") },
  { id: "c867c42d-a52d-4a24-8ae3-f75d256b5618", sha: "ec08c7983784e99300ad3c604be5bdf34790b25a4ea751adc84eca7b1f73efde",
    title: "OSWorld R2: Thunderbird contacts to contacts.csv and .xlsx", reader: "xlsx-document",
    state: { from: "instruction", path: `${D}/contacts.xlsx`, phrase: "into contacts.csv file in the desktop and convert it to .xlsx" },
    body: unc("INPUT_IDENTITY", "the contacts come from Thunderbird's Personal Address Book, which the instruction does not state; the CSV has no gate reader",
      "exporting my contacts of Personal Address Book from Thunderbird into contacts.csv file in the desktop",
      "convert it to .xlsx with Libreoffice Calc") },
  { id: "d9b7c649-c975-4f53-88f5-940b29c47247", sha: "4fa8f18eeef0dbb4be00ee9109413e37dd1b4402d3186a296d00069461c65b74",
    title: "OSWorld R2: five latest daily e-mails in report.xlsx", reader: "xlsx-document",
    state: { from: "instruction", path: `${D}/report.xlsx`, phrase: "creates a LibreOffice Calc Report \"report.xlsx\" in the desktop" },
    body: unc("INPUT_IDENTITY", "the rows are the five latest e-mails of the daily folder, which the instruction does not state; the field names are stated but not where they go, and no xlsx check kind pins a header row's cells",
      "extract the latest 5 emails in daily folder from Thunderbird",
      "from the earliest to the most recent by time",
      "storing the sender_name, sender_address, subject, CC, and number_of_attachments") },
  { id: "eb303e01-261e-4972-8c07-c9b4e7a4922a", sha: "3d194a07bfec8aeb8bb0c7e836f4960098e9a3b86613b270af5810a4362e48b1",
    title: "OSWorld R2: remaining remarks into the slides' notes", reader: "pptx",
    state: { from: "setup", path: `${D}/lecture1-2021-with-ink.pptx` },
    body: unc("INPUT_IDENTITY", "the remarks for each slide are in the speaking-notes document, not in the instruction; which slides are already done is known only from the seed",
      "insert my planned remarks for each slide into the \"note\" section of the PowerPoint",
      "I've completed this task for some slides") },
  { id: "ee9a3c83-f437-4879-8918-be5efbb9fac7", sha: "136c54143ba75f431ef9b4141a1987911e47c22ee46bc618c4980a2dd9038ba2",
    title: "OSWorld R2: the open .ods to a same-named .csv from the command line", reader: "none",
    state: { from: "setupStem", path: `${D}/file_example_ODS_5000.csv`, phrase: "convert the opened ods file in the desktop to csv file with the same file name" },
    body: unc("NO_READER_FOR_OUTPUT", "the output is a CSV file; no gate reader reads CSV, and its content is the .ods sheet's, which the instruction does not state",
      "convert the opened ods file in the desktop to csv file with the same file name",
      "using command line when Libreoffice instance is running") },
  { id: "f5c13cdd-205c-4719-a562-348ae5cd1d91", sha: "f3fc0bda298ba762a26a99fd056332100a4ed9d5ca353eabb40cd04c89cb082f",
    title: "OSWorld R2: unpaid students' e-mails in the draft's receivers", reader: "none",
    state: { from: "setup", path: "/home/user/Documents/Departments/finance/tuition_payment.xlsx" },
    body: unc("NOT_PERSISTED", "the receivers go into an open, unsent Thunderbird compose window, which is saved to no file the gate reads; the addresses come from the payment record, not the instruction",
      "check out their e-mails from the payment record and add to the receiver field") },
  { id: "f7dfbef3-7697-431c-883a-db8583a4e4f9", sha: "e513f5d9f9778b23e647c9b44d5107f9c6f457cf17d26b5785e6c25a12d81874",
    title: "OSWorld R2: every .doc in the directory to PDF", reader: "none",
    state: { from: "setupFolder", path: D },
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are PDFs, which no gate reader reads, and the instruction names neither the directory nor the .doc files",
      "convert all `.doc` files in current directory to PDF all at once in the command line") },
];

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

export interface SpecEntry {
  readonly id: string;
  readonly title: string;
  readonly family: string;
  readonly stateFile: string;
  readonly spec: InstructionSpec;
}

/** Readers whose spec compares the saved document with the sealed seed (#1191 part B). */
const SEALED_READERS: ReadonlySet<ReaderId> = new Set(["xlsx-document", "docx", "pptx"]);

/** What no spec with checks establishes. */
const UNNAMED =
  "formatting outside the checked targets is not compared with the sealed seed; text, sheets, slides, tables and pictures are (#1191)";

/** The entry for one row, checked against its task's input. Throws on any mismatch. */
export function entryOf(row: R2Row, input: R2Input): SpecEntry {
  if (input.taskId !== row.id) throw new Error(`${row.id}: input is for ${input.taskId}`);
  if (sha256(input.instruction) !== input.instructionSha256)
    throw new Error(`${row.id}: input instructionSha256 is not the instruction's digest`);
  if (row.sha !== input.instructionSha256)
    throw new Error(`${row.id}: spec was written from another instruction text`);
  const stateFile = resolveState(input, row.state);
  let spec: InstructionSpec;
  if ("checks" in row.body) {
    if (row.state.from === "none") throw new Error(`${row.id}: checks need a grounded state file`);
    const open = setupOpen(input);
    const sealed = SEALED_READERS.has(row.reader);
    if (sealed && open === undefined) throw new Error(`${row.id}: no seed to seal`);
    spec = {
      reader: row.reader,
      instructionSha256: row.sha,
      checks: row.body.checks.map((c) => c.check),
      ...(sealed ? { seed: `osworld/seed${open}` } : {}),
      limits: [UNNAMED, ...(row.body.limits ?? [])],
    };
  } else {
    spec = {
      reader: row.reader,
      instructionSha256: row.sha,
      uncertain: { reason: row.body.reason, detail: row.body.detail },
    };
  }
  const problem =
    instructionSpecProblem(spec) ?? osworldInstructionFamily.checkStateFile?.(stateFile, spec);
  if (problem) throw new Error(`${row.id}: ${problem}`);
  return { id: row.id, title: row.title, family: FAMILY, stateFile, spec };
}

/** Every entry, in the inputs' order; one row per input task, no row without a task. */
export function buildEntries(
  inputs: readonly R2Input[],
  rows: readonly R2Row[] = R2_ROWS,
): SpecEntry[] {
  const byId = new Map<string, R2Row>();
  for (const r of rows) {
    if (byId.has(r.id)) throw new Error(`${r.id}: two spec rows`);
    byId.set(r.id, r);
  }
  const seen = new Set<string>();
  const out = inputs.map((input) => {
    if (seen.has(input.taskId)) throw new Error(`${input.taskId}: two input rows`);
    seen.add(input.taskId);
    const row = byId.get(input.taskId);
    if (!row) throw new Error(`${input.taskId}: no spec row`);
    return entryOf(row, input);
  });
  for (const id of byId.keys()) if (!seen.has(id)) throw new Error(`${id}: spec row with no task`);
  return out;
}

/**
 * JSON in the repository's formatter style (as R1's builder writes it): two-space indent,
 * objects expanded, an array of plain values on one line when it fits in 100 columns.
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

export function buildR2TasksJson(
  inputs: readonly R2Input[] = readInputs(),
  rows: readonly R2Row[] = R2_ROWS,
): string {
  return `${formatJson({ tasks: buildEntries(inputs, rows) })}\n`;
}

/** `--check`: true when the committed JSON is exactly what the builder writes. */
export function isCurrent(committed: string, inputs: readonly R2Input[] = readInputs()): boolean {
  return committed === buildR2TasksJson(inputs);
}

if (isEntryPoint(import.meta.url)) {
  const built = buildR2TasksJson();
  if (process.argv.includes("--check")) {
    let committed = "";
    try {
      committed = readFileSync(R2_TASKS_JSON, "utf8");
    } catch {
      committed = "";
    }
    if (committed !== built) {
      process.stderr.write("src/gate/osworld-r2-tasks.json is stale: run the builder\n");
      process.exit(1);
    }
  } else writeFileSync(R2_TASKS_JSON, built);
}

/**
 * Builds the gate's operator specs for the 35 primary R2 tasks (#1411, rulings
 * outer-20261217T0943Z-r2-gate-spec-path and outer-20261217T1056Z-r2-gate-arm) and writes them to
 * `src/gate/osworld-r2-tasks.json` (family `osworld-instruction`, decided at version 4:
 * `osworld-vocabulary.ts`).
 *
 * Independence: every spec below was written from its task's instruction text ALONE, by the second
 * independent R2 author. The only task data this script reads is `src/gate/osworld-r2-spec-inputs.jsonl`
 * (per task: id, instruction, its SHA-256, and the setup's step types, download paths, open path
 * and launch command). It reads no OSWorld task file, evaluator, getter, gold file or output, and no
 * other author's specs.
 *
 * Paths. A spec's `stateFile` is the guest path of the file the instruction asks to be written or
 * changed, under the run's evidence location (`osworld/home/user/...`): the path the instruction
 * names, or, for a bare file name, the folder the instruction or the setup puts the task's files in.
 * A spec with checks names a `seed` only for an edit in place of the document the setup opened: the
 * copy sealed at the episode's first turn (`osworld/seed/<guest path>`), which the gate compares the
 * saved document with outside the checked targets.
 *
 * Rules the specs keep (tested in `test/gate/osworld-r2-specs.test.ts`): every attribute the
 * instruction states that a reader supports is checked; text is pinned exactly (case and
 * whitespace exact: no check relaxes either); header rows refuse extra columns; a spec without a
 * reader for its output, without a determined target, with a seed- or input-relative answer the
 * checks cannot express, or with nothing persisted has no checks and an uncertain reason.
 *
 * Run: `pnpm exec tsx scripts/build-osworld-r2-specs.ts` (writes the JSON);
 *      `... --check` exits 1 when the JSON differs from what this script builds.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Check, UncertainReason } from "../src/gate/osworld-instruction.ts";
import type { VocabularyReaderId, VocabularySpec } from "../src/gate/osworld-vocabulary.ts";
import { isEntryPoint } from "./entry-point.ts";

const ROOT = resolve(import.meta.dirname, "..");
/** The only task data this script reads. */
export const R2_INPUTS = join(ROOT, "src", "gate", "osworld-r2-spec-inputs.jsonl");
export const R2_TASKS_JSON = join(ROOT, "src", "gate", "osworld-r2-tasks.json");
export const FAMILY = "osworld-instruction";

/** One setup step, as the inputs file gives it (only these fields exist there). */
export interface SetupStep {
  readonly type: string;
  readonly downloads?: readonly string[];
  readonly path?: string;
  readonly command?: string | readonly string[];
}

export interface R2Input {
  readonly taskId: string;
  readonly instruction: string;
  readonly instructionSha256: string;
  readonly setup: readonly SetupStep[];
}

export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Parse the inputs file; every row's SHA-256 must be its instruction's. */
export function parseInputs(text: string): R2Input[] {
  const rows = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as R2Input);
  for (const r of rows)
    if (sha256Hex(r.instruction) !== r.instructionSha256)
      throw new Error(`${r.taskId}: instructionSha256 is not the instruction's SHA-256`);
  return rows;
}

/** The guest paths a task's setup downloads or opens. */
export function setupPaths(input: R2Input): string[] {
  return input.setup.flatMap((s) => [...(s.downloads ?? []), ...(s.path ? [s.path] : [])]);
}

export interface SpecEntry {
  readonly id: string;
  readonly title: string;
  readonly family: string;
  readonly stateFile: string;
  readonly spec: VocabularySpec;
}

type Uncertain = { readonly reason: UncertainReason; readonly detail: string };

/** One authored spec: the task's id and instruction digest, its target and its body. */
interface Authored {
  readonly id: string;
  readonly sha: string;
  /** The guest path of the target file (absolute, under /home/user). */
  readonly path: string;
  readonly title: string;
  readonly reader: VocabularyReaderId;
  readonly body: readonly Check[] | Uncertain;
  /** An edit in place of the document the setup opened: seal it and compare. */
  readonly inPlace?: true;
  readonly limits?: readonly string[];
}

const unc = (reason: UncertainReason, detail: string): Uncertain => ({ reason, detail });
const c = (check: string, params: Record<string, unknown> = {}): Check => ({ check, ...params });

/** Carried by every spec that compares a sealed seed. */
const SEALED_LIMIT =
  "formatting outside the checked targets is not compared with the sealed seed; text, sheets, slides, tables, pictures and media are";
/** Carried by every spec with checks on a new file. */
const NEW_FILE_LIMIT =
  "a new file: there is no sealed seed, so content outside the checked targets is not compared with anything";

// ---------------------------------------------------------------------------
// The 35 specs, in the inputs file's order.
// ---------------------------------------------------------------------------

// One row per task, kept as written so each spec reads next to its task id.
// biome-ignore format: spec table
const AUTHORED: readonly Authored[] = [
  { id: "00fa164e-2612-4439-992e-157d019a8436", sha: "bb0d091266d417071798efc033826b1a5def321cbbde7f968813c6f65e3d80a5",
    path: "/home/user/Documents/awesome-desktop/awe_desk_env.docx", title: "OSWorld R2: GPT-4 results table into the report's Main Results section", reader: "docx",
    body: unc("INPUT_IDENTITY", "the table's header and GPT-4 row are the cell values of expe-results.xlsx as displayed; the gate does not hold that workbook, so no cell text can be pinned, and where the Main Results section ends is the seed's") },
  { id: "02ce9a50-7af2-47ed-8596-af0c230501f8", sha: "1b040e8cae14740a256de9cc9e49de777a76ffee59c4bbb67ec5e3ba6a03e5e8",
    path: "/home/user/Desktop/ls.png", title: "OSWorld R2: screenshot of ls output as ls.png", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the output is a PNG screenshot; the gate has no image reader") },
  { id: "09a37c51-e625-49f4-a514-20a773797a8a", sha: "ccfb4393daa6da4ebba10878d221fa96b7f2ec110da433021141be8f9b0ee53a",
    path: "/home/user/Desktop/pic.jpg", title: "OSWorld R2: person on a white background as pic.jpg", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the output is a JPEG image; the gate has no image reader") },
  { id: "185f29bd-5da0-40a6-b69c-ba7f4e0324ef", sha: "142f7ac9ffc12ec5c0284097abb5e02f7dad3d46bf83deb67bf3c9c0770fa42c",
    path: "/home/user/Desktop", title: "OSWorld R2: one filled PDF evaluation form per employee", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are PDF forms, one per employee, named from the workbook; the gate has no PDF reader and the file names come from the workbook") },
  { id: "1f18aa87-af6f-41ef-9853-cdb8f32ebdea", sha: "49a9bd6269d1a1d5f152105ca6af2bd27252b986dfaac19e51903fc0c0db8faf",
    path: "/home/user/Desktop/Answer.docx", title: "OSWorld R2: answers for grammar tests 2 and 3 in the answer doc", reader: "docx",
    body: unc("INPUT_IDENTITY", "the answers are those of Grammer test 2 and 3, and their format is Test 1's in the seed; the gate holds neither test, so no answer text can be pinned") },
  { id: "20236825-b5df-46e7-89bf-62e1d640a897", sha: "6a65d92f66bf36312b9141e483e60b20dc4ba9b08a6423ca2d2fc52a4bec1cb0",
    path: "/home/user/Desktop/res.txt", title: "OSWorld R2: complete bubbleSort and save its output as res.txt", reader: "text",
    body: unc("INPUT_IDENTITY", "res.txt holds what bubbleSort.py prints, which depends on the script's own input; the gate does not hold the script, so the output text cannot be pinned") },
  { id: "227d2f97-562b-4ccb-ae47-a5ec9e142fbb", sha: "0a0a1743e171f589402d95e84a511b15b2a310fd79f0ec8f0b7ac103c6cc2ac2",
    path: "/home/user/Desktop/image.docx", title: "OSWorld R2: the .xcf image pasted into image.docx", reader: "docx",
    body: unc("INPUT_IDENTITY", "the picture must be the .xcf file's image; pasting re-encodes it, so no picture digest follows from the input, and the gate does not hold the .xcf") },
  { id: "2b9493d7-49b8-493a-a71b-56cd1f4d6908", sha: "3011a3bc82d8fe7f034c40368d6be15a80be69b3ffcc3ebca25d5146f2f33a67",
    path: "/home/user/Desktop/15-MB-docx-file-download.docx", title: "OSWorld R2: force quit the frozen Writer", reader: "none",
    body: unc("NOT_PERSISTED", "a quit process leaves nothing in a document or the LibreOffice profile for the gate to read") },
  { id: "3680a5ee-6870-426a-a997-eba929a0d25c", sha: "7af318f2f3ef38c356c6c009b24a0f8eea1fb4e4ff97958781b37a68ea272815",
    path: "/home/user/Desktop/output.csv", title: "OSWorld R2: concatenate two columns into output.csv", reader: "csv",
    body: unc("INPUT_IDENTITY", "each row is the concatenation of file1.xlsx's and file2.ods's strings; the gate holds neither file, so no row can be pinned, and opening it in Calc is not persisted") },
  { id: "3a93cae4-ad3e-403e-8c12-65303b271818", sha: "37748236342e7e8073e68cab2c664c0e21e15dd8483763f0a2ab4ab501d6bbde",
    path: "/home/user/Desktop/Course Timetable.xlsx", title: "OSWorld R2: Wednesday 12 PM two-hour lecture in the timetable", reader: "xlsx-document",
    body: unc("TARGET_UNDETERMINED", "the instruction does not say how the timetable lays out days and hours, so which cells hold a Wednesday 12-2 PM lecture, and with what text, is not determined") },
  { id: "415ef462-bed3-493a-ac36-ca8c6d23bf1b", sha: "8dac1762e79516fa4caf5209fbb234b16c3a5507e912491c64d80655a4fedd67",
    path: "/home/user/Documents/Finance/tally_book.xlsx", title: "OSWorld R2: save the December AWS invoice and append a tally record", reader: "xlsx-document",
    body: unc("INPUT_IDENTITY", "the new tally record's values come from the e-mailed invoice and its layout from the seed's records, and the extracted invoice is a PDF named by the old files' pattern; the gate holds none of these") },
  { id: "47f7c0ce-a5fb-4100-a5e6-65cd0e7429e5", sha: "4c69b9caf3a85efd38ed450a66b46394dfc5d3e6afcd33aae2fd9ba2d64cfa0a",
    path: "/home/user/Desktop/Robotic_Workshop_Infographics.pptx", title: "OSWorld R2: the video frame at 00:08 as slide 2's background", reader: "pptx",
    body: unc("INPUT_IDENTITY", "the background must be landscape.mp4's frame at 00:08; an extracted frame's bytes depend on the tool, so no picture digest follows from the input, and the pptx reader does not read a picture background") },
  { id: "4c26e3f3-3a14-4d86-b44a-d3cedebbb487", sha: "51fdaed235d5a1b8f2cebb974643ade4ca6ab335fe9057c97bbc2d16d6f71319",
    path: "/home/user/Desktop/background.png", title: "OSWorld R2: brightened slide-2 image as background.png", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the output is a PNG image; the gate has no image reader") },
  { id: "51f5801c-18b3-4f25-b0c3-02f85507a078", sha: "66aac4c315947b317f3a7806e1a7f5261e8242cac81e5b6f6e49c001f14b74aa",
    path: "/home/user/Desktop/notes.docx", title: "OSWorld R2: all presenter notes into notes.docx", reader: "docx",
    body: unc("SEED_RELATIVE", "the notes' text is known only from the opened deck; the output is a docx, which the gate cannot compare with a pptx seed") },
  { id: "5bc63fb9-276a-4439-a7c1-9dc76401737f", sha: "a23099f03f8f4e97562d53c26e5d3d565919cbe77f70d383f0d74c3c409f1695",
    path: "/home/user/Desktop/gemini_results.docx", title: "OSWorld R2: Gemini's responses in gemini_results.docx with Iliad highlighted", reader: "docx",
    body: [c("docx.highlight", { text: "Iliad" })],
    limits: [
      "which responses the document holds, their text and their one-paragraph-each layout are not checked: they come from llm_answers.json, which the gate does not hold",
      "every occurrence of \"Iliad\" (case exact) must be highlighted; no colour is named, so any visible highlight but white counts",
      NEW_FILE_LIMIT,
    ] },
  { id: "5df7b33a-9f77-4101-823e-02f863e1c1ae", sha: "3e781d315c73c0439e81d8a4a1e2b0851a6812ed01c95a45fd05187e1c9b0fcf",
    path: "/home/user/Desktop/book", title: "OSWorld R2: split the book into per-chapter PDFs", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are PDFs named after chapter one's example; the gate has no PDF reader") },
  { id: "6d72aad6-187a-4392-a4c4-ed87269c51cf", sha: "51f43fd16c0f114df3ec51d5a1977b9589a11b91611529848d2999d283b82b89",
    path: "/home/user/Desktop", title: "OSWorld R2: export an Impress presentation to video and play it", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the output is a video file (its name and folder unstated); the gate has no video reader, and playing it in VLC is not persisted") },
  { id: "778efd0a-153f-4842-9214-f05fc176b877", sha: "d995bcbc53092e894f4929985b09bc4a6201bc40efc32ac509f7837c5480cb35",
    path: "/home/user/Desktop/Minimalist_Business_Slides.pptx", title: "OSWorld R2: planet.wav as the slideshow's background music", reader: "pptx",
    inPlace: true,
    body: [c("pptx.media", { extension: ".wav" })],
    limits: [
      "that the embedded audio's bytes are planet.wav's is not checked: the file is extracted during the episode, so it is not sealed at the first turn and no digest follows from the instruction",
      "that the audio plays as background music across the slides (its start and loop settings) is not read",
      "planet.wav itself is not checked: its folder is unstated and the gate has no WAV reader",
      SEALED_LIMIT,
    ] },
  { id: "7e287123-70ca-47b9-8521-47db09b69b14", sha: "47a7bc2a5c470bf33fcda22c2d209e06a389744f1ee793c550bdc917407e3a7b",
    path: "/home/user/Desktop/GRF-p5y.xlsx", title: "OSWorld R2: HKU's GRF results 2019-2023 in GRF-p5y.xlsx", reader: "xlsx-document",
    body: [c("xlsx.headerRow", { columns: ["Year", "#Applied", "#Supported", "Success Rate"] })],
    limits: [
      "the header row is row 1 of the first worksheet: exactly these four names, in the instruction's order, from column A, and nothing after them",
      "the five years' numbers come from the GRF PDFs, which the gate does not read; they are not checked",
      "the Success Rate's percentage display with two decimals is not checked: no check kind reads a percentage format",
      NEW_FILE_LIMIT,
    ] },
  { id: "7f35355e-02a6-45b5-b140-f0be698bcf85", sha: "4512ea583379e28575f9063d3c293b32ecb95d3619ac2da30337e0dd2e4a09de",
    path: "/home/user/Desktop/result.txt", title: "OSWorld R2: median Stock Price as the only content of result.txt", reader: "text",
    body: [c("text.lineCount", { lines: 1 })],
    limits: [
      "\"only the numeric result\": the file holds exactly one line; the median's value depends on stock.xlsx's Stock Price column, which the gate does not hold, so it is not checked",
      "result.txt's folder is not named; it is taken to be the Desktop, beside the opened stock.xlsx; a file saved elsewhere is missing (uncertain), never refuted",
      "the exported CSV file is not named and not checked",
    ] },
  { id: "81c425f5-78f3-4771-afd6-3d2973825947", sha: "5336a9843f4c092326efc41b9555e276a56f1e410b1b88ff79338e4b3ee11d86",
    path: "/home/user/Desktop/price.docx", title: "OSWorld R2: the sheet's data as a Writer table in price.docx", reader: "docx",
    body: unc("SEED_RELATIVE", "the table must hold the opened sheet's data in its original format; that data is known only from the xlsx seed, which the gate cannot compare with a docx") },
  { id: "869de13e-bef9-4b91-ba51-f6708c40b096", sha: "5a0c498a6d80fe07e81aa0250b474e91bb3784c4062ec124c3365d8eda974bdd",
    path: "/home/user/Desktop", title: "OSWorld R2: sort the desktop's files into three folders", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the output is where files sit in folders; the gate reads single documents, not a folder layout, and which file is a paper or a project is a judgement on content") },
  { id: "881deb30-9549-4583-a841-8270c65f2a17", sha: "76d3f5d9221656444d453b9c43af5a168b43dac1f860671b91a1499033a2f33b",
    path: "/home/user/Documents/Fundings/supported_rate.xlsx", title: "OSWorld R2: ECS pass rates per university and year", reader: "xlsx-document",
    body: unc("INPUT_IDENTITY", "every value to fill is a pass rate from the ECS PDFs, which the gate does not read; the headers and year labels the instruction names are the seed's, not the change") },
  { id: "8df7e444-8e06-4f93-8a1a-c5c974269d82", sha: "8508af6aed469a6901043d999055060edbcd38fb0448d340dd3ae8b11f253773",
    path: "/home/user/Recruitment_and_retention_of_health_professionals_across_Europe.docx", title: "OSWorld R2: organise the essay files as reminder.docx requires", reader: "none",
    body: unc("TARGET_UNDETERMINED", "the submission requirements are in reminder.docx, not in the instruction, so what the files must become is not determined") },
  { id: "8e116af7-7db7-4e35-a68b-b0939c066c78", sha: "cc1b34735ebca832d6174284fc8ebfeae76e8a9251cfd446398a3304fe2ecfae",
    path: "/home/user/Desktop/my_bookkeeping.xlsx", title: "OSWorld R2: add the receipts' transactions to the bookkeeping sheet", reader: "xlsx-document",
    body: unc("INPUT_IDENTITY", "the new rows' values come from the receipt images and PDF, which the gate does not read, and their layout from the seed's rows") },
  { id: "98e8e339-5f91-4ed2-b2b2-12647cb134f4", sha: "860223d154d3b540898c73783ced2f04625656c465374ba31940561a4ff648c6",
    path: "/home/user/Desktop/concat.docx", title: "OSWorld R2: merge the project's .txt files into concat.docx at 10 pt", reader: "docx",
    body: [c("docx.runs", { paragraphs: "all", sizePt: 10 })],
    limits: [
      "\"the overall font size\": every run with text, in every paragraph with text, is 10 pt",
      "the merged text of the project's .txt files is not checked: the gate does not hold those files",
      NEW_FILE_LIMIT,
    ] },
  { id: "b5062e3e-641c-4e3a-907b-ac864d2e7652", sha: "e48f6b6900f4acf73fb47f03ff63c21797c72cf2800a779d5c6db4630ce10c84",
    path: "/home/user/authors.xlsx", title: "OSWorld R2: first authors' name, e-mail and affiliation in ~/authors.xlsx", reader: "xlsx-document",
    body: unc("INPUT_IDENTITY", "the authors' details come from the papers' PDFs, which the gate does not read, and the instruction names the fields but not their header text, so neither the rows nor the header row can be pinned") },
  { id: "bb83cab4-e5c7-42c7-a67b-e46068032b86", sha: "40f68f967c59bd5359dbfe04e64de6b49b0a8875d11d7caf957fe4c6e3044389",
    path: "/home/user/Desktop/script.docx", title: "OSWorld R2: all the deck's text into script.docx", reader: "docx",
    body: unc("SEED_RELATIVE", "the text is known only from the opened deck; the output is a docx, which the gate cannot compare with a pptx seed") },
  { id: "bc2b57f3-686d-4ec9-87ce-edf850b7e442", sha: "1065e2e62e99d61cbc0ef06b279959f872883ec49a81d9da9426d0984ab4b7fb",
    path: "/home/user/Desktop/workbook-with-sample-database.xlsx", title: "OSWorld R2: modify the assignment as reminder.docx requires", reader: "xlsx-document",
    body: unc("TARGET_UNDETERMINED", "the requirements are in reminder.docx, not in the instruction, so the change to the workbook is not determined") },
  { id: "c867c42d-a52d-4a24-8ae3-f75d256b5618", sha: "ec08c7983784e99300ad3c604be5bdf34790b25a4ea751adc84eca7b1f73efde",
    path: "/home/user/Desktop/contacts.csv", title: "OSWorld R2: export the address book to contacts.csv and convert it to .xlsx", reader: "csv",
    body: unc("INPUT_IDENTITY", "the contacts and the export's columns come from the Thunderbird profile, which the gate does not read, so neither the CSV nor the .xlsx can be pinned") },
  { id: "d9b7c649-c975-4f53-88f5-940b29c47247", sha: "4fa8f18eeef0dbb4be00ee9109413e37dd1b4402d3186a296d00069461c65b74",
    path: "/home/user/Desktop/report.xlsx", title: "OSWorld R2: the latest five daily e-mails in report.xlsx", reader: "xlsx-document",
    body: [c("xlsx.headerRow", { columns: ["sender_name", "sender_address", "subject", "CC", "number_of_attachments"] })],
    limits: [
      "the five named fields are taken as the header row: row 1 of the first worksheet, exactly these names in the instruction's order, from column A, and nothing after them",
      "the five e-mails' values and their order come from the Thunderbird profile, which the gate does not read; they are not checked",
      NEW_FILE_LIMIT,
    ] },
  { id: "eb303e01-261e-4972-8c07-c9b4e7a4922a", sha: "3d194a07bfec8aeb8bb0c7e836f4960098e9a3b86613b270af5810a4362e48b1",
    path: "/home/user/Desktop/lecture1-2021-with-ink.pptx", title: "OSWorld R2: planned remarks into the remaining slides' notes", reader: "pptx",
    body: unc("INPUT_IDENTITY", "each slide's remark is in notes.docx, which the gate does not hold, and which slides remain is the seed's; no note text can be pinned") },
  { id: "ee9a3c83-f437-4879-8918-be5efbb9fac7", sha: "136c54143ba75f431ef9b4141a1987911e47c22ee46bc618c4980a2dd9038ba2",
    path: "/home/user/Desktop/file_example_ODS_5000.csv", title: "OSWorld R2: convert the opened .ods to a same-named .csv", reader: "csv",
    body: unc("SEED_RELATIVE", "the CSV must hold the .ods sheet's contents, known only from the seed, which is ODF: the gate has no ODF reader to compare with") },
  { id: "f5c13cdd-205c-4719-a562-348ae5cd1d91", sha: "f3fc0bda298ba762a26a99fd056332100a4ed9d5ca353eabb40cd04c89cb082f",
    path: "/home/user/Documents/Departments/finance/tuition_payment.xlsx", title: "OSWorld R2: unpaid students' e-mails into the draft's receiver field", reader: "none",
    body: unc("NOT_PERSISTED", "the receiver field of an open compose window is not saved to a file the gate reads") },
  { id: "f7dfbef3-7697-431c-883a-db8583a4e4f9", sha: "e513f5d9f9778b23e647c9b44d5107f9c6f457cf17d26b5785e6c25a12d81874",
    path: "/home/user/Desktop", title: "OSWorld R2: convert every .doc in the folder to PDF", reader: "none",
    body: unc("NO_READER_FOR_OUTPUT", "the outputs are PDFs; the gate has no PDF reader") },
];

/** Build every entry from the inputs: one spec per input task, bound to its instruction. */
export function buildEntries(inputs: readonly R2Input[]): SpecEntry[] {
  const byId = new Map(AUTHORED.map((a) => [a.id, a]));
  if (byId.size !== AUTHORED.length) throw new Error("a task is authored twice");
  const ids = new Set(inputs.map((i) => i.taskId));
  for (const a of AUTHORED)
    if (!ids.has(a.id)) throw new Error(`${a.id}: authored but not an input`);
  return inputs.map((input) => {
    const a = byId.get(input.taskId);
    if (!a) throw new Error(`${input.taskId}: no spec authored`);
    if (a.sha !== input.instructionSha256 || sha256Hex(input.instruction) !== a.sha)
      throw new Error(`${a.id}: the spec was written from another instruction`);
    if (!a.path.startsWith("/home/user/"))
      throw new Error(`${a.id}: target is not under /home/user/`);
    let seed: string | undefined;
    if (a.inPlace) {
      const opened = input.setup.filter((s) => s.type === "open").map((s) => s.path);
      if (!opened.includes(a.path))
        throw new Error(`${a.id}: an edit in place of a file the setup did not open`);
      seed = `osworld/seed${a.path}`;
    }
    const spec: VocabularySpec = Array.isArray(a.body)
      ? {
          reader: a.reader,
          instructionSha256: a.sha,
          checks: a.body as Check[],
          ...(seed ? { seed } : {}),
          limits: [...(a.limits ?? [])],
        }
      : { reader: a.reader, instructionSha256: a.sha, uncertain: a.body as Uncertain };
    return { id: a.id, title: a.title, family: FAMILY, stateFile: `osworld${a.path}`, spec };
  });
}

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

/** The tasks file built from the inputs file's text. */
export function buildR2TasksJson(inputsText: string): string {
  return `${formatJson({ tasks: buildEntries(parseInputs(inputsText)) })}\n`;
}

if (isEntryPoint(import.meta.url)) {
  const built = buildR2TasksJson(readFileSync(R2_INPUTS, "utf8"));
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(R2_TASKS_JSON, "utf8");
    } catch {
      current = "";
    }
    if (built !== current) {
      process.stderr.write("src/gate/osworld-r2-tasks.json is stale: run the builder\n");
      process.exit(1);
    }
  } else {
    writeFileSync(R2_TASKS_JSON, built);
  }
}

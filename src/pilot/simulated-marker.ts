/**
 * The marker file a simulated (dry-run or plumbing) pilot run writes into its run
 * directory, so no reader can take its rows as evidence. `runner.ts` writes it and
 * re-exports this constant; readers that only need the name (the proof exporter) import
 * it from here, so they do not load the runner (#830).
 */
export const SIMULATED_FILE = "SIMULATED";

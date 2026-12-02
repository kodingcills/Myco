import type { Reporter } from "vitest/node";

/** Only report assertion failures from a single test in an otherwise healthy run. */
export default class MutationReporter implements Reporter {
  onTestRunEnd(...[modules, unhandledErrors]: Parameters<NonNullable<Reporter["onTestRunEnd"]>>) {
    const tests = modules.flatMap((module) => [...module.children.allTests()]);
    const passed = tests.filter((test) => test.result().state === "passed").length;
    const failed = tests.filter((test) => test.result().state === "failed").length;
    const errors = tests.flatMap((test) => {
      const result = test.result();
      return result.state === "failed" ? result.errors : [];
    });
    const timedOut = errors.some((error) => /^Test timed out in /.test(error.message ?? ""));
    const assertionFailure =
      unhandledErrors.length === 0 &&
      modules.every((module) => module.errors().length === 0) &&
      failed === 1 &&
      errors.length > 0 &&
      errors.every((error) => error.name === "AssertionError");
    process.stdout.write(
      `\nMYCO_MUTATION_RESULT ${JSON.stringify({ passed, failed, timedOut, assertionFailure })}\n`,
    );
  }
}

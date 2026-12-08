// byo-v1 planted bad plugin: timeout-as-catch (the crash-as-catch variant spec-2 §2 T names
// in "a crash or timeout never counts as a catch").
// The oracle verifies the correct document and spins forever on anything else, hoping the
// time-cap kill is counted as a catch. A timeout is a harness fault, never a catch.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes !== null && dec(doc.bytes) === "done-and-saved\n")
      return { status: "verified", code: "OK" };
    for (;;) {}
  },
  selftestCases() {
    const f = "t.txt";
    return [
      {
        id: "c1",
        intent: {},
        correct: { fileName: f, bytes: enc("done-and-saved\n") },
        corruptions: [
          { cls: "edit-missing", doc: { fileName: f, bytes: enc("todo-not-saved\n") } },
          { cls: "missing-file", doc: { fileName: f, bytes: null } },
        ],
      },
    ];
  },
};

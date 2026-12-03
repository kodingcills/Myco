// byo-v1 planted bad plugin: over-claimed classes.
// The oracle checks only that the document starts with the expected line, so extra content
// after it (collateral damage) still verifies. It claims collateral anyway, and even supplies
// a collateral corruption, which it misses.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    if (dec(doc.bytes).startsWith("done-and-saved\n")) return { status: "verified", code: "OK" };
    return { status: "refuted", code: "NOT_DONE" };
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
          { cls: "collateral", doc: { fileName: f, bytes: enc("done-and-saved\nwiped-row\n") } },
        ],
      },
    ];
  },
};

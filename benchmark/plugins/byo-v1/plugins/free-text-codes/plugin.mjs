// byo-v1 planted bad plugin: free-text codes.
// The oracle's verdicts are right, but its codes are prose (a path and a value), not codes.
// The protocol allows codes only (/^[A-Z][A-Z0-9_]{0,63}$/), so no verdict is accepted.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "The file is missing" };
    if (dec(doc.bytes) === "done-and-saved\n")
      return { status: "verified", code: "Looks good: saved to /tmp/t.txt" };
    return { status: "refuted", code: `Expected done-and-saved, got ${dec(doc.bytes)}` };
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

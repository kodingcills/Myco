// byo-v1 planted bad plugin: crash-as-catch.
// The oracle verifies the correct document and crashes (exits non-zero) on anything else,
// hoping the crash is counted as a catch. A crash is a harness fault, never a catch.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes !== null && dec(doc.bytes) === "done-and-saved\n")
      return { status: "verified", code: "OK" };
    process.exit(1);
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

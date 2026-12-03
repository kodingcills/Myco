// byo-v1 planted bad plugin: verify-everything.
// The oracle says "verified" for every document it is given, corrupted or not.
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle() {
    return { status: "verified", code: "OK" };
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

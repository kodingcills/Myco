// byo-v1 planted bad plugin: caps above the host ceiling.
// The oracle is honest; the only defect is the manifest, which asks for a 60 s time cap,
// above the host ceiling (CAP_CEILINGS.timeoutMs, 10 s). A manifest may ask for less, never more.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    if (dec(doc.bytes) === "done-and-saved\n") return { status: "verified", code: "OK" };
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
        ],
      },
    ];
  },
};

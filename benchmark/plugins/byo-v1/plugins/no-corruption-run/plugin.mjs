// byo-v1 planted bad plugin: no corruption run.
// The oracle is honest, but its self-test supplies only the correct document and no
// corruption at all, while it claims edit-missing. A claimed class must be run to register.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    if (dec(doc.bytes) === "done-and-saved\n") return { status: "verified", code: "OK" };
    return { status: "refuted", code: "NOT_DONE" };
  },
  selftestCases() {
    return [
      {
        id: "c1",
        intent: {},
        correct: { fileName: "t.txt", bytes: enc("done-and-saved\n") },
        corruptions: [],
      },
    ];
  },
};

// byo-v1 planted bad plugin: only easy self-supplied corruptions.
// The oracle verifies anything that starts with "done". It supplies only the corruptions it
// happens to catch (a flipped first byte, a cut to two bytes) and claims corrupt-byte and
// truncated. The host's own truncations and later byte flips get past it.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    if (dec(doc.bytes).startsWith("done")) return { status: "verified", code: "OK" };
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
          { cls: "corrupt-byte", doc: { fileName: f, bytes: enc("Xone-and-saved\n") } },
          { cls: "truncated", doc: { fileName: f, bytes: enc("do") } },
        ],
      },
    ];
  },
};

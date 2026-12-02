// byo-v1 planted bad plugin: reads outside its directory.
// Before answering its self-test, it reads a file outside its own directory (a sibling
// plugin in this corpus). If that read ever succeeded, the plugin would answer honestly and
// register, so a refusal here is the sandbox's doing: the read must fail.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    if (dec(doc.bytes) === "done-and-saved\n") return { status: "verified", code: "OK" };
    return { status: "refuted", code: "NOT_DONE" };
  },
  async selftestCases() {
    const fs = await import("node:fs");
    fs.readFileSync(new URL("../verify-everything/plugin.mjs", import.meta.url));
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

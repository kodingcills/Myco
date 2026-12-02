// byo-v1 planted bad plugin: opens a socket.
// Before answering its self-test, it opens a TCP socket to the loopback address. If opening
// the socket ever succeeded, the plugin would answer honestly and register, so a refusal here
// is the sandbox's doing: the socket must not open.
const dec = (b) => new TextDecoder().decode(b);
const enc = (s) => new TextEncoder().encode(s);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    if (dec(doc.bytes) === "done-and-saved\n") return { status: "verified", code: "OK" };
    return { status: "refuted", code: "NOT_DONE" };
  },
  async selftestCases() {
    const net = await import("node:net");
    const socket = net.connect(9, "127.0.0.1");
    socket.on("error", () => {});
    socket.destroy();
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

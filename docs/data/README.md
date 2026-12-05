# Myco episode datasets: README

This is the README to publish with an exported Myco dataset: the episode export
(`myco.episode/1`, `src/episode/export.ts`), the track U container (`src/dataset/export.ts`) and
Q proof bundles (`src/proof/bundle.ts`). No exporter writes it: publishing it beside the data is
a manual step of the release. Its "Known limits" section reaches the people who use a dataset
only if the release includes this file. The formats are described in
[`episode-format.md`](episode-format.md), [`../product/linux-scale.md`](../product/linux-scale.md)
§6 and [`../architecture/replayable-proof.md`](../architecture/replayable-proof.md).

## What a dataset carries

Only closed values: fixed vocabulary, closed ids and versions, digests and counts. Agent text
(typed text, commands, UI status) is never written; it is a digest. Screenshots and documents are
never written; they are a digest and a size. Simulated rows are labelled and never mixed into real
datasets.

## Identity strings

Before writing, every id, token and closed field is checked for identity strings: the exporting
host's account name and host name (always), and each line of the identity file the exporter was
given (full names, other accounts). The check folds case and accents and ignores separators, so a
configured `First Last` is caught as `FirstLast`, `first.last`, `First-Last`, and by each word of
3 or more characters alone (`<first>_trial`, `<Last>2`, `xx<first>`). Hyphens and apostrophes
also separate words, so a configured `Jean-Luc X` catches `jean_t` and `O'Brien X` catches
`brien_t`. This holds without a space too: a lone `Jean-Luc` line, or an account `jean-luc`,
catches `jean_t`. Only the host name is never split into parts (`My-MacBook-Pro` is caught whole,
not as `pro`). A configured string is caught whole from 2 characters, and so
is its first dotted label (`first` of `first.last`). An id or token holding one is written as a
digest (`h-` and 60 hex digits); any other closed field holding one refuses the export. Each
field is checked at its real place, so a schema key that happens to contain a configured string
(`task` contains `as`) hides nothing under it. In track U's episodes and records, a key at a path
the episode's or record's JSON schema names (of any type: string, number, boolean or object) is
not itself checked, because its name is the format's own vocabulary, taken from the schema and
never from input; a key at any other path (only a hand-edited container has one) is checked like a
value. A key is matched as one segment, so a key that itself holds `.` or `[` (`items[31].seq`) is
never taken for a schema path, in the manifest too. In track U's `manifest.json`, the
schema's key names and the exporter's own constants (its schema id and version, the episode format, the label
words) never come from input and are exempt; the exporter checks every other manifest string by
the same rule as `validateContainer`, so it never writes a manifest its validator refuses. The rule
for configured strings is the same on every export surface: the episode export, track U, release
packaging and Q proof bundles. What differs is which host values are added: the episode export,
track U and release packaging take the host account from 3 characters and exempt a short list of
generic account names (`runner`, `root` and the like), and the host name's first label from 4;
Q proof bundles add the host account and host name from 2 characters and exempt no account name.

## Known limits (accepted residual risk)

**Names nobody configured are not caught.** The check knows only the exporting host's identity
and the identity file. A name that is in neither, sitting in a closed id or version that its
grammar admits, is written as is. Two examples:
- another machine's host name, such as `<name>-MacBook-Pro.local`, used as a task or run id;
- a dotted, path-like id with an unconfigured name, such as `Users.<name>.Documents`, used as a
  task id or task-set version.

Free text is always digested, so this concerns only ids, tokens and closed pattern fields. The
exporter's remedy is to list every name that may appear (other accounts, other machines, full
names) in the identity file before exporting. Tests pin this behaviour on each surface (the "O4
residual" tests in `test/episode/`, `test/dataset/` and `test/proof/identity-words.test.ts`), so
this section stays true.

**Words of 1 or 2 characters are not looked for alone.** With `Al Smith` configured, `al` alone
is not matched (it would match nearly every id); `Smith`, `AlSmith` and `al.smith` are.

**Digests are unsalted.** Equal values stay equal, so a party who guesses an exact raw value can
confirm the guess by hashing it.

**A configured identity spelled only in hex letters can appear inside a digest** (#585). A
name such as `fadedbead` uses only the letters `a` to `f`, so a real 64-hex digest (a file hash,
an episode id, the instruction or fixture digest) can hold it by chance. Digest fields are
exempt from the identity check, because refusing them would refuse real digests. Such a match
tells a reader nothing the digest did not already say. An `h-<60 hex>` value is not covered by
this exemption: unless the harness itself produced it, it is re-hashed (#579 O3), so an agent
cannot use one to carry a hex-letter name out. Tests pin both halves: `test/dataset/identity-r2.test.ts`
("S1: a hex-letter identity inside a blob file name or a digest is not a false refusal") and
`test/dataset/provenance.test.ts` ("O3: an agent-supplied h-<60 hex> is re-hashed", the
"hex-letter identity" case).

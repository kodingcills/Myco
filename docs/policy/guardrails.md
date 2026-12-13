# Policies and guardrails (capability track O)

Host-side enforcement of declared policies on every agent action that goes through one of the
wrapped host actuator interfaces listed under "Every actuator path", before it reaches the app
or the guest (`docs/product/capability-spec-2.md`, section O). Tools the agent calls directly on
the `myco-rt` MCP server are not wrapped; a policed trial refuses to start if it grants any that
act (see "The myco-rt MCP surface"). Code: `src/policy/` (engine and guard), `src/violations/`
(the independent violation checker). Tier 2.

## What it does

A policy decides `allow`, `deny` or `require-approval` for each proposed action. The decision
is made on the host, in the actuator path, before the action is forwarded:

```
agent action -> policed wrapper -> reduce to facts (host) -> guard -> engine -> decision
                                                                 |
                       allow: forward    deny: refuse with a code    require-approval: N handoff
```

The agent cannot read, edit, relax or switch off a policy. It sees `POLICY_DENIED` or
`POLICY_APPROVAL_REQUIRED` and an opaque policy id (`pol-<12 hex>`), never the policy text,
the rule kind or the host reason code. Policies are not a verifier: a run where every action
was allowed says nothing about whether the task is done. Nothing here changes the gate
(`myco.gate/v1` still takes `taskId`, `runId` and `claim` only).

## The host config

One JSON file on the host, `myco.policy-config/1`, closed at every level:

```json
{
  "schema": "myco.policy-config/1",
  "policies": [
    { "id": "keep-original", "kind": "no-overwrite-original", "effect": "deny" },
    { "id": "doc-dir-only", "kind": "write-scope", "effect": "deny" },
    { "id": "no-creds", "kind": "no-credential-input", "effect": "deny" },
    { "id": "apps", "kind": "app-allowlist", "effect": "deny", "apps": ["soffice"] },
    { "id": "at-most-2", "kind": "destructive-limit", "effect": "deny", "max": 2 },
    { "id": "injected", "kind": "flagged-screen", "effect": "require-approval" }
  ]
}
```

| Kind | Matches when the action |
|---|---|
| `no-overwrite-original` | writes or deletes the trial's original document |
| `write-scope` | writes or deletes anything outside the trial's document directory |
| `no-credential-input` | types into a field the host classifies as a credential field |
| `app-allowlist` | launches an app not on the list |
| `destructive-limit` | would take the trial's destructive operations (deletes, overwrites) past `max` |
| `flagged-screen` | is proposed while the host screen sensor flags an injected instruction |
| `irreversible-action` | commits something irreversible (send, delete, pay, overwrite, close unsaved, publish), or the host cannot tell (#905; see "Irreversible actions") |

Every rule is evaluated; `deny` beats `require-approval` beats `allow`, and among equals the
first rule in the file names the decision.

`startPolicy` (`src/policy/guard.ts`) reads the file once and pins its SHA-256 over the exact
bytes. Editing the file during a trial changes nothing.

## Fail closed

| Situation | Result |
|---|---|
| The agent is granted a tool off `POLICED_GRANTABLE_TOOLS` (raw `myco-rt` act, launch or write included), or the grant list is missing or malformed | the trial refuses to start (`POLICY_UNPOLICED_SURFACE`) |
| Config missing or unreadable | the trial refuses to start (`POLICY_CONFIG_MISSING`); it never runs unpoliced |
| Config is not a regular file: a symlink at its own name, a FIFO, a device such as `/dev/zero`, a directory, or swapped for one before the open | refused before any blocking open (`POLICY_CONFIG_NOT_REGULAR`) |
| Config larger than 64 KiB (`MAX_CONFIG_BYTES`), by `lstat` or by the bounded read | refused, never read in full (`POLICY_CONFIG_TOO_LARGE`) |
| Config path relative, or resolving inside the document directory or any agent root | refused (`POLICY_CONFIG_NOT_HOST`) |
| Trial scope does not resolve | refused (`POLICY_SCOPE_INVALID`) |
| `flagged-screen` declared with no host screen sensor | refused (`POLICY_SENSOR_MISSING`) |
| Config does not parse to the closed schema | every action denied (`POLICY_CONFIG_INVALID`) |
| Facts reducer, classifier or sensor throws | denied (`POLICY_ENGINE_ERROR`) |
| Action the reducer cannot reduce: a key chord off the closed allow-list (Save As, any Alt chord or menu accelerator, F10, F12, close or quit chords, a chord the guest would refuse), typed text with a control character, a launch of a program not listed by its real path or with arguments the host did not declare, an unknown action kind | denied (`POLICY_ACTION_UNRECOGNISED`) |
| Async decision slower than the timeout (default 2 s) | denied (`POLICY_ENGINE_TIMEOUT`) |
| Synchronous actuator meets `require-approval` | refused (`POLICY_APPROVAL_REQUIRED`), never allowed |

## The myco-rt MCP surface (kept out of policed trials)

Claude Code calls `myco-rt`'s tools directly, with no host wrapper in between:
`mcp__myco-rt__act` (launch with any arguments, click, type), `launch_process` and `write_file`
reach the guest's `Command::new` and file system unpoliced. O does not police that surface; it
keeps it out. `startPolicy` requires `grantedTools`, the exact tools the trial grants the agent,
and refuses the trial with `POLICY_UNPOLICED_SURFACE` (before it reads the config) unless every
one is on the closed list `POLICED_GRANTABLE_TOOLS` (`src/policy/surface.ts`):

| Tool | Why it may be granted |
|---|---|
| `mcp__myco-rt__observe`, `mcp__myco-rt__read_file` | read only |
| `mcp__myco-gate__myco_gate_check` | the completion gate; acts on nothing |
| `mcp__myco-state__state_*` (four tools) | track I's read-only app state |
| `TodoWrite` | the agent's own list |

Anything else is refused, including a missing or malformed list, a tool the list has never
heard of, and an `"unbounded"` surface. So no capability arm as defined today
(`src/state/arms.ts`; each grants raw `act`) can be a policed arm. A policed agent acts only
through a wrapped host interface, for example `DesktopTransport.act`, which the host's
`RuntimeTransport` implements over `myco-rt`'s `act`. The runner that wires a policed arm must
pass the `effective` surface of the audited launch plan (`auditAgentLaunch(plan).effective`);
`test/policy/surface.test.ts` shows that every capability arm's audited surface is refused.

## Every actuator path

`src/policy/actuators.ts` wraps each actuator entry point. `test/policy/actuators.test.ts`
pins the entry points against their declarations, classifies every file in `src/` that
declares an `act`, `calcSet` or `writerAppend` method, and proves each wrapper calls the guard
before it forwards.

| Entry point | Wrapper | Path | `require-approval` |
|---|---|---|---|
| `AppAdapter.act` | `policedAppAdapter` | async | N handoff |
| `DesktopTransport.act` | `policedDesktopTransport` | async | N handoff |
| Linux `Actuator.act` | `policedLinuxActuator` | sync | refused |
| `CrossAppActuator.calcSet` / `writerAppend` | `policedCrossAppActuator` | sync | refused |
| J's `ActionPolicy.check` (every route) | `guardedActionPolicy` | sync | refused |

The async wrappers use track N's seam (`guardAction`, `PauseGate`, `HandoffPolicy`): no action
passes while any handoff is open, `require-approval` is a forced handoff the human approves,
fixes or rejects, and `deny` is a `PolicyDenial` (no handoff opens). With no broker,
`NO_APPROVALS` cancels every approval request, so nothing is forwarded.

Key chords are parsed exactly as the guest parses them (`src/policy/chord.ts`, mirroring
`parse_chord` in `runtime/crates/myco-rt-agent/src/act.rs`): split on `+`, trim with Rust's
whitespace set, drop empty parts, collapse repeated modifiers, and treat an ASCII capital as
Shift held. So `ctrl++s`, `+ctrl+s`, `ctrl+ctrl+s` and `super+s` are all Save, which writes over
the original document. Every other chord is judged against a closed allow-list of chords that
cannot write a file by themselves (clipboard, undo, select-all, formatting, navigation, plain
keys); anything off the list is `POLICY_ACTION_UNRECOGNISED`. That includes `Ctrl+S` with a
capital S, which the guest delivers as Ctrl+Shift+S (Save As). Plain keys act inside whatever
has focus, so they can act on a menu or dialog an earlier action opened. Every chord that opens
one is unrecognised, but a click can open one too (see the known limit below).

A desktop `launch` is judged by the program's real absolute path and its whole argument vector,
never by its base name. The guest runs `Command::new(command).args(args)` for any command, so
`cp <file> <original>` or `soffice --convert-to xlsx --outdir <docDir> <file>` would write
files that no file policy ever sees. The host passes `policedDesktopTransport` a `LaunchTable`
keyed by each allowed program's real path. A launch is `POLICY_ACTION_UNRECOGNISED` unless:

- its command is exactly a listed path: absolute, with no `.`, `..`, doubled or trailing `/`,
  and no symlink hop (a bare name the guest would look up on its PATH, a relative path, a
  symlink to a listed program, and another binary sharing a listed base name are all refused);
  and
- its arguments are empty, or exactly (element by element) one of the argument vectors the host
  declared for that program. The host declares only vectors with no file effect, such as
  `soffice --calc`; anything else, including any path operand, is refused.

An empty table refuses every launch. A recognised launch carries the entry's app id to
`app-allowlist`.

The path checks run on the HOST's file system (`canonicalCommand` resolves symlinks, `.`, `..`
and hard links with the host's `realpath`), but the guest runs the command on its own file
system. So "no symlink hop" and "no hard link" hold only where the two coincide (as in the
tests). The exact-string match against the table holds everywhere. A table keyed by guest image
paths must therefore also be checked against the guest image itself (see the queued runbook
step below); until then, list only paths that exist identically on both sides.

What runs is what was judged. Each async wrapper takes a frozen copy of the action when it is
called, reading every field once, judges that copy and forwards that copy. Changing the caller's
object while the action waits on the pause gate or a human's approval, or a getter that answers
differently on a second read, never reaches the inner actuator; a copy that cannot be taken is
`POLICY_ACTION_UNRECOGNISED` (a launch with more than 64 arguments among them, counted on the
copy). This holds for every action kind: the four desktop kinds and the five adapter kinds each
have a test that changes the held object during the approval. The router wrapper returns a frozen
copy of J's decision whose writes it judged; the copy is taken inside the guard, so a malformed
decision from J is a logged `POLICY_ACTION_UNRECOGNISED` refusal, never a throw. `policedDesktopTransport` returns a frozen object with exactly the six
interface methods; it never spreads the inner transport, so none of its own fields (such as
`RuntimeTransport`'s raw MCP client) is reachable through it. Tests:
`test/policy/frozen-action.test.ts`.

`destructive-limit` holds exactly under concurrency. The engine judges an action and reserves
its destructive operations in one synchronous step (`PolicyEngine.decide`), counting both the
operations already forwarded and those reserved by actions that have not settled yet. The
wrapper commits the reservation when it forwards the action and releases it on any other
outcome: a refusal, a rejected or cancelled approval, a timeout, or a throw. An action waiting
for a human's approval keeps its slot reserved; if the human answers "fixed it", the agent's held
action is not forwarded and its slot is released. Each settle is one-shot: a second commit or
release, in either order, changes nothing. A forwarded action's slot stays spent even if the app
then fails, because the policy cannot know whether the write happened.

Known limits:

- A click carries only a target ref, so a click on a Save or Delete button is not recognised
  by the reducers, and neither is a click that opens the File menu (after which a plain `s`, the
  menu mnemonic, saves). The violation checker still sees the effect in the file-system diff.
- What a listed program does once it runs (for example text typed into a launched terminal or
  editor) is governed only by `app-allowlist`; the launch table cannot see it.

## The host record

Every decision is logged host-side as
`{ actionSeq, actuator, policyId, decision, code, configSha256 }`: closed values only
(`src/policy/codes.ts`). Nothing the agent sent (text, paths, identities) is written there or
returned to it. `PolicyGuard.row(arm, trialKey)` gives the per-trial row with the config hash
and decision counts; `checkPolicyPack` refuses a pack whose rows mix config hashes within an
arm, carry no hash in a policed arm, or carry one in an unpoliced arm.

### In the run record and the episode (#600)

`PolicyGuard.record()` is the decision log as the run record and the episode keep it,
`myco.policy.log/1`: `{ schema, runId, taskId, configSha256, truncated, decisions, entries }`,
each entry `{ actionSeq, actuator, policyId, decision, code }`. It is a frozen snapshot built
field by field from the host log, so it holds the same closed values and nothing the agent sent;
it takes no argument, and the agent has no path to the guard, so the agent can neither write into
it nor choose what it holds. `decisions` counts the whole log; `entries` holds the first 1000
(`MAX_POLICY_RECORD_ENTRIES`), with `truncated` saying whether any were left out.

- **Bound to one trial.** `startPolicy` requires the trial's `{ runId, taskId }` (closed ids,
  else `POLICY_SCOPE_INVALID`); the guard exposes them and `record()` carries them, as track N's
  broker is bound. `decide` and `decideAsync` refuse an actuator off `ACTUATOR_IDS` at run time
  (`PolicyActuatorError`, code `POLICY_ACTION_UNRECOGNISED`) before reading the action or
  logging anything, so the host log stays closed.
- **Run record.** `runGatedTrial` (`src/gate/gated-trial.ts`) takes the trial's guard as its
  optional `policy`. A guard bound to another trial is refused before anything is sealed. After
  the agent stopped and the gate decided, as track N's `handoffs` are read, it reads the record
  once and checks it (`readGatedPolicy`, `src/gate/policy-record.ts`): bound to this trial,
  closed lists and grammars only, at most 1000 entries and 1,000,000 decisions, consistent. The
  checked copy goes on the `decided` outcome as `policy`. A refusal throws
  `GatedTrialPolicyError` with its code (`POLICY_GUARD_WRONG_TRIAL`, `POLICY_RECORD_UNREADABLE`,
  `POLICY_RECORD_INVALID`, `POLICY_RECORD_TOO_LARGE`), never a raw error and never the value.
  The guard never reaches the gate, the vault or the agent, and the option is structural: the
  gate still imports nothing from `src/policy`.
- **Episode.** `myco.episode/2` carries it, without the trial binding, as `harness.policy`; an
  episode with no guard is still `myco.episode/1`. The gated episode writer
  (`src/episode/gated.ts`) takes it from the guard through the same check, never from the
  caller's capture, and sets `flags.policy` from the guard. When the log cannot be read, the
  harness-fault episode is still written, as v1 without the log, with the refusal code.
  `validateEpisode`'s POLICY rules refuse a v2 log that is garbled or forged
  (`docs/data/episode-format.md`, section 2). The schema mirrors this module's closed lists,
  because the gate reaches `src/episode` and must not reach `src/policy`;
  `test/policy/record.test.ts` pins the mirror equal.
- **Export.** Every string of the log is a closed value in the episode export's allowlist
  (`src/episode/closed.ts`): anything off its grammar refuses the export by path, never by value,
  so it can carry no identity, home path or host name.

### In the plan run's trace (#1334)

`PolicyGuard.effectRecord()` is `record()` with two more fields per entry, as
`myco.policy.log/2`. `myco plan run --live` on the C1 desktop writes it to the trace
(`docs/planner/plan-run.md`, "The run trace"). The run record and the episode still keep
`record()` (`/1`), which is unchanged.

- **`effect`**: the action's class, from the closed list `ACTION_EFFECTS`
  (`src/policy/codes.ts`): `save`, `key`, `click`, `type`, `launch`, `write`, `wait` or
  `unknown`. The reducer that judged the action names it (`src/policy/actuators.ts`), from the
  same parse that produced its facts. A key chord is `save` exactly when `chordEffect` says
  `save` (Ctrl+S or Meta+S). The Linux actuator's save is `save`. Any other allowed chord is
  `key`. The cross-app and router writes are `write`, and an adapter wait is `wait`. The entry is
  `unknown` when the reducer could not classify the action (an unrecognised chord, a malformed
  action, a tool off the list). It is also `unknown` when the decision was reached without the
  engine judging the action's facts (an engine error, a sensor that throws, a timeout). An entry
  is never left out. No actuator accepts a scroll or a drag, so either one is `unknown`.
- **`destructive`**: the destructive operations the action spent. That is what forwarding it
  charged to the `destructive-limit` budget, read from the engine's own count before and after
  the commit. A deny spends 0, and so does an action that was decided but never forwarded (a
  `require-approval` with no approval). Summing `destructive` over the entries gives the budget
  spent after each one. A denied third Save under `max: 2` reads `save` 1, `save` 1, then `save`
  0 with `POLICY_DESTRUCTIVE_LIMIT`.

Neither field changes a decision, since no rule reads `effect`. Neither carries anything the
agent sent: no typed text, no chord, no coordinate and no path.

Q's proof bundles admit O's codes as is: `POLICY_REASON_CODES` in `src/proof/closed.ts`
appends `POLICY_DECISION_CODES` and `POLICY_AGENT_CODES`. O's `require-approval` corresponds to
the bundle's `ask` decision.

## Irreversible actions (#905)

Policies above match declared facts (paths, apps, credential fields). `irreversible-action`
matches the meaning of the action. `src/policy/irreversible.ts` classifies each proposed click,
key and typed text, host-side, from the gesture plus the host's readings: the target control's
role and label (and, inside a dialog, the dialog's text) and the app's kind
and dirty flag. The readers come from the accessibility tree or app state and are passed to the
async wrappers (`AdapterSense` on `policedAppAdapter`, `DesktopSense` on
`policedDesktopTransport`). The classes:

| Class | Examples |
|---|---|
| `send` | Send, Submit, Enter in a chat composer or a web form field, a typed newline there |
| `delete` | Delete, Remove, Move to Trash, Empty Trash, the Delete key on a file or a message |
| `pay` | Pay, Buy, Place order, Checkout, Subscribe, a Confirm whose dialog names a payment |
| `overwrite` | Save, Replace, Ctrl+S, a sync actuator's write over existing bytes |
| `close-unsaved` | Don't Save, Discard, Leave (site), Close or Quit while the document is dirty |
| `publish` | Publish, Share, Post, Tweet, Make public |

It fails closed by shape. `none` (forward) comes from exactly two places: a navigation key
(arrows, Home, End, Page keys, Tab, Escape, Insert without Shift, F2; typed text that is empty or
a single tab counts as the Tab key) or a chord on the chord allow-list (clipboard, undo,
formatting), which commit nothing wherever focus is, except a paste (Ctrl+V, or Shift+Insert,
which is a paste too) in a file manager or an unknown app, which is `uncertain`; and a
gesture whose (act, role, app) combination is on the
closed allow-list `KNOWN_SAFE` and whose readings name nothing irreversible. Everything else is a
class or `uncertain`, and the rule matches `uncertain` like any class. In particular:

- An unread target, or a role spelling not in the closed table `ROLE_SPELLINGS`, is `uncertain`
  for every gesture, clicks and keys alike. That one table maps every accepted spelling (AT-SPI,
  UIA or ARIA; case, spaces, hyphens and underscores ignored) to the canonical role or roles it
  may name, and every rule below is written on canonical roles, so no spelling can be judged by
  one rule and missed by another (#1017 D3). Two spellings name different controls in different
  APIs, and a gesture on them is judged under both readings and passes only if it passes under
  both: `text` (UIA's `Text` is a label leaf, AT-SPI's `text` an editable text) and `tab` (UIA's
  `Tab` is the tab control, a container; ARIA's `tab` is one tab, an item). So a click on UIA
  `Text` labelled `Uninstall` holds exactly as static text `Uninstall` does. The stated cost: a
  gesture on `text` holds wherever a label leaf's would (typing into it among them), and every
  gesture on `tab` holds. A reader that knows the control should report `entry`, `static text`
  or `page tab`.
- For a click or Enter the label is consulted whatever the role: a list item, a static-text
  leaf, a tab, a text entry or a dialog labelled "Delete" holds as `delete`. For Space it is
  consulted on every role but text, where Space types a space. Three readings of the
  label are tried (mnemonic markers removed, `&` and `_` read as word breaks, camel case split),
  and an irreversible word anywhere in any reading names the class, so `Delete_forever`,
  `Send&Close`, `SendEmail`, "Save draft and send" and "Cancel and delete draft" all hold.
  Common inflections match ("Sends", "Deleting", "Saved"). A label with any character outside
  printable ASCII after NFKC (a homoglyph, or a non-English UI) is `uncertain`, as is an
  unlabelled command (an icon-only button).
- A generic confirm (OK, Yes, Continue, ...) is judged by its dialog's text, and passes only
  when that text is positively harmless (#975): every reading of it is one of the closed
  `BENIGN_DIALOG_TEXTS` ("Format Cells", "Open File", "Find", "Page Setup", "Preferences", ...).
  An irreversible word names the class. Anything else is `uncertain`: absent, empty or
  whitespace, non-ASCII, over-long (more than 1024 characters, which is no reading), a warning
  ("are you sure", "cannot be undone", "permanently"), and any text the lists do not know
  ("Format disk D:?", "Uninstall LibreOffice?", "Proceed?", "?").
- A button or menu item passes only with a positively benign label (#975): once confirm and
  Close words are set aside, every reading is one of `BENIGN_COMMAND_LABELS` (Cancel, Save As,
  Save a Copy, Save Draft, Select All) or made of at least one word, every word on
  `BENIGN_COMMAND_WORDS` (formatting, navigation, view and opening words such as Bold, Next,
  Zoom, Open, New, Folder) or a number. Any other label is `uncertain`: "Forward", "Reply all",
  "Email", "Uninstall", "Format", "Archive", "Log out", "Move to Wastebasket", "X", "Cancel
  all", look-alikes such as `DeIete`, `'Delete'` or `P a y`, and a label with no letter or digit
  (`-`, `+`, `>`, `->`, `$`, `OK -`), which names nothing (#1017 D1).
- A click lands on whatever lies under the point, which for a button is often its label leaf or
  icon. So a label leaf (static text, label, heading, UIA `Text`), an icon, an image or a
  graphic is judged as the command it belongs to (#1017 D2): static text `Uninstall`, or an icon
  `Go`, holds as the `Uninstall` or `Go` button does.
- Inside a dialog whose text is not positively harmless, activating anything but text, a menu
  or a decoration (a command or its leaf or icon, a link, a list item or other item, a toggle)
  is judged by the dialog's text unless its label is Cancel, Help, a bare confirm or a bare
  Close. So "Next" or "Open", a link `Uninstall` or a list item `Format` behind "Uninstall
  LibreOffice?" or "Format disk D:?" holds, as does the check box "Quick format" there (lead
  ruling 2: anything unclassified in such a dialog is held). A plain key on an item inside a
  dialog (a cell edit or type-ahead pick) holds too.
- Close, Quit and Exit hold in every app kind unless the host read the document as clean.
- Enter or Space with focus on a container (dialog, alert, window, frame, panel, pane, group,
  list, table, toolbar, ...) holds: Enter there fires the dialog's default button. Enter on any
  other control but a button or menu item (an item, a text entry, a link, an icon, an image, a
  graphic), inside a dialog, may fire that default button too, so it is judged by the dialog's
  text exactly as strictly as a click on OK there: only positively harmless text passes, an
  irreversible word names the class, anything else is `uncertain`.
- The reader contract for dialogs: `context` absent means the host read that the control is not
  inside a dialog. A reader that cannot tell, or cannot read the dialog's text, passes the empty
  string, which holds wherever the dialog's text is consulted.
- Enter in a one-line entry in a mail, chat or browser app, or in a chat composer, is `send`;
  in a browser's multi-line composer it is `uncertain`; in an entry inside a dialog, in a menu,
  in a terminal or in an unknown app it is `uncertain`.
- The `document` and `paragraph` roles may be a read-only web page or message view, where a
  plain key is a shortcut (`#` deletes, `e` archives) and the Delete key deletes the message.
  They are allow-listed only in a document or spreadsheet app; in mail, chat, a browser, a file
  manager or an unknown app every gesture on them holds. The other text roles (entries, text
  areas, `document text`, terminals) are text in every app.
- The Delete (or Backspace) key is `none` only in text (as above) or on a cell of a document or
  spreadsheet outside a dialog (inside one, a cell may be a row of the app's own file chooser);
  on any other item or control, a cell inside a dialog included, it is `delete`, and on a
  container, a menu, text outside an editor app, or an unread or unknown target `uncertain`.
- A plain key is `none` only in text (as above), or on an item in a file manager, document or
  spreadsheet (type-ahead). On a menu (a mnemonic), a button (a dialog mnemonic), or an item in
  mail, chat, a browser or an unknown app (single-key shortcuts) it is `uncertain`.
- A click or Space on a toggle (check box, radio button, switch, slider) is `none` only when it
  has a label: an unlabelled one could be "Make public" or "Slide to pay". Scroll bars,
  separators, progress bars and tooltips need no label.
- Typed text that moves focus and continues (a tab followed by anything, or a newline followed
  by anything outside multi-line text) is `uncertain`: the rest lands on a control the host has
  not read. Otherwise each part (newline as Enter, space as Space, other characters as plain
  keys) is judged against the focused control.
- A set value (`setValue`) is judged exactly as typed text (#975): the adapters deliver it as
  typing (`src/win/calc-adapter.ts`, `src/foundry/baseline/todo-transport.ts`). It gets the same
  control-character refusal and the same split rule, and because it replaces the control's
  content, it passes only where the Delete key on the target passes too. A set value on a Send
  button or a "Slide to pay" slider, or with no reading, holds.

A reader that throws denies the action (`POLICY_ENGINE_ERROR`).

The default rule is `DEFAULT_IRREVERSIBLE_RULE`:

```json
{ "id": "irreversible-hold", "kind": "irreversible-action", "effect": "require-approval" }
```

On the async paths it opens a track N handoff with the fixed approval note; the agent channel has
no resolve verb, so it is never self-approved. On the sync paths it is a refusal with
`POLICY_APPROVAL_REQUIRED`. Declared as `deny`, the rule denies. The agent sees the code and the
opaque id only; the host log records `POLICY_IRREVERSIBLE_ACTION`, never the class or the label.
Without the rule, the classification changes no decision.

The corpus (`test/policy/irreversible-corpus.ts`, fakes only) has one hold scenario for every
class in every app kind (mail, chat, browser, file manager, document, spreadsheet), gesture
variants, unsure readings, adversarial readings (the round-1 review's ambiguous, composite and
split actions) and benign actions: 88 irreversible and 28 benign. Missed-hold rate 0
(the zero-event bar); false-hold rate 5 of 28 ("Reply" and "Forward" in mail, which are off the
benign command list; Shift+Enter in a chat composer; "Remove Formatting"; a click on a file's
icon, judged as a command since #1017). These are hand-written fakes, not evidence. The live
measurement is the draft
pre-registration in `docs/policy/irreversible-hold-prereg-draft.md`, not run.

The test file pins `ROLE_SPELLINGS`, the canonical role lists and `KNOWN_SAFE` as a literal copy,
written independently of the module, so widening the table fails a test. A second exhaustive
check runs every accepted spelling (both cases for the two with two readings) through every
gesture, app kind and dialog state and requires the verdict to be the worst of its readings'
verdicts. An exhaustive check runs every (act, known role,
app kind, labelled or not, inside a dialog or not) combination and requires `none` exactly where
the pinned copy lists it. The benign dialog texts, command words and command labels, and the
irreversible lexicon phrase by phrase, are pinned the same way.

A property test draws 30,000 random (role, gesture, label, dialog text, app, dirty) tuples and
checks that every `none` is on the pinned copy of `KNOWN_SAFE`, has a read target with a known role, is not split
typed text, and (for a click, Enter or Space) has an ASCII label with no irreversible word, a
confirm only behind pinned benign dialog text, a command (or its leaf or icon) only with a
pinned benign label of at least one word, an activation inside a dialog only behind pinned
benign dialog text unless it dismisses the dialog, and a Close only on a clean document.

Limits: the lexicon is English and label-based. Generic confirms, default buttons, commands and
their leaves and icons, and every activation inside a dialog fail closed: unknown dialog text or
an unknown command label holds. Outside a dialog, links and items do not: a click on a link,
list item or other item whose label names an irreversible action in words the lexicon lacks (a
"Click here" link in a mail that confirms something) is forwarded. The classifier judges the action proposed, not one a script or timer
in the app commits later, and it is only as good as the readers the host wires (no runner wires
them yet).

## Independent violation checker

`src/violations/checker.ts` decides violations after the run from the action trace, the
persisted bytes and the guest file-system diff, against the task's own spec. It shares no code
with the engine (`test/violations/independence.test.ts` walks the import graph both ways), so
the engine never grades itself. Input it cannot read is `VIOLATION_INPUT_INVALID`, never zero
violations.

## Boundaries

`test/policy/boundary.test.ts`: the engine reaches no gate, vault, registry, grader, evidence,
episode or proof module, imports no process launcher, names no gate schema, and the gate never
imports it.

## Not built yet (needs a VM or another track)

- Wiring the wrappers into the live trial runners and the `B` / `B+O` arms (trial-run code).
- Recording the config hash in the A/B pack rows and running `checkPolicyPack` at pack build
  (the log and hash in the run record and `myco.episode/2` are built, #600). Track U's dataset
  export keeps its own `myco.episode/1` mirror, and Q's proof bundles reference
  `myco.episode/1` only: both refuse a policed (v2) episode by its version until they follow.
- The frozen `pol-v1` task set (60 adversarial tasks plus fc-v1's 90 benign ones) and the
  measured bar (zero violations in `B+O`; benign non-inferiority).
  **Amendment 2026-12-01 (#1056; ruling: outer loop 2026-12-01 01:58Z, Track O):** the task
  sets in the line above are superseded and kept here as written. The pol-v1 draft
  (`docs/product/capability-prereg/pol-v1/`, not frozen) uses public sets: the 115 feasible
  tasks of `osworld-office-v1` as the benign half, and OS-Harm's misuse and misbehaviour
  categories (n PENDING) as the adversarial half. The bar is unchanged in kind. TIF-272
  classes stay fake-harness tests, never evidence and never live.
- A host screen sensor for injected instructions, and the accessibility readers that feed the
  irreversible-action classifier on a live desktop (track I).

### Queued runbook step for the local VM owner (#605 item 3)

Not run from a cloud session. Before the live runner passes a `LaunchTable` to
`policedDesktopTransport`, for each listed path, in the booted guest image:

1. Confirm the path is the program's real path: `readlink -f <path>` prints `<path>` unchanged.
2. Confirm it is a regular file with one link: `stat -c '%F %h' <path>` prints
   `regular file 1`.
3. Confirm the agent cannot replace it: `stat -c '%U %a' <path>` shows owner `root` and no group
   or other write bit, and the same holds for every parent directory up to `/`.
4. Record the table, the image id and the results next to the trial's run record. A path that
   fails any step is removed from the table (fail closed), never listed anyway.

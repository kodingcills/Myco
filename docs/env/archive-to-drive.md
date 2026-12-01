# Archive finished artifacts to Google Drive

`scripts/archive-to-drive.sh` moves finished, verified Myco artifacts from the Mac into the Google Drive for Desktop folder, so the disk stays free for OSWorld and VM work (#1076). It writes a checksummed manifest. Nothing local is deleted until the Drive copy is uploaded and verified.

## Run it

Dry run first. It is the default and changes nothing:

```bash
scripts/archive-to-drive.sh ~/VMs/iso/uup ~/VMs/iso/dl
```

It lists every file it would archive with its size, the total, every file kept local, and every refusal with its reason. It also prints the free disk and what one copy needs.

Read that report, then move the files:

```bash
scripts/archive-to-drive.sh --apply ~/VMs/iso/uup ~/VMs/iso/dl
```

Options:

- `--dest <dir>`: the archive folder. Without it the tool uses `~/Library/CloudStorage/GoogleDrive-*/My Drive/Myco Archive/`. It refuses when zero or several Drive folders match.
- `--in-use-file <file>`: paths that must not move, one per line, `#` comments, `~` allowed. Default: `~/.myco/archive/in-use.txt`.
- `--manifest <file>`: the local manifest. Default: `~/.myco/archive/manifest.jsonl`.
- `--headroom-gb <n>`: free disk kept on top of one file's size before a copy starts. Default: 2.
- `--upload-timeout-s <n>`: how long to wait for Drive to report one file uploaded. Default: 900.
- `--vm-dir <dir>`: another directory whose sources need the VM lock (repeatable).

Exit codes: 0 done (or dry run), 1 usage, 2 run refused before anything moved, 3 some files pending or failed (their local copies stay), 10 VM lock held.

Output never names the Drive account: the folder shows as `GoogleDrive-<account>`, and home as `~`.

## What happens to each file

1. Hash the source (SHA-256), then copy it into the archive folder under its home-relative path.
2. Wait until Drive reports the copy uploaded. If that is not confirmed in time, the local file stays and the file is reported `pending`.
3. Re-hash the Drive copy and compare it with the source. A mismatch, or a source that changed meanwhile, keeps the local file.
4. Ask macOS to make the Drive copy online-only (File Provider eviction), so it stops using local disk. If eviction fails, the local file stays and the file is reported `failed`.
5. Append one manifest line (path, size, sha256, source, destination, archived_at) to the manifest in the archive folder, the local manifest, and the source's local `archive-index.jsonl`.
6. Delete the local file.

The report ends with the measured free-space change.

## What it never touches

These are refused from the path alone, before anything is listed, read or hashed:

- `~/.t3/`, `~/.myco/secrets/`, `~/.ssh/`
- any path with `secret`, `credential` or `token` in a name
- `.env*` files, private-key files (`id_*` other than `*.pub`, `*.pem`, `*.key`, `*.p12` and similar), `seed.iso`, and any `payload/` directory
- VM bundles (`*.utm`, `*.vmwarevm`, `*.pvm`), anything `utmctl list` reports, and disk images (`*.vmdk`, `*.qcow2`, `*.img`, `*.vhd`, `*.vhdx`, `*.vdi`) anywhere
- `~/MycoVMs/osworld-reference/`, and any path in the in-use file
- `~/Library/CloudStorage/` itself, and symlinks

Run ledgers and indexes stay local too (any file named like `ledger`, `index.*` or `*.index.*`, and `archive-index.jsonl`), so resume and `--evidence` lookups keep working. Only the bulk artifacts move: frames, recordings, exported episodes, large results, build intermediates.

When a source is under `~/VMs`, `~/MycoVMs` or UTM's container, the tool takes the repo's VM lock (`scripts/vm-lock.sh`) for the whole `--apply` run. If the lock is held, it refuses before anything moves.

## Mirror mode

The Drive folder is on the same disk as everything else. Moving a file there frees disk only once Drive has uploaded it and the local copy is evicted (streaming mode). In mirror mode, Drive keeps every file local, so archiving frees nothing. When the tool detects mirror mode (a file stays local after eviction), the report says so.

## Not tested in CI

CI runs on Linux with no Google Drive, no File Provider and no UTM. The tests drive the tool through fake upload, eviction and VM-list probes on temp directories. The real macOS probes in `src/archive/macos-probe.ts` (`utmctl list`, and Foundation's upload-status and eviction calls through `osascript`) are not exercised by any test. Run the dry run on the Mac and check its report before the first `--apply`.

# Developing on Myco: install, the four gates, and the test suite's caveats

Purpose: the full developer setup and every known caveat, so the README can stay one short
path. The README's [Setup](../../README.md#setup) is the summary; this page is the detail.

## Prerequisites

- Node ≥ 24 (`engines` in `package.json`) and pnpm 10 on your `PATH`. The repo does not
  install pnpm for you. An older Node only warns `Unsupported engine` at install; it does not
  stop the install, so check `node -v` yourself.
- **This is a pnpm workspace, and `npm install` does not install it correctly.** Use `pnpm`
  ([below](#npm-install-exits-0-and-leaves-the-repo-broken)).
- Python 3 for the `python3 scripts/…` checks (standard library only; checked on 3.11, 3.12
  and 3.13).
- For `pnpm test`: Playwright's Chromium. Some tests drive a headless browser (the watch
  view's scrubber and clip tests among them), and nothing installs the browser for you. On a
  clean box those tests fail until you run, once per machine:

  ```sh
  pnpm exec playwright install --only-shell chromium
  ```

  On a Linux box without the browser's system libraries, add `--with-deps` (it uses `sudo`
  to install them), as CI does.

## The gates

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

All five exit 0 on a supported machine, with the caveats below.
`pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test` is the CI path.
`pnpm install` warns `Ignored build scripts: esbuild`; nothing in the README needs it
approved.

`pnpm test` takes several minutes. The README used to quote "~47 s (1,128 tests)" from a
fresh clone of `a7d2cd2` on 2026-11-25 (macOS arm64). The suite has grown a lot since then,
so that figure is stale and no longer quoted.

Two tests fail on Linux today for reasons unrelated to setup. They are tracked in
[#1276](https://github.com/kodingcills/Myco/issues/1276).

## Running the suite

Run the suite with `pnpm test`, not a bare `pnpm exec vitest run`. `pnpm test` runs
`test/discovery/s0-live-launcher.test.ts` on its own, in one forked process, because that file
spawns and signals real processes; it also runs `pnpm schema-validate`. The launcher's lock test
used to flake when the bare run put it in parallel with everything else. #454 (TIF-233) fixed the
cause, and 3 of 3 bare runs passed after that fix on 2026-11-25, so the isolation is now kept as a
precaution.

Run `pnpm test` as a **non-root user**, in an environment whose PID 1 reaps orphaned processes. In a
container, that means a non-root user and `docker run --init` (or an equivalent init). Otherwise
`pnpm test` exits 1 for reasons that have nothing to do with the repo:

- As root, 2 tests in `test/deploy-copy-retry.test.ts` fail (the `MYCO_TOKEN_OUT` "unwritable"
  cases), because root can write to a `chmod 0500` directory or a `0400` file.
- Under a PID 1 that does not reap orphans promptly, the `--stop` test in
  `test/discovery/s0-live-launcher.test.ts` fails with `expected true to be false`. The child it
  stopped is left as a zombie, and `kill -0` still succeeds on a zombie.

Both were seen on a Linux cloud container on 2026-11-25. Run as a non-root user under a reaping
init, `pnpm test` exited 0.

## `npm install` exits 0 and leaves the repo broken

npm does not understand the `viewer/` workspace, so it installs the root package, leaves
`viewer/node_modules` **empty**, and reports success. Captured on a clean worktree of `cb805ae5`
with no pre-existing `node_modules`:

| command | under `npm install` | under `pnpm install --frozen-lockfile` |
|---|---|---|
| `npm install` | exit **0** — and `viewer/node_modules` is empty | — |
| `pnpm install --frozen-lockfile` | — | exit 0 |
| `typecheck` | exit **2** — 36 × `TS2307: Cannot find module '@base-ui/react/…'` | exit 0 |
| `lint` | exit **1** — `ERR_MODULE_NOT_FOUND: Cannot find package 'tailwindcss'` | exit 0 |
| `test` | exit **1** — `4 failed / 77 passed / 1 skipped` | exit 0 |
| `build` | exit 0 | exit 0 |

**Three gates fail, not all four — `build` genuinely passes**, because it compiles the root
package and never touches the viewer. The three failures do not fail the same way: `typecheck`
fails in TypeScript, `lint` fails earlier at Node module resolution, and `test` fails because the
root `test` script ends in `pnpm schema-validate`, which also needs the viewer's packages.

**So `TS2307` alone is not the signal.** If *any* gate fails after an `npm install`, with a
missing-module error of any kind, run `pnpm install --frozen-lockfile` before diagnosing anything
else — the install is the likely cause, not your change.

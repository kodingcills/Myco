#!/bin/bash
# R2 fidelity gap G4 (R2 draft open item 7; lead ruling on #1308, issuecomment-7686136444): one
# fresh Claude config directory per trial, holding only the login file, never shared and never
# reused. The evidence driver (scripts/r1-evidence-drive.sh, R2 mode) calls it twice per trial:
#
#   bash scripts/r2-claude-config.sh create ROOT RUN_ID MASTER_LOGIN STAMP
#   bash scripts/r2-claude-config.sh finish DIR MASTER_LOGIN STAMP
#
#   ROOT          absolute plain path of the directory that holds per-trial config dirs and
#                 nothing else. create refuses while any entry is left in it (an earlier trial
#                 that did not finish), so trials run one at a time and a dir is never reused.
#   RUN_ID        the trial's run id (plain segment); the trial's dir is ROOT/RUN_ID.
#   MASTER_LOGIN  absolute plain path of the operator's master copy of Claude Code's login file
#                 (a regular file). A path only: this script never prints, hashes or records its
#                 contents, size or digest.
#   STAMP         the G4 stamp this trial writes (the driver passes
#                 <results root>/drive-logs/<run id>/claude-config.json).
#
# create: refuses unless ROOT is empty; makes ROOT/RUN_ID (mode 700, `mkdir`, never -p); copies
# MASTER_LOGIN in with `cp` as LOGIN_NAME, mode 600; lists the dir's entry names and refuses
# unless they are exactly [LOGIN_NAME]; writes STAMP with those names and removedAtEnd null;
# prints the dir's path. create ignores HUP, INT, QUIT and TERM once its arguments are checked
# and ROOT is found empty, before its mkdir, so none of these four signals can stop it between
# the mkdir and its exit: once the dir exists, create runs to its end. The driver runs create as
# a plain command (no command substitution), defers these signals until create returns, and
# names the dir itself (ROOT/RUN_ID), so none of them leaves a dir the driver does not know of.
#
# finish: run by the driver after every process of the trial is gone. If the trial's login file
# differs from MASTER_LOGIN (`cmp -s`, a comparison only), it copies it back over MASTER_LOGIN
# atomically: `cp` to a temp file in MASTER_LOGIN's own directory, mode 600, then one `mv` (a
# rename on the same file system). An unchanged login is left alone (no write at all). Then it
# removes the dir and writes STAMP with removedAtEnd true. If the comparison or the copy-back
# fails, the dir is NOT removed (it holds the only current login), STAMP gets removedAtEnd false,
# and finish exits 4, so the next create refuses (CLAUDE_CONFIG_LEFTOVER) until the operator
# recovers the login by hand. A dir that cannot be removed: removedAtEnd false, exit 5. finish
# ignores HUP, INT, QUIT and TERM once its arguments are checked, so an interrupt never leaves
# the copy-back's temp file beside the master.
#
# Portability: it runs on the trial Mac (BSD tools) and on Linux (GNU tools), and must behave the
# same on both. Every path argument is absolute (checked above), so none can be read as an
# option. `chmod` gets no `--`: BSD chmod reads it as a file name. cp, mv, cmp, ls, dirname,
# mkdir and rm parse options with getopt on both and accept `--`. mktemp gets a full template
# ending in XXXXXX, which both accept.
#
# STAMP holds only: schema, runId, entriesAtLaunch (entry names) and removedAtEnd. Nothing in it
# is derived from the login file's contents, and whether the login changed is not recorded.
#
# Exit: 0 done; 2 usage or refusal; 3 CLAUDE_CONFIG_LEFTOVER or CLAUDE_CONFIG_DIR_EXISTS;
# 4 LOGIN_COPY_BACK_FAILED; 5 CLAUDE_CONFIG_NOT_REMOVED. Output is codes and paths only.
set -euo pipefail
umask 077

readonly LOGIN_NAME=.credentials.json
readonly SCHEMA=myco.r2-claude-config/1
readonly SEGMENT='^[A-Za-z0-9][A-Za-z0-9._-]*$'

usage() {
  echo 'Usage: r2-claude-config.sh create ROOT RUN_ID MASTER_LOGIN STAMP | finish DIR MASTER_LOGIN STAMP' >&2
  exit 2
}
refuse() {
  echo "REFUSED: $1" >&2
  exit "$2"
}
plain_abs() {
  case $1 in /?*) ;; *) return 1 ;; esac
  case $1/ in */../* | */./* | *:* | *//*) return 1 ;; esac
  return 0
}
regular_file() {
  [ -f "$1" ] && [ ! -L "$1" ]
}
# write_stamp STAMP RUN_ID ENTRIES_JSON REMOVED: temp file beside STAMP, then a rename.
write_stamp() {
  local tmp
  tmp=$(mktemp "$(dirname -- "$1")/.claude-config.XXXXXX")
  printf '{\n  "schema": "%s",\n  "runId": "%s",\n  "entriesAtLaunch": %s,\n  "removedAtEnd": %s\n}\n' \
    "$SCHEMA" "$2" "$3" "$4" > "$tmp"
  chmod 644 "$tmp"
  mv -f -- "$tmp" "$1"
}

[ "$#" -ge 1 ] || usage
cmd=$1
shift
case $cmd in
  create)
    [ "$#" -eq 4 ] || usage
    root=$1 run_id=$2 master=$3 stamp=$4
    plain_abs "$root" || refuse CLAUDE_CONFIG_ROOT_INVALID 2
    [[ $run_id =~ $SEGMENT ]] || refuse RUN_ID_INVALID 2
    plain_abs "$master" || refuse LOGIN_FILE_INVALID 2
    plain_abs "$stamp" || refuse STAMP_PATH_INVALID 2
    [ -d "$root" ] && [ ! -L "$root" ] || refuse CLAUDE_CONFIG_ROOT_INVALID 2
    regular_file "$master" || refuse LOGIN_FILE_INVALID 2
    [ -d "$(dirname -- "$stamp")" ] || refuse STAMP_PATH_INVALID 2
    if [ -e "$stamp" ] || [ -L "$stamp" ]; then refuse STAMP_EXISTS 2; fi
    # One trial at a time: anything left in ROOT is an earlier trial that did not finish.
    if [ -n "$(ls -A -- "$root")" ]; then refuse CLAUDE_CONFIG_LEFTOVER 3; fi
    # From here to the end, HUP, INT, QUIT and TERM are ignored, as in finish, by this script
    # and by the mkdir, cp and chmod it runs, so none of these four signals can stop create
    # between the mkdir and its exit. The driver runs create as a plain command, defers the
    # signal until create has returned and it holds the dir, then finishes the dir as usual.
    trap '' HUP INT QUIT TERM
    dir=$root/$run_id
    mkdir -m 700 -- "$dir" 2>/dev/null || refuse CLAUDE_CONFIG_DIR_EXISTS 3
    if ! cp -- "$master" "$dir/$LOGIN_NAME" || ! chmod 600 "$dir/$LOGIN_NAME"; then
      rm -rf -- "$dir"
      refuse LOGIN_COPY_IN_FAILED 2
    fi
    entries=$(cd -- "$dir" && ls -A)
    if [ "$entries" != "$LOGIN_NAME" ]; then
      rm -rf -- "$dir"
      refuse CLAUDE_CONFIG_NOT_FRESH 2
    fi
    write_stamp "$stamp" "$run_id" "[\"$LOGIN_NAME\"]" null
    printf '%s\n' "$dir"
    ;;
  finish)
    [ "$#" -eq 3 ] || usage
    dir=$1 master=$2 stamp=$3
    plain_abs "$dir" || refuse CLAUDE_CONFIG_DIR_INVALID 2
    plain_abs "$master" || refuse LOGIN_FILE_INVALID 2
    plain_abs "$stamp" || refuse STAMP_PATH_INVALID 2
    [ -d "$dir" ] && [ ! -L "$dir" ] || refuse CLAUDE_CONFIG_DIR_INVALID 2
    run_id=${dir##*/}
    [[ $run_id =~ $SEGMENT ]] || refuse CLAUDE_CONFIG_DIR_INVALID 2
    # From here to the end, HUP, INT, QUIT and TERM are ignored (as the driver's EXIT trap does),
    # by this script and by the cp, chmod and mv it runs, so an interrupt can never stop the
    # copy-back between the temp file and the rename and leave a copy of the login beside the
    # master. The caller still gets the signal and acts on it once finish has returned.
    trap '' HUP INT QUIT TERM
    login=$dir/$LOGIN_NAME
    copy_back_failed=
    if regular_file "$login"; then
      same=0
      cmp -s -- "$login" "$master" || same=$?
      if [ "$same" = 1 ]; then
        # The trial's login changed (a refreshed token): copy it back atomically.
        tmp=
        if tmp=$(mktemp "$(dirname -- "$master")/.${master##*/}.XXXXXX") &&
          cp -- "$login" "$tmp" && chmod 600 "$tmp" && mv -f -- "$tmp" "$master"; then
          :
        else
          if [ -n "$tmp" ]; then rm -f -- "$tmp"; fi
          copy_back_failed=1
        fi
      elif [ "$same" != 0 ]; then
        copy_back_failed=1
      fi
    fi
    if [ -n "$copy_back_failed" ]; then
      write_stamp "$stamp" "$run_id" "[\"$LOGIN_NAME\"]" false
      refuse LOGIN_COPY_BACK_FAILED 4
    fi
    rm -rf -- "$dir" || true
    if [ -e "$dir" ] || [ -L "$dir" ]; then
      write_stamp "$stamp" "$run_id" "[\"$LOGIN_NAME\"]" false
      refuse CLAUDE_CONFIG_NOT_REMOVED 5
    fi
    write_stamp "$stamp" "$run_id" "[\"$LOGIN_NAME\"]" true
    ;;
  *) usage ;;
esac

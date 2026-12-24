#!/usr/bin/env bash
# Validates and applies a patch written by the maintenance agent.
#
# Usage: scripts/apply-agent-patch.sh <patch-file>
#
# The patch is untrusted. It is applied only if every path it names, on both sides, is a
# source parser (poller/sources/*.mjs) or a test fixture, and it creates, deletes, renames or
# changes the mode of nothing (no new files, no symlinks). Git runs with hooks and fsmonitor
# disabled. Exits non-zero, changing nothing, when the patch is refused.
set -euo pipefail

patch="$1"
gitsafe() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
refuse() { echo "refused: $*" >&2; exit 1; }
allowed() { [[ $1 =~ ^poller/sources/[A-Za-z0-9_-]+\.mjs$ || $1 =~ ^poller/test/fixtures/[A-Za-z0-9._-]+$ ]]; }

[ -s "$patch" ] || refuse "empty patch"
[ -z "$(gitsafe status --porcelain)" ] || refuse "the working tree is not clean"
summary=$(gitsafe apply --summary "$patch") || refuse "git cannot read the patch"
if grep -Eq '^ *(create|delete|rename|copy|mode change)' <<< "$summary"; then
  refuse "the patch creates, deletes, renames or changes the mode of a file"
fi

# git apply takes a file's old and new names from the ---/+++ lines, so a header whose two
# sides differ is an implicit rename that --summary does not report. Every file section must
# be a git diff whose header, --- and +++ lines all name the same allowed path. The ---/+++
# lines are read only between a header and its first hunk, where they cannot be hunk content.
files=0 current=''
while IFS= read -r line; do
  if [[ $line == 'diff --git '* ]]; then
    [[ $line =~ ^diff\ --git\ a/([^ ]+)\ b/([^ ]+)$ && ${BASH_REMATCH[1]} == "${BASH_REMATCH[2]}" ]] \
      || refuse "header names two different or unreadable paths: $line"
    current=${BASH_REMATCH[1]}
    allowed "$current" || refuse "$current is outside the files the agent may change"
    files=$((files + 1))
  elif [ -n "$current" ] && [[ $line == '--- '* || $line == '+++ '* ]]; then
    [[ $line == "--- a/$current" || $line == "+++ b/$current" ]] || refuse "path differs from its header: $line"
  elif [[ $line == '@@'* ]]; then
    current=''
  fi
done < "$patch"

# Paths as git itself parsed them; also catches sections without a git header.
numstat=$(gitsafe apply --numstat "$patch") && [ -n "$numstat" ] || refuse "git cannot read the patch"
count=0
while IFS=$'\t' read -r _added _removed path; do
  allowed "$path" || refuse "$path is outside the files the agent may change"
  count=$((count + 1))
done <<< "$numstat"
[ "$count" -eq "$files" ] || refuse "the patch has file sections without a git header"

gitsafe apply "$patch"
# Last check on the result: only allowed files modified in place.
while IFS= read -r entry; do
  if [[ ${entry:0:3} != ' M ' ]] || ! allowed "${entry:3}"; then
    gitsafe checkout -q -- . && gitsafe clean -qfd
    refuse "applying it changed more than allowed files: $entry"
  fi
done < <(gitsafe status --porcelain)
gitsafe diff --stat

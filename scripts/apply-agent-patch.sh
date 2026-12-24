#!/usr/bin/env bash
# Validates and applies a patch written by the maintenance agent.
#
# Usage: scripts/apply-agent-patch.sh <patch-file>
#
# The patch is untrusted. It is applied only if every path it touches is a source parser
# (poller/sources/*.mjs) or a test fixture, and it creates, deletes, renames or changes the
# mode of nothing (no new files, no symlinks). Git runs with hooks and fsmonitor disabled.
# Exits non-zero, changing nothing, when the patch is refused.
set -euo pipefail

patch="$1"
gitsafe() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }

[ -s "$patch" ] || { echo "empty patch" >&2; exit 1; }
if gitsafe apply --summary "$patch" | grep -Eq '^ *(create|delete|rename|copy|mode change)'; then
  echo "refused: the patch creates, deletes, renames or changes the mode of a file" >&2
  exit 1
fi
while IFS=$'\t' read -r _added _removed path; do
  if [[ ! "$path" =~ ^poller/sources/[A-Za-z0-9_-]+\.mjs$ && ! "$path" =~ ^poller/test/fixtures/[A-Za-z0-9._-]+$ ]]; then
    echo "refused: $path is outside the files the agent may change" >&2
    exit 1
  fi
done < <(gitsafe apply --numstat "$patch")
gitsafe apply "$patch"
gitsafe diff --stat

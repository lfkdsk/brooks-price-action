#!/bin/bash
set -euo pipefail
repo="${BROOKS_REPO:-$HOME/brooks-price-action}"
state="$HOME/.local/state/brooks-forward"
mkdir -p "$state"
exec 9>"$state/sectors.lock"
flock -n 9 || exit 0
exec >>"$state/sectors-$(TZ=America/Los_Angeles date +%F).log" 2>&1
printf '\nSectors run started %s\n' "$(date -Is)"
cd "$repo"
git pull --ff-only
exec python3 forward/runner/sectors.py "$@"

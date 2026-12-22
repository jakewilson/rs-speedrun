#!/usr/bin/env bash
# Run on your own computer: copies this worktree's rl/ and the parts of rs-sdk the engine needs
# to a rented machine, then runs rl/vast/setup.sh there. Safe to run again after code changes;
# only what changed is sent, and runs under rl/out on the machine are never touched.
#   rl/vast/push.sh <ssh host> <ssh port>        e.g. rl/vast/push.sh root@1.2.3.4 41022
set -eu
cd "$(dirname "$0")/../.."
host="${1:?usage: rl/vast/push.sh <ssh host> <ssh port>}"; port="${2:?ssh port}"
sdk="${RS_SDK_DIR:-$HOME/business/rs-sdk}"
ssh=(ssh -p "$port" -o StrictHostKeyChecking=accept-new)
echo "$(git rev-parse --short HEAD)$( [ -n "$(git status --porcelain -- rl)" ] && echo ' dirty')" > rl/VERSION
"${ssh[@]}" "$host" 'mkdir -p rs-speedrun rs-sdk/server'
rsync -az --delete -e "${ssh[*]}" --exclude out/ --exclude .venv/ --exclude __pycache__/ rl docs "$host:rs-speedrun/"
rsync -az --delete -e "${ssh[*]}" \
    --exclude node_modules/ --exclude .git/ --exclude 'db.sqlite*' --exclude 'market.sqlite*' \
    --exclude engine/data/players/ --exclude webclient/out/ --exclude gateway/ \
    "$sdk/server/" "$host:rs-sdk/server/"
"${ssh[@]}" "$host" 'bash rs-speedrun/rl/vast/setup.sh'
echo "ready. Start a run on the machine with: rl/vast/start.sh <name> --cap <dollars>"

#!/usr/bin/env bash
# Run on your own computer: copies runs back from the rented machine into rl/out here.
#   rl/vast/pull.sh <ssh host> <ssh port> [run name]       (every run without a name)
set -eu
cd "$(dirname "$0")/../.."
host="${1:?usage: rl/vast/pull.sh <ssh host> <ssh port> [run name]}"; port="${2:?ssh port}"; run="${3:-}"
mkdir -p rl/out
if [ -n "$run" ]; then
    rsync -az -e "ssh -p $port" "$host:rs-speedrun/rl/out/$run" rl/out/
else
    rsync -az -e "ssh -p $port" --exclude _machine/ "$host:rs-speedrun/rl/out/" rl/out/
fi
du -sh rl/out/${run:-.}

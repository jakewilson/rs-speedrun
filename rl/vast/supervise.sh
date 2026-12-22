#!/usr/bin/env bash
# Runs rl/train.py for one run and restarts it with --resume if it crashes, at most 3 times an
# hour. Does not restart after a clean exit or once the spending guard has written STOP.
#   rl/vast/supervise.sh <run name> [train.py options...]
set -u
cd "$(dirname "$0")/../.."
export PATH="$HOME/.bun/bin:$PATH"
[ -d "$HOME/rs-sdk/server" ] && export RS_SDK_DIR="${RS_SDK_DIR:-$HOME/rs-sdk}"
run="$1"; shift
dir="rl/out/$run"
mkdir -p "$dir"
restarts=()
alert() { # level, message
    printf '{"time": %s, "level": "%s", "source": "supervisor", "message": %s}\n' "$(date +%s)" "$1" \
        "$(printf '%s' "$2" | rl/.venv/bin/python -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" >> "$dir/alerts.jsonl"
}
while true; do
    resume=()
    [ -f "$dir/latest.pt" ] && resume=(--resume)
    rl/.venv/bin/python rl/train.py "$dir" "${resume[@]}" "$@" >> "$dir/train.log" 2>&1
    code=$?
    if [ $code -eq 0 ]; then exit 0; fi
    if [ -f rl/out/_machine/STOP ]; then exit 0; fi
    now=$(date +%s)
    recent=()
    for t in "${restarts[@]+"${restarts[@]}"}"; do [ $((now - t)) -lt 3600 ] && recent+=("$t"); done
    restarts=("${recent[@]+"${recent[@]}"}")
    last=$(grep -v '^[[:space:]~^]*$' "$dir/train.log" | tail -n 1 | cut -c1-300) # the error line, not the ^^^ marker
    if [ ${#restarts[@]} -ge 3 ]; then
        alert critical "trainer exited with code $code for the 4th time in an hour; not restarting. Last output: $last"
        exit 1
    fi
    restarts+=("$now")
    alert warning "trainer exited with code $code; restarting from the last save. Last output: $last"
    sleep 10
done

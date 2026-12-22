#!/usr/bin/env bash
# Stops a run cleanly: the supervisor first (so nothing restarts), then the trainer and the
# evaluator with SIGTERM, so the trainer saves. With --all, also the guard and the dashboard.
#   rl/vast/stop.sh <run name> [--all]
set -u
cd "$(dirname "$0")/../.."
run="${1:?usage: rl/vast/stop.sh <run name> [--all]}"
dir="rl/out/$run"
stop() { [ -f "$1" ] && kill "$2" "$(cat "$1")" 2>/dev/null && echo "stopped $(basename "$1" .pid)"; }
stop "$dir/supervisor.pid" -TERM
stop "$dir/train.pid" -TERM
stop "$dir/evaluator.pid" -TERM
for _ in $(seq 1 90); do
    kill -0 "$(cat "$dir/train.pid" 2>/dev/null)" 2>/dev/null || break
    sleep 2
done
if [ "${2:-}" = "--all" ]; then
    stop rl/out/_machine/guard.pid -TERM
    stop rl/out/_machine/dashboard.pid -TERM
fi

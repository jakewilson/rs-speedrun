#!/usr/bin/env bash
# Starts a training run with everything around it, in the background:
#   the spending guard, the dashboard, the evaluator and the trainer (supervised).
#
#   rl/vast/start.sh <run name> --cap <dollars> [--rate <$/hour>] [--dry-run] [--every <minutes>] [-- train.py options]
#
# Goes on from rl/out/<run name>/latest.pt if it exists. Logs: rl/out/<run>/train.log,
# evaluator.log, rl/out/_machine/guard.log and dashboard.log. Stop with rl/vast/stop.sh.
set -eu
cd "$(dirname "$0")/../.."
export PATH="$HOME/.bun/bin:$PATH"
[ -d "$HOME/rs-sdk/server" ] && export RS_SDK_DIR="${RS_SDK_DIR:-$HOME/rs-sdk}"
run="${1:?usage: rl/vast/start.sh <run name> --cap <dollars> [...] [-- train.py options]}"; shift
guard=(); every=20
while [ $# -gt 0 ]; do
    case "$1" in
        --cap|--rate) guard+=("$1" "$2"); shift 2 ;;
        --dry-run) guard+=("$1"); shift ;;
        --every) every="$2"; shift 2 ;;
        --) shift; break ;;
        *) echo "unknown option $1 (train.py options go after --)"; exit 1 ;;
    esac
done
[[ " ${guard[*]-} " == *" --cap "* ]] || { echo "give a spending cap: --cap <dollars>"; exit 1; }
mkdir -p rl/out/_machine "rl/out/$run"
rm -f rl/out/_machine/STOP
running() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

if running rl/out/_machine/guard.pid; then
    echo "guard already running; it keeps its cap (stop it with rl/vast/stop.sh --all to change the cap)"
else
    nohup bun rl/vast/guard.ts --out rl/out "${guard[@]}" >> rl/out/_machine/guard.log 2>&1 &
    sleep 2
    running rl/out/_machine/guard.pid || { echo "the guard did not start:"; tail -5 rl/out/_machine/guard.log; exit 1; }
fi
if running rl/out/_machine/dashboard.pid; then :; else
    nohup bun rl/dashboard/server.ts --out rl/out >> rl/out/_machine/dashboard.log 2>&1 &
    echo $! > rl/out/_machine/dashboard.pid
fi
if running "rl/out/$run/train.pid"; then
    echo "$run is already training"
else
    nohup rl/vast/supervise.sh "$run" "$@" > /dev/null 2>&1 &
    echo $! > "rl/out/$run/supervisor.pid"
fi
if ! running "rl/out/$run/evaluator.pid"; then
    nohup rl/.venv/bin/python rl/evaluator.py "rl/out/$run" --every "$every" >> "rl/out/$run/evaluator.log" 2>&1 &
fi
echo "started $run; dashboard on http://localhost:7800 (from another computer: ssh -L 7800:localhost:7800 ...)"

#!/usr/bin/env bash
# Runs on the rented machine (rl/vast/push.sh calls it): installs Bun, the engine's packages and
# a Python environment with PyTorch, then checks that a game starts. Safe to run again.
set -eu
cd "$HOME"
BUN_VERSION=1.2.5
export PATH="$HOME/.bun/bin:$PATH"
export RS_SDK_DIR="$HOME/rs-sdk"
if [ "$(bun --version 2>/dev/null)" != "$BUN_VERSION" ]; then
    command -v unzip > /dev/null || (apt-get update -qq && apt-get install -y -qq unzip > /dev/null)
    curl -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION" > /dev/null
fi
grep -q '.bun/bin' "$HOME/.bashrc" 2>/dev/null || echo 'export PATH="$HOME/.bun/bin:$PATH"' >> "$HOME/.bashrc"
command -v tmux > /dev/null || (apt-get update -qq && apt-get install -y -qq tmux rsync > /dev/null) || true
(cd rs-sdk/server/engine && bun install --frozen-lockfile > /dev/null)
(cd rs-sdk/server/webclient && bun install --frozen-lockfile > /dev/null) || true
mkdir -p rs-sdk/server/engine/data/players

# Python: reuse the image's PyTorch if it sees the GPU, otherwise install one that does
cd rs-speedrun/rl
py=$(command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3)
if [ ! -x .venv/bin/python ]; then
    if "$py" -c 'import torch; assert torch.cuda.is_available()' 2> /dev/null; then
        "$py" -m venv --system-site-packages .venv
    else
        "$py" -m venv .venv
        .venv/bin/pip install -q torch numpy
    fi
fi
.venv/bin/python -c 'import numpy, torch; print("torch", torch.__version__, "cuda" if torch.cuda.is_available() else "NO CUDA")'
nproc 2> /dev/null | sed 's/^/cpu threads: /'
command -v nvidia-smi > /dev/null && nvidia-smi --query-gpu=name,memory.total --format=csv,noheader

# a game starts and plays
.venv/bin/python - <<'PY'
from game import Game
g = Game(); g.hello(); g.reset(1, None); f = g.frame(); g.close()
print("game ok:", f.ticks, "ticks per step")
PY

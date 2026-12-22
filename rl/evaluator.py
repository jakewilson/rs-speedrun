"""Tests a training run's network from new accounts on a schedule, beside the training.

    rl/.venv/bin/python rl/evaluator.py rl/out/<name> [--every 20] [--seeds 3] [--ticks 8000] [--workers 3]

Every `--every` minutes, if net.pt is newer than the last one tested: copies it, plays it with
evaluate.py, and appends the result to eval.jsonl. Keeps net-best.pt, the best network so far
by evaluate.score, so a run that gets worse never loses its best. Stops when the run has
stopped and its last network is tested, or on SIGTERM.
"""
import argparse
import json
import os
import shutil
import signal
import time
from pathlib import Path

import torch

from evaluate import evaluate
from train import NAMES


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("run", type=Path)
    ap.add_argument("--every", type=float, default=20, help="minutes between tests")
    ap.add_argument("--seeds", type=int, default=3, help="new accounts per skill")
    ap.add_argument("--ticks", type=int, default=8000)
    ap.add_argument("--workers", type=int, default=3)
    a = ap.parse_args()
    torch.set_num_threads(1)
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(1))
    (a.run / "evaluator.pid").write_text(str(os.getpid()))
    log = a.run / "eval.jsonl"
    best = max((json.loads(line)["score"] for line in log.open()), default=None) if log.exists() else None
    tested = max((json.loads(line)["net_update"] or 0 for line in log.open()), default=-1) if log.exists() else -1
    last = 0.0
    while not stopping:
        status = read_json(a.run / "status.json") or {}
        net = a.run / "net.pt"
        done = status.get("phase") in ("stopped", "crashed")
        if net.exists() and (time.time() - last >= a.every * 60 or done):
            copy = a.run / "net-testing.pt"
            shutil.copy(net, copy)
            update = torch.load(copy, weights_only=False, map_location="cpu").get("update")
            if update is not None and update > tested:
                last = time.time()
                out = evaluate(copy, NAMES, a.seeds, a.ticks, a.workers)
                tested = update
                out["best"] = best is None or out["score"] > best
                if out["best"]:
                    best = out["score"]
                    shutil.copy(copy, a.run / "best.tmp")
                    (a.run / "best.tmp").rename(a.run / "net-best.pt")
                with log.open("a") as f:
                    f.write(json.dumps(out) + "\n")
                print(f"update {update}: score {out['score']}" + (" (best)" if out["best"] else ""), flush=True)
            copy.unlink(missing_ok=True)
        if done and (status.get("update") or 0) <= tested:
            break
        for _ in range(30):  # check again in 30 s, sooner if asked to stop
            if stopping:
                break
            time.sleep(1)
    (a.run / "evaluator.pid").unlink(missing_ok=True)


def read_json(path: Path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


if __name__ == "__main__":
    main()

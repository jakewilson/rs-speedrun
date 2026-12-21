"""Plays from a new account with a trained network, nothing else: no archive, no bonus.

    rl/.venv/bin/python rl/evaluate.py rl/out/<name>/net.pt [--goals woodcutting,...] [--seeds 3] [--ticks 10000] [--random]

Prints ticks to 99, or the level reached. Seeds are ones training never uses (it draws below 2^30).
"""
import argparse
import json
import time

import torch

from game import Game
from model import Policy
from train import GOALS, NAMES, XP99, collate, level_of, to_env_action

GATE = {"woodcutting": 7716, "thieving": 4107, "fishing": 6180, "attack": None}  # docs/rl-plan.md


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("net")
    ap.add_argument("--goals", default=",".join(NAMES))
    ap.add_argument("--seeds", type=int, default=3)
    ap.add_argument("--ticks", type=int, default=10000)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--random", action="store_true", help="ignore the network: legal actions at random")
    a = ap.parse_args()
    torch.set_num_threads(2)
    torch.manual_seed(0)
    net = Policy(len(NAMES))
    saved = torch.load(a.net, weights_only=False, map_location="cpu")
    net.load_state_dict(saved["net"])
    todo = [(NAMES.index(g), (1 << 30) + i) for g in a.goals.split(",") for i in range(a.seeds)]
    results = {g: [] for g in a.goals.split(",")}
    games = [Game() for _ in range(min(a.workers, len(todo)))]
    seats = []
    for g in games:
        g.hello()

    def begin(game):
        if not todo:
            game.close()
            return
        goal, seed = todo.pop(0)
        game.reset(seed, None)
        seats.append({"game": game, "goal": goal, "frame": game.frame(), "ticks": 0, "decisions": 0, "first": None})

    for g in games:
        begin(g)
    began = time.time()
    while seats:
        batch = collate([s["frame"] for s in seats], [s["goal"] for s in seats])
        with torch.no_grad():
            logits = net(batch)[0]
            if a.random:
                logits = torch.where(batch["mask"] > 0, 0.0, -1e9)
            action = torch.distributions.Categorical(logits=logits).sample().tolist()
        for s, act in zip(seats, action):
            s["game"].step(to_env_action(act, batch["ids"].shape[1]))
        for s in list(seats):
            s["frame"] = f = s["game"].frame()
            s["ticks"] += f.ticks
            s["decisions"] += 1
            name = NAMES[s["goal"]]
            xp = f.xp[GOALS[name]]
            if xp > 0 and s["first"] is None:
                s["first"] = s["ticks"]
            if xp >= XP99 or s["ticks"] >= a.ticks:
                results[name].append({"ticks_to_99": s["ticks"] if xp >= XP99 else None, "level": level_of(f, GOALS[name]), "xp": round(float(xp)),
                                      "xp_per_tick": round(float(xp) / s["ticks"], 1), "first_xp": s["first"], "decisions": s["decisions"]})
                seats.remove(s)
                begin(s["game"])
    for name, runs in results.items():
        gate = GATE[name]
        ok = all(r["ticks_to_99"] and (gate is None or r["ticks_to_99"] <= gate) for r in runs)
        print(json.dumps({"skill": name, "pass": ok, "gate": gate, "update": saved["update"], "runs": runs}))
    print(f"{time.time() - began:.0f} s")


if __name__ == "__main__":
    main()

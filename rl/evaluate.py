"""Plays from new accounts with a trained network and nothing else: no archive, no bonus.

    rl/.venv/bin/python rl/evaluate.py rl/out/<name>/net.pt [--goals woodcutting,...] [--seeds 3] [--ticks 8000] [--json] [--random]

For each skill: ticks to 99 or the level reached, where the ticks went (by action) and where
the player was every 1,000 ticks. Seeds are ones training never uses (it draws below 2^30).
rl/evaluator.py runs this on a schedule during training.
"""
import argparse
import json
import subprocess
import time
from collections import defaultdict
from pathlib import Path

import torch

from game import Game
from model import Policy
from train import GOALS, NAMES, XP99, collate, level_of, to_env_action

HERE = Path(__file__).parent
GATE = {"woodcutting": 7716, "thieving": 4107, "fishing": 6180, "attack": None}  # ticks to 99, docs/rl-plan.md
GLOBAL = {0: "Wait", 1: "Continue dialogue", 2: "Close interface"}
VERB = {5: "Use selection on", 6: "Select", 7: "Press"}


def names(path: Path = HERE / "out/names.json") -> dict:
    """npc, scenery, item and button names and options, exported from the engine once"""
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["bun", str(HERE / "names.ts"), str(path)], check=True, capture_output=True)
    return json.loads(path.read_text())


def label(frame, action: int, rows: int, book: dict) -> str:
    """an action in words: "Tree: Chop down", "Walk", "Logs: Drop" """
    if action >= rows * 8:
        g = action - rows * 8
        return GLOBAL.get(g) or ("Walk" if g >= 16 else "Answer how many")
    kind, number = (int(x) for x in frame.ids[action // 8])
    key = f"{kind}:{number}"
    thing = book["names"].get(key, f"#{key}")
    verb = action % 8
    if verb in VERB:
        return f"{thing}: {VERB[verb]}"
    ops = book["ops"].get(key) or []
    return f"{thing}: {ops[verb] if verb < len(ops) and ops[verb] else f'option {verb + 1}'}"


def score(results: dict, limit: int) -> float:
    """one number to rank evaluations by: the mean level over skills and runs, plus up to 10
    more for a run that reached 99, the more the sooner"""
    per_skill = []
    for runs in results.values():
        per_skill.append(sum(99 + 10 * (1 - r["ticks_to_99"] / limit) if r["ticks_to_99"] else r["level"] for r in runs) / len(runs))
    return round(sum(per_skill) / len(per_skill), 2)


def evaluate(net_path, goals=NAMES, seeds=3, ticks=8000, workers=4, random_play=False, nice=10) -> dict:
    torch.manual_seed(0)
    book = names()
    net = Policy(len(NAMES))
    saved = torch.load(net_path, weights_only=False, map_location="cpu")
    net.load_state_dict(saved["net"])
    todo = [(NAMES.index(g), (1 << 30) + i) for g in goals for i in range(seeds)]
    results = {g: [] for g in goals}
    games = [Game(nice=nice) for _ in range(min(workers, len(todo)))]
    seats = []
    for g in games:
        g.hello()

    def begin(game):
        if not todo:
            game.close()
            return
        goal, seed = todo.pop(0)
        game.reset(seed, None)
        seats.append({"game": game, "goal": goal, "seed": seed, "frame": game.frame(), "ticks": 0, "decisions": 0, "first": None, "deaths": 0,
                      "spent": defaultdict(lambda: [0, 0, 0.0]), "timeline": [], "next": 0})

    for g in games:
        begin(g)
    began = time.time()
    while seats:
        batch = collate([s["frame"] for s in seats], [s["goal"] for s in seats])
        rows = batch["ids"].shape[1]
        with torch.no_grad():
            logits = net(batch)[0]
            if random_play:
                logits = torch.where(batch["mask"] > 0, 0.0, -1e9)
            action = torch.distributions.Categorical(logits=logits).sample().tolist()
        for s, act in zip(seats, action):
            s["act"] = act
            s["game"].step(to_env_action(act, rows))
        for s in list(seats):
            before = s["frame"]
            s["frame"] = f = s["game"].frame()
            stat = GOALS[NAMES[s["goal"]]]
            spent = s["spent"][label(before, s["act"], rows, book)]
            spent[0] += f.ticks
            spent[1] += 1
            spent[2] += float(f.xp[stat] - before.xp[stat])
            s["ticks"] += f.ticks
            s["decisions"] += 1
            s["deaths"] += f.died
            xp = float(f.xp[stat])
            if xp > 0 and s["first"] is None:
                s["first"] = s["ticks"]
            if s["ticks"] >= s["next"]:
                s["timeline"].append([s["ticks"], level_of(f, stat), round(xp), round(float(f.self[68]) * 4096), round(float(f.self[69]) * 12800)])
                s["next"] += 1000
            if xp >= XP99 or s["ticks"] >= ticks:
                top = sorted(s["spent"].items(), key=lambda kv: -kv[1][0])[:12]
                results[NAMES[s["goal"]]].append({
                    "seed": s["seed"], "ticks_to_99": s["ticks"] if xp >= XP99 else None, "level": level_of(f, stat), "xp": round(xp),
                    "xp_per_tick": round(xp / s["ticks"], 1), "first_xp": s["first"], "decisions": s["decisions"], "deaths": s["deaths"],
                    "spent": [{"action": k, "ticks": v[0], "clicks": v[1], "xp": round(v[2])} for k, v in top],
                    "timeline": s["timeline"]})
                seats.remove(s)
                begin(s["game"])
    skills = {}
    for name, runs in results.items():
        gate = GATE[name]
        skills[name] = {"pass": all(r["ticks_to_99"] and (gate is None or r["ticks_to_99"] <= gate) for r in runs), "gate": gate,
                        "level": round(sum(r["level"] for r in runs) / len(runs), 1), "runs": runs}
    return {"time": time.time(), "net_update": saved.get("update"), "net_hours": saved.get("hours"), "net_ticks": saved.get("ticks"),
            "ticks": ticks, "seeds": seeds, "score": score(results, ticks), "seconds": round(time.time() - began), "skills": skills}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("net")
    ap.add_argument("--goals", default=",".join(NAMES))
    ap.add_argument("--seeds", type=int, default=3)
    ap.add_argument("--ticks", type=int, default=8000)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--json", action="store_true", help="print the whole result as one JSON object")
    ap.add_argument("--random", action="store_true", help="ignore the network: legal actions at random")
    a = ap.parse_args()
    torch.set_num_threads(2)
    out = evaluate(a.net, a.goals.split(","), a.seeds, a.ticks, a.workers, a.random)
    if a.json:
        print(json.dumps(out))
        return
    for name, skill in out["skills"].items():
        runs = ", ".join(f"{r['level']}" + (f" (99 at {r['ticks_to_99']})" if r["ticks_to_99"] else "") for r in skill["runs"])
        print(f"{name:12} levels {runs:30} xp/tick {', '.join(str(r['xp_per_tick']) for r in skill['runs'])}" + ("  PASS" if skill["pass"] else ""))
        for row in skill["runs"][0]["spent"][:5]:
            print(f"    {row['ticks']:6} ticks {row['clicks']:5} clicks {row['xp']:8} xp  {row['action']}")
    print(f"score {out['score']}, {out['seconds']} s")


if __name__ == "__main__":
    main()

"""Trains one network to raise a skill it is told to, from nothing but reward (PPO).

    rl/.venv/bin/python rl/train.py rl/out/<name> [--workers 5] [--hours 8] [--resume]

What it is not told: scripts, names, level requirements, rates, or where anything is.
What helps it learn:
- a small bonus for things it has rarely seen (places, items, levels, screens, game variables)
- an archive of saves it made itself, to start practice from. A save's `ticks` count from the
  new account it descends from, so the archive never hides what getting there cost.
Neither counts in evaluate.py, which plays from a new account with no restarts.
"""
import argparse
import json
import math
import random
import time
from collections import defaultdict, deque
from pathlib import Path

import numpy as np
import torch

from game import Frame, Game
from model import Policy

GOALS = {"woodcutting": 8, "thieving": 17, "fishing": 10, "attack": 0}
NAMES = list(GOALS)
XP99 = 998_458
ENTITIES = 320


def collate(frames: list[Frame], goals, device="cpu"):
    n = len(frames)
    rows = max(1, max(len(f.ids) for f in frames))
    ids = np.zeros((n, rows, 2), np.int32)
    features = np.zeros((n, rows, 10), np.float32)
    mask = np.zeros((n, rows * 8 + 64), np.uint8)
    for i, f in enumerate(frames):
        k = len(f.ids)
        ids[i, :k] = f.ids
        features[i, :k] = f.features
        mask[i, : k * 8] = f.verbs.reshape(-1)
        mask[i, rows * 8:] = f.globals
    t = lambda a: torch.from_numpy(a).to(device)
    return {
        "ids": t(ids), "features": t(features), "mask": t(mask),
        "self": t(np.stack([f.self for f in frames])), "self_ids": t(np.stack([f.self_ids for f in frames])),
        "goal": torch.as_tensor(goals, device=device, dtype=torch.long),
    }


# the network numbers actions by the rows in its batch, the game by a fixed 320
def to_env_action(action: int, rows: int) -> int:
    return action if action < rows * 8 else action - rows * 8 + ENTITIES * 8


def to_net_action(action: int, rows: int) -> int:
    return action if action < ENTITIES * 8 else action - ENTITIES * 8 + rows * 8


def level_of(frame: Frame, stat: int) -> int:
    order = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 20]
    return round(float(frame.self[19 + order.index(stat)]) * 99)


class Archive:
    """Saves the model made, by what is special about them. Keeps the quickest way to each."""

    def __init__(self):
        self.level = [dict() for _ in NAMES]  # goal -> level -> entry
        self.found = {}  # novelty key -> entry

    def add_level(self, goal, level, save, ticks):
        old = self.level[goal].get(level)
        if old is None or ticks < old["ticks"]:
            self.level[goal][level] = {"save": save, "ticks": ticks, "visits": 0}

    def add_found(self, key, save, ticks):
        if len(self.found) >= 3000:
            self.found.pop(max(self.found, key=lambda k: self.found[k]["visits"]))
        self.found[key] = {"save": save, "ticks": ticks, "visits": 0}

    def start(self, goal):
        r = random.random()
        levels = [e for lv, e in self.level[goal].items() if lv < 99]
        if r < 0.45 and levels:
            entry = random.choice(levels)
        elif r < 0.75 and self.found:
            picks = random.sample(list(self.found.values()), min(8, len(self.found)))
            entry = min(picks, key=lambda e: e["visits"])
        else:
            return None, 0
        entry["visits"] += 1
        return entry["save"], entry["ticks"]


class Seat:
    """one game process and the episode it is in"""

    def __init__(self, game):
        self.game = game
        self.steps = []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=Path)
    ap.add_argument("--workers", type=int, default=5)
    ap.add_argument("--hours", type=float, default=8)
    ap.add_argument("--steps", type=int, default=400, help="decisions per worker per update")
    ap.add_argument("--episode", type=int, default=1500, help="ticks before a new start is picked")
    ap.add_argument("--goals", default=",".join(NAMES))
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--save-every", type=float, default=120, help="seconds")
    ap.add_argument("--resume", action="store_true")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(3)
    random.seed(1), np.random.seed(1), torch.manual_seed(1)

    net = Policy(len(NAMES))
    learner = Policy(len(NAMES)).to(a.device)
    learner.load_state_dict(net.state_dict())
    opt = torch.optim.Adam(learner.parameters(), lr=3e-4, eps=1e-5)
    archive = Archive()
    counts = defaultdict(int)
    rate = [10.0] * len(NAMES)  # best xp per tick measured, per goal; frozen within an update
    scale = [1.0] * len(NAMES)  # running size of returns
    update = decisions = total_ticks = 0
    if a.resume:
        s = torch.load(a.out / "latest.pt", weights_only=False)
        learner.load_state_dict(s["net"]), net.load_state_dict(s["net"]), opt.load_state_dict(s["opt"])
        archive, rate, scale, update, decisions, total_ticks = s["archive"], s["rate"], s["scale"], s["update"], s["decisions"], s["ticks"]
        counts.update(s["counts"])

    goals = [NAMES.index(g) for g in a.goals.split(",")]
    seats = [Seat(Game()) for _ in range(a.workers)]
    for s in seats:
        s.game.hello()
    seeds = random.Random(time.time_ns())
    recent = [deque(maxlen=40) for _ in NAMES]
    turn = 0

    def begin(seat):
        nonlocal turn
        seat.goal = goals[turn % len(goals)]
        turn += 1
        save, seat.before = archive.start(seat.goal)
        seat.ticks = 0
        seat.game.reset(seeds.randrange(1 << 30), save)
        seat.frame = seat.game.frame()
        seat.xp0 = min(XP99, seat.frame.xp[GOALS[NAMES[seat.goal]]])
        seat.fresh = save is None

    for s in seats:
        begin(s)
    began = time.time()
    log = open(a.out / "log.jsonl", "a")
    last_save = time.time()
    while time.time() - began < a.hours * 3600:
        t0 = time.time()
        for s in seats:
            s.steps = []
        for _ in range(a.steps):
            batch = collate([s.frame for s in seats], [s.goal for s in seats])
            with torch.no_grad():
                logits, value = net(batch)
                dist = torch.distributions.Categorical(logits=logits)
                action = dist.sample()
                logp = dist.log_prob(action)
            rows = batch["ids"].shape[1]
            for s, act in zip(seats, action.tolist()):
                s.game.step(to_env_action(act, rows))
            for i, s in enumerate(seats):
                f = s.game.frame()
                stat = GOALS[NAMES[s.goal]]
                gained = min(XP99, f.xp[stat]) - min(XP99, s.frame.xp[stat])
                # No charge per tick: episodes last a fixed number of ticks, so it would be the same
                # for all play, and until the value network knows that it favours short actions
                # (walking into walls). Later rewards are discounted by tick, which rewards speed.
                r = gained / (rate[s.goal] * 1000)
                s.ticks += f.ticks
                total_ticks += f.ticks
                first = False
                bonus = 0.0
                for k in f.novel.tolist():
                    counts[k] += 1
                    first |= counts[k] == 1
                    bonus += 1 / math.sqrt(counts[k])
                level, was = level_of(f, stat), level_of(s.frame, stat)
                here = s.before + s.ticks
                if first or (level > was and here < archive.level[s.goal].get(level, {"ticks": 1 << 60})["ticks"]):
                    save = s.game.save()
                    if first:
                        archive.add_found(int(f.novel[0]), save, here)
                    if level > was:
                        archive.add_level(s.goal, level, save, here)
                finished = f.xp[stat] >= XP99
                over = finished or s.ticks >= a.episode
                step = {"frame": s.frame, "goal": s.goal, "action": to_env_action(int(action[i]), rows), "logp": float(logp[i]),
                        "value": float(value[i]) * scale[s.goal], "reward": r + 0.05 * min(bonus, 4), "ticks": f.ticks, "end": over, "next": None}
                s.steps.append(step)
                s.frame = f
                if over:
                    if not finished:
                        with torch.no_grad():
                            step["next"] = float(net(collate([f], [s.goal]))[1][0]) * scale[s.goal]
                    recent[s.goal].append(((min(XP99, f.xp[stat]) - s.xp0) / max(1, s.ticks), s.fresh, f.xp[stat] > 0))
                    begin(s)
        decisions += a.steps * len(seats)
        t1 = time.time()

        # advantages: time passes in ticks, so an action that took longer discounts more
        with torch.no_grad():
            tail = net(collate([s.frame for s in seats], [s.goal for s in seats]))[1].tolist()
        data = []
        for s, v in zip(seats, tail):
            adv = 0.0
            nxt = v * scale[s.goal]
            for st in reversed(s.steps):
                if st["end"]:
                    adv, nxt = 0.0, st["next"] or 0.0
                g = 0.9995 ** st["ticks"]
                delta = st["reward"] + g * nxt - st["value"]
                adv = delta + g * 0.95 * adv
                st["adv"], st["ret"] = adv, adv + st["value"]
                nxt = st["value"]
                data.append(st)
        for g in goals:
            rets = [abs(d["ret"]) for d in data if d["goal"] == g]
            if rets:
                scale[g] = 0.95 * scale[g] + 0.05 * max(0.05, float(np.sqrt(np.mean(np.square(rets)))))
        advs = np.array([d["adv"] / scale[d["goal"]] for d in data], np.float32)
        advs = (advs - advs.mean()) / (advs.std() + 1e-6)

        entropy_w = 0.01
        stats = []
        stop = False
        for _ in range(3):
            order = np.random.permutation(len(data))
            order = sorted(np.array_split(order, max(1, len(data) // 500)), key=lambda _: random.random())
            for idx in order:
                part = [data[i] for i in idx]
                b = collate([d["frame"] for d in part], [d["goal"] for d in part], a.device)
                rows = b["ids"].shape[1]
                t = lambda v: torch.tensor(v, dtype=torch.float32, device=a.device)
                act = torch.tensor([to_net_action(d["action"], rows) for d in part], device=a.device)
                logits, value = learner(b)
                logs = torch.log_softmax(logits, -1)
                new = logs.gather(1, act[:, None])[:, 0]
                ratio = (new - t([d["logp"] for d in part])).exp()
                adv = t(advs[idx])
                policy = -torch.min(ratio * adv, ratio.clamp(0.8, 1.2) * adv).mean()
                target = t([d["ret"] / scale[d["goal"]] for d in part])
                critic = nn_huber(value, target)
                entropy = -(logs.exp() * logs.clamp(min=-50)).sum(-1).mean()
                loss = policy + 0.5 * critic - entropy_w * entropy
                opt.zero_grad()
                loss.backward()
                torch.nn.utils.clip_grad_norm_(learner.parameters(), 0.5)
                opt.step()
                kl = float((ratio - 1 - ratio.log()).mean().detach())
                stats.append((float(policy.detach()), float(critic.detach()), float(entropy.detach()), kl))
                if kl > 0.03:
                    stop = True
                    break
            if stop:
                break
        net.load_state_dict(learner.state_dict())
        update += 1
        for g in goals:  # the yardstick is its own best stretch of play
            if len(recent[g]) >= 10:
                best = float(np.mean(sorted((r for r, _, _ in recent[g]), reverse=True)[:5]))
                rate[g] = max(rate[g], best)
        t2 = time.time()
        row = {"update": update, "hours": round((time.time() - began) / 3600, 3), "decisions": decisions, "ticks": total_ticks,
               "ticks_per_s": round(sum(d["ticks"] for d in data) / (t2 - t0)), "play_s": round(t1 - t0, 1), "learn_s": round(t2 - t1, 1),
               "entropy": round(np.mean([s[2] for s in stats]), 3), "kl": round(np.mean([s[3] for s in stats]), 4), "critic": round(np.mean([s[1] for s in stats]), 3),
               "seen": len(counts), "found": len(archive.found)}
        for g in goals:
            lv = archive.level[g]
            row[NAMES[g]] = {"xp_per_tick": round(float(np.mean([r for r, _, _ in recent[g]])), 1) if recent[g] else None,
                             "from_new": round(float(np.mean([r for r, f, _ in recent[g] if f])), 2) if any(f for _, f, _ in recent[g]) else None,
                             "best_rate": round(rate[g], 1), "level": max(lv, default=1), "ticks_to_level": lv[max(lv)]["ticks"] if lv else None}
        log.write(json.dumps(row) + "\n")
        log.flush()
        if time.time() - last_save > a.save_every:
            last_save = time.time()
            state = {"net": learner.state_dict(), "opt": opt.state_dict(), "archive": archive, "rate": rate, "scale": scale, "update": update,
                     "decisions": decisions, "ticks": total_ticks, "counts": dict(counts)}
            torch.save(state, a.out / "latest.tmp")
            (a.out / "latest.tmp").rename(a.out / "latest.pt")
            torch.save({"net": state["net"], "goals": NAMES, "update": update}, a.out / "net.tmp")
            (a.out / "net.tmp").rename(a.out / "net.pt")
    for s in seats:
        s.game.close()


def nn_huber(value, target):
    return torch.nn.functional.smooth_l1_loss(value, target)


if __name__ == "__main__":
    main()

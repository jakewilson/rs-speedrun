"""Trains one network to raise a skill it is told to, from nothing but reward (PPO).

    rl/.venv/bin/python rl/train.py rl/out/<name> [--workers 5] [--hours 8] [--resume]

What it is not told: scripts, names, level requirements, rates, or where anything is.
What helps it learn:
- a small bonus for things it has rarely seen (places, items, levels, screens, game variables)
- an archive of saves it made itself, to start practice from. A save's `ticks` count from the
  new account it descends from, so the archive never hides what getting there cost.
- its own best runs: a save also remembers the seeds and clicks that led to it from a new
  account. The best of those are played back and imitated for as long as they beat what the
  network expects of itself.
None of it counts in evaluate.py, which plays from a new account with no restarts.
"""
import argparse
import json
import math
import os
import platform
import signal
import socket
import subprocess
import random
import threading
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
# Per tick: XP, curiosity. 0.997 looks about 330 ticks ahead. At 0.9995 one wasted tick was
# lost in the value network's error, and the model spent a fifth of its time swapping weapons.
DISCOUNT = np.array([0.997, 0.995])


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


def carrying(frame: Frame) -> int:
    """how many different items the player holds"""
    return len(set(frame.ids[frame.ids[:, 0] == 4, 1].tolist()))


class Archive:
    """Saves the model made, by what is special about them. Keeps the quickest way to each."""

    def __init__(self):
        self.level = [dict() for _ in NAMES]  # goal -> level -> entry
        self.found = {}  # novelty key -> entry

    USEFUL = (0, 2, 5, 6, 7, 8, 9, 10)  # places, items, things seen, options tried; not timers and screens

    def add_level(self, goal, level, entry):
        old = self.level[goal].get(level)
        if old is None or entry["ticks"] < old["ticks"]:
            self.level[goal][level] = entry

    def add_found(self, key, entry):
        if key & 15 not in self.USEFUL:
            return
        if len(self.found) >= 4000:
            self.found.pop(max(self.found, key=lambda k: self.found[k]["visits"]))
        self.found[key] = entry

    def better(self, key, items):
        """the same place or thing, reached with more kinds of items to try there"""
        return key & 15 in (0, 5) and key in self.found and items > self.found[key].get("items", 0)

    def start(self, goal, counts):
        """an entry to practise from (none: a new account), and for how many ticks at most"""
        levels = [e for lv, e in self.level[goal].items() if lv < 99]
        r = random.random()
        if not levels:  # nothing to practise yet, so mostly explore
            r = 0.4 + 0.6 * r * 0.48
        begun = levels and max(self.level[goal]) < 40
        if r < (0.7 if begun else 0.4) and levels:
            entry = random.choice(levels)
            if begun:
                entry["visits"] += 1
                return entry, 400
        elif r < 0.65 and self.found:
            # one kind of discovery, then the least met of a few, counting restarts from it too
            kind = random.choice(sorted({min(k & 15, 6) for k in self.found}))
            keys = [k for k in self.found if min(k & 15, 6) == kind]
            rare = min(random.sample(keys, min(12, len(keys))), key=lambda k: counts[k] + 3 * self.found[k]["visits"])
            entry = self.found[rare]
            entry["visits"] += 1
            return entry, 600
        else:
            return None, None
        entry["visits"] += 1
        return entry, None

    def record(self, seat, f, goals, counts, before=None):
        """after a step from seat.frame to f: count what is new, and save the game if it is worth returning to"""
        before = before or seat.frame
        novel = f.novel.tolist()
        first = []
        for k in novel:
            counts[k] += 1
            if counts[k] == 1:
                first.append(k)
        here = seat.before + seat.ticks
        # XP counts for its skill whichever skill was being trained
        raised = []
        for g in goals:
            level = level_of(f, GOALS[NAMES[g]])
            if level > level_of(before, GOALS[NAMES[g]]) and here < self.level[g].get(level, {"ticks": 1 << 60})["ticks"]:
                raised.append((g, level))
        items = carrying(f)
        richer = [k for k in novel if self.better(k, items)]
        if not (first or raised or richer):
            return
        entry = {"save": seat.game.save(), "ticks": here, "visits": 0, "items": items, "parent": seat.parent, "seed": seat.seed,
                 "actions": np.array(seat.actions, np.int16), "xp": 0.0}
        for k in first:
            self.add_found(k, entry)
        for k in richer:
            self.found[k] = {**entry, "visits": self.found[k]["visits"] // 2}
        for g, level in raised:
            self.add_level(g, level, {**entry, "xp": float(min(XP99, f.xp[GOALS[NAMES[g]]]))})

    def explore(self, counts):
        """a find for an explorer to go on from"""
        kinds = sorted({min(k & 15, 6) for k in self.found})
        if not kinds or random.random() < 0.05:
            return None
        begun = [levels for levels in self.level if 0 < len(levels) < 15]
        if begun and random.random() < 0.3:
            return random.choice(list(random.choice(begun).values()))
        kind = random.choice(kinds)
        keys = [k for k in self.found if min(k & 15, 6) == kind]
        entry = self.found[min(random.sample(keys, min(12, len(keys))), key=lambda k: counts[k] + 3 * self.found[k]["visits"])]
        entry["visits"] += 1
        return entry

    def best(self, goal):
        """the run from a new account with the most XP for its length"""
        levels = self.level[goal]
        return max(levels.values(), key=lambda e: e["xp"] / (e["ticks"] + 1500), default=None)


def play_back(game, entry, goal):
    """the frames and clicks from a new account to a save"""
    chain = []
    while entry:
        chain.append(entry)
        entry = entry["parent"]
    steps = []
    stat = GOALS[NAMES[goal]]
    for e in reversed(chain):
        game.reset(e["seed"], e["parent"]["save"] if e["parent"] else None)
        f = game.frame()
        for action in e["actions"]:
            game.step(int(action))
            after = game.frame()
            steps.append({"frame": f, "goal": goal, "action": int(action), "ticks": after.ticks,
                          "xp": min(XP99, after.xp[stat]) - min(XP99, f.xp[stat])})
            f = after
    return steps, float(f.xp[stat])


class Seat:
    """one game process and the episode it is in"""

    def __init__(self, game):
        self.game = game
        self.steps = []


def explorer(archive, counts, goals, lock, stop, tally):
    """Plays at random from what has been found so far, beside the training. It finds the first
    XP of a skill, which training cannot start without."""
    seat = Seat(Game(nice=15))
    seat.game.hello()
    while not stop.is_set():
        with lock:
            seat.parent = archive.explore(counts)
        seat.before = seat.parent["ticks"] if seat.parent else 0
        seat.seed = random.randrange(1 << 30)
        seat.actions = []
        seat.ticks = 0
        seat.game.reset(seat.seed, seat.parent["save"] if seat.parent else None)
        seat.frame = seat.game.frame()
        while seat.ticks < (600 if seat.parent else 3000) and not stop.is_set():
            f = seat.frame
            action = int(random.choice(np.concatenate([np.flatnonzero(f.verbs.reshape(-1)), ENTITIES * 8 + np.flatnonzero(f.globals)])))
            seat.game.step(action)
            f = seat.game.frame()
            seat.actions.append(action)
            seat.ticks += f.ticks
            tally[0] += f.ticks
            with lock:
                archive.record(seat, f, goals, counts)
            seat.frame = f
    seat.game.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=Path)
    cpus = os.cpu_count() or 8
    workers = min(12, max(3, cpus - 3))
    ap.add_argument("--workers", type=int, default=workers, help="game processes for training (default: from the CPU count)")
    ap.add_argument("--explorers", type=int, default=min(8, max(2, cpus - workers - 6)), help="processes that play at random from past finds")
    ap.add_argument("--hours", type=float, default=8)
    ap.add_argument("--steps", type=int, default=600, help="decisions per worker per update")
    ap.add_argument("--episode", type=int, default=1500, help="ticks before a new start is picked")
    ap.add_argument("--goals", default=",".join(NAMES))
    ap.add_argument("--wander", type=float, default=0.35, help="share of practice at level 30 and up that starts with a long walk")
    ap.add_argument("--entropy", type=float, default=0.003)
    ap.add_argument("--device", default=best_device())
    ap.add_argument("--save-every", type=float, default=120, help="seconds")
    ap.add_argument("--forget-finds", action="store_true", help="with --resume: start the list of discoveries over")
    ap.add_argument("--resume", action="store_true")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(3)
    stopping = []  # why to stop at the end of this update
    signal.signal(signal.SIGTERM, lambda *_: stopping.append("asked to stop"))
    signal.signal(signal.SIGINT, lambda *_: stopping.append("interrupted"))
    write_meta(a)
    random.seed(1), np.random.seed(1), torch.manual_seed(1)

    net = Policy(len(NAMES))
    learner = Policy(len(NAMES)).to(a.device)
    learner.load_state_dict(net.state_dict())
    opt = torch.optim.Adam(learner.parameters(), lr=3e-4, eps=1e-5)
    archive = Archive()
    counts = defaultdict(int)
    rate = [1.0] * len(NAMES)  # best xp per tick measured, per goal; frozen within an update
    scale = [[1.0, 1.0] for _ in NAMES]  # running size of returns: XP, curiosity
    update = decisions = total_ticks = 0
    elapsed = 0.0  # hours of training before this process, over all resumes
    if a.resume:
        s = torch.load(a.out / "latest.pt", weights_only=False)
        learner.load_state_dict(s["net"]), net.load_state_dict(s["net"]), opt.load_state_dict(s["opt"])
        archive, rate, scale, update, decisions, total_ticks = s["archive"], s["rate"], s["scale"], s["update"], s["decisions"], s["ticks"]
        counts.update(s["counts"])
        elapsed = s.get("elapsed", 0.0)
        if a.forget_finds:
            counts.clear(), archive.found.clear()

    goals = [NAMES.index(g) for g in a.goals.split(",")]
    seats = [Seat(Game()) for _ in range(a.workers)]
    for s in seats:
        s.game.hello()
    seeds = random.Random(time.time_ns())
    tape = Game()
    tape.hello()
    shown = {}
    mismatches = 0
    recent = [deque(maxlen=40) for _ in NAMES]
    turn = 0

    def begin(seat):
        nonlocal turn
        ready = [g for g in goals if archive.level[g]] or goals  # the others wait for an explorer
        seat.goal = ready[turn % len(ready)]
        turn += 1
        with lock:
            seat.parent, limit = archive.start(seat.goal, counts)
        seat.limit = limit or a.episode
        seat.before = seat.parent["ticks"] if seat.parent else 0
        seat.seed = seeds.randrange(1 << 30)
        seat.actions = []
        seat.ticks = 0
        seat.game.reset(seat.seed, seat.parent["save"] if seat.parent else None)
        seat.frame = seat.game.frame()
        # Sometimes first a walk a long way in one direction, not trained on: what is good enough
        # near home otherwise keeps it from ever practising beside something better.
        level = level_of(seat.frame, GOALS[NAMES[seat.goal]])
        if seat.parent and level >= 30 and random.random() < a.wander:
            heading = random.randrange(16)
            far = random.randrange(100, 500)
            stuck = 0
            while seat.ticks < far and stuck < 6:
                f = seat.frame
                walk = ENTITIES * 8 + 16 + 2 * 16 + (heading + random.choice((-1, 0, 0, 1))) % 16  # 36 tiles
                if not f.globals[walk - ENTITIES * 8]:
                    break
                seat.game.step(walk)
                seat.frame = seat.game.frame()
                seat.actions.append(walk)
                seat.ticks += seat.frame.ticks
                with lock:
                    archive.record(seat, seat.frame, goals, counts, before=f)
                if seat.frame.ticks < 5:  # blocked: turn
                    stuck += 1
                    heading += random.choice((-3, 3))
            seat.limit += seat.ticks
            seat.wandered = True
        else:
            seat.wandered = False
        seat.xp0 = min(XP99, seat.frame.xp[GOALS[NAMES[seat.goal]]])
        seat.fresh = seat.parent is None

    lock, stop_exploring, explored = threading.Lock(), threading.Event(), [0]
    explorers = [threading.Thread(target=explorer, args=(archive, counts, goals, lock, stop_exploring, explored), daemon=True) for _ in range(a.explorers)]
    for t in explorers:
        t.start()
    for s in seats:
        begin(s)
    began = time.time()
    log = open(a.out / "log.jsonl", "a")
    last_save = time.time()
    hours = lambda: round(elapsed + (time.time() - began) / 3600, 4)

    def heartbeat(phase, **more):
        """status.json: what the trainer is doing, for the dashboard and the supervisor"""
        status = {"pid": os.getpid(), "phase": phase, "time": time.time(), "update": update, "ticks": total_ticks,
                  "decisions": decisions, "hours": hours(), **more}
        (a.out / "status.tmp").write_text(json.dumps(status))
        (a.out / "status.tmp").rename(a.out / "status.json")

    def save():
        state = {"net": learner.state_dict(), "opt": opt.state_dict(), "archive": archive, "rate": rate, "scale": scale, "update": update,
                 "decisions": decisions, "ticks": total_ticks, "counts": dict(counts), "elapsed": hours()}
        with lock:
            torch.save(state, a.out / "latest.tmp")
        (a.out / "latest.tmp").rename(a.out / "latest.pt")
        torch.save({"net": state["net"], "goals": NAMES, "update": update, "hours": hours(), "ticks": total_ticks}, a.out / "net.tmp")
        (a.out / "net.tmp").rename(a.out / "net.pt")

    (a.out / "train.pid").write_text(str(os.getpid()))
    global on_crash
    on_crash = lambda err: heartbeat("crashed", error=f"{type(err).__name__}: {err}")
    while time.time() - began < a.hours * 3600 and not stopping:
        heartbeat("playing")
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
                r = gained / (rate[s.goal] * 100)
                if rate[s.goal] > 5:  # a click costs half a tick at its best pace, or it fidgets with its gear
                    r -= 0.005
                s.actions.append(to_env_action(int(action[i]), rows))
                s.ticks += f.ticks
                total_ticks += f.ticks
                bonus = sum(1 / math.sqrt(counts[k] + 1) for k in f.novel.tolist())
                with lock:
                    archive.record(s, f, goals, counts)
                finished = f.xp[stat] >= XP99
                over = finished or s.ticks >= s.limit
                step = {"frame": s.frame, "goal": s.goal, "action": to_env_action(int(action[i]), rows), "logp": float(logp[i]),
                        "value": value[i].numpy() * scale[s.goal], "reward": np.array([r, min(bonus, 4)]), "ticks": f.ticks, "end": over, "next": None}
                s.steps.append(step)
                s.frame = f
                if over:
                    if not finished:
                        with torch.no_grad():
                            step["next"] = net(collate([f], [s.goal]))[1][0].numpy() * scale[s.goal]
                    recent[s.goal].append(((min(XP99, f.xp[stat]) - s.xp0) / max(1, s.ticks), s.fresh, s.wandered))
                    begin(s)
        decisions += a.steps * len(seats)
        t1 = time.time()
        heartbeat("learning")

        # advantages: time passes in ticks, so an action that took longer discounts more
        with torch.no_grad():
            tail = net(collate([s.frame for s in seats], [s.goal for s in seats]))[1].numpy()
        data = []
        for s, v in zip(seats, tail):
            adv = np.zeros(2)
            nxt = v * scale[s.goal]
            for st in reversed(s.steps):
                if st["end"]:
                    adv, nxt = np.zeros(2), np.zeros(2) if st["next"] is None else st["next"]
                g = DISCOUNT ** st["ticks"]
                delta = st["reward"] + g * nxt - st["value"]
                adv = delta + g * 0.95 * adv
                st["adv"], st["ret"] = adv, adv + st["value"]
                nxt = st["value"]
                data.append(st)
        for g in goals:
            rets = np.array([d["ret"] for d in data if d["goal"] == g])
            if len(rets):
                size = np.maximum([1.0, 0.02], np.sqrt(np.mean(rets ** 2, 0)))
                scale[g] = [float(0.9 * old + 0.1 * new) for old, new in zip(scale[g], size)]
        advs = np.array([d["adv"] for d in data], np.float32)
        of = np.array([d["goal"] for d in data])
        for g in goals:  # each skill on its own scale, or the richest one drowns the others
            if (of == g).any():
                advs[of == g] = (advs[of == g] - advs[of == g].mean(0)) / (advs[of == g].std(0) + 1e-3)
        curious = np.array([0.1 if archive.level[g] else 1.0 for g in of], np.float32)
        advs = advs[:, 0] + curious * advs[:, 1]

        # its own best runs, played back when a better one turns up, one per update
        with lock:
            stale = [(g, e) for g in goals if (e := archive.best(g)) is not None and (g not in shown or e is not shown[g][0])]
        if stale:
            g, entry = random.choice(stale)
            steps, xp = play_back(tape, entry, g)
            if abs(xp - entry["xp"]) > 1:
                mismatches += 1
            shown[g] = (entry, steps)
        demos = []
        for g, (_, steps) in shown.items():
            ret = 0.0
            for d in reversed(steps):
                ret = d["xp"] / (rate[g] * 100) + DISCOUNT[0] ** d["ticks"] * ret
                d["ret"] = ret
            # mostly what came shortly before XP
            p = np.array([d["ret"] for d in steps]) + 1e-6
            demos.append((steps, p / p.sum()))

        entropy_w = a.entropy
        stats = []
        imitation = []
        stop = False
        for _ in range(4):
            # frames of similar size together, so little of a batch is padding
            order = np.array(sorted(range(len(data)), key=lambda i: len(data[i]["frame"].ids) + random.random() * 40))
            order = sorted(np.array_split(order, max(1, len(data) // 750)), key=lambda _: random.random())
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
                target = t(np.array([d["ret"] / scale[d["goal"]] for d in part]))
                critic = nn_huber(value, target)
                entropy = -(logs.exp() * logs.clamp(min=-50)).sum(-1).mean()
                loss = policy + 0.5 * critic - entropy_w * entropy
                if demos:
                    some = [run[i] for run, p in demos for i in np.random.choice(len(run), 192 // len(demos), p=p)]
                    b = collate([d["frame"] for d in some], [d["goal"] for d in some], a.device)
                    rows = b["ids"].shape[1]
                    act = torch.tensor([to_net_action(d["action"], rows) for d in some], device=a.device)
                    logits, value = learner(b)
                    logp = torch.log_softmax(logits, -1).gather(1, act[:, None])[:, 0]
                    better = (t([d["ret"] / scale[d["goal"]][0] for d in some]) - value[:, 0]).clamp(0, 2)
                    loss = loss - 0.2 * (logp * better.detach()).mean()
                    imitation.append(float(better.detach().mean()))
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
        # as large a step as keeps each update a small change of behaviour
        change = float(np.mean([s[3] for s in stats]))
        for group in opt.param_groups:
            group["lr"] = min(2e-3, max(1e-4, group["lr"] * (1.1 if change < 0.008 else 0.8 if change > 0.02 else 1)))
        update += 1
        for g in goals:  # the yardstick is its own best stretch of play
            if len(recent[g]) >= 10:
                best = float(np.mean(sorted((r for r, _, _ in recent[g]), reverse=True)[:5]))
                rate[g] = max(rate[g], best)
        t2 = time.time()
        row = {"update": update, "hours": hours(), "time": round(time.time()), "decisions": decisions, "ticks": total_ticks,
               "ticks_per_s": round(sum(d["ticks"] for d in data) / (t2 - t0)), "play_s": round(t1 - t0, 1), "learn_s": round(t2 - t1, 1),
               "entropy": round(np.mean([s[2] for s in stats]), 3), "kl": round(np.mean([s[3] for s in stats]), 4), "critic": round(np.mean([s[1] for s in stats]), 3),
               "scale": [[round(x, 2) for x in s] for s in scale], "explored": explored[0], "seen": len(counts), "found": len(archive.found),
               "lr": round(opt.param_groups[0]["lr"], 5), "imitate": round(float(np.mean(imitation)), 3) if imitation else None, "tape_mismatch": mismatches}
        for g in goals:
            lv = archive.level[g]
            away = [x for x, _, w in recent[g] if w]
            row[NAMES[g]] = {"away": round(float(np.mean(away)), 1) if away else None, "away_best": round(max(away), 1) if away else None, "xp_per_tick": round(float(np.mean([r for r, _, _ in recent[g]])), 1) if recent[g] else None,
                             "from_new": round(float(np.mean([r for r, f, _ in recent[g] if f])), 2) if any(f for _, f, _ in recent[g]) else None,
                             "best_rate": round(rate[g], 1), "level": max(lv, default=1), "ticks_to_level": lv[max(lv)]["ticks"] if lv else None}
        log.write(json.dumps(row) + "\n")
        log.flush()
        if time.time() - last_save > a.save_every:
            last_save = time.time()
            heartbeat("saving")
            save()
    heartbeat("saving")
    save()
    for s in seats:
        s.game.close()
    tape.close()
    stop_exploring.set()
    for t in explorers:
        t.join()
    heartbeat("stopped", reason=stopping[0] if stopping else "time is up")


on_crash = None  # set once the run is under way


def best_device():
    if torch.cuda.is_available():
        return "cuda"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def write_meta(a):
    """meta.jsonl: what this run is (code version, settings, machine), one line per start or resume"""
    here = Path(__file__).parent
    git = lambda *args: subprocess.run(["git", *args], cwd=here, capture_output=True, text=True).stdout.strip()
    gpu = torch.cuda.get_device_name(0) if a.device == "cuda" else ("Apple GPU" if a.device == "mps" else None)
    cpu = platform.processor() or platform.machine()
    try:
        cpu = next(line.split(":", 1)[1].strip() for line in open("/proc/cpuinfo") if line.startswith("model name"))
    except (OSError, StopIteration):
        pass
    commit, dirty = git("rev-parse", "--short", "HEAD") or None, bool(git("status", "--porcelain", "--", "."))
    if commit is None and (here / "VERSION").exists():  # a copy without .git (rl/vast/push.sh writes VERSION)
        commit, _, flag = (here / "VERSION").read_text().strip().partition(" ")
        dirty = flag == "dirty"
    meta = {"started": time.time(), "commit": commit, "dirty": dirty,
            "args": {k: str(v) if isinstance(v, Path) else v for k, v in vars(a).items()}, "host": socket.gethostname(),
            "device": a.device, "gpu": gpu, "cpu": cpu, "threads": os.cpu_count()}
    with open(a.out / "meta.jsonl", "a") as f:
        f.write(json.dumps(meta) + "\n")


def nn_huber(value, target):
    return torch.nn.functional.smooth_l1_loss(value, target)


if __name__ == "__main__":
    try:
        main()
    except BaseException as err:
        if on_crash:
            on_crash(err)
        raise

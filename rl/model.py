"""The network: scores every action the game offers, and predicts how the rest will go."""
import torch
import torch.nn as nn

KINDS = 7
TYPES = 32768  # npc, scenery, item and button numbers, hashed together with their kind
PLACES = 8192
VERBS = 8


def slot(values, size, salt):
    """a fixed pseudo-random table slot for each id"""
    h = (values.long() + 1) * 2654435761 + salt * 40503
    h = h ^ (h >> 15)
    return (h * 2246822519 & 0x7FFFFFFF) % size


class Policy(nn.Module):
    def __init__(self, goals: int, width: int = 128):
        super().__init__()
        self.types = nn.Embedding(TYPES, 32)
        self.places = nn.Embedding(PLACES, 32)
        self.screens = nn.Embedding(PLACES, 16)
        self.goal = nn.Embedding(goals, 32)
        self.me = nn.Sequential(nn.Linear(72 + 32 + 16 * 4 + 32, width), nn.GELU(), nn.Linear(width, width))
        self.row = nn.Sequential(nn.Linear(32 + KINDS + 10 + width, width), nn.GELU(), nn.Linear(width, width), nn.GELU())
        self.mix = nn.Sequential(nn.Linear(width * 3, width * 2), nn.GELU(), nn.Linear(width * 2, width), nn.GELU())
        self.steer = nn.Linear(32, width * 2)  # the goal scales each row's features
        self.verbs = nn.Sequential(nn.Linear(width * 2, width), nn.GELU(), nn.Linear(width, VERBS))
        self.globals = nn.Linear(width, 64)
        self.value = nn.Sequential(nn.Linear(width * 3, width), nn.GELU(), nn.Linear(width, 2))  # XP to come, curiosity to come
        # what a thing is and which skill to train have to outweigh the plain numbers beside them
        nn.init.normal_(self.types.weight, std=0.5)
        nn.init.normal_(self.goal.weight, std=1.0)
        nn.init.normal_(self.places.weight, std=0.2)
        nn.init.normal_(self.screens.weight, std=0.5)
        # start close to random play
        for layer in (self.verbs[-1], self.globals, self.value[-1]):
            nn.init.normal_(layer.weight, std=0.01)
            nn.init.zeros_(layer.bias)

    def forward(self, b):
        """b: dict of tensors, see train.py `collate`. Returns masked logits (rows*8 + 64) and the two values."""
        n, rows = b["ids"].shape[:2]
        si = b["self_ids"]
        me = self.me(torch.cat([
            b["self"],
            self.places(slot(si[:, 0] * 4 + si[:, 1], PLACES, 1)),
            self.screens(slot(si[:, 2:6], PLACES, 2)).flatten(1),
            self.goal(b["goal"]),
        ], -1))
        kind, number = b["ids"][..., 0], b["ids"][..., 1]
        there = (kind > 0).unsqueeze(-1)
        row = self.row(torch.cat([
            self.types(slot(number * KINDS + kind, TYPES, 3)),
            nn.functional.one_hot(kind.long(), KINDS).float(),
            b["features"],
            me.unsqueeze(1).expand(n, rows, -1),
        ], -1)) * there
        gain, shift = self.steer(self.goal(b["goal"])).chunk(2, -1)
        row = row * (1 + gain.unsqueeze(1)) + shift.unsqueeze(1) * there
        mean = row.sum(1) / there.sum(1).clamp(min=1)
        peak = row.masked_fill(~there, -1e4).amax(1).clamp(min=-10)
        everything = torch.cat([me, mean, peak], -1)
        context = self.mix(everything)
        verbs = self.verbs(torch.cat([row, context.unsqueeze(1).expand(n, rows, -1)], -1))
        logits = torch.cat([verbs.flatten(1), self.globals(context)], 1)
        logits = logits.masked_fill(b["mask"] == 0, -1e9)
        return logits, self.value(everything)

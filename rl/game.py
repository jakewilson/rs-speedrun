"""The Python side of worker.ts: a set of game processes stepped together."""
import os
import struct
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent


@dataclass
class Frame:
    ticks: int
    died: bool
    accepted: bool
    xp: np.ndarray  # by engine stat id
    self_ids: np.ndarray
    self: np.ndarray
    globals: np.ndarray  # mask
    ids: np.ndarray  # rows x 2
    features: np.ndarray  # rows x 10
    verbs: np.ndarray  # mask, rows x 8
    novel: np.ndarray


class Game:
    def __init__(self, nice: int = 10):
        down_r, down_w = os.pipe()
        up_r, up_w = os.pipe()

        def fds():
            os.nice(nice)
            a, b = os.dup(down_r), os.dup(up_w)  # clear of 3 and 4 before they are replaced
            os.dup2(a, 3)
            os.dup2(b, 4)

        self.process = subprocess.Popen(
            ["bun", str(HERE / "worker.ts")], preexec_fn=fds, close_fds=False,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=open(os.environ.get("RL_WORKER_LOG", "/dev/null"), "ab"),
        )
        os.close(down_r)
        os.close(up_w)
        self.out = os.fdopen(down_w, "wb", buffering=0)
        self.inp = os.fdopen(up_r, "rb", buffering=1 << 20)

    def _read(self, n: int) -> bytes:
        data = self.inp.read(n)
        if len(data) != n:
            raise RuntimeError(f"game process ended (exit {self.process.poll()})")
        return data

    def hello(self):
        shape = struct.unpack("<7i", self._read(28))
        assert shape == (6, 72, 64, 2, 10, 8, 320), f"worker.ts and game.py disagree: {shape}"

    def step(self, action: int):
        self.out.write(struct.pack("<3i", 0, action, 0))

    def reset(self, seed: int, save: bytes | None):
        self.out.write(struct.pack("<3i", 1, seed, len(save or b"")) + (save or b""))

    def save(self) -> bytes:
        self.out.write(struct.pack("<3i", 2, 0, 0))
        return self._read(struct.unpack("<i", self._read(4))[0])

    def frame(self) -> Frame:
        rows, ticks, flags, novel = struct.unpack("<4i", self._read(16))
        size = 168 + 24 + 288 + 64 + rows * (8 + 40 + 8) + novel * 4
        d = self._read(size)
        at = 0

        def take(dtype, count, shape=None):
            nonlocal at
            a = np.frombuffer(d, dtype, count, at)
            at += a.nbytes
            return a.reshape(shape) if shape else a

        return Frame(
            ticks, bool(flags & 1), bool(flags & 2), take(np.float64, 21), take(np.int32, 6), take(np.float32, 72),
            take(np.uint8, 64), take(np.int32, rows * 2, (rows, 2)), take(np.float32, rows * 10, (rows, 10)),
            take(np.uint8, rows * 8, (rows, 8)), take(np.int32, novel),
        )

    def close(self):
        self.out.close()
        self.process.terminate()

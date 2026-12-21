# Training environment

The rs-sdk game engine in one process with one player: no server, client, sockets or waiting. This is phase 1 of [the plan](../docs/rl-plan.md). The learner for phase 2 is under [Training](#training).

```ts
import { createEnv } from './env.ts';

const env = await createEnv();
let obs = env.reset(null, 1); // null starts a new account; or pass the bytes of a player.sav
const { obs: next, ticks, reward, done, info } = env.step(action); // any action where obs.mask is 1
```

One process holds one environment, because the engine is a set of global objects. Run several processes for more. The rs-sdk checkout (`RS_SDK_DIR`, default `~/business/rs-sdk`) is only read; what the engine writes goes to a temp folder that is deleted on exit.

## Observation

- `ids` and `features`: up to 320 rows, one per visible thing. Npcs, scenery and ground items within 24 tiles, held and worn items, bank or shop contents, and buttons. Each has a kind, a type number, position, amount, and whether it is targeted, selected or fighting the player. Identical scenery is cut to the nearest four.
- `self` and `selfIds`: levels, XP towards 99, health, position, open interfaces, what is selected.
- `mask`: which of the 2,624 actions are available.

There are no names or text. Game messages are in `info.messages` for logs.

## Actions

A row and a verb (right-click options 1 to 5, use the selection on it, select it, press it), or a global action: wait, continue a dialogue, close, answer "how many?", or walk in one of 16 directions at 3 distances. "Use a on b" and spells take two actions, and selecting costs no ticks, as in the client.

Each action goes through the engine's own packet handler, with the route the client would send. `step` then runs until there is something new to decide: the player is idle, the inventory or interface changed, a level was gained, health fell below half, or 50 ticks passed.

Not offered: the skills, quest journal, friends, ignore, logout, options and music tabs. The Grand Exchange is off.

## What makes it fast

Four processes on an M2 play random legal actions at 31,500 ticks/s together. The app's normal runs do 50.

- Only npcs within 48 tiles are processed, out of about 8,100. An npc further away stays where it was until the player comes near, so npcs can be on their spawn tile when the player teleports in.
- Shops are only checked while their stock differs from normal.
- `reset` puts back only what the last episode touched, in about 20 ms.

## Checks

| Check | Command |
|---|---|
| Same as the stock engine on every tick | `bun rl/replay.ts recordings/*.jsonl` |
| Skipping far npcs changes nothing | `bun rl/check.ts skip <save> chicken 1 2000` |
| Shops restock as in the stock engine | `bun rl/check.ts shops <save>` |
| A reset leaves nothing behind | `bun rl/check.ts reset <save> <other save>` |
| Reward | `bun test rl` |
| Speed, crashes | `bun rl/random-play.ts <save or -> <seed> <seconds>` |

`rl/record-set.ts` makes the recordings. It plays scripted steps on real stock engines through the real client, with `rl/record.ts` preloaded to log each packet and the player's state every tick. Recordings aren't in git. Replays run without the npc and shop shortcuts, which `skip` and `shops` compare with the stock code. Run all of them after updating rs-sdk: `processCleanup` in `rl/world.ts` copies engine logic and has to follow it.

## Training

```sh
python3.13 -m venv rl/.venv && rl/.venv/bin/pip install torch numpy
rl/.venv/bin/python rl/train.py rl/out/<name> --hours 3       # add --resume to go on from rl/out/<name>/latest.pt
rl/.venv/bin/python rl/evaluate.py rl/out/<name>/net.pt        # from new accounts, nothing but the network
```

`train.py` runs five game processes for PPO (`worker.ts`, driven through `game.py`), two random explorers and one process that replays saved runs, all at lower priority, with the network update on the Mac's GPU. It uses about 6 GB. Every update adds a line to `log.jsonl`. The reward is XP in the skill it is told to train, divided by its own best XP per tick so far, plus a small bonus for seeing or trying something new. Phase 2 in the plan says what it learned and what is left.

# Training on Vast.ai

The game runs on the CPU and the network on the GPU, so the machine needs both. Rent an RTX 4090 with at least 16 CPU threads, a reliability score of 0.97 or more and a recent CPU (each game process uses one core). Use a PyTorch image with SSH access, and 60 GB of disk. In December 2026 these cost $0.25 to $0.37 an hour.

## Set up

From this worktree on your own computer, with the SSH host and port Vast shows for the instance:

```sh
rl/vast/push.sh root@<host> <port>
```

This copies `rl/`, `docs/` and the parts of `rs-sdk/server` the engine needs (about 170 MB the first time, only changes after that) and runs `setup.sh` on the machine. `setup.sh` installs Bun 1.2.5, the engine's packages and PyTorch, and then checks that a game starts. No git credentials go on the machine; `rl/VERSION` records which commit was copied. Run `push.sh` again after changing code: runs in `rl/out` on the machine are left alone.

## Start a run

On the machine (`ssh -p <port> root@<host>`, then `cd rs-speedrun`):

```sh
rl/vast/start.sh run13 --cap 25                     # new run, or goes on from rl/out/run13/latest.pt
rl/vast/start.sh run13 --cap 25 -- --hours 12       # options after -- go to train.py
```

`start.sh` starts four things in the background, so closing SSH does not stop them:

- `guard.ts`, the spending cap.
- The dashboard.
- `evaluator.py`, which tests the network every 20 minutes (`--every` to change).
- The trainer, under `supervise.sh`. The supervisor restarts it from its last save if it crashes, at most 3 times an hour, and adds an alert each time.

Logs go to `rl/out/run13/train.log` and `evaluator.log`, and `rl/out/_machine/guard.log`. To stop a run cleanly, with a final save, use `rl/vast/stop.sh run13`. Add `--all` to also stop the guard and the dashboard.

To start from a network trained on the Mac, copy its `latest.pt` into `rl/out/<name>/` on the machine before `start.sh`.

## Dashboard

```sh
ssh -p <port> -L 7800:localhost:7800 root@<host>
```

Then open http://localhost:7800. It only listens on the machine itself, so the tunnel is the way in.

## Spending cap

`guard.ts` gets the hourly price and start time of the instance from Vast's API, using the key Vast puts in every container (`CONTAINER_API_KEY` and `CONTAINER_ID`). Spend is that price times the hours since the instance started, so it counts time before training began as well. If the key is missing, pass `--rate <dollars per hour>` and give an instance key as `VAST_API_KEY` and `VAST_INSTANCE_ID`.

- At 80% of the cap it adds a warning.
- At 100% it writes `rl/out/_machine/STOP`, so nothing restarts. It then sends SIGTERM to every trainer and evaluator and waits up to 3 minutes for them to save. Finally it stops the instance through Vast's API.

A stopped instance keeps its disk and results, and Vast still charges for that storage. Copy the results home and destroy the instance from Vast's console when you are done. To raise the cap, stop the guard (`stop.sh <run> --all`) and run `start.sh` again with the new `--cap`. Spend still counts from when the instance started.

The stop call has not yet been tried on a real instance. On the first machine, check it once with a cap the machine has already passed, for example `bun rl/vast/guard.ts --cap 0.01`. The instance should stop within a few seconds. Start it again from the console.

## Get results home

From your own computer:

```sh
rl/vast/pull.sh root@<host> <port> run13      # or no run name for every run
```

The dashboard also links each run's `net-best.pt`, `net.pt`, `latest.pt` and logs for download.

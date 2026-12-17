# RS speedrun

A local web app for RuneScape speedruns on [rs-sdk](https://github.com/MaxBittker/rs-sdk). Each run gets its own engine and gateway on a fresh world, one account, one client and an optional script, and stops itself on the tick the account maxes.

```sh
bun server.ts      # then open http://localhost:7790
```

## Setup

rs-speedrun drives an rs-sdk checkout; it doesn't include the game. By default it uses `~/business/rs-sdk`. Set `RS_SDK_DIR` to use another one, and `RS_SPEEDRUN_PORT` to move the app off 7790.

That checkout needs:

- The engine changes in `patches/rs-sdk-engine.patch` (pause, run status, stop at total level, no audio). Apply them with `git -C <rs-sdk> am patches/rs-sdk-engine.patch`.
- `bun install` in `server/engine`, `server/gateway` and `server/webclient`.
- A built engine cache (start the engine once: `cd server/engine && bun run start`) and a built browser client (`cd server/webclient && bun run build`).

The app checks all of this at startup and says what's missing.

## What a run is

Starting a run named `maxrun7`:

1. Picks the first free block of four ports from 18000 up (web, management, game, gateway; the next run gets 18010).
2. Builds `runs/maxrun7/engine/` (in this repo, gitignored) with empty player saves and sqlite, and symlinks to rs-sdk's cache (`data/pack`), config, maps and browser client bundle. The engine settings come from rs-sdk's `server/engine/.env` and `data/config/world.json`, the same as its shared local server, except the tick rate if you set one.
3. Writes `<rs-sdk>/bots/maxrun7/bot.env` pointing at that engine and gateway with a random password, so `bun sdk/cli.ts maxrun7` and scripts work as usual.
4. Starts the headless lite runner, which plays for the whole run. If you picked the browser client, it also opens the watch page in your default browser.
5. If you gave a script, runs it in the rs-sdk folder once the player is in game, with the run's bot.env loaded into its environment (`BOT_USERNAME`, `PASSWORD`, `GATEWAY_URL`, plus `RUN_ID`, `RUN_DIR`, `RS_SPEEDRUN_URL` for calling back into the app, and `CHECKPOINT` on runs started from one). The script's exit code shows in the run's manager log.

The pages copy the 2004 RuneScape website (the rs-sdk hiscores page and the Lost City title page). Shared styles are in `rs.css`; the images (skill icons, stone textures, the hiscores frame) are served from rs-sdk's `server/engine/public/img` at `/img/`, so this repo doesn't carry copies.

Every process is detached and logs to `runs/<name>/*.log`, so restarting the manager doesn't touch running runs. `run.json` in each folder is how it finds them again.

## Ticks

World tick is the engine's tick counter. Since each run has its own server, that's ticks since the server started. Player ticks is the player's own playtime counter: ticks spent logged in, which starts a few dozen ticks after the world tick.

## Stopping at max

Each run has a stop target, by default 1,881 (99 in all 19 stats). At the end of every tick the engine adds up the player's base levels, and on the tick the total reaches the target it writes `runs/<name>/engine/finished.json` (world tick, player ticks, total level), saves the player and shuts down. The manager then stops the gateway, client and script and marks the run finished, labelled "maxed" at 1,881 or "hit target" below that. Set a lower number in the "Stop at total" field to test a script, or 0 to never stop.

The ticks in `finished.json` are the tick the level was reached. Shutting down takes a few more ticks, and those aren't counted.

## Stopping when idle

A run also stops if the player goes 1,000 ticks without doing anything. The engine counts a tick as active when it handles one of the player's action packets (walking, clicking an npc, loc, object or item, an interface button, a dialog, chat) or the player gains XP, so a bot that clicks a rock once and mines for a while stays active. The headless client's keepalive doesn't count, and neither does anything a watching browser sends. The count starts when the player logs in and stands still while the run is paused.

When it runs out, the engine writes `finished.json` with `"reason": "idle"` and `idleTicks`, saves the player and shuts down, the same way as the stop at max. The run list shows the run as "stopped idle" with a note saying the player was logged out for idling. A watch page that is open puts "Logged out for idling too long" over the login screen the client falls back to. On the hiscores it ranks like any unfinished run, by total level, and never counts as maxed or as hitting its target.

Set another number in the "Stop if idle (ticks)" field, or 0 to never stop. Runs started before this have no idle stop.

## Audio

Runs have no sound. At high tick rates the browser played music, jingles and sound effects out of step with the game, so every run's engine starts with `DISABLE_AUDIO=true` and sends none of them, and the watch page loads the client with `audio=0`, which also stops the title song the client starts on its own.

## Hiscores

`http://localhost:7790/hiscores` lists every run with its account, total level, player ticks and world tick, live for running runs. Maxed runs come first, fewest player ticks wins. The rest rank by total level, then ticks. Results are kept in `runs/hiscores.json` when a run ends, so removing a run doesn't remove its hiscore.

## Clients

The headless client always plays. Watch (or clicking a headless row) opens the watch page in your default browser, where the game only watches. Close disconnects that page's game client (the app can't close a tab, so the page shows "Viewer closed" with a Watch again button), and closing the tab does the same. The app follows the engine's count of attached viewers rather than a browser process, so a watch page opened by hand or reloaded also shows the run as watched. Neither touches the headless client or the script, so switching costs no ticks: the bot acts on every tick while a browser attaches, watches and leaves. Clicking the game or pressing a key dims it grey for 2.5 seconds with a "View only" label; the dim layer also keeps clicks and keys from reaching the client.

This works because the engine runs with `BROWSER_VIEW_ONLY=true`. A browser login for a player already in the world attaches as a second client of that player. It gets every packet the headless client gets (each encoded with its own cipher), and the engine discards whatever it sends, so it can't move, click or log the player out. When it attaches, the engine sends it the map that is already loaded and the player's varps, stats, tabs, open interfaces, inventories and so on. Player info, npc info and zone updates are encoded separately for each socket, so the browser starts from an empty scene and fills it on its first tick while the headless client's stream carries on as if nothing happened: no npc disappears, nothing is placed again, and the bot sees exactly what it would have seen without a viewer. Game state doesn't change either: no interface closes, no script or timer runs, movement is untouched, and a viewer never counts as an npc observer, so it can't wake npc hunting. The engine also refuses the browser's `/gateway` connection, because the gateway allows one client per bot and would ask the headless client to disconnect. A browser that tries to watch while the headless client is offline gets "could not complete login".

Older takeover runs, where the browser plays, still open a Chrome window of their own: it runs with background throttling off and the app watches its processes to know when it closes.

The browser itself costs wall-clock time on a busy machine. At 20 ms ticks the engine uses most of a core, and while the browser loads the client (about 3 seconds) and renders, the world can drop from 50 to 20 to 40 ticks a second for a moment. Those ticks are slower, not lost: tick counts and the bot's actions per tick are unchanged.

Runs started before this (maxrun7 and older) have no view-only support in their engine, so Watch there still hands the session to the browser by takeover. That costs a few seconds of ticks with no script control.

The watch page is `http://localhost:7790/watch/<name>`: the game client in a frame, with a stats panel beside it that updates every 0.6s. It shows player ticks, world tick and ticks/s, total level against 1,881 with the XP left to max, and each skill's level (with any boost or drain), XP and progress to 99. XP uses rs-sdk's faster curve, where 99 is 998,458 XP. Per-skill stats need the engine's `/run/status` from patch 2 in `patches/rs-sdk-engine.patch`; runs on an older engine show the totals only.

## Pause

Pause stops the world at the current tick: no game logic runs and both counters stay put. The engine sends each client one packet a second so neither drops the connection (the browser gives up after 15s of silence, headless after about 60s). The run's script is suspended with SIGSTOP and continued on resume.

Two limits:

- Watch needs a login, and logins only complete while the world ticks, so resume before opening a browser. A browser that is already watching stays connected through a pause, and Close works while paused.
- Scripts that wait with wall-clock timeouts (most `bot.*` methods take one) see all the paused time pass at once on resume, so a call that was mid-wait when you paused can time out.

## Checkpoints

A checkpoint is the player's save at one moment plus the bot's step state, so a later run can start there instead of replaying everything before it. Practising one step from a checkpoint takes as long as that step, not the hours of run in front of it.

A script makes one with `POST /api/runs/<run>/checkpoint` and a JSON body `{"label": "<step>"}`; any other fields are kept in the checkpoint as `extra`. The app asks the engine for the save (`GET /run/snapshot` on the management port, taken between two ticks, nothing written to the run's own save folder), copies the step state from `<rs-sdk>/bots/<run>/run` (every file there except `*.log`, `*.jsonl` and `status.json`: `.stepdone` markers, `rmquest.json` and the like) and writes both to `checkpoints/<run>/<label>/`. A label the run already used gets `.2`, `.3` and so on, so a step retried after a supervisor restart doesn't replace its first checkpoint. Checkpoints outlive their run; delete the folder to drop one. `GET /api/checkpoints` lists them.

The maxkit supervisor makes one before every step's first try when it runs under the app (it sees `RUN_ID` and `RS_SPEEDRUN_URL`), except under `--only`.

To start from one, pick it under "Start from" (or pass `"checkpoint": "<run>/<label>"` to `POST /api/runs`). The new account loads that save on first login and gets a copy of the step state, and the run:

- keeps the source run's tick rate unless you set one,
- stops itself when its script exits ("Stopped: script exited (code 0)"),
- stays off the hiscores, since it started part way through.

With maxkit, set the script to `<mine99 worktree>/bots/maxkit/speedrun.sh`. On a checkpoint run it replays that checkpoint's step (`supervisor.ts --only <step>`) and exits, and the step's ticks are in `bots/<run>/run/steps.jsonl`. On a new account it runs the whole plan.

What a checkpoint doesn't carry is world state: shop stock and prices, ground items and NPC positions start fresh. A step that buys from a shop the run already drained (Aubury's runes, Lowe's arrows) is cheaper from a checkpoint than in a full run.

"Stop after (ticks)" stops any run at that world tick, which on a checkpoint run counts from the restore. The manager checks once a second, so a run can go up to about 50 ticks past the limit at 20 ms ticks.

## Replay batches

A batch starts one checkpoint N times for each script variant and reports how long the replays took, so two versions of a step script can be compared on the same starting point.

```sh
bun replay.ts maxrun12/rc_earth -n 5                       # maxkit's speedrun.sh, 5 replays
bun replay.ts maxrun12/rc_earth -n 5 \
    --variant old=<kit A>/speedrun.sh --variant new=<kit B>/speedrun.sh
bun replay.ts --show <batch id>        # bun replay.ts --cancel <batch id>
```

Options: `--parallel` (replays at once, default 2), `--limit` (stop each replay at this world tick and count it as failed), `--idle` (the idle stop, default 1,000 ticks), `--no-wait`, `--json`. The same is `POST /api/batches` with `{ checkpoint, script | variants: [{ label, script }], n, parallel, stopAfterTicks, idleStopTicks }`; `GET /api/batches[/<id>]` and `POST /api/batches/<id>/cancel`. The runs page lists batches under "Replay batches".

Replays are queued in turns (a1, b1, a2, b2, ...) so the variants share the machine's load. Each is an ordinary checkpoint run named `r<batch><variant><n>`. When it stops, the batch keeps its manager and script logs, its `bots/<run>/run` folder and its result in `batches/<id>/<run>/`, then removes the run. `batch.json` holds all of it, so restarting the manager doesn't lose a batch.

A replay's result is what its script wrote to `$RESULT_FILE` (JSON), when it wrote one. Its `ok` and `ticks` decide the replay's; without them a replay is ok if the script exited 0, and its ticks are the player ticks from the restore to the stop. maxkit's `speedrun.sh` writes `stepresult.ts`'s output: the step's run ticks from its first start to its last end (retries included), attempts, stalls and the end levels.

The summary gives each variant's ok count and the median, mean, min, max and standard deviation of the ok replays' ticks, and every variant's median against the first. Short steps are noisy: identical code replayed the coins step in 55 to 103 ticks, a 39% gap between two medians of 3. Use more replays than you think, and longer steps where the noise averages out.

A copy of maxkit used as a variant has to sit two folders below an rs-sdk checkout (`bots/<copy>/`) so its `../../sdk` imports resolve; `speedrun.sh` and the supervisor run every script from their own folder.

## Findings and alerts

`findings.ts` reads a maxkit run folder (`samples.jsonl`, `steps.jsonl`, `decisions.jsonl`) and lists where the run lost ticks, each with an estimate, ranked:

- `halt`, `death`, `overrun`: the supervisor gave up on a step, the player died, or the step still running is past 1.5 times its usual length. These are always alerted.
- `fail`, `stall`: a try failed or stalled and the supervisor retried it.
- `slow_step`: a finished step took 12% and 300 ticks or more over the median of the reference runs (by default the three most recent earlier runs that got through the plan; `--ref` picks others, `--ref none` skips it).
- `idle`: no XP, movement, animation, inventory or dialog change, grouped by step, spot and the decision before it. Waiting on a gold rock to respawn shows up here.
- `stuck`: 100 ticks or more with no XP or inventory change while moving inside an 8-tile box. The Al Kharid toll gate looked like this.
- `slow_walk`: raw walks (`raw_walk` decisions) that took far longer than their path, grouped by target.
- `detour`: a route that always covers much more ground than start to end. `reroute` and `slow_trip`: single trips slower than the same route's fast quartile, either walking farther (a misclick on the wrong side of a wall) or the same distance (a pause at a door, run energy).
- `fail_burst`: the same failure over and over in one step (`alch_fail`, `wc_notree`, `pickpocket_result` "fail: stunned").

```sh
bun findings.ts ~/business/rs-sdk/bots/maxrun15/run            # ranked list, writes findings.json there
bun findings.ts <run dir> --json --no-write
bun findings.ts <run dir> --watch --notify                     # for runs outside the app (public server)
```

The manager does this by itself for every run with a script that didn't start from a checkpoint: about once a minute while it plays and once when it ends. The runs page shows each run's estimated ticks lost and its top finding under the state, with a "findings" tab in the run's detail pane. `GET /api/findings` has the summaries and `GET /api/runs/<name>/findings[?format=text]` the full report.

Alerts go to `runs/alerts.jsonl`, one JSON object per line:

- each new finding that is high severity or estimated at 1,000 ticks or more (`FINDINGS_NOTIFY_TICKS`), once per finding;
- each finished step with its ticks and the reference median (`"kind": "step_done"`, severity `info`);
- the run ending: finished (and whether it beat the best maxed run), stopped, errored or logged out idle, with its biggest loss.

Problems and run ends also raise a macOS notification. `FINDINGS_NOTIFY=0` turns notifications off; `FINDINGS_NOTIFY_STEPS=1` adds one per finished step. To follow a run from a Claude session without polling, Monitor `tail -n0 -F runs/alerts.jsonl`. Runs that had already ended when the watcher first saw them are recorded without alerts (`runs/<name>/alerts-sent.json`).

## Stop and remove

Stop shuts the engine down the normal way (it saves the player) and kills the rest. The row stays with its final ticks. Remove deletes `runs/<name>/` and the `<rs-sdk>/bots/<name>/bot.env` the manager wrote. Anything else a script saved in that folder stays.

## Engine changes this relies on

All in `patches/rs-sdk-engine.patch`:

- `World.paused` and the paused cycle in `server/engine/src/engine/World.ts`.
- `STOP_AT_TOTAL_LEVEL` (`max` or a number; unset means off, so the shared server never stops itself) and `World.checkStopAtTotalLevel`, which runs at the end of every tick.
- `IDLE_STOP_TICKS` (unset or 0 means off), `Player.lastActiveTick` (set by user-event packets in `NetworkPlayer.read` and by `Player.addXp`) and `World.checkIdleStop`, which runs after the total level check.
- `GET /run/status` (tick, pause, players, stop target, idle limit, finish result), `POST /run/pause` and `POST /run/resume` on the management port (`server/engine/src/web/index.ts`).
- `GET /run/snapshot?username=<name>` on the management port: the player's save (base64) between two ticks, with the save profile, tick, playtime, total level and position. Checkpoints use it.
- The engine's `/gateway` proxy honours `AGENT_PORT` instead of always using 7780 (`server/engine/src/web/websocket.ts`).
- `BROWSER_VIEW_ONLY`: browser sockets (the ones that send an `Origin` header) become view-only clients (`NetworkPlayer.attachViewer`, `Player.writeClientState`, the view-only branch at the top of `World.processLogins`), and `/gateway` refuses connections. Each viewer has its own rsbuf build (`rsbuf.ViewBuild`) and loaded-zone set, so `updatePlayers`, `updateNpcs` and `updateZones` encode per socket. `/run/status` reports each player's `viewers`.
- `DISABLE_AUDIO`: `Player.playSong`, `Player.playJingle` and the `sound_synth` command send nothing. In the browser client (`server/webclient/src/client/Client.ts`), `?audio=0` skips the title song and ignores song, jingle and sound packets.

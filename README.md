# RS speedrun

A local web app for RuneScape speedruns on [rs-sdk](https://github.com/MaxBittker/rs-sdk). Each run gets its own engine and gateway on a fresh world, one account, one client and an optional script, and stops itself on the tick the account maxes.

```sh
bun server.ts      # then open http://localhost:7790
```

## Setup

rs-speedrun drives an rs-sdk checkout; it doesn't include the game. By default it uses `~/business/rs-sdk`. Set `RS_SDK_DIR` to use another one, and `RS_SPEEDRUN_PORT` to move the app off 7790.

That checkout needs:

- The engine changes in `patches/rs-sdk-engine.patch` (pause, run status, stop at total level). Apply them with `git -C <rs-sdk> am patches/rs-sdk-engine.patch`.
- `bun install` in `server/engine`, `server/gateway` and `server/webclient`.
- A built engine cache (start the engine once: `cd server/engine && bun run start`) and a built browser client (`cd server/webclient && bun run build`).

The app checks all of this at startup and says what's missing.

## What a run is

Starting a run named `maxrun7`:

1. Picks the first free block of four ports from 18000 up (web, management, game, gateway; the next run gets 18010).
2. Builds `runs/maxrun7/engine/` (in this repo, gitignored) with empty player saves and sqlite, and symlinks to rs-sdk's cache (`data/pack`), config, maps and browser client bundle. The engine settings come from rs-sdk's `server/engine/.env` and `data/config/world.json`, the same as its shared local server, except the tick rate if you set one.
3. Writes `<rs-sdk>/bots/maxrun7/bot.env` pointing at that engine and gateway with a random password, so `bun sdk/cli.ts maxrun7` and scripts work as usual.
4. Starts the client: the headless lite runner, or a dedicated Chrome window with background throttling off.
5. If you gave a script, runs it in the rs-sdk folder once the player is in game, with the run's bot.env loaded into its environment (`BOT_USERNAME`, `PASSWORD`, `GATEWAY_URL`, plus `RUN_ID` and `RUN_DIR`).

The pages copy the 2004 RuneScape website (the rs-sdk hiscores page and the Lost City title page). Shared styles are in `rs.css`; the images (skill icons, stone textures, the hiscores frame) are served from rs-sdk's `server/engine/public/img` at `/img/`, so this repo doesn't carry copies.

Every process is detached and logs to `runs/<name>/*.log`, so restarting the manager doesn't touch running runs. `run.json` in each folder is how it finds them again.

## Ticks

World tick is the engine's tick counter. Since each run has its own server, that's ticks since the server started. Player ticks is the player's own playtime counter: ticks spent logged in, which starts a few dozen ticks after the world tick.

## Stopping at max

Each run has a stop target, by default 1,881 (99 in all 19 stats). At the end of every tick the engine adds up the player's base levels, and on the tick the total reaches the target it writes `runs/<name>/engine/finished.json` (world tick, player ticks, total level), saves the player and shuts down. The manager then stops the gateway, client and script and marks the run finished, labelled "maxed" at 1,881 or "hit target" below that. Set a lower number in the "Stop at total" field to test a script, or 0 to never stop.

The ticks in `finished.json` are the tick the level was reached. Shutting down takes a few more ticks, and those aren't counted.

## Hiscores

`http://localhost:7790/hiscores` lists every run with its account, total level, player ticks and world tick, live for running runs. Maxed runs come first, fewest player ticks wins. The rest rank by total level, then ticks. Results are kept in `runs/hiscores.json` when a run ends, so removing a run doesn't remove its hiscore.

## Clients

Watch (or clicking a headless row) opens the run in Chrome. The browser logs in over the top of the headless client using the engine's session takeover, so the player never leaves the world: no logout, no save and reload, and timers, queues or combat in progress carry on. The headless client gets sent to the title screen and exits. Headless does the reverse and closes the Chrome window. Closing the Chrome window yourself also hands the run back to headless.

The Chrome window opens `http://localhost:7790/watch/<name>`: the game client in a frame, with a stats panel beside it that updates every 0.6s. It shows player ticks, world tick and ticks/s, total level against 1,881 with the XP left to max, and each skill's level (with any boost or drain), XP and progress to 99. XP uses rs-sdk's faster curve, where 99 is 998,458 XP. Per-skill stats need the engine's `/run/status` from patch 2 in `patches/rs-sdk-engine.patch`; runs on an older engine show the totals only.

Keep the Chrome window visible while watching. The browser client only finishes forced moves (agility pipes, some gates) while it renders.

## Pause

Pause stops the world at the current tick: no game logic runs and both counters stay put. The engine sends each client one packet a second so neither drops the connection (the browser gives up after 15s of silence, headless after about 60s). The run's script is suspended with SIGSTOP and continued on resume.

Two limits:

- Client switches need a login, and logins only complete while the world ticks, so resume before switching.
- Scripts that wait with wall-clock timeouts (most `bot.*` methods take one) see all the paused time pass at once on resume, so a call that was mid-wait when you paused can time out.

## Stop and remove

Stop shuts the engine down the normal way (it saves the player) and kills the rest. The row stays with its final ticks. Remove deletes `runs/<name>/` and the `<rs-sdk>/bots/<name>/bot.env` the manager wrote. Anything else a script saved in that folder stays.

## Engine changes this relies on

All in `patches/rs-sdk-engine.patch`:

- `World.paused` and the paused cycle in `server/engine/src/engine/World.ts`.
- `STOP_AT_TOTAL_LEVEL` (`max` or a number; unset means off, so the shared server never stops itself) and `World.checkStopAtTotalLevel`, which runs at the end of every tick.
- `GET /run/status` (tick, pause, players, stop target, finish result), `POST /run/pause` and `POST /run/resume` on the management port (`server/engine/src/web/index.ts`).
- The engine's `/gateway` proxy honours `AGENT_PORT` instead of always using 7780 (`server/engine/src/web/websocket.ts`). The browser client reaches its gateway through that proxy.

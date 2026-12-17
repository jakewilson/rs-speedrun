# rs-speedrun

A manager on http://localhost:7790 that runs single-player max runs, each on its own fresh rs-sdk engine. Goal: max in the fewest game ticks. It drives `~/business/rs-sdk` (`RS_SDK_DIR`) and runs maxkit scripts from `~/business/rs-sdk/.claude/worktrees/mine99/bots/maxkit`. README.md is the reference for runs, checkpoints, replay batches, findings and the engine patch.

- `server.ts` routes; `runs.ts` run lifecycle, checkpoints, hiscores; `batches.ts` + `replay.ts` replay batches; `findings.ts` + `findingswatch.ts` lost-tick findings and alerts. The pages are `index.html`, `watch.html`, `hiscores.html` and `player.html`.
- Run data is gitignored: `runs/<name>/` (manager side) and `~/business/rs-sdk/bots/<name>/run/` (samples, steps and decisions logs written by maxkit).

## Git and deploy

- Work in a worktree branch. Push branches to origin; ask before pushing main.
- "Deploy" means `git merge --ff-only <branch>` in the main checkout. Page edits go live on reload. Changes to `server.ts`, `runs.ts`, `batches.ts`, `findings*.ts` need a manager restart: kill the bun pid listening on 7790, then from the main checkout `nohup bun server.ts >> runs/app.log 2>&1 < /dev/null & disown`, and curl the page to confirm. Runs and batches survive the restart.
- Engine changes go in `~/business/rs-sdk` on the local fork only (never upstream MaxBittker), and are exported to `patches/rs-sdk-engine.patch`.

## Runs and processes

- Never stop, pause or restart a run you didn't start (timed runs `maxrunN`, `maxironN`, another session's batch) without asking. Leave the shared server on :8888 alone.
- Run long runs headless. Watch opens a view-only viewer in the default browser (Firefox) and costs no ticks.
- Keep at most 4 engines running on this 8-core Mac (a timed run counts). Each one takes about 90% of a core.
- Stop every process you start (engines, gateways, lite clients, scripts, replay or test managers) and check `ps` when done. A Stop hook lists your leftovers. Add a substring to `runs/keep-processes` for anything that should keep running.
- Don't poll a live run with sleeps. Monitor `tail -n0 -F runs/alerts.jsonl` (halts, big losses, finished steps, run end) and read `bun findings.ts <bot run dir>` when something comes in.

## maxkit scripts

- Change scripts through the `speedrun-optimize` skill: candidate kit (`kit.sh new`), A/B replay batch, `kit.sh promote` only on a win beyond noise. Never edit the live kit directly while a timed run uses it. Read maxkit's PLAN.md before changing a step.
- Waits are in ticks, never seconds, with the smallest budget that guarantees the effect: `sdk.waitForTicks(n)`, or `sdk.waitForCondition` with a tick bound in the predicate. A hook blocks wall-clock waits in kit files and `kit.sh promote` refuses them. Process plumbing marks its line `// wall-clock ok`.
- Near 99, gather exactly what reaching 99 needs.

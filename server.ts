// rs-speedrun: start, pause, stop and watch single-player runs, each on its
// own fresh engine. Usage: bun server.ts  (then open http://localhost:7790)

import fs from 'node:fs';
import path from 'node:path';

import { type CreateOptions, APP_PORT, RS_SDK, createCheckpoint, createRun, listCheckpoints, liveStatus, watchInfo, hiscorePlayer, listHiscores, listRuns, loadRuns, pauseRun, readLog, removeRun, resumeRun, startWatchdog, stopRun, switchToBrowser, switchToHeadless } from './runs';
import { type CreateBatchOptions, cancelBatch, createBatch, getBatch, listBatches, loadBatches, startBatchScheduler } from './batches';
import { findingsFor, findingsSummaries, startFindingsWatcher } from './findingswatch';

const PORT = APP_PORT;

// fail early with a useful message instead of halfway through a run
const required: [string, string][] = [
    ['server/engine/src/app.ts', 'not an rs-sdk checkout; set RS_SDK_DIR'],
    ['server/engine/data/pack/server/script.dat', 'the engine cache is not built; start the rs-sdk engine once (cd server/engine && bun run start)'],
    ['server/webclient/out/bot/client.js', 'the browser client is not built; run cd server/webclient && bun run build'],
    ['server/engine/node_modules', 'engine dependencies missing; run bun install in server/engine']
];
for (const [file, problem] of required) {
    if (!fs.existsSync(path.join(RS_SDK, file))) {
        console.error(`rs-speedrun: ${RS_SDK}: ${problem}`);
        process.exit(1);
    }
}
const engineEnvSource = fs.readFileSync(path.join(RS_SDK, 'server/engine/src/util/Environment.ts'), 'utf8');
const missing = ['STOP_AT_TOTAL_LEVEL', 'BROWSER_VIEW_ONLY', 'IDLE_STOP_TICKS', 'DISABLE_AUDIO'].filter(name => !engineEnvSource.includes(name));
if (missing.length > 0) {
    console.error(`rs-speedrun: ${RS_SDK} is missing engine changes (${missing.join(', ')}); apply the commits it lacks from ${path.join(import.meta.dir, 'patches/rs-sdk-engine.patch')} with git -C ${RS_SDK} am`);
    process.exit(1);
}

loadRuns();
startWatchdog();
loadBatches();
startBatchScheduler();
startFindingsWatcher();

const actions: Record<string, (id: string) => Promise<unknown>> = {
    pause: pauseRun,
    resume: resumeRun,
    stop: stopRun,
    browser: switchToBrowser,
    headless: id => switchToHeadless(id),
    remove: removeRun
};

function fail(err: unknown, status = 400) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
}

Bun.serve({
    port: PORT,
    hostname: '127.0.0.1',
    idleTimeout: 120, // client switches wait up to 90s for the takeover
    routes: {
        '/': () => new Response(Bun.file(path.join(import.meta.dir, 'index.html'))),
        '/hiscores': () => new Response(Bun.file(path.join(import.meta.dir, 'hiscores.html'))),
        '/api/hiscores': () => Response.json(listHiscores().map(({ stats, ...e }) => e)),
        '/hiscores/player/:name': () => new Response(Bun.file(path.join(import.meta.dir, 'player.html'))),
        // ?run=<createdAt> picks one run of a reused account name
        '/api/hiscores/player/:name': req => {
            const run = new URL(req.url).searchParams.get('run');
            const player = hiscorePlayer(decodeURIComponent(req.params.name), run ? Number(run) : undefined);
            return player ? Response.json(player) : fail('no hiscore for that name', 404);
        },
        '/rs.css': () => new Response(Bun.file(path.join(import.meta.dir, 'rs.css'))),
        // RS website images (skill icons, stone textures, hiscores frame) straight from rs-sdk
        '/img/*': req => {
            const imgDir = path.join(RS_SDK, 'server/engine/public/img');
            const file = path.resolve(imgDir, decodeURIComponent(new URL(req.url).pathname.slice('/img/'.length)));
            if (!file.startsWith(imgDir + path.sep) || !fs.existsSync(file)) return new Response('not found', { status: 404 });
            return new Response(Bun.file(file), { headers: { 'Cache-Control': 'max-age=3600' } });
        },
        '/watch/:id': () => new Response(Bun.file(path.join(import.meta.dir, 'watch.html'))),
        '/api/runs/:id/watch': req => {
            try {
                return Response.json(watchInfo(req.params.id));
            } catch (err) {
                return fail(err, 404);
            }
        },
        // where a run lost ticks (findings.ts): a short summary per run, and the full report for one
        '/api/findings': () => Response.json(findingsSummaries()),
        '/api/runs/:id/findings': async req => {
            try {
                const text = new URL(req.url).searchParams.get('format') === 'text';
                const r = await findingsFor(req.params.id, text ? 'text' : 'json');
                return typeof r === 'string' ? new Response(r, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }) : Response.json(r);
            } catch (err) {
                return fail(err, 404);
            }
        },
        '/api/runs/:id/status': async req => {
            try {
                return Response.json(await liveStatus(req.params.id));
            } catch (err) {
                return fail(err, 404);
            }
        },
        '/api/runs': {
            GET: () => Response.json(listRuns()),
            POST: async req => {
                try {
                    const body = (await req.json()) as CreateOptions;
                    const run = await createRun(body);
                    return Response.json({ id: run.id, ports: run.ports });
                } catch (err) {
                    return fail(err);
                }
            }
        },
        // body: { label, ...anything else to keep in the checkpoint's extra }
        '/api/runs/:id/checkpoint': {
            POST: async req => {
                try {
                    const { label, ...extra } = (await req.json().catch(() => ({}))) as { label?: string } & Record<string, unknown>;
                    return Response.json(await createCheckpoint(req.params.id, String(label ?? ''), extra));
                } catch (err) {
                    return fail(err);
                }
            }
        },
        '/api/checkpoints': () => Response.json(listCheckpoints()),
        // replay batches: { checkpoint, script | variants: [{ label, script }], n, parallel, stopAfterTicks, idleStopTicks }
        '/api/batches': {
            GET: () => Response.json(listBatches()),
            POST: async req => {
                try {
                    return Response.json(createBatch((await req.json()) as CreateBatchOptions));
                } catch (err) {
                    return fail(err);
                }
            }
        },
        '/api/batches/:id': req => {
            try {
                return Response.json(getBatch(req.params.id));
            } catch (err) {
                return fail(err, 404);
            }
        },
        '/api/batches/:id/cancel': {
            POST: req => {
                try {
                    return Response.json(cancelBatch(req.params.id));
                } catch (err) {
                    return fail(err, 404);
                }
            }
        },
        '/api/runs/:id/log/:name': req => {
            try {
                return new Response(readLog(req.params.id, req.params.name), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
            } catch (err) {
                return fail(err, 404);
            }
        },
        '/api/runs/:id/:action': {
            POST: async req => {
                const action = actions[req.params.action];
                if (!action) return fail('unknown action', 404);
                try {
                    await action(req.params.id);
                    return Response.json({ ok: true });
                } catch (err) {
                    return fail(err);
                }
            }
        }
    },
    fetch: () => new Response('not found', { status: 404 })
});

console.log(`rs-speedrun on http://localhost:${PORT} (rs-sdk: ${RS_SDK})`);

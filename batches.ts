// Replay batches: start one checkpoint N times for each script variant and compare how
// long the replays took. A variant is a label and a run script (for maxkit, a speedrun.sh
// from a copy of the kit). Replays are queued in turns (a1, b1, a2, b2, ...) so machine
// load falls on every variant alike, and at most `parallel` run at once.
//
// Each replay is an ordinary run started from the checkpoint, so it stops when its script
// exits. When it has stopped, the batch reads its result, moves its logs and step state to
// batches/<id>/<run>/ and removes the run. batch.json holds everything, so a manager restart
// carries on where it was.

import fs from 'node:fs';
import path from 'node:path';

import { botRunDir, createRun, getRun, readCheckpoint, removeRun, runLogPath, scriptResultPath, stopRun, type Run } from './runs';

export const BATCHES_DIR = path.join(import.meta.dir, 'batches');

export interface BatchVariant {
    label: string;
    script: string;
}

export type ReplayState = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export interface Replay {
    run: string; // the run's (and account's) name
    variant: string;
    index: number; // 1..n within its variant
    state: ReplayState;
    startedAt?: number;
    endedAt?: number;
    exitCode?: number | null;
    stopReason?: string;
    playerTicks?: number; // player ticks from the restore to the stop
    worldTicks?: number;
    totalLevel?: number;
    // the script's own result (RESULT_FILE), when it wrote one: maxkit's has ok, ticks,
    // attempts, stalls and the end levels
    result?: Record<string, unknown> | null;
    ok?: boolean; // result.ok when given, else the script exited 0
    ticks?: number | null; // result.ticks when given, else playerTicks
    error?: string;
}

export interface Batch {
    id: string;
    createdAt: number;
    finishedAt?: number;
    checkpoint: string;
    n: number;
    parallel: number;
    stopAfterTicks?: number;
    idleStopTicks?: number;
    variants: BatchVariant[];
    replays: Replay[];
    state: 'running' | 'cancelling' | 'done' | 'cancelled';
}

export interface VariantSummary {
    label: string;
    script: string;
    replays: number;
    finished: number;
    ok: number;
    ticks: number[]; // of the ok replays, in replay order
    median: number | null;
    mean: number | null;
    min: number | null;
    max: number | null;
    sd: number | null;
    // against the first variant's median: negative is faster
    vsFirst?: { ticks: number; pct: number } | null;
}

const batches = new Map<string, Batch>();
const batchDir = (id: string) => path.join(BATCHES_DIR, id);

function save(batch: Batch) {
    fs.mkdirSync(batchDir(batch.id), { recursive: true });
    fs.writeFileSync(path.join(batchDir(batch.id), 'batch.json'), JSON.stringify(batch, null, 2));
}

export function loadBatches() {
    fs.mkdirSync(BATCHES_DIR, { recursive: true });
    for (const id of fs.readdirSync(BATCHES_DIR)) {
        const file = path.join(batchDir(id), 'batch.json');
        if (fs.existsSync(file)) batches.set(id, JSON.parse(fs.readFileSync(file, 'utf8')) as Batch);
    }
}

export interface CreateBatchOptions {
    checkpoint: string;
    script?: string; // one variant, labelled a
    variants?: BatchVariant[];
    n?: number;
    parallel?: number;
    stopAfterTicks?: number | string;
    idleStopTicks?: number | string;
}

export function createBatch(opts: CreateBatchOptions): Batch {
    const cp = readCheckpoint(String(opts.checkpoint ?? '').trim());
    const variants = (opts.variants?.length ? opts.variants : opts.script ? [{ label: 'a', script: opts.script }] : []).map((v, i) => ({
        label: String(v.label ?? '').trim() || String.fromCharCode(97 + i),
        script: String(v.script ?? '').trim()
    }));
    if (variants.length === 0) throw new Error('give a script or variants: [{ label, script }]');
    if (variants.length > 26) throw new Error('at most 26 variants');
    for (const v of variants) {
        if (!/^[A-Za-z0-9_.-]{1,24}$/.test(v.label)) throw new Error(`variant label "${v.label}": 1-24 of A-Z a-z 0-9 _ . -`);
        if (!v.script) throw new Error(`variant ${v.label} has no script`);
    }
    if (new Set(variants.map(v => v.label)).size !== variants.length) throw new Error('variant labels must differ');
    const n = Math.floor(Number(opts.n ?? 3));
    if (!(n >= 1 && n <= 50)) throw new Error('n: 1 to 50 replays per variant');
    const parallel = Math.floor(Number(opts.parallel ?? 2));
    if (!(parallel >= 1 && parallel <= 8)) throw new Error('parallel: 1 to 8');
    const limit = String(opts.stopAfterTicks ?? '').replace(/,/g, '').trim();
    if (limit !== '' && !/^\d{1,9}$/.test(limit)) throw new Error('stopAfterTicks: a number of world ticks');
    const idle = String(opts.idleStopTicks ?? '').replace(/,/g, '').trim();
    if (idle !== '' && !/^\d{1,7}$/.test(idle)) throw new Error('idleStopTicks: a number of ticks, 0 for never');

    let id: string;
    do {
        id = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
    } while (batches.has(id) || fs.existsSync(batchDir(id)));

    // in turns, so the variants share whatever load the machine is under
    const replays: Replay[] = [];
    for (let i = 1; i <= n; i++) {
        variants.forEach((v, vi) => replays.push({ run: `r${id}${String.fromCharCode(97 + vi)}${i}`, variant: v.label, index: i, state: 'queued' }));
    }
    const batch: Batch = {
        id,
        createdAt: Date.now(),
        checkpoint: cp.ref,
        n,
        parallel,
        ...(limit ? { stopAfterTicks: Number(limit) } : {}),
        ...(idle ? { idleStopTicks: Number(idle) } : {}),
        variants,
        replays,
        state: 'running'
    };
    batches.set(id, batch);
    save(batch);
    return batch;
}

export function cancelBatch(id: string): Batch {
    const batch = batches.get(id);
    if (!batch) throw new Error(`no batch ${id}`);
    if (batch.state !== 'running') return batch;
    batch.state = 'cancelling';
    save(batch);
    return batch;
}

const finalStates = new Set(['stopped', 'finished', 'error']);

async function collect(batch: Batch, r: Replay, run: Run) {
    let result: Record<string, unknown> | null = null;
    try {
        result = JSON.parse(fs.readFileSync(scriptResultPath(run.id), 'utf8'));
    } catch {
        // no result file: the script didn't write one, or was stopped first
    }
    const cp = readCheckpoint(batch.checkpoint);
    const p = run.last?.players.find(x => x.username === run.id);
    r.exitCode = run.scriptExit ?? null;
    r.stopReason = run.stopReason ?? (run.state === 'error' ? run.error : run.finished ? `engine finished (${run.finished.reason ?? 'total'})` : 'stopped');
    r.playerTicks = p ? p.playtimeTicks - cp.playtimeTicks : undefined;
    r.worldTicks = run.last?.tick;
    r.totalLevel = p?.totalLevel;
    r.result = result;
    r.ok = typeof result?.ok === 'boolean' ? (result.ok as boolean) : run.scriptExit === 0;
    r.ticks = typeof result?.ticks === 'number' ? (result.ticks as number) : (r.playerTicks ?? null);
    r.endedAt = run.stoppedAt ?? Date.now();
    r.state = run.state === 'error' ? 'error' : 'done';
    if (run.state === 'error') r.error = run.error;

    // keep what the replay left behind, then drop the run
    const dest = path.join(batchDir(batch.id), r.run);
    fs.mkdirSync(dest, { recursive: true });
    for (const name of ['manager', 'script']) {
        if (fs.existsSync(runLogPath(run.id, name))) fs.copyFileSync(runLogPath(run.id, name), path.join(dest, `${name}.log`));
    }
    if (result) fs.writeFileSync(path.join(dest, 'result.json'), JSON.stringify(result, null, 2));
    if (fs.existsSync(botRunDir(run.id))) {
        try {
            fs.renameSync(botRunDir(run.id), path.join(dest, 'run'));
        } catch {
            fs.cpSync(botRunDir(run.id), path.join(dest, 'run'), { recursive: true });
            fs.rmSync(botRunDir(run.id), { recursive: true, force: true });
        }
    }
    try {
        await removeRun(run.id);
    } catch (err) {
        r.error = `${r.error ? r.error + '; ' : ''}remove failed: ${err instanceof Error ? err.message : err}`;
    }
}

async function tick(batch: Batch) {
    let changed = false;
    for (const r of batch.replays) {
        if (r.state !== 'running') continue;
        const run = getRun(r.run);
        if (!run) {
            r.state = 'error';
            r.error = 'the run is gone (removed by hand?)';
            changed = true;
        } else if (finalStates.has(run.state)) {
            await collect(batch, r, run);
            changed = true;
        } else if (batch.state === 'cancelling' && run.state !== 'stopping') {
            void stopRun(run.id);
        }
    }
    if (batch.state === 'cancelling') {
        for (const r of batch.replays) {
            if (r.state === 'queued') {
                r.state = 'cancelled';
                changed = true;
            }
        }
    } else {
        let running = batch.replays.filter(r => r.state === 'running').length;
        for (const r of batch.replays) {
            if (running >= batch.parallel) break;
            if (r.state !== 'queued') continue;
            const v = batch.variants.find(x => x.label === r.variant)!;
            try {
                await createRun({
                    name: r.run,
                    mode: 'headless',
                    script: v.script,
                    checkpoint: batch.checkpoint,
                    ...(batch.stopAfterTicks ? { stopAfterTicks: batch.stopAfterTicks } : {}),
                    ...(batch.idleStopTicks !== undefined ? { idleStopTicks: batch.idleStopTicks } : {})
                });
                r.state = 'running';
                r.startedAt = Date.now();
                running++;
            } catch (err) {
                r.state = 'error';
                r.error = err instanceof Error ? err.message : String(err);
            }
            changed = true;
        }
    }
    if (!batch.replays.some(r => r.state === 'queued' || r.state === 'running')) {
        batch.state = batch.state === 'cancelling' ? 'cancelled' : 'done';
        batch.finishedAt = Date.now();
        changed = true;
    }
    if (changed) save(batch);
}

export function startBatchScheduler() {
    let busy = false;
    setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            for (const batch of batches.values()) {
                if (batch.state === 'running' || batch.state === 'cancelling') {
                    await tick(batch).catch(err => console.error(`batch ${batch.id}: ${err}`));
                }
            }
        } finally {
            busy = false;
        }
    }, 2000);
}

// ---------------------------------------------------------------- summaries

function stats(xs: number[]) {
    if (xs.length === 0) return { median: null, mean: null, min: null, max: null, sd: null };
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1)) : null;
    return { median, mean: Math.round(mean), min: s[0], max: s[s.length - 1], sd: sd === null ? null : Math.round(sd) };
}

export function summarize(batch: Batch): VariantSummary[] {
    const out = batch.variants.map(v => {
        const rs = batch.replays.filter(r => r.variant === v.label);
        const finished = rs.filter(r => r.state === 'done' || r.state === 'error');
        const ok = finished.filter(r => r.ok);
        const ticks = ok.map(r => r.ticks).filter((t): t is number => typeof t === 'number');
        return { label: v.label, script: v.script, replays: rs.length, finished: finished.length, ok: ok.length, ticks, ...stats(ticks) } as VariantSummary;
    });
    const base = out[0]?.median;
    for (const v of out.slice(1)) {
        v.vsFirst = base && v.median !== null ? { ticks: v.median - base, pct: Math.round(((v.median - base) / base) * 1000) / 10 } : null;
    }
    return out;
}

export function getBatch(id: string) {
    const batch = batches.get(id);
    if (!batch) throw new Error(`no batch ${id}`);
    return { ...batch, summary: summarize(batch) };
}

export function listBatches() {
    return [...batches.values()].sort((a, b) => b.createdAt - a.createdAt).map(b => ({ ...b, summary: summarize(b) }));
}

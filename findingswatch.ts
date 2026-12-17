// Re-checks live runs with findings.ts and tells someone when a run needs attention, so nobody
// has to watch the game or ask how it's going.
//
// Every run with a script and no checkpoint (timed runs; replay batches have analyze.ts) is
// analyzed in a subprocess about once a minute while it plays, and once more when it ends.
// Results land in <rs-sdk>/bots/<run>/run/findings.json. Then, in runs/alerts.jsonl (one JSON
// object per line, for a Claude session to Monitor with tail -F):
//   - each new finding worth interrupting for (a halt, death or overrunning step, or anything
//     estimated at FINDINGS_NOTIFY_TICKS (1,000) ticks or more), once per finding
//   - each finished step with its ticks against the reference runs (severity "info")
//   - the run ending: maxed (and whether it is a record), stopped or errored
// Problems and run ends also raise a macOS notification (FINDINGS_NOTIFY=0 turns them off;
// FINDINGS_NOTIFY_STEPS=1 adds one per finished step).
import fs from 'node:fs';
import path from 'node:path';

import { type Report, alertEvent, alertNew, formatReport } from './findings';
import { RUNS_DIR, botRunDir, listHiscores, listRuns } from './runs';

const FINDINGS = path.join(import.meta.dir, 'findings.ts');
const EVERY_MS = Number(process.env.FINDINGS_EVERY_MS ?? 60_000);
const NOTIFY = process.env.FINDINGS_NOTIFY !== '0';
const NOTIFY_STEPS = process.env.FINDINGS_NOTIFY_STEPS === '1';

export interface FindingsSummary {
    generated: string;
    lostTicks: number;
    count: number;
    high: number;
    currentStep: string | null;
    top: { severity: string; kind: string; step: string; ticks: number; title: string }[];
}

interface Watched {
    lastRun: number;
    lastMtime: number;
    state?: string;
    sent: Set<string>;
    summary?: FindingsSummary;
    running?: boolean;
}

const watched = new Map<string, Watched>();
const sentFile = (id: string) => path.join(RUNS_DIR, id, 'alerts-sent.json');

function load(id: string, seedQuietly: boolean): Watched {
    let w = watched.get(id);
    if (w) return w;
    const file = sentFile(id);
    const sent = new Set<string>(fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as string[]) : []);
    w = { lastRun: 0, lastMtime: 0, sent };
    // runs that ended before the watcher existed: take their findings as already seen
    if (!fs.existsSync(file) && seedQuietly) w.sent.add('seed');
    watched.set(id, w);
    return w;
}

function saveSent(id: string, w: Watched) {
    fs.writeFileSync(sentFile(id), JSON.stringify([...w.sent]));
}

function mtime(dir: string) {
    let m = 0;
    for (const f of ['samples.jsonl', 'steps.jsonl']) {
        try { m = Math.max(m, fs.statSync(path.join(dir, f)).mtimeMs); } catch { /* not yet */ }
    }
    return m;
}

async function analyze(dir: string): Promise<Report | null> {
    const proc = Bun.spawn(['bun', FINDINGS, dir, '--json'], { stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return null;
    try { return JSON.parse(out) as Report; } catch { return null; }
}

function summarize(r: Report): FindingsSummary {
    return {
        generated: r.generated,
        lostTicks: r.lostTicks,
        count: r.findings.length,
        high: r.findings.filter(f => f.severity === 'high').length,
        currentStep: r.currentStep,
        top: r.findings.slice(0, 3).map(f => ({ severity: f.severity, kind: f.kind, step: f.step, ticks: f.ticks, title: f.title }))
    };
}

const n0 = (n: number) => Math.round(n).toLocaleString('en-US');

export async function checkRun(run: ReturnType<typeof listRuns>[number]) {
    const dir = botRunDir(run.id);
    if (!fs.existsSync(path.join(dir, 'samples.jsonl'))) return;
    const active = run.state === 'running' || run.state === 'paused' || run.state === 'starting';
    const w = load(run.id, !active);
    const ended = w.state !== undefined && w.state !== run.state && !active;
    const m = mtime(dir);
    const due = ended || !w.summary || (active && m !== w.lastMtime && Date.now() - w.lastRun >= EVERY_MS);
    w.state = run.state;
    if (!due || w.running) return;
    w.running = true;
    try {
        w.lastRun = Date.now();
        w.lastMtime = m;
        const r = await analyze(dir);
        if (!r) return;
        w.summary = summarize(r);
        if (w.sent.has('seed')) {
            // an old run: remember what it had, say nothing
            for (const f of r.findings) w.sent.add(f.id);
            for (const s of r.steps) if (s.result === 'done') w.sent.add(`step:${s.step}`);
            w.sent.delete('seed');
            w.sent.add(`end:${run.state}`);
            saveSent(run.id, w);
            return;
        }
        let changed = alertNew(run.id, r, w.sent, { notify: NOTIFY }).length > 0;
        for (const s of r.steps) {
            if (s.result !== 'done' || w.sent.has(`step:${s.step}`)) continue;
            w.sent.add(`step:${s.step}`);
            changed = true;
            const vs = s.ref !== undefined ? `, ${s.delta! > 0 ? '+' : ''}${n0(s.delta!)} vs ${n0(s.ref)}` : '';
            const title = `${s.step} done in ${n0(s.ticks)} ticks${vs}`;
            alertEvent(run.id, 'step_done', title, { notify: NOTIFY && NOTIFY_STEPS }, { severity: 'info', step: s.step, ticks: s.ticks, ref: s.ref ?? null });
        }
        if (!active && !w.sent.has(`end:${run.state}`)) {
            w.sent.add(`end:${run.state}`);
            changed = true;
            alertEvent(run.id, `run_${run.state}`, endTitle(run, r), { notify: NOTIFY }, { lostTicks: r.lostTicks });
        }
        if (changed) saveSent(run.id, w);
    } finally {
        w.running = false;
    }
}

function endTitle(run: ReturnType<typeof listRuns>[number], r: Report) {
    const ticks = run.player?.playtimeTicks ?? run.finished?.playtimeTicks;
    const big = [...r.findings].sort((a, b) => b.ticks - a.ticks)[0];
    const top = big ? `; ~${n0(r.lostTicks)} ticks lost, biggest: ${big.title} (${n0(big.ticks)})` : '';
    if (run.state === 'finished' && run.finished?.reason !== 'idle') {
        const others = listHiscores().filter(e => e.account !== run.id && e.maxed);
        const best = Math.min(...others.map(e => e.playtimeTicks));
        const record = ticks !== undefined && Number.isFinite(best) && ticks < best;
        return `finished at ${n0(ticks ?? 0)} ticks${record ? ` (record, ${n0(best - ticks!)} under ${n0(best)})` : Number.isFinite(best) ? ` (record is ${n0(best)})` : ''}${top}`;
    }
    if (run.finished?.reason === 'idle') return `logged out for idling at ${n0(ticks ?? 0)} ticks${top}`;
    return `${run.state}${run.stopReason ? `: ${run.stopReason}` : run.error ? `: ${run.error}` : ''} at ${n0(ticks ?? 0)} ticks${top}`;
}

export function startFindingsWatcher() {
    let busy = false;
    const tick = async () => {
        if (busy) return;
        busy = true;
        try {
            const runs = listRuns().filter(r => r.script && !r.checkpoint);
            for (const r of runs) await checkRun(r).catch(err => console.error(`findings ${r.id}: ${err}`));
        } finally {
            busy = false;
        }
    };
    tick();
    setInterval(tick, 10_000);
}

export function findingsSummaries(): Record<string, FindingsSummary> {
    const out: Record<string, FindingsSummary> = {};
    for (const [id, w] of watched) if (w.summary) out[id] = w.summary;
    return out;
}

// Full report for one run: findings.json if it is current, otherwise a fresh analysis.
export async function findingsFor(id: string, format: 'json' | 'text') {
    const dir = botRunDir(id);
    if (!fs.existsSync(path.join(dir, 'samples.jsonl'))) throw new Error(`${id} has no maxkit samples (${dir})`);
    const file = path.join(dir, 'findings.json');
    let r: Report | null = null;
    // current, or written by the watcher within the last two rounds (a live run's samples are always newer)
    if (fs.existsSync(file)) {
        const at = fs.statSync(file).mtimeMs;
        if (at >= mtime(dir) || Date.now() - at < 2 * EVERY_MS) r = JSON.parse(fs.readFileSync(file, 'utf8')) as Report;
    }
    r ??= await analyze(dir);
    if (!r) throw new Error('findings.ts failed');
    return format === 'text' ? formatReport(r, 100) : r;
}

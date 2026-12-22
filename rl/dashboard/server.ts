// Training dashboard: read-only views of the runs under rl/out and of this machine.
//
//   bun rl/dashboard/server.ts [--out rl/out] [--port 7800]
//
// Listens on 127.0.0.1 only; from another computer use an SSH tunnel:
//   ssh -L 7800:localhost:7800 <host>   then open http://localhost:7800
import { $ } from 'bun';
import fs from 'fs';
import os from 'os';
import path from 'path';

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
};
const OUT = path.resolve(option('out', path.join(import.meta.dir, '../out')));
const PORT = Number(option('port', '7800'));
const SKILLS = ['woodcutting', 'thieving', 'fishing', 'attack'];
const GATE: Record<string, number | null> = { woodcutting: 7716, thieving: 4107, fishing: 6180, attack: null };
const XP99 = 998_458;
const STALL = 300; // seconds without a heartbeat
const DOWNLOADS = ['net-best.pt', 'net.pt', 'latest.pt', 'log.jsonl', 'eval.jsonl', 'meta.jsonl', 'train.log', 'evaluator.log'];

type Alert = { time: number; level: 'info' | 'warning' | 'critical'; source: string; message: string; run?: string };

const readJson = (file: string): any => {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
};

// jsonl files grow all run; reread only what was appended
const cache = new Map<string, { size: number; rows: any[] }>();
function readLines(file: string): any[] {
    let size = 0;
    try {
        size = fs.statSync(file).size;
    } catch {
        return [];
    }
    const hit = cache.get(file);
    if (hit && hit.size === size) return hit.rows;
    const start = hit && hit.size < size ? hit.size : 0;
    const rows = start ? hit!.rows : [];
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    const end = text.lastIndexOf('\n') + 1; // leave a half-written last line for next time
    for (const line of text.slice(0, end).split('\n')) {
        if (!line) continue;
        try {
            rows.push(JSON.parse(line));
        } catch {}
    }
    cache.set(file, { size: start + Buffer.byteLength(text.slice(0, end)), rows });
    return rows;
}

const alive = (pidFile: string) => {
    try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0);
        return true;
    } catch {
        return false;
    }
};

function runNames(): string[] {
    if (!fs.existsSync(OUT)) return [];
    return fs
        .readdirSync(OUT, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('_') && (fs.existsSync(path.join(OUT, d.name, 'log.jsonl')) || fs.existsSync(path.join(OUT, d.name, 'status.json'))))
        .map(d => d.name);
}

function stateOf(dir: string, status: any): string {
    const now = Date.now() / 1000;
    const running = alive(path.join(dir, 'train.pid'));
    if (status?.phase === 'stopped') return 'stopped';
    if (status?.phase === 'crashed') return 'crashed';
    if (running) return status && now - status.time > STALL ? 'stalled' : 'training';
    if (status) return 'crashed'; // gone without saying it stopped
    const log = path.join(dir, 'log.jsonl');
    return fs.existsSync(log) && now - fs.statSync(log).mtimeMs / 1000 < STALL ? 'training' : 'stopped';
}

function summary(name: string) {
    const dir = path.join(OUT, name);
    const status = readJson(path.join(dir, 'status.json'));
    const log = readLines(path.join(dir, 'log.jsonl'));
    const evals = readLines(path.join(dir, 'eval.jsonl'));
    const metas = readLines(path.join(dir, 'meta.jsonl'));
    const last = log.at(-1);
    const best = evals.reduce((b: any, e: any) => (!b || e.score > b.score ? e : b), null);
    const latest = evals.at(-1);
    const levels = (e: any) => (e ? Object.fromEntries(SKILLS.map(s => [s, e.skills?.[s]?.level ?? null])) : null);
    return {
        name,
        state: stateOf(dir, status),
        phase: status?.phase ?? null,
        heartbeat: status?.time ?? last?.time ?? (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.statSync(path.join(dir, 'log.jsonl')).mtimeMs / 1000 : null),
        started: metas[0]?.started ?? null,
        commit: metas.at(-1)?.commit ?? null,
        dirty: metas.at(-1)?.dirty ?? null,
        update: last?.update ?? status?.update ?? 0,
        hours: last?.hours ?? status?.hours ?? 0,
        ticks: last?.ticks ?? status?.ticks ?? 0,
        ticksPerSecond: last?.ticks_per_s ?? null,
        evaluating: alive(path.join(dir, 'evaluator.pid')),
        bestScore: best?.score ?? null,
        bestLevels: levels(best),
        latestLevels: levels(latest),
        evals: evals.length,
        reason: status?.reason ?? status?.error ?? null
    };
}

// trailing mean over the last n values, for series too noisy to read
function smooth(values: (number | null)[], n = 10): (number | null)[] {
    return values.map((v, i) => {
        if (v === null) return null;
        const window = values.slice(Math.max(0, i - n + 1), i + 1).filter((x): x is number => x !== null);
        return +(window.reduce((a, b) => a + b, 0) / window.length).toPrecision(4);
    });
}

// at most n points, evenly spaced, always keeping the last
function thin<T>(rows: T[], n = 700): T[] {
    if (rows.length <= n) return rows;
    const step = rows.length / n;
    const out: T[] = [];
    for (let i = 0; i < n - 1; i++) out.push(rows[Math.floor(i * step)]);
    out.push(rows.at(-1)!);
    return out;
}

function detail(name: string) {
    const dir = path.join(OUT, name);
    const log = thin(readLines(path.join(dir, 'log.jsonl')));
    const evals = readLines(path.join(dir, 'eval.jsonl'));
    const pick = (f: (r: any) => any) => log.map(r => {
        const v = f(r);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    });
    // logs from before hours were carried across resumes start again near 0 at each resume
    let offset = 0;
    let prev = 0;
    const hours = log.map(r => {
        if (typeof r.hours !== 'number') return null;
        if (r.hours + offset < prev - 0.01) offset = prev - r.hours;
        prev = r.hours + offset;
        return +prev.toFixed(4);
    });
    const series: Record<string, (number | null)[]> = {
        hours,
        ticks: pick(r => r.ticks),
        ticksPerSecond: smooth(pick(r => r.ticks_per_s)),
        playSeconds: smooth(pick(r => r.play_s)),
        learnSeconds: smooth(pick(r => r.learn_s)),
        entropy: pick(r => r.entropy),
        kl: pick(r => r.kl),
        lr: pick(r => r.lr),
        critic: pick(r => r.critic),
        imitate: pick(r => r.imitate),
        seen: pick(r => r.seen),
        found: pick(r => r.found),
        explored: pick(r => r.explored)
    };
    for (const s of SKILLS) {
        series[`${s}.practice`] = pick(r => r[s]?.xp_per_tick);
        series[`${s}.fromNew`] = pick(r => r[s]?.from_new);
        series[`${s}.archiveLevel`] = pick(r => r[s]?.level);
    }
    const evalSeries = evals.map((e: any) => ({
        hours: e.net_hours,
        update: e.net_update,
        time: e.time,
        score: e.score,
        best: e.best,
        skills: Object.fromEntries(
            SKILLS.filter(s => e.skills?.[s]).map(s => {
                const runs = e.skills[s].runs;
                return [s, { level: e.skills[s].level, levels: runs.map((r: any) => r.level), xpPerTick: runs.map((r: any) => r.xp_per_tick), to99: runs.map((r: any) => r.ticks_to_99), pass: e.skills[s].pass }];
            })
        )
    }));
    const latest = evals.at(-1);
    const where = latest
        ? Object.fromEntries(
              SKILLS.filter(s => latest.skills?.[s]).map(s => {
                  // add up the first-run breakdowns of every account
                  const total = new Map<string, { ticks: number; clicks: number; xp: number }>();
                  let ticks = 0;
                  for (const run of latest.skills[s].runs) {
                      for (const row of run.spent) {
                          const t = total.get(row.action) ?? { ticks: 0, clicks: 0, xp: 0 };
                          t.ticks += row.ticks;
                          t.clicks += row.clicks;
                          t.xp += row.xp;
                          total.set(row.action, t);
                      }
                      ticks += run.timeline.at(-1)?.[0] ?? 0;
                  }
                  const rows = [...total.entries()].map(([action, t]) => ({ action, ...t })).sort((a, b) => b.ticks - a.ticks).slice(0, 10);
                  return [s, { rows, ticks: Math.max(ticks, latest.ticks * latest.skills[s].runs.length) }];
              })
          )
        : null;
    return {
        ...summary(name),
        metas: readLines(path.join(dir, 'meta.jsonl')),
        series,
        evals: evalSeries,
        where,
        whereUpdate: latest?.net_update ?? null,
        files: DOWNLOADS.filter(f => fs.existsSync(path.join(dir, f))).map(f => ({ name: f, bytes: fs.statSync(path.join(dir, f)).size })),
        gate: GATE,
        xp99: XP99
    };
}

// ---- the machine ----

async function gpu() {
    try {
        const text = await $`nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`.quiet().text();
        const [name, util, used, total, temp] = text.trim().split('\n')[0].split(',').map(s => s.trim());
        return { name, util: Number(util), memUsed: Number(used) * 2 ** 20, memTotal: Number(total) * 2 ** 20, temp: Number(temp) };
    } catch {
        return null;
    }
}

// a container sees the host's memory in os; its own limit is in cgroup
function memory() {
    const max = fs.existsSync('/sys/fs/cgroup/memory.max') ? fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim() : 'max';
    if (max !== 'max') {
        const used = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8'));
        return { used, total: Number(max) };
    }
    if (process.platform === 'darwin') {
        // os.freemem leaves out memory macOS can take back at once
        try {
            const vm = require('child_process').execSync('vm_stat', { encoding: 'utf8' }) as string;
            const page = Number(/page size of (\d+)/.exec(vm)?.[1] ?? 16384);
            const count = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(vm)?.[1] ?? 0);
            const free = (count('Pages free') + count('Pages inactive') + count('Pages purgeable') + count('Pages speculative')) * page;
            return { used: os.totalmem() - free, total: os.totalmem() };
        } catch {}
    }
    return { used: os.totalmem() - os.freemem(), total: os.totalmem() };
}

let cpuBefore = os.cpus();
let cpuLoad = 0;
setInterval(() => {
    const now = os.cpus();
    let busy = 0;
    let all = 0;
    now.forEach((c, i) => {
        const b = cpuBefore[i]?.times;
        if (!b) return;
        const t = c.times;
        const idle = t.idle - b.idle;
        const total = t.user - b.user + t.nice - b.nice + t.sys - b.sys + t.irq - b.irq + idle;
        busy += total - idle;
        all += total;
    });
    cpuLoad = all ? busy / all : 0;
    cpuBefore = now;
}, 3000);

async function machine() {
    const disk = fs.statfsSync(OUT);
    const cost = readJson(path.join(OUT, '_machine/cost.json'));
    if (cost) cost.guardRunning = alive(path.join(OUT, '_machine/guard.pid'));
    return {
        host: os.hostname(),
        cpu: { model: os.cpus()[0]?.model ?? '', threads: os.cpus().length, load: cpuLoad },
        memory: memory(),
        disk: { used: (disk.blocks - disk.bavail) * disk.bsize, total: disk.blocks * disk.bsize },
        gpu: await gpu(),
        uptime: os.uptime(),
        cost,
        stopFile: fs.existsSync(path.join(OUT, '_machine/STOP'))
    };
}

// ---- alerts ----

const LOSSES = ['entropy', 'kl', 'critic', 'imitate'];
async function alerts(): Promise<Alert[]> {
    const list: Alert[] = [...readLines(path.join(OUT, '_machine/alerts.jsonl'))];
    const m = await machine();
    const now = Date.now() / 1000;
    if (m.disk.used / m.disk.total > 0.9) list.push({ time: now, level: 'warning', source: 'machine', message: `disk ${Math.round((100 * m.disk.used) / m.disk.total)}% full` });
    if (m.memory.used / m.memory.total > 0.9) list.push({ time: now, level: 'warning', source: 'machine', message: `memory ${Math.round((100 * m.memory.used) / m.memory.total)}% used` });
    if (m.cost && !m.cost.guardRunning && m.cost.state === 'watching') list.push({ time: now, level: 'critical', source: 'guard', message: 'the spending guard is not running' });
    for (const name of runNames()) {
        const dir = path.join(OUT, name);
        const s = summary(name);
        if (s.state === 'stalled') list.push({ time: now, level: 'critical', source: 'trainer', run: name, message: `no heartbeat for ${Math.round((now - s.heartbeat!) / 60)} minutes (${s.phase})` });
        if (s.state === 'crashed') list.push({ time: s.heartbeat ?? now, level: 'critical', source: 'trainer', run: name, message: `crashed${s.reason ? `: ${s.reason}` : ''}` });
        const log = readLines(path.join(dir, 'log.jsonl'));
        const written = fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.statSync(path.join(dir, 'log.jsonl')).mtimeMs / 1000 : now;
        const recent = log.slice(-20).map(r => ({ ...r, time: r.time ?? written })); // older logs have no times
        const bad = recent.find(r => LOSSES.some(k => r[k] !== null && r[k] !== undefined && !Number.isFinite(r[k])));
        if (bad) list.push({ time: bad.time, level: 'critical', source: 'trainer', run: name, message: `a loss is not a number at update ${bad.update}` });
        const spike = recent.find(r => r.kl > 0.05);
        if (spike) list.push({ time: spike.time, level: 'warning', source: 'trainer', run: name, message: `KL ${spike.kl} at update ${spike.update} (above 0.05)` });
        const mismatch = log.at(-1)?.tape_mismatch;
        if (mismatch) list.push({ time: log.at(-1).time ?? written, level: 'critical', source: 'trainer', run: name, message: `${mismatch} saved runs replayed differently` });
        const evals = readLines(path.join(dir, 'eval.jsonl'));
        const latest = evals.at(-1);
        if (latest && evals.length > 1) {
            for (const skill of SKILLS) {
                const best = Math.max(...evals.map((e: any) => e.skills?.[skill]?.level ?? 0));
                const level = latest.skills?.[skill]?.level ?? 0;
                if (best - level >= 5) list.push({ time: latest.time, level: "warning", source: "evaluator", run: name, message: `${skill} at level ${level} in the latest test, ${best} at best` });
            }
        }
        for (const a of readLines(path.join(dir, 'alerts.jsonl'))) list.push({ ...a, run: name });
    }
    return list.sort((a, b) => b.time - a.time).slice(0, 200);
}

// ---- server ----

const page = (file: string, type: string) => () => new Response(Bun.file(path.join(import.meta.dir, file)), { headers: { 'Content-Type': type } });
const safeRun = (name: string) => (runNames().includes(name) ? name : null);

Bun.serve({
    port: PORT,
    hostname: '127.0.0.1',
    routes: {
        '/': page('index.html', 'text/html; charset=utf-8'),
        '/chart.js': page('chart.js', 'text/javascript; charset=utf-8'),
        '/api/machine': async () => Response.json(await machine()),
        '/api/runs': () => Response.json(runNames().map(summary).sort((a, b) => (b.heartbeat ?? 0) - (a.heartbeat ?? 0))),
        '/api/alerts': async () => Response.json(await alerts()),
        '/api/runs/:name': req => {
            const name = safeRun(req.params.name);
            return name ? Response.json(detail(name)) : Response.json({ error: 'no such run' }, { status: 404 });
        },
        '/api/runs/:name/files/:file': req => {
            const name = safeRun(req.params.name);
            const file = req.params.file;
            if (!name || !DOWNLOADS.includes(file)) return new Response('not found', { status: 404 });
            const full = path.join(OUT, name, file);
            if (!fs.existsSync(full)) return new Response('not found', { status: 404 });
            return new Response(Bun.file(full), { headers: { 'Content-Disposition': `attachment; filename="${name}-${file}"` } });
        }
    },
    fetch: () => new Response('not found', { status: 404 })
});
console.log(`dashboard on http://localhost:${PORT} for ${OUT}`);

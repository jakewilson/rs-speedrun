// Replay a checkpoint N times per variant through the running app and print how long each took.
//
//   bun replay.ts <run>/<step> [-n 3] [--parallel 2] [--limit <world ticks>] [--idle <ticks>]
//                 [--script <cmd>] [--variant <label>=<cmd> ...] [--no-wait] [--json]
//   bun replay.ts --show <batch id> [--json]
//   bun replay.ts --cancel <batch id>
//
// Without --script or --variant it replays maxkit's speedrun.sh, which reruns the checkpoint's step.
// Two variants compare two versions of a script: --variant old=<kit A>/speedrun.sh --variant new=<kit B>/speedrun.sh.
// The default script is RS_SPEEDRUN_SCRIPT, or bots/maxkit/speedrun.sh in the rs-sdk checkout
// (RS_SDK_DIR, or rs-sdk next to this repo).
// The app must be running (RS_SPEEDRUN_URL, default http://localhost:7790).

import path from 'node:path';

const API = process.env.RS_SPEEDRUN_URL ?? 'http://localhost:7790';
const RS_SDK = path.resolve(process.env.RS_SDK_DIR ?? path.join(import.meta.dir, '..', 'rs-sdk'));
const DEFAULT_SCRIPT = process.env.RS_SPEEDRUN_SCRIPT ?? path.join(RS_SDK, 'bots/maxkit/speedrun.sh');

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const many = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));

async function api(route: string, body?: unknown) {
    const res = await fetch(`${API}${route}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
    return out;
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '-' : Math.round(n).toLocaleString('en-US'));

function table(batch: any) {
    const lines = [`batch ${batch.id}: ${batch.checkpoint}, ${batch.n} per variant, ${batch.state}`];
    for (const r of batch.replays) {
        const res = r.result ? ` attempts ${r.result.attempts ?? '-'}, stalls ${r.result.stalls ?? '-'}` : '';
        lines.push(`  ${r.run.padEnd(9)} ${r.variant.padEnd(10)} ${r.state.padEnd(9)} ${r.ok === undefined ? '' : r.ok ? 'ok  ' : 'FAIL'} ${fmt(r.ticks).padStart(9)} ticks${res}${r.stopReason ? `  (${r.stopReason})` : ''}${r.error ? `  error: ${r.error}` : ''}`);
    }
    lines.push('');
    lines.push(`  ${'variant'.padEnd(10)} ${'ok'.padStart(6)} ${'median'.padStart(9)} ${'mean'.padStart(9)} ${'min'.padStart(9)} ${'max'.padStart(9)} ${'sd'.padStart(7)}  vs first`);
    for (const v of batch.summary) {
        const vs = v.vsFirst ? `${v.vsFirst.ticks > 0 ? '+' : ''}${fmt(v.vsFirst.ticks)} (${v.vsFirst.pct > 0 ? '+' : ''}${v.vsFirst.pct}%)` : '';
        lines.push(`  ${v.label.padEnd(10)} ${`${v.ok}/${v.replays}`.padStart(6)} ${fmt(v.median).padStart(9)} ${fmt(v.mean).padStart(9)} ${fmt(v.min).padStart(9)} ${fmt(v.max).padStart(9)} ${fmt(v.sd).padStart(7)}  ${vs}`);
    }
    return lines.join('\n');
}

if (flag('--cancel')) {
    const b = await api(`/api/batches/${opt('--cancel')}/cancel`, {});
    console.log(`batch ${b.id}: ${b.state}`);
    process.exit(0);
}

let batch: any;
if (flag('--show')) {
    batch = await api(`/api/batches/${opt('--show')}`);
} else {
    const checkpoint = args[0];
    if (!checkpoint || checkpoint.startsWith('-')) {
        console.error('usage: bun replay.ts <run>/<step> [-n 3] [--parallel 2] [--limit ticks] [--script cmd | --variant label=cmd ...]');
        process.exit(2);
    }
    const variants = many('--variant').map(v => ({ label: v.slice(0, v.indexOf('=')), script: v.slice(v.indexOf('=') + 1) }));
    batch = await api('/api/batches', {
        checkpoint,
        ...(variants.length ? { variants } : { script: opt('--script') ?? DEFAULT_SCRIPT }),
        n: Number(opt('-n') ?? 3),
        parallel: Number(opt('--parallel') ?? 2),
        ...(opt('--limit') ? { stopAfterTicks: opt('--limit') } : {}),
        ...(opt('--idle') ? { idleStopTicks: opt('--idle') } : {})
    });
    console.error(`batch ${batch.id} started: ${batch.replays.length} replays of ${batch.checkpoint}`);
    if (!flag('--no-wait')) {
        const seen = new Set<string>();
        while (batch.state === 'running' || batch.state === 'cancelling') {
            await Bun.sleep(5000);
            batch = await api(`/api/batches/${batch.id}`);
            for (const r of batch.replays) {
                const key = `${r.run}:${r.state}`;
                if (seen.has(key) || r.state === 'queued') continue;
                seen.add(key);
                console.error(`  ${r.run} ${r.variant} ${r.state}${r.state === 'done' || r.state === 'error' ? `: ${r.ok ? 'ok' : 'FAIL'}, ${fmt(r.ticks)} ticks` : ''}`);
            }
        }
    }
}
console.log(flag('--json') ? JSON.stringify(batch, null, 2) : table(batch));

// Spending cap for a rented machine. Runs on its own, so the cap holds whatever else crashes.
//
//   bun rl/vast/guard.ts --cap 25 [--rate 0.35] [--dry-run] [--out rl/out]
//
// Every minute it works out the spend (hourly rate x hours since the instance started) and
// writes <out>/_machine/cost.json. At 80% of the cap it raises an alert. At the cap it asks every
// trainer and evaluator under <out> to stop (SIGTERM, so they save first), waits for them, and
// then stops the instance through Vast's API. A stopped instance keeps its disk, so the results
// stay, and the GPU is no longer billed.
//
// The rate and start time come from Vast's API, with the per-instance key Vast puts in every
// container (CONTAINER_API_KEY, CONTAINER_ID), or VAST_API_KEY and VAST_INSTANCE_ID if set.
// Without them: --rate or VAST_DPH, and the time the guard was first started on this machine.
// With neither a rate nor the API, it refuses to start.
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
};

const cap = Number(option('cap'));
const dryRun = flag('dry-run');
const out = path.resolve(option('out') ?? path.join(import.meta.dir, '../out'));
const machine = path.join(out, '_machine');
// an SSH login on Vast may not carry the container's variables; process 1 always has them
const boot: Record<string, string> = {};
try {
    for (const pair of fs.readFileSync('/proc/1/environ', 'utf8').split('\0')) {
        const i = pair.indexOf('=');
        if (i > 0) boot[pair.slice(0, i)] = pair.slice(i + 1);
    }
} catch {}
const env = (name: string) => process.env[name] ?? boot[name];
const key = env('VAST_API_KEY') ?? env('CONTAINER_API_KEY');
const instance = env('VAST_INSTANCE_ID') ?? env('CONTAINER_ID');
const API = 'https://console.vast.ai/api/v0';
const WAIT_FOR_SAVE = 180_000;

if (!(cap > 0)) fail('give the cap in dollars: --cap 25');
fs.mkdirSync(machine, { recursive: true });

function fail(message: string): never {
    console.error(`guard: ${message}`);
    process.exit(1);
}

function alert(level: 'info' | 'warning' | 'critical', message: string) {
    fs.appendFileSync(path.join(machine, 'alerts.jsonl'), JSON.stringify({ time: Date.now() / 1000, level, source: 'guard', message }) + '\n');
    console.log(`guard: ${level}: ${message}`);
}

async function vast(method: string, body?: unknown): Promise<any> {
    const res = await fetch(`${API}/instances/${instance}/`, {
        method,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Vast API ${method} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
}

// where the rate and start time come from
let rate = Number(option('rate') ?? process.env.VAST_DPH);
let started = 0;
let source = 'flag';
if (key && instance) {
    try {
        const info = (await vast('GET')).instances;
        rate = Number(info.dph_total);
        started = Number(info.start_date) * 1000;
        source = 'vast';
    } catch (err) {
        alert('warning', `could not read this instance from Vast (${(err as Error).message}); using --rate`);
    }
}
if (!(rate > 0)) fail('no hourly rate: pass --rate or VAST_DPH, or run on a Vast instance');
if (!started) {
    const file = path.join(machine, 'started');
    if (!fs.existsSync(file)) fs.writeFileSync(file, String(Date.now()));
    started = Number(fs.readFileSync(file, 'utf8'));
    source = source === 'vast' ? 'vast rate, local start' : 'flag rate, local start';
}
if (!dryRun && !(key && instance)) alert('warning', 'no Vast instance key: at the cap the runs will stop, but the machine itself cannot be stopped');
fs.writeFileSync(path.join(machine, 'guard.pid'), String(process.pid));

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};
const pidFiles = () =>
    fs
        .readdirSync(out, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('_'))
        .flatMap(d => ['train.pid', 'evaluator.pid'].map(f => path.join(out, d.name, f)))
        .filter(f => fs.existsSync(f));

let warned = false;
let state = 'watching';

function write(spent: number) {
    const cost = { rate, started: started / 1000, spent, cap, source, state, dryRun, time: Date.now() / 1000 };
    fs.writeFileSync(path.join(machine, 'cost.tmp'), JSON.stringify(cost));
    fs.renameSync(path.join(machine, 'cost.tmp'), path.join(machine, 'cost.json'));
}

async function stopEverything(spent: number) {
    state = 'stopping';
    write(spent);
    alert('critical', `spent $${spent.toFixed(2)} of the $${cap} cap: stopping training`);
    fs.writeFileSync(path.join(machine, 'STOP'), 'spending cap reached\n'); // start.sh does not restart after this
    const pids = pidFiles()
        .map(f => Number(fs.readFileSync(f, 'utf8')))
        .filter(alive);
    for (const pid of pids) process.kill(pid, 'SIGTERM');
    const until = Date.now() + WAIT_FOR_SAVE;
    while (pids.some(alive) && Date.now() < until) await Bun.sleep(2000);
    const left = pids.filter(alive);
    if (left.length) alert('warning', `still running after ${WAIT_FOR_SAVE / 1000} s, stopping anyway: ${left.join(', ')}`);
    if (dryRun) {
        alert('info', `dry run: would PUT ${API}/instances/${instance ?? '<id>'}/ {"state":"stopped"}`);
    } else if (key && instance) {
        alert('critical', 'stopping this instance now; its disk and results are kept');
        state = 'stopped';
        write(spent);
        await vast('PUT', { state: 'stopped' });
    }
    state = 'stopped';
    write(spent);
}

console.log(`guard: $${rate}/hour from ${source}, started ${new Date(started).toISOString()}, cap $${cap}${dryRun ? ' (dry run)' : ''}`);
while (true) {
    const spent = (rate * (Date.now() - started)) / 3_600_000;
    if (spent >= cap) {
        await stopEverything(spent);
        break;
    }
    if (spent >= 0.8 * cap && !warned) {
        warned = true;
        const hoursLeft = (cap - spent) / rate;
        const left = hoursLeft < 1 ? `${Math.round(hoursLeft * 60)} minutes` : `${hoursLeft.toFixed(1)} hours`;
        alert('warning', `spent $${spent.toFixed(2)} of the $${cap} cap; about ${left} left`);
    }
    write(spent);
    await Bun.sleep(Math.min(60_000, Math.max(1000, ((cap - spent) / rate) * 3_600_000)));
}

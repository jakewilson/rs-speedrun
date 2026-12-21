// Plays recordings of a stock engine back in the training engine and compares the player
// on every tick: position, XP, levels, run energy, open interfaces, variables, and every
// inventory. NPC skipping is off, so the random sequence is the same.
//
//   bun rl/replay.ts <recording.jsonl> [...]
//
// Runs one process per recording. Exits 1 if any tick differs.
import fs from 'fs';

import { digest } from './digest.ts';
import { loadEngine } from './engine.ts';

const files = process.argv.slice(2);
if (files.length !== 1) {
    let failed = 0;
    for (const file of files) {
        const run = Bun.spawnSync(['bun', import.meta.path, file], { stdout: 'pipe', stderr: 'pipe' });
        process.stdout.write(run.stdout.toString().split('\n').filter(l => l.startsWith('{')).join('\n') + '\n');
        if (run.exitCode !== 0) failed++;
    }
    console.log(`${files.length - failed}/${files.length} recordings match`);
    process.exit(failed ? 1 : 0);
}

const file = fs.realpathSync(files[0]);
const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
        return [JSON.parse(line)];
    } catch {
        return []; // the engine was stopped part way through its last line
    }
});
const start = rows[0];
const logins = rows.filter(r => r.t === 'login');
const ticks = new Map<number, any>(rows.filter(r => r.t === 'tick').map(r => [r.tick, r]));
const last = Math.max(...ticks.keys());

const engine = await loadEngine({ exchange: start.exchange, tickRate: start.tickRate });
const { World } = engine;
World.currentTick = start.tick;
engine.seed(start.seed);
let player: any = null;
let socket: any = null;
let compared = 0;
let packets = 0;
let mismatch: any = null;
const t0 = performance.now();
while (World.currentTick <= last && !mismatch) {
    const tick = World.currentTick;
    const want = ticks.get(tick);
    for (const [opcode, data] of want?.p ?? []) {
        socket.push(opcode, Buffer.from(data, 'base64'));
        packets++;
    }
    for (const login of logins) {
        if (login.tick !== tick) continue;
        socket = new engine.MemorySocket();
        socket.remoteAddress = login.ip;
        player = engine.PlayerLoading.load(login.username, new engine.Packet(new Uint8Array(Buffer.from(login.save, 'base64'))), socket);
        player.staffModLevel = login.staff;
        player.lowMemory = login.lowMemory;
        player.members = login.members;
        player.messageCount = login.messageCount;
        player.reconnecting = login.reconnecting;
        socket.state = 1;
        World.newPlayers.add(player);
    }
    if (player) player.lastResponse = tick; // keepalive packets have no decoder, so they aren't recorded
    engine.tick();
    if (!want) continue;
    const got = digest(player);
    compared++;
    if (got !== want.s) {
        const a = want.s.split(';');
        const b = got.split(';');
        const names = ['position', 'xp', 'levels', 'energy', 'interfaces', 'vars', 'inventories'];
        mismatch = { tick, differs: names.filter((_, i) => a[i] !== b[i]), stock: a.filter((v: string, i: number) => v !== b[i]).join(' ; ').slice(0, 300), ours: b.filter((v, i) => v !== a[i]).join(' ; ').slice(0, 300) };
    }
}
console.log(JSON.stringify({ file: file.split('/').pop(), ok: !mismatch, ticks: compared, of: ticks.size, packets, seconds: Math.round((performance.now() - t0) / 1000), mismatch }));
process.exit(mismatch ? 1 : 0);

// How fast can the rs-sdk engine tick with no client, server or sockets?
//
//   bun rl/bench.ts <player.sav> [--mode fast|stock] [--ticks 20000] [--seed 1] [--at 3233,3295] [--npc chicken]
//
// Loads the real engine into this process, puts one player in the world from a
// checkpoint save, and calls World.cycle() in a loop while the player fights the
// nearest matching npc. Nothing in the rs-sdk checkout is changed: `fast` patches
// the loaded objects in memory, and all files the engine writes go to a temp folder.
//
// `fast` does three things: only npcs near the player (or waiting to respawn) are
// processed, shops are scanned every 100 ticks (so restock timing is approximate
// here), and the network encoder's per-tick buffer reset is skipped.
import fs from 'fs';
import os from 'os';
import path from 'path';

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
    const i = args.indexOf('--' + name);
    return i < 0 ? fallback : args[i + 1];
};
const save = path.resolve(args[0] ?? '');
const fast = opt('mode', 'fast') === 'fast';
const ticks = Number(opt('ticks', fast ? '20000' : '500'));
const seed = Number(opt('seed', '1'));
const [atX, atZ] = opt('at', '3233,3295').split(',').map(Number);
const wanted = opt('npc', 'chicken');
const RADIUS = 48;

const server = path.join(process.env.RS_SDK_DIR ?? path.join(os.homedir(), 'business/rs-sdk'), 'server');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-bench-'));
fs.mkdirSync(path.join(work, 'engine/data/players/main'), { recursive: true });
for (const dir of ['content', 'webclient']) fs.symlinkSync(path.join(server, dir), path.join(work, dir));
for (const dir of ['prisma', 'public', 'view', 'data/pack', 'data/raw', 'data/symbols']) {
    fs.symlinkSync(path.join(server, 'engine', dir), path.join(work, 'engine', dir));
}
fs.cpSync(path.join(server, 'engine/data/config'), path.join(work, 'engine/data/config'), { recursive: true });
process.chdir(path.join(work, 'engine'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

let state = seed >>> 0;
Math.random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const load = async (file: string): Promise<any> => import(path.join(server, 'engine/src', file));
const World = (await load('engine/World.ts')).default;
const { PlayerLoading } = await load('engine/entity/PlayerLoading.ts');
const Packet = (await load('io/Packet.ts')).default;
const Trigger = (await load('engine/script/ServerTriggerType.ts')).default;
const { Interaction } = await load('engine/entity/Interaction.ts');
const NpcType = (await load('cache/config/NpcType.ts')).default;
const ScriptRandom = (await load('util/JavaRandom.ts')).default;

await World.start(false, false);
const player = PlayerLoading.load('bench', new Packet(new Uint8Array(fs.readFileSync(save))), null);
World.newPlayers.add(player);
state = seed >>> 0;
ScriptRandom.setSeed(seed);
globalThis.setTimeout = (() => 0) as any; // cycle() re-arms itself with a timer; we call it instead

let active: any[] = [];
if (fast) {
    const all = World.npcs[Symbol.iterator].bind(World.npcs);
    let refreshed = -Infinity;
    World.npcs[Symbol.iterator] = () => {
        if (World.currentTick - refreshed >= 8) {
            refreshed = World.currentTick;
            active = [];
            for (const npc of { [Symbol.iterator]: all } as Iterable<any>) {
                if (!npc.isActive || (Math.abs(npc.x - player.x) <= RADIUS && Math.abs(npc.z - player.z) <= RADIUS)) active.push(npc);
            }
        }
        return active[Symbol.iterator]();
    };
    const cleanup = World.processCleanup;
    World.processCleanup = function () {
        if (this.currentTick % 100 === 0) return cleanup.call(this);
        this.zonesTracking.forEach((zone: any) => zone.reset());
        this.zonesTracking.clear();
        for (const p of this.playerLoop.all()) {
            p.resetEntity(false);
            for (const inv of p.invs.values()) inv?.resetTracking();
        }
        for (const npc of this.npcs) npc.resetEntity(false);
    };
}

const step = () => {
    player.lastConnected = player.lastResponse = World.currentTick; // no socket, so no idle logout
    World.nextTick = Date.now() + 1000;
    World.cycle();
};
const totalXp = () => player.stats.reduce((sum: number, xp: number) => sum + xp, 0) / 10;

let kills = 0;
let target: any = null;
let lastXp = 0;
let quiet = 0;
const skip = new Map<any, number>();
const fight = () => {
    const xp = totalXp();
    quiet = xp > lastXp ? 0 : quiet + 1;
    lastXp = xp;
    if (target && (!target.isActive || target.levels[3] <= 0)) {
        kills++;
        target = null;
    } else if (target && quiet > 30) {
        skip.set(target, World.currentTick + 200); // out of reach or already fighting
        target = null;
    }
    if (target || player.delayed) return;
    let best = 41;
    for (const npc of World.npcs) {
        if (!npc.isActive || npc.delayed || npc.level !== player.level || npc.levels[3] <= 0) continue;
        if ((skip.get(npc) ?? 0) > World.currentTick) continue;
        if (NpcType.get(npc.type).name?.toLowerCase() !== wanted) continue;
        const distance = Math.max(Math.abs(npc.x - player.x), Math.abs(npc.z - player.z));
        if (distance < best) {
            best = distance;
            target = npc;
        }
    }
    if (!target) return;
    quiet = 0;
    player.clearPendingAction();
    player.setInteraction(Interaction.ENGINE, target, Trigger.APNPC2);
    player.opcalled = true;
};

for (let i = 0; i < 5; i++) step();
player.teleport(atX, atZ, 0);
for (let i = 0; i < (fast ? 1000 : 50); i++) step(); // warm up the JIT

const xp0 = (lastXp = totalXp());
const cpu0 = process.cpuUsage();
const wall0 = performance.now();
for (let i = 0; i < ticks; i++) {
    fight();
    step();
}
const wall = performance.now() - wall0;
const cpu = process.cpuUsage(cpu0);
console.log(
    JSON.stringify({
        mode: fast ? 'fast' : 'stock',
        seed,
        ticks,
        ticksPerSecond: Math.round((ticks / wall) * 1000),
        ticksPerCpuSecond: Math.round((ticks / (cpu.user + cpu.system)) * 1e6),
        npcsProcessed: fast ? active.length : World.getTotalNpcs(),
        kills,
        xpGained: totalXp() - xp0,
        end: [player.x, player.z, totalXp()],
        rssMb: Math.round(process.memoryUsage().rss / 1e6)
    })
);
process.exit(0);

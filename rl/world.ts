// Two things a server never needs and training does:
//
// - skipping: only npcs near the player are processed. The world has about 8,100 npcs and
//   the stock engine walks through all of them several times a tick.
// - reset: put the world back to exactly how it was after loading, in milliseconds, so an
//   episode never sees doors, drops, shop stock or npcs left over from the last one.
import type { Engine } from './engine.ts';
import { useStream } from './random.ts';

// npcs this close (in tiles) are live. The client sees 15 tiles, npcs hunt and wander less than 32.
const RADIUS = 48;
const CELL = 32;

export type TrainingWorld = Awaited<ReturnType<typeof prepareWorld>>;

// `shadow` processes every npc after all, and uses the stock end-of-tick code. Play must come out the same as with skipping;
// rl/check.ts tests that.
export async function prepareWorld(engine: Engine, options: { shadow?: boolean } = {}) {
    const { World, rsbuf, load } = engine;
    const InvType = (await load('cache/config/InvType.ts')).default;
    const Inventory = (await load('engine/Inventory.ts')).Inventory;
    const Npc = (await load('engine/entity/Npc.ts')).default;
    const rsmod = (await load('engine/routefinder/index.ts')).default;
    const zones: Map<number, any> = World.gameMap.zonemap.zones;

    // Scripts have their own generator; put them on the same seeded streams as everything else.
    engine.ScriptRandom.nextDouble = () => Math.random();

    // ---- the pristine world ----

    // Collision flags live in one small array per zone. Move them into one block, so a reset
    // is a single copy.
    const collision: Map<number, Uint32Array> = rsmod.collisionFlags.zones;
    const flags = new Uint32Array(collision.size * 64);
    let offset = 0;
    const loadedCollision = new Set<number>();
    for (const [index, zone] of collision) {
        const view = flags.subarray(offset, offset + 64);
        view.set(zone);
        collision.set(index, view);
        loadedCollision.add(index);
        offset += 64;
    }

    const spawns: { nid: number; type: number; x: number; z: number; level: number; width: number; length: number; lifecycle: number; blockWalk: number }[] = [];
    const original = World.npcs[Symbol.iterator].bind(World.npcs);
    const allNpcs = (): Iterable<any> => ({ [Symbol.iterator]: original });
    for (const npc of allNpcs()) {
        spawns[npc.nid] = {
            nid: npc.nid, type: npc.type, x: npc.startX, z: npc.startZ, level: npc.startLevel,
            width: npc.width, length: npc.length, lifecycle: npc.lifecycle, blockWalk: npc.blockWalk
        };
    }
    const lastNid = World.npcs.lastUsedIndex;
    const zoneOf = (x: number, z: number, level: number) => World.gameMap.getZone(x, z, level);
    const spawnsByZone = new Map<any, number[]>();
    for (const spawn of spawns) {
        if (!spawn) continue;
        const zone = zoneOf(spawn.x, spawn.z, spawn.level);
        const list = spawnsByZone.get(zone);
        if (list) list.push(spawn.nid);
        else spawnsByZone.set(zone, [spawn.nid]);
    }

    const statics = new Map<any, { locs: any[]; info: number[]; objs: any[]; counts: number[] }>();
    for (const zone of zones.values()) {
        const locs = [...zone.locs.all()];
        const objs = [...zone.objs.all()];
        if (locs.length || objs.length) statics.set(zone, { locs, info: locs.map(l => l.currentInfo), objs, counts: objs.map(o => o.count) });
    }
    const vars = World.vars.slice();
    const varsString = World.varsString.slice();

    // ---- what the episode touched ----

    const dirtyZones = new Set<any>();
    const trackZone = World.trackZone;
    World.trackZone = function (zone: any) {
        dirtyZones.add(zone);
        trackZone.call(this, zone);
    };

    let player: any = null;
    let active: any[] = [];
    const activeIds = new Set<number>();
    const touched = new Set<number>();
    let centreX = -1e9;
    let centreZ = -1e9;
    let centreLevel = -1;

    const cells = new Map<number, number[]>();
    const cellKey = (x: number, z: number) => (Math.floor(x / CELL) << 12) | Math.floor(z / CELL);
    for (const spawn of spawns) {
        if (!spawn) continue;
        const key = cellKey(spawn.x, spawn.z);
        const list = cells.get(key);
        if (list) list.push(spawn.nid);
        else cells.set(key, [spawn.nid]);
    }

    const near = (npc: any) => Math.abs(npc.x - centreX) <= RADIUS && Math.abs(npc.z - centreZ) <= RADIUS;
    function refresh() {
        centreX = player.x;
        centreZ = player.z;
        centreLevel = player.level;
        const next = new Set<number>();
        // busy npcs stay live wherever they are: respawning ones, and any with a script waiting
        for (const nid of activeIds) {
            const npc = World.npcs.get(nid);
            if (npc && (!npc.isActive || npc.activeScript || near(npc))) next.add(nid);
        }
        const reach = RADIUS + CELL;
        for (let x = centreX - reach; x <= centreX + reach; x += CELL) {
            for (let z = centreZ - reach; z <= centreZ + reach; z += CELL) {
                for (const nid of cells.get(cellKey(x, z)) ?? []) {
                    const npc = World.npcs.get(nid);
                    if (npc && near(npc)) next.add(nid);
                }
            }
        }
        activeIds.clear();
        // same order as the stock engine: by npc id
        for (const nid of [...next].sort((a, b) => a - b)) {
            activeIds.add(nid);
            touched.add(nid);
        }
        active = [...activeIds].map(nid => World.npcs.get(nid));
    }

    const addNpc = World.addNpc;
    World.addNpc = function (npc: any, duration: number, firstSpawn = true) {
        addNpc.call(this, npc, duration, firstSpawn);
        if (firstSpawn) {
            activeIds.add(npc.nid);
            touched.add(npc.nid);
            active = [...active, npc];
        }
    };
    World.npcs[Symbol.iterator] = function* () {
        if (player && (Math.abs(player.x - centreX) >= 8 || Math.abs(player.z - centreZ) >= 8 || player.level !== centreLevel)) refresh();
        try {
            for (const npc of options.shadow ? allNpcs() : active) {
                if (npc.nid === -1) continue;
                useStream(npc.nid + 1);
                yield npc;
            }
        } finally {
            useStream(0);
        }
    };

    // Scripts an npc runs, now or later from the world queue, draw from that npc's stream.
    const execute = Npc.prototype.executeScript;
    Npc.prototype.executeScript = function (script: any) {
        const before = useStream(this.nid + 1);
        try {
            execute.call(this, script);
        } finally {
            useStream(before);
        }
    };
    const owner = new WeakMap<any, number>();
    const enqueue = World.enqueueScript;
    World.enqueueScript = function (script: any, delay: number) {
        const current = useStream(0);
        useStream(current);
        if (current !== 0 && !owner.has(script)) owner.set(script, current);
        enqueue.call(this, script, delay);
    };
    const run = engine.ScriptRunner.execute;
    engine.ScriptRunner.execute = function (script: any, ...rest: any[]) {
        const stream = owner.get(script);
        if (stream === undefined) return run.call(this, script, ...rest);
        const before = useStream(stream);
        try {
            return run.call(this, script, ...rest);
        } finally {
            useStream(before);
        }
    };

    // ---- end of tick ----

    // Same result as World.processCleanup, without visiting every shop slot and every network
    // buffer in the world each tick.
    const unsettled = new Set<any>();
    if (!options.shadow) World.processCleanup = function () {
        const tick = this.currentTick;
        for (const zone of this.zonesTracking) zone.reset();
        this.zonesTracking.clear();
        for (const p of this.playerLoop.all()) {
            p.resetEntity(false);
            for (const inv of p.invs.values()) inv?.resetTracking();
        }
        for (const npc of this.npcs) npc.resetEntity(false);
        for (const inv of this.invs) {
            if (!inv.update) continue;
            inv.resetTracking();
            unsettled.add(inv);
        }
        for (const inv of unsettled) if (restock(inv, tick, World.constructor.INV_STOCKRATE)) unsettled.delete(inv);
        // clears packet scratch space; nothing in the game reads it
        if (tick % 64 === 0) rsbuf.cleanup();
    };

    // one tick of restocking; true once the shop is back to its normal stock
    function restock(inv: any, tick: number, junkRate: number): boolean {
        const type = InvType.get(inv.type);
        if (!type.restock || !type.stockcount || !type.stockrate) return true;
        let settled = true;
        for (let slot = 0; slot < inv.items.length; slot++) {
            const item = inv.items[slot];
            if (!item) continue;
            const normal = type.stockcount[slot];
            const now = tick % type.stockrate[slot] === 0;
            if (item.count !== normal || (type.allstock && !normal)) settled = false;
            if (item.count < normal && now) inv.add(item.id, 1, slot);
            else if (item.count > normal && now) inv.remove(item.id, 1, slot);
            else if (type.allstock && !normal && tick % junkRate === 0) inv.remove(item.id, 1, slot);
            else continue;
            inv.update = true;
        }
        return settled;
    }

    // ---- reset ----

    function removePlayer() {
        if (!player) return;
        if (player.slot !== -1 && World.players[player.slot] === player) {
            rsbuf.removePlayer(player.slot);
            zoneOf(player.x, player.z, player.level).leave(player);
            delete World.players[player.slot];
            player.unlink();
        }
        World.newPlayers.delete(player);
        player = null;
    }

    function resetNpcs() {
        const affected = new Set<any>();
        for (const nid of touched) {
            const npc = World.npcs.get(nid);
            if (npc?.isActive) {
                const zone = zoneOf(npc.x, npc.z, npc.level);
                zone.leave(npc);
                affected.add(zone);
            }
            rsbuf.removeNpc(nid);
            World.npcs.remove(nid);
            if (spawns[nid]) affected.add(zoneOf(spawns[nid].x, spawns[nid].z, spawns[nid].level));
        }
        const order = [...touched].filter(nid => spawns[nid]).sort((a, b) => a - b);
        for (const nid of order) {
            const s = spawns[nid];
            stockAddNpc(new Npc(s.level, s.x, s.z, s.width, s.length, s.lifecycle, s.nid, s.type, s.blockWalk));
        }
        World.npcs.lastUsedIndex = lastNid;
        // zones list npcs in the order they arrived; put that back to load order
        for (const zone of affected) {
            for (const npc of [...zone.npcs.all()]) zone.leave(npc);
            for (const nid of spawnsByZone.get(zone) ?? []) zone.enter(World.npcs.get(nid));
        }
        // Spawn scripts run on the first tick of a server. Run them here, always from the same
        // seed, so an npc's starting state doesn't depend on which others were reset with it.
        engine.seed(0);
        for (const request of World.npcEventQueue.all()) {
            request.unlink();
            engine.inGame(() => request.npc.executeScript(engine.ScriptRunner.init(request.script, request.npc)));
        }
        touched.clear();
        activeIds.clear();
        active = [];
        centreX = centreZ = -1e9;
    }
    const plainAddNpc = Object.getPrototypeOf(World).addNpc;
    const stockAddNpc = (npc: any) => plainAddNpc.call(World, npc, -1, true);

    function resetZones() {
        for (const zone of dirtyZones) {
            zone.reset();
            const base = statics.get(zone);
            for (const loc of [...zone.locs.all()]) loc.unlink();
            for (const obj of [...zone.objs.all()]) obj.unlink();
            zone.locsCount = base?.locs.length ?? 0;
            zone.objsCount = base?.objs.length ?? 0;
            base?.locs.forEach((loc, i) => {
                loc.currentInfo = base.info[i];
                still(loc);
                zone.locs.addTail(loc);
            });
            base?.objs.forEach((obj, i) => {
                obj.count = base.counts[i];
                obj.receiver64 = -1n;
                obj.reveal = -1;
                obj.lastChange = -1;
                still(obj);
                zone.objs.addTail(obj);
            });
        }
        dirtyZones.clear();
    }
    function still(entity: any) {
        entity.isActive = true;
        entity.eventTracker = null;
        entity.lifecycleTick = -1;
        entity.lastLifecycleTick = -1;
    }

    let pristineFlags: Uint32Array | null = null;
    // returns the zones that were put back
    function reset(): any[] {
        const restored = [...dirtyZones];
        removePlayer();
        World.currentTick = 0;
        World.queue.clear();
        World.npcEventQueue.clear();
        World.objDelayedQueue.clear();
        World.locObjTracker.clear();
        World.zonesTracking.clear();
        resetZones();
        resetNpcs();
        if (pristineFlags) {
            flags.set(pristineFlags);
            for (const index of collision.keys()) if (!loadedCollision.has(index)) collision.delete(index);
        } else {
            pristineFlags = flags.slice();
        }
        World.vars.set(vars);
        World.varsString = varsString.slice();
        World.invs.clear();
        for (let id = 0; id < InvType.count; id++) {
            if (InvType.get(id).scope === InvType.SCOPE_SHARED) World.invs.add(Inventory.fromType(id));
        }
        unsettled.clear();
        World.logoutRequests.clear();
        World.sessionLogs = [];
        World.wealthTransactions = [];
        World.wealthTransactionGroup.clear();
        World.pendingTelemetry = [];
        World.pmCount = 1;
        rsbuf.cleanup();
        return restored;
    }

    // the first reset gives every npc in the world its canonical starting state
    for (const spawn of spawns) if (spawn) touched.add(spawn.nid);
    reset();

    return {
        reset,
        // the player whose surroundings are live
        follow(p: any) {
            player = p;
        },
        get activeNpcs() {
            return active;
        },
        allNpcs
    };
}

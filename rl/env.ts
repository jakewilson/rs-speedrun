// The training environment: the real game, one player, no server.
//
//   const env = await createEnv();
//   let obs = env.reset(save, seed);            // save: player.sav bytes, or null for a new account
//   while (!done) {
//       const action = policy(obs);             // an index where obs.mask is 1
//       const { ticks, reward, done } = env.step(action);
//   }
//
// An action is what a click is in the client: an option on something visible, an item or
// spell used on something, an interface button, a walk. Each goes through the engine's own
// packet handler, so anything the server would refuse is refused here. step() then runs
// ticks until there is something new to decide.
import { loadEngine } from './engine.ts';
import { MAX_TOTAL, Reward, SKILLS } from './reward.ts';
import { prepareWorld } from './world.ts';

// ---- observation layout ----

// Every visible thing is one row. Rows of a kind are contiguous and capped.
export const KIND = { NONE: 0, NPC: 1, LOC: 2, GROUND: 3, ITEM: 4, STORED: 5, BUTTON: 6 };
const CAPS = { npc: 24, loc: 40, ground: 16, item: 42, stored: 126, button: 72 };
export const ENTITIES = 320;
export const ENTITY_IDS = 2; // kind, type id (npc, loc, item or button)
export const ENTITY_FEATURES = 10; // dx, dz, distance, hp, amount, slot, targeted, selected, fighting me, usable
export const SELF_FEATURES = 72;
export const SELF_IDS = 6; // map square, level, main/chat/side interface, selected item or spell

// ---- action layout: a row and one of 8 verbs, or one of 64 global actions ----

export const VERBS = 8; // 0-4 the right-click options, 5 use the selection on it, 6 select it, 7 press it
const USE = 5;
const SELECT = 6;
const PRESS = 7;
export const GLOBALS = 64;
const WAIT = 0;
const CONTINUE = 1;
const CLOSE = 2;
const COUNT = 3; // 9 amounts for "how many?" prompts
const COUNTS = [1, 2, 5, 10, 14, 28, 100, 1000, 0x7fffffff];
const WALK = 16; // 16 directions at 3 distances
const WALKS = [4, 12, 36];
export const ACTIONS = ENTITIES * VERBS + GLOBALS;

const VIEW = 24; // tiles
const MAX_TICKS = 50; // longest a single action runs before asking again

export type Observation = {
    ids: Int32Array; // ENTITIES x ENTITY_IDS
    features: Float32Array; // ENTITIES x ENTITY_FEATURES
    selfIds: Int32Array;
    self: Float32Array;
    mask: Uint8Array; // ACTIONS
};

export type Step = {
    obs: Observation;
    ticks: number;
    reward: number;
    done: boolean;
    // for the discovery learner and for logs, never for the policy
    info: { xp: Float64Array; varsChanged: number[]; died: boolean; accepted: boolean; messages: string[] };
};

export type Env = Awaited<ReturnType<typeof createEnv>>;

export async function createEnv(options: { rates?: number[]; target?: number; shadow?: boolean } = {}) {
    const engine = await loadEngine();
    const { World, rsbuf, load } = engine;
    const world = await prepareWorld(engine, { shadow: options.shadow });

    const config = async (name: string) => (await load(`cache/config/${name}.ts`)).default;
    const NpcType = await config('NpcType');
    const LocType = await config('LocType');
    const ObjType = await config('ObjType');
    const Component = await config('Component');
    const ScriptProvider = (await load('engine/script/ScriptProvider.ts')).default;
    const Trigger = (await load('engine/script/ServerTriggerType.ts')).default;
    const ScriptState = (await load('engine/script/ScriptState.ts')).default;
    const { findPath, findPathToEntity, findPathToLoc } = await load('engine/GameMap.ts');
    const { getExpByLevel } = await load('engine/entity/Player.ts');
    const message: Record<string, { Message: any; handler: any }> = {};
    for (const name of ['MoveClick', 'OpNpc', 'OpNpcU', 'OpNpcT', 'OpLoc', 'OpLocU', 'OpLocT', 'OpObj', 'OpObjT', 'OpHeld', 'OpHeldU', 'OpHeldT', 'IfButton', 'InvButton', 'ResumePauseButton', 'ResumePCountDialog', 'CloseModal']) {
        message[name] = {
            Message: (await load(`network/game/client/model/${name}.ts`)).default,
            handler: new (await load(`network/game/client/handler/${name}Handler.ts`)).default()
        };
    }

    const reward = new Reward(getExpByLevel(99) / 10, options.rates);
    const target = options.target ?? MAX_TOTAL;

    // ---- interfaces ----

    // Buttons and inventories by the interface they belong to. A button with no script behind
    // it does nothing, so it isn't offered.
    type Button = { com: any; spell: boolean };
    const buttonsOf = new Map<number, Button[]>();
    const parentOf = new Map<number, number>();
    for (let id = 0; id < Component.components.length; id++) {
        const com = Component.get(id);
        if (!com) continue;
        for (const child of com.childId ?? []) parentOf.set(child, id);
        const spell = com.buttonType === Component.TARGET_BUTTON;
        const plain = [Component.BUTTON, Component.TOGGLE_BUTTON, Component.SELECT_BUTTON].includes(com.buttonType);
        if (!spell && !plain) continue;
        if (!buttonsOf.has(com.rootLayer)) buttonsOf.set(com.rootLayer, []);
        buttonsOf.get(com.rootLayer)!.push({ com, spell });
    }
    // Tabs a player uses to play: combat style, inventory, equipment, prayer, magic, controls.
    // Left out: skills, quest journal (text), friends, ignore, logout, options, music.
    const TABS = [0, 3, 4, 5, 6, 12];

    // ---- episode state ----

    let player: any = null;
    let queue: any[] = []; // messages the client has "sent"
    let selected: { kind: 'item'; obj: number; slot: number; com: number } | { kind: 'spell'; com: number; mask: number } | null = null;
    let hidden = new Map<number, boolean>();
    let messages: string[] = [];
    let rows: any[] = []; // what each entity row refers to
    let done = false;

    const obs: Observation = {
        ids: new Int32Array(ENTITIES * ENTITY_IDS),
        features: new Float32Array(ENTITIES * ENTITY_FEATURES),
        selfIds: new Int32Array(SELF_IDS),
        self: new Float32Array(SELF_FEATURES),
        mask: new Uint8Array(ACTIONS)
    };

    function reset(save: Uint8Array | null, seed: number): Observation {
        for (const zone of world.reset()) locCache.delete(zone);
        engine.seed(seed);
        const socket = new engine.MemorySocket();
        player = engine.PlayerLoading.load('learner', new engine.Packet(save ? save.slice() : new Uint8Array()), socket);
        player.members = true;
        player.reconnecting = false;
        (socket as any).state = 1;
        queue = [];
        selected = null;
        hidden = new Map();
        messages = [];
        done = false;
        // Takes messages from the queue the way NetworkPlayer.read takes packets.
        player.read = () => {
            const next = queue.shift();
            if (!next) return false;
            accepted = message[next.name].handler.handle(next.message, player);
            if (accepted) {
                player.userLimit++;
                player.lastActiveTick = World.currentTick;
            } else {
                player.clientLimit++;
            }
            return true;
        };
        const write = player.write;
        player.write = function (out: any) {
            const type = out.constructor.name;
            if (type === 'IfSetHide') hidden.set(out.component, out.hidden);
            write.call(this, out);
        };
        const say = player.messageGame;
        player.messageGame = function (text: string) {
            messages.push(text);
            say.call(this, text);
        };
        world.follow(player);
        World.newPlayers.add(player);
        tick();
        tick();
        return observe();
    }

    function tick() {
        player.lastConnected = player.lastResponse = World.currentTick;
        engine.tick();
    }

    let accepted = false;
    const send = (name: string, ...args: any[]) => queue.push({ name, message: new message[name].Message(...args) });

    // ---- observe ----

    const componentShown = (id: number): boolean => {
        for (let at: number | undefined = id; at !== undefined; at = parentOf.get(at)) {
            if (hidden.get(at) ?? Component.get(at)?.hide) return false;
        }
        return true;
    };

    // Locs with something to click, per zone, rebuilt when the zone changes.
    const locCache = new Map<any, any[]>();
    const trackZone = World.trackZone;
    World.trackZone = function (zone: any) {
        locCache.delete(zone);
        trackZone.call(this, zone);
    };
    function locsIn(zone: any): any[] {
        let list = locCache.get(zone);
        if (!list) {
            list = [...zone.locs.all()].filter(loc => {
                if (!loc.isActive) return false;
                const type = LocType.get(loc.type);
                return type.name || type.op || type.multivarbit !== -1;
            });
            locCache.set(zone, list);
        }
        return list;
    }

    // some locs change with the player's progress
    function locTypeFor(loc: any): any {
        const type = LocType.get(loc.type);
        if (type.multivarbit === -1) return type;
        const state = player.getVarBit(type.multivarbit);
        return state >= 0 && state < type.multiloc.length && type.multiloc[state] !== -1 ? LocType.get(type.multiloc[state]) : type;
    }

    const allowed = (options: any[] | null, i: number) => !!options?.[i] && options[i] !== 'hidden';

    function observe(): Observation {
        obs.ids.fill(0);
        obs.features.fill(0);
        obs.mask.fill(0);
        rows = [];
        const { ids, features, mask } = obs;
        const me = player;
        const modal = me.modalMain !== -1;
        const canAct = !me.delayed;
        const scenery = canAct && !modal;
        const spellMask = selected?.kind === 'spell' ? selected.mask : 0;
        const using = selected?.kind === 'item';

        const add = (kind: number, type: number, ref: any, dx: number, dz: number, amount: number, slot: number) => {
            const row = rows.length;
            rows.push(ref);
            ids[row * ENTITY_IDS] = kind;
            ids[row * ENTITY_IDS + 1] = type;
            const f = row * ENTITY_FEATURES;
            features[f] = dx / VIEW;
            features[f + 1] = dz / VIEW;
            features[f + 2] = Math.max(Math.abs(dx), Math.abs(dz)) / VIEW;
            features[f + 4] = Math.log1p(amount) / 16;
            features[f + 5] = slot / 28;
            features[f + 6] = me.target && me.target === ref.entity ? 1 : 0;
            return row;
        };
        const can = (row: number, verb: number) => {
            mask[row * VERBS + verb] = 1;
            features[row * ENTITY_FEATURES + 9] = 1;
        };
        const nearest = (list: any[], cap: number) => {
            for (const e of list) e.d = Math.max(Math.abs(e.entity.x - me.x), Math.abs(e.entity.z - me.z));
            list.sort((a, b) => a.d - b.d);
            return list.length > cap ? list.slice(0, cap) : list;
        };

        // npcs the client has been told about
        const npcs: any[] = [];
        for (const npc of world.activeNpcs) {
            if (npc.isActive && npc.level === me.level && rsbuf.hasNpc(me.slot, npc.nid)) npcs.push({ kind: KIND.NPC, entity: npc });
        }
        for (const ref of nearest(npcs, CAPS.npc)) {
            const npc = ref.entity;
            const row = add(KIND.NPC, npc.type, ref, npc.x - me.x, npc.z - me.z, 0, 0);
            const f = row * ENTITY_FEATURES;
            features[f + 3] = npc.baseLevels[3] ? npc.levels[3] / npc.baseLevels[3] : 0;
            features[f + 8] = npc.target === me ? 1 : 0;
            if (!scenery) continue;
            const type = NpcType.get(npc.type);
            for (let op = 0; op < 5; op++) if (allowed(type.op, op)) can(row, op);
            if (using || spellMask & 2) can(row, USE);
        }

        // scenery and items on the ground
        const locs: any[] = [];
        const ground: any[] = [];
        const perType = new Map<number, number>();
        for (let x = (me.x - VIEW) & ~7; x <= me.x + VIEW; x += 8) {
            for (let z = (me.z - VIEW) & ~7; z <= me.z + VIEW; z += 8) {
                const zone = World.gameMap.getZone(x, z, me.level);
                for (const loc of locsIn(zone)) {
                    if (Math.abs(loc.x - me.x) <= VIEW && Math.abs(loc.z - me.z) <= VIEW) locs.push({ kind: KIND.LOC, entity: loc });
                }
                if (!zone.objsCount) continue;
                for (const obj of zone.objs.all()) {
                    if (obj.isActive && (obj.receiver64 === -1n || obj.receiver64 === me.hash64) && Math.abs(obj.x - me.x) <= VIEW && Math.abs(obj.z - me.z) <= VIEW) {
                        ground.push({ kind: KIND.GROUND, entity: obj });
                    }
                }
            }
        }
        let shown = 0;
        for (const ref of nearest(locs, locs.length)) {
            if (shown >= CAPS.loc) break;
            const loc = ref.entity;
            const type = locTypeFor(loc);
            const seen = perType.get(type.id) ?? 0;
            if (seen >= 4) continue; // four of the same tree is enough
            const hasOption = [0, 1, 2, 3, 4].some(op => allowed(type.op, op));
            if (!hasOption && !type.name) continue;
            perType.set(type.id, seen + 1);
            shown++;
            const row = add(KIND.LOC, type.id, ref, loc.x - me.x, loc.z - me.z, 0, loc.angle);
            if (!scenery) continue;
            for (let op = 0; op < 5; op++) if (allowed(type.op, op)) can(row, op);
            if (using || spellMask & 4) can(row, USE);
        }
        for (const ref of nearest(ground, CAPS.ground)) {
            const obj = ref.entity;
            const row = add(KIND.GROUND, obj.type, ref, obj.x - me.x, obj.z - me.z, obj.count, 0);
            if (!scenery) continue;
            const type = ObjType.get(obj.type);
            for (let op = 0; op < 5; op++) if (allowed(type.op, op)) can(row, op);
            if (spellMask & 1) can(row, USE);
        }

        // inventories on screen: held and worn items, bank, shop
        const open = new Set<number>([me.modalMain, me.modalChat, me.modalSide]);
        if (me.modalSide === -1) for (const tab of TABS) open.add(me.tabs[tab]);
        open.delete(-1);
        let items = 0;
        let stored = 0;
        for (const listener of me.invListeners) {
            const com = Component.get(listener.com);
            if (!com || !open.has(com.rootLayer) || !componentShown(com.id)) continue;
            const inv = me.getInventoryFromListener(listener);
            if (!inv) continue;
            const isTab = com.rootLayer !== me.modalMain && com.rootLayer !== me.modalSide;
            for (let slot = 0; slot < inv.items.length; slot++) {
                const item = inv.items[slot];
                if (!item) continue;
                if (isTab ? items >= CAPS.item : stored >= CAPS.stored) break;
                if (isTab) items++;
                else stored++;
                const row = add(isTab ? KIND.ITEM : KIND.STORED, item.id, { kind: KIND.ITEM, obj: item.id, slot, com, count: item.count }, 0, 0, item.count, slot);
                if (selected?.kind === 'item' && selected.slot === slot && selected.com === com.id) features[row * ENTITY_FEATURES + 7] = 1;
                if (!canAct) continue;
                const type = ObjType.get(item.id);
                for (let op = 0; op < 5; op++) if (allowed(com.operable ? type.iop : com.iop, op)) can(row, op);
                if (com.usable) {
                    if (!selected) can(row, SELECT);
                    else if (using ? !(selected.kind === 'item' && selected.slot === slot) : spellMask & 16) can(row, USE);
                }
            }
        }

        // buttons
        let buttons = 0;
        for (const root of [me.modalChat, me.modalMain, me.modalSide, ...(modal ? [] : TABS.map(tab => me.tabs[tab]))]) {
            if (root === -1) continue;
            for (const { com, spell } of buttonsOf.get(root) ?? []) {
                if (buttons >= CAPS.button) break;
                const live = spell || me.resumeButtons.includes(com.id) || ScriptProvider.getByTriggerSpecific(Trigger.IF_BUTTON, com.id, -1);
                if (!live || !componentShown(com.id)) continue;
                buttons++;
                const row = add(KIND.BUTTON, com.id, { kind: KIND.BUTTON, com, spell }, 0, 0, 0, 0);
                if (selected?.kind === 'spell' && selected.com === com.id) features[row * ENTITY_FEATURES + 7] = 1;
                if (!canAct) continue;
                if (!spell) can(row, PRESS);
                else if (!selected && scenery) can(row, SELECT);
            }
        }

        const g = ENTITIES * VERBS;
        const waiting = me.activeScript?.execution;
        mask[g + WAIT] = 1;
        if (waiting === ScriptState.PAUSEBUTTON && me.resumeButtons.length === 0) mask[g + CONTINUE] = 1;
        if (waiting === ScriptState.COUNTDIALOG) for (let i = 0; i < COUNTS.length; i++) mask[g + COUNT + i] = 1;
        if (modal || me.modalChat !== -1) mask[g + CLOSE] = 1;
        if (scenery) for (let i = 0; i < 48; i++) mask[g + WALK + i] = 1;

        // the player
        const s = obs.self;
        s.fill(0);
        for (let i = 0; i < SKILLS.length; i++) {
            const stat = SKILLS[i];
            s[i] = me.levels[stat] / 99;
            s[19 + i] = me.baseLevels[stat] / 99;
            s[38 + i] = Math.min(1, me.stats[stat] / 10 / reward.xpFor99);
        }
        s[57] = me.levels[3] / Math.max(1, me.baseLevels[3]);
        s[58] = me.runenergy / 10000;
        s[59] = (me.x & 63) / 64;
        s[60] = (me.z & 63) / 64;
        s[61] = me.target ? 1 : 0;
        s[62] = me.delayed ? 1 : 0;
        s[63] = me.hasWaypoints() ? 1 : 0;
        s[64] = selected ? 1 : 0;
        s[65] = waiting === ScriptState.PAUSEBUTTON ? 1 : 0;
        s[66] = waiting === ScriptState.COUNTDIALOG ? 1 : 0;
        s[67] = items / 28;
        s[68] = me.x / 4096;
        s[69] = me.z / 12800;
        const si = obs.selfIds;
        si[0] = ((me.x >> 6) << 8) | (me.z >> 6);
        si[1] = me.level;
        si[2] = me.modalMain + 1;
        si[3] = me.modalChat + 1;
        si[4] = me.modalSide + 1;
        si[5] = selected ? (selected.kind === 'item' ? selected.obj + 1 : -selected.com - 1) : 0;
        return obs;
    }

    // ---- act ----

    // The client works out the route and sends it ahead of the click.
    function walk(path: Uint32Array | number[], click: boolean): void {
        if (!path.length) return;
        const points = Array.from(path, (p: number) => ({ x: (p >> 14) & 0x3fff, z: p & 0x3fff }));
        send('MoveClick', points, 1, click);
    }
    function approach(entity: any): void {
        const me = player;
        if (entity.nid !== undefined) walk(findPathToEntity(me.level, me.x, me.z, entity.x, entity.z, 1, entity.width, entity.length), true);
        else if (entity.shape !== undefined) walk(findPathToLoc(me.level, me.x, me.z, entity.x, entity.z, 1, entity.width, entity.length, entity.angle, entity.shape, LocType.get(entity.type).forceapproach), true);
        else walk(findPath(me.level, me.x, me.z, entity.x, entity.z), true);
    }

    function act(action: number): boolean {
        const g = action - ENTITIES * VERBS;
        if (g >= 0) {
            if (g === CONTINUE) send('ResumePauseButton');
            else if (g === CLOSE) send('CloseModal');
            else if (g >= COUNT && g < COUNT + COUNTS.length) send('ResumePCountDialog', COUNTS[g - COUNT]);
            else if (g >= WALK) {
                const i = g - WALK;
                const angle = ((i % 16) * Math.PI) / 8;
                const far = WALKS[(i / 16) | 0];
                walk(findPath(player.level, player.x, player.z, player.x + Math.round(Math.sin(angle) * far), player.z + Math.round(Math.cos(angle) * far)), false);
            }
            if (g !== WAIT) selected = null;
            return true;
        }
        const ref = rows[Math.floor(action / VERBS)];
        const verb = action % VERBS;
        if (verb === SELECT) {
            selected = ref.kind === KIND.BUTTON ? { kind: 'spell', com: ref.com.id, mask: ref.com.actionTarget } : { kind: 'item', obj: ref.obj, slot: ref.slot, com: ref.com.id };
            return false; // choosing what to use takes no time in the client either
        }
        const { entity } = ref;
        const s = selected;
        selected = null;
        if (ref.kind === KIND.BUTTON) send('IfButton', ref.com.id);
        else if (ref.kind === KIND.ITEM) {
            if (verb !== USE) send(ref.com.operable ? 'OpHeld' : 'InvButton', verb + 1, ref.obj, ref.slot, ref.com.id);
            else if (s!.kind === 'item') send('OpHeldU', ref.obj, ref.slot, ref.com.id, s!.obj, s!.slot, s!.com);
            else send('OpHeldT', ref.obj, ref.slot, ref.com.id, s!.com);
        } else {
            approach(entity);
            const at = ref.kind === KIND.NPC ? [entity.nid] : [entity.x, entity.z, entity.type];
            const name = ref.kind === KIND.NPC ? 'OpNpc' : ref.kind === KIND.LOC ? 'OpLoc' : 'OpObj';
            if (verb !== USE) send(name, verb + 1, ...at);
            else if (s!.kind === 'item') send(name + 'U', ...at, s!.obj, s!.slot, s!.com);
            else send(name + 'T', ...at, s!.com);
        }
        return true;
    }

    const xpNow = () => Float64Array.from(player.stats, (v: number) => v / 10);
    const total = () => SKILLS.reduce((sum, stat) => sum + player.baseLevels[stat], 0);
    const interfaces = () => `${player.modalMain},${player.modalChat},${player.modalSide},${player.activeScript?.execution ?? ''}`;
    const busy = () => player.target || player.hasWaypoints() || player.delayed || player.activeScript || player.queue.head() || player.weakQueue.head();
    function carried(): number {
        let sum = 0;
        for (const inv of player.invs.values()) {
            for (let slot = 0; slot < inv.items.length; slot++) {
                const item = inv.items[slot];
                if (item) sum = (Math.imul(sum, 31) + item.id * 7919 + item.count + slot) | 0;
            }
        }
        return sum;
    }

    function step(action: number): Step {
        if (done) throw new Error('episode is over; call reset');
        if (!obs.mask[action]) throw new Error(`action ${action} is not available`);
        const xp0 = xpNow();
        const total0 = total();
        const vars0 = player.vars.slice();
        messages = [];
        accepted = true;
        let ticks = 0;
        let died = false;
        if (act(action)) {
            const items0 = carried();
            const screen0 = interfaces();
            let hp = player.levels[3];
            do {
                tick();
                ticks++;
                if (player.levels[3] <= 0) died = true;
                const hurt = player.levels[3] < hp && player.levels[3] * 2 <= player.baseLevels[3];
                hp = player.levels[3];
                if (hurt || interfaces() !== screen0 || carried() !== items0 || total() !== total0) break;
            } while (ticks < MAX_TICKS && busy());
        }
        const xp = xpNow();
        done = total() >= target;
        const varsChanged: number[] = [];
        for (let i = 0; i < vars0.length; i++) if (player.vars[i] !== vars0[i]) varsChanged.push(i);
        return { obs: observe(), ticks, reward: reward.of(xp0, xp, ticks), done, info: { xp, varsChanged, died, accepted, messages } };
    }

    return {
        reset,
        step,
        observe,
        reward,
        save: (): Uint8Array => player.save(false),
        total,
        get player() {
            return player;
        },
        get rows() {
            return rows;
        },
        obs,
        world,
        engine
    };
}

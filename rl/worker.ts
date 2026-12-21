// One environment for rl/train.py, over two pipes (file descriptors 3 in, 4 out).
//
// Commands, little endian int32: [kind, value, length] then `length` bytes.
//   0 step with action `value`      1 reset with seed `value` from the save that follows (none: new account)
//   2 send the player's save
// Every reply to 0 and 1 is one frame, see `frame`. The reply to 2 is int32 length and the save.
import fs from 'fs';

import { createEnv, ENTITIES, ENTITY_FEATURES, ENTITY_IDS, GLOBALS, SELF_FEATURES, SELF_IDS, VERBS } from './env.ts';

const IN = 3;
const OUT = 4;

function read(length: number): Buffer {
    const buf = Buffer.alloc(length);
    let at = 0;
    while (at < length) {
        const n = fs.readSync(IN, buf, at, length - at, null);
        if (n === 0) process.exit(0); // the trainer is gone
        at += n;
    }
    return buf;
}
function write(buf: Uint8Array): void {
    let at = 0;
    while (at < buf.length) at += fs.writeSync(OUT, buf, at, buf.length - at);
}

const env = await createEnv({ target: Infinity });

// Things worth noticing, as 32-bit keys: a place, an item, a skill level, a game variable's
// value, a kind of thing in view, an option tried on a kind of thing. Each counts once per episode. The trainer counts them over its whole life.
let seen = new Set<number>();
// The low four bits are the kind.
const key = (kind: number, a: number, b = 0) => ((Math.imul(Math.imul(kind + 1, 0x9e3779b1) ^ a, 0x85ebca6b) ^ Math.imul(b + 1, 0xc2b2ae35)) & ~15) | kind;
function notice(vars: number[], tried: number): number[] {
    const p = env.player;
    const found: number[] = [];
    const add = (k: number) => {
        if (seen.has(k)) return;
        seen.add(k);
        found.push(k);
    };
    add(key(0, p.x >> 4, ((p.z >> 4) << 2) | p.level));
    for (let i = 0; i < 21; i++) add(key(1, i, p.baseLevels[i]));
    for (const inv of p.invs.values()) for (const item of inv.items) if (item) add(key(2, item.id));
    for (const id of vars) add(key(3, id, p.vars[id]));
    if (p.modalMain !== -1) add(key(4, p.modalMain));
    if (p.modalChat !== -1) add(key(4, p.modalChat));
    if (tried) add(tried);
    const ids = env.obs.ids;
    for (let row = 0; row < env.rows.length; row++) add(key(5, ids[row * ENTITY_IDS], ids[row * ENTITY_IDS + 1]));
    return found;
}

function frame(ticks: number, flags: number, vars: number[], tried = 0): void {
    const { obs, player } = { obs: env.obs, player: env.player };
    const rows = env.rows.length;
    const novel = notice(vars, tried);
    const parts = [
        Int32Array.of(rows, ticks, flags, novel.length),
        Float64Array.from(player.stats, (v: number) => v / 10),
        obs.selfIds,
        obs.self,
        obs.mask.subarray(ENTITIES * VERBS, ENTITIES * VERBS + GLOBALS),
        obs.ids.subarray(0, rows * ENTITY_IDS),
        obs.features.subarray(0, rows * ENTITY_FEATURES),
        obs.mask.subarray(0, rows * VERBS),
        Int32Array.from(novel)
    ];
    write(Buffer.concat(parts.map(p => Buffer.from(p.buffer, p.byteOffset, p.byteLength))));
}

write(Buffer.from(Int32Array.of(SELF_IDS, SELF_FEATURES, GLOBALS, ENTITY_IDS, ENTITY_FEATURES, VERBS, ENTITIES).buffer));
while (true) {
    const command = read(12);
    const kind = command.readInt32LE(0);
    const value = command.readInt32LE(4);
    const length = command.readInt32LE(8);
    const body = length ? read(length) : null;
    if (kind === 0) {
        const row = (value / VERBS) | 0;
        const tried = row < ENTITIES ? key(6 + (value % VERBS), env.obs.ids[row * ENTITY_IDS], env.obs.ids[row * ENTITY_IDS + 1]) : 0;
        const { ticks, info } = env.step(value);
        frame(ticks, (info.died ? 1 : 0) | (info.accepted ? 2 : 0), info.varsChanged, info.accepted ? tried : 0);
    } else if (kind === 1) {
        seen = new Set();
        env.reset(body ? new Uint8Array(body) : null, value);
        frame(0, 2, []);
    } else {
        const save = env.save();
        write(Buffer.from(Int32Array.of(save.length).buffer));
        write(save);
    }
}

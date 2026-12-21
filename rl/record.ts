// Preload for a stock engine: `bun --preload rl/record.ts <engine>/src/app.ts`.
// Seeds its random numbers and writes one JSONL file (RL_RECORD) with the login, every
// packet the client sent, by tick, and the player's state at the end of every tick.
// rl/replay.ts plays the file back in the training engine and compares.
import fs from 'fs';
import path from 'path';

import { digest } from './digest.ts';
import { inGame, installSeededRandom, seedRandom } from './random.ts';

const file = process.env.RL_RECORD;
if (file) {
    const seed = Number(process.env.RL_SEED ?? 1);
    const src = path.join(process.env.RS_SDK_DIR!, 'server/engine/src');
    installSeededRandom();
    const World = (await import(path.join(src, 'engine/World.ts'))).default as any;
    const { PlayerLoading } = (await import(path.join(src, 'engine/entity/PlayerLoading.ts'))) as any;
    const ScriptRandom = (await import(path.join(src, 'util/JavaRandom.ts'))).default as any;
    const Repository = (await import(path.join(src, 'network/game/client/ClientGameProtRepository.ts'))).default as any;
    const Environment = (await import(path.join(src, 'util/Environment.ts'))).default as any;

    const out = fs.openSync(file, 'w');
    const write = (row: unknown) => fs.writeSync(out, JSON.stringify(row) + '\n');
    let packets: [number, string][] = [];

    const saves = new Map<any, string>();
    const load = PlayerLoading.load;
    PlayerLoading.load = function (name: string, sav: any, client: any) {
        const bytes = Buffer.from(sav.data).toString('base64');
        const player = load.call(this, name, sav, client);
        saves.set(player, bytes);
        return player;
    };

    const getDecoder = Repository.getDecoder;
    Repository.getDecoder = function (prot: any) {
        const decoder = getDecoder.call(this, prot);
        if (!decoder) return decoder;
        return {
            decode(buf: any, length: number) {
                packets.push([prot.id, Buffer.from(buf.data.subarray(buf.pos, buf.pos + length)).toString('base64')]);
                return decoder.decode(buf, length);
            }
        };
    };

    const logins = World.processLogins;
    World.processLogins = function () {
        for (const player of this.newPlayers) {
            write({
                t: 'login', tick: this.currentTick, username: player.username, save: saves.get(player),
                ip: player.client.remoteAddress, staff: player.staffModLevel, lowMemory: player.lowMemory,
                members: player.members, messageCount: player.messageCount, reconnecting: player.reconnecting
            });
        }
        return logins.call(this);
    };

    const cycle = World.cycle;
    let seeded = false;
    World.cycle = function () {
        if (!seeded) {
            seeded = true;
            seedRandom(seed, ScriptRandom);
            write({ t: 'start', seed, tick: this.currentTick, tickRate: this.tickRate, node: Environment.node, exchange: Environment.GE_ENABLED });
        }
        const tick = this.currentTick;
        packets = [];
        inGame(() => cycle.call(this));
        for (const player of this.playerLoop.all()) {
            write({ t: 'tick', tick, p: packets.length ? packets : undefined, s: digest(player) });
        }
    };
}

// Loads the rs-sdk engine into this process with no server, sockets, worker threads or
// timers. The checkout is never modified: files the engine writes go to a temp folder and
// everything we change is changed on the loaded objects.
import fs from 'fs';
import os from 'os';
import path from 'path';

import { inGame, installSeededRandom, seedRandom } from './random.ts';

export type EngineOptions = {
    // run the Grand Exchange, as the stock engine does. Off for training: an ironman can't use it.
    exchange?: boolean;
    tickRate?: number;
};

export type Engine = Awaited<ReturnType<typeof loadEngine>>;

export async function loadEngine(options: EngineOptions = {}) {
    const sdk = process.env.RS_SDK_DIR ?? path.join(os.homedir(), 'business/rs-sdk');
    const server = path.join(sdk, 'server');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-engine-'));
    fs.mkdirSync(path.join(work, 'engine/data/players/main'), { recursive: true });
    for (const dir of ['content', 'webclient']) fs.symlinkSync(path.join(server, dir), path.join(work, dir));
    for (const dir of ['prisma', 'public', 'view', 'data/pack', 'data/raw', 'data/symbols']) {
        fs.symlinkSync(path.join(server, 'engine', dir), path.join(work, 'engine', dir));
    }
    fs.cpSync(path.join(server, 'engine/data/config'), path.join(work, 'engine/data/config'), { recursive: true });
    process.chdir(path.join(work, 'engine'));
    process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

    process.env.GE_ENABLED = String(options.exchange ?? false);
    process.env.NODE_TICKRATE = String(options.tickRate ?? 20);
    process.env.BUILD_LIVE_RELOAD = 'false';
    process.env.DISABLE_AUDIO = 'true';
    process.env.NODE_PROFANITY_FILTER = 'false';
    process.env.STOP_AT_TOTAL_LEVEL = '';
    process.env.IDLE_STOP_TICKS = '0';
    installSeededRandom();

    const load = async (file: string): Promise<any> => import(path.join(server, 'engine/src', file));
    const World = (await load('engine/World.ts')).default;
    const modules = {
        World,
        PlayerLoading: (await load('engine/entity/PlayerLoading.ts')).PlayerLoading,
        Packet: (await load('io/Packet.ts')).default,
        ClientSocket: (await load('server/ClientSocket.ts')).default,
        ClientGameProt: (await load('network/game/client/ClientGameProt.ts')).default,
        ScriptRandom: (await load('util/JavaRandom.ts')).default,
        ScriptRunner: (await load('engine/script/ScriptRunner.ts')).default,
        rsbuf: await load('network/rsbuf/index.ts'),
        load
    };

    // World starts login, friend and logger threads when it is imported. Nothing here
    // needs their answers.
    const silent = { postMessage() {}, on() {}, terminate() {} };
    for (const name of ['loginThread', 'friendThread', 'loggerThread']) {
        World[name].removeAllListeners?.();
        void World[name].terminate();
        World[name] = silent;
    }
    const noise = (fn: (...a: any[]) => void) => (...a: any[]) => {
        if (typeof a[0] === 'string' && a[0].startsWith('[LOGOUT DEBUG]')) return;
        fn(...a);
    };
    console.warn = noise(console.warn.bind(console));
    console.log = noise(console.log.bind(console));

    await World.start(false, false);

    // cycle() re-arms itself with setTimeout. We call it, so while it runs that is a no-op.
    const timer = globalThis.setTimeout;
    const idle = (() => 0) as unknown as typeof setTimeout;
    const cycle = World.cycle;
    const tick = () => {
        World.nextTick = Number.MAX_SAFE_INTEGER;
        globalThis.setTimeout = idle;
        try {
            inGame(() => cycle.call(World));
        } finally {
            globalThis.setTimeout = timer;
        }
    };

    // A socket that lives in memory: input is queued by us, output is dropped.
    class MemorySocket extends modules.ClientSocket {
        override remoteAddress = '127.0.0.1';
        closed = false;
        send(_: Uint8Array) {}
        close() {
            this.closed = true;
        }
        terminate() {
            this.closed = true;
        }
        // one packet as the client would send it, before encryption
        push(opcode: number, payload: Uint8Array) {
            const length = modules.ClientGameProt.byId[opcode].length;
            const head = length === -1 ? [opcode, payload.length] : length === -2 ? [opcode, payload.length >> 8, payload.length & 255] : [opcode];
            (this as any).buffer(Buffer.from([...head, ...payload]));
        }
    }

    return {
        ...modules,
        MemorySocket,
        tick,
        inGame,
        seed: (seed: number) => seedRandom(seed, modules.ScriptRandom)
    };
}

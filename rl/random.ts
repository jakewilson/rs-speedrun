// The engine draws random numbers from Math.random and from JavaRandom. To repeat a run,
// both are seeded, and Math.random is only seeded while World.cycle() is running, so
// sockets, timers and ids outside the game logic can't shift the sequence.
//
// Stream 0 is the game's. Training also gives each npc its own (npc id + 1), so what an npc
// on the other side of the map does never changes the numbers the player gets.
const states = new Uint32Array(16385);
let stream = 0;
let depth = 0;
const native = Math.random;

export function installSeededRandom(): void {
    Math.random = () => {
        if (depth === 0) return native();
        const state = (states[stream] = states[stream] + 0x6d2b79f5);
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function seedRandom(seed: number, scriptRandom: any): void {
    states[0] = seed;
    for (let i = 1; i < states.length; i++) {
        let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(seed + 1, 0xc2b2ae35);
        h = Math.imul(h ^ (h >>> 13), 0x27d4eb2f);
        states[i] = h ^ (h >>> 15);
    }
    stream = 0;
    scriptRandom.setSeed(seed);
}

// returns the stream that was in use
export function useStream(index: number): number {
    const before = stream;
    stream = index;
    return before;
}

export function inGame<T>(fn: () => T): T {
    depth++;
    try {
        return fn();
    } finally {
        depth--;
    }
}

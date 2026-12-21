// Checks on the environment itself. rl/replay.ts checks it against the stock engine.
//
//   bun rl/check.ts reset <save> <other save>   an episode after a reset equals the same episode in
//                                               a fresh process, even with other play in between
//   bun rl/check.ts skip <save> <what> <verb>   play with far npcs skipped equals play with every
//                                               npc processed ("shadow"); what: npc or loc name
import fs from 'fs';

import { digest } from './digest.ts';
import { ACTIONS, createEnv, ENTITIES, KIND, VERBS, type Env } from './env.ts';

const [mode, ...args] = process.argv.slice(2);
const read = (file: string) => new Uint8Array(fs.readFileSync(fs.realpathSync(file)));

function hasher() {
    const h = new Bun.CryptoHasher('sha1');
    return { add: (s: string) => h.update(s), end: () => h.digest('hex').slice(0, 12) };
}

// random legal play, hashing the player, every reward and every observation
function episode(env: Env, save: Uint8Array, seed: number, steps: number) {
    let state = seed;
    const h = hasher();
    let obs = env.reset(save, seed);
    let ticks = 0;
    for (let i = 0; i < steps; i++) {
        const open: number[] = [];
        for (let a = 0; a < ACTIONS; a++) if (obs.mask[a]) open.push(a);
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        const r = env.step(open[(state >>> 8) % open.length]);
        obs = r.obs;
        ticks += r.ticks;
        h.add(digest(env.player) + r.reward + obs.ids.join() + obs.features.join() + obs.mask.join(''));
    }
    return `${ticks}:${h.end()}`;
}

// keep doing one thing to the nearest thing of that name
async function repeat(env: Env, save: Uint8Array, seed: number, what: string, verb: number, ticks: number) {
    const NpcType = (await env.engine.load('cache/config/NpcType.ts')).default;
    const LocType = (await env.engine.load('cache/config/LocType.ts')).default;
    let obs = env.reset(save, seed);
    const digests: string[] = [];
    const xp0 = env.player.stats.reduce((a: number, b: number) => a + b, 0);
    let clicks = 0;
    let n = 0;
    while (n < ticks) {
        let action = ENTITIES * VERBS; // wait
        for (let row = 0; row < env.rows.length; row++) {
            const { kind, entity } = env.rows[row];
            const name = kind === KIND.NPC ? NpcType.get(entity.type).name : kind === KIND.LOC ? LocType.get(entity.type).name : '';
            if (name?.toLowerCase() !== what || !obs.mask[row * VERBS + verb]) continue;
            action = row * VERBS + verb;
            clicks++;
            break;
        }
        const r = env.step(action);
        obs = r.obs;
        n += r.ticks;
        digests.push(`${env.engine.World.currentTick} ${digest(env.player)}`);
    }
    return { digests, clicks, ticks: n, xp: (env.player.stats.reduce((a: number, b: number) => a + b, 0) - xp0) / 10 };
}

const child = (...a: string[]) => {
    const run = Bun.spawn(['bun', import.meta.path, ...a], { stdout: 'pipe', stderr: 'ignore' });
    return new Response(run.stdout).text().then(t => t.split('\n').find(l => l.startsWith('=>'))?.slice(2) ?? 'crashed');
};

if (mode === 'episode') {
    const env = await createEnv();
    console.log('=>' + episode(env, read(args[0]), 7, 400));
} else if (mode === 'reset') {
    const fresh = child('episode', args[0]);
    const env = await createEnv();
    const first = episode(env, read(args[0]), 7, 400);
    episode(env, read(args[1]), 99, 600);
    episode(env, read(args[0]), 98, 600);
    const again = episode(env, read(args[0]), 7, 400);
    const ok = first === again && first === (await fresh);
    console.log(JSON.stringify({ check: 'reset', ok, first, again, fresh: await fresh }));
    process.exit(ok ? 0 : 1);
} else if (mode === 'repeat') {
    const [save, what, verb, shadow, ticks] = args;
    const env = await createEnv({ shadow: shadow === 'shadow' });
    console.log('=>' + JSON.stringify(await repeat(env, read(save), 5, what, Number(verb), Number(ticks))));
} else if (mode === 'skip') {
    const [save, what, verb, ticks = '1500'] = args;
    const [a, b] = (await Promise.all([child('repeat', save, what, verb, 'skip', ticks), child('repeat', save, what, verb, 'shadow', ticks)])).map(t => (t === 'crashed' ? null : JSON.parse(t)));
    const at = a && b ? a.digests.findIndex((d: string, i: number) => d !== b.digests[i]) : -2;
    const ok = at === -1 && a.digests.length === b.digests.length && a.xp > 0; // no xp means nothing was tested
    console.log(JSON.stringify({ check: 'skip', what, ok, ticks: a?.ticks, clicks: a?.clicks, xp: a?.xp, shadowXp: b?.xp, firstDifference: at >= 0 ? { step: at, skip: a.digests[at], shadow: b.digests[at] } : undefined }));
    process.exit(ok ? 0 : 1);
}
process.exit(0);

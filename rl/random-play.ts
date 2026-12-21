// Random legal play: finds crashes and measures speed. bun rl/random-play.ts [save|-] [seed] [seconds]
import fs from 'fs';

import { ACTIONS, createEnv } from './env.ts';

const [file = '-', seed = '1', seconds = '10'] = process.argv.slice(2);
const save = file === '-' ? null : new Uint8Array(fs.readFileSync(fs.realpathSync(file)));
const env = await createEnv();
let state = Number(seed);
const random = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) / 0x1000000;
};
let obs = env.reset(save, Number(seed));
let ticks = 0;
let steps = 0;
let refused = 0;
let deaths = 0;
let reward = 0;
const cpu0 = process.cpuUsage();
const t0 = performance.now();
while (performance.now() - t0 < Number(seconds) * 1000) {
    const open: number[] = [];
    for (let i = 0; i < ACTIONS; i++) if (obs.mask[i]) open.push(i);
    const result = env.step(open[Math.floor(random() * open.length)]);
    obs = result.obs;
    ticks += result.ticks;
    steps++;
    reward += result.reward;
    if (!result.info.accepted) refused++;
    if (result.info.died) deaths++;
}
const wall = (performance.now() - t0) / 1000;
const cpu = process.cpuUsage(cpu0);
const e = env.player;
console.log(JSON.stringify({ steps, ticks, ticksPerSecond: Math.round(ticks / wall), ticksPerCpuSecond: Math.round((ticks / (cpu.user + cpu.system)) * 1e6), stepsPerSecond: Math.round(steps / wall), refused, deaths, reward: +reward.toFixed(1), total: env.total(), at: [e.x, e.z, e.level], rssMb: Math.round(process.memoryUsage().rss / 1e6) }));
process.exit(0);

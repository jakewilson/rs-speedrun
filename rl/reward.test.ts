import { expect, test } from 'bun:test';

import { MAX_TOTAL, Reward, SKILLS } from './reward.ts';

const xp99 = 1000;
const zero = () => new Float64Array(21);

test('19 skills, 1,881 total', () => {
    expect(SKILLS.length).toBe(19);
    expect(MAX_TOTAL).toBe(1881);
});

test('a whole run is worth a constant minus its ticks, whatever the order', () => {
    const reward = new Reward(xp99, SKILLS.map((_, i) => i + 1));
    const play = (order: number[], ticks: number) => {
        let xp = zero();
        let sum = 0;
        for (const stat of order) {
            const next = xp.slice();
            next[stat] = xp99 + 500; // overshoot
            sum += reward.of(xp, next, ticks);
            xp = next;
        }
        return sum;
    };
    const quick = play(SKILLS, 10);
    expect(play([...SKILLS].reverse(), 10)).toBeCloseTo(quick, 9);
    expect(quick - play(SKILLS, 20)).toBeCloseTo((19 * 10) / 1000, 9);
});

test('xp past 99 and in unused stats is worth nothing', () => {
    const reward = new Reward(xp99);
    const done = zero().fill(xp99);
    const more = done.slice();
    more[0] = 5000;
    more[18] = 5000;
    expect(reward.of(done, more, 0)).toBe(0);
});

test('xp in a slow skill is worth more', () => {
    const rates = SKILLS.map(() => 10);
    rates[0] = 1;
    const reward = new Reward(xp99, rates);
    const gain = (stat: number) => {
        const xp = zero();
        xp[stat] = 100;
        return reward.of(zero(), xp, 0);
    };
    expect(gain(0)).toBeCloseTo(10 * gain(1), 9);
});

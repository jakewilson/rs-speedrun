// The training reward from docs/rl-plan.md:
//
//   reward = -ticks/1000 + value(after) - value(before)
//   value  = -(1/1000) * sum over the 19 skills of (xp still needed for 99) / rate
//
// `rates` are the best XP per tick the model has itself measured, per skill, frozen for a
// training round. Before it has measured anything every skill gets the same placeholder.
// The value term telescopes: over a whole run it adds up to a constant, so the best policy
// under this reward is the one that maxes in the fewest ticks.
export const SKILLS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 20]; // engine stat ids
export const MAX_TOTAL = SKILLS.length * 99;
export const PLACEHOLDER_RATE = 10;

export class Reward {
    constructor(
        readonly xpFor99: number,
        readonly rates: number[] = SKILLS.map(() => PLACEHOLDER_RATE)
    ) {
        if (rates.length !== SKILLS.length || rates.some(r => !(r > 0))) throw new Error('need one positive rate per skill');
    }

    // xp by engine stat id
    value(xp: ArrayLike<number>): number {
        let ticks = 0;
        SKILLS.forEach((stat, i) => {
            ticks += Math.max(0, this.xpFor99 - xp[stat]) / this.rates[i];
        });
        return -ticks / 1000;
    }

    of(before: ArrayLike<number>, after: ArrayLike<number>, ticks: number): number {
        return -ticks / 1000 + this.value(after) - this.value(before);
    }
}

// One line per tick describing everything about a player that parity cares about.
// Used by the recorder (inside a stock engine) and the replay (inside ours).
export function digest(player: any): string {
    const invs: string[] = [];
    for (const [id, inv] of [...player.invs.entries()].sort((a, b) => a[0] - b[0])) {
        const items: string[] = [];
        for (let slot = 0; slot < inv.items.length; slot++) {
            const item = inv.items[slot];
            if (item) items.push(`${slot}:${item.id}x${item.count}`);
        }
        if (items.length) invs.push(`${id}[${items.join(' ')}]`);
    }
    return [
        `${player.x},${player.z},${player.level}`,
        Array.from(player.stats).join(','),
        Array.from(player.levels).join(','),
        `run${player.runenergy}`,
        `modal${player.modalMain},${player.modalChat},${player.modalSide}`,
        `vars${hash(player.vars)}`,
        invs.join('|')
    ].join(';');
}

function hash(values: ArrayLike<number>): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < values.length; i++) h = Math.imul(h ^ (values[i] | 0), 0x01000193) >>> 0;
    return h.toString(36);
}

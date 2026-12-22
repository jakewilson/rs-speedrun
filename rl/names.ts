// Writes the names and right-click options of npcs, scenery, items and interface buttons as
// JSON { names, ops }, keyed "<kind>:<id>"
// with the kinds of env.ts (1 npc, 2 scenery, 3 ground item, 4 held item, 5 stored item,
// 6 button). Only people read these: evaluations and the dashboard. The model never sees names.
//
//   bun rl/names.ts <out.json>
import path from 'path';

import { loadEngine } from './engine.ts';

const out = path.resolve(process.argv[2]); // before the engine changes folder
const engine = await loadEngine();
const config = async (file: string) => (await engine.load(`cache/config/${file}.ts`)).default;
const [Npc, Loc, Obj, Component] = await Promise.all(['NpcType', 'LocType', 'ObjType', 'Component'].map(config));
const names: Record<string, string> = {};
const ops: Record<string, (string | null)[]> = {}; // right-click options, in verb order
const keep = (o: (string | null)[] | null | undefined) => (o ?? []).slice(0, 5).map(x => x ?? null);
for (let id = 0; id < Npc.count; id++) {
    const name = Npc.get(id)?.name;
    if (name) {
        names[`1:${id}`] = name;
        ops[`1:${id}`] = keep(Npc.get(id).op);
    }
}
for (let id = 0; id < Loc.count; id++) {
    const type = Loc.get(id);
    if (type?.name) {
        names[`2:${id}`] = type.name;
        ops[`2:${id}`] = keep(type.op);
    }
}
for (let id = 0; id < Obj.count; id++) {
    const type = Obj.get(id);
    if (!type?.name) continue;
    for (const kind of [3, 4, 5]) names[`${kind}:${id}`] = type.name;
    ops[`3:${id}`] = keep(type.op);
    ops[`4:${id}`] = keep(type.iop);
}
for (let id = 0; id < (Component.count ?? (Component as any).components.length); id++) {
    const name = Component.get(id)?.comName;
    if (name) names[`6:${id}`] = name;
}
await Bun.write(out, JSON.stringify({ names, ops }));
console.log(`${Object.keys(names).length} names`);
process.exit(0);

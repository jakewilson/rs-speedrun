// Records the parity set: short stretches of real scripted play on stock engines.
//
//   RL_RECORD_DIR=$PWD/recordings RS_SPEEDRUN_PORT=7795 RS_SDK_DIR=... bun server.ts   # in one shell
//   KIT=<maxkit> QUEST_KIT=<kit with the quest steps> bun rl/record-set.ts <checkpoints folder>
//
// Existing recordings are skipped. The scripts only play here so there is something to
// compare; the model never sees them or the recordings.
import fs from 'fs';
import path from 'path';

const app = `http://localhost:${process.env.RS_SPEEDRUN_PORT ?? 7795}`;
const source = path.resolve(process.argv[2]);
const root = path.join(import.meta.dir, '..');
const limit = Number(process.env.TICKS ?? 2500);
const kit = process.env.KIT!;
const questKit = process.env.QUEST_KIT ?? kit;

const set: [string, string, string][] = [
    ['rlchicken', 'maxrun16/chickens', kit], ['rlshrimp', 'maxrun16/shrimp', kit], ['rlfly', 'maxrun16/fly', kit],
    ['rlthieve', 'maxrun16/thieve', kit], ['rlgnome', 'maxrun16/agility_gnome', kit], ['rlrmquest', 'maxrun16/rmquest', kit],
    ['rlrcair', 'maxrun16/rc_air', kit], ['rldruid', 'maxrun16/druid', kit], ['rldruids', 'maxrun16/druids', kit],
    ['rlmagic', 'maxrun16/magic_25', kit], ['rlrcearth', 'maxrun16/rc_earth', kit], ['rlwcfm', 'maxrun16/wcfm', kit],
    ['rlfletch', 'maxrun16/fletch', kit], ['rlalch', 'maxrun16/alch', kit], ['rlwool', 'maxrun16/wool', kit],
    ['rlsmith', 'maxrun16/smith', kit], ['rliron', 'maxrun16/smith_iron', kit], ['rlgear', 'maxrun16/gear', kit],
    ['rleggs', 'maxrun16/gather_eggs', kit], ['rlwild', 'maxrun16/agility_wild', kit], ['rlgiants', 'maxrun16/giants', kit],
    ['rlranged', 'maxrun16/giants_ranged', kit], ['rlpotions', 'maxrun16/potions', kit], ['rlsquire', 'qxks/q_squire', kit],
    ['rltroll', 'irquest/q_troll', questKit], ['rljungle', 'irquest/q_jungle', questKit], ['rlgrail', 'irquest/q_grail', questKit]
];

async function api(method: string, url: string, body?: unknown): Promise<any> {
    const res = await fetch(app + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return res.json().catch(() => null);
}

const queue = set.filter(([name]) => !fs.existsSync(path.join(root, 'recordings', `${name}.jsonl`)));
async function worker() {
    for (let job = queue.shift(); job; job = queue.shift()) {
        const [name, checkpoint, folder] = job;
        const to = path.join(root, 'checkpoints', checkpoint);
        if (!fs.existsSync(to)) fs.cpSync(path.join(source, checkpoint), to, { recursive: true });
        const made = await api('POST', '/api/runs', { name, checkpoint, script: path.join(folder, 'speedrun.sh'), stopAfterTicks: limit, tickRate: 20 });
        if (made?.error) {
            console.log(name, made.error);
            continue;
        }
        const t0 = Date.now();
        let state = '';
        while (Date.now() - t0 < 300_000) {
            await Bun.sleep(1000);
            const runs = await api('GET', '/api/runs');
            state = (Array.isArray(runs) ? runs : runs.runs).find((r: any) => r.id === name)?.state;
            if (['stopped', 'error', 'finished'].includes(state)) break;
        }
        const file = path.join(root, 'recordings', `${name}.jsonl`);
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
        console.log(name, state, `${Math.round((Date.now() - t0) / 1000)}s`, 'ticks', lines.filter(l => l.startsWith('{"t":"tick"')).length, 'with packets', lines.filter(l => l.includes('"p":[')).length);
    }
}
await Promise.all([worker(), worker()]);

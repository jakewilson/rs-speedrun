// Stop hook: before Claude ends a turn, list rs-speedrun / rs-sdk processes this session started that
// are still running (engines, gateways, lite clients, scripts, observers,
// supervisors, replay or findings watchers, test managers, headless Chrome). A process is this session's
// when its environment carries this session's CLAUDE_CODE_SESSION_ID (read with ps -E), so another
// session's runs are left alone. Each engine burns about
// 90% of a core on the 8-core Mac, so strays slow every other run.
//
// Not listed: processes of runs the manager on :7790 reports as running or paused (timed runs and
// batch replays), the manager itself, and any process whose command contains a line of
// ~/business/rs-speedrun/runs/keep-processes (one substring per line, e.g. "maxiron"), with its process group.
// It blocks the stop once (not again while stop_hook_active), so Claude stops what it started or says
// why it stays up.
import { existsSync, readFileSync } from 'fs';
import { spawnSync } from 'child_process';

const KEEP_FILE = '/Users/jakewilson/business/rs-speedrun/runs/keep-processes';
const RS = /(src\/app\.ts|gateway\.ts|src\/lite\/runner\.ts|speedrun\.sh|observer\.ts|supervisor\.ts|headless\.sh|replay\.ts|findings\.ts|checkpoint\.ts|rs-speedrun\/.*server\.ts|\/bots\/[^ ]+\.ts)/;

const input = JSON.parse((await new Response(Bun.stdin.stream()).text()) || '{}');
if (input.stop_hook_active) process.exit(0);
const sid: string | undefined = input.session_id ?? process.env.CLAUDE_CODE_SESSION_ID;
if (!sid) process.exit(0);

// processes the manager owns for live runs: each is detached, so its group id is the pid it recorded
const keepGroups = new Set<number>();
try {
    const res = await fetch('http://127.0.0.1:7790/api/runs', { signal: AbortSignal.timeout(1500) });
    for (const r of (await res.json()) as any[]) {
        if (!['running', 'paused', 'starting', 'stopping'].includes(r.state)) continue;
        for (const pid of Object.values(r.pids ?? {})) if (typeof pid === 'number') keepGroups.add(pid);
        if (typeof r.scriptGroup === 'number') keepGroups.add(r.scriptGroup);
    }
} catch { /* manager down: nothing to exempt */ }
const lsof = spawnSync('lsof', ['-tiTCP:7790', '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number);
const keepPids = new Set<number>([process.pid, process.ppid, ...lsof]);
const keepWords = existsSync(KEEP_FILE) ? readFileSync(KEEP_FILE, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];

const ps = spawnSync('ps', ['-axww', '-o', 'pid=,pgid=,lstart=,command='], { encoding: 'utf8' }).stdout;
// the same list with each process's environment appended, to see which session started it
const mine = new Set<number>();
for (const line of spawnSync('ps', ['-E', '-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.split('\n')) {
    if (line.includes(`CLAUDE_CODE_SESSION_ID=${sid}`)) mine.add(Number(line.trim().split(/\s+/)[0]));
}
// a kept process keeps its whole group: a timed run's step scripts don't carry the run's name
for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+\w{3} \w{3}\s+\d+ [\d:]+ \d{4}\s+(.*)$/.exec(line);
    if (m && keepWords.some((w) => m[3].includes(w))) keepGroups.add(Number(m[2]));
}
const found: string[] = [];
for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, pidS, pgidS, lstart, cmd] = m;
    const pid = Number(pidS), pgid = Number(pgidS);
    const rs = (/\bbun\b|\/bin\/sh|zsh|bash/.test(cmd) && RS.test(cmd)) || /Google Chrome\.app\/Contents\/MacOS\/Google Chrome .*--headless/.test(cmd);
    if (!rs || keepPids.has(pid) || keepGroups.has(pgid) || keepWords.some((w) => cmd.includes(w))) continue;
    if (!mine.has(pid)) continue;
    found.push(`  ${pid}  started ${lstart.replace(/\s+\d{4}$/, '')}  ${cmd.slice(0, 160)}`);
}
if (found.length) {
    console.log(JSON.stringify({
        decision: 'block',
        reason: `These rs-speedrun/rs-sdk processes were started by this session and are still running:\n${found.join('\n')}\n`
            + `Stop the ones you started and no longer need (kill by pid, then check ps). Leave a timed run, another session's work, or anything the user asked to keep running, and say so in your reply. `
            + `To exempt a long-lived process from this check, add a substring of its command to ${KEEP_FILE}.`
    }));
}

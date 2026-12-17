// Findings: where a run lost ticks, found from its own logs, so nobody has to watch it.
//
//   bun findings.ts <run dir> [--ref <run dir>]... [--json] [--min <ticks>] [--no-write]
//   bun findings.ts <run dir> --watch [--notify] [--every <seconds>]   re-check a live run
//
// <run dir> is a maxkit run folder: <rs-sdk>/bots/<account>/run, or a replay's
// batches/<id>/<run>/run. It holds samples.jsonl (observer), steps.jsonl (supervisor) and
// decisions.jsonl (step scripts). Writes findings.json next to them and prints the ranked list.
//
// Detectors, each giving an estimate of ticks lost:
//   halt / death                  the supervisor gave up on a step, the player died (high: always alerted)
//   fail / stall                  a try failed or stalled and the supervisor retried it
//   overrun                       the step still running is far past its usual length
//   slow_step                     a finished step took longer than in the reference runs
//   idle                          no XP, movement, inventory or dialog change (grouped by spot)
//   stuck                         no XP while moving around inside a few tiles (a gate, a door)
//   slow_walk                     raw walks that took far longer than their path (grouped by target)
//   detour                        a route that always covers much more ground than start to end
//   reroute / slow_trip           trips slower than the same route's fast ones: farther (re-route) or same distance (pauses)
//   fail_burst                    a step logging the same failure many times (alch_fail, wc_notree)
// Reference runs default to the three most recent sibling runs with a finished plan
// (bots/<other>/run); pass --ref to choose, or --ref none.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, appendFileSync, mkdirSync } from 'fs';
import { basename, dirname, join } from 'path';
import { spawnSync } from 'child_process';

export interface Finding {
    id: string; // stable across re-checks of a live run, for alerting once
    kind: string;
    severity: 'high' | 'medium' | 'low';
    step: string;
    ticks: number; // estimated ticks lost
    count: number;
    atRunTick: number; // first occurrence
    pos?: number[];
    title: string;
    detail: string;
}

export interface Report {
    runDir: string;
    generated: string;
    runTicks: number;
    lastRunTick: number;
    currentStep: string | null;
    ended: boolean; // maxed, halted or no step running
    maxed?: boolean;
    refs: string[];
    steps: { step: string; ticks: number; result: string; attempts: number; ref?: number; delta?: number }[];
    lostTicks: number;
    findings: Finding[];
}

const SK = ['Attack', 'Defence', 'Strength', 'Hitpoints', 'Ranged', 'Prayer', 'Magic', 'Cooking', 'Woodcutting', 'Fletching',
    'Fishing', 'Firemaking', 'Crafting', 'Smithing', 'Mining', 'Herblore', 'Agility', 'Thieving', 'Runecraft'];
const LOOKAHEAD = 10; // ticks: a sample counts as training if XP comes within this
const WALK_PACE = 0.67; // ticks per path tile for a clean raw walk (maxrun12/15 median)

const jl = (f: string): any[] => existsSync(f)
    ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))] : NaN; };
const cheb = (a: number[], b: number[]) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
const cell = (p?: number[]) => p ? `${Math.floor(p[0] / 8) * 8},${Math.floor(p[1] / 8) * 8},${p[2] ?? 0}` : '?';
const n0 = (n: number) => Math.round(n).toLocaleString('en-US');
const tile = (p?: number[]) => p ? `${p[0]},${p[1]}${p[2] ? `,${p[2]}` : ''}` : '?';

// Step time per step: first step_start to its step_done (all tries), from a steps.jsonl.
function stepTicks(steps: any[]) {
    const out: Record<string, { ticks: number; result: string; attempts: number; start: number }> = {};
    for (const e of steps) {
        if (e.event === 'step_start') {
            const cur = out[e.step];
            if (!cur || cur.result !== 'running') out[e.step] = { ticks: 0, result: 'running', attempts: e.attempt ?? 1, start: e.runTick };
            else cur.attempts = e.attempt ?? cur.attempts + 1;
        } else if ((e.event === 'step_done' || e.event === 'supervisor_halt') && out[e.step]) {
            out[e.step].ticks = e.runTick - out[e.step].start;
            out[e.step].result = e.event === 'step_done' ? 'done' : 'halted';
        }
    }
    return out;
}

// Sibling runs (bots/<other>/run) that got through most of the plan, newest first.
export function defaultRefs(runDir: string, n = 3): string[] {
    const bots = dirname(dirname(runDir));
    const self = basename(dirname(runDir));
    if (!existsSync(bots)) return [];
    const cands: { dir: string; mtime: number }[] = [];
    for (const name of readdirSync(bots)) {
        if (name === self) continue;
        const f = join(bots, name, 'run', 'steps.jsonl');
        if (!existsSync(f)) continue;
        const st = statSync(f);
        if (st.size < 8_000) continue; // a test account's few steps
        const done = readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('"step_done"')).length;
        if (done >= 20) cands.push({ dir: join(bots, name, 'run'), mtime: st.mtimeMs });
    }
    // only runs older than this one: a reference should be what this run is compared against
    const selfSteps = join(runDir, 'steps.jsonl');
    const selfStart = existsSync(selfSteps) ? statSync(selfSteps).birthtimeMs : Infinity;
    return cands.filter((c) => c.mtime < selfStart || !Number.isFinite(selfStart)).sort((a, b) => b.mtime - a.mtime).slice(0, n).map((c) => c.dir);
}

export function analyzeRun(runDir: string, opts: { refs?: string[] } = {}): Report {
    const S = jl(join(runDir, 'samples.jsonl'));
    const steps = jl(join(runDir, 'steps.jsonl'));
    const dec = jl(join(runDir, 'decisions.jsonl'));
    const refs = opts.refs ?? defaultRefs(runDir);
    const report: Report = { runDir, generated: new Date().toISOString(), runTicks: 0, lastRunTick: 0, currentStep: null, ended: false, refs, steps: [], lostTicks: 0, findings: [] };
    if (S.length < 2) return report;
    const t0 = S[0].runTick, tEnd = S[S.length - 1].runTick;
    report.runTicks = tEnd - t0;
    report.lastRunTick = tEnd;
    // grouping thresholds scale with the run: a 7,000-tick replay of one step has smaller losses to find
    const MIN = Math.min(200, Math.max(50, Math.round(0.01 * (tEnd - t0))));
    // The engine ends a run on the tick the last skill hits 99, often before the observer samples it,
    // so a total of 1,880 in a samples file that stopped growing counts as maxed.
    const lastLv = S[S.length - 1].lv ?? [];
    const quiet = Date.now() - statSync(join(runDir, 'samples.jsonl')).mtimeMs > 120_000;
    const maxedAtEnd = lastLv.length === SK.length && (lastLv.every((l: number) => l >= 99) || (quiet && sum(lastLv) >= 99 * SK.length - 1));

    // which step a run tick belongs to
    const starts = steps.filter((e) => e.event === 'step_start').map((e) => ({ t: e.runTick as number, step: e.step as string }));
    const stepAt = (t: number) => { let s = '(none)'; for (const e of starts) { if (e.t <= t) s = e.step; else break; } return s; };
    // decisions carry the world tick; map it to run ticks through the samples
    const worldToRun = (w: number) => {
        let lo = 0, hi = S.length - 1, ans = 0;
        while (lo <= hi) { const m = (lo + hi) >> 1; if (S[m].tick <= w) { ans = m; lo = m + 1; } else hi = m - 1; }
        return S[ans].runTick + (w - S[ans].tick);
    };
    for (const d of dec) d.runTick = typeof d.runTick === 'number' ? d.runTick : typeof d.tick === 'number' ? worldToRun(d.tick) : undefined;
    // the last thing a step script logged at or before t (the supervisor's own lines say less)
    const decBefore = (t: number) => {
        let lo = 0, hi = dec.length - 1, ans = -1;
        while (lo <= hi) { const m = (lo + hi) >> 1; if ((dec[m].runTick ?? -1) <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
        let k = ans;
        while (k >= 0 && dec[k].src === 'supervisor') k--;
        return k >= 0 ? dec[k] : ans >= 0 ? dec[ans] : null;
    };
    const decLabel = (d: any) => d ? `${d.src}/${d.event}: ${String(d.msg ?? '').slice(0, 100)}` : 'no decision logged';

    const F: Finding[] = [];
    const add = (f: Omit<Finding, 'severity'> & { severity?: Finding['severity'] }) => {
        F.push({ severity: f.severity ?? (f.ticks >= 1000 ? 'medium' : 'low'), ...f, ticks: Math.round(f.ticks) });
    };

    // ---- supervisor events: halts, failed tries, stalls; deaths from samples
    const stepEnds = stepTicks(steps);
    const haltWindows: [number, number][] = [];
    const inHalt = (t: number) => haltWindows.some(([a, b]) => t >= a && t < b);
    const haltOverlap = (x: number, y: number) => sum(haltWindows.map(([a, b]) => Math.max(0, Math.min(b, y) - Math.max(a, x))));
    for (const e of steps) {
        // the engine stopping at max kills the last step: not a failure
        if (maxedAtEnd && tEnd - e.runTick < 100 && (e.event === 'supervisor_halt' || e.event === 'step_fail')) continue;
        if (e.event === 'supervisor_halt') {
            const resumed = steps.find((x) => x.event === 'step_start' && x.runTick > e.runTick);
            const until = resumed ? resumed.runTick : tEnd;
            haltWindows.push([e.runTick, until]);
            add({ id: `halt:${e.step}:${e.runTick}`, kind: 'halt', severity: 'high', step: e.step, ticks: Math.max(0, until - e.runTick), count: 1, atRunTick: e.runTick,
                title: `supervisor halted at ${e.step}`, detail: `${e.reason ?? 'gave up'}; ${n0(until - e.runTick)} ticks with no plan running${resumed ? `, until ${resumed.step} was started again` : ' (still halted)'}` });
        } else if (e.event === 'step_fail') {
            add({ id: `fail:${e.step}:${e.attempt}:${e.runTick}`, kind: 'fail', severity: 'medium', step: e.step, ticks: e.ticks ?? 0, count: 1, atRunTick: e.runTick,
                title: `${e.step} try ${e.attempt} failed`, detail: `exit ${e.exitCode}${e.stalled ? ', stalled' : ''} after ${n0(e.ticks ?? 0)} ticks; last decision ${decLabel(decBefore(e.runTick))}` });
        } else if (e.event === 'step_stall') {
            add({ id: `stall:${e.step}:${e.attempt}:${e.runTick}`, kind: 'stall', severity: 'medium', step: e.step, ticks: 0, count: 1, atRunTick: e.runTick,
                title: `${e.step} stalled`, detail: `${e.reason ?? `no change for ${Math.round((e.idleMs ?? 0) / 1000)} s`}; last decision ${decLabel(decBefore(e.runTick))}` });
        }
    }
    for (let i = 1; i < S.length; i++) if (S[i].dead && !S[i - 1].dead) {
        add({ id: `death:${S[i].runTick}`, kind: 'death', severity: 'high', step: stepAt(S[i].runTick), ticks: 0, count: 1, atRunTick: S[i].runTick, pos: S[i].pos,
            title: `died at ${tile(S[i].pos)}`, detail: `during ${stepAt(S[i].runTick)}; last decision ${decLabel(decBefore(S[i].runTick))}` });
    }

    // ---- per-step length against the reference runs
    const refTicks: Record<string, number[]> = {};
    for (const r of refs) for (const [k, v] of Object.entries(stepTicks(jl(join(r, 'steps.jsonl'))))) if (v.result === 'done') (refTicks[k] ??= []).push(v.ticks);
    const halted = steps.some((e) => e.event === 'supervisor_halt');
    const lastEv = steps[steps.length - 1];
    for (const [step, v] of Object.entries(stepEnds)) {
        const ticks = v.result === 'running' ? tEnd - v.start : v.ticks;
        const ref = refTicks[step]?.length ? median(refTicks[step]) : undefined;
        const row: Report['steps'][number] = { step, ticks, result: v.result, attempts: v.attempts };
        if (ref !== undefined) { row.ref = Math.round(ref); row.delta = Math.round(ticks - ref); }
        report.steps.push(row);
        if (ref === undefined) continue;
        if (v.result === 'done' && ticks - ref >= Math.max(300, 0.12 * ref)) {
            add({ id: `slow_step:${step}`, kind: 'slow_step', step, ticks: ticks - ref, count: 1, atRunTick: v.start,
                title: `${step} took ${n0(ticks)} ticks, ${n0(ticks - ref)} over the usual ${n0(ref)}`,
                detail: `median of ${refTicks[step].length} reference run(s): ${refTicks[step].map(n0).join(', ')}${v.attempts > 1 ? `; ${v.attempts} tries` : ''}` });
        } else if (v.result === 'running' && !maxedAtEnd && ticks >= 1.5 * ref + 1000) {
            add({ id: `overrun:${step}:${v.start}`, kind: 'overrun', severity: 'high', step, ticks: ticks - ref, count: 1, atRunTick: v.start,
                title: `${step} has run ${n0(ticks)} ticks, usually ${n0(ref)}`, detail: `last decision ${decLabel(decBefore(tEnd))}` });
        }
    }
    // the engine stops the run on the tick the last skill hits 99, in the middle of that step
    const maxed = maxedAtEnd;
    report.maxed = maxed;
    report.currentStep = !maxed && lastEv && lastEv.event === 'step_start' ? lastEv.step : null;
    report.ended = halted || !report.currentStep;
    if (maxed) for (const row of report.steps) if (row.result === 'running') row.result = 'maxed';

    // ---- classify every sample interval (same rules as maxkit's report.ts)
    const xpSum = (s: any) => sum(s.xp ?? []);
    const nextGain: number[] = new Array(S.length).fill(Infinity);
    for (let i = S.length - 2; i >= 0; i--) nextGain[i] = xpSum(S[i + 1]) > xpSum(S[i]) ? S[i + 1].runTick : nextGain[i + 1];
    type Span = { start: number; end: number; i0: number; i1: number };
    const idle: Span[] = [];
    let cur: Span | null = null;
    for (let i = 0; i < S.length - 1; i++) {
        const a = S[i], b = S[i + 1], d = b.runTick - a.runTick;
        if (d <= 0) continue;
        // an animation at either end (chopping, mining, fishing) is work whose XP lands later
        const isIdle = !(nextGain[i] - a.runTick <= LOOKAHEAD + d) && a.anim === -1 && b.anim === -1 && a.pos.join() === b.pos.join() && a.inv === b.inv && a.dlg === b.dlg && a.coins === b.coins;
        if (isIdle) { if (cur) { cur.end = b.runTick; cur.i1 = i + 1; } else cur = { start: a.runTick, end: b.runTick, i0: i, i1: i + 1 }; }
        else if (cur) { idle.push(cur); cur = null; }
    }
    if (cur) idle.push(cur);

    // idle: stretches of 25+ ticks, grouped by step, spot and the decision before them
    const idleGroups = new Map<string, { ticks: number; count: number; first: number; pos: number[]; longest: number; dec: string; step: string }>();
    for (const sp of idle) {
        const len = sp.end - sp.start;
        if (len < 25 || inHalt(sp.start)) continue;
        const step = stepAt(sp.start), d = decBefore(sp.start), pos = S[sp.i0].pos;
        const key = `${step}|${cell(pos)}|${d ? `${d.src}/${d.event}` : '-'}`;
        const g = idleGroups.get(key) ?? { ticks: 0, count: 0, first: sp.start, pos, longest: 0, dec: decLabel(d), step };
        g.ticks += len; g.count++;
        if (len > g.longest) { g.longest = len; g.dec = decLabel(d); }
        idleGroups.set(key, g);
    }
    for (const [key, g] of idleGroups) {
        if (g.ticks < MIN && g.longest < MIN / 2) continue;
        add({ id: `idle:${key}`, kind: 'idle', step: g.step, ticks: g.ticks, count: g.count, atRunTick: g.first, pos: g.pos,
            title: `idle ${n0(g.ticks)} ticks near ${tile(g.pos)}${g.count > 1 ? ` (${g.count} times, longest ${n0(g.longest)})` : ''}`,
            detail: `after ${g.dec}` });
    }

    // stuck: 100+ ticks with no XP and no inventory change, moving but never leaving a few tiles.
    // Two-pointer window over each no-XP span; monotonic deques keep the box O(1) per sample, so a
    // run that sat halted for hours stays linear.
    const stuckGroups = new Map<string, { ticks: number; count: number; first: number; pos: number[]; step: string; dec: string; box: number }>();
    const moves: number[] = [0]; // prefix count of samples whose position differs from the previous one
    for (let k = 1; k < S.length; k++) moves.push(moves[k - 1] + (S[k].pos.join() !== S[k - 1].pos.join() ? 1 : 0));
    for (let i = 0; i < S.length - 1;) {
        let j = i;
        while (j + 1 < S.length && xpSum(S[j + 1]) === xpSum(S[i]) && S[j + 1].inv === S[i].inv) j++;
        if (S[j].runTick - S[i].runTick >= 100) {
            const dq = [[], [], [], []] as number[][]; // x min, x max, z min, z max (indices)
            const push = (k: number) => {
                const p = S[k].pos;
                for (const [q, v, lessKeeps] of [[0, p[0], true], [1, p[0], false], [2, p[1], true], [3, p[1], false]] as [number, number, boolean][]) {
                    const d = dq[q], ax = q < 2 ? 0 : 1;
                    while (d.length && (lessKeeps ? S[d[d.length - 1]].pos[ax] >= v : S[d[d.length - 1]].pos[ax] <= v)) d.pop();
                    d.push(k);
                }
            };
            const side = () => Math.max(S[dq[1][0]].pos[0] - S[dq[0][0]].pos[0], S[dq[3][0]].pos[1] - S[dq[2][0]].pos[1]);
            const dropBefore = (a: number) => { for (const d of dq) while (d.length && d[0] < a) d.shift(); };
            const record = (a: number, b: number) => {
                if (inHalt(S[a].runTick)) return;
                const step = stepAt(S[a].runTick), pos = S[a].pos, key = `${step}|${cell(pos)}`;
                const g = stuckGroups.get(key) ?? { ticks: 0, count: 0, first: S[a].runTick, pos, step, dec: decLabel(decBefore(S[a].runTick)), box: 0 };
                const w = S[b].runTick - S[a].runTick - haltOverlap(S[a].runTick, S[b].runTick);
                if (w < 100) return;
                g.ticks += w; g.count++;
                g.box = Math.max(g.box, boxSide(S, a, b));
                stuckGroups.set(key, g);
            };
            // a window that qualifies stays open while it grows; when the player leaves the box it is
            // recorded and the next window starts there, so windows never overlap
            let a = i, open = false;
            for (let b = i; b <= j; b++) {
                push(b);
                if (side() > 8 || S[a].pos[2] !== S[b].pos[2]) {
                    if (open) { record(a, b - 1); for (const d of dq) d.length = 0; a = b; push(b); open = false; }
                    else while (a < b && (side() > 8 || S[a].pos[2] !== S[b].pos[2])) { a++; dropBefore(a); }
                }
                open = S[b].runTick - S[a].runTick >= 100 && moves[b] - moves[a] >= 2;
            }
            if (open) record(a, j);
        }
        i = j + 1;
    }
    for (const [key, g] of stuckGroups) {
        add({ id: `stuck:${key}`, kind: 'stuck', step: g.step, ticks: g.ticks, count: g.count, atRunTick: g.first, pos: g.pos,
            title: `stuck ${n0(g.ticks)} ticks moving around ${tile(g.pos)}${g.count > 1 ? ` (${g.count} times)` : ''}`,
            detail: `no XP or inventory change, stayed within ${Math.max(g.box, 1)} tiles; first after ${g.dec}` });
    }

    // slow walks: maxkit's raw walker logs "reached X in T ticks, C clicks, A assists, path P tiles"
    const walkGroups = new Map<string, { excess: number; count: number; slow: number; first: number; pos: number[]; step: string; ticks: number[]; paths: number[]; assists: number; src: string; target: string }>();
    for (const d of dec) {
        if (d.event !== 'raw_walk') continue;
        const m = /reached (\S+) in (\d+) ticks, (\d+) clicks, (\d+) assists, path (\d+) tiles/.exec(String(d.msg));
        if (!m) continue;
        const [, target, T, , A, P] = m;
        const t = Number(T), p = Number(P), excess = t - WALK_PACE * p;
        const key = `${d.src}|${target}`;
        const g = walkGroups.get(key) ?? { excess: 0, count: 0, slow: 0, first: d.runTick, pos: d.pos, step: stepAt(d.runTick), ticks: [], paths: [], assists: 0, src: d.src, target };
        g.count++; g.ticks.push(t); g.paths.push(p); g.assists += Number(A);
        if (excess > 20 && t > p) { g.excess += excess; g.slow++; }
        walkGroups.set(key, g);
    }
    for (const [key, g] of walkGroups) {
        if (g.excess < MIN || g.slow === 0) continue;
        add({ id: `slow_walk:${key}`, kind: 'slow_walk', step: g.step, ticks: g.excess, count: g.slow, atRunTick: g.first, pos: g.pos,
            title: `${g.src} walks to ${g.target} ran slow ${g.slow} of ${g.count} times, ~${n0(g.excess)} ticks over pace`,
            detail: `median ${n0(median(g.ticks))} ticks for a ${n0(median(g.paths))}-tile path (clean walks take ~${n0(WALK_PACE * median(g.paths))}); ${g.assists} walker assists (refused clicks)` });
    }

    // walk legs: no XP, no inventory change, no teleport. Grouped by where they start and end (16-tile
    // cells), so the same route repeated through a run is compared with itself:
    //   detour   the route as usually walked covers far more ground than start to end
    //   reroute  single trips that walked well past that route's usual length (a misclick on the wrong
    //            side of a wall, a door that didn't open, a house in the way)
    const cell16 = (p: number[]) => `${Math.floor(p[0] / 16) * 16},${Math.floor(p[1] / 16) * 16},${p[2] ?? 0}`;
    const legs = new Map<string, { step: string; from: number[]; to: number[]; legs: { walked: number; net: number; dur: number; at: number }[] }>();
    for (let i = 0; i < S.length - 1;) {
        let j = i, walked = 0;
        while (j + 1 < S.length && xpSum(S[j + 1]) === xpSum(S[j]) && S[j + 1].inv === S[j].inv && S[j + 1].pos[2] === S[j].pos[2] && cheb(S[j].pos, S[j + 1].pos) <= 40) {
            walked += cheb(S[j].pos, S[j + 1].pos); j++;
        }
        const net = cheb(S[i].pos, S[j].pos), dur = S[j].runTick - S[i].runTick;
        if (walked >= 40 && dur > 0) {
            const step = stepAt(S[i].runTick);
            const key = `${step}|${cell(S[i].pos)}>${cell16(S[j].pos)}`;
            const g = legs.get(key) ?? { step, from: S[i].pos, to: S[j].pos, legs: [] };
            g.legs.push({ walked, net, dur, at: S[i].runTick });
            legs.set(key, g);
        }
        i = Math.max(j, i + 1);
    }
    for (const [key, g] of legs) {
        const W = median(g.legs.map((l) => l.walked)), N = median(g.legs.map((l) => l.net));
        const pace = sum(g.legs.map((l) => l.dur)) / sum(g.legs.map((l) => l.walked)); // ticks per tile moved
        if (W > 1.6 * N + 25) {
            const excess = g.legs.length * (W - 1.3 * N) * pace;
            if (excess >= MIN) add({ id: `detour:${key}`, kind: 'detour', step: g.step, ticks: excess, count: g.legs.length, atRunTick: g.legs[0].at, pos: g.from,
                title: `long route ${tile(g.from)} to ${tile(g.to)}: usually ${n0(W)} tiles walked for ${n0(N)} apart${g.legs.length > 1 ? ` (${g.legs.length} trips)` : ''}`,
                detail: `~${n0(excess)} ticks over a route 1.3x the straight line; a shorter way round, a teleport or a closer bank?` });
        }
        if (g.legs.length < 4) continue;
        // reroutes: trips slower than this route's fast quartile by more than a few ticks
        const p25 = quantile(g.legs.map((l) => l.dur), 0.25);
        const bad = g.legs.filter((l) => l.dur > p25 + Math.max(8, 0.06 * p25));
        const excess = sum(bad.map((l) => l.dur - p25));
        if (bad.length && excess >= MIN / 2) {
            const worst = bad.reduce((a, b) => (b.dur > a.dur ? b : a));
const fastTiles = quantile(g.legs.map((l) => l.walked), 0.25), slowTiles = sum(bad.map((l) => l.walked)) / bad.length;
            const slowDur = sum(bad.map((l) => l.dur)) / bad.length;
            // extra tiles explain the extra ticks (about 1 tick per 1-2 tiles): a different, longer path
            const longer = slowTiles - fastTiles >= Math.max(6, 0.4 * (slowDur - p25));
            add({ id: `reroute:${key}`, kind: longer ? 'reroute' : 'slow_trip', step: g.step, ticks: excess, count: bad.length, atRunTick: bad[0].at, pos: g.from,
                title: `${bad.length} of ${g.legs.length} trips ${tile(g.from)} to ${tile(g.to)} ran slow: fast ones take ${n0(p25)} ticks`,
                detail: `slow trips average ${n0(slowDur)} ticks and ${n0(slowTiles)} tiles (fast ${n0(fastTiles)} tiles); worst ${n0(worst.dur)} at run tick ${n0(worst.at)}. `
                    + (longer ? 'They walk farther: a misclick on the wrong side of a wall, a door or a building?' : 'Same distance, more ticks: a pause at a door or gate, a late click, or run energy running out?') });
        }
    }

    // failure bursts: the same failure event over and over in one step
    const failRe = /fail|refus|notree|_idle|stall|retry|stuck|giveup|reject|timeout|missing|lost|no_/i;
    const burst = new Map<string, { ticks: number; count: number; first: number; pos: number[]; step: string; msg: string; src: string; event: string }>();
    const prevBySrc = new Map<string, number>();
    for (const d of dec) {
        if (typeof d.runTick !== 'number') continue;
        const prev = prevBySrc.get(d.src);
        prevBySrc.set(d.src, d.runTick);
        // failure events, and results whose message says they failed (pickpocket_result "fail: stunned")
        const failed = /_result$/.test(d.event) ? /^fail/i.test(String(d.msg ?? '')) : failRe.test(d.event);
        if (d.src === 'supervisor' || !failed) continue;
        const step = stepAt(d.runTick);
        const key = `${step}|${d.src}/${d.event}|${String(d.msg ?? '').replace(/\d+/g, '#').slice(0, 60)}`;
        const g = burst.get(key) ?? { ticks: 0, count: 0, first: d.runTick, pos: d.pos, step, msg: String(d.msg ?? ''), src: d.src, event: d.event };
        g.count++;
        // the attempt that failed: time since this script's previous decision, capped
        if (prev !== undefined) g.ticks += Math.min(60, Math.max(0, d.runTick - prev));
        burst.set(key, g);
    }
    for (const [key, g] of burst) {
        if (g.ticks < MIN && g.count < 30) continue;
        add({ id: `fail_burst:${key}`, kind: 'fail_burst', step: g.step, ticks: g.ticks, count: g.count, atRunTick: g.first, pos: g.pos,
            title: `${g.src}/${g.event} ${n0(g.count)} times, ~${n0(g.ticks)} ticks`, detail: `e.g. "${g.msg.slice(0, 140)}"` });
    }

    const rank = { high: 0, medium: 1, low: 2 };
    F.sort((a, b) => rank[a.severity] - rank[b.severity] || b.ticks - a.ticks);
    report.findings = F;
    report.lostTicks = sum(F.filter((f) => f.kind !== 'slow_step').map((f) => f.ticks));
    return report;
}

function boxSide(S: any[], a: number, b: number) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = a; k <= b; k++) { const p = S[k].pos; x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); }
    return Math.max(x1 - x0, z1 - z0);
}

export function formatReport(r: Report, min = 0): string {
    const out: string[] = [];
    out.push(`${r.runDir}`);
    out.push(`run ticks ${n0(r.runTicks)}${r.currentStep ? `, now in ${r.currentStep}` : ''}${r.refs.length ? `; compared with ${r.refs.map((d) => basename(dirname(d))).join(', ')}` : ''}`);
    const shown = r.findings.filter((f) => f.severity === 'high' || f.ticks >= min);
    out.push(`${r.findings.length} findings, ~${n0(r.lostTicks)} ticks lost (slow_step not counted: it overlaps the rest)\n`);
    for (const f of shown) {
        out.push(`${f.severity.padEnd(6)} ${String(n0(f.ticks)).padStart(7)}  ${f.kind.padEnd(10)} ${f.step.padEnd(13)} ${f.title}`);
        out.push(`${' '.repeat(40)}${f.detail}${f.atRunTick ? ` [run tick ${n0(f.atRunTick)}]` : ''}`);
    }
    const slow = r.steps.filter((s) => s.delta !== undefined && s.delta !== 0);
    if (slow.length) {
        out.push('\nsteps vs reference median:');
        for (const s of r.steps) out.push(`  ${s.step.padEnd(14)} ${String(n0(s.ticks)).padStart(8)}${s.ref !== undefined ? `  ref ${String(n0(s.ref)).padStart(8)}  ${s.delta! > 0 ? '+' : ''}${n0(s.delta!)}` : ''}${s.result !== 'done' ? `  (${s.result})` : ''}${s.attempts > 1 ? `  ${s.attempts} tries` : ''}`);
    }
    return out.join('\n');
}

// ---------------------------------------------------------------- alerts

export const ALERTS_FILE = join(import.meta.dir, 'runs', 'alerts.jsonl');
export const NOTIFY_MIN_TICKS = Number(process.env.FINDINGS_NOTIFY_TICKS ?? 1000);

export function notify(title: string, subtitle: string, body: string) {
    if (process.env.FINDINGS_NOTIFY === '0' || process.platform !== 'darwin') return;
    const q = (s: string) => JSON.stringify(s.slice(0, 220)); // AppleScript strings take JSON-style escapes for " and \
    spawnSync('osascript', ['-e', `display notification ${q(body)} with title ${q(title)} subtitle ${q(subtitle)} sound name "Submarine"`], { stdio: 'ignore', timeout: 5000 });
}

// Which findings are worth interrupting someone for.
export const alertWorthy = (f: Finding) => f.severity === 'high' || f.ticks >= NOTIFY_MIN_TICKS;

// Append new alert-worthy findings to runs/alerts.jsonl (and notify), once per finding id.
// `sent` is the set already alerted for this run; returns the ids alerted now.
export function alertNew(run: string, report: Report, sent: Set<string>, opts: { notify: boolean }): string[] {
    const fresh = report.findings.filter((f) => alertWorthy(f) && !sent.has(f.id));
    if (!fresh.length) return [];
    mkdirSync(dirname(ALERTS_FILE), { recursive: true });
    for (const f of fresh) {
        appendFileSync(ALERTS_FILE, JSON.stringify({ ts: new Date().toISOString(), run, kind: f.kind, severity: f.severity, step: f.step, ticks: f.ticks, title: f.title, detail: f.detail, id: f.id }) + '\n');
        sent.add(f.id);
    }
    if (opts.notify) {
        const top = fresh[0];
        notify(`rs-speedrun: ${run}`, fresh.length > 1 ? `${top.step} (+${fresh.length - 1} more)` : top.step, top.title);
    }
    return fresh.map((f) => f.id);
}

export function alertEvent(run: string, kind: string, title: string, opts: { notify: boolean }, extra: Record<string, unknown> = {}) {
    mkdirSync(dirname(ALERTS_FILE), { recursive: true });
    appendFileSync(ALERTS_FILE, JSON.stringify({ ts: new Date().toISOString(), run, kind, severity: 'high', title, ...extra }) + '\n');
    if (opts.notify) notify(`rs-speedrun: ${run}`, kind, title);
}

// ---------------------------------------------------------------- CLI

if (import.meta.main) {
    const args = process.argv.slice(2);
    const flag = (k: string) => args.includes(k);
    const val = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
    const runDir = args.find((a, i) => !a.startsWith('--') && !['--ref', '--min', '--every'].includes(args[i - 1]));
    if (!runDir || !existsSync(runDir)) {
        console.error('usage: bun findings.ts <run dir> [--ref <run dir>]... [--json] [--min <ticks>] [--watch [--notify] [--every <s>]]');
        process.exit(2);
    }
    const refArgs = args.flatMap((a, i) => (args[i - 1] === '--ref' ? [a] : []));
    const refs = refArgs.includes('none') ? [] : refArgs.length ? refArgs : undefined;
    const min = Number(val('--min') ?? 0);
    const run = basename(dirname(runDir.replace(/\/$/, '')));
    const once = () => {
        const r = analyzeRun(runDir, { refs });
        if (!flag('--no-write')) writeFileSync(join(runDir, 'findings.json'), JSON.stringify(r, null, 2));
        return r;
    };
    if (!flag('--watch')) {
        const r = once();
        console.log(flag('--json') ? JSON.stringify(r, null, 2) : formatReport(r, min));
    } else {
        // for runs outside rs-speedrun (e.g. the public-server ironman run): poll, alert on new findings
        const every = Number(val('--every') ?? 60) * 1000;
        const sentFile = join(runDir, 'alerts-sent.json');
        const sent = new Set<string>(existsSync(sentFile) ? JSON.parse(readFileSync(sentFile, 'utf8')) : []);
        let lastTick = -1, sameTickSince = Date.now();
        const tickOnce = () => {
            const r = once();
            const ids = alertNew(run, r, sent, { notify: flag('--notify') });
            for (const id of ids) console.log(`${new Date().toISOString()} alert ${id}`);
            if (ids.length) writeFileSync(sentFile, JSON.stringify([...sent]));
            // no new samples for 5 minutes: the observer, client or server is down
            if (r.lastRunTick !== lastTick) { lastTick = r.lastRunTick; sameTickSince = Date.now(); }
            else if (Date.now() - sameTickSince > 300_000 && !sent.has(`nosamples:${lastTick}`)) {
                sent.add(`nosamples:${lastTick}`);
                alertEvent(run, 'no_samples', `no new samples for 5 minutes (stuck at run tick ${n0(lastTick)})`, { notify: flag('--notify') });
            }
        };
        tickOnce();
        setInterval(tickOnce, every);
    }
}

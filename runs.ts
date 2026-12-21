// Run lifecycle for rs-speedrun. A run is one fresh engine + gateway pair on its
// own ports, one account, one client (headless lite runner or a Chrome window) and an
// optional script. Every process is spawned detached with its output in runs/<id>/,
// so runs keep going if the manager restarts; run.json holds what is needed to find
// them again.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// The rs-sdk checkout that supplies the engine, gateway, clients and SDK: RS_SDK_DIR, or
// rs-sdk next to this repo. It needs the engine changes on the
// rs-speedrun branch of github.com/jakewilson/rs-sdk.
export const RS_SDK = path.resolve(process.env.RS_SDK_DIR ?? path.join(import.meta.dir, '..', 'rs-sdk'));
const ENGINE = path.join(RS_SDK, 'server/engine');
const CONTENT = path.join(RS_SDK, 'server/content');
const GATEWAY = path.join(RS_SDK, 'server/gateway');
const WEBCLIENT = path.join(RS_SDK, 'server/webclient');
// bot.env files live in rs-sdk because the lite runner reads <rs-sdk>/bots/<name>/bot.env
const BOTS_DIR = path.join(RS_SDK, 'bots');
// per-run folders, logs and hiscores belong to this app
export const RUNS_DIR = path.join(import.meta.dir, 'runs');

export const APP_PORT = Number(process.env.RS_SPEEDRUN_PORT ?? 7790);
const PORT_BASE = 18000;
const PORT_STEP = 10;

export type ClientMode = 'headless' | 'browser';
export type RunState = 'starting' | 'running' | 'paused' | 'stopping' | 'stopped' | 'finished' | 'error';
type ProcName = 'engine' | 'gateway' | 'lite' | 'script';

export interface SkillStatus {
    name: string;
    level: number;
    current: number;
    xp: number;
}

export interface PlayerStatus {
    username: string;
    stats?: SkillStatus[]; // engines from before 2026-12-14 evening don't send these
    playtimeTicks: number;
    totalLevel: number;
    combatLevel: number;
    x: number;
    z: number;
    level: number;
    connected: boolean;
    viewers?: number; // view-only browsers watching (BROWSER_VIEW_ONLY engines)
}

export interface EngineStatus {
    tick: number;
    paused: boolean;
    tickRate: number;
    maxTotalLevel?: number;
    xpFor99?: number;
    stopAtTotalLevel?: number;
    idleStopTicks?: number;
    finished?: Finished | null;
    players: PlayerStatus[];
}

// written by the engine (engine/finished.json) on the tick the player reaches the target
// total, or has been idle for the run's idle limit
export interface Finished {
    username: string;
    tick: number;
    playtimeTicks: number;
    totalLevel: number;
    at: number;
    reason?: 'total' | 'idle'; // engines from before the idle stop leave it out: 'total'
    idleTicks?: number;
}

export const DEFAULT_IDLE_STOP_TICKS = 500;

function stoppedIdle(f: Finished | null | undefined) {
    return f?.reason === 'idle';
}

export interface Run {
    id: string; // also the account name
    password: string;
    createdAt: number;
    startedAt?: number;
    stoppedAt?: number;
    ports: { web: number; management: number; game: number; gateway: number };
    tickRate: number;
    mode: ClientMode;
    script: string;
    state: RunState;
    error?: string;
    note?: string; // last thing the manager did on its own, e.g. a client restart
    pids: Partial<Record<ProcName, number>>;
    scriptExit?: number | null;
    scriptStarted?: boolean;
    // the script's process group: background children (an observer) outlive the script's
    // own shell, so teardown signals the group even after the shell is gone
    scriptGroup?: number;
    liteRestarts: number;
    last?: EngineStatus;
    stopAtTotalLevel: string; // 'max', a number, or '0' for never
    // the engine stops the run after this many ticks without player input or XP (0 = never);
    // runs started before the idle stop don't have it
    idleStopTicks?: number;
    finished?: Finished;
    // The engine runs with BROWSER_VIEW_ONLY: the headless client always plays and the
    // browser only watches, so switching never moves the session. Runs started before
    // this (older engines) still switch by session takeover.
    viewOnlyBrowser?: boolean;
    // started from a checkpoint (its ref, <run>/<label>): the account loads that save
    // instead of starting new, and the run stays off the hiscores
    checkpoint?: string;
    stopWhenScriptExits?: boolean; // default for checkpoint runs: the script is the segment
    stopAfterTicks?: number; // stop at this world tick (0 or unset = never)
    stopReason?: string; // why the manager stopped the run on its own
}

// A player save taken between two ticks, plus the bot's step state, so a later run can
// start from that point instead of from a new account. Checkpoints live in
// checkpoints/<run>/<label>/ and outlive the run that made them.
export interface Checkpoint {
    ref: string; // <run>/<label>: what createRun's checkpoint option takes
    run: string;
    label: string;
    createdAt: number;
    profile: string; // the engine's save folder (data/players/<profile>/)
    tickRate: number;
    worldTick: number;
    playtimeTicks: number;
    totalLevel: number;
    pos: { x: number; z: number; level: number };
    paused: boolean;
    stats?: SkillStatus[];
    stateFiles: string[]; // copied from <rs-sdk>/bots/<run>/run
    extra?: Record<string, unknown>; // whatever the caller sent, e.g. the supervisor's runTick
}

// Live-only state, not persisted.
interface Live {
    switching: boolean;
    lastLiteStart: number;
    samples: { at: number; tick: number }[];
    chromeAlive: boolean;
    // view-only runs: the viewer is a tab in the default browser, which the app can't
    // see or close, so it goes by the engine's count of attached viewers instead
    viewerSeen: boolean;
    viewerOpenedAt: number;
    viewerClosedAt: number;
}

const runs = new Map<string, Run>();
const live = new Map<string, Live>();

function liveOf(id: string): Live {
    let l = live.get(id);
    if (!l) {
        l = { switching: false, lastLiteStart: 0, samples: [], chromeAlive: false, viewerSeen: false, viewerOpenedAt: 0, viewerClosedAt: 0 };
        live.set(id, l);
    }
    return l;
}

const runDir = (id: string) => path.join(RUNS_DIR, id);
const logPath = (id: string, name: string) => path.join(runDir(id), `${name}.log`);
const chromeProfile = (id: string) => path.join(runDir(id), 'chrome-profile');
const botEnvPath = (id: string) => path.join(BOTS_DIR, id, 'bot.env');
// where maxkit-style scripts keep their step state (markers, quest stage) and logs
const botStateDir = (id: string) => path.join(BOTS_DIR, id, 'run');
const scriptExitPath = (id: string) => path.join(runDir(id), 'script.exit');
// a script may write its own result here (JSON); batches collect it
export const scriptResultPath = (id: string) => path.join(runDir(id), 'result.json');
export const runLogPath = (id: string, name: string) => logPath(id, name);
export const botRunDir = (id: string) => botStateDir(id);

function save(run: Run) {
    fs.writeFileSync(path.join(runDir(run.id), 'run.json'), JSON.stringify(run, null, 2));
}

function alive(pid?: number): boolean {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function groupAlive(pgid?: number): boolean {
    if (!pgid) return false;
    try {
        process.kill(-pgid, 0);
        return true;
    } catch {
        return false;
    }
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals) {
    if (!pid) return;
    try {
        process.kill(-pid, signal); // detached children lead their own process group
    } catch {
        try {
            process.kill(pid, signal);
        } catch {
            // already gone
        }
    }
}

function parseEnvFile(file: string): Record<string, string> {
    if (!fs.existsSync(file)) return {};
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#') || !t.includes('=')) continue;
        out[t.slice(0, t.indexOf('=')).trim()] = t.slice(t.indexOf('=') + 1).trim();
    }
    return out;
}

// Environment for child processes: the manager's own env minus anything that would
// point a child at the shared server, plus the given overrides.
function childEnv(extra: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (v === undefined) continue;
        if (['GATEWAY_URL', 'SERVER', 'BOT_USERNAME', 'PASSWORD', 'AGENT_PORT', 'WEB_PORT', 'WEB_MANAGEMENT_PORT', 'NODE_PORT'].includes(k)) continue;
        env[k] = v;
    }
    return { ...env, ...extra };
}

function spawnDetached(id: string, name: ProcName, cmd: string[], cwd: string, env: Record<string, string>): number {
    const out = fs.openSync(logPath(id, name), 'a');
    fs.writeSync(out, `\n[rs-speedrun] ${new Date().toISOString()} start: ${cmd.join(' ')}\n`);
    const child = spawn(cmd[0], cmd.slice(1), { cwd, env, detached: true, stdio: ['ignore', out, out] });
    fs.closeSync(out);
    child.unref();
    if (!child.pid) throw new Error(`could not start ${name}`);
    return child.pid;
}

function portFree(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const srv = net.createServer();
        srv.once('error', () => resolve(false));
        srv.listen(port, () => srv.close(() => resolve(true)));
    });
}

async function allocatePorts(): Promise<Run['ports']> {
    const taken = new Set<number>();
    for (const r of runs.values()) {
        if (r.state !== 'stopped' && r.state !== 'error') taken.add(r.ports.web);
    }
    for (let base = PORT_BASE; base < PORT_BASE + PORT_STEP * 200; base += PORT_STEP) {
        if (taken.has(base)) continue;
        const ports = { web: base, management: base + 1, game: base + 2, gateway: base + 3 };
        const free = await Promise.all(Object.values(ports).map(portFree));
        if (free.every(Boolean)) return ports;
    }
    throw new Error('no free port block');
}

// A fresh engine working directory: shared read-only data is symlinked, save state
// (players, sqlite, logs) starts empty.
function prepareEngineDir(id: string) {
    const dir = path.join(runDir(id), 'engine');
    fs.mkdirSync(path.join(dir, 'data/players'), { recursive: true });
    for (const d of ['pack', 'raw', 'symbols']) {
        const src = path.join(ENGINE, 'data', d);
        if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dir, 'data', d));
    }
    fs.cpSync(path.join(ENGINE, 'data/config'), path.join(dir, 'data/config'), { recursive: true });
    for (const d of ['public', 'view', 'prisma']) {
        fs.symlinkSync(path.join(ENGINE, d), path.join(dir, d));
    }
    // the engine also reads ../content (maps) and ../webclient/out (browser client
    // bundle) relative to its working directory, so mirror server/ around it
    fs.symlinkSync(CONTENT, path.join(runDir(id), 'content'));
    fs.symlinkSync(WEBCLIENT, path.join(runDir(id), 'webclient'));
    return dir;
}

async function managementFetch(run: Run, route: string, method = 'GET'): Promise<EngineStatus | null> {
    try {
        const res = await fetch(`http://127.0.0.1:${run.ports.management}${route}`, { method, signal: AbortSignal.timeout(1500) });
        return res.ok ? ((await res.json()) as EngineStatus) : null;
    } catch {
        return null;
    }
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, stepMs = 250): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await check()) return true;
        await Bun.sleep(stepMs);
    }
    return false;
}

function logLine(id: string, text: string) {
    fs.appendFileSync(logPath(id, 'manager'), `[${new Date().toISOString()}] ${text}\n`);
}

// ---------------------------------------------------------------- clients

function startLite(run: Run) {
    run.pids.lite = spawnDetached(run.id, 'lite', ['bun', 'src/lite/runner.ts', run.id], WEBCLIENT, childEnv({}));
    liveOf(run.id).lastLiteStart = Date.now();
    save(run);
}

function stopLite(run: Run) {
    signalGroup(run.pids.lite, 'SIGINT');
    run.pids.lite = undefined;
    save(run);
}

function chromePids(id: string): number[] {
    const res = spawnSync('pgrep', ['-f', `user-data-dir=${chromeProfile(id)}`], { encoding: 'utf8' });
    return res.stdout.split('\n').filter(Boolean).map(Number);
}

// audio=0: the engine sends no sound (DISABLE_AUDIO), and this stops the client's own title song
function botUrl(run: Run) {
    return `http://localhost:${run.ports.web}/bot?bot=${encodeURIComponent(run.id)}&password=${encodeURIComponent(run.password)}&audio=0`;
}

// the watch page frames the game client and shows the stats panel beside it
const watchUrl = (run: Run) => `http://localhost:${APP_PORT}/watch/${encodeURIComponent(run.id)}`;

// View-only runs open the watch page in the default browser. Throttling there only
// makes the view lag; the headless client plays at full speed either way.
function openDefaultBrowser(run: Run) {
    spawnSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [watchUrl(run)]);
    const l = liveOf(run.id);
    l.viewerSeen = false;
    l.viewerOpenedAt = Date.now();
}

// Takeover runs (no viewOnlyBrowser) play in the browser, so they get a Chrome window
// of their own: unthrottled, and its processes tell the app when it closes.
function openChrome(run: Run) {
    const url = watchUrl(run);
    // Background throttling off: the browser client only runs at full speed (and only
    // finishes forced moves) while it renders. Keep the window visible.
    spawnSync('open', [
        '-na', 'Google Chrome', '--args',
        `--user-data-dir=${chromeProfile(run.id)}`,
        '--no-first-run', '--no-default-browser-check', '--new-window', '--window-size=1500,900',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
        url
    ]);
}

function closeChrome(id: string) {
    for (const pid of chromePids(id)) {
        try {
            process.kill(pid, 'SIGTERM');
        } catch {
            // gone
        }
    }
}

function liteLoggedIn(run: Run, since: number): boolean {
    // the runner prints this once the game login (a takeover, if someone holds the account) succeeds
    try {
        const text = fs.readFileSync(logPath(run.id, 'lite'), 'utf8');
        const marker = text.lastIndexOf('[rs-speedrun] ');
        const tail = marker >= 0 ? text.slice(marker) : text;
        return tail.includes('logged into') && fs.statSync(logPath(run.id, 'lite')).mtimeMs >= since - 1000;
    } catch {
        return false;
    }
}

export async function switchToBrowser(id: string) {
    const run = mustGet(id);
    const l = liveOf(id);
    if (run.viewOnlyBrowser) return openViewer(run);
    if (run.state !== 'running') throw new Error(run.state === 'paused' ? 'resume the run first: logins (and so client switches) only complete while the world ticks' : `run is ${run.state}`);
    if (l.switching) throw new Error('already switching');
    if (run.mode === 'browser' && chromePids(id).length > 0) return run;
    l.switching = true;
    try {
        logLine(id, 'switch to browser');
        openChrome(run);
        // The browser logs in over the top of the lite client (session takeover: the
        // player never leaves the world). The engine then sends the lite client to the
        // title screen and it exits on its own.
        const liteGone = await waitFor(() => !alive(run.pids.lite), 90_000, 500);
        if (!liteGone) {
            closeChrome(id);
            throw new Error('the browser client did not take over within 90s; still headless');
        }
        run.pids.lite = undefined;
        run.mode = 'browser';
        run.note = undefined;
        save(run);
        await waitFor(() => chromePids(id).length > 0, 5000);
        l.chromeAlive = chromePids(id).length > 0;
        return run;
    } finally {
        l.switching = false;
    }
}

export async function switchToHeadless(id: string, reason?: string) {
    const run = mustGet(id);
    const l = liveOf(id);
    if (run.viewOnlyBrowser) return closeViewer(run, reason);
    if (run.state !== 'running') throw new Error(run.state === 'paused' ? 'resume the run first: logins (and so client switches) only complete while the world ticks' : `run is ${run.state}`);
    if (l.switching) throw new Error('already switching');
    if (run.mode === 'headless' && alive(run.pids.lite)) return run;
    l.switching = true;
    try {
        logLine(id, `switch to headless${reason ? ` (${reason})` : ''}`);
        const since = Date.now();
        startLite(run);
        const ok = await waitFor(() => liteLoggedIn(run, since), 60_000, 250);
        if (!ok) throw new Error('the headless client did not log in within 60s; see lite.log');
        closeChrome(id);
        run.mode = 'headless';
        run.note = reason;
        save(run);
        return run;
    } finally {
        l.switching = false;
    }
}

// View-only browsers (runs with viewOnlyBrowser). The headless client never stops,
// so the script keeps its connection and no tick is lost. The engine attaches the
// browser as a second, read-only client of the player and resends the scene to both.
async function openViewer(run: Run) {
    const l = liveOf(run.id);
    // a viewer's login is handled in the tick loop, which doesn't run while paused
    if (run.state !== 'running') throw new Error(run.state === 'paused' ? 'resume the run first: the browser logs in on the next tick' : `run is ${run.state}`);
    if (run.mode === 'browser' && l.viewerSeen) return run;
    logLine(run.id, 'open browser viewer');
    openDefaultBrowser(run);
    run.mode = 'browser';
    run.note = undefined;
    save(run);
    return run;
}

const viewerCount = (run: Run) => run.last?.players.find(p => p.username === run.id)?.viewers ?? 0;

function closeViewer(run: Run, reason?: string) {
    logLine(run.id, `close browser viewer${reason ? ` (${reason})` : ''}`);
    // a tab can't be closed from here: the watch page sees the run go headless and
    // disconnects its game client (Chrome windows from before this change still close)
    closeChrome(run.id);
    const l = liveOf(run.id);
    l.chromeAlive = false;
    l.viewerSeen = false;
    l.viewerClosedAt = Date.now();
    run.mode = 'headless';
    run.note = reason;
    save(run);
    return run;
}

// ---------------------------------------------------------------- lifecycle

export function getRun(id: string): Run | undefined {
    return runs.get(id);
}

function mustGet(id: string): Run {
    const run = runs.get(id);
    if (!run) throw new Error(`no run ${id}`);
    return run;
}

export interface CreateOptions {
    name: string;
    mode: ClientMode;
    tickRate?: number;
    script?: string;
    stopAtTotalLevel?: string;
    idleStopTicks?: string | number;
    checkpoint?: string; // <run>/<label>
    stopWhenScriptExits?: boolean;
    stopAfterTicks?: string | number;
}

export async function createRun(opts: CreateOptions): Promise<Run> {
    const id = opts.name.trim().toLowerCase();
    if (!/^[a-z0-9_]{1,12}$/.test(id)) throw new Error('name: 1-12 characters, a-z 0-9 _');
    if (runs.has(id) || fs.existsSync(runDir(id))) throw new Error(`a run named ${id} already exists`);
    if (fs.existsSync(path.join(BOTS_DIR, id))) throw new Error(`bots/${id} already exists (an account on another server); pick another name`);

    const checkpoint = opts.checkpoint ? readCheckpoint(String(opts.checkpoint).trim()) : null;
    const engineEnv = parseEnvFile(path.join(ENGINE, '.env'));
    // a checkpoint run keeps its source run's tick rate unless told otherwise, so ticks compare
    const tickRate = opts.tickRate && opts.tickRate >= 20 ? Math.floor(opts.tickRate) : (checkpoint?.tickRate ?? Number(engineEnv.NODE_TICKRATE ?? 400));
    let stopAt = String(opts.stopAtTotalLevel ?? '').trim().toLowerCase();
    if (stopAt === '' ) stopAt = 'max';
    if (stopAt === 'off' || stopAt === 'never') stopAt = '0';
    if (stopAt !== 'max' && !/^\d{1,5}$/.test(stopAt)) throw new Error('stop at total: a number, "max", or 0 for never');
    let idleText = String(opts.idleStopTicks ?? '').trim().toLowerCase().replace(/,/g, '');
    if (idleText === '') idleText = String(DEFAULT_IDLE_STOP_TICKS);
    if (idleText === 'off' || idleText === 'never') idleText = '0';
    if (!/^\d{1,7}$/.test(idleText)) throw new Error('stop if idle: a number of ticks, or 0 for never');
    const idleStopTicks = Number(idleText);
    const budgetText = String(opts.stopAfterTicks ?? '').trim().replace(/,/g, '');
    if (budgetText !== '' && !/^\d{1,9}$/.test(budgetText)) throw new Error('stop after ticks: a number of world ticks, or empty for never');
    const stopAfterTicks = Number(budgetText) || undefined;
    const ports = await allocatePorts();
    const password = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');

    fs.mkdirSync(runDir(id), { recursive: true });
    const run: Run = {
        id,
        password,
        createdAt: Date.now(),
        ports,
        tickRate,
        mode: opts.mode,
        script: (opts.script ?? '').trim(),
        state: 'starting',
        pids: {},
        liteRestarts: 0,
        stopAtTotalLevel: stopAt,
        idleStopTicks,
        viewOnlyBrowser: true,
        ...(checkpoint ? { checkpoint: checkpoint.ref } : {}),
        ...(stopAfterTicks ? { stopAfterTicks } : {}),
        stopWhenScriptExits: opts.stopWhenScriptExits ?? !!checkpoint
    };
    runs.set(id, run);
    save(run);

    fs.mkdirSync(path.join(BOTS_DIR, id), { recursive: true });
    if (checkpoint) {
        // the step state the scripts left at the checkpoint (markers, quest stage), so the
        // supervisor sees the same finished steps the source run did
        const from = path.join(CHECKPOINTS_DIR, checkpoint.ref, 'state');
        fs.mkdirSync(botStateDir(id), { recursive: true });
        for (const f of checkpoint.stateFiles) fs.copyFileSync(path.join(from, f), path.join(botStateDir(id), f));
    }
    fs.writeFileSync(
        botEnvPath(id),
        [
            `BOT_USERNAME=${id}`,
            `PASSWORD=${password}`,
            `SERVER=localhost:${ports.web}`,
            `GATEWAY_URL=ws://localhost:${ports.gateway}`,
            'SHOW_CHAT=true',
            'TELEMETRY=false',
            'PROFANITY_FILTER=false',
            '# created by rs-speedrun; removed with the run',
            'RS_SPEEDRUN=1',
            ''
        ].join('\n')
    );

    // start in the background; the UI follows along through the state field
    void boot(run, engineEnv).catch(err => {
        run.state = 'error';
        run.error = err instanceof Error ? err.message : String(err);
        logLine(id, `boot failed: ${run.error}`);
        save(run);
        void teardown(run);
    });
    return run;
}

async function boot(run: Run, engineEnv: Record<string, string>) {
    const { id, ports } = run;
    const engineDir = prepareEngineDir(id);
    logLine(id, `boot on ports web ${ports.web}, management ${ports.management}, game ${ports.game}, gateway ${ports.gateway}`);
    if (run.checkpoint) {
        // The save goes in under this run's account name. On first login the engine
        // registers the account and, finding a save on disk, loads it instead of a new player.
        const cp = readCheckpoint(run.checkpoint);
        const players = path.join(engineDir, 'data/players', cp.profile);
        fs.mkdirSync(players, { recursive: true });
        fs.copyFileSync(path.join(CHECKPOINTS_DIR, cp.ref, 'player.sav'), path.join(players, `${id}.sav`));
        logLine(id, `from checkpoint ${cp.ref}: total level ${cp.totalLevel}, ${cp.playtimeTicks} player ticks, at ${cp.pos.x},${cp.pos.z},${cp.pos.level}`);
    }

    // RL_RECORD_DIR: record each run's client packets and per-tick player state for rl/replay.ts
    const recordDir = process.env.RL_RECORD_DIR;
    const preload = recordDir ? ['--preload', path.join(import.meta.dir, 'rl/record.ts')] : [];
    run.pids.engine = spawnDetached(id, 'engine', ['bun', ...preload, path.join(ENGINE, 'src/app.ts')], engineDir, childEnv({
        ...(recordDir ? { RL_RECORD: path.join(recordDir, `${id}.jsonl`), RS_SDK_DIR: RS_SDK } : {}),
        ...engineEnv,
        NODE_TICKRATE: String(run.tickRate),
        WEB_PORT: String(ports.web),
        WEB_MANAGEMENT_PORT: String(ports.management),
        NODE_PORT: String(ports.game),
        AGENT_PORT: String(ports.gateway),
        GATEWAY_URL: `http://localhost:${ports.gateway}`,
        BUILD_SRC_DIR: CONTENT, // map files; without them the world has no NPCs or collision
        BUILD_LIVE_RELOAD: 'false',
        HISCORES_WEB_PORT: String(ports.web + 4),
        STOP_AT_TOTAL_LEVEL: run.stopAtTotalLevel ?? 'max',
        IDLE_STOP_TICKS: String(run.idleStopTicks ?? 0),
        // music, jingles and sound effects play out of step at high tick rates
        DISABLE_AUDIO: 'true',
        ...(run.viewOnlyBrowser ? { BROWSER_VIEW_ONLY: 'true' } : {})
    }));
    save(run);

    run.pids.gateway = spawnDetached(id, 'gateway', ['bun', 'gateway.ts'], GATEWAY, childEnv({
        AGENT_PORT: String(ports.gateway),
        WEB_MANAGEMENT_PORT: String(ports.management)
    }));
    save(run);

    const up = await waitFor(async () => {
        if (!alive(run.pids.engine)) throw new Error('engine exited during startup; see engine.log');
        return (await managementFetch(run, '/run/status')) !== null;
    }, 120_000);
    if (!up) throw new Error('engine did not answer within 120s; see engine.log');
    run.startedAt = Date.now();

    if (run.viewOnlyBrowser) {
        // the headless client plays; a browser, if asked for, watches beside it
        startLite(run);
        if (run.mode === 'browser') {
            await waitFor(() => liteLoggedIn(run, run.startedAt!), 60_000, 250);
            openDefaultBrowser(run);
        }
    } else if (run.mode === 'headless') {
        startLite(run);
    } else {
        openChrome(run);
    }
    run.state = 'running';
    save(run);
    logLine(id, `running, client ${run.mode}`);
}

async function teardown(run: Run) {
    const script = run.pids.script ?? run.scriptGroup;
    signalGroup(script, 'SIGCONT');
    signalGroup(script, 'SIGTERM');
    stopLite(run);
    closeChrome(run.id);
    // SIGTERM makes the engine save every player and exit (World.rebootTimer(0))
    signalGroup(run.pids.engine, 'SIGTERM');
    await waitFor(() => !alive(run.pids.engine), 20_000, 250);
    signalGroup(run.pids.engine, 'SIGKILL');
    signalGroup(run.pids.gateway, 'SIGTERM');
    await waitFor(() => !alive(run.pids.gateway) && !groupAlive(script), 5000, 250);
    signalGroup(run.pids.gateway, 'SIGKILL');
    if (groupAlive(script)) signalGroup(script, 'SIGKILL');
}

export async function stopRun(id: string) {
    const run = mustGet(id);
    if (run.state === 'stopped' || run.state === 'stopping' || run.state === 'finished') return run;
    const failed = run.state === 'error';
    run.state = 'stopping';
    save(run);
    logLine(id, 'stop');
    await teardown(run);
    const finished = readFinished(run);
    if (finished) applyFinished(run, finished);
    run.state = finished ? 'finished' : failed ? 'error' : 'stopped';
    run.note = undefined;
    run.stoppedAt = finished?.at ?? Date.now();
    run.pids = {};
    save(run);
    recordHiscore(run);
    return run;
}

export async function pauseRun(id: string) {
    const run = mustGet(id);
    if (run.state !== 'running') throw new Error(`run is ${run.state}`);
    if (liveOf(id).switching) throw new Error('a client switch is in progress');
    const status = await managementFetch(run, '/run/pause', 'POST');
    if (!status?.paused) throw new Error('engine did not confirm the pause');
    // Freeze the script too, or it keeps queueing actions against a stopped world.
    signalGroup(run.pids.script, 'SIGSTOP');
    run.state = 'paused';
    run.last = status;
    save(run);
    logLine(id, `paused at tick ${status.tick}`);
    return run;
}

export async function resumeRun(id: string) {
    const run = mustGet(id);
    if (run.state !== 'paused') throw new Error(`run is ${run.state}`);
    const status = await managementFetch(run, '/run/resume', 'POST');
    if (!status || status.paused) throw new Error('engine did not confirm the resume');
    signalGroup(run.pids.script, 'SIGCONT');
    run.state = 'running';
    run.last = status;
    save(run);
    logLine(id, `resumed at tick ${status.tick}`);
    return run;
}

export async function removeRun(id: string) {
    const run = mustGet(id);
    if (run.state !== 'stopped' && run.state !== 'error' && run.state !== 'finished') throw new Error('stop the run first');
    recordHiscore(run); // the hiscore outlives the run folder
    if (Object.values(run.pids).some(alive)) await teardown(run);
    fs.rmSync(runDir(id), { recursive: true, force: true });
    const env = parseEnvFile(botEnvPath(id));
    // only the bot.env this app wrote: scripts keep their own data in the same folder
    if (env.RS_SPEEDRUN === '1') {
        fs.rmSync(botEnvPath(id), { force: true });
        try {
            fs.rmdirSync(path.join(BOTS_DIR, id)); // succeeds only if nothing else is in it
        } catch {
            // the folder holds other files; leave it
        }
    }
    runs.delete(id);
    live.delete(id);
}

function startScript(run: Run) {
    const botEnv = parseEnvFile(botEnvPath(run.id));
    fs.rmSync(scriptExitPath(run.id), { force: true });
    fs.rmSync(scriptResultPath(run.id), { force: true });
    // the outer shell writes the script's exit code (the process is detached, so the
    // manager can't wait on it); the script runs in a shell of its own, so `exec` in it is fine
    run.pids.script = spawnDetached(run.id, 'script', ['/bin/sh', '-c', '/bin/sh -c "$1"; echo $? > "$2"', 'sh', run.script, scriptExitPath(run.id)], RS_SDK, childEnv({
        ...botEnv,
        RUN_ID: run.id,
        RUN_DIR: runDir(run.id),
        // scripts call back for checkpoints (POST /api/runs/$RUN_ID/checkpoint)
        RS_SPEEDRUN_URL: `http://localhost:${APP_PORT}`,
        RESULT_FILE: scriptResultPath(run.id),
        ...(run.checkpoint ? { CHECKPOINT: run.checkpoint } : {})
    }));
    run.scriptGroup = run.pids.script;
    run.scriptStarted = true;
    run.scriptExit = undefined;
    save(run);
    logLine(run.id, `script started: ${run.script}`);
}

// ---------------------------------------------------------------- checkpoints

export const CHECKPOINTS_DIR = path.join(import.meta.dir, 'checkpoints');

// Step state worth carrying: markers and small state files. Logs and the sample and
// decision streams belong to the run that wrote them.
function isStateFile(dir: string, f: string) {
    if (f.endsWith('.log') || f.endsWith('.jsonl') || f === 'status.json') return false;
    const st = fs.statSync(path.join(dir, f));
    return st.isFile() && st.size <= 1_000_000;
}

export function readCheckpoint(ref: string): Checkpoint {
    if (!/^[a-z0-9_]{1,12}\/[a-z0-9_.-]{1,48}$/.test(ref) || ref.includes('..')) throw new Error(`checkpoint: <run>/<label>, got "${ref}"`);
    const file = path.join(CHECKPOINTS_DIR, ref, 'checkpoint.json');
    if (!fs.existsSync(file)) throw new Error(`no checkpoint ${ref}`);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Checkpoint;
}

export function listCheckpoints(): Checkpoint[] {
    if (!fs.existsSync(CHECKPOINTS_DIR)) return [];
    const out: Checkpoint[] = [];
    for (const run of fs.readdirSync(CHECKPOINTS_DIR)) {
        const dir = path.join(CHECKPOINTS_DIR, run);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const label of fs.readdirSync(dir)) {
            try {
                out.push(readCheckpoint(`${run}/${label}`));
            } catch {
                // half-written or hand-edited; skip it
            }
        }
    }
    return out.sort((a, b) => a.run.localeCompare(b.run) || a.createdAt - b.createdAt);
}

// Takes the player's save from the engine between two ticks (no pause needed, nothing
// written to the run's own save folder) and the bot's step state from bots/<id>/run.
// A label already used for this run gets .2, .3 and so on (a step retried after a
// supervisor restart), so the first checkpoint for a step keeps its plain name.
export async function createCheckpoint(id: string, label: string, extra: Record<string, unknown> = {}): Promise<Checkpoint> {
    const run = mustGet(id);
    if (run.state !== 'running' && run.state !== 'paused') throw new Error(`run is ${run.state}`);
    const base = label.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 40);
    if (!base) throw new Error('label: a step name or similar');

    let res: Response;
    try {
        res = await fetch(`http://127.0.0.1:${run.ports.management}/run/snapshot?username=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(5000) });
    } catch (err) {
        throw new Error(`engine did not answer: ${err instanceof Error ? err.message : err}`);
    }
    const snap = (await res.json().catch(() => null)) as
        | { error?: string; username: string; profile: string; tick: number; paused: boolean; playtimeTicks: number; totalLevel: number; x: number; z: number; level: number; save: string }
        | null;
    if (!snap) throw new Error(`this run's engine has no /run/snapshot (HTTP ${res.status}); runs started before checkpoints can't make them`);
    if (!res.ok || snap.error) throw new Error(snap.error ?? `snapshot failed (HTTP ${res.status})`);

    let name = base;
    for (let n = 2; fs.existsSync(path.join(CHECKPOINTS_DIR, id, name)); n++) name = `${base}.${n}`;
    const dir = path.join(CHECKPOINTS_DIR, id, name);
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'player.sav'), Buffer.from(snap.save, 'base64'));

    const stateDir = botStateDir(id);
    const stateFiles = fs.existsSync(stateDir) ? fs.readdirSync(stateDir).filter(f => isStateFile(stateDir, f)) : [];
    for (const f of stateFiles) fs.copyFileSync(path.join(stateDir, f), path.join(dir, 'state', f));

    const cp: Checkpoint = {
        ref: `${id}/${name}`,
        run: id,
        label: name,
        createdAt: Date.now(),
        profile: snap.profile,
        tickRate: run.tickRate,
        worldTick: snap.tick,
        playtimeTicks: snap.playtimeTicks,
        totalLevel: snap.totalLevel,
        pos: { x: snap.x, z: snap.z, level: snap.level },
        paused: snap.paused,
        stats: run.last?.players.find(p => p.username === id)?.stats,
        stateFiles,
        ...(Object.keys(extra).length > 0 ? { extra } : {})
    };
    // written last: a checkpoint without checkpoint.json is skipped by listCheckpoints
    fs.writeFileSync(path.join(dir, 'checkpoint.json'), JSON.stringify(cp, null, 2));
    logLine(id, `checkpoint ${cp.ref} at world tick ${snap.tick}, ${snap.playtimeTicks} player ticks, total level ${snap.totalLevel}, ${stateFiles.length} state files`);
    return cp;
}

// ---------------------------------------------------------------- watchdog

async function watch(run: Run) {
    if (run.state === 'stopped' || run.state === 'stopping' || run.state === 'error' || run.state === 'starting' || run.state === 'finished') return;
    const l = liveOf(run.id);

    if (!alive(run.pids.engine)) {
        const finished = readFinished(run);
        if (finished) {
            // the engine shut itself down (target total or idle): stop the rest and keep the result
            logLine(
                run.id,
                stoppedIdle(finished)
                    ? `${finished.username} idle for ${finished.idleTicks ?? run.idleStopTicks} ticks; engine stopped at world tick ${finished.tick}, ${finished.playtimeTicks} player ticks, total level ${finished.totalLevel}`
                    : `${finished.username} reached total level ${finished.totalLevel} at world tick ${finished.tick}, ${finished.playtimeTicks} player ticks`
            );
            void stopRun(run.id);
            return;
        }
        run.state = 'error';
        run.error = 'engine exited; see engine.log';
        logLine(run.id, run.error);
        save(run);
        void stopRun(run.id);
        return;
    }

    const status = await managementFetch(run, '/run/status');
    if (status) {
        run.last = status;
        l.samples.push({ at: Date.now(), tick: status.tick });
        while (l.samples.length > 0 && Date.now() - l.samples[0].at > 10_000) l.samples.shift();
        // the engine is the source of truth for paused (it survives manager restarts)
        if (status.paused && run.state === 'running') run.state = 'paused';
        if (!status.paused && run.state === 'paused') run.state = 'running';
        // after the finish the engine ticks a few more times while it logs out: keep the finish values
        if (status.finished) applyFinished(run, status.finished);
    }

    if (run.viewOnlyBrowser && (run.state === 'running' || run.state === 'paused')) {
        if (run.state === 'running' && !alive(run.pids.lite) && Date.now() - l.lastLiteStart > 5000) {
            run.liteRestarts++;
            run.note = `headless client exited; restarted (${run.liteRestarts})`;
            logLine(run.id, run.note);
            startLite(run);
        }
        const viewers = status ? viewerCount(run) : 0;
        if (run.mode === 'browser') {
            if (viewers > 0) l.viewerSeen = true;
            else if (l.viewerSeen) closeViewer(run, 'browser tab closed');
            else if (Date.now() - l.viewerOpenedAt > 60_000) closeViewer(run, 'no browser attached within 60s');
        } else if (viewers > 0 && Date.now() - l.viewerClosedAt > 5000) {
            // a watch page opened by hand, or reloaded after Close
            logLine(run.id, 'browser viewer attached');
            run.mode = 'browser';
            run.note = undefined;
            l.viewerSeen = true;
        }
    } else if (run.state === 'running' && !l.switching) {
        if (run.mode === 'headless' && !alive(run.pids.lite) && Date.now() - l.lastLiteStart > 5000) {
            run.liteRestarts++;
            run.note = `headless client exited; restarted (${run.liteRestarts})`;
            logLine(run.id, run.note);
            startLite(run);
        }
        if (run.mode === 'browser') {
            const chromeUp = chromePids(run.id).length > 0;
            if (!chromeUp && l.chromeAlive) {
                // the window was closed: hand the run back to headless instead of letting the player time out
                l.chromeAlive = false;
                void switchToHeadless(run.id, 'browser window closed').catch(err => {
                    run.note = `browser closed, headless failed: ${err.message}`;
                    save(run);
                });
            } else if (chromeUp) {
                l.chromeAlive = true;
            }
        }
    }

    const inGame = status?.players.some(p => p.username === run.id && p.connected) ?? false;
    if (run.script && !run.scriptStarted && run.state === 'running' && inGame) startScript(run);
    if (run.pids.script && !alive(run.pids.script)) {
        run.pids.script = undefined;
        const code = fs.existsSync(scriptExitPath(run.id)) ? Number(fs.readFileSync(scriptExitPath(run.id), 'utf8').trim()) : NaN;
        run.scriptExit = Number.isFinite(code) ? code : null;
        logLine(run.id, `script exited${run.scriptExit === null ? '' : ` with code ${run.scriptExit}`}`);
        if (run.stopWhenScriptExits && run.state === 'running') {
            run.stopReason = `script exited${run.scriptExit === null ? '' : ` (code ${run.scriptExit})`}`;
            save(run);
            void stopRun(run.id);
            return;
        }
    }
    if (run.stopAfterTicks && status && status.tick >= run.stopAfterTicks && run.state === 'running') {
        run.stopReason = `reached the ${run.stopAfterTicks.toLocaleString()}-tick limit`;
        logLine(run.id, `world tick ${status.tick}: ${run.stopReason}`);
        save(run);
        void stopRun(run.id);
        return;
    }
    save(run);
}

export function startWatchdog() {
    let busy = false;
    setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            await Promise.all([...runs.values()].map(r => watch(r).catch(err => logLine(r.id, `watchdog: ${err}`))));
        } finally {
            busy = false;
        }
    }, 1000);
}

export function loadRuns() {
    fs.mkdirSync(RUNS_DIR, { recursive: true });
    for (const id of fs.readdirSync(RUNS_DIR)) {
        const file = path.join(RUNS_DIR, id, 'run.json');
        if (!fs.existsSync(file)) continue;
        const run = JSON.parse(fs.readFileSync(file, 'utf8')) as Run;
        if (['running', 'paused', 'starting', 'stopping'].includes(run.state) && !alive(run.pids.engine)) {
            const finished = readFinished(run);
            if (finished) applyFinished(run, finished);
            run.state = finished ? 'finished' : run.state === 'stopping' ? 'stopped' : 'error';
            if (run.state === 'error') run.error = 'engine was gone when the manager started';
            run.pids = {};
            save(run);
            recordHiscore(run);
        } else if (run.mode === 'browser') {
            liveOf(id).chromeAlive = chromePids(id).length > 0;
            // give an open tab a poll or two to show up in the engine's viewer count
            liveOf(id).viewerOpenedAt = Date.now();
        }
        runs.set(id, run);
    }
}

// ---------------------------------------------------------------- finish and hiscores

function readFinished(run: Run): Finished | null {
    const file = path.join(runDir(run.id), 'engine', 'finished.json');
    try {
        return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Finished) : null;
    } catch {
        return null;
    }
}

function applyFinished(run: Run, f: Finished) {
    run.finished = f;
    const last: EngineStatus = run.last ?? { tick: f.tick, paused: false, tickRate: run.tickRate, players: [] };
    last.tick = f.tick;
    last.finished = f;
    let p = last.players.find(x => x.username === f.username);
    if (!p) {
        p = { username: f.username, playtimeTicks: 0, totalLevel: 0, combatLevel: 0, x: 0, z: 0, level: 0, connected: false };
        last.players.push(p);
    }
    p.playtimeTicks = f.playtimeTicks;
    p.totalLevel = f.totalLevel;
    run.last = last;
}

const HISCORES_FILE = path.join(RUNS_DIR, 'hiscores.json');

export interface HiscoreEntry {
    account: string;
    createdAt: number;
    totalLevel: number;
    playtimeTicks: number;
    worldTick: number;
    maxed: boolean; // reached 99 in every stat
    reachedTarget: boolean; // the engine stopped the run at its target total
    idle?: boolean; // the engine stopped the run because the player was idle
    maxTotalLevel: number;
    target: number | null;
    finishedAt: number | null;
    state: RunState | 'removed';
    tickRate: number;
    stats?: { name: string; level: number; xp: number }[]; // runs recorded before 2026-12-16 or on older engines have none
}

function hiscoreKey(run: { id: string; createdAt: number }) {
    return `${run.id}@${run.createdAt}`;
}

function readHiscores(): Record<string, HiscoreEntry> {
    try {
        return JSON.parse(fs.readFileSync(HISCORES_FILE, 'utf8'));
    } catch {
        return {};
    }
}

function entryOf(run: Run): HiscoreEntry | null {
    // a run from a checkpoint started part way through, so its ticks don't compare
    if (run.checkpoint) return null;
    const p = run.last?.players.find(x => x.username === run.id);
    if (!p) return null;
    return {
        account: run.id,
        createdAt: run.createdAt,
        totalLevel: p.totalLevel,
        playtimeTicks: p.playtimeTicks,
        worldTick: run.last!.tick,
        maxed: !!run.finished && !stoppedIdle(run.finished) && p.totalLevel >= (run.last?.maxTotalLevel ?? 1881),
        reachedTarget: !!run.finished && !stoppedIdle(run.finished),
        idle: stoppedIdle(run.finished),
        maxTotalLevel: run.last?.maxTotalLevel ?? 1881,
        target: run.last?.stopAtTotalLevel ?? (run.stopAtTotalLevel === 'max' ? (run.last?.maxTotalLevel ?? 1881) : Number(run.stopAtTotalLevel) || null),
        finishedAt: run.finished?.at ?? null,
        state: run.state,
        tickRate: run.tickRate,
        stats: p.stats?.map(({ name, level, xp }) => ({ name, level, xp }))
    };
}

function recordHiscore(run: Run) {
    const entry = entryOf(run);
    if (!entry) return;
    const all = readHiscores();
    all[hiscoreKey(run)] = entry;
    fs.writeFileSync(HISCORES_FILE, JSON.stringify(all, null, 2));
}

// Maxed runs first, fewest player ticks wins; then everyone else by total level, then ticks.
export function listHiscores() {
    const all = readHiscores();
    for (const entry of Object.values(all)) {
        if (!runs.has(entry.account) || runs.get(entry.account)!.createdAt !== entry.createdAt) entry.state = 'removed';
    }
    for (const run of runs.values()) {
        const entry = entryOf(run);
        if (entry) all[hiscoreKey(run)] = entry;
    }
    return Object.values(all).sort((a, b) => {
        if (a.maxed !== b.maxed) return a.maxed ? -1 : 1;
        if (a.maxed) return a.playtimeTicks - b.playtimeTicks;
        return b.totalLevel - a.totalLevel || a.playtimeTicks - b.playtimeTicks;
    });
}

// One run's hiscores page, like rs-sdk's /hiscores/player/<name>: every skill with its
// rank among the runs that recorded skill stats (level, then XP, then fewer run ticks).
// createdAt picks one run when an account name was used more than once; without it,
// the latest run of that name.
export function hiscorePlayer(account: string, createdAt?: number) {
    const all = listHiscores();
    const mine = all.filter(e => e.account === account && (createdAt == null || e.createdAt === createdAt));
    if (mine.length === 0) return null;
    const entry = mine.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
    const withStats = all.filter(e => e.stats?.length);
    const xpOf = (e: HiscoreEntry, name: string) => e.stats?.find(s => s.name === name);
    const skills = (entry.stats ?? []).map(s => {
        const better = withStats.filter(o => {
            if (o === entry) return false;
            const os = xpOf(o, s.name);
            if (!os) return false;
            return os.level !== s.level ? os.level > s.level : os.xp !== s.xp ? os.xp > s.xp : o.playtimeTicks < entry.playtimeTicks;
        }).length;
        return { ...s, rank: better + 1 };
    });
    return {
        ...entry,
        stats: undefined,
        rank: all.indexOf(entry) + 1,
        totalXp: entry.stats ? entry.stats.reduce((sum, s) => sum + s.xp, 0) : null,
        skills,
        otherRuns: all.filter(e => e.account === account && e !== entry).map(e => ({ createdAt: e.createdAt, totalLevel: e.totalLevel, playtimeTicks: e.playtimeTicks }))
    };
}

// ---------------------------------------------------------------- views

export function listRuns() {
    return [...runs.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(run => {
            const l = liveOf(run.id);
            const s = l.samples;
            const ticksPerSec = s.length >= 2 && s[s.length - 1].at > s[0].at ? ((s[s.length - 1].tick - s[0].tick) * 1000) / (s[s.length - 1].at - s[0].at) : null;
            const active = run.state === 'running' || run.state === 'paused';
            return {
                ...run,
                password: undefined,
                switching: l.switching,
                ticksPerSec: active ? ticksPerSec : null,
                player: run.last?.players.find(p => p.username === run.id) ?? null,
                procs: {
                    engine: { pid: run.pids.engine, alive: alive(run.pids.engine) },
                    gateway: { pid: run.pids.gateway, alive: alive(run.pids.gateway) },
                    client: run.mode === 'headless' || run.viewOnlyBrowser ? { pid: run.pids.lite, alive: alive(run.pids.lite) } : { pid: chromePids(run.id)[0], alive: chromePids(run.id).length > 0 },
                    viewer: run.viewOnlyBrowser && run.mode === 'browser' ? { pid: undefined, alive: viewerCount(run) > 0 } : null,
                    script: run.script ? { pid: run.pids.script, alive: alive(run.pids.script) } : null
                }
            };
        });
}

// For the watch page: the game client URL (with the account password; the app only
// listens on 127.0.0.1) and live status. Falls back to the last poll once the engine
// is gone, so a finished run still shows its final stats.
export function watchInfo(id: string) {
    const run = mustGet(id);
    // viewOnly: the browser only watches (older takeover runs play in it)
    return { id: run.id, botUrl: botUrl(run), viewOnly: !!run.viewOnlyBrowser };
}

export async function liveStatus(id: string) {
    const run = mustGet(id);
    const active = run.state === 'running' || run.state === 'paused';
    const status = active ? await managementFetch(run, '/run/status') : null;
    const s = liveOf(id).samples;
    const ticksPerSec = active && s.length >= 2 && s[s.length - 1].at > s[0].at ? ((s[s.length - 1].tick - s[0].tick) * 1000) / (s[s.length - 1].at - s[0].at) : null;
    const engine = status ?? run.last ?? null;
    return {
        id: run.id,
        state: run.state,
        mode: run.mode,
        tickRate: run.tickRate,
        ticksPerSec,
        finished: run.finished ?? null,
        engine,
        player: engine?.players.find(p => p.username === run.id) ?? null
    };
}

export function readLog(id: string, name: string, bytes = 20_000): string {
    mustGet(id);
    if (!['engine', 'gateway', 'lite', 'script', 'manager'].includes(name)) throw new Error('unknown log');
    const file = logPath(id, name);
    if (!fs.existsSync(file)) return '';
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
}


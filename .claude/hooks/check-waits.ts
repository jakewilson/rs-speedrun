// Rule: maxkit scripts wait in game ticks, never wall-clock time, and use the smallest tick budget
// that guarantees the effect (sdk.waitForTicks(n), or sdk.waitForCondition with a tick bound in the
// predicate and the milliseconds only as a safety cap). Wall-clock waits drift with the tick rate
// (20 ms here, 600 ms on the public server) and waste ticks.
//
// As a PostToolUse hook on Edit|Write: checks the lines written to a maxkit or candidate kit file
// (bots/maxkit/, bots/mk_<name>/) and blocks with the offending lines so Claude fixes them.
//   bun check-waits.ts --text <label> < lines   checks text on stdin (kit.sh promote uses this);
//                                              exits 1 and prints the offending lines
// A line that really needs wall-clock time (process plumbing: kill grace, polling a file) passes
// with a "wall-clock ok" comment on it.

const KIT_FILE = /\/bots\/(maxkit|mk_[^/]+)\/[^/]+\.(ts|sh)$/;

function offending(text: string, isShell: boolean): string[] {
    const out: string[] = [];
    for (const line of text.split('\n')) {
        if (/wall-clock ok/i.test(line)) continue;
        const code = line.replace(/\/\/.*$/, '');
        if (isShell) {
            if (/(^|[;&|\s])sleep\s+[\d.]+/.test(code.replace(/#.*$/, ''))) out.push(line.trim());
            continue;
        }
        if (/\bsetTimeout\s*\(/.test(code) || /\bBun\.sleep(Sync)?\s*\(/.test(code) || /\bawait\s+sleep\s*\(/.test(code)) out.push(line.trim());
        // waitForCondition needs a tick bound in its predicate; the ms argument is only a safety cap
        else if (/\bwaitForCondition\s*\(/.test(code) && !/tick/i.test(code)) out.push(line.trim());
    }
    return out;
}

const advice = 'maxkit waits are in ticks, never seconds: use sdk.waitForTicks(n) with the smallest n that guarantees the effect, or sdk.waitForCondition with a tick bound in the predicate (st.tick - t0 > n) and the ms only as a safety cap. If this line is process plumbing that must use wall-clock time, add a "// wall-clock ok" comment to it.';

if (process.argv[2] === '--text') {
    const label = process.argv[3] ?? 'stdin';
    const bad = offending(await new Response(Bun.stdin.stream()).text(), label.endsWith('.sh'));
    if (bad.length) {
        console.log(`${label}: waits in wall-clock time:\n${bad.map((l) => `  ${l}`).join('\n')}\n${advice}`);
        process.exit(1);
    }
    process.exit(0);
}

const input = JSON.parse((await new Response(Bun.stdin.stream()).text()) || '{}');
const file: string = input.tool_input?.file_path ?? input.tool_response?.filePath ?? '';
if (!KIT_FILE.test(file)) process.exit(0);
const written: string = input.tool_name === 'Write'
    ? input.tool_input?.content ?? ''
    : [input.tool_input?.new_string ?? '', ...((input.tool_input?.edits ?? []) as any[]).map((e) => e.new_string ?? '')].join('\n');
const bad = offending(written, file.endsWith('.sh'));
if (bad.length) {
    console.log(JSON.stringify({
        decision: 'block',
        reason: `${file} now waits in wall-clock time:\n${bad.map((l) => `  ${l}`).join('\n')}\n${advice}`
    }));
}

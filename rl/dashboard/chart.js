// Small SVG charts for the dashboard: lines over training time with a crosshair tooltip,
// and sparklines. Colours come from CSS variables, so the page's theme decides them.

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (parent) parent.appendChild(node);
    return node;
};

export function compact(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '–';
    const a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (a >= 1e4) return (v / 1e3).toFixed(0) + 'K';
    if (a >= 100) return Math.round(v).toLocaleString();
    if (a >= 1) return v.toFixed(1).replace(/\.0$/, '');
    if (a === 0) return '0';
    return v.toPrecision(digits);
}

// round tick steps: 1, 2, 2.5, 5 x 10^n
function ticks(min, max, count = 4) {
    if (max === min) max = min + 1;
    const raw = (max - min) / count;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw);
    const out = [];
    for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toPrecision(12));
    return out;
}

// One y-scale per chart, always. series: [{ name, color, values, dash }]; x: numbers
// refs: [{ value, label }] dashed reference lines; xFormat/yFormat format ticks and tooltip
export function lineChart(host, { x, series, refs = [], yMin, yMax, xLabel = 'hours', yFormat = compact, xFormat = v => compact(v), height = 190, step = false }) {
    host.replaceChildren();
    const width = Math.max(240, host.clientWidth || 480);
    const m = { top: refs.length ? 18 : 10, right: 14, bottom: 24, left: 44 };
    const w = width - m.left - m.right;
    const h = height - m.top - m.bottom;
    const svg = el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'chart', role: 'img' });
    host.appendChild(svg);
    const shown = series.filter(s => s.values.some(v => v !== null));
    const xs = x.filter(v => v !== null);
    if (!xs.length || !shown.length) {
        el('text', { x: width / 2, y: height / 2, class: 'empty', 'text-anchor': 'middle' }, svg).textContent = 'no data yet';
        return;
    }
    const all = shown.flatMap(s => s.values).filter(v => v !== null).concat(refs.map(r => r.value));
    let lo = yMin ?? Math.min(...all);
    let hi = yMax ?? Math.max(...all);
    if (yMin === undefined && lo > 0 && lo < hi * 0.4) lo = 0;
    const pad = Math.max(hi - lo, Math.abs(hi) * 0.04, 1e-9) - (hi - lo); // a flat line gets a little room
    if (pad > 0) [lo, hi] = [yMin ?? lo - pad / 2, yMax ?? hi + pad / 2];
    const yt = ticks(lo, hi);
    lo = Math.min(lo, yt[0]);
    hi = Math.max(hi, yt.at(-1));
    const x0 = Math.min(...xs);
    const x1 = Math.max(...xs) === x0 ? x0 + 1 : Math.max(...xs);
    const sx = v => m.left + ((v - x0) / (x1 - x0)) * w;
    const sy = v => m.top + h - ((v - lo) / (hi - lo)) * h;

    const grid = el('g', { class: 'grid' }, svg);
    for (const t of yt) {
        el('line', { x1: m.left, x2: m.left + w, y1: sy(t), y2: sy(t) }, grid);
        el('text', { x: m.left - 6, y: sy(t) + 4, 'text-anchor': 'end', class: 'tick' }, grid).textContent = yFormat(t);
    }
    for (const t of ticks(x0, x1, Math.max(2, Math.floor(w / 90)))) {
        if (t < x0 || sx(t) > m.left + w - 44) continue; // leave room for the unit
        el('text', { x: sx(t), y: m.top + h + 16, 'text-anchor': 'middle', class: 'tick' }, grid).textContent = xFormat(t);
    }
    el('text', { x: m.left + w, y: m.top + h + 16, 'text-anchor': 'end', class: 'tick unit' }, grid).textContent = xLabel;
    for (const r of refs) {
        el('line', { x1: m.left, x2: m.left + w, y1: sy(r.value), y2: sy(r.value), class: 'ref' }, svg);
        el('text', { x: m.left + w - 2, y: sy(r.value) - 4, 'text-anchor': 'end', class: 'ref-label' }, svg).textContent = `${r.label} ${yFormat(r.value)}`;
    }
    for (const s of shown) {
        let d = '';
        let pen = false;
        s.values.forEach((v, i) => {
            if (v === null || x[i] === null) {
                pen = false;
                return;
            }
            const px = sx(x[i]).toFixed(1);
            const py = sy(v).toFixed(1);
            if (step && pen) d += `H${px}V${py}`;
            else d += `${pen ? 'L' : 'M'}${px},${py}`;
            pen = true;
        });
        el('path', { d, class: 'line', stroke: s.color, 'stroke-dasharray': s.dash ? '5 3' : 'none' }, svg);
        const lastIndex = s.values.findLastIndex(v => v !== null);
        if (lastIndex >= 0) el('circle', { cx: sx(x[lastIndex]), cy: sy(s.values[lastIndex]), r: 4, fill: s.color, class: 'end' }, svg);
    }

    // crosshair: snaps to the nearest x and lists every series there
    const cross = el('line', { y1: m.top, y2: m.top + h, class: 'cross', visibility: 'hidden' }, svg);
    const dots = shown.map(s => el('circle', { r: 4, fill: s.color, class: 'end', visibility: 'hidden' }, svg));
    const hit = el('rect', { x: m.left, y: m.top, width: w, height: h, fill: 'transparent', tabindex: 0 }, svg);
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.hidden = true;
    host.appendChild(tip);
    const show = i => {
        if (i < 0) return;
        cross.setAttribute('x1', sx(x[i]));
        cross.setAttribute('x2', sx(x[i]));
        cross.setAttribute('visibility', 'visible');
        tip.replaceChildren();
        const head = document.createElement('div');
        head.className = 'tip-x';
        head.textContent = `${xFormat(x[i])} ${xLabel}`;
        tip.appendChild(head);
        shown.forEach((s, k) => {
            const v = s.values[i];
            dots[k].setAttribute('visibility', v === null ? 'hidden' : 'visible');
            if (v === null) return;
            dots[k].setAttribute('cx', sx(x[i]));
            dots[k].setAttribute('cy', sy(v));
            const row = document.createElement('div');
            row.className = 'tip-row';
            const key = document.createElement('span');
            key.className = 'key-line';
            key.style.background = s.color;
            const val = document.createElement('b');
            val.textContent = yFormat(v);
            const name = document.createElement('span');
            name.textContent = s.name;
            row.append(key, val, name);
            tip.appendChild(row);
        });
        tip.hidden = false;
        const left = sx(x[i]) + 12;
        tip.style.left = `${left + tip.offsetWidth > width ? sx(x[i]) - tip.offsetWidth - 12 : left}px`;
        tip.style.top = `${m.top}px`;
    };
    const nearest = px => {
        let best = -1;
        let dist = Infinity;
        x.forEach((v, i) => {
            if (v === null) return;
            const d = Math.abs(sx(v) - px);
            if (d < dist) [best, dist] = [i, d];
        });
        return best;
    };
    let at = -1;
    hit.addEventListener('pointermove', e => show((at = nearest(e.offsetX))));
    hit.addEventListener('pointerleave', () => {
        cross.setAttribute('visibility', 'hidden');
        dots.forEach(d => d.setAttribute('visibility', 'hidden'));
        tip.hidden = true;
    });
    hit.addEventListener('keydown', e => {
        const valid = x.map((v, i) => (v === null ? -1 : i)).filter(i => i >= 0);
        if (!valid.length) return;
        const k = valid.indexOf(at);
        if (e.key === 'ArrowRight') show((at = valid[Math.min(valid.length - 1, k + 1)]));
        if (e.key === 'ArrowLeft') show((at = valid[Math.max(0, k < 0 ? valid.length - 1 : k - 1)]));
    });
    hit.addEventListener('focus', () => show((at = x.findLastIndex(v => v !== null))));
    hit.addEventListener('blur', () => hit.dispatchEvent(new Event('pointerleave')));
}

export function sparkline(host, values, color, { width = 96, height = 26, max } = {}) {
    host.replaceChildren();
    const pts = values.map((v, i) => [i, v]).filter(p => p[1] !== null);
    const svg = el('svg', { width, height, class: 'spark', 'aria-hidden': 'true' }, host);
    if (pts.length < 2) return;
    const lo = Math.min(...pts.map(p => p[1]));
    const hi = Math.max(max ?? -Infinity, ...pts.map(p => p[1]));
    const sx = i => 2 + (i / (values.length - 1)) * (width - 6);
    const sy = v => height - 3 - ((v - lo) / (hi - lo || 1)) * (height - 6);
    el('path', { d: pts.map((p, k) => `${k ? 'L' : 'M'}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(''), class: 'spark-line' }, svg);
    const [i, v] = pts.at(-1);
    el('circle', { cx: sx(i), cy: sy(v), r: 3, fill: color }, svg);
}

// /sectors: daily market + sector study. Server-rendered (inline SVG), one small sort script for the heat table.
import {emitFunction, escapeHtml, isNum, pageShell, pct, pill, renderMarkdown, scriptPrelude, stripPreamble} from './ui-common.js';

export const SECTOR_NAMES = {XLK: '科技', XLC: '通信', XLY: '可选消费', XLP: '必需消费', XLF: '金融', XLV: '医疗', XLI: '工业',
 XLE: '能源', XLB: '材料', XLU: '公用事业', XLRE: '房地产', SPY: '标普500', QQQ: '纳指100', IWM: '小盘股', RSP: '标普等权', DIA: '道指', TLT: '长期美债'};
const QUADRANTS = {leading: ['领先', 'q-lead'], weakening: ['转弱', 'q-weak'], lagging: ['落后', 'q-lag'], improving: ['改善', 'q-imp']};
const STANCE = {overweight: ['超配', 'long'], neutral: ['中性', 'flat'], underweight: ['低配', 'short']};
const HEAT_ROWS = ['SPY', 'QQQ', 'IWM', 'RSP'];
const WEEKDAYS = '日一二三四五六';
const weekday = day => '周' + WEEKDAYS[new Date(day + 'T12:00:00Z').getUTCDay()];

const sectorsCss = `
.hd{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.asof{font-size:26px;font-weight:700;margin:6px 0 0;letter-spacing:-.3px}.asof small{font-size:14px;font-weight:500;color:var(--muted);margin-left:6px}
.oneline{font-size:16px;line-height:1.6;margin:10px 0 0;padding:10px 12px;border-radius:10px;background:var(--bg)}
.mk{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:14px}
.hist{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--muted)}
.hist select,.hist button{padding:4px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
.pc{display:inline-block;font-size:12px;padding:2px 8px;border-radius:999px;background:var(--flat-soft);color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.pc b{font-weight:600;color:var(--ink)}.pc.up{background:var(--long-soft)}.pc.up b{color:var(--long)}.pc.dn{background:var(--short-soft)}.pc.dn b{color:var(--short)}
.fc{border-bottom:1px solid var(--line);padding:8px 0}.fc:last-of-type{border-bottom:0}
.fc-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.fc-sym{font-weight:700;min-width:3.6em}.fc-sym small{display:block;font-weight:400;color:var(--muted);font-size:11px}
table.fct td,table.fct th{padding:5px 3px;text-align:center}table.fct td:first-child,table.fct th:first-child{text-align:left}
table.fct tr:not(.inv) td{border-bottom:0}table.fct td small{display:inline;margin-left:4px}table.fct .pill{min-width:0;padding:2px 7px;font-size:12px}
table.fct tr.inv td{text-align:left;font-size:12px;color:var(--muted);padding-top:0;white-space:normal;overflow-wrap:anywhere}
.fc-inv{font-size:12.5px;color:var(--muted);margin:3px 0 0 0;overflow-wrap:anywhere}
.watch{margin:6px 0 0;padding-left:18px;font-size:14px}.watch li{margin:4px 0}.watch b{font-variant-numeric:tabular-nums}
.coin{font-size:13px;color:var(--warn);background:var(--warn-soft);border-radius:8px;padding:6px 10px;margin:8px 0 0}
table.heat td,table.heat th{padding:7px 5px;white-space:nowrap}
table.heat td.r{border-radius:4px}
table.heat td:first-child{white-space:normal;min-width:6.5em}table.heat td:first-child b{font-size:14px}table.heat td small{white-space:normal}
table.heat th[data-k]{cursor:pointer}table.heat th[aria-sort]{color:var(--ink);font-weight:600}
table.heat tbody.idx td{background:color-mix(in srgb,var(--bg) 55%,transparent)}
.em{letter-spacing:1px;font-size:12px}.em .a{color:var(--long)}.em .b{color:var(--short)}.em .n{color:var(--faint)}
.q{font-size:11.5px;padding:2px 7px;border-radius:999px;white-space:nowrap}
.q-lead{background:var(--long-soft);color:var(--long)}.q-weak{background:var(--warn-soft);color:var(--warn)}
.q-lag{background:var(--short-soft);color:var(--short)}.q-imp{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent)}
svg.rrg,svg.corr{display:block;width:100%;height:auto}
svg .qbg.q-lead{fill:var(--long-soft)}svg .qbg.q-weak{fill:var(--warn-soft)}svg .qbg.q-lag{fill:var(--short-soft)}svg .qbg.q-imp{fill:color-mix(in srgb,var(--accent) 12%,transparent)}
svg .qlab{font-size:13px;font-weight:600;fill:var(--faint)}svg.rrg text{font-size:12px}svg.rrg text.sym{font-size:13px}
svg polyline.tail{fill:none;stroke-width:1.6;stroke-linejoin:round;opacity:.55}
svg .pt-lead{fill:var(--long);stroke:var(--long)}svg .pt-weak{fill:var(--warn);stroke:var(--warn)}svg .pt-lag{fill:var(--short);stroke:var(--short)}svg .pt-imp{fill:var(--accent);stroke:var(--accent)}
svg .sym{font-weight:700;fill:var(--ink);stroke:var(--card);stroke-width:3px;paint-order:stroke}
svg .cv{font-size:10px;fill:var(--ink)}svg .cl{font-size:10.5px;fill:var(--muted)}
.corr-wrap{min-width:420px;max-width:620px}
.sm{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
.sm>div{background:var(--bg);border-radius:10px;padding:8px 10px;min-width:0}
.sm .t{font-size:12px;color:var(--muted)}.sm .v{font-weight:700;font-variant-numeric:tabular-nums}.sm .v small{font-weight:500;font-size:12px;margin-left:4px}
svg.spark{display:block;width:100%;height:36px;margin-top:4px}svg.spark polyline{fill:none;stroke:var(--accent);stroke-width:1.5}svg.spark .mid{stroke:var(--line)}
.sc td,.sc th{white-space:nowrap;padding:7px 3px}.sc td:first-child{white-space:normal;min-width:5em}.sc tr.me td{font-weight:600}
.sc-h{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 4px}.sc-h h3{margin:0}
.foot-meta{font-size:12px;color:var(--faint);margin:10px 0 0;overflow-wrap:anywhere}
@media(max-width:600px){table.heat .w{display:none}table.heat td,table.heat th{padding:6px 3px}table.heat td:first-child{min-width:5.5em}table.heat .pill{min-width:0;padding:2px 6px;font-size:12px}.asof{font-size:22px}}
`;

const f1 = v => isNum(v) ? (v * 100).toFixed(0) + '%' : '—';
const f3 = v => isNum(v) ? v.toFixed(3) : '—';
const pctTone = v => !isNum(v) ? '' : v > 0 ? 'pos' : v < 0 ? 'neg' : '';

// Probability chip: green above 55%, red below 45%, grey in between.
export function probChip(label, p) {
 const cls = !isNum(p) ? '' : p > .55 ? ' up' : p < .45 ? ' dn' : '';
 return '<span class="pc' + cls + '">' + escapeHtml(label) + ' <b>' + f1(p) + '</b></span>';
}

export function stancePill(stance) {
 const [text, cls] = STANCE[stance] || ['—', 'flat'];
 return '<span class="pill ' + cls + '">' + text + '</span>';
}

export function quadrantChip(q) {
 const [text, cls] = QUADRANTS[q] || [];
 return text ? '<span class="q ' + cls + '">' + text + '</span>' : '<span class="q">基准</span>';
}

// Short plain-language Brooks state from the bar_features summary.
export function brooksState(b) {
 if (!b) return '—';
 const tr = parseInt(String(b.trading_range_evidence || '0'), 10);
 const parts = [tr >= 3 ? '区间' : b.current_leg === 'up' ? '上涨腿' : b.current_leg === 'down' ? '下跌腿' : '不明'];
 const gap = b.ema_gap_run || {};
 if (gap.bars >= 5) parts.push((gap.side === 'above_gap' ? '均线上方' : '均线下方') + gap.bars + '根');
 for (const w of b.wedges || []) parts.push(w.kind === 'wedge_top_candidate' ? '楔形顶?' : '楔形底?');
 const run = b.consecutive_strong_bars || {};
 if (run.count >= 2) parts.push('连续' + run.count + '根' + (run.dir === 'bull' ? '强阳' : '强阴'));
 return parts.join(' · ');
}

function emaMarks(f) {
 return '<span class="em" title="收盘价相对 EMA20 / 50 / 200">' + [20, 50, 200].map(n => {
  const v = f['vs_ema' + n];
  return !isNum(v) ? '<span class="n">·</span>' : v > 0 ? '<span class="a">▲</span>' : '<span class="b">▼</span>';
 }).join('') + '</span>';
}

function heatCell(v, scale, cls = '') {
 const a = isNum(v) ? Math.min(1, Math.abs(v) / scale) * 32 : 0;
 const bg = a ? ' style="background:color-mix(in srgb,var(--' + (v > 0 ? 'long' : 'short') + ') ' + a.toFixed(0) + '%,transparent)"' : '';
 return '<td class="r ' + pctTone(v) + (cls ? ' ' + cls : '') + '" data-v="' + (isNum(v) ? v : '') + '"' + bg + '>' + pct(v, 1) + '</td>';
}

function heatRow(sym, f, stance) {
 const order = {leading: 4, improving: 3, weakening: 2, lagging: 1};
 return '<tr><td data-v="' + escapeHtml(sym) + '"><b>' + escapeHtml(sym) + '</b> <small>' + escapeHtml(SECTOR_NAMES[sym] || '') +
  ' · ' + escapeHtml(brooksState(f.brooks)) + '</small></td>' +
  heatCell(f.ret_1, .02, 'w') + heatCell(f.ret_5, .04) + heatCell(f.ret_20, .08) + heatCell(f.ret_60, .15, 'w') +
  '<td data-v="' + [20, 50, 200].reduce((s, n) => s + (f['vs_ema' + n] > 0 ? 1 : 0), 0) + '">' + emaMarks(f) + '</td>' +
  '<td data-v="' + (order[f.quadrant] || 0) + '">' + quadrantChip(f.quadrant) + '</td>' +
  '<td class="w" data-v="' + (isNum(f.vol_last_vs_20) ? f.vol_last_vs_20 : '') + '" title="5日/20日均量 ' + (isNum(f.vol_5_vs_20) ? f.vol_5_vs_20.toFixed(2) : '—') +
  '，5日上涨量/下跌量 ' + (isNum(f.up_down_vol_5) ? f.up_down_vol_5.toFixed(2) : '—') + '">' + (isNum(f.vol_last_vs_20) ? f.vol_last_vs_20.toFixed(2) + '×' : '—') + '</td>' +
  '<td data-v="' + ({overweight: 3, neutral: 2, underweight: 1}[stance] || 0) + '">' + (stance ? stancePill(stance) : '—') + '</td></tr>';
}

export function heatTable(features, calls) {
 const sym = features.symbols || {}, sectors = features.sector_symbols || Object.keys(calls?.sectors || {});
 const head = ['代码', '1日', '5日', '20日', '60日', '均线<small>20/50/200</small>', 'RS', '量比', '立场'];
 const wide = new Set([1, 4, 7]);
 return '<div class="table-scroll"><table class="heat" id="heat"><thead><tr>' + head.map((h, i) =>
  '<th' + (wide.has(i) ? ' class="w"' : '') + ' data-k="' + i + '" title="点击排序（板块）">' + h + '</th>').join('') + '</tr></thead>' +
  '<tbody class="idx">' + HEAT_ROWS.filter(s => sym[s]).map(s => heatRow(s, sym[s], null)).join('') + '</tbody>' +
  '<tbody class="sec">' + sectors.filter(s => sym[s]).map(s => heatRow(s, sym[s], calls?.sectors?.[s]?.stance)).join('') + '</tbody></table></div>';
}

export function rrgSvg(features) {
 const sectors = (features.sector_symbols || []).filter(s => features.symbols?.[s]?.tail?.length);
 if (!sectors.length) return '<p class="empty">RS 数据不足（需要约 60 个交易日）。</p>';
 const pts = sectors.flatMap(s => features.symbols[s].tail);
 const xs = [100, ...pts.map(p => p.rs_ratio)], ys = [100, ...pts.map(p => p.rs_momentum)];
 const span = (a, pad) => { const lo = Math.min(...a), hi = Math.max(...a), d = Math.max(100 - lo, hi - 100, .5) * pad; return [100 - d, 100 + d]; };
 const [x0, x1] = span(xs, 1.12), [y0, y1] = span(ys, 1.12);
 const W = 420, H = 360, L = 30, R = 10, T = 8, B = 28;
 const x = v => L + (v - x0) / (x1 - x0) * (W - L - R), y = v => T + (y1 - v) / (y1 - y0) * (H - T - B);
 const cx = x(100), cy = y(100);
 const out = [
  `<rect class="qbg q-imp" x="${L}" y="${T}" width="${cx - L}" height="${cy - T}"/>`, `<rect class="qbg q-lead" x="${cx}" y="${T}" width="${W - R - cx}" height="${cy - T}"/>`,
  `<rect class="qbg q-lag" x="${L}" y="${cy}" width="${cx - L}" height="${H - B - cy}"/>`, `<rect class="qbg q-weak" x="${cx}" y="${cy}" width="${W - R - cx}" height="${H - B - cy}"/>`,
  `<text class="qlab" x="${L + 6}" y="${T + 16}">改善</text>`, `<text class="qlab" x="${W - R - 6}" y="${T + 16}" text-anchor="end">领先</text>`,
  `<text class="qlab" x="${L + 6}" y="${H - B - 8}">落后</text>`, `<text class="qlab" x="${W - R - 6}" y="${H - B - 8}" text-anchor="end">转弱</text>`,
  `<text x="${(L + W - R) / 2}" y="${H - 6}" text-anchor="middle">相对强弱（RS-Ratio，100 = 50日均值）</text>`,
  `<text x="11" y="${(T + H - B) / 2}" text-anchor="middle" transform="rotate(-90 11 ${(T + H - B) / 2})">RS 动量（10日）</text>`];
 for (const s of sectors) {
  const f = features.symbols[s], cls = 'pt-' + (QUADRANTS[f.quadrant]?.[1] || 'q-lag').slice(2);
  const tail = f.tail.map(p => x(p.rs_ratio).toFixed(1) + ',' + y(p.rs_momentum).toFixed(1));
  const head = f.tail.at(-1);
  out.push(`<polyline class="tail ${cls}" points="${tail.join(' ')}"/>`);
  for (const p of f.tail.slice(0, -1)) out.push(`<circle class="${cls}" cx="${x(p.rs_ratio).toFixed(1)}" cy="${y(p.rs_momentum).toFixed(1)}" r="1.8" opacity=".5"/>`);
  out.push(`<circle class="${cls}" cx="${x(head.rs_ratio).toFixed(1)}" cy="${y(head.rs_momentum).toFixed(1)}" r="5"><title>${escapeHtml(s)} ${escapeHtml(SECTOR_NAMES[s] || '')}：RS-Ratio ${head.rs_ratio.toFixed(2)}，动量 ${head.rs_momentum.toFixed(2)}</title></circle>`);
  out.push(`<text class="sym" x="${(x(head.rs_ratio) + 7).toFixed(1)}" y="${(y(head.rs_momentum) + 4).toFixed(1)}">${escapeHtml(s)}</text>`);
 }
 return `<svg class="rrg" viewBox="0 0 ${W} ${H}" role="img" aria-label="板块相对强弱象限图（含最近10日轨迹）">${out.join('')}</svg>`;
}

export function corrSvg(corr) {
 if (!corr?.matrix?.length) return '<p class="empty">相关性数据不足。</p>';
 const n = corr.symbols.length, c = 32, L = 44, T = 22, W = L + n * c + 4, H = T + n * c + 4;
 const out = [];
 corr.symbols.forEach((s, i) => {
  out.push(`<text class="cl" x="${L + i * c + c / 2}" y="${T - 7}" text-anchor="middle">${escapeHtml(s)}</text>`);
  out.push(`<text class="cl" x="${L - 5}" y="${T + i * c + c / 2 + 4}" text-anchor="end">${escapeHtml(s)}</text>`);
 });
 corr.matrix.forEach((row, i) => row.forEach((r, j) => {
  const ok = isNum(r), a = ok ? Math.min(1, Math.abs(r)) * .85 : 0;
  out.push(`<rect x="${L + j * c}" y="${T + i * c}" width="${c - 1}" height="${c - 1}" fill="var(${ok && r < 0 ? '--short' : '--accent'})" fill-opacity="${a.toFixed(2)}"><title>${escapeHtml(corr.symbols[i])} / ${escapeHtml(corr.symbols[j])}：${ok ? r.toFixed(2) : '—'}</title></rect>`);
  if (i !== j && ok) out.push(`<text class="cv" x="${L + j * c + c / 2}" y="${T + i * c + c / 2 + 3.5}" text-anchor="middle"${a > .55 ? ' style="fill:var(--card)"' : ''}>${r.toFixed(2).replace(/^(-?)0\./, '$1.')}</text>`);
 }));
 return `<div class="chart-scroll"><div class="corr-wrap"><svg class="corr" viewBox="0 0 ${W} ${H}" role="img" aria-label="60日日收益相关性矩阵">${out.join('')}</svg></div></div>`;
}

export function spark(values, {min, max} = {}) {
 const v = values.map((x, i) => [i, x]).filter(([, x]) => isNum(x));
 if (v.length < 2) return '';
 const lo = min ?? Math.min(...v.map(p => p[1])), hi = max ?? Math.max(...v.map(p => p[1])), W = 150, H = 36;
 const x = i => (i / (values.length - 1) * (W - 2) + 1).toFixed(1), y = val => (H - 2 - (hi > lo ? (val - lo) / (hi - lo) : .5) * (H - 4)).toFixed(1);
 return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${v.map(([i, val]) => x(i) + ',' + y(val)).join(' ')}"/></svg>`;
}

function multiples(m) {
 if (!m) return '<p class="empty">暂无。</p>';
 const n = m.breadth?.n ?? 11, bh = m.breadth_history || [], cells = [];
 const card = (t, v, sub, svg, title = '') => cells.push(`<div${title ? ' title="' + escapeHtml(title) + '"' : ''}><div class="t">${t}</div><div class="v">${v}${sub ? '<small>' + sub + '</small>' : ''}</div>${svg}</div>`);
 for (const k of [20, 50, 200]) card('站上 EMA' + k + ' 的板块', (m.breadth?.['above_ema' + k] ?? '—') + ' / ' + n, '', spark(bh.map(b => b['above_ema' + k]), {min: 0, max: n}));
 card('20日新高 / 新低', (m.breadth?.new_high_20 ?? '—') + ' / ' + (m.breadth?.new_low_20 ?? '—'), '', spark(bh.map(b => b.new_high_20 - b.new_low_20), {min: -n, max: n}), '曲线 = 新高数 − 新低数');
 const c = m.correlation;
 if (c) card('板块平均相关性（60日）', f3(c.avg_pairwise), '20日前 ' + f3(c.avg_pairwise_20d_ago), spark((c.avg_pairwise_history || []).map(p => p.avg_pairwise)));
 card('板块分化度（20日收益标准差）', isNum(m.dispersion_20) ? (m.dispersion_20 * 100).toFixed(1) + '%' : '—', '', spark(m.dispersion_history || []));
 for (const [k, r] of Object.entries(m.ratios || {})) card(escapeHtml(k), isNum(r.value) ? r.value.toFixed(3) : '—', '<span class="' + pctTone(r.change_20) + '">20日 ' + pct(r.change_20, 1) + '</span>', spark(r.history || []));
 return '<div class="sm">' + cells.join('') + '</div>';
}

function forecastCard(calls, features) {
 const m = calls.market || {}, sectors = features?.sector_symbols?.filter(s => calls.sectors?.[s]) || Object.keys(calls.sectors || {});
 const row = (sym, chips, extra = '') => '<div class="fc"><div class="fc-top"><span class="fc-sym">' + escapeHtml(sym) + '<small>' + escapeHtml(SECTOR_NAMES[sym] || '') + '</small></span>' + chips + '</div>' + extra + '</div>';
 const cell = p => '<td><span class="pc' + (!isNum(p) ? '' : p > .55 ? ' up' : p < .45 ? ' dn' : '') + '"><b>' + f1(p) + '</b></span></td>';
 const rows = [row('SPY', probChip('次日涨', m.p_spy_up_1) + probChip('5日涨', m.p_spy_up_5) + probChip('20日涨', m.p_spy_up_20) + pill(m.always_in, true))];
 const table = '<div class="table-scroll"><table class="fct"><thead><tr><th>板块</th><th>次日涨</th><th>5日涨</th><th>5日<br>跑赢</th><th>20日<br>跑赢</th><th>立场</th></tr></thead><tbody>' +
  sectors.map(s => { const c = calls.sectors[s];
   return '<tr><td><b>' + escapeHtml(s) + '</b><small>' + escapeHtml(SECTOR_NAMES[s] || '') + '</small></td>' + cell(c.p_up_1) + cell(c.p_up_5) + cell(c.p_outperform_5) +
    cell(c.p_outperform_20) + '<td>' + stancePill(c.stance) + '</td></tr><tr class="inv"><td colspan="6">失效条件：' + escapeHtml(c.invalidation) + '</td></tr>'; }).join('') +
  '</tbody></table></div>';
 rows.push(table);
 const watch = (calls.watch || []).map(w => '<li><b>' + escapeHtml(w.symbol) + ' ' + (isNum(w.level) ? w.level.toFixed(2) : '—') + '</b>：' + escapeHtml(w.condition) + ' → ' + escapeHtml(w.meaning) + '</li>').join('');
 return `<section class="card" aria-labelledby="fc-title"><h2 id="fc-title">今日预测</h2>
 <p class="sub">「次日涨」= 下一个交易日开盘到再下一个开盘上涨的概率；「5日/20日」同样从次日开盘算起；「跑赢」= 同期收益高于 SPY。</p>
 ${rows.join('')}
 ${watch ? '<h3>下一交易日看点</h3><ul class="watch">' + watch + '</ul>' : ''}
 <p class="coin">次日和 5 日的涨跌本来就接近抛硬币：50% 附近的数字表示没有把握，不是信号。只有长期、大量的记分才能说明这些概率有没有用。</p>
</section>`;
}

function metricRow(name, m, h, cls = '') {
 const prob = m && 'brier' in m;
 return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + name + '</td><td>' + (m ? m.n + '<small>有效样本约 ' + (m.n / h).toFixed(m.n / h < 10 ? 1 : 0) + '</small>' : '—') + '</td>' +
  '<td>' + (prob ? f3(m.brier) : '—') + '</td><td>' + (prob ? f3(m.log_loss) : '—') + '</td>' +
  '<td>' + (m && isNum(m.hit_rate) ? f1(m.hit_rate) + '<small>覆盖 ' + f1(m.coverage) + '</small>' : '—' + (m ? '<small>覆盖 ' + f1(m.coverage) + '</small>' : '')) + '</td></tr>';
}

export function scorecard(scores) {
 if (!scores) return '<p class="empty">暂无记分。</p>';
 const groups = (scores.groups || []).map(g => {
  const b = g.baselines || {};
  return `<div class="sc-h"><h3>${escapeHtml(g.label)}</h3>${g.few ? '<span class="chip warn">样本太少，仅供参考</span>' : ''}<span class="chip">已出结果 ${g.matured} · 待定 ${g.pending}${g.missing ? ' · 缺数据 ' + g.missing : ''}</span></div>
<div class="table-scroll"><table class="sc"><thead><tr><th>谁</th><th>已出结果</th><th>Brier<small>50%=.25</small></th><th>对数损失<small>50%=.693</small></th><th>方向命中<small>p≠50%</small></th></tr></thead><tbody>
${metricRow('Claude', g.claude, g.h, 'me')}${metricRow('历史基准率', b.base_rate, g.h)}${metricRow('昨日方向延续', b.persistence, g.h)}${b.rs_momentum ? metricRow('RS 动量规则', b.rs_momentum, g.h) : ''}${metricRow('全部 50%', b.coin, g.h)}
</tbody></table></div>`;
 }).join('');
 const s = scores.stance || {}, rs = s.baselines?.rs_momentum || {};
 const ai = scores.always_in || {};
 return `${groups}
<div class="sc-h"><h3>20日立场（超配 / 低配 vs SPY）</h3>${s.few ? '<span class="chip warn">样本太少，仅供参考</span>' : ''}<span class="chip">已出结果 ${s.matured ?? 0}（有效样本约 ${((s.matured || 0) / 20).toFixed(1)}）· 待定 ${s.pending ?? 0}</span></div>
<div class="table-scroll"><table class="sc"><thead><tr><th>谁</th><th>方向命中</th><th>覆盖</th><th>超配−低配 平均相对收益<small>按判断日平均</small></th></tr></thead><tbody>
<tr class="me"><td>Claude</td><td>${f1(s.hit_rate)}</td><td>${f1(s.coverage)}</td><td>${pct(s.spread?.mean, 2)}<small>${s.spread?.n_dates ?? 0} 个判断日</small></td></tr>
<tr><td>RS 动量规则（60日 RS 前3超配、后3低配）</td><td>${f1(rs.hit_rate)}</td><td>${f1(rs.coverage)}</td><td>${pct(rs.spread?.mean, 2)}<small>${rs.spread?.n_dates ?? 0} 个判断日</small></td></tr>
<tr><td>全部中性</td><td>—</td><td>0%</td><td>${s.matured ? '0.00%' : '—'}</td></tr>
</tbody></table></div>
<p class="hint">大盘 Always In（20日）：已出结果 ${ai.n ?? 0}，给方向 ${ai.calls ?? 0}，命中 ${f1(ai.hit_rate)}；待定 ${ai.pending ?? 0}。</p>
<p class="hint">Brier 和对数损失越低越好。5日、20日窗口每天都在滚动，相邻判断的窗口大量重叠、彼此高度相关，同一天的 11 个板块也相互相关；所以「有效样本约」= 已出结果 ÷ 天数，真实的独立样本更少。已出结果不足 ${scores.min_sample} 个时只当参考。</p>`;
}

const HELP = `<details class="card help"><summary>怎么看这个页面</summary><ul>
 <li>每个交易日收盘后（太平洋时间 13:55 左右）生成一次：代码先从日线计算收益、均线、ATR、成交量、相对强弱（RS）、宽度、相关性和 Brooks K 线特征，Claude 再读这些数字和最近 120 根日线，写出研判和概率。</li>
 <li><b>规则/数字由代码计算，研判由 Claude 撰写，不构成投资建议。</b></li>
 <li>所有预测都从<b>下一个交易日的开盘价</b>算起：「次日」到再下一个开盘，「5日」到第 6 个交易日开盘，「20日」到第 21 个交易日开盘。窗口没走完之前记为「待定」。</li>
 <li>RS 象限：横轴是板块/SPY 比值相对其 50 日均值（&gt;100 = 强于近期平均），纵轴是这个值的 10 日变化（&gt;100 = 正在变强）。领先 → 转弱 → 落后 → 改善 通常按顺时针轮动，但不保证。</li>
 <li>相关性：60 个交易日的日收益相关系数。板块之间普遍高度相关时，行情更像「一起涨跌」的宏观驱动，选板块的意义变小。</li>
 <li>攻守比值：XLY/XLP、XLK/XLU 等上升通常对应偏进攻的风险偏好；IWM/SPY、RSP/SPY 上升表示上涨更广泛。</li>
 <li>记分：Brier 和对数损失越低越好（全部填 50% 分别是 0.25 和 0.693）；方向命中只算概率不等于 50% 的判断。对照组：历史基准率（只用判断日之前的数据）、昨日方向延续、RS 动量规则、全部 50%。</li>
 <li>价格为 Yahoo 日线（不含分红）；高股息板块（公用事业、房地产、必需消费）的相对收益会因除息略微偏低。</li>
</ul></details>`;

// Desktop sort for the sector rows of the heat table (index rows stay on top).
function sortTable(table, k) {
 const body = table.querySelector('tbody.sec');
 const th = table.querySelectorAll('th')[k];
 const dir = th.getAttribute('aria-sort') === 'descending' ? 1 : -1;
 table.querySelectorAll('th').forEach(h => h.removeAttribute('aria-sort'));
 th.setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending');
 const key = tr => { const v = tr.children[k].getAttribute('data-v'); const n = parseFloat(v); return v === '' || v === null ? null : isNaN(n) ? v : n; };
 const rows = [...body.querySelectorAll('tr')];
 rows.sort((a, b) => {
  const x = key(a), y = key(b);
  if (x === null) return 1;
  if (y === null) return -1;
  return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
 });
 rows.forEach(r => body.appendChild(r));
}

function bootSectors() {
 const table = document.getElementById('heat');
 if (!table) return;
 table.querySelectorAll('th[data-k]').forEach(th => th.addEventListener('click', () => sortTable(table, Number(th.getAttribute('data-k')))));
}

export const sectorHelpers = {sortTable, bootSectors};

export function sectorsPage({report, history = [], scores = null, requested = null, helpers = sectorHelpers} = {}) {
 const select = history.length ? `<form class="hist" action="/sectors"><label for="asof">往期</label><select id="asof" name="as_of">${history.map(d =>
  '<option value="' + escapeHtml(d) + '"' + (d === report?.as_of ? ' selected' : '') + '>' + escapeHtml(d) + ' ' + weekday(d) + '</option>').join('')}</select><button>查看</button></form>` : '';
 let body;
 if (!report) {
  body = `<section class="card"><div class="hd"><h1>大盘与板块 · 日线研判</h1>${select}</div>
 <p class="empty">${requested ? escapeHtml(requested) + ' 没有报告。' : '还没有报告。第一份报告会在交易日收盘后（太平洋时间 13:55 左右）生成。'}</p></section>
<section class="card" aria-labelledby="sc-title"><h2 id="sc-title">判断记分</h2>${scorecard(scores)}</section>${HELP}`;
 } else {
  const f = report.features || {}, calls = report.calls || {}, m = calls.market || {};
  const corr = f.market?.correlation;
  body = `<section class="card" aria-labelledby="hd-title">
 <div class="hd"><h1 id="hd-title">大盘与板块 · 日线研判</h1>${select}</div>
 <div class="asof">${escapeHtml(report.as_of)}<small>${weekday(report.as_of)} 收盘后</small></div>
 <p class="oneline">${escapeHtml(report.one_line || '—')}</p>
 <div class="mk"><span>大盘 Always In</span>${pill(m.always_in)}<span class="pill soft">${escapeHtml(m.regime || '')}</span>
  ${probChip('SPY 次日涨', m.p_spy_up_1)}${probChip('5日涨', m.p_spy_up_5)}${probChip('20日涨', m.p_spy_up_20)}</div>
</section>
${forecastCard(calls, f)}
<section class="card" aria-labelledby="heat-title"><h2 id="heat-title">板块热力表</h2>
 ${heatTable(f, calls)}
 <p class="hint">收益为收盘价涨跌；均线 ▲ = 收盘在该均线上方；量比 = 当天成交量 ÷ 前 20 日均量；立场 = Claude 对未来 20 个交易日相对 SPY 的看法。电脑上点表头可给板块排序。</p>
</section>
<section class="card" aria-labelledby="rrg-title"><h2 id="rrg-title">RS 象限图</h2>${rrgSvg(f)}
 <p class="hint">每个点是一个板块今天的位置，细线是最近 10 个交易日的轨迹。</p></section>
<section class="card" aria-labelledby="corr-title"><h2 id="corr-title">相关性热力图（60日）</h2>${corrSvg(corr)}
 <p class="hint">${corr ? escapeHtml(corr.start) + ' → ' + escapeHtml(corr.end) + '；板块平均两两相关 ' + f3(corr.avg_pairwise) + '（20日前 ' + f3(corr.avg_pairwise_20d_ago) + '）。蓝 = 正相关，红 = 负相关。' : ''}</p></section>
<section class="card" aria-labelledby="sm-title"><h2 id="sm-title">宽度 &amp; 攻守比值</h2>${multiples(f.market)}
 <p class="hint">小图为最近 120 个交易日（相关性为 60 个）。</p></section>
<section class="card" aria-labelledby="md-title"><h2 id="md-title">完整研判</h2>
 <article class="md" lang="zh">${renderMarkdown(stripPreamble(report.markdown))}</article>
 <p class="foot-meta">数字由代码计算；研判由 ${escapeHtml(report.model || 'Claude')} 撰写${report.skill_sha ? ' · 方法版本 ' + escapeHtml(String(report.skill_sha).slice(0, 7)) : ''}。仅供学习交流，不构成投资建议。</p>
</section>
<section class="card" aria-labelledby="sc-title"><h2 id="sc-title">判断记分</h2>${scorecard(scores)}</section>
${HELP}`;
 }
 return pageShell({title: '大盘与板块' + (report ? ' · ' + report.as_of : '') + ' · Brooks Forward', current: 'sectors', css: sectorsCss, body,
  // Emitted under its key too, so a bundler-renamed helper (sortTable2) is still reachable as sortTable.
  script: scriptPrelude() + '\n' + emitFunction(helpers.sortTable, 'sortTable') + '\n(' + helpers.bootSectors.toString() + ')()'});
}

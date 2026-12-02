import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Script, createContext} from 'node:vm';
import worker from '../src/index.js';
import {buildIndex, forwardWindow, relativeWindow, rsMomentumCalls, probabilityMetrics, scoreSectors} from '../src/sectors-score.js';
import {sectorsPage, sectorHelpers, brooksState} from '../src/sectors-page.js';
import {oneLine, summaryOf} from '../src/sectors.js';
import {MIGRATIONS, SqliteD1, python3Available} from './sqlite-d1.js';

const sql = {skip: !python3Available && 'python3 with sqlite3 is required'};
const ALL = [...MIGRATIONS, '../migrations/0006_sectors.sql'];
const SECTORS = ['XLK', 'XLC', 'XLY', 'XLP', 'XLF', 'XLV', 'XLI', 'XLE', 'XLB', 'XLU', 'XLRE'];
const call = (env, path, method = 'GET', body, auth = 'Bearer t') => worker.fetch(new Request('https://unit.test' + path,
 {method, headers: {authorization: auth}, ...(body === undefined ? {} : {body: JSON.stringify(body)})}), env);
const scripts = html => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

const days = n => {
 const out = [];
 for (let t = Date.parse('2026-01-05T12:00:00Z'); out.length < n; t += 86400000) {
  const d = new Date(t);
  if (![0, 6].includes(d.getUTCDay())) out.push(d.toISOString().slice(0, 10));
 }
 return out;
};
// Bars where open and close are given per day (high/low wrap them).
const mk = (symbol, dates, opens, closes = opens) => dates.map((date, i) => ({symbol, date, open: opens[i], close: closes[i],
 high: Math.max(opens[i], closes[i]) + 1, low: Math.min(opens[i], closes[i]) - 1, volume: 1000}));

function calls(asOf, over = {}) {
 return {as_of: asOf, market: {always_in: 'long', p_spy_up_1: .55, p_spy_up_5: .6, p_spy_up_20: .65, regime: 'bull channel <b>'},
  sectors: Object.fromEntries(SECTORS.map((s, i) => [s, {stance: i === 0 ? 'overweight' : i === 1 ? 'underweight' : 'neutral',
   p_up_1: .5, p_up_5: .52, p_outperform_5: .48, p_outperform_20: .5 + (i === 0 ? .1 : i === 1 ? -.1 : 0) + i / 1000, invalidation: s + ' 跌破 <img src=x>'}])),
  watch: [{symbol: 'SPY', level: 731.5, condition: '回测 <script>不破', meaning: '多头延续'}], ...over};
}
const features = asOf => ({as_of: asOf, sector_symbols: SECTORS, market_symbols: ['SPY', 'QQQ', 'IWM', 'RSP', 'DIA'], symbols: {}, market: null});
const report = (asOf, over = {}) => ({as_of: asOf, model: 'claude-test', skill_sha: 'abcdef1234', features: features(asOf),
 markdown: 'Sure.\n\n## 一句话结论\n**多头通道**延续，<script>alert(1)</script> 轮动向周期股。\n\n## 大盘研判\n- x', calls: calls(asOf), ...over});

// ---------------------------------------------------------------- scoring alignment (pure)

test('h-day windows run from the next open (t+1) to the open of t+1+h, pending until that bar exists', () => {
 const d = days(30);
 const spyOpen = d.map((_, i) => 100 + i), xlkOpen = d.map((_, i) => 50 + 2 * i);
 const idx = buildIndex([...mk('SPY', d, spyOpen), ...mk('XLK', d, xlkOpen)]);
 // h = 1: t = d[3] -> entry d[4] open 104, exit d[5] open 105.
 const w1 = forwardWindow(idx, 'SPY', d[3], 1);
 assert.deepEqual([w1.status, w1.entry_date, w1.exit_date, w1.entry, w1.exit], ['matured', d[4], d[5], 104, 105]);
 assert.ok(Math.abs(w1.ret - (105 / 104 - 1)) < 1e-12);
 // h = 20 from t = d[0]: entry d[1] (101), exit d[21] (121); relative = XLK (52 -> 92) minus SPY.
 const r = relativeWindow(idx, 'XLK', d[0], 20);
 assert.deepEqual([r.status, r.entry_date, r.exit_date], ['matured', d[1], d[21]]);
 assert.ok(Math.abs(r.rel - ((92 / 52 - 1) - (121 / 101 - 1))) < 1e-12);
 // t = d[9]: exit would be d[30], one bar past the data -> pending; t = d[8] matures exactly on the last bar d[29].
 assert.equal(forwardWindow(idx, 'SPY', d[9], 20).status, 'pending');
 assert.equal(forwardWindow(idx, 'SPY', d[8], 20).exit_date, d[29]);
 assert.equal(forwardWindow(idx, 'SPY', d[27], 1).exit_date, d[29]);
 assert.equal(forwardWindow(idx, 'SPY', d[28], 1).status, 'pending');
 assert.equal(forwardWindow(idx, 'SPY', '2027-01-01', 1).status, 'pending');
 // A date inside the calendar that SPY never traded, or a sector missing its exit bar, is missing (not scored).
 assert.equal(forwardWindow(idx, 'SPY', '2026-01-10', 1).status, 'missing');
 const gap = buildIndex([...mk('SPY', d, spyOpen), ...mk('XLK', d.filter((_, i) => i !== 5), xlkOpen.filter((_, i) => i !== 5))]);
 assert.equal(relativeWindow(gap, 'XLK', d[3], 1).status, 'missing');
});

test('probability metrics: Brier, log loss, implied-direction hit rate with 0.5 as no call, calibration', () => {
 const m = probabilityMetrics([{p: .8, y: 1}, {p: .3, y: 1}, {p: .5, y: 0}, {p: 0, y: 0}], 5);
 assert.ok(Math.abs(m.brier - (.04 + .49 + .25 + 0) / 4) < 1e-12);
 assert.ok(Math.abs(m.log_loss - (-Math.log(.8) - Math.log(.3) - Math.log(.5) - Math.log(1 - 1e-3)) / 4) < 1e-12);
 assert.deepEqual([m.calls, m.hits, m.coverage, m.hit_rate, m.effective_n], [3, 2, .75, 2 / 3, .8]);
 assert.deepEqual(m.calibration.map(b => [b.bucket, b.n]), [[0, 1], [.3, 1], [.5, 1], [.8, 1]]);
});

test('scoreSectors: hand-computed hits, neutral coverage, spreads, RS-momentum and base-rate baselines on the same dates', () => {
 const n = 100, d = days(n);
 // SPY opens fall for the first 70 days and rise afterwards: every 1-day window known before t = d[70] is down.
 const spy = d.map((_, i) => i <= 70 ? 400 - i : 330 + (i - 70) * 2);
 const bars = [...mk('SPY', d, spy)];
 // Sector k drifts at its own speed relative to SPY; closes = opens.
 SECTORS.forEach((s, k) => bars.push(...mk(s, d, spy.map((o, i) => o * (1 + (k - 5) * .002 * i) / 4))));
 const t = d[72];
 const c = calls(t);
 const rep = [{as_of: t, calls: c}];
 const rows = Object.entries(c.sectors).map(([symbol, x]) => ({as_of: t, symbol, ...x}));
 const s = scoreSectors({bars, reports: rep, sectorCalls: rows});
 const idx = buildIndex(bars);
 const rel = sym => relativeWindow(idx, sym, t, 20).rel;
 // Sector k beats SPY iff k > 5. XLK (k=0) was overweight -> miss; XLC (k=1) underweight -> hit.
 assert.ok(rel('XLK') < 0 && rel('XLC') < 0 && rel('XLB') > 0);
 assert.deepEqual([s.stance.matured, s.stance.directional, s.stance.hits, s.stance.coverage], [11, 2, 1, 2 / 11]);
 assert.ok(Math.abs(s.stance.spread.mean - (rel('XLK') - rel('XLC'))) < 1e-12);
 // RS momentum at t: the three fastest (XLB, XLU, XLRE) overweight, three slowest (XLK, XLC, XLY) underweight -> all hit.
 assert.deepEqual(rsMomentumCalls(idx, [...SECTORS].sort(), 72), {XLK: -1, XLC: -1, XLY: -1, XLP: 0, XLF: 0, XLV: 0, XLI: 0, XLE: 0, XLB: 1, XLU: 1, XLRE: 1});
 assert.deepEqual([s.stance.baselines.rs_momentum.directional, s.stance.baselines.rs_momentum.hit_rate], [6, 1]);
 const top = ['XLB', 'XLU', 'XLRE'].map(rel), bottom = ['XLK', 'XLC', 'XLY'].map(rel);
 const avg = xs => xs.reduce((a, b) => a + b) / xs.length;
 assert.ok(Math.abs(s.stance.baselines.rs_momentum.spread.mean - (avg(top) - avg(bottom))) < 1e-12);
 assert.equal(s.stance.baselines.all_neutral.spread.mean, 0);
 // Market 1-day: t+1 = d[73] open 336 -> t+2 = d[74] open 338: up. p_spy_up_1 = .55 -> hit.
 const abs1 = s.groups.find(g => g.key === 'abs1');
 assert.equal(abs1.matured, 12); // SPY + 11 sectors
 assert.equal(abs1.claude.n, 12);
 assert.equal(abs1.claude.calls, 1); // sectors' p_up_1 = .5 are not directional calls
 assert.equal(abs1.claude.hit_rate, 1);
 // Base rate for SPY at t = d[72], h = 1: windows j <= 72-2-1 = 69 (exit opens d[2]..d[71], all before t);
 // only j = 69 (d[70] 330 -> d[71] 332) rose, so p = 1/70 while the outcome is up: Brier (1/70 - 1)^2 for SPY.
 const spyBase = abs1.baselines.base_rate;
 assert.equal(spyBase.n, 12);
 const spyOnly = scoreSectors({bars, reports: rep, sectorCalls: []}).groups.find(g => g.key === 'abs1').baselines.base_rate;
 assert.ok(Math.abs(spyOnly.brier - (1 / 70 - 1) ** 2) < 1e-12);
 const rel20 = s.groups.find(g => g.key === 'rel20');
 assert.deepEqual([rel20.matured, rel20.pending, rel20.claude.effective_n], [11, 0, 11 / 20]);
 assert.equal(rel20.baselines.rs_momentum.calls, 6);
 assert.equal(rel20.few, true);
 assert.equal(s.always_in.hits, 1);
});

test('base-rate baseline uses only data strictly before t; persistence uses day t close-to-close', () => {
 const d = days(60);
 // Opens fall every day until d[40], then rise. Close of d[i] = open of d[i] + 1 (day t is an up day).
 const opens = d.map((_, i) => i <= 40 ? 200 - i : 160 + (i - 40));
 const bars = mk('SPY', d, opens, opens.map(o => o + (o % 2 ? 1 : -1)));
 const run = (i, p = .5) => scoreSectors({bars, reports: [{as_of: d[i], calls: {market: {always_in: 'unclear', p_spy_up_1: p}}}], sectorCalls: []})
  .groups.find(g => g.key === 'abs1');
 // At t = d[45]: windows with exit open before d[45] (j <= 42) -> 43 windows; up ones exit at d[41..44]? exits are j+2 <= 44:
 // j = 39 (d40 -> d41: 160 -> 161 up)... j from 39 to 42 rise -> 4 ups of 43.
 const g = run(45);
 assert.equal(g.matured, 1);
 const y = 1; // d[46] -> d[47] rises
 const p = 4 / 43;
 assert.ok(Math.abs(g.baselines.base_rate.brier - (p - y) ** 2) < 1e-12, String(g.baselines.base_rate.brier));
 // Changing the future (bars after t) must not change the base rate at t.
 const future = bars.map((b, i) => i > 45 ? {...b, open: b.open * 3, close: b.close * 3, high: b.high * 3, low: b.low * 3} : b);
 const g2 = scoreSectors({bars: future, reports: [{as_of: d[45], calls: {market: {always_in: 'unclear', p_spy_up_1: .5}}}], sectorCalls: []}).groups.find(x => x.key === 'abs1');
 assert.equal(g2.baselines.base_rate.brier, g.baselines.base_rate.brier);
 // Fewer than 20 past windows -> 0.5 (Brier .25).
 assert.equal(run(10).baselines.base_rate.brier, .25);
 // Persistence: close d[45] vs close d[44] decides the call.
 const up = bars[45].close > bars[44].close;
 assert.equal(g.baselines.persistence.calls, 1);
 assert.equal(g.baselines.persistence.hits, +(up === (y === 1)));
 // Coin baseline = 0.25 Brier, ln 2 log loss.
 assert.equal(g.baselines.coin.brier, .25);
 assert.ok(Math.abs(g.baselines.coin.log_loss - Math.LN2) < 1e-12);
 // h = 1 alignment is exactly t+1 open -> t+2 open.
 const w = forwardWindow(buildIndex(bars), 'SPY', d[45], 1);
 assert.deepEqual([w.entry_date, w.exit_date], [d[46], d[47]]);
});

// ---------------------------------------------------------------- helpers

test('oneLine, summary ranking and Brooks state text', () => {
 assert.equal(oneLine('## 一句话结论\n\n**多头**延续\n## x'), '多头延续');
 assert.equal(oneLine('**一句话结论**：区间震荡'), '区间震荡');
 assert.equal(oneLine('# 无'), '');
 const sum = summaryOf({as_of: '2026-12-01', one_line: 'x', calls: calls('2026-12-01')});
 assert.deepEqual(sum.top3.map(s => s.symbol), ['XLK', 'XLRE', 'XLU']);
 assert.deepEqual(sum.bottom3.map(s => s.symbol), ['XLC', 'XLY', 'XLP']);
 assert.equal(sum.market.p_spy_up_1, .55);
 assert.equal(brooksState({trading_range_evidence: '3/4', current_leg: 'up', ema_gap_run: {side: 'above_gap', bars: 6},
  wedges: [{kind: 'wedge_top_candidate'}], consecutive_strong_bars: {dir: 'bull', count: 2}}), '区间 · 均线上方6根 · 楔形顶? · 连续2根强阳');
});

// ---------------------------------------------------------------- page builders

test('sectors page: scripts parse with the __name shim, bundler renames, empty state and escaping', async () => {
 const real = JSON.parse(readFileSync(new URL('./fixtures/sectors-features.json', import.meta.url)));
 const rep = {...report(real.as_of), features: real, one_line: '多头 <b>延续</b>', created_at: '2026-12-01 22:00:00'};
 const scores = scoreSectors({bars: [], reports: [], sectorCalls: []});
 const pages = {full: sectorsPage({report: rep, history: [real.as_of, '2026-11-30'], scores}), empty: sectorsPage({report: null, history: [], scores})};
 for (const [name, html] of Object.entries(pages)) {
  const [source] = scripts(html);
  new Script(source, {filename: name + '.js'});
  assert.match(source, /^\/\/[^\n]*\nvar __name = \(fn, _name\) => fn;/);
  assert.match(html, /<a href="\/sectors" aria-current="page">板块<\/a>/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(html, /规则\/数字由代码计算，研判由 Claude 撰写，不构成投资建议/);
  const context = createContext({document: {getElementById: () => null}});
  new Script(source).runInContext(context);
  assert.equal(typeof context.sortTable, 'function');
 }
 assert.match(pages.empty, /还没有报告/);
 const html = pages.full;
 for (const text of ['今日预测', '板块热力表', 'RS 象限图', '相关性热力图', '宽度 &amp; 攻守比值', '完整研判', '判断记分', '怎么看这个页面',
  '接近抛硬币', '有效样本约', '历史基准率', '昨日方向延续', 'RS 动量规则', '次日涨', '5日跑赢', '20日跑赢', '下一交易日看点'])
  assert.ok(html.includes(text), text);
 assert.doesNotMatch(html, /<script>alert|<img|<b>延续|<script>不破|bull channel <b>/);
 assert.match(html, /XLK 跌破 &lt;img src=x&gt;/);
 assert.match(html, /回测 &lt;script&gt;不破/);
 assert.match(html, /多头 &lt;b&gt;延续&lt;\/b&gt;/);
 assert.match(html, /<strong>多头通道<\/strong>延续，&lt;script&gt;/);
 assert.match(html, /<svg class="rrg"/);
 assert.match(html, /<svg class="corr"/);
 assert.equal((html.match(/<tr><td data-v="X/g) || []).length, 11);
 assert.match(html, /<option value="2026-11-30">/);
 // Bundler renamed the sort helper: callers using either name still work.
 const rename = (fn, to) => new Function('return (' + fn.toString().replace(/^function\s+[\w$]+/, 'function ' + to) + ')')();
 const renamed = sectorsPage({report: rep, history: [], scores, helpers: {...sectorHelpers, sortTable: rename(sectorHelpers.sortTable, 'sortTable2')}});
 const [source] = scripts(renamed);
 assert.match(source, /function sortTable2\(/);
 const ctx = createContext({document: {getElementById: () => null}});
 new Script(source).runInContext(ctx);
 assert.equal(typeof ctx.sortTable, 'function');
 assert.equal(typeof ctx.sortTable2, 'function');
 // The sort helper orders sector rows by data-v (descending first).
 const row = v => ({v, children: [null, {getAttribute: () => String(v)}]});
 const rows = [row(1), row(3), row(2)], appended = [];
 const heads = [{removeAttribute() {}}, {attr: null, getAttribute() { return this.attr; }, setAttribute(_, v) { this.attr = v; }, removeAttribute() {}}];
 ctx.sortTable({querySelector: () => ({querySelectorAll: () => rows, appendChild: r => appended.push(r.v)}), querySelectorAll: () => heads}, 1);
 assert.deepEqual(appended, [3, 2, 1]);
});

// ---------------------------------------------------------------- routes (real SQLite)

test('migration 0006 applies, is idempotent and leaves earlier tables alone', sql, () => {
 const db = new SqliteD1(ALL);
 db.exec(readFileSync(new URL('../migrations/0006_sectors.sql', import.meta.url), 'utf8'));
 const tables = db.call({sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name", args: []}).results.map(r => r.name);
 for (const t of ['sector_bars', 'sector_reports', 'sector_calls', 'predictions', 'llm_calls']) assert.ok(tables.includes(t), t);
});

test('sector routes: auth, validation, insert-only bars/report/calls, reads, summary, scores and page', sql, async () => {
 const env = {DB: new SqliteD1(ALL), WRITE_TOKEN: 't'};
 const d = days(30);
 const bars = [...mk('SPY', d, d.map((_, i) => 100 + i)), ...SECTORS.flatMap(s => mk(s, d, d.map((_, i) => 50 + i)))];
 assert.equal((await call(env, '/api/sectors/bars', 'POST', {bars}, 'Bearer nope')).status, 401);
 assert.equal((await call(env, '/api/sectors/report', 'POST', report(d[0]), '')).status, 401);
 assert.equal((await call(env, '/api/sectors/bars', 'POST', {bars: [{...bars[0], high: 1}]})).status, 400);
 assert.equal((await call(env, '/api/sectors/bars', 'POST', {bars: [{...bars[0], volume: -1}]})).status, 400);
 assert.equal((await call(env, '/api/sectors/bars', 'POST', {bars})).status, 200);
 // Insert-only: a revised bar does not overwrite the stored one.
 assert.equal((await call(env, '/api/sectors/bars', 'POST', {bars: [{...bars[1], open: 999, high: 1000}]})).status, 200);
 assert.equal(env.DB.call({sql: 'SELECT open FROM sector_bars WHERE symbol=? AND date=?', args: ['SPY', d[1]]}).results[0].open, 101);
 // Page and API before any report.
 assert.match(await (await call(env, '/sectors')).text(), /还没有报告/);
 assert.deepEqual(await (await call(env, '/api/sectors')).json(), {report: null, history: []});
 assert.deepEqual(await (await call(env, '/api/sectors/summary')).json(), {summary: null});
 // Invalid reports.
 const bad = [];
 const c1 = calls(d[0]); delete c1.sectors.XLK.p_up_1; bad.push(report(d[0], {calls: c1}));
 const c2 = calls(d[0]); c2.sectors.XLK.stance = 'long'; bad.push(report(d[0], {calls: c2}));
 bad.push(report(d[0], {calls: calls(d[0], {watch: []})}));
 bad.push(report(d[0], {calls: calls(d[0], {watch: Array(6).fill(calls(d[0]).watch[0])})}));
 const c3 = calls(d[0]); c3.market.p_spy_up_5 = 1.5; bad.push(report(d[0], {calls: c3}));
 bad.push(report(d[0], {calls: calls(d[1])}));
 bad.push(report(d[0], {features: features(d[1])}));
 bad.push(report(d[0], {markdown: ' '}));
 bad.push(report('2026-02-30'));
 for (const b of bad) assert.equal((await call(env, '/api/sectors/report', 'POST', b)).status, 400, JSON.stringify(b).slice(0, 120));
 assert.equal((await call(env, '/api/sectors/report', 'POST', report(d[0]))).status, 200);
 // A second POST for the same as_of changes nothing (report and calls stay with the first run).
 const other = calls(d[0]); other.sectors.XLK.stance = 'underweight'; other.sectors.XLK.p_outperform_20 = .1;
 assert.equal((await call(env, '/api/sectors/report', 'POST', report(d[0], {calls: other, model: 'second'}))).status, 200);
 const rows = env.DB.call({sql: 'SELECT * FROM sector_calls ORDER BY symbol', args: []}).results;
 assert.equal(rows.length, 11);
 assert.deepEqual([rows.find(r => r.symbol === 'XLK').stance, rows.find(r => r.symbol === 'XLK').p_outperform_20], ['overweight', .6]);
 assert.equal(rows.find(r => r.symbol === 'XLK').p_up_5, .52);
 const got = await (await call(env, '/api/sectors?as_of=' + d[0])).json();
 assert.equal(got.report.model, 'claude-test');
 assert.equal(got.report.one_line, '多头通道延续，<script>alert(1)</script> 轮动向周期股。');
 assert.equal(got.report.features.as_of, d[0]);
 assert.deepEqual(got.history, [d[0]]);
 assert.equal((await (await call(env, '/api/sectors?brief=1')).json()).report.features, undefined);
 assert.equal((await (await call(env, '/api/sectors?as_of=' + d[5])).json()).report, null);
 assert.equal((await call(env, '/api/sectors?as_of=bad')).status, 400);
 const summary = (await (await call(env, '/api/sectors/summary')).json()).summary;
 assert.deepEqual([summary.as_of, summary.top3[0].symbol, summary.bottom3[0].symbol, summary.watch.length], [d[0], 'XLK', 'XLC', 1]);
 // Scores: 30 bars -> t = d[0] matures at 1, 5 and 20 days (exit d[21] exists).
 const scores = await (await call(env, '/api/sectors/scores')).json();
 const g = Object.fromEntries(scores.groups.map(x => [x.key, x]));
 assert.deepEqual([g.abs1.matured, g.abs5.matured, g.abs20.matured, g.rel5.matured, g.rel20.matured], [12, 12, 1, 11, 11]);
 assert.equal(scores.stance.matured, 11);
 const page = await (await call(env, '/sectors')).text();
 assert.match(page, /今日预测/);
 assert.match(page, /样本太少/);
 // The sector study's LLM cost row stays out of the daily paper account's explore summary.
 for (const condition of ['skill', 'sectors'])
  assert.equal((await call(env, '/api/llm_calls', 'POST', {ts: '2026-01-05T22:00:00Z', scope: 'daily', symbol: null, session_or_asof: d[0], condition, ok: true, cost_usd: 1})).status, 200);
 const explore = await (await call(env, '/api/explore?scope=daily')).json();
 assert.deepEqual(explore.llm.map(r => r.condition), ['skill']);
});

test('sector routes degrade to the empty state before migration 0006', sql, async () => {
 const env = {DB: new SqliteD1(MIGRATIONS), WRITE_TOKEN: 't'};
 assert.match(await (await call(env, '/sectors')).text(), /还没有报告/);
 assert.deepEqual(await (await call(env, '/api/sectors')).json(), {report: null, history: []});
 assert.equal((await (await call(env, '/api/sectors/scores')).json()).groups.length, 5);
});

// Scoring for the daily sector study. Pure functions over sector_bars rows and stored calls.
//
// Alignment (all horizons): a call made after the close of trading day t is measured from the NEXT open (t+1) to the
// open of t+1+h, on SPY's trading calendar. h=1 is t+1 open -> t+2 open, h=5 -> t+6 open, h=20 -> t+21 open.
// A call stays pending until the bar t+1+h exists. "up" means exit open > entry open (equal counts as not up);
// "outperform" means sector return minus SPY return > 0 over the same window.

export const HORIZONS = [1, 5, 20];
export const MIN_SAMPLE = 100;
export const BASE_RATE_MIN = 20; // past windows needed before the base-rate baseline leaves 0.5
const EPS = 1e-3;                // log-loss clip: p in [0.001, 0.999]
const BENCH = 'SPY';
const STANCE_DIR = {overweight: 1, neutral: 0, underweight: -1};

// {calendar, pos: Map date -> index, by: Map symbol -> Map date -> bar}
export function buildIndex(bars, benchmark = BENCH) {
 const by = new Map();
 for (const b of bars) {
  if (!by.has(b.symbol)) by.set(b.symbol, new Map());
  by.get(b.symbol).set(b.date, b);
 }
 const calendar = [...(by.get(benchmark)?.keys() || [])].sort();
 return {calendar, pos: new Map(calendar.map((d, i) => [d, i])), by, benchmark};
}

// Window by decision index i (position of t in the calendar).
function windowAt(idx, symbol, i, h) {
 if (i + 1 + h >= idx.calendar.length) return {status: 'pending'};
 const entry_date = idx.calendar[i + 1], exit_date = idx.calendar[i + 1 + h];
 const rows = idx.by.get(symbol), a = rows?.get(entry_date), b = rows?.get(exit_date);
 if (!a || !b || !(a.open > 0) || !(b.open > 0)) return {status: 'missing', entry_date, exit_date};
 return {status: 'matured', entry_date, exit_date, entry: a.open, exit: b.open, ret: b.open / a.open - 1};
}

function decisionIndex(idx, asOf) {
 const i = idx.pos.get(asOf);
 if (i !== undefined) return {i};
 const last = idx.calendar.at(-1);
 return {status: !last || asOf > last ? 'pending' : 'missing'};
}

// Absolute window for `symbol` after the close of `asOf`.
export function forwardWindow(idx, symbol, asOf, h) {
 const d = decisionIndex(idx, asOf);
 return d.status ? {status: d.status} : windowAt(idx, symbol, d.i, h);
}

// Sector minus SPY over the same window.
export function relativeWindow(idx, symbol, asOf, h) {
 const s = forwardWindow(idx, symbol, asOf, h), m = forwardWindow(idx, idx.benchmark, asOf, h);
 if (s.status !== 'matured' || m.status !== 'matured')
  return {status: s.status === 'missing' || m.status === 'missing' ? 'missing' : 'pending', entry_date: s.entry_date, exit_date: s.exit_date};
 return {...s, ret: s.ret, spy_ret: m.ret, rel: s.ret - m.ret};
}

const outcomeOf = (w, kind) => kind === 'abs' ? +(w.ret > 0) : +(w.rel > 0);
const windowOf = (idx, kind, symbol, asOf, h) => kind === 'abs' ? forwardWindow(idx, symbol, asOf, h) : relativeWindow(idx, symbol, asOf, h);

// Base rate from data strictly before t: mean outcome of windows of the same kind/symbol/horizon whose exit open is on
// a date before t (exit index j+1+h <= i-1, i.e. decision index j <= i-2-h). Cached per (kind, symbol, h) as prefix sums.
function baseRateFn(idx) {
 const cache = new Map();
 return (kind, symbol, i, h) => {
  const key = kind + '|' + symbol + '|' + h;
  if (!cache.has(key)) {
   const n = [0], up = [0];
   for (let j = 0; j < idx.calendar.length; j++) {
    const w = kind === 'abs' ? windowAt(idx, symbol, j, h) : relWindowAt(idx, symbol, j, h);
    const ok = w.status === 'matured';
    n.push(n[j] + ok); up.push(up[j] + (ok ? outcomeOf(w, kind) : 0));
   }
   cache.set(key, {n, up});
  }
  const {n, up} = cache.get(key), last = i - 2 - h; // windows j = 0..last
  if (last < 0) return {p: .5, n: 0};
  const count = n[last + 1];
  return count >= BASE_RATE_MIN ? {p: up[last + 1] / count, n: count} : {p: .5, n: count};
 };
}

function relWindowAt(idx, symbol, j, h) {
 const s = windowAt(idx, symbol, j, h), m = windowAt(idx, idx.benchmark, j, h);
 if (s.status !== 'matured' || m.status !== 'matured') return {status: s.status === 'pending' || m.status === 'pending' ? 'pending' : 'missing'};
 return {status: 'matured', rel: s.ret - m.ret};
}

// Close-to-close direction of day t itself (absolute) or vs SPY (relative): +1, -1 or 0.
function lastDayDirection(idx, kind, symbol, i) {
 if (i < 1) return 0;
 const d0 = idx.calendar[i - 1], d1 = idx.calendar[i];
 const r = sym => { const a = idx.by.get(sym)?.get(d0), b = idx.by.get(sym)?.get(d1); return a && b ? b.close / a.close - 1 : null; };
 const s = r(symbol), m = kind === 'rel' ? r(idx.benchmark) : 0;
 if (s === null || m === null) return 0;
 const x = s - m;
 return x > 0 ? 1 : x < 0 ? -1 : 0;
}

// 60-day relative-strength change at the close of t: (C_s/C_spy)[t] / (C_s/C_spy)[t-60] - 1.
export function rsChange60(idx, symbol, i) {
 if (i < 60) return null;
 const at = d => { const s = idx.by.get(symbol)?.get(d), m = idx.by.get(idx.benchmark)?.get(d); return s && m ? s.close / m.close : null; };
 const a = at(idx.calendar[i - 60]), b = at(idx.calendar[i]);
 return a && b ? b / a - 1 : null;
}

// Mechanical rule: top 3 sectors by 60-day RS change -> +1 (overweight), bottom 3 -> -1, rest 0.
export function rsMomentumCalls(idx, sectors, i) {
 const ranked = sectors.map(s => [s, rsChange60(idx, s, i)]).filter(([, v]) => v !== null)
  .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
 const out = Object.fromEntries(sectors.map(s => [s, 0]));
 if (ranked.length < 6) return out;
 for (const [s] of ranked.slice(0, 3)) out[s] = 1;
 for (const [s] of ranked.slice(-3)) out[s] = -1;
 return out;
}

// Probability metrics over [{p, y}] (y = 0/1). Directional call: p > .5 up, p < .5 down, exactly .5 no call.
export function probabilityMetrics(items, h = 1) {
 const n = items.length;
 if (!n) return {n: 0, effective_n: 0, brier: null, log_loss: null, calls: 0, coverage: null, hits: 0, hit_rate: null, up_rate: null, calibration: []};
 let brier = 0, ll = 0, calls = 0, hits = 0, ups = 0;
 const buckets = Array.from({length: 10}, (_, k) => ({bucket: k / 10, n: 0, sum_p: 0, ups: 0}));
 for (const {p, y} of items) {
  brier += (p - y) ** 2;
  const q = Math.min(1 - EPS, Math.max(EPS, p));
  ll -= y ? Math.log(q) : Math.log(1 - q);
  if (p !== .5) { calls++; hits += +((p > .5) === (y === 1)); }
  ups += y;
  const b = buckets[Math.min(9, Math.floor(p * 10 + 1e-9))];
  b.n++; b.sum_p += p; b.ups += y;
 }
 return {n, effective_n: n / h, brier: brier / n, log_loss: ll / n, calls, coverage: calls / n, hits, hit_rate: calls ? hits / calls : null,
  up_rate: ups / n, calibration: buckets.filter(b => b.n).map(b => ({bucket: b.bucket, n: b.n, mean_p: b.sum_p / b.n, observed: b.ups / b.n}))};
}

// Direction-only metrics over [{d, y}] (d = +1/-1/0).
export function directionMetrics(items, h = 1) {
 const calls = items.filter(x => x.d !== 0), hits = calls.filter(x => (x.d > 0) === (x.y === 1)).length;
 return {n: items.length, effective_n: items.length / h, calls: calls.length, coverage: items.length ? calls.length / items.length : null,
  hits, hit_rate: calls.length ? hits / calls.length : null};
}

const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

// Forecast rows from stored data. reports: [{as_of, calls}] (calls = parsed calls_json); sectorCalls: sector_calls rows.
export function forecastItems(reports, sectorCalls) {
 const out = [];
 for (const r of reports) {
  const m = r.calls?.market || {};
  for (const h of HORIZONS) if (typeof m['p_spy_up_' + h] === 'number') out.push({as_of: r.as_of, symbol: BENCH, kind: 'abs', h, p: m['p_spy_up_' + h]});
 }
 for (const c of sectorCalls) {
  for (const h of [1, 5]) if (typeof c['p_up_' + h] === 'number') out.push({as_of: c.as_of, symbol: c.symbol, kind: 'abs', h, p: c['p_up_' + h]});
  for (const h of [5, 20]) if (typeof c['p_outperform_' + h] === 'number') out.push({as_of: c.as_of, symbol: c.symbol, kind: 'rel', h, p: c['p_outperform_' + h]});
 }
 return out;
}

export const GROUPS = [
 {kind: 'abs', h: 1, key: 'abs1', label: '次日涨跌（SPY + 板块）'},
 {kind: 'abs', h: 5, key: 'abs5', label: '5日涨跌（SPY + 板块）'},
 {kind: 'abs', h: 20, key: 'abs20', label: '20日涨跌（SPY）'},
 {kind: 'rel', h: 5, key: 'rel5', label: '5日跑赢 SPY（板块）'},
 {kind: 'rel', h: 20, key: 'rel20', label: '20日跑赢 SPY（板块）'}
];

export function scoreSectors({bars, reports, sectorCalls, minSample = MIN_SAMPLE}) {
 const idx = buildIndex(bars);
 const baseRate = baseRateFn(idx);
 const items = forecastItems(reports, sectorCalls);
 const sectorsByDate = new Map();
 for (const c of sectorCalls) {
  if (!sectorsByDate.has(c.as_of)) sectorsByDate.set(c.as_of, []);
  sectorsByDate.get(c.as_of).push(c.symbol);
 }
 const rsCache = new Map();
 const rsCalls = asOf => {
  if (!rsCache.has(asOf)) { const i = idx.pos.get(asOf); rsCache.set(asOf, i === undefined ? {} : rsMomentumCalls(idx, [...sectorsByDate.get(asOf) || []].sort(), i)); }
  return rsCache.get(asOf);
 };
 const groups = GROUPS.map(g => {
  const mine = items.filter(x => x.kind === g.kind && x.h === g.h);
  const matured = [], counts = {total: mine.length, pending: 0, missing: 0};
  for (const x of mine) {
   const w = windowOf(idx, g.kind, x.symbol, x.as_of, g.h);
   if (w.status === 'matured') matured.push({...x, y: outcomeOf(w, g.kind), i: idx.pos.get(x.as_of)});
   else counts[w.status]++;
  }
  const claude = probabilityMetrics(matured.map(({p, y}) => ({p, y})), g.h);
  const base = matured.map(x => ({p: baseRate(g.kind, x.symbol, x.i, g.h).p, y: x.y}));
  const persistence = matured.map(x => ({d: lastDayDirection(idx, g.kind, x.symbol, x.i), y: x.y}));
  const rs = g.kind === 'rel' ? matured.map(x => ({d: rsCalls(x.as_of)[x.symbol] ?? 0, y: x.y})) : null;
  return {...g, ...counts, matured: matured.length, few: matured.length < minSample, claude,
   baselines: {base_rate: probabilityMetrics(base, g.h), persistence: directionMetrics(persistence, g.h),
    rs_momentum: rs ? directionMetrics(rs, g.h) : null, coin: probabilityMetrics(matured.map(({y}) => ({p: .5, y})), g.h)}};
 });

 // 20-day stance (overweight / underweight vs SPY), as in the original study design.
 const byDate = new Map();
 const stance = {total: 0, matured: 0, pending: 0, missing: 0, directional: 0, hits: 0};
 for (const c of sectorCalls) {
  stance.total++;
  const w = relativeWindow(idx, c.symbol, c.as_of, 20);
  if (w.status !== 'matured') { stance[w.status]++; continue; }
  stance.matured++;
  const d = STANCE_DIR[c.stance] ?? 0, rs = rsCalls(c.as_of)[c.symbol] ?? 0;
  if (d) { stance.directional++; stance.hits += +(d * w.rel > 0); }
  if (!byDate.has(c.as_of)) byDate.set(c.as_of, []);
  byDate.get(c.as_of).push({d, rs, rel: w.rel});
 }
 const spread = (rows, key) => {
  const over = rows.filter(r => r[key] > 0).map(r => r.rel), under = rows.filter(r => r[key] < 0).map(r => r.rel);
  return over.length && under.length ? mean(over) - mean(under) : null;
 };
 const dates = [...byDate.keys()].sort();
 const spreads = dates.map(d => ({as_of: d, claude: spread(byDate.get(d), 'd'), rs_momentum: spread(byDate.get(d), 'rs')}));
 const rsRows = [...byDate.values()].flat();
 const rsDir = rsRows.filter(r => r.rs);
 const claudeSpreads = spreads.map(s => s.claude).filter(v => v !== null), rsSpreads = spreads.map(s => s.rs_momentum).filter(v => v !== null);
 const stanceOut = {...stance, coverage: stance.matured ? stance.directional / stance.matured : null,
  hit_rate: stance.directional ? stance.hits / stance.directional : null, few: stance.matured < minSample, effective_n: stance.matured / 20,
  spread: {n_dates: claudeSpreads.length, mean: mean(claudeSpreads)},
  baselines: {rs_momentum: {directional: rsDir.length, coverage: rsRows.length ? rsDir.length / rsRows.length : null,
   hits: rsDir.filter(r => r.rs * r.rel > 0).length, hit_rate: rsDir.length ? rsDir.filter(r => r.rs * r.rel > 0).length / rsDir.length : null,
   spread: {n_dates: rsSpreads.length, mean: mean(rsSpreads)}},
   all_neutral: {directional: 0, coverage: 0, hit_rate: null, spread: {n_dates: dates.length, mean: dates.length ? 0 : null}}},
  per_date: spreads.slice(-60)};

 // Market Always In over the 20-day window (unclear = no call).
 const ai = {n: 0, calls: 0, hits: 0, pending: 0};
 for (const r of reports) {
  const side = r.calls?.market?.always_in;
  if (!side) continue;
  const w = forwardWindow(idx, BENCH, r.as_of, 20);
  if (w.status !== 'matured') { ai.pending += +(w.status === 'pending'); continue; }
  ai.n++;
  if (side !== 'unclear') { ai.calls++; ai.hits += +((side === 'long') === (w.ret > 0)); }
 }
 return {benchmark: BENCH, min_sample: minSample, reports: reports.length, latest: reports.map(r => r.as_of).sort().at(-1) ?? null,
  alignment: 'Calls after the close of t: next open (t+1) to the open of t+1+h on the SPY calendar; pending until bar t+1+h exists.',
  groups, stance: stanceOut, always_in: {...ai, hit_rate: ai.calls ? ai.hits / ai.calls : null}};
}

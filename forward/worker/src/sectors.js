// Daily market + sector study: insert-only writes from forward/runner/sectors.py, JSON reads and the /sectors page.
import {scoreSectors} from './sectors-score.js';
import {sectorsPage} from './sectors-page.js';

export const sectorWrites = ['/api/sectors/bars', '/api/sectors/report'];
const reads = ['/sectors', '/api/sectors', '/api/sectors/scores', '/api/sectors/summary'];
const STANCES = ['overweight', 'neutral', 'underweight'];
const MARKET_P = ['p_spy_up_1', 'p_spy_up_5', 'p_spy_up_20'];
const SECTOR_P = ['p_up_1', 'p_up_5', 'p_outperform_5', 'p_outperform_20'];
const BAR_COLS = ['symbol', 'date', 'open', 'high', 'low', 'close', 'volume'];
const CALL_COLS = ['as_of', 'symbol', 'stance', ...SECTOR_P, 'invalidation'];
const MAX_FEATURES = 1500000;
const html = body => new Response(body, {headers: {'content-type': 'text/html; charset=utf-8'}});
const missingTable = e => /no such table/i.test(String(e?.message));

// The line after the 「一句话结论」 heading (or the rest of that line after a colon), plain text, ≤ 200 chars.
export function oneLine(markdown) {
 const lines = String(markdown ?? '').split(/\r?\n/);
 const i = lines.findIndex(l => /一句话结论/.test(l));
 if (i < 0) return '';
 const clean = s => s.replace(/^\s*(#{1,6}\s*|[-*+]\s+|>\s*)/, '').replace(/\*\*|__|`/g, '').trim();
 const inline = clean(lines[i]).replace(/^.*?一句话结论\s*[:：]?\s*/, '');
 let text = inline;
 if (!text) for (const l of lines.slice(i + 1)) {
  if (/^\s*#{1,6}\s/.test(l)) break;
  if (l.trim()) { text = clean(l); break; }
 }
 return text.length > 200 ? text.slice(0, 199) + '…' : text;
}

export function validCalls(c, asOf, {number, symbol, text}) {
 const prob = v => number(v) && v >= 0 && v <= 1;
 const label = (v, n) => typeof v === 'string' && !!v.trim() && text(v, n);
 if (!c || typeof c !== 'object' || c.as_of !== asOf) return false;
 const m = c.market;
 if (!m || !['long', 'short', 'unclear'].includes(m.always_in) || !MARKET_P.every(k => prob(m[k])) || !label(m.regime, 200)) return false;
 const s = c.sectors, keys = s && typeof s === 'object' && !Array.isArray(s) ? Object.keys(s) : [];
 if (!keys.length || keys.length > 30 || keys.some(k => !symbol(k) || !s[k] || !STANCES.includes(s[k].stance) ||
  !SECTOR_P.every(p => prob(s[k][p])) || !label(s[k].invalidation, 300))) return false;
 const w = c.watch;
 return Array.isArray(w) && w.length >= 1 && w.length <= 5 && w.every(x => x && symbol(x.symbol) && number(x.level) && x.level > 0 &&
  label(x.condition, 200) && label(x.meaning, 200));
}

const decodeReport = (row, brief = false) => row && {as_of: row.as_of, model: row.model, skill_sha: row.skill_sha, created_at: row.created_at,
 markdown: row.markdown, one_line: oneLine(row.markdown), calls: JSON.parse(row.calls_json),
 ...(brief ? {} : {features: JSON.parse(row.features_json)})};

export function summaryOf(report) {
 if (!report) return null;
 const entries = Object.entries(report.calls.sectors || {});
 const rank = {overweight: 2, neutral: 1, underweight: 0};
 const sorted = entries.sort((a, b) => b[1].p_outperform_20 - a[1].p_outperform_20 || rank[b[1].stance] - rank[a[1].stance] || (a[0] < b[0] ? -1 : 1));
 const pick = ([sym, c]) => ({symbol: sym, stance: c.stance, p_outperform_20: c.p_outperform_20, p_up_1: c.p_up_1, p_up_5: c.p_up_5});
 return {as_of: report.as_of, one_line: report.one_line, market: report.calls.market, top3: sorted.slice(0, 3).map(pick),
  bottom3: sorted.slice(-3).reverse().map(pick), watch: report.calls.watch || []};
}

export function sectorRoutes({json, date, number, symbol, text, all}) {
 const invalid = kind => json({error: 'Invalid ' + kind}, 400);

 async function write(path, body, db) {
  if (!body || typeof body !== 'object') return invalid('body');
  if (path === '/api/sectors/bars') {
   const rows = body.bars;
   if (!Array.isArray(rows) || !rows.length || rows.length > 2000 || rows.some(b => !b || !symbol(b.symbol) || !date(b.date) ||
    !['open', 'high', 'low', 'close'].every(k => number(b[k]) && b[k] > 0) ||
    b.high < Math.max(b.open, b.close, b.low) || b.low > Math.min(b.open, b.close) ||
    (b.volume != null && (!number(b.volume) || b.volume < 0)))) return invalid('bars');
   const values = rows.map(b => BAR_COLS.map(k => b[k] ?? null));
   await db.prepare(`INSERT INTO sector_bars(${BAR_COLS.join(',')}) SELECT ${BAR_COLS.map((_, i) => `json_extract(value,'$[${i}]')`).join(',')}
    FROM json_each(?) WHERE 1 ON CONFLICT(symbol,date) DO NOTHING`).bind(JSON.stringify(values)).run();
   return json({ok: true, count: rows.length});
  }
  const r = body;
  const features = r.features && typeof r.features === 'object' && !Array.isArray(r.features) ? JSON.stringify(r.features) : null;
  if (!date(r.as_of) || !text(r.model) || !r.model || !text(r.skill_sha) || typeof r.markdown !== 'string' || !r.markdown.trim() ||
   !text(r.markdown, 30000) || !features || features.length > MAX_FEATURES || r.features.as_of !== r.as_of ||
   !validCalls(r.calls, r.as_of, {number, symbol, text})) return invalid('report');
  await db.prepare('INSERT INTO sector_reports(as_of,model,skill_sha,features_json,markdown,calls_json) VALUES(?,?,?,?,?,?) ON CONFLICT(as_of) DO NOTHING')
   .bind(r.as_of, r.model, r.skill_sha, features, r.markdown, JSON.stringify(r.calls)).run();
  // Calls always come from the stored report, so a repeated POST can never pair one report with another run's calls.
  const stored = JSON.parse((await all(db, 'SELECT calls_json FROM sector_reports WHERE as_of=?', [r.as_of]))[0].calls_json);
  const values = Object.entries(stored.sectors).map(([sym, c]) => CALL_COLS.map(k => k === 'as_of' ? r.as_of : k === 'symbol' ? sym : c[k]));
  await db.prepare(`INSERT INTO sector_calls(${CALL_COLS.join(',')}) SELECT ${CALL_COLS.map((_, i) => `json_extract(value,'$[${i}]')`).join(',')}
   FROM json_each(?) WHERE 1 ON CONFLICT(as_of,symbol) DO NOTHING`).bind(JSON.stringify(values)).run();
  return json({ok: true, as_of: r.as_of});
 }

 async function history(db) {
  try { return await all(db, 'SELECT as_of FROM sector_reports ORDER BY as_of DESC LIMIT 400'); }
  catch (e) { if (missingTable(e)) return []; throw e; }
 }

 async function report(db, asOf, brief = false) {
  const cols = brief ? 'as_of,model,skill_sha,created_at,markdown,calls_json' : '*';
  try {
   const rows = asOf ? await all(db, `SELECT ${cols} FROM sector_reports WHERE as_of=?`, [asOf]) :
    await all(db, `SELECT ${cols} FROM sector_reports ORDER BY as_of DESC LIMIT 1`);
   return decodeReport(rows[0], brief) ?? null;
  } catch (e) { if (missingTable(e)) return null; throw e; }
 }

 async function scores(db) {
  try {
   const [bars, reports, sectorCalls] = await Promise.all([
    all(db, 'SELECT symbol,date,open,close FROM sector_bars ORDER BY symbol,date'),
    all(db, 'SELECT as_of,calls_json FROM sector_reports ORDER BY as_of'),
    all(db, 'SELECT * FROM sector_calls ORDER BY as_of,symbol')]);
   return scoreSectors({bars, reports: reports.map(r => ({as_of: r.as_of, calls: JSON.parse(r.calls_json)})), sectorCalls});
  } catch (e) { if (missingTable(e)) return scoreSectors({bars: [], reports: [], sectorCalls: []}); throw e; }
 }

 async function read(u, env) {
  const path = u.pathname, db = env.DB;
  if (!reads.includes(path)) return undefined;
  const asOf = u.searchParams.get('as_of');
  if (asOf !== null && asOf !== '' && !date(asOf)) return invalid('as_of');
  if (path === '/api/sectors/scores') return json(await scores(db));
  if (path === '/api/sectors/summary') return json({summary: summaryOf(await report(db, null, true))});
  const [selected, list] = await Promise.all([report(db, asOf || null, path === '/api/sectors' && u.searchParams.get('brief') === '1'), history(db)]);
  if (path === '/api/sectors') return json({report: selected, history: list.map(h => h.as_of)});
  return html(sectorsPage({report: selected, history: list.map(h => h.as_of), scores: await scores(db), requested: asOf || null}));
 }

 return {read, write};
}

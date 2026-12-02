#!/usr/bin/env python3
"""Daily market + sector study: deterministic features (code), one Claude report (Chinese), insert-only upload.

Weekdays after the close (13:55 PT). Quiet exit when today has no new closed daily bar (holiday, weekend) or
when the report for that as_of is already stored. `--features-only` computes and saves features.json without
any API, token or model call.
"""
import argparse
import csv
import datetime as dt
import importlib.util
import json
import math
import os
import pathlib
import statistics
import subprocess
import tempfile
import time
import urllib.parse
from zoneinfo import ZoneInfo

import llm_log
from fetch import PT, closed_bars
from intraday import final_json, finite, prices, yahoo
from run_daily import API, HERE, read_token, unwrap_output

MARKET = ('SPY', 'QQQ', 'IWM', 'RSP', 'DIA')
SECTORS = ('XLK', 'XLC', 'XLY', 'XLP', 'XLF', 'XLV', 'XLI', 'XLE', 'XLB', 'XLU', 'XLRE')
CONTEXT = ('^VIX', '^TNX', 'DX-Y.NYB')
EXTRA = ('TLT',)  # correlation only ("if available")
RATIOS = (('XLY', 'XLP'), ('XLK', 'XLU'), ('XLF', 'XLU'), ('XLI', 'XLU'), ('IWM', 'SPY'), ('RSP', 'SPY'))
RETURNS = (1, 5, 20, 60, 120)
EMAS = (20, 50, 200)
HISTORY = 120      # days of history kept for page small multiples / staged CSVs
UPLOAD_BARS = 300  # bars per symbol sent to sector_bars
CORR_WINDOW = 60
DEFAULT_MODEL = 'claude-opus-5-5'
STATE = pathlib.Path.home() / '.local/state/brooks-forward/sectors'

DEFINITIONS = {
    'returns': 'ret_N = close[t] / close[t-N] - 1 on the symbol\'s own closed daily bars (price only, no dividends).',
    'ema': 'EMA seeded with the simple mean of the first N closes, k = 2/(N+1); vs_ema = close/EMA - 1; '
           'slope = sign(EMA[t] - EMA[t-5]).',
    'high_low_52w': 'dist_high = close / max(high, last 252 bars) - 1; dist_low = close / min(low, last 252 bars) - 1.',
    'atr_pct': 'Wilder ATR(14) (seed = mean of the first 14 true ranges) / close.',
    'volume': 'vol_last_vs_20 = volume[t] / mean(volume[t-20..t-1]); vol_5_vs_20 = mean(volume[t-4..t]) / '
              'mean(volume[t-24..t-5]); up_down_vol_5 = sum(volume on up closes) / sum(volume on down closes) over '
              'the last 5 bars (each vs the previous close). Yahoo daily volume of the latest bar can still be revised.',
    'rs': 'rs = close / SPY close on common dates; rs_change_N = rs[t]/rs[t-N] - 1. RRG-style: rs_ratio = 100 * rs / '
          'SMA50(rs); rs_momentum = 100 * rs_ratio[t] / rs_ratio[t-10]. Quadrant: leading (ratio>100, momentum>100), '
          'weakening (ratio>100, momentum<=100), lagging (ratio<=100, momentum<=100), improving (ratio<=100, '
          'momentum>100). Tail = the last 10 days of (rs_ratio, rs_momentum).',
    'breadth': 'Of the sectors: count with close > EMA20/50/200; new_high_20 = high[t] is the max high of the last 20 '
               'bars (inclusive); new_low_20 likewise for lows.',
    'correlation': 'Pearson correlation of simple daily close-to-close returns over the last 60 returns on dates common '
                   'to every symbol in the matrix. avg_pairwise = mean over all sector pairs; change_20 = now minus the '
                   'same statistic for the window ending 20 common dates earlier.',
    'ratios': 'ratio = close_a / close_b; change_20 = ratio[t]/ratio[t-20] - 1.',
    'dispersion': 'Population standard deviation of the sectors\' 20-day returns.',
    'brooks': 'From skill/scripts/bar_features.py (thresholds are engineering approximations, not Brooks rules): '
              'context of the last 20 bars, swings with a 1xATR directional-change threshold, EMA20 gap-bar run, '
              'wedge candidates, last bar shape; weekly = the same on ISO-week bars (last week may be incomplete).',
}


# ---------------------------------------------------------------- data

def repaired_prices(quote, i, tolerance=0.001):
    """Yahoo occasionally publishes a daily bar whose high/low do not contain its open/close by a hair
    (DIA 2026-12-02: low 510.08 > open 510.05). Widen high/low to contain open/close when the gap is within
    `tolerance` of the price; anything larger is treated as bad data and dropped."""
    values = {k: quote[k][i] for k in ('open', 'high', 'low', 'close')}
    if not all(finite(v) and v > 0 for v in values.values()):
        return None
    top, bottom = max(values['open'], values['close']), min(values['open'], values['close'])
    if values['high'] < top * (1 - tolerance) or values['low'] > bottom * (1 + tolerance) or values['high'] < values['low']:
        return None
    return dict(values, high=max(values['high'], top), low=min(values['low'], bottom))


def parse_chart(symbol, result, now=None):
    """Closed daily bars with volume from one Yahoo chart result. Dates use the exchange time zone."""
    meta = result.get('meta') or {}
    try:
        tz = ZoneInfo(meta.get('exchangeTimezoneName') or 'America/New_York')
    except Exception:  # noqa: BLE001 - unknown zone names fall back to New York
        tz = ZoneInfo('America/New_York')
    quote = result['indicators']['quote'][0]
    volumes = quote.get('volume') or []
    rows = {}
    for i, stamp in enumerate(result.get('timestamp') or []):
        try:
            values = prices(quote, i) or repaired_prices(quote, i)
        except (IndexError, KeyError, TypeError):
            values = None
        if values is None:
            continue
        v = volumes[i] if i < len(volumes) else None
        date = dt.datetime.fromtimestamp(stamp, tz).date().isoformat()
        rows[date] = dict(symbol=symbol, date=date, **values,
                          volume=float(v) if finite(v) and v >= 0 else None)
    return closed_bars([rows[d] for d in sorted(rows)], now)


def fetch_daily(symbol, now=None):
    return parse_chart(symbol, yahoo(symbol, 'range=2y&interval=1d'), now)


# ---------------------------------------------------------------- math helpers

def rnd(x, d=4):
    return None if x is None or not math.isfinite(x) else round(x, d)


def ratio_change(values, n):
    """values[t] / values[t-n] - 1, or None."""
    if len(values) <= n or values[-1 - n] in (None, 0) or values[-1] is None:
        return None
    return values[-1] / values[-1 - n] - 1


def ema_series(values, n):
    """SMA-seeded EMA aligned with `values`; None until n values exist."""
    out = [None] * len(values)
    if len(values) < n:
        return out
    e = sum(values[:n]) / n
    out[n - 1] = e
    k = 2 / (n + 1)
    for i in range(n, len(values)):
        e = k * values[i] + (1 - k) * e
        out[i] = e
    return out


def wilder_atr(bars, n=14):
    if len(bars) < n:
        return None
    trs = [bars[0]['high'] - bars[0]['low']]
    for p, b in zip(bars, bars[1:]):
        trs.append(max(b['high'], p['close']) - min(b['low'], p['close']))
    a = sum(trs[:n]) / n
    for tr in trs[n:]:
        a = (a * (n - 1) + tr) / n
    return a


def sign(x):
    return None if x is None else (x > 0) - (x < 0)


def pearson(a, b):
    n = len(a)
    if n < 3 or n != len(b):
        return None
    ma, mb = sum(a) / n, sum(b) / n
    sab = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    saa = sum((x - ma) ** 2 for x in a)
    sbb = sum((y - mb) ** 2 for y in b)
    if saa <= 0 or sbb <= 0:
        return None
    return sab / math.sqrt(saa * sbb)


# ---------------------------------------------------------------- per-symbol features

def volume_features(bars):
    out = dict(vol_last_vs_20=None, vol_5_vs_20=None, up_down_vol_5=None, up_vol_5=None, down_vol_5=None)
    v = [b.get('volume') for b in bars]
    if len(v) < 25 or any(x is None for x in v[-25:]):
        return out
    prior20 = sum(v[-21:-1]) / 20
    before20 = sum(v[-25:-5]) / 20
    if prior20 > 0:
        out['vol_last_vs_20'] = v[-1] / prior20
    if before20 > 0:
        out['vol_5_vs_20'] = (sum(v[-5:]) / 5) / before20
    up = sum(b['volume'] for p, b in zip(bars[-6:-1], bars[-5:]) if b['close'] > p['close'])
    down = sum(b['volume'] for p, b in zip(bars[-6:-1], bars[-5:]) if b['close'] < p['close'])
    out.update(up_vol_5=up, down_vol_5=down, up_down_vol_5=up / down if down > 0 else None)
    return out


def price_features(bars):
    closes = [b['close'] for b in bars]
    c = closes[-1]
    out = {'close': c, 'date': bars[-1]['date'], 'n_bars': len(bars)}
    for n in RETURNS:
        out[f'ret_{n}'] = ratio_change(closes, n)
    emas = {}
    for n in EMAS:
        e = ema_series(closes, n)
        emas[n] = e
        out[f'ema{n}'] = e[-1]
        out[f'vs_ema{n}'] = c / e[-1] - 1 if e[-1] else None
        out[f'ema{n}_slope'] = sign(e[-1] - e[-6]) if len(e) >= 6 and e[-6] is not None else None
    year = bars[-252:]
    hi, lo = max(b['high'] for b in year), min(b['low'] for b in year)
    out.update(high_52w=hi, low_52w=lo, dist_high_52w=c / hi - 1, dist_low_52w=c / lo - 1,
               weeks_52_complete=len(bars) >= 252)
    atr = wilder_atr(bars)
    out['atr_pct'] = atr / c if atr is not None else None
    w = bars[-20:]
    out['new_high_20'] = len(bars) >= 20 and bars[-1]['high'] >= max(b['high'] for b in w)
    out['new_low_20'] = len(bars) >= 20 and bars[-1]['low'] <= min(b['low'] for b in w)
    out.update(volume_features(bars))
    return out, emas


def rs_features(bars, spy_close):
    """Relative strength vs SPY on common dates (spy_close: {date: close})."""
    pairs = [(b['date'], b['close'] / spy_close[b['date']]) for b in bars if b['date'] in spy_close]
    dates, rs = [d for d, _ in pairs], [x for _, x in pairs]
    out = dict(rs=rs[-1] if rs else None, rs_change_20=ratio_change(rs, 20), rs_change_60=ratio_change(rs, 60),
               rs_ratio=None, rs_momentum=None, quadrant=None, tail=[])
    ratio = [None] * len(rs)
    for j in range(49, len(rs)):
        ratio[j] = 100 * rs[j] / (sum(rs[j - 49:j + 1]) / 50)
    momentum = [None] * len(rs)
    for j in range(59, len(rs)):
        momentum[j] = 100 * ratio[j] / ratio[j - 10]
    if rs and momentum[-1] is not None:
        out['rs_ratio'], out['rs_momentum'] = ratio[-1], momentum[-1]
        out['quadrant'] = quadrant(ratio[-1], momentum[-1])
        out['tail'] = [dict(date=dates[j], rs_ratio=rnd(ratio[j]), rs_momentum=rnd(momentum[j]))
                       for j in range(max(59, len(rs) - 10), len(rs))]
    return out


def quadrant(ratio, momentum):
    if ratio > 100:
        return 'leading' if momentum > 100 else 'weakening'
    return 'improving' if momentum > 100 else 'lagging'


_BF = None


def bar_features_module(skill):
    """Import skill/scripts/bar_features.py by path (it is not a package)."""
    global _BF
    if _BF is None:
        path = pathlib.Path(skill) / 'scripts/bar_features.py'
        spec = importlib.util.spec_from_file_location('bar_features', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _BF = module
    return _BF


def _bf_bars(bars):
    return [{'i': i, 't': b['date'], 'o': b['open'], 'h': b['high'], 'l': b['low'], 'c': b['close']} for i, b in enumerate(bars)]


def _swing(s):
    return {'type': s['type'], 'label': s.get('label', s['type']), 'date': s['t'], 'price': rnd(s['price'], 2)}


def _summary(bf, bb, last):
    s = bf.summarize(bb, 0.01, last)
    c, b = s['context'], bb[-1]
    return {
        'trading_range_evidence': c['trading_range_evidence'],
        'efficiency_ratio': c['efficiency_ratio'],
        'mean_overlap': c['mean_overlap'],
        'ema_slope_atr': c['ema_slope_atr'],
        'close_third_of_20': c['range_third'],
        'range_20': [rnd(c['range_low'], 2), rnd(c['range_high'], 2)],
        'ema_gap_run': {'side': s['gap'][0], 'bars': s['gap'][1]},
        'current_leg': s['leg'],
        'current_leg_extreme': {'date': bb[s['ext']]['t'], 'high': rnd(bb[s['ext']]['h'], 2), 'low': rnd(bb[s['ext']]['l'], 2)},
        'swings': [_swing(x) for x in s['swings'][-6:]],
        'wedges': [{'kind': w['kind'], 'pushes': w['pushes'], 'prices': [rnd(p, 2) for p in w['prices']],
                    'momentum_fading': w['momentum_fading']} for w in s['wedges']],
        'consecutive_strong_bars': c['consecutive_strong_bars'],
        'last_bar': {'date': b['t'], 'dir': b['dir'], 'body_pct': rnd(b['body_pct'], 2), 'close_pos': rnd(b['close_pos'], 2),
                     'ema_side': b['ema_side'], 'tags': b['tags'], 'ema20': rnd(b['ema'], 2)},
    }


def brooks_features(bars, skill):
    if len(bars) < 30:
        return None
    bf = bar_features_module(skill)
    out = _summary(bf, _bf_bars(bars), 40)
    weekly = bf.to_weekly(_bf_bars(bars))
    if len(weekly) >= 30:
        out['weekly'] = _summary(bf, weekly, 12)
        out['weekly']['last_week_start'] = weekly[-1]['t']
        # Approximation: a week whose last bar is not a Friday may be incomplete (or end early on a holiday).
        out['weekly']['last_week_complete'] = dt.date.fromisoformat(bars[-1]['date']).weekday() == 4
    else:
        out['weekly'] = None
    return out


# ---------------------------------------------------------------- market-wide features

def common_returns(series, symbols, end_offset=0, window=CORR_WINDOW):
    """{symbol: [returns]} over `window` returns on dates common to all symbols, ending `end_offset` dates early."""
    maps = {s: {b['date']: b['close'] for b in series[s]} for s in symbols}
    dates = sorted(set.intersection(*(set(m) for m in maps.values())))
    if end_offset:
        dates = dates[:-end_offset]
    dates = dates[-(window + 1):]
    if len(dates) < window + 1:
        return None, None
    return dates, {s: [maps[s][b] / maps[s][a] - 1 for a, b in zip(dates, dates[1:])] for s in symbols}


def correlation(series, symbols, sectors, end_offset=0):
    dates, rets = common_returns(series, symbols, end_offset)
    if rets is None:
        return None
    matrix = [[1.0 if a == b else pearson(rets[a], rets[b]) for b in symbols] for a in symbols]
    idx = {s: i for i, s in enumerate(symbols)}
    pairs = [(a, b, matrix[idx[a]][idx[b]]) for i, a in enumerate(sectors) for b in sectors[i + 1:]]
    vals = [r for _, _, r in pairs if r is not None]
    return dict(start=dates[0], end=dates[-1], symbols=list(symbols), matrix=matrix, pairs=pairs,
                avg_pairwise=sum(vals) / len(vals) if vals else None)


def series_on(dates, bars, fn):
    by = {b['date']: b for b in bars}
    return [fn(by[d]) if d in by else None for d in dates]


def market_features(series, sectors, emas, calendar):
    """Breadth, correlation regime, offensive/defensive ratios, dispersion (+ HISTORY-day series for the page)."""
    hist = calendar[-HISTORY:]
    ema_at = {s: {b['date']: {n: emas[s][n][i] for n in EMAS} for i, b in enumerate(series[s])} for s in sectors}
    close_at = {s: {b['date']: b['close'] for b in series[s]} for s in sectors}

    def breadth_on(d):
        row = {}
        for n in EMAS:
            row[f'above_ema{n}'] = sum(1 for s in sectors if d in close_at[s] and ema_at[s][d][n] is not None
                                       and close_at[s][d] > ema_at[s][d][n])
        hi = lo = 0
        for s in sectors:
            idx = next((i for i, b in enumerate(series[s]) if b['date'] == d), None)
            if idx is None or idx < 19:
                continue
            w = series[s][idx - 19:idx + 1]
            hi += series[s][idx]['high'] >= max(b['high'] for b in w)
            lo += series[s][idx]['low'] <= min(b['low'] for b in w)
        row.update(new_high_20=hi, new_low_20=lo)
        return row

    breadth_hist = [dict(date=d, **breadth_on(d)) for d in hist]
    breadth = dict(breadth_hist[-1], n=len(sectors)) if breadth_hist else None

    corr_symbols = [s for s in (*sectors, 'SPY', 'TLT') if s in series and series[s]]
    corr_now = correlation(series, corr_symbols, sectors)
    corr_then = correlation(series, corr_symbols, sectors, end_offset=20)
    corr = None
    if corr_now:
        ranked = sorted((p for p in corr_now['pairs'] if p[2] is not None), key=lambda p: p[2])
        corr = dict(window=CORR_WINDOW, start=corr_now['start'], end=corr_now['end'], symbols=corr_now['symbols'],
                    matrix=[[rnd(x, 3) for x in row] for row in corr_now['matrix']],
                    avg_pairwise=rnd(corr_now['avg_pairwise']),
                    avg_pairwise_20d_ago=rnd(corr_then['avg_pairwise']) if corr_then else None,
                    change_20=rnd(corr_now['avg_pairwise'] - corr_then['avg_pairwise'])
                    if corr_then and corr_now['avg_pairwise'] is not None and corr_then['avg_pairwise'] is not None else None,
                    highest_pairs=[[a, b, rnd(r, 3)] for a, b, r in ranked[::-1][:5]],
                    lowest_pairs=[[a, b, rnd(r, 3)] for a, b, r in ranked[:5]])
        # Rolling average pairwise sector correlation for the page (one value per date in hist).
        rolling = []
        for off in range(min(HISTORY, 60) - 1, -1, -1):
            c = correlation(series, list(sectors), sectors, end_offset=off)
            if c:
                rolling.append(dict(date=c['end'], avg_pairwise=rnd(c['avg_pairwise'])))
        corr['avg_pairwise_history'] = rolling

    ratios = {}
    for a, b in RATIOS:
        if a not in series or b not in series:
            continue
        bmap = {x['date']: x['close'] for x in series[b]}
        vals = [(x['date'], x['close'] / bmap[x['date']]) for x in series[a] if x['date'] in bmap]
        r = [v for _, v in vals]
        hmap = dict(vals)
        ratios[f'{a}/{b}'] = dict(value=rnd(r[-1], 5) if r else None, change_20=rnd(ratio_change(r, 20)),
                                  change_60=rnd(ratio_change(r, 60)),
                                  history=[rnd(hmap.get(d), 5) for d in hist])

    rets20 = [ratio_change([b['close'] for b in series[s]], 20) for s in sectors]
    rets20 = [x for x in rets20 if x is not None]
    dispersion = statistics.pstdev(rets20) if len(rets20) >= 2 else None
    disp_hist = []
    for d in hist:
        vals = []
        for s in sectors:
            idx = next((i for i, b in enumerate(series[s]) if b['date'] == d), None)
            if idx is not None and idx >= 20:
                vals.append(series[s][idx]['close'] / series[s][idx - 20]['close'] - 1)
        disp_hist.append(rnd(statistics.pstdev(vals)) if len(vals) >= 2 else None)
    return dict(history_dates=hist, breadth=breadth, breadth_history=breadth_hist, correlation=corr, ratios=ratios,
                dispersion_20=rnd(dispersion), dispersion_history=disp_hist)


def context_features(bars):
    if not bars:
        return None
    closes = [b['close'] for b in bars]
    return dict(date=bars[-1]['date'], close=rnd(closes[-1]), change_5=rnd(ratio_change(closes, 5)),
                change_20=rnd(ratio_change(closes, 20)),
                high_60=rnd(max(b['high'] for b in bars[-60:])), low_60=rnd(min(b['low'] for b in bars[-60:])))


def round_tree(x):
    if isinstance(x, float):
        return rnd(x, 6)
    if isinstance(x, dict):
        return {k: round_tree(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [round_tree(v) for v in x]
    return x


def compute_features(series, skill, market=MARKET, sectors=SECTORS, context=CONTEXT):
    """series: {symbol: closed daily bars}. Every market and sector symbol must have a bar on SPY's last date."""
    spy = series.get('SPY')
    if not spy:
        raise ValueError('SPY bars unavailable')
    as_of = spy[-1]['date']
    stale = [s for s in (*market, *sectors) if not series.get(s) or series[s][-1]['date'] != as_of]
    if stale:
        raise ValueError(f'Missing the {as_of} bar for: {", ".join(stale)}')
    spy_close = {b['date']: b['close'] for b in spy}
    calendar = [b['date'] for b in spy]
    symbols, emas = {}, {}
    for s in (*market, *sectors):
        price, emas[s] = price_features(series[s])
        rs = rs_features(series[s], spy_close) if s != 'SPY' else dict(
            rs=1.0, rs_change_20=0.0, rs_change_60=0.0, rs_ratio=None, rs_momentum=None, quadrant=None, tail=[])
        symbols[s] = dict(group='sector' if s in sectors else 'market', **price, **rs,
                          brooks=brooks_features(series[s], skill))
    features = dict(
        as_of=as_of, generated_at=dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),
        market_symbols=list(market), sector_symbols=list(sectors), benchmark='SPY', definitions=DEFINITIONS,
        symbols=symbols, market=market_features(series, list(sectors), emas, calendar),
        context={s: context_features(series.get(s) or []) for s in context},
        extra_available=[s for s in EXTRA if series.get(s)])
    return round_tree(features)


# ---------------------------------------------------------------- report

PROMPT = """This is a daily market and sector study for a public educational page, written after the close of the
US regular session on {as_of}. It is not an order request.
Staged files (use the Read tool only; do not browse or read any other path):
- features.json: every number was computed by code from closed daily bars through {as_of}; "definitions" explains
  each field. Treat these numbers as authoritative and quote them; do not invent data.
- bars/<SYMBOL>.csv: the last {history} daily bars (date, open, high, low, close, volume) of {symbols}
  (file names drop a leading '^', e.g. bars/VIX.csv).
- skill/SKILL.md and skill/references/methodology.md: the Al Brooks price-action method. Read SKILL.md first.
Write a Chinese Markdown report for a human reader (Brooks terms may stay in English; never paste raw snake_case
feature names such as trading_range_evidence or above_gap — say it in words). Sections, in this order:
## 一句话结论
One line: the overall market read and the main rotation theme.
## 大盘研判
SPY / QQQ / IWM / RSP: Always In direction, market-cycle phase (spike, channel, trading range, climax...), key price
levels, whether volume confirms, breadth and correlation regime. Give 2-3 scenarios for the next ~20 trading days
with rough odds summing to about 100%, and what would invalidate the main view.
## 板块轮动
Exactly one line per sector for all {n} sectors ({sectors}): trend or trading range, RS quadrant, volume, pattern,
the level to watch.
## 关联性
Correlation regime (risk-on / risk-off, concentration), notable pairs, divergences (e.g. equal-weight vs cap-weight,
small caps, offensive vs defensive ratios).
## 前瞻指引（未来约 20 个交易日）
Which groups are favored or unfavored relative to SPY and the conditions that would change that. Be explicitly
honest about uncertainty: 20-day relative calls are close to a coin flip for most sectors; prefer "neutral" without
a clear edge. Educational only: no orders, no position sizes, no personal advice.
Insert this section right before 前瞻指引:
## 次日与 5 日看点
The concrete next-session and 5-day read for SPY and the sectors with the clearest setups, matching the probabilities
and the watch list in the JSON (no orders).
End with exactly one fenced json block and nothing after it:
```json
{example}
```
Contract (all windows start at the NEXT trading day's open, t+1, and end at the open h trading days later, t+1+h):
- as_of must be "{as_of}". always_in is long, short or unclear; regime is a short phrase.
- p_spy_up_1 / p_spy_up_5 / p_spy_up_20: probability that SPY's open at t+2 / t+6 / t+21 is above its open at t+1.
- For every sector: p_up_1 / p_up_5 = probability that the sector's own open at t+2 / t+6 is above its open at t+1
  (absolute direction); p_outperform_5 / p_outperform_20 = probability that the sector's return over the 5 / 20-day
  window is above SPY's; stance is overweight, neutral or underweight relative to SPY over the 20-day window; and
  invalidation is a short concrete condition (price level or event in the data) that would change the stance.
  Write invalidation, watch.condition, watch.meaning and market.regime in Simplified Chinese (tickers and Brooks terms may stay English).
- watch: 1 to 5 items for the next session, each {{"symbol": one of the staged symbols, "level": price number,
  "condition": what to watch at that level, "meaning": what it would imply}}.
All {n} sectors must be present. Probabilities are numbers in [0, 1] (not strings). 1-day and 5-day direction is
close to a coin flip: stay near 0.5 unless the evidence is clear, and say so in the text."""


def prompt(as_of, sectors, symbols):
    sector = {'stance': 'overweight|neutral|underweight', 'p_up_1': 0.5, 'p_up_5': 0.5, 'p_outperform_5': 0.5,
              'p_outperform_20': 0.5, 'invalidation': '...'}
    example = json.dumps({'as_of': as_of, 'market': {'always_in': 'long|short|unclear', 'p_spy_up_1': 0.5,
                                                      'p_spy_up_5': 0.5, 'p_spy_up_20': 0.5, 'regime': 'short phrase'},
                          'sectors': {s: sector for s in sectors[:2]},
                          'watch': [{'symbol': 'SPY', 'level': 0, 'condition': '...', 'meaning': '...'}]},
                         ensure_ascii=False)
    example = example.replace('}}, "watch"', '}, "...": "all ' + str(len(sectors)) + ' sectors"}, "watch"')
    return PROMPT.format(as_of=as_of, history=HISTORY, symbols=', '.join(symbols), n=len(sectors),
                         sectors=' '.join(sectors), example=example)


def probability(v):
    return type(v) in (int, float) and math.isfinite(v) and 0 <= v <= 1


def text(v, size):
    return isinstance(v, str) and bool(v.strip()) and len(v) <= size


MARKET_P = ('p_spy_up_1', 'p_spy_up_5', 'p_spy_up_20')
SECTOR_P = ('p_up_1', 'p_up_5', 'p_outperform_5', 'p_outperform_20')
SYMBOL_CHARS = set('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789^=._-')


def validate_calls(payload, as_of, sectors, symbols=None):
    """Strict contract check; returns the normalized calls object or raises ValueError."""
    if not isinstance(payload, dict) or payload.get('as_of') != as_of:
        raise ValueError('as_of mismatch')
    m = payload.get('market')
    if (not isinstance(m, dict) or m.get('always_in') not in ('long', 'short', 'unclear')
            or not all(probability(m.get(k)) for k in MARKET_P) or not text(m.get('regime'), 200)):
        raise ValueError('Invalid market call')
    s = payload.get('sectors')
    if not isinstance(s, dict) or set(s) != set(sectors):
        raise ValueError('Sectors must be exactly: ' + ' '.join(sectors))
    out = {}
    for sym in sectors:
        c = s[sym]
        if (not isinstance(c, dict) or c.get('stance') not in ('overweight', 'neutral', 'underweight')
                or not all(probability(c.get(k)) for k in SECTOR_P) or not text(c.get('invalidation'), 300)):
            raise ValueError(f'Invalid call for {sym}')
        out[sym] = dict(stance=c['stance'], **{k: float(c[k]) for k in SECTOR_P}, invalidation=c['invalidation'].strip())
    watch = payload.get('watch')
    if not isinstance(watch, list) or not 1 <= len(watch) <= 5:
        raise ValueError('watch must list 1-5 items')
    items = []
    for w in watch:
        if (not isinstance(w, dict) or not text(w.get('symbol'), 24) or not set(w['symbol']) <= SYMBOL_CHARS
                or (symbols is not None and w['symbol'] not in symbols)
                or type(w.get('level')) not in (int, float) or not math.isfinite(w['level']) or w['level'] <= 0
                or not text(w.get('condition'), 200) or not text(w.get('meaning'), 200)):
            raise ValueError('Invalid watch item')
        items.append(dict(symbol=w['symbol'].strip(), level=float(w['level']), condition=w['condition'].strip(),
                          meaning=w['meaning'].strip()))
    market = dict(always_in=m['always_in'], **{k: float(m[k]) for k in MARKET_P}, regime=m['regime'].strip())
    return dict(as_of=as_of, market=market, sectors=out, watch=items)


def parse_report(reading, as_of, sectors, symbols=None):
    markdown, payload = final_json(reading)
    lines = (markdown or '').splitlines()
    start = next((i for i, l in enumerate(lines) if l.lstrip().startswith(('#', '**'))), 0)
    markdown = '\n'.join(lines[start:]).strip()
    if not markdown or len(markdown) > 30000:
        raise ValueError('Invalid report markdown')
    return dict(markdown=markdown, calls=validate_calls(payload, as_of, sectors, symbols))


def safe_name(symbol):
    return symbol.replace('^', '').replace('/', '_')


def stage_files(stage, features, series, skill, symbols):
    stage = pathlib.Path(stage)
    (stage / 'features.json').write_text(json.dumps(features, ensure_ascii=False, indent=1))
    (stage / 'bars').mkdir(exist_ok=True)
    for s in symbols:
        rows = (series.get(s) or [])[-HISTORY:]
        if not rows:
            continue
        with (stage / 'bars' / (safe_name(s) + '.csv')).open('w', newline='') as f:
            w = csv.DictWriter(f, fieldnames=['date', 'open', 'high', 'low', 'close', 'volume'], extrasaction='ignore')
            w.writeheader()
            w.writerows(rows)
    for rel in ('SKILL.md', 'references/methodology.md'):
        target = stage / 'skill' / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text((pathlib.Path(skill) / rel).read_text())


def run_report(config, features, series, skill, sectors, symbols, log=None, run=subprocess.run):
    as_of = features['as_of']
    with tempfile.TemporaryDirectory(prefix='brooks-sectors-') as name:
        stage = pathlib.Path(name)
        stage_files(stage, features, series, skill, symbols)
        base = prompt(as_of, list(sectors), symbols)
        for attempt in range(2):
            instruction = base + ('\nThe preceding result was invalid. End with one strictly valid JSON block that '
                                  'matches the contract and includes every sector.' if attempt else '')
            command = ['claude', '-p', instruction, '--output-format', 'json', '--tools', 'Read',
                       '--allowedTools', 'Read', '--add-dir', str(stage),
                       '--model', config.get('sector_model') or DEFAULT_MODEL]
            _, reading, model, finish = llm_log.run_cli(
                run, command, log, unwrap_output, cwd=stage, stdin=subprocess.DEVNULL, capture_output=True,
                text=True, timeout=1500, env={k: v for k, v in os.environ.items() if k != 'WRITE_TOKEN'})
            try:
                parsed = parse_report(reading, as_of, sectors, set(symbols))
            except (ValueError, TypeError):
                finish(False, 'invalid_output')
                if attempt:
                    raise
                continue
            finish(True)
            return dict(parsed, model=model)


# ---------------------------------------------------------------- collection

def symbols_from(config):
    market = tuple(config.get('sector_market_symbols', MARKET))
    sectors = tuple(config.get('sector_symbols', SECTORS))
    context = tuple(config.get('sector_context_symbols', CONTEXT))
    if 'SPY' not in market:
        raise ValueError('SPY must be among the market symbols (benchmark)')
    return market, sectors, context


def fetch_all(symbols, now=None, fetcher=fetch_daily):
    series, errors = {}, []
    for s in symbols:
        try:
            series[s] = fetcher(s, now)
        except Exception as exc:  # noqa: BLE001 - recorded, the caller decides what is required
            errors.append(f'{s}: {type(exc).__name__}')
    return series, errors


def save_features(features, directory=STATE):
    directory = pathlib.Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f'features-{features["as_of"]}.json'
    path.write_text(json.dumps(features, ensure_ascii=False))
    return path


def upload_bars(api, series, symbols):
    for s in symbols:
        rows = [{k: b[k] for k in ('symbol', 'date', 'open', 'high', 'low', 'close', 'volume')}
                for b in (series.get(s) or [])[-UPLOAD_BARS:]]
        if rows:
            api.request('POST', '/api/sectors/bars', {'bars': rows})


def refetch_stale(series, required, as_of, now, fetcher=fetch_all, sleep=time.sleep, tries=5, wait=60):
    """Yahoo sometimes publishes a symbol's daily bar minutes after the others (DIA on 2026-12-02 at 13:55 PT).
    Refetch only the symbols still missing the as_of bar, waiting between tries, before giving up."""
    for attempt in range(tries):
        stale = [s for s in required if not series.get(s) or series[s][-1]['date'] != as_of]
        if not stale:
            break
        print(f'waiting for the {as_of} bar: {", ".join(stale)} (try {attempt + 1}/{tries})')
        sleep(wait)
        fresh, _ = fetcher(tuple(stale), now)
        series = {**series, **{k: v for k, v in fresh.items() if v}}
    return series


def collect(config, api, sha, skill, now=None, fetcher=fetch_all, report=run_report, out_dir=STATE, sleep=time.sleep):
    """Returns (exit_code, message). Idempotent per as_of; never produces a report for a stale bar."""
    now = (now or dt.datetime.now(PT)).astimezone(PT)
    market, sectors, context = symbols_from(config)
    series, errors = fetcher((*market, *sectors, *context, *EXTRA), now)
    if errors:
        print('fetch errors: ' + '; '.join(errors))
    if not series.get('SPY'):
        return 1, 'SPY bars unavailable'
    as_of = series['SPY'][-1]['date']
    if as_of != now.date().isoformat():
        return 0, f'{as_of}: no new closed daily bar today ({now.date().isoformat()}); nothing to do'
    existing = api.request('GET', '/api/sectors?' + urllib.parse.urlencode({'as_of': as_of, 'brief': 1}))
    if not existing.get('report'):
        series = refetch_stale(series, (*market, *sectors), as_of, now, fetcher, sleep)
    if existing.get('report'):
        upload_bars(api, series, (*market, *sectors))
        return 0, f'{as_of}: report exists, skipped'
    features = compute_features(series, skill, market, sectors, context)
    path = save_features(features, out_dir)
    print(f'features saved: {path}')
    upload_bars(api, series, (*market, *sectors))
    log = llm_log.recorder(api, scope='daily', symbol=None, session_or_asof=as_of, condition='sectors')
    result = report(config, features, series, skill, sectors, [*market, *sectors, *context, *features['extra_available']], log=log)
    api.request('POST', '/api/sectors/report', dict(as_of=as_of, model=result['model'], skill_sha=sha, features=features,
                                                   markdown=result['markdown'], calls=result['calls']))
    return 0, f'{as_of}: report saved ({result["model"]})'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=pathlib.Path, default=HERE / 'config.json')
    parser.add_argument('--features-only', action='store_true',
                        help='fetch and compute features.json only: no API, token or model call')
    parser.add_argument('--out', type=pathlib.Path, default=STATE, help='directory for features-<as_of>.json')
    args = parser.parse_args(argv)
    config = json.loads(args.config.read_text())
    skill = (args.config.resolve().parent / config.get('skill_dir', '../../skill/brooks-price-action')).resolve()
    try:
        if args.features_only:
            market, sectors, context = symbols_from(config)
            series, errors = fetch_all((*market, *sectors, *context, *EXTRA))
            if errors:
                print('fetch errors: ' + '; '.join(errors))
            features = compute_features(series, skill, market, sectors, context)
            print(f'features saved: {save_features(features, args.out)}')
            return 0
        sha = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=HERE, check=True,
                             capture_output=True, text=True).stdout.strip()
        code, message = collect(config, API(config['api_base'], read_token()), sha, skill, out_dir=args.out)
        print(message)
        return code
    except Exception as exc:  # noqa: BLE001 - never print raw CLI output or secrets
        print(f'sectors failed ({type(exc).__name__}: {str(exc)[:160]})')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

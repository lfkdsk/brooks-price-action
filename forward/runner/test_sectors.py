import datetime as dt
import json
import math
import os
import pathlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

import sectors
from fetch import PT

SKILL = (pathlib.Path(__file__).resolve().parent / '../../skill/brooks-price-action').resolve()
ET = ZoneInfo('America/New_York')


def weekdays(n, start='2025-01-02'):
    out, d = [], dt.date.fromisoformat(start)
    while len(out) < n:
        if d.weekday() < 5:
            out.append(d.isoformat())
        d += dt.timedelta(days=1)
    return out


def bars_from(symbol, closes, dates=None, volume=1000.0, spread=1.0):
    dates = dates or weekdays(len(closes))
    out, prev = [], closes[0]
    for d, c in zip(dates, closes):
        o = prev
        out.append(dict(symbol=symbol, date=d, open=o, high=max(o, c) + spread, low=min(o, c) - spread, close=c,
                        volume=volume))
        prev = c
    return out


def universe(n=300, today=None):
    """16 symbols on one calendar: SPY flat-ish sine, sectors trend at different speeds."""
    dates = weekdays(n)
    series = {}
    for k, s in enumerate((*sectors.MARKET, *sectors.SECTORS, 'TLT')):
        drift = (k - 8) * 0.0004
        closes = [100 * math.exp(drift * i) * (1 + 0.01 * math.sin(i / 3 + k)) for i in range(n)]
        series[s] = bars_from(s, closes, dates, volume=1e6 + 1000 * k)
    for s in sectors.CONTEXT:
        series[s] = bars_from(s, [20 + math.sin(i / 5) for i in range(n)], dates, volume=0.0)
    return series


class FeatureMath(unittest.TestCase):
    def test_returns_ema_atr_by_hand(self):
        closes = [10, 11, 12, 13, 14, 15]
        self.assertAlmostEqual(sectors.ratio_change(closes, 1), 15 / 14 - 1)
        self.assertAlmostEqual(sectors.ratio_change(closes, 5), 0.5)
        self.assertIsNone(sectors.ratio_change(closes, 6))
        # EMA(3): seed = mean(10,11,12) = 11 at index 2; k = 0.5 -> 12, 13, 14.
        self.assertEqual(sectors.ema_series(closes, 3), [None, None, 11, 12, 13, 14])
        self.assertEqual(sectors.ema_series(closes[:2], 3), [None, None])
        # Wilder ATR with a constant true range is that range; a later wider bar moves it by 1/n.
        bars = [dict(high=c + 1, low=c - 1, close=c) for c in [100] * 20]
        self.assertAlmostEqual(sectors.wilder_atr(bars), 2)
        bars.append(dict(high=104, low=100, close=102))  # TR = max(104,100) - min(100,100) = 4
        self.assertAlmostEqual(sectors.wilder_atr(bars), (2 * 13 + 4) / 14)
        self.assertIsNone(sectors.wilder_atr(bars[:13]))

    def test_price_features_by_hand(self):
        closes = [100 + i for i in range(260)]  # strictly rising: above every EMA, positive slopes, new 20d high
        b = bars_from('X', closes, spread=0.5)
        f, emas = sectors.price_features(b)
        self.assertAlmostEqual(f['ret_1'], 359 / 358 - 1)
        self.assertAlmostEqual(f['ret_120'], 359 / 239 - 1)
        # SMA seed of a linear series lags by (n-1)/2; the EMA of a linear series then lags by (1-k)/k = (n-1)/2.
        self.assertAlmostEqual(f['ema20'], 359 - 9.5)
        self.assertAlmostEqual(f['vs_ema20'], 359 / 349.5 - 1)
        self.assertEqual((f['ema20_slope'], f['ema50_slope'], f['ema200_slope']), (1, 1, 1))
        self.assertAlmostEqual(f['dist_high_52w'], 359 / 359.5 - 1)
        self.assertAlmostEqual(f['dist_low_52w'], 359 / (107 - 0.5 - 1 + 1) - 1)  # low of bar 8 = open 107 - 0.5
        self.assertTrue(f['new_high_20'])
        self.assertFalse(f['new_low_20'])
        self.assertEqual(len(emas[200]), 260)

    def test_volume_features_by_hand(self):
        closes = [100] * 20 + [101, 100, 102, 103, 102]  # last 5: up, down, up, up, down
        vols = [10.0] * 20 + [20.0, 30.0, 40.0, 50.0, 60.0]
        b = bars_from('X', closes)
        for row, v in zip(b, vols):
            row['volume'] = v
        f = sectors.volume_features(b)
        self.assertAlmostEqual(f['vol_last_vs_20'], 60 / ((16 * 10 + 20 + 30 + 40 + 50) / 20))  # bars t-20..t-1
        self.assertAlmostEqual(f['vol_5_vs_20'], 40 / 10)
        self.assertEqual((f['up_vol_5'], f['down_vol_5']), (20 + 40 + 50, 30 + 60))
        self.assertAlmostEqual(f['up_down_vol_5'], 110 / 90)
        b[-3]['volume'] = None
        self.assertIsNone(sectors.volume_features(b)['vol_last_vs_20'])
        zero = bars_from('Y', closes, volume=0.0)
        self.assertIsNone(sectors.volume_features(zero)['vol_5_vs_20'])

    def test_rs_quadrant_by_hand(self):
        dates = weekdays(60)
        spy = {d: 100.0 for d in dates}
        rs = [1.0] * 59 + [1.1]
        f = sectors.rs_features(bars_from('X', [100 * x for x in rs], dates), spy)
        ratio = 100 * 1.1 / ((49 * 1 + 1.1) / 50)
        self.assertAlmostEqual(f['rs_ratio'], ratio)
        self.assertAlmostEqual(f['rs_momentum'], 100 * ratio / 100)
        self.assertEqual(f['quadrant'], 'leading')
        self.assertAlmostEqual(f['rs_change_20'], 0.1)
        self.assertEqual(len(f['tail']), 1)  # momentum exists from index 59 only
        self.assertIsNone(sectors.rs_features(bars_from('X', [100] * 59, dates[:59]), spy)['quadrant'])
        for ratio_, mom, q in [(101, 101, 'leading'), (101, 99, 'weakening'), (99, 99, 'lagging'), (99, 101, 'improving'),
                               (100, 100, 'lagging'), (100.01, 100, 'weakening')]:
            self.assertEqual(sectors.quadrant(ratio_, mom), q)
        # A long falling RS that turned up recently: below its mean, momentum positive -> improving.
        rs = [1.0 - 0.002 * i for i in range(70)] + [0.86 + 0.002 * i for i in range(10)]
        dates = weekdays(80)
        spy = {d: 50.0 for d in dates}
        f = sectors.rs_features(bars_from('X', [50 * x for x in rs], dates), spy)
        self.assertEqual(f['quadrant'], 'improving')
        self.assertEqual(len(f['tail']), 10)
        self.assertEqual(f['tail'][-1]['date'], dates[-1])

    def test_correlation_by_hand(self):
        self.assertAlmostEqual(sectors.pearson([1, 2, 3], [1, 3, 2]), 0.5)
        self.assertAlmostEqual(sectors.pearson([1, 2, 3, 4], [8, 6, 4, 2]), -1)
        self.assertIsNone(sectors.pearson([1, 1, 1], [1, 2, 3]))
        dates = weekdays(62)
        a = [100 * (1.01 if i % 2 else 0.99) ** i for i in range(62)]
        series = {'A': bars_from('A', a, dates), 'B': bars_from('B', [2 * x for x in a], dates),
                  'C': bars_from('C', [10000 / x for x in a], dates[:-1])}  # C misses the last date
        c = sectors.correlation(series, ['A', 'B'], ['A', 'B'])
        self.assertAlmostEqual(c['matrix'][0][1], 1)
        self.assertEqual(c['end'], dates[-1])
        c = sectors.correlation(series, ['A', 'B', 'C'], ['A', 'B', 'C'])
        self.assertEqual(c['end'], dates[-2])  # common dates only
        self.assertIsNone(sectors.correlation({k: v[:-1] for k, v in series.items()}, ['A', 'B', 'C'], ['A']))
        # Returns are close-to-close on consecutive common dates.
        d, r = sectors.common_returns(series, ['A', 'B'], window=2)
        self.assertEqual(d, dates[-3:])
        self.assertAlmostEqual(r['A'][-1], a[-1] / a[-2] - 1)

    def test_compute_features_end_to_end(self):
        series = universe()
        f = sectors.compute_features(series, SKILL)
        self.assertEqual(f['as_of'], series['SPY'][-1]['date'])
        self.assertEqual(set(f['symbols']), {*sectors.MARKET, *sectors.SECTORS})
        spy = f['symbols']['SPY']
        self.assertIsNone(spy['quadrant'])
        xlk = f['symbols']['XLK']
        self.assertIn(xlk['quadrant'], ('leading', 'weakening', 'lagging', 'improving'))
        rs = [b['close'] / s['close'] for b, s in zip(series['XLK'], series['SPY'])]
        self.assertAlmostEqual(xlk['rs_change_60'], round(rs[-1] / rs[-61] - 1, 6))
        br = xlk['brooks']
        for k in ('trading_range_evidence', 'efficiency_ratio', 'ema_gap_run', 'current_leg', 'swings', 'wedges',
                  'consecutive_strong_bars', 'last_bar', 'weekly'):
            self.assertIn(k, br)
        self.assertLessEqual(len(br['swings']), 6)
        m = f['market']
        self.assertEqual(m['breadth']['n'], 11)
        # Breadth by hand from the per-symbol features.
        for n in (20, 50, 200):
            self.assertEqual(m['breadth'][f'above_ema{n}'], sum(f['symbols'][s][f'vs_ema{n}'] > 0 for s in sectors.SECTORS))
        self.assertEqual(m['breadth']['new_high_20'], sum(f['symbols'][s]['new_high_20'] for s in sectors.SECTORS))
        self.assertEqual(len(m['correlation']['matrix']), 13)  # 11 sectors + SPY + TLT
        self.assertEqual(m['correlation']['symbols'][-2:], ['SPY', 'TLT'])
        r20 = [f['symbols'][s]['ret_20'] for s in sectors.SECTORS]
        mean = sum(r20) / 11
        self.assertAlmostEqual(m['dispersion_20'], math.sqrt(sum((x - mean) ** 2 for x in r20) / 11), places=4)
        ratio = [a['close'] / b['close'] for a, b in zip(series['XLY'], series['XLP'])]
        self.assertAlmostEqual(m['ratios']['XLY/XLP']['change_20'], ratio[-1] / ratio[-21] - 1, places=4)
        self.assertEqual(len(m['breadth_history']), sectors.HISTORY)
        self.assertEqual(f['context']['^VIX']['date'], f['as_of'])
        json.dumps(f, allow_nan=False)
        # A sector without the as_of bar stops the run rather than mixing dates.
        stale = dict(series, XLE=series['XLE'][:-1])
        with self.assertRaisesRegex(ValueError, 'XLE'):
            sectors.compute_features(stale, SKILL)


def chart(rows, tz='America/New_York'):
    """A Yahoo chart result from (local datetime, o, h, l, c, v) rows."""
    return {'meta': {'exchangeTimezoneName': tz}, 'timestamp': [int(r[0].timestamp()) for r in rows],
            'indicators': {'quote': [{k: [r[i] for r in rows] for i, k in enumerate(('open', 'high', 'low', 'close', 'volume'), 1)}]}}


class YahooParsing(unittest.TestCase):
    def rows(self):
        at = lambda d: dt.datetime.fromisoformat(d + 'T09:30').replace(tzinfo=ET)  # noqa: E731
        return [(at('2026-11-27'), 10, 11, 9, 10.5, 1000), (at('2026-11-30'), None, 11, 9, 10, 5),  # null price: dropped
                (at('2026-12-01'), 10, 9, 8, 9.5, 7),  # high below open: dropped
                (at('2026-12-01'), 10, 12, 9.5, 11, None),  # duplicate date later in the payload wins, volume missing
                (at('2026-12-02'), 11, 12, 10, 11.5, 4000)]

    def test_parse_volume_duplicates_and_closed_bar_rule(self):
        before = dt.datetime(2026, 12, 2, 13, 14, tzinfo=PT)
        after = dt.datetime(2026, 12, 2, 13, 16, tzinfo=PT)
        bars = sectors.parse_chart('XLK', chart(self.rows()), before)
        self.assertEqual([b['date'] for b in bars], ['2026-11-27', '2026-12-01'])  # today not closed yet
        self.assertEqual(bars[0]['volume'], 1000.0)
        self.assertIsNone(bars[1]['volume'])
        self.assertEqual(bars[1]['close'], 11)
        bars = sectors.parse_chart('XLK', chart(self.rows()), after)
        self.assertEqual(bars[-1], dict(symbol='XLK', date='2026-12-02', open=11, high=12, low=10, close=11.5, volume=4000.0))

    def test_exchange_time_zone_sets_the_date(self):
        # ^VIX stamps 02:00 America/Chicago; read in UTC-8 it would still be the same day, but a 00:00 New York stamp
        # (DX-Y.NYB) would fall on the previous day in Pacific time.
        stamp = dt.datetime(2026, 12, 1, 0, 0, tzinfo=ET)
        bars = sectors.parse_chart('DX-Y.NYB', chart([(stamp, 104, 105, 103, 104.5, 0)]),
                                   dt.datetime(2026, 12, 2, 8, 0, tzinfo=PT))
        self.assertEqual(bars[0]['date'], '2026-12-01')
        self.assertEqual(bars[0]['volume'], 0.0)


def calls(as_of='2026-12-01', **over):
    p = {'as_of': as_of, 'market': {'always_in': 'long', 'p_spy_up_1': 0.52, 'p_spy_up_5': 0.55, 'p_spy_up_20': 0.6,
                                     'regime': 'bull channel'},
         'sectors': {s: {'stance': 'neutral', 'p_up_1': 0.5, 'p_up_5': 0.51, 'p_outperform_5': 0.49, 'p_outperform_20': 0.5,
                         'invalidation': f'{s} below 1'} for s in sectors.SECTORS},
         'watch': [{'symbol': 'SPY', 'level': 731.5, 'condition': '回测 731.5 不破', 'meaning': '多头延续'}]}
    p.update(over)
    return p


def reading(payload, before='I have what I need.\n\n## 一句话结论\n多头通道。\n\n## 板块轮动\n- XLK …'):
    return before + '\n\n```json\n' + json.dumps(payload, ensure_ascii=False) + '\n```\n'


class ReportValidation(unittest.TestCase):
    def test_valid_report_strips_preamble(self):
        r = sectors.parse_report(reading(calls()), '2026-12-01', sectors.SECTORS)
        self.assertTrue(r['markdown'].startswith('## 一句话结论'))
        self.assertNotIn('```json', r['markdown'])
        self.assertEqual(set(r['calls']['sectors']), set(sectors.SECTORS))
        self.assertEqual(r['calls']['market']['p_spy_up_20'], 0.6)

    def test_rejections(self):
        bad = []
        missing = calls()
        del missing['sectors']['XLRE']
        bad.append(missing)
        extra = calls()
        extra['sectors']['SMH'] = {'stance': 'neutral', 'p_outperform_20': .5, 'invalidation': 'x'}
        bad.append(extra)
        for key in ('p_up_1', 'p_up_5', 'p_outperform_5', 'p_outperform_20'):
            p = calls()
            del p['sectors']['XLK'][key]
            bad.append(p)
        for key, value in [('stance', 'buy'), ('stance', 'Overweight'), ('p_outperform_20', 1.2), ('p_up_1', -0.01),
                           ('p_up_5', '0.5'), ('p_outperform_5', False),
                           ('p_outperform_20', True), ('p_outperform_20', '0.5'), ('p_outperform_20', float('nan')),
                           ('invalidation', ''), ('invalidation', 'x' * 301)]:
            p = calls()
            p['sectors']['XLK'][key] = value
            bad.append(p)
        for key, value in [('always_in', 'bull'), ('p_spy_up_20', -0.1), ('p_spy_up_20', None), ('regime', ' '),
                           ('p_spy_up_1', 1.01), ('p_spy_up_5', None)]:
            p = calls()
            p['market'][key] = value
            bad.append(p)
        bad += [calls(as_of='2026-11-30'), calls(market=None), calls(sectors=[])]
        item = calls()['watch'][0]
        for watch in [None, [], [item] * 6, [dict(item, level=0)], [dict(item, level='731')], [dict(item, symbol='SPY;')],
                      [dict(item, condition='')], [dict(item, meaning='x' * 201)], [{k: v for k, v in item.items() if k != 'meaning'}]]:
            bad.append(calls(watch=watch))
        for p in bad:
            with self.assertRaises(ValueError, msg=json.dumps(p, default=str)[:200]):
                sectors.validate_calls(p, '2026-12-01', sectors.SECTORS)
        with self.assertRaises(ValueError):  # watch symbol outside the staged universe
            sectors.validate_calls(calls(watch=[dict(item, symbol='TSLA')]), '2026-12-01', sectors.SECTORS, {'SPY', 'XLK'})
        ok = sectors.validate_calls(calls(watch=[item] * 5), '2026-12-01', sectors.SECTORS, {'SPY'})
        self.assertEqual(len(ok['watch']), 5)
        self.assertEqual(ok['market']['p_spy_up_1'], 0.52)
        self.assertEqual(ok['sectors']['XLK']['p_outperform_5'], 0.49)
        with self.assertRaises(ValueError):
            sectors.parse_report(reading(calls()) + '\ntrailing text', '2026-12-01', sectors.SECTORS)
        with self.assertRaises(ValueError):
            sectors.parse_report('no json at all', '2026-12-01', sectors.SECTORS)


def envelope(text, model='claude-opus-5-5'):
    return json.dumps({'result': text, 'model': model, 'duration_ms': 1234, 'total_cost_usd': 0.5,
                       'usage': {'input_tokens': 10, 'output_tokens': 20}})


class FakeRun:
    def __init__(self, outputs):
        self.outputs, self.commands = list(outputs), []

    def __call__(self, command, **kwargs):
        self.commands.append((command, kwargs))
        staged = pathlib.Path(kwargs['cwd'])
        self.staged = sorted(str(p.relative_to(staged)) for p in staged.rglob('*') if p.is_file())
        self.features = json.loads((staged / 'features.json').read_text())
        return SimpleNamespace(returncode=0, stdout=self.outputs.pop(0))


class LlmMock(unittest.TestCase):
    def test_retry_once_then_succeed_with_staged_inputs_and_log(self):
        series = universe()
        f = sectors.compute_features(series, SKILL)
        good = reading(calls(f['as_of']))
        run = FakeRun([envelope('no json'), envelope(good)])
        logged = []
        os.environ['WRITE_TOKEN'] = 'secret'
        try:
            r = sectors.run_report({'sector_model': 'claude-test'}, f, series, SKILL, sectors.SECTORS,
                                   ['SPY', 'XLK', '^VIX'], log=lambda raw, **k: logged.append(k), run=run)
        finally:
            del os.environ['WRITE_TOKEN']
        self.assertEqual(r['model'], 'claude-opus-5-5')
        self.assertEqual(len(run.commands), 2)
        cmd, kwargs = run.commands[0]
        self.assertEqual(cmd[:2], ['claude', '-p'])
        self.assertEqual(cmd[cmd.index('--model') + 1], 'claude-test')
        self.assertEqual(cmd[cmd.index('--allowedTools') + 1], 'Read')
        self.assertEqual(cmd[cmd.index('--tools') + 1], 'Read')
        self.assertNotIn('WRITE_TOKEN', kwargs['env'])
        self.assertIn('preceding result was invalid', run.commands[1][0][2])
        self.assertEqual(run.staged, ['bars/SPY.csv', 'bars/VIX.csv', 'bars/XLK.csv', 'features.json',
                                      'skill/SKILL.md', 'skill/references/methodology.md'])
        self.assertEqual(run.features['as_of'], f['as_of'])
        self.assertEqual([k['ok'] for k in logged], [False, True])
        self.assertEqual(logged[0]['error_type'], 'invalid_output')

    def test_two_invalid_outputs_raise(self):
        series = universe()
        f = sectors.compute_features(series, SKILL)
        bad = calls(f['as_of'])
        bad['sectors']['XLK']['stance'] = 'long'
        run = FakeRun([envelope(reading(bad)), envelope(reading(bad))])
        with self.assertRaises(ValueError):
            sectors.run_report({}, f, series, SKILL, sectors.SECTORS, ['SPY'], run=run)
        self.assertEqual(run.commands[0][0][run.commands[0][0].index('--model') + 1], sectors.DEFAULT_MODEL)


class FakeAPI:
    def __init__(self, stored=None):
        self.stored, self.posts, self.gets = stored, [], []

    def request(self, method, path, body=None):
        if method == 'GET':
            self.gets.append(path)
            return {'report': self.stored}
        self.posts.append((path, body))
        if path == '/api/sectors/report':
            self.stored = body
        return {'ok': True}


class Collection(unittest.TestCase):
    def setUp(self):
        self.series = universe()
        self.as_of = self.series['SPY'][-1]['date']
        self.now = dt.datetime.fromisoformat(self.as_of + 'T13:55').replace(tzinfo=PT)
        self.reports = []
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.dir.cleanup()

    def fetcher(self, symbols, now):
        return {s: self.series[s] for s in symbols if s in self.series}, []

    def report(self, config, features, series, skill, secs, symbols, log=None):
        self.reports.append(features['as_of'])
        return dict(markdown='## 一句话结论\nx', calls=sectors.validate_calls(calls(features['as_of']), features['as_of'], secs),
                    model='m')

    def run_collect(self, api, now=None):
        return sectors.collect({'sector_symbols': list(sectors.SECTORS)}, api, 'sha', SKILL, now or self.now,
                               fetcher=self.fetcher, report=self.report, out_dir=self.dir.name)

    def test_saves_once_and_is_idempotent(self):
        api = FakeAPI()
        code, msg = self.run_collect(api)
        self.assertEqual(code, 0, msg)
        paths = [p for p, _ in api.posts]
        self.assertEqual(paths.count('/api/sectors/report'), 1)
        self.assertEqual(paths.count('/api/sectors/bars'), 16)
        self.assertLess(paths.index('/api/sectors/bars'), paths.index('/api/sectors/report'))
        bars = next(b for p, b in api.posts if p == '/api/sectors/bars')['bars']
        self.assertEqual(len(bars), sectors.UPLOAD_BARS)
        self.assertIn('volume', bars[0])
        body = api.stored
        self.assertEqual((body['as_of'], body['skill_sha'], body['model']), (self.as_of, 'sha', 'm'))
        self.assertEqual(body['features']['as_of'], self.as_of)
        self.assertTrue((pathlib.Path(self.dir.name) / f'features-{self.as_of}.json').is_file())
        # Second run on the same as_of: no model call, no second report.
        code, msg = self.run_collect(api)
        self.assertEqual((code, len(self.reports)), (0, 1))
        self.assertIn('exists', msg)
        self.assertEqual([p for p, _ in api.posts].count('/api/sectors/report'), 1)
        self.assertIn('as_of=' + self.as_of, api.gets[-1])

    def test_quiet_exit_without_a_new_bar(self):
        api = FakeAPI()
        next_day = self.now + dt.timedelta(days=1)  # holiday / weekend: the last bar is not today's
        code, msg = self.run_collect(api, next_day)
        self.assertEqual((code, api.posts, api.gets, self.reports), (0, [], [], []))
        self.assertIn('no new closed daily bar', msg)

    def test_features_only_writes_json_without_api(self):
        config = pathlib.Path(self.dir.name) / 'config.json'
        config.write_text(json.dumps({'skill_dir': str(SKILL), 'sector_symbols': list(sectors.SECTORS)}))
        with patch.object(sectors, 'fetch_all', lambda symbols: self.fetcher(symbols, None)), \
                patch.object(sectors, 'API', side_effect=AssertionError('no API')), \
                patch('subprocess.run', side_effect=AssertionError('no CLI')):
            self.assertEqual(sectors.main(['--config', str(config), '--features-only', '--out', self.dir.name]), 0)
        saved = json.loads((pathlib.Path(self.dir.name) / f'features-{self.as_of}.json').read_text())
        self.assertEqual(saved['sector_symbols'], list(sectors.SECTORS))


if __name__ == '__main__':
    unittest.main()


class RefetchStaleTest(unittest.TestCase):
    def test_refetches_only_stale_symbols_until_fresh(self):
        import sectors
        d0, d1 = '2026-12-01', '2026-12-02'
        bar = lambda d: [{'date': d, 'close': 1.0}]
        series = {'SPY': bar(d1), 'DIA': bar(d0), 'XLK': bar(d1)}
        calls = []
        def fetcher(symbols, now):
            calls.append(symbols)
            return ({s: bar(d1 if len(calls) >= 2 else d0) for s in symbols}, [])
        waits = []
        out = sectors.refetch_stale(series, ('SPY', 'DIA', 'XLK'), d1, None, fetcher, waits.append, tries=5, wait=60)
        self.assertEqual(calls, [('DIA',), ('DIA',)])
        self.assertEqual(waits, [60, 60])
        self.assertEqual(out['DIA'][-1]['date'], d1)
        self.assertEqual(out['XLK'][-1]['date'], d1)

    def test_gives_up_after_tries(self):
        import sectors
        series = {'SPY': [{'date': 'b'}], 'DIA': [{'date': 'a'}]}
        out = sectors.refetch_stale(series, ('SPY', 'DIA'), 'b', None, lambda s, n: ({}, []), lambda w: None, tries=3, wait=1)
        self.assertEqual(out['DIA'][-1]['date'], 'a')


class RepairedPricesTest(unittest.TestCase):
    def test_tiny_inconsistency_is_widened_large_is_dropped(self):
        import sectors
        q = {'open': [510.05, 100.0], 'high': [514.18, 101.0], 'low': [510.08, 99.0], 'close': [512.61, 120.0]}
        self.assertEqual(sectors.repaired_prices(q, 0), {'open': 510.05, 'high': 514.18, 'low': 510.05, 'close': 512.61})
        self.assertIsNone(sectors.repaired_prices(q, 1))

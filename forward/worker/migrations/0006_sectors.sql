-- Daily market + sector study (forward/runner/sectors.py). Additive and safe to run more than once (IF NOT EXISTS only).
-- All three tables are insert-only from the collector (INSERT ... ON CONFLICT DO NOTHING).
CREATE TABLE IF NOT EXISTS sector_bars (
 symbol TEXT NOT NULL, date DATE NOT NULL,
 open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL,
 PRIMARY KEY(symbol,date)
);
CREATE TABLE IF NOT EXISTS sector_reports (
 as_of DATE PRIMARY KEY, model TEXT NOT NULL, skill_sha TEXT NOT NULL,
 features_json TEXT NOT NULL, markdown TEXT NOT NULL, calls_json TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sector_calls (
 as_of DATE NOT NULL, symbol TEXT NOT NULL,
 stance TEXT NOT NULL CHECK(stance IN ('overweight','neutral','underweight')),
 p_up_1 REAL NOT NULL CHECK(p_up_1 BETWEEN 0 AND 1),
 p_up_5 REAL NOT NULL CHECK(p_up_5 BETWEEN 0 AND 1),
 p_outperform_5 REAL NOT NULL CHECK(p_outperform_5 BETWEEN 0 AND 1),
 p_outperform_20 REAL NOT NULL CHECK(p_outperform_20 BETWEEN 0 AND 1),
 invalidation TEXT NOT NULL,
 PRIMARY KEY(as_of,symbol)
);

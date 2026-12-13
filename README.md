# EMA 200/300 staggered cross: longs and shorts

Event study of one rule on every symbol in `public/data/daily/` (Yahoo Finance daily OHLC, refreshed weekly by this repo's GitHub Action).

## Rules

- Daily Heikin Ashi candles. EMA 200 and EMA 300 are on the HA close.
- **Long:** the HA candle broke below both lines (any part of the HA body under both counts), then the whole HA body (open and close) is above both. Enter at that day's real close.
- **Short:** the mirror.
- A one-candle cross of both lines counts. A dip that never breaks the second line is not a signal.
- **Flat filter:** no signal when the EMAs are tangled (within 0.2% of each other today and on all of the previous 40 days) and flat (EMA 200 moved under 2% in 20 days). Lines that only meet briefly, as in a V-recovery, do not block a signal.
- **Stop:** beyond the far line, buffer = 2% + the gap between the lines. Longs: lower EMA x (1 - buffer), hit on the daily low. Shorts: upper EMA x (1 + buffer), hit on the daily high. Fixed at entry; fills at the stop or the open if it gaps through.
- No exit rule. Results are the return after 1, 4, 8, 12, 16 and 20 weeks, or the stop loss if hit first.
- Skipped: `^IRX`, `^TNX`, `^VIX` (yields and volatility) and the whole Macro & Rates category.
- **One index per industry:** funds tracking the same industry (XLV, VHT, IYH, FHLC... for health care) count once; the one with the longest history is kept. 100 industries out of 209 symbols.

## Files

- `strategy.js`: the rule (used by the site and the build).
- `build.mjs`: fetches every symbol from this repo on GitHub, runs the rule, writes `summary.json`.
- `index.html`, `app.js`: the site. Its filter console screens every index on daily, weekly or monthly Heikin Ashi candles: position vs EMA 200/300, last signal and how many candles ago, armed long/short, flat EMAs, category. Data: `screener.json`, written by `build.mjs`. Per-symbol charts and trades load live from `public/data/daily/`.
- `backtest/ema_200_300_test.py`: the same rule in Python, with a text report.
- `tradingview/ema_200_300_ha_cross.pine`: the same rule as a TradingView indicator (paste into the Pine Editor, daily chart).
- `mailer/daily_signals.py`: action-only daily ETF signal mail (10:00 Europe/Sofia, weekdays, `.github/workflows/signal-mail.yml`). Scans all tradable ETFs (one representative ETF per sector + `EXTRA_ETFS`) and **sends an email only when at least one ETF gives a LONG or SHORT signal** on the latest completed US session (skips zero-signal days and US holidays). Needs repository secrets `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_TO` (optional `MAIL_FROM`). Preview: `python mailer/daily_signals.py --dry-run`.
- `tradingview/ema200_stretch_oscillator.pine`: oscillator of price stretch vs the EMA 200, coloured by how extreme it is for that symbol.

## US stocks and extra ETFs

`scripts/fetch_stocks.py` downloads the full price history of every US-listed common stock (ticker list from nasdaqtrader.com) plus the ETFs in its `EXTRA_ETFS` list (tech niches and rotation funds sector-terminal does not track), from Yahoo Finance. Each file holds the last ~3 years of daily candles plus full-history weekly and monthly candles. `STOCKS=out/stocks node build.mjs` adds their screener rows (`stocks.json`) and writes `heat.json` (a year of daily closes for the heatmap slider). The workflow `.github/workflows/refresh-stocks.yml` runs both every weekday and force-pushes the result to the `data` branch, which the site reads at runtime. These symbols are not in the signal calendar.

## Run

```bash
node build.mjs ../public/data
python -m http.server 8123
python backtest/ema_200_300_test.py ../public/data
```

Deployed on Vercel with this folder as the project root (`vercel.json`). Not investment advice.

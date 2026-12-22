# Bybit Linear DMI Mirror Terminal

Real-time **Bybit V5 Linear Futures (USDT Perpetuals)** terminal built strictly around **Directional Movement Index (`+DI` / `−DI`) with zero ADX**, tracking every timeframe from **`1h` to `1w`**.

## Timeframes (`1h` → `1w`)
| TF | Source |
|---|---|
| `1h`, `2h`, `4h`, `6h`, `12h`, `1d`, `1w` | Native Bybit V5 Linear klines (`60`, `120`, `240`, `360`, `720`, `D`, `W`) |
| `8h` | Derived UTC bucket aggregation from native `4h` candles |
| `3d` | Derived UTC bucket aggregation from native `1d` candles |

## Features
- **Strict `+DI` / `−DI` Engine (Zero ADX):** Exact Wilder's smoothing with configurable DMI length (`5–30`), minimum spread filter (`Min Δ`), and rule toggle (`Pure DI Cross` vs `Mirror Sync` requiring opposite `+DI`/`−DI` slopes).
- **Mirror Chart & Overlay Modes:** View `+DI` above `0` and `−DI` inverted below `0` with net spread histogram/line, or switch to classic `0–100` overlay. Synchronized candlestick + oscillator crosshair hover with flip markers (`▲`/`▼`).
- **9-TF Stack:** All 9 timeframes stacked as live mini mirror oscillators for the selected perp.
- **Bybit Linear Futures Scanner:** Tracks live **Price**, **24h %**, **Funding Rate**, **Open Interest**, and **24h Turnover** alongside the 9-TF mirror alignment matrix. Add/remove any USDT linear perp dynamically (e.g. `SUIUSDT`, `PEPEUSDT`, `WIFUSDT`).
- **Live WebSocket Fan-out:** Persistent connection to `wss://stream.bybit.com/v5/public/linear` with 20s ping keepalive and exponential-backoff reconnect, pushing real-time updates to browsers via `/ws`.
- **Optional Telegram & Webhook Alerts:** Fire alerts on **confirmed closed candles** (`CLOSED_CANDLE_ONLY=true`) with deduplication and cooldown throttling.

## Quick Start

```bash
cp .env.example .env
npm install
npm start
```

Open `http://localhost:3000`.

### Geo-blocked Regions
Bybit public REST requires no API key. If `api.bybit.com` is blocked in your region or VPS, set in `.env`:

```env
BYBIT_REST_URL=https://api.bytick.com
```

### Optional Telegram / Webhook Alerts
Set in `.env` and restart:

```env
CLOSED_CANDLE_ONLY=true
ALERT_COOLDOWN_SEC=60
TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_CHAT_ID=987654321
# or Discord / Slack / custom webhook:
WEBHOOK_URL=https://...
```

## Docker

```bash
cp .env.example .env
docker compose up -d --build
```

## API Endpoints
- `GET /api/health` — Bybit WS/REST status, uptime, alert config
- `GET /api/state` — Full snapshot of tracked symbols, 9-TF DMI summaries, tickers, alerts
- `GET /api/candles?symbol=BTCUSDT&tf=4h` — Full OHLCV + `+DI`, `−DI`, `spread`, `flip`, `mirrorSync` series
- `POST /api/config` — Update `{ len, threshold, rule }` live
- `POST /api/symbols` — Add any Bybit USDT linear perpetual `{ symbol: "SUIUSDT" }`
- `DELETE /api/symbols/:symbol` — Remove a tracked symbol
- `WS /ws` — Real-time kline/DMI updates and flip alerts

## Tests

```bash
npm test
```

> **Disclaimer:** Market analytics tool for informational purposes only — not financial advice.

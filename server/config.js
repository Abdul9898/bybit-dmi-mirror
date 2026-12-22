import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Lightweight zero-dependency .env loader (only sets vars not already in process.env).
 */
function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

function parseBool(v, fallback = false) {
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function parseSymbols(raw) {
  const list = (raw || 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT,AVAXUSDT,LINKUSDT,DOGEUSDT')
    .split(',')
    .map(s => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .filter(Boolean);
  return [...new Set(list)];
}

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  bybitRestUrl: (process.env.BYBIT_REST_URL || 'https://api.bybit.com').replace(/\/+$/, ''),
  bybitWsUrl: process.env.BYBIT_WS_URL || 'wss://stream.bybit.com/v5/public/linear',
  symbols: parseSymbols(process.env.SYMBOLS),
  klineLimit: Math.min(1000, Math.max(80, Number(process.env.KLINE_LIMIT || 250))),
  dmiLen: Math.min(50, Math.max(2, Number(process.env.DMI_LENGTH || 14))),
  minSpread: Math.max(0, Number(process.env.MIN_SPREAD || 0)),
  signalRule: process.env.SIGNAL_RULE === 'mirror_sync' ? 'mirror_sync' : 'cross',
  closedCandleOnly: parseBool(process.env.CLOSED_CANDLE_ONLY, true),
  alertCooldownSec: Math.max(0, Number(process.env.ALERT_COOLDOWN_SEC || 60)),
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  telegramChatId: (process.env.TELEGRAM_CHAT_ID || '').trim(),
  webhookUrl: (process.env.WEBHOOK_URL || '').trim()
};

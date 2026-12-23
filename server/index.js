import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { config, ROOT_DIR } from './config.js';
import { BybitLinearStore } from './bybit.js';
import { AlertDispatcher } from './alerts.js';
import { TIMEFRAMES } from './dmi.js';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const store = new BybitLinearStore(config);
const dispatcher = new AlertDispatcher(config);

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (p === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...store.getHealth(),
        alertsEnabled: dispatcher.enabled,
        closedCandleOnly: config.closedCandleOnly
      });
    }

    if (p === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...store.getState(),
        alertsEnabled: dispatcher.enabled
      });
    }

    if (p === '/api/candles' && req.method === 'GET') {
      const symbol = url.searchParams.get('symbol') || config.symbols[0] || 'BTCUSDT';
      const tf = url.searchParams.get('tf') || '4h';
      if (!TIMEFRAMES.some(t => t.key === tf)) {
        return sendJson(res, 400, { error: `Invalid timeframe: ${tf}` });
      }
      const data = store.getCandles(symbol, tf, {
        len: url.searchParams.get('len') || undefined,
        threshold: url.searchParams.has('threshold') ? url.searchParams.get('threshold') : undefined,
        rule: url.searchParams.get('rule') || undefined
      });
      if (!data) return sendJson(res, 404, { error: `No candle data for ${symbol} ${tf}` });
      return sendJson(res, 200, data);
    }

    if (p === '/api/footprint' && req.method === 'GET') {
      const symbol = url.searchParams.get('symbol') || config.symbols[0] || 'BTCUSDT';
      const data = store.getFootprint(symbol);
      if (!data) return sendJson(res, 404, { error: `No footprint data for ${symbol}` });
      return sendJson(res, 200, data);
    }

    if (p === '/api/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const updated = await store.updateDmiConfig({
        len: body.len !== undefined ? Number(body.len) : undefined,
        threshold: body.threshold !== undefined ? Number(body.threshold) : undefined,
        rule: body.rule
      });
      return sendJson(res, 200, { ok: true, dmiOpts: updated });
    }

    if (p === '/api/symbols' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const summary = await store.addSymbol(body.symbol);
      return sendJson(res, 201, { ok: true, pair: summary });
    }

    if (p.startsWith('/api/symbols/') && req.method === 'DELETE') {
      const sym = decodeURIComponent(p.slice('/api/symbols/'.length));
      const removed = store.removeSymbol(sym);
      return sendJson(res, removed ? 200 : 404, { ok: removed, symbol: sym.toUpperCase() });
    }

    if (p === '/api/retry' && req.method === 'POST') {
      store.start().catch(err => console.error('[server] Retry error:', err.message));
      return sendJson(res, 202, { ok: true, status: 'connecting' });
    }

    if (p.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Unknown API endpoint' });
    }

    serveStatic(p, res);
  } catch (err) {
    console.error(`[http] ${req.method} ${p} error:`, err.message);
    sendJson(res, 400, { error: err.message });
  }
});

// Fan-out WebSocket for live browser UI updates
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(payload) {
  if (wss.clients.size === 0) return;
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

wss.on('connection', socket => {
  socket.send(JSON.stringify({ type: 'snapshot', data: { ...store.getState(), alertsEnabled: dispatcher.enabled } }));
});

// Throttle live kline UI updates slightly per symbol so UI stays silky smooth
const pendingUpdates = new Map();
setInterval(() => {
  if (pendingUpdates.size === 0) return;
  const batch = [...pendingUpdates.values()];
  pendingUpdates.clear();
  broadcast({ type: 'updates', batch });
}, 350);

store.on('update', upd => pendingUpdates.set(upd.symbol, upd));
store.on('snapshot', () => broadcast({ type: 'snapshot', data: { ...store.getState(), alertsEnabled: dispatcher.enabled } }));
store.on('tickers', () => broadcast({ type: 'snapshot', data: { ...store.getState(), alertsEnabled: dispatcher.enabled } }));
store.on('status', health => broadcast({ type: 'status', health }));
store.on('alert', alert => {
  broadcast({ type: 'alert', alert });
  dispatcher.dispatch(alert).catch(err => console.error('[alerts] Dispatch error:', err.message));
});

server.listen(config.port, config.host, () => {
  console.log(`\n🚀 Bybit Linear DMI Mirror Terminal listening on http://${config.host}:${config.port}`);
  console.log(`   REST: ${config.bybitRestUrl} | WS: ${config.bybitWsUrl}`);
  console.log(`   Symbols: ${config.symbols.join(', ')}`);
  console.log(`   DMI(${config.dmiLen}) +DI/-DI ONLY (NO ADX) | Alerts: ${dispatcher.enabled ? 'ENABLED' : 'OFF (set TELEGRAM/WEBHOOK env)'}\n`);
  store.start();
});

function shutdown() {
  console.log('\nShutting down gracefully...');
  store.close();
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

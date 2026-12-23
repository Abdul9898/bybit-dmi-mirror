import EventEmitter from 'node:events';
import WebSocket from 'ws';
import {
  TIMEFRAMES,
  NATIVE_TIMEFRAMES,
  resampleOHLCV,
  computeDMIMirror,
  computeAlignment,
  computeAbsorption,
  classifyOIVerdict
} from './dmi.js';
import {
  FOOTPRINT_DISCLAIMERS,
  computeSpotPerpBasis,
  computeOIDeltas,
  createOrderbookTracker,
  createTradeFlowTracker,
  createLiquidationTracker,
  estimateLiquidationClusters,
  computeAnomalyScore,
  classifyAnnouncement
} from './footprint.js';

const INTERVAL_TO_TF = new Map(NATIVE_TIMEFRAMES.map(tf => [tf.bybitInterval, tf.key]));
const MAX_WS_BATCH = 10; // Bybit V5 public WS safe batch size per subscribe frame

/**
 * Bybit V5 Linear Futures (USDT Perpetuals) real-time market data & DMI Mirror store.
 *
 * Uses native Bybit V5 klines for 1h, 2h, 4h, 6h, 12h, 1d, 1w
 * and derives Bybit's missing 8h (from 4h) and 3d (from 1d) via UTC bucket aggregation.
 */
export class BybitLinearStore extends EventEmitter {
  constructor(cfg) {
    super();
    this.restUrl = cfg.bybitRestUrl;
    this.wsUrl = cfg.bybitWsUrl;
    this.klineLimit = cfg.klineLimit;
    this.dmiOpts = {
      len: cfg.dmiLen,
      threshold: cfg.minSpread,
      rule: cfg.signalRule
    };

    this.symbols = [...cfg.symbols];
    this.data = new Map();        // symbol -> { bars, dmi, abs, align, ticker, spotTicker, oi, lsRatio }
    this.spotTickers = new Map(); // symbol -> spot ticker for perp-vs-spot basis
    this.availableSymbols = [];   // top liquid USDT linear perps from /v5/market/tickers
    this.alerts = [];
    this.announcements = [];
    this.seenAlertKeys = new Set();

    this.orderbookTracker = createOrderbookTracker();
    this.tradeFlowTracker = createTradeFlowTracker();
    this.liqTracker = createLiquidationTracker();

    this.status = 'connecting';   // 'connecting' | 'live' | 'error'
    this.wsConnected = false;
    this.lastError = null;
    this.lastTickerSync = null;
    this.lastFootprintSync = null;
    this.startedAt = Date.now();

    this.ws = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.tickerTimer = null;
    this.oiTimer = null;
    this.obTimer = null;
    this.newsTimer = null;
    this.closing = false;
  }

  async fetchJson(pathAndQuery, timeoutMs = 10000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.restUrl}${pathAndQuery}`, {
        signal: controller.signal,
        headers: { accept: 'application/json' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${pathAndQuery}`);
      const json = await res.json();
      if (json.retCode !== 0) {
        throw new Error(`Bybit retCode ${json.retCode}: ${json.retMsg || 'unknown error'}`);
      }
      return json.result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetch historical klines from Bybit V5 Linear REST endpoint.
   * Bybit returns newest-first; we normalize and sort ascending by timestamp.
   */
  async fetchKlines(symbol, bybitInterval, limit) {
    const safeLimit = Math.min(1000, Math.max(20, limit));
    const qs = `/v5/market/kline?category=linear&symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(bybitInterval)}&limit=${safeLimit}`;
    const result = await this.fetchJson(qs);
    const rawList = result?.list || [];
    const now = Date.now();

    const parsed = rawList.map(row => {
      const t = Number(row[0]);
      return {
        t,
        o: Number(row[1]),
        h: Number(row[2]),
        l: Number(row[3]),
        c: Number(row[4]),
        v: Number(row[5]),
        turnover: Number(row[6] || 0),
        confirm: t < now // refined below for the newest still-forming candle
      };
    });

    parsed.sort((a, b) => a.t - b.t);
    if (parsed.length > 0) {
      parsed[parsed.length - 1].confirm = false;
    }
    return parsed;
  }

  /**
   * Fetch all linear USDT perp tickers (mark price, 24h change, funding rate, OI, turnover).
   */
  async refreshTickers() {
    try {
      const [linRes, spotRes] = await Promise.all([
        this.fetchJson('/v5/market/tickers?category=linear'),
        this.fetchJson('/v5/market/tickers?category=spot').catch(() => null)
      ]);
      const list = linRes?.list || [];
      const usdtPerps = list.filter(t => t.symbol && t.symbol.endsWith('USDT'));

      if (Array.isArray(spotRes?.list)) {
        this.spotTickers.clear();
        for (const st of spotRes.list) {
          if (st.symbol && st.symbol.endsWith('USDT')) {
            this.spotTickers.set(st.symbol, {
              lastPrice: Number(st.lastPrice || 0),
              volume24h: Number(st.volume24h || 0),
              turnover24h: Number(st.turnover24h || 0)
            });
          }
        }
      }

      // Maintain top 80 USDT linear perps sorted by 24h turnover for UI quick-add
      this.availableSymbols = usdtPerps
        .map(t => ({
          symbol: t.symbol,
          turnover24h: Number(t.turnover24h || 0),
          lastPrice: Number(t.lastPrice || 0)
        }))
        .sort((a, b) => b.turnover24h - a.turnover24h)
        .slice(0, 80)
        .map(t => t.symbol);

      const bySymbol = new Map(usdtPerps.map(t => [t.symbol, t]));
      for (const sym of this.symbols) {
        const entry = this.data.get(sym);
        const t = bySymbol.get(sym);
        if (!entry || !t) continue;
        entry.ticker = {
          lastPrice: Number(t.lastPrice || 0),
          markPrice: Number(t.markPrice || 0),
          indexPrice: Number(t.indexPrice || 0),
          price24hPcnt: Number(t.price24hPcnt || 0) * 100,
          fundingRate: Number(t.fundingRate || 0),
          nextFundingTime: Number(t.nextFundingTime || 0),
          openInterest: Number(t.openInterest || 0),
          openInterestValue: Number(t.openInterestValue || 0),
          turnover24h: Number(t.turnover24h || 0)
        };
        entry.spotTicker = this.spotTickers.get(sym) || null;
      }
      this.lastTickerSync = Date.now();
      this.emit('tickers');
    } catch (err) {
      this.lastError = err.message;
      if (this.status !== 'live') this.status = 'error';
      console.error('[bybit] Ticker refresh error:', err.message);
    }
  }

  /**
   * Fetch public OI history (1h) and Long/Short account ratio (1h) for a symbol.
   */
  async refreshSymbolPositioning(symbol) {
    const entry = this.data.get(symbol);
    if (!entry) return;
    try {
      const [oiRes, lsRes] = await Promise.all([
        this.fetchJson(`/v5/market/open-interest?category=linear&symbol=${encodeURIComponent(symbol)}&intervalTime=1h&limit=28`).catch(() => null),
        this.fetchJson(`/v5/market/account-ratio?category=linear&symbol=${encodeURIComponent(symbol)}&period=1h&limit=24`).catch(() => null)
      ]);
      if (Array.isArray(oiRes?.list) && oiRes.list.length) {
        const series = oiRes.list
          .map(r => ({ t: Number(r.timestamp), oi: Number(r.openInterest) }))
          .filter(x => Number.isFinite(x.t) && Number.isFinite(x.oi))
          .sort((a, b) => a.t - b.t);
        entry.oi = computeOIDeltas(series);
      }
      if (Array.isArray(lsRes?.list) && lsRes.list.length) {
        const sorted = lsRes.list
          .map(r => ({
            t: Number(r.timestamp),
            buyRatio: Number(r.buyRatio),
            sellRatio: Number(r.sellRatio)
          }))
          .filter(x => Number.isFinite(x.t) && Number.isFinite(x.buyRatio))
          .sort((a, b) => a.t - b.t);
        const latest = sorted[sorted.length - 1];
        const prev4 = sorted.length >= 5 ? sorted[sorted.length - 5] : sorted[0];
        entry.lsRatio = {
          buyRatio: latest.buyRatio,
          sellRatio: latest.sellRatio,
          buyChg4hPct: Number(((latest.buyRatio - prev4.buyRatio) * 100).toFixed(2)),
          ts: latest.t
        };
      }
    } catch {
      // Keep previous cached values cleanly on transient error
    }
  }

  /**
   * Poll L2 order book snapshots for tracked symbols to detect walls, reloads & pulls.
   */
  async refreshOrderbooks() {
    const syms = [...this.data.keys()];
    for (let i = 0; i < syms.length; i += 3) {
      const chunk = syms.slice(i, i + 3);
      await Promise.all(chunk.map(async sym => {
        try {
          const book = await this.fetchJson(`/v5/market/orderbook?category=linear&symbol=${encodeURIComponent(sym)}&limit=50`);
          this.orderbookTracker.update(sym, book, price => this.tradeFlowTracker.consumeVolumeAtPrice(sym, price));
        } catch {
          // Ignore single-symbol transient OB errors
        }
      }));
    }
    this.lastFootprintSync = Date.now();
  }

  /**
   * Poll public official Bybit announcements (zero insider info).
   */
  async refreshAnnouncements() {
    try {
      const res = await this.fetchJson('/v5/announcements/index?locale=en-US&limit=15');
      if (Array.isArray(res?.list)) {
        this.announcements = res.list
          .map(classifyAnnouncement)
          .sort((a, b) => b.ts - a.ts);
      }
    } catch {
      // Keep existing announcements if unavailable
    }
  }

  /**
   * Load full native + derived candle set for one symbol and compute DMI + absorption across all 9 TFs.
   */
  async loadSymbol(symbol) {
    const prev = this.data.get(symbol);
    const entry = {
      symbol,
      bars: {},
      dmi: {},
      abs: {},
      align: { bullCount: 0, bearCount: 0, freshFlips: 0, mirrorCount: 0, bias: 'MIXED', score: 0 },
      ticker: prev?.ticker || null,
      spotTicker: prev?.spotTicker || this.spotTickers.get(symbol) || null,
      oi: prev?.oi || { oiChg1h: null, oiChg4h: null, oiChg24h: null, latestOI: null },
      lsRatio: prev?.lsRatio || null
    };

    // Fetch extra 4h (for 8h) and extra 1d (for 3d) so derived TFs have full depth
    const requests = NATIVE_TIMEFRAMES.map(async tf => {
      const limit = tf.key === '4h'
        ? Math.min(1000, this.klineLimit * 2)
        : tf.key === '1d'
          ? Math.min(1000, Math.max(this.klineLimit * 2, 480))
          : this.klineLimit;
      const bars = await this.fetchKlines(symbol, tf.bybitInterval, limit);
      entry.bars[tf.key] = bars;
    });

    await Promise.all(requests);
    this.recomputeDerivedAndDMI(entry, { recordHistoricalAlerts: true });
    this.data.set(symbol, entry);
    await this.refreshSymbolPositioning(symbol).catch(() => {});
  }

  recomputeDerivedAndDMI(entry, { recordHistoricalAlerts = false } = {}) {
    const maxDerived = this.klineLimit;
    entry.bars['8h'] = resampleOHLCV(entry.bars['4h'] || [], 8, maxDerived);
    entry.bars['3d'] = resampleOHLCV(entry.bars['1d'] || [], 72, maxDerived);
    if (!entry.abs) entry.abs = {};

    for (const tf of TIMEFRAMES) {
      const bars = entry.bars[tf.key] || [];
      const res = computeDMIMirror(bars, this.dmiOpts);
      entry.dmi[tf.key] = res;
      entry.abs[tf.key] = computeAbsorption(bars, res.spread);

      if (recordHistoricalAlerts) {
        const recent = res.flips.slice(-4);
        for (const f of recent) {
          this.pushAlert({
            symbol: entry.symbol,
            tf: tf.key,
            ...f,
            dmiLen: this.dmiOpts.len,
            fundingRate: entry.ticker?.fundingRate ?? null,
            live: false
          });
        }
      }
    }
    entry.align = computeAlignment(entry.dmi);
  }

  pushAlert(alert, { emitLive = false } = {}) {
    const key = `${alert.symbol}|${alert.tf}|${alert.t}|${alert.dir}`;
    if (this.seenAlertKeys.has(key)) return false;
    this.seenAlertKeys.add(key);
    if (this.seenAlertKeys.size > 3000) {
      const oldest = this.seenAlertKeys.values().next().value;
      this.seenAlertKeys.delete(oldest);
    }

    this.alerts.push(alert);
    this.alerts.sort((a, b) => b.t - a.t);
    if (this.alerts.length > 150) this.alerts.length = 150;

    if (emitLive) {
      this.emit('alert', alert);
    }
    return true;
  }

  recomputeAllDMI() {
    this.alerts = [];
    this.seenAlertKeys.clear();
    for (const entry of this.data.values()) {
      this.recomputeDerivedAndDMI(entry, { recordHistoricalAlerts: true });
    }
    this.emit('snapshot');
  }

  async updateDmiConfig({ len, threshold, rule }) {
    if (Number.isFinite(len)) this.dmiOpts.len = Math.min(50, Math.max(2, Math.round(len)));
    if (Number.isFinite(threshold)) this.dmiOpts.threshold = Math.max(0, Number(threshold));
    if (rule === 'cross' || rule === 'mirror_sync') this.dmiOpts.rule = rule;
    this.recomputeAllDMI();
    return this.dmiOpts;
  }

  async start() {
    this.status = 'connecting';
    this.lastError = null;
    try {
      await this.refreshTickers();
      // Load symbols in small batches to respect Bybit rate limits
      const batchSize = 3;
      for (let i = 0; i < this.symbols.length; i += batchSize) {
        const chunk = this.symbols.slice(i, i + batchSize);
        await Promise.all(chunk.map(sym => this.loadSymbol(sym).catch(err => {
          console.error(`[bybit] Failed to load ${sym}:`, err.message);
          this.lastError = `${sym}: ${err.message}`;
        })));
      }
      if (this.data.size === 0) {
        this.status = 'error';
        this.lastError = this.lastError || 'Could not load any symbols from Bybit V5 REST API.';
      } else {
        this.status = 'live';
        this.lastError = null;
        await this.refreshTickers();
      }
    } catch (err) {
      this.status = 'error';
      this.lastError = err.message;
      console.error('[bybit] Startup error:', err.message);
    }

    this.connectWS();
    this.refreshOrderbooks().catch(() => {});
    this.refreshAnnouncements().catch(() => {});
    this.tickerTimer = setInterval(() => this.refreshTickers(), 15000);
    this.oiTimer = setInterval(() => {
      Promise.all([...this.data.keys()].map(sym => this.refreshSymbolPositioning(sym))).catch(() => {});
    }, 60000);
    this.obTimer = setInterval(() => this.refreshOrderbooks(), 15000);
    this.newsTimer = setInterval(() => this.refreshAnnouncements(), 120000);
  }

  topicsForSymbols(symbols) {
    const topics = [];
    for (const sym of symbols) {
      for (const tf of NATIVE_TIMEFRAMES) {
        topics.push(`kline.${tf.bybitInterval}.${sym}`);
      }
      topics.push(`allLiquidation.${sym}`);
      topics.push(`publicTrade.${sym}`);
    }
    return topics;
  }

  sendBatched(op, topics) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (let i = 0; i < topics.length; i += MAX_WS_BATCH) {
      const args = topics.slice(i, i + MAX_WS_BATCH);
      this.ws.send(JSON.stringify({ op, args }));
    }
  }

  connectWS() {
    if (this.closing) return;
    this.cleanupWS();

    try {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.on('open', () => {
        this.wsConnected = true;
        this.reconnectAttempts = 0;
        if (this.data.size > 0) this.status = 'live';
        console.log(`[bybit] WS connected: ${this.wsUrl}`);
        this.sendBatched('subscribe', this.topicsForSymbols([...this.data.keys()]));
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 'ping' }));
          }
        }, 20000);
        this.emit('status', this.getHealth());
      });

      ws.on('message', raw => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.op === 'pong' || msg.op === 'subscribe' || msg.op === 'unsubscribe') return;
          if (!msg.topic || !Array.isArray(msg.data)) return;
          if (msg.topic.startsWith('kline.')) {
            this.handleKlineMessage(msg.topic, msg.data);
          } else if (msg.topic.startsWith('allLiquidation.')) {
            const sym = msg.topic.slice('allLiquidation.'.length);
            this.liqTracker.ingest(sym, msg.data);
          } else if (msg.topic.startsWith('publicTrade.')) {
            const sym = msg.topic.slice('publicTrade.'.length);
            this.tradeFlowTracker.ingest(sym, msg.data);
          }
        } catch (err) {
          console.error('[bybit] WS message parse error:', err.message);
        }
      });

      ws.on('error', err => {
        this.lastError = err.message;
        console.error('[bybit] WS error:', err.message);
      });

      ws.on('close', () => {
        this.wsConnected = false;
        this.cleanupPing();
        this.emit('status', this.getHealth());
        if (!this.closing) this.scheduleReconnect();
      });
    } catch (err) {
      this.lastError = err.message;
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.closing) return;
    this.reconnectAttempts++;
    const delay = Math.min(30000, 1500 * Math.pow(1.6, this.reconnectAttempts - 1));
    console.log(`[bybit] WS reconnecting in ${Math.round(delay / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWS();
    }, delay);
  }

  cleanupPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  cleanupWS() {
    this.cleanupPing();
    if (this.ws) {
      try { this.ws.removeAllListeners(); this.ws.close(); } catch {}
      this.ws = null;
    }
    this.wsConnected = false;
  }

  handleKlineMessage(topic, items) {
    // topic: kline.<interval>.<symbol>
    const parts = topic.split('.');
    if (parts.length !== 3) return;
    const tfKey = INTERVAL_TO_TF.get(parts[1]);
    const symbol = parts[2];
    if (!tfKey) return;

    const entry = this.data.get(symbol);
    if (!entry) return;

    const arr = entry.bars[tfKey];
    if (!arr) return;

    const maxLen = tfKey === '4h' || tfKey === '1d'
      ? Math.min(1000, Math.max(this.klineLimit * 2, 480))
      : this.klineLimit;

    for (const k of items) {
      const bar = {
        t: Number(k.start),
        o: Number(k.open),
        h: Number(k.high),
        l: Number(k.low),
        c: Number(k.close),
        v: Number(k.volume),
        turnover: Number(k.turnover || 0),
        confirm: Boolean(k.confirm)
      };

      const lastIdx = arr.length - 1;
      if (lastIdx >= 0 && arr[lastIdx].t === bar.t) {
        arr[lastIdx] = bar;
      } else if (lastIdx < 0 || bar.t > arr[lastIdx].t) {
        if (lastIdx >= 0) arr[lastIdx].confirm = true;
        arr.push(bar);
        if (arr.length > maxLen) arr.shift();
      } else {
        const idx = arr.findIndex(x => x.t === bar.t);
        if (idx >= 0) arr[idx] = bar;
      }

      if (entry.ticker && tfKey === '1h') {
        entry.ticker.lastPrice = bar.c;
      }
    }

    // Recompute affected TF + any derived TF (4h -> 8h, 1d -> 3d)
    const touched = [tfKey];
    if (tfKey === '4h') {
      entry.bars['8h'] = resampleOHLCV(entry.bars['4h'], 8, this.klineLimit);
      touched.push('8h');
    } else if (tfKey === '1d') {
      entry.bars['3d'] = resampleOHLCV(entry.bars['1d'], 72, this.klineLimit);
      touched.push('3d');
    }

    for (const key of touched) {
      const bars = entry.bars[key];
      const res = computeDMIMirror(bars, this.dmiOpts);
      entry.dmi[key] = res;
      if (!entry.abs) entry.abs = {};
      entry.abs[key] = computeAbsorption(bars, res.spread);

      const latestFlip = res.flips[res.flips.length - 1];
      if (!latestFlip) continue;
      // Fire on active forming bar flip (for UI) OR on just-closed bar (for confirmed Telegram/Webhook alerts)
      if (latestFlip.idx === bars.length - 1 || (latestFlip.idx === bars.length - 2 && latestFlip.confirm)) {
        const alertObj = {
          symbol,
          tf: key,
          ...latestFlip,
          dmiLen: this.dmiOpts.len,
          fundingRate: entry.ticker?.fundingRate ?? null,
          alignScore: entry.align.score,
          alignBias: entry.align.bias,
          live: true
        };
        const inserted = this.pushAlert(alertObj, { emitLive: true });
        if (!inserted && latestFlip.confirm) {
          const cKey = `${alertObj.symbol}|${alertObj.tf}|${alertObj.t}|${alertObj.dir}`;
          if (!this.emittedConfirmKeys) this.emittedConfirmKeys = new Set();
          if (!this.emittedConfirmKeys.has(cKey)) {
            this.emittedConfirmKeys.add(cKey);
            if (this.emittedConfirmKeys.size > 2000) {
              this.emittedConfirmKeys.delete(this.emittedConfirmKeys.values().next().value);
            }
            this.emit('alert', alertObj);
          }
        }
      }
    }

    entry.align = computeAlignment(entry.dmi);
    this.emit('update', {
      symbol,
      tfs: touched,
      summary: this.serializeSymbolSummary(entry)
    });
  }

  async addSymbol(rawSymbol) {
    const symbol = String(rawSymbol || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!symbol || !symbol.endsWith('USDT')) {
      throw new Error('Enter a valid Bybit Linear USDT perpetual symbol (e.g. SUIUSDT).');
    }
    if (this.data.has(symbol)) {
      return this.serializeSymbolSummary(this.data.get(symbol));
    }
    // Validate against Bybit REST & load full 1h -> 1w history
    await this.loadSymbol(symbol);
    if (!this.symbols.includes(symbol)) this.symbols.push(symbol);
    await this.refreshTickers();
    this.sendBatched('subscribe', this.topicsForSymbols([symbol]));
    this.emit('snapshot');
    return this.serializeSymbolSummary(this.data.get(symbol));
  }

  removeSymbol(rawSymbol) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!this.data.has(symbol)) return false;
    this.data.delete(symbol);
    this.symbols = this.symbols.filter(s => s !== symbol);
    this.sendBatched('unsubscribe', this.topicsForSymbols([symbol]));
    this.emit('snapshot');
    return true;
  }

  serializeSymbolSummary(entry) {
    const lastBar1h = entry.bars['1h']?.[entry.bars['1h'].length - 1];
    const tfs = {};
    const oi = entry.oi || { oiChg1h: null, oiChg4h: null, oiChg24h: null };
    const basis = computeSpotPerpBasis(entry.ticker, entry.spotTicker);
    const tradeFlow = this.tradeFlowTracker.summarize(entry.symbol);
    const liq = this.liqTracker.summarize(entry.symbol);
    const ob = this.orderbookTracker.get(entry.symbol);

    for (const tf of TIMEFRAMES) {
      const d = entry.dmi[tf.key];
      const ab = entry.abs?.[tf.key];
      const bars = entry.bars[tf.key] || [];
      if (!d) continue;
      // Include compact mini sparkline (last 48 points) for instant 9-TF Stack rendering
      const start = Math.max(0, bars.length - 48);
      const miniPlus = [];
      const miniMinus = [];
      const miniFlips = [];
      for (let i = start; i < bars.length; i++) {
        miniPlus.push(d.plusDI[i] === null ? null : Number(d.plusDI[i].toFixed(2)));
        miniMinus.push(d.minusDI[i] === null ? null : Number(d.minusDI[i].toFixed(2)));
        miniFlips.push(d.flip[i]);
      }

      const lastAbs = ab?.lastState || null;
      tfs[tf.key] = {
        source: tf.source,
        lastDir: d.lastDir,
        lastPlus: Number(d.lastPlus.toFixed(2)),
        lastMinus: Number(d.lastMinus.toFixed(2)),
        lastSpread: Number(d.lastSpread.toFixed(2)),
        plusSlope: Number(d.plusSlope.toFixed(2)),
        minusSlope: Number(d.minusSlope.toFixed(2)),
        lastFlipDir: d.lastFlipDir,
        barsSinceFlip: d.barsSinceFlip,
        isMirrorSync: d.isMirrorSync,
        expanding: d.expanding,
        lastConfirmed: d.lastConfirmed,
        absorbState: lastAbs,
        volRatio: ab ? Number((ab.lastVolRatio ?? 1).toFixed(2)) : 1,
        rangeRatio: ab ? Number((ab.lastRangeRatio ?? 1).toFixed(2)) : 1,
        effortResult: ab ? Number((ab.lastEffortResult ?? 1).toFixed(2)) : 1,
        oiVerdict: classifyOIVerdict(lastAbs, oi.oiChg4h),
        miniPlus,
        miniMinus,
        miniFlips
      };
    }

    const ab1h = entry.abs?.['1h'];
    const anomaly = computeAnomalyScore({
      volRatio: ab1h?.lastVolRatio ?? 1,
      rangeRatio: ab1h?.lastRangeRatio ?? 1,
      oiChg1h: oi.oiChg1h,
      oiChg4h: oi.oiChg4h,
      fundingRate: entry.ticker?.fundingRate ?? 0,
      basisBps: basis.perpSpotBps ?? basis.markIndexBps ?? 0,
      buyRatio: entry.lsRatio?.buyRatio ?? 0.5,
      absorbState: ab1h?.lastState ?? null,
      liqTotal1h: liq.total1h,
      oiValueUsd: entry.ticker?.openInterestValue ?? 0,
      blockVol1h: tradeFlow.blockVol1h
    });

    return {
      symbol: entry.symbol,
      price: entry.ticker?.lastPrice || lastBar1h?.c || 0,
      ticker: entry.ticker,
      align: entry.align,
      oi,
      lsRatio: entry.lsRatio,
      basis,
      anomaly,
      footprintSummary: {
        cvd1h: tradeFlow.cvd1h,
        blockVol1h: tradeFlow.blockVol1h,
        rpiVol1h: tradeFlow.rpiVol1h,
        liqLong1h: liq.longLiq1h,
        liqShort1h: liq.shortLiq1h,
        obImbalance05: ob?.imbalance05?.ratio ?? null,
        reloadCount: (ob?.events || []).filter(e => e.kind.startsWith('RELOAD')).length
      },
      tfs
    };
  }

  getFootprint(symbol) {
    const sym = String(symbol || '').toUpperCase();
    const entry = this.data.get(sym);
    if (!entry) return null;

    const price = entry.ticker?.lastPrice || entry.bars['1h']?.[entry.bars['1h'].length - 1]?.c || 0;
    const oi = entry.oi || { oiChg1h: null, oiChg4h: null, oiChg24h: null };
    const basis = computeSpotPerpBasis(entry.ticker, entry.spotTicker);
    const tradeFlow = this.tradeFlowTracker.summarize(sym);
    const liq = this.liqTracker.summarize(sym);
    const ob = this.orderbookTracker.get(sym);
    const ab1h = entry.abs?.['1h'] || null;
    const ab4h = entry.abs?.['4h'] || null;

    const liqClusters = estimateLiquidationClusters(entry.bars['1h'] || [], {
      currentPrice: price,
      oiValueUsd: entry.ticker?.openInterestValue || 0,
      buyRatio: entry.lsRatio?.buyRatio ?? 0.5
    });

    const anomaly = computeAnomalyScore({
      volRatio: ab1h?.lastVolRatio ?? 1,
      rangeRatio: ab1h?.lastRangeRatio ?? 1,
      oiChg1h: oi.oiChg1h,
      oiChg4h: oi.oiChg4h,
      fundingRate: entry.ticker?.fundingRate ?? 0,
      basisBps: basis.perpSpotBps ?? basis.markIndexBps ?? 0,
      buyRatio: entry.lsRatio?.buyRatio ?? 0.5,
      absorbState: ab1h?.lastState ?? null,
      liqTotal1h: liq.total1h,
      oiValueUsd: entry.ticker?.openInterestValue ?? 0,
      blockVol1h: tradeFlow.blockVol1h
    });

    return {
      symbol: sym,
      price,
      updatedAt: Date.now(),
      disclaimers: FOOTPRINT_DISCLAIMERS,
      basis,
      tradeFlow,
      orderbook: ob,
      absorption: {
        '1h': ab1h ? {
          state: ab1h.lastState,
          volRatio: Number((ab1h.lastVolRatio ?? 1).toFixed(2)),
          rangeRatio: Number((ab1h.lastRangeRatio ?? 1).toFixed(2)),
          effortResult: Number((ab1h.lastEffortResult ?? 1).toFixed(2)),
          verdict: classifyOIVerdict(ab1h.lastState, oi.oiChg4h),
          recentEvents: (ab1h.events || []).slice(-6).reverse()
        } : null,
        '4h': ab4h ? {
          state: ab4h.lastState,
          volRatio: Number((ab4h.lastVolRatio ?? 1).toFixed(2)),
          rangeRatio: Number((ab4h.lastRangeRatio ?? 1).toFixed(2)),
          effortResult: Number((ab4h.lastEffortResult ?? 1).toFixed(2)),
          verdict: classifyOIVerdict(ab4h.lastState, oi.oiChg4h),
          recentEvents: (ab4h.events || []).slice(-6).reverse()
        } : null
      },
      oi,
      lsRatio: entry.lsRatio,
      liquidations: liq,
      liqClusters,
      anomaly,
      announcements: this.announcements.slice(0, 12)
    };
  }

  getCandles(symbol, tfKey, overrides = {}) {
    const sym = String(symbol || '').toUpperCase();
    const entry = this.data.get(sym);
    if (!entry) return null;
    const bars = entry.bars[tfKey];
    if (!bars) return null;

    const len = overrides.len ? Math.min(50, Math.max(2, Number(overrides.len))) : this.dmiOpts.len;
    const threshold = overrides.threshold !== undefined ? Math.max(0, Number(overrides.threshold)) : this.dmiOpts.threshold;
    const rule = overrides.rule === 'mirror_sync' || overrides.rule === 'cross' ? overrides.rule : this.dmiOpts.rule;

    const useDefault = len === this.dmiOpts.len && threshold === this.dmiOpts.threshold && rule === this.dmiOpts.rule;
    const dmi = useDefault ? entry.dmi[tfKey] : computeDMIMirror(bars, { len, threshold, rule });
    const abs = useDefault && entry.abs?.[tfKey] ? entry.abs[tfKey] : computeAbsorption(bars, dmi.spread);

    return {
      symbol: sym,
      tf: tfKey,
      dmiOpts: { len, threshold, rule },
      bars,
      plusDI: dmi.plusDI,
      minusDI: dmi.minusDI,
      spread: dmi.spread,
      signal: dmi.signal,
      flip: dmi.flip,
      mirrorSync: dmi.mirrorSync,
      flips: dmi.flips.slice(-30),
      absorption: {
        state: abs.state,
        volRatio: abs.volRatio,
        rangeRatio: abs.rangeRatio,
        effortResult: abs.effortResult,
        lastState: abs.lastState,
        lastVolRatio: abs.lastVolRatio,
        lastRangeRatio: abs.lastRangeRatio,
        lastEffortResult: abs.lastEffortResult,
        verdict: classifyOIVerdict(abs.lastState, entry.oi?.oiChg4h),
        events: abs.events.slice(-20)
      }
    };
  }

  getState() {
    const pairs = [];
    for (const sym of this.symbols) {
      const entry = this.data.get(sym);
      if (entry) pairs.push(this.serializeSymbolSummary(entry));
    }
    return {
      exchange: 'Bybit V5 Linear Futures',
      status: this.status,
      wsConnected: this.wsConnected,
      lastError: this.lastError,
      lastTickerSync: this.lastTickerSync,
      lastFootprintSync: this.lastFootprintSync,
      dmiOpts: { ...this.dmiOpts },
      timeframes: TIMEFRAMES.map(tf => ({
        key: tf.key,
        hours: tf.hours,
        source: tf.source,
        parent: tf.parent || null
      })),
      pairs,
      availableSymbols: this.availableSymbols,
      alerts: this.alerts.slice(0, 100),
      announcements: this.announcements.slice(0, 12)
    };
  }

  getHealth() {
    return {
      status: this.status,
      wsConnected: this.wsConnected,
      restUrl: this.restUrl,
      wsUrl: this.wsUrl,
      symbolsLoaded: this.data.size,
      symbolsRequested: this.symbols.length,
      lastError: this.lastError,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000)
    };
  }

  close() {
    this.closing = true;
    if (this.tickerTimer) clearInterval(this.tickerTimer);
    if (this.oiTimer) clearInterval(this.oiTimer);
    if (this.obTimer) clearInterval(this.obTimer);
    if (this.newsTimer) clearInterval(this.newsTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.cleanupWS();
  }
}
